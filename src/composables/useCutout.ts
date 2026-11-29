import { computed, markRaw, ref, shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import { AiCanceledError } from '../core/aiWorkerClient'
import { createImageId, getBaseSource } from '../core/image'
import { SEGMENT_NOT_ENCODED, levelIndexFor, samInputSize } from '../core/matte'
import type { CutoutLevel, CutoutPoint } from '../core/matte'
import {
  accentRgb,
  alphaToCanvas,
  cloneCanvas,
  decodeSegment,
  encodeForSegment,
  paintAlphaStroke,
  segmentImageKey,
  tintSelection,
} from '../core/matteEngine'
import type { SegmentInput, SegmentModelChoice } from '../core/matteEngine'
import type { StitchImage } from '../core/types'

/** 选区操作（点、改范围、涂抹、清空）最多能撤销几步 */
const MAX_SELECTION_HISTORY = 50

/** 选区所在的坐标：长边 1024（与抠图模型的编码尺寸相同），scale 是它与原图像素的比 */
interface SelectionSpace {
  width: number
  height: number
  scale: number
}

/**
 * 某一刻的选区：各个点（带各自的范围）和两层涂抹。撤销 / 重做与「应用选区」的撤销都靠它恢复。
 * 涂抹层画布只在新的一笔开始时复制一份再画（写时复制），存进快照的画布不会再被改。
 */
export interface CutoutSelectionState {
  imageId: string | null
  space: SelectionSpace | null
  points: CutoutPoint[]
  selectedPointId: string | null
  paintAdd: HTMLCanvasElement | null
  paintRemove: HTMLCanvasElement | null
  hasPaint: boolean
  /** 应用选区时一并存下的选区撤销记录：撤销「应用」后还能接着往前撤点和涂抹 */
  history?: CutoutSelectionState[]
}

const EMPTY_STATE: CutoutSelectionState = {
  imageId: null,
  space: null,
  points: [],
  selectedPointId: null,
  paintAdd: null,
  paintRemove: null,
  hasPaint: false,
}

/**
 * 抠图的选区状态。选「抠图」工具后先在后台分析当前图片（编码，每张图一次）；
 * 之后每个点单独解码，按这个点自己的范围（细部 / 部位 / 整体）取一档：加选点并进选区、减选点扣掉，
 * 后点的覆盖先点的；最后再叠上涂抹加选、扣掉涂抹减选。每一步都能撤销、重做。
 * 点记在原图坐标里，清晰化换了画面也不用重点。
 */
export function useCutout(options: {
  /** 抠图作用的图片（单图是当前这张，拼接是选中的那张） */
  target: Ref<StitchImage | null>
  /** 「抠图」工具是否选中；没选中时不分析、不保留选区 */
  active: Ref<boolean>
  choice: Ref<SegmentModelChoice>
  onError: (message: string) => void
}) {
  const points = ref<CutoutPoint[]>([])
  /** 选区属于哪张图 */
  const pointImageId = ref<string | null>(null)
  const space = shallowRef<SelectionSpace | null>(null)
  /** 点了标记选中的点：范围按钮改它；没选中时范围按钮只管之后新加的点 */
  const selectedPointId = ref<string | null>(null)
  /** 新加的点用哪个范围（最近一次选的） */
  const defaultLevel = ref<CutoutLevel>(2)
  /** 涂抹加选 / 减选的两层（选区坐标，alpha 表示） */
  const paintAdd = shallowRef<HTMLCanvasElement | null>(null)
  const paintRemove = shallowRef<HTMLCanvasElement | null>(null)
  const hasPaint = ref(false)
  /** 涂抹原地改画布、解码结果到了，用它通知高亮重画 */
  const version = ref(0)
  /** 还在等解码结果的点数 */
  const pending = ref(0)
  const input = shallowRef<SegmentInput | null>(null)
  const encodingProgress = ref<number | null>(null)
  const undoStack = shallowRef<CutoutSelectionState[]>([])
  const redoStack = shallowRef<CutoutSelectionState[]>([])
  let encoding: { key: string; promise: Promise<SegmentInput> } | null = null
  /** 每个点的解码结果（几档，从小到大），按点的编号缓存；点被撤销后结果留着，重做时不用重算 */
  const decoded = new Map<string, Uint8ClampedArray[]>()
  /** 一张档位 → 它的 alpha 画布（选区合成时反复用） */
  const levelCanvases = new WeakMap<Uint8ClampedArray, HTMLCanvasElement>()
  const highlightTarget = markRaw(document.createElement('canvas'))
  const selectionTarget = markRaw(document.createElement('canvas'))

  const phase = computed<'idle' | 'encoding' | 'decoding'>(() =>
    encodingProgress.value !== null ? 'encoding' : pending.value > 0 ? 'decoding' : 'idle',
  )
  const progress = computed(() => encodingProgress.value ?? 0)
  const selectedPoint = computed(() => points.value.find((point) => point.id === selectedPointId.value) ?? null)
  /** 范围按钮亮哪个：选中的点的范围，没选中点时是新点的默认范围 */
  const activeLevel = computed<CutoutLevel>(() => selectedPoint.value?.level ?? defaultLevel.value)
  const hasSelection = computed(() => {
    void version.value
    return hasPaint.value || points.value.some((point) => point.positive && (decoded.get(point.id)?.length ?? 0) > 0)
  })
  /** 有没有可以清空的东西（点或涂抹，减选也算） */
  const hasMarks = computed(
    () => points.value.length > 0 || paintAdd.value !== null || paintRemove.value !== null,
  )
  const canUndo = computed(() => undoStack.value.length > 0)
  const canRedo = computed(() => redoStack.value.length > 0)

  function messageOf(error: unknown): string {
    return error instanceof Error && error.message ? error.message : '抠图计算失败'
  }

  function snapshot(): CutoutSelectionState {
    return {
      imageId: pointImageId.value,
      space: space.value,
      points: points.value.map((point) => ({ ...point })),
      selectedPointId: selectedPointId.value,
      paintAdd: paintAdd.value,
      paintRemove: paintRemove.value,
      hasPaint: hasPaint.value,
    }
  }

  /** 换成某一刻的选区；还没解码过的点补上解码。 */
  function restore(state: CutoutSelectionState): void {
    pointImageId.value = state.imageId
    space.value = state.space
    points.value = state.points.map((point) => ({ ...point }))
    selectedPointId.value = state.selectedPointId
    paintAdd.value = state.paintAdd
    paintRemove.value = state.paintRemove
    hasPaint.value = state.hasPaint
    version.value += 1
    const image = options.target.value
    if (image && image.id === state.imageId) {
      for (const point of points.value) {
        if (!decoded.has(point.id)) {
          void decodePoint(image, point)
        }
      }
    }
  }

  /** 做一步之前记下当前选区，之后可撤销；新的一步让重做作废。 */
  function record(): void {
    undoStack.value = [...undoStack.value, snapshot()].slice(-MAX_SELECTION_HISTORY)
    redoStack.value = []
  }

  function undo(): boolean {
    const previous = undoStack.value[undoStack.value.length - 1]
    if (!previous) {
      return false
    }
    undoStack.value = undoStack.value.slice(0, -1)
    redoStack.value = [...redoStack.value, snapshot()]
    restore(previous)
    return true
  }

  function redo(): boolean {
    const next = redoStack.value[redoStack.value.length - 1]
    if (!next) {
      return false
    }
    redoStack.value = redoStack.value.slice(0, -1)
    undoStack.value = [...undoStack.value, snapshot()]
    restore(next)
    return true
  }

  /** 丢掉选区和它的撤销记录（换图、离开抠图工具、选区已应用到图片上时）。分析结果保留。 */
  function reset(): void {
    restore(EMPTY_STATE)
    undoStack.value = []
    redoStack.value = []
  }

  /** 开始在这张图上选：换了图片就从头来。 */
  function useImage(image: StitchImage): void {
    if (pointImageId.value !== image.id) {
      reset()
      decoded.clear()
      pointImageId.value = image.id
      space.value = samInputSize(image.width, image.height)
    }
  }

  /** 分析这张图当前的画面；同一份画面只分析一次，分析中再要就等同一个结果。 */
  function ensureEncoded(image: StitchImage): Promise<SegmentInput> {
    const state = options.choice.value
    const source = getBaseSource(image)
    if (!state.ready || !source) {
      return Promise.reject(new Error(state.ready ? '这张图没有可分析的画面' : state.reason))
    }
    const key = segmentImageKey(image.id, source)
    if (input.value?.imageKey === key) {
      return Promise.resolve(input.value)
    }
    if (encoding?.key === key) {
      return encoding.promise
    }
    encodingProgress.value = 0
    const promise = encodeForSegment(key, source, image.width, image.height, state, (fraction) => {
      if (encoding?.key === key) {
        encodingProgress.value = fraction
      }
    })
      .then((result) => {
        input.value = result
        return result
      })
      .finally(() => {
        if (encoding?.key === key) {
          encoding = null
          encodingProgress.value = null
        }
      })
    encoding = { key, promise }
    return promise
  }

  /** 单独解码一个点（当作加选点），结果按点的编号缓存；减选点也用它取要扣掉的范围。 */
  async function decodePoint(image: StitchImage, point: CutoutPoint): Promise<void> {
    const state = options.choice.value
    if (!state.ready || decoded.has(point.id)) {
      return
    }
    pending.value += 1
    const request = [{ x: point.x, y: point.y, positive: true }]
    try {
      let size = await ensureEncoded(image)
      let masks: Uint8ClampedArray[]
      try {
        masks = await decodeSegment(size, request, state)
      } catch (error) {
        // Worker 重建或换了模型后编码结果没了：重新分析一次再解码。
        if (!(error instanceof Error) || error.message !== SEGMENT_NOT_ENCODED) {
          throw error
        }
        input.value = null
        size = await ensureEncoded(image)
        masks = await decodeSegment(size, request, state)
      }
      if (pointImageId.value === image.id) {
        decoded.set(point.id, masks)
        version.value += 1
      }
    } catch (error) {
      if (!(error instanceof AiCanceledError)) {
        console.error('抠图失败', error)
        options.onError(messageOf(error))
      }
    } finally {
      pending.value -= 1
    }
  }

  /** 点一下：在原图坐标处加一个加选点或减选点，范围用当前选的那档；之前选中的点取消选中。 */
  function addPoint(image: StitchImage, at: { x: number; y: number }, positive: boolean): void {
    useImage(image)
    record()
    const point: CutoutPoint = { id: createImageId(), x: at.x, y: at.y, positive, level: defaultLevel.value }
    points.value = [...points.value, point]
    selectedPointId.value = null
    void decodePoint(image, point)
  }

  /** 点一下已有点的标记：选中它（再点一次取消），之后按范围按钮改的就是它。 */
  function selectPoint(id: string): void {
    selectedPointId.value =
      selectedPointId.value !== id && points.value.some((point) => point.id === id) ? id : null
  }

  /** 选范围：有选中的点就改它；同时作为之后新点的范围。 */
  function setLevel(level: CutoutLevel): void {
    defaultLevel.value = level
    const point = selectedPoint.value
    if (point && point.level !== level) {
      record()
      points.value = points.value.map((item) => (item.id === point.id ? { ...item, level } : item))
      version.value += 1
    }
  }

  function blankLayer(): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    canvas.width = space.value?.width ?? 1
    canvas.height = space.value?.height ?? 1
    return canvas
  }

  /** 开始涂一笔：记下涂抹前的选区，两层各复制一份再画（旧的留给撤销）。 */
  function beginStroke(image: StitchImage): void {
    useImage(image)
    record()
    paintAdd.value = markRaw(paintAdd.value ? cloneCanvas(paintAdd.value) : blankLayer())
    paintRemove.value = markRaw(paintRemove.value ? cloneCanvas(paintRemove.value) : blankLayer())
  }

  /**
   * 涂一段（原图坐标、原图像素半径）：加选涂进「加选层」并从「减选层」擦掉，减选反过来，
   * 所以后涂的总是生效。
   */
  function strokeTo(
    from: { x: number; y: number },
    to: { x: number; y: number },
    radius: number,
    subtract: boolean,
  ): void {
    const scale = space.value?.scale ?? 1
    const add = paintAdd.value
    const remove = paintRemove.value
    if (!add || !remove) {
      return
    }
    const a = { x: from.x * scale, y: from.y * scale }
    const b = { x: to.x * scale, y: to.y * scale }
    const r = radius * scale
    paintAlphaStroke(subtract ? remove : add, a, b, r, false)
    paintAlphaStroke(subtract ? add : remove, a, b, r, true)
    if (!subtract) {
      hasPaint.value = true
    }
    version.value += 1
  }

  /** 清空选区（点与涂抹都清掉），可撤销。 */
  function clearSelection(): void {
    if (!hasMarks.value) {
      return
    }
    record()
    points.value = []
    selectedPointId.value = null
    paintAdd.value = null
    paintRemove.value = null
    hasPaint.value = false
    version.value += 1
  }

  function levelCanvas(alpha: Uint8ClampedArray): HTMLCanvasElement | null {
    const size = space.value
    if (!size || alpha.length !== size.width * size.height) {
      return null
    }
    let canvas = levelCanvases.get(alpha)
    if (!canvas) {
      canvas = alphaToCanvas(alpha, size.width, size.height)
      levelCanvases.set(alpha, canvas)
    }
    return canvas
  }

  /** 把选区合成到 target（选区坐标，alpha 表示）；没有选区时返回 null。 */
  function composeSelection(target: HTMLCanvasElement): HTMLCanvasElement | null {
    const size = space.value
    if (!size || !hasSelection.value) {
      return null
    }
    target.width = size.width
    target.height = size.height
    const context = target.getContext('2d')
    if (!context) {
      return null
    }
    context.clearRect(0, 0, size.width, size.height)
    for (const point of points.value) {
      const masks = decoded.get(point.id)
      const layer = masks ? levelCanvas(masks[levelIndexFor(point.level, masks.length)]) : null
      if (!layer) {
        continue
      }
      context.globalCompositeOperation = point.positive ? 'source-over' : 'destination-out'
      context.drawImage(layer, 0, 0)
    }
    context.globalCompositeOperation = 'source-over'
    if (paintAdd.value) {
      context.drawImage(paintAdd.value, 0, 0)
    }
    if (paintRemove.value) {
      context.globalCompositeOperation = 'destination-out'
      context.drawImage(paintRemove.value, 0, 0)
      context.globalCompositeOperation = 'source-over'
    }
    return target
  }

  const highlight = computed(() => {
    // 涂抹时画布原地改、解码结果异步到达，靠版本号重算。
    void version.value
    const imageId = pointImageId.value
    const selection = imageId ? composeSelection(selectionTarget) : null
    if (!imageId || !selection) {
      return null
    }
    return { imageId, overlay: markRaw(tintSelection(selection, accentRgb(), highlightTarget)) }
  })

  /** 当前选区做成一张新画布（选区坐标，alpha 表示），交给调用方合到遮罩上。 */
  function selectionCanvas(): HTMLCanvasElement | null {
    return composeSelection(document.createElement('canvas'))
  }

  // 选中「抠图」工具后先在后台分析当前图片，点下去时就不用等编码。
  watch(
    [options.active, () => options.target.value?.id ?? null, () => options.choice.value.ready],
    ([active]) => {
      const image = options.target.value
      if (!active) {
        reset()
        return
      }
      if (pointImageId.value && pointImageId.value !== image?.id) {
        reset()
      }
      if (image?.kind === 'image' && options.choice.value.ready) {
        ensureEncoded(image).catch((error: unknown) => {
          if (!(error instanceof AiCanceledError)) {
            console.error('抠图分析画面失败', error)
            options.onError(messageOf(error))
          }
        })
      }
    },
  )

  return {
    points,
    pointImageId,
    selectedPointId,
    activeLevel,
    hasSelection,
    hasMarks,
    highlight,
    phase,
    progress,
    canUndo,
    canRedo,
    addPoint,
    selectPoint,
    setLevel,
    beginStroke,
    strokeTo,
    clearSelection,
    undo,
    redo,
    reset,
    /** 当前选区连同它的撤销记录（应用选区前存进图片的撤销记录） */
    snapshotWithHistory: (): CutoutSelectionState => ({ ...snapshot(), history: undoStack.value }),
    /** 撤销「应用选区」时：换回当时的选区和它的撤销记录 */
    restoreWithHistory: (state: CutoutSelectionState) => {
      restore(state)
      undoStack.value = state.history ?? []
      redoStack.value = []
    },
    selectionCanvas,
  }
}
