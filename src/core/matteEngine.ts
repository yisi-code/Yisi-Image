import { callAi } from './aiWorkerClient'
import { combineMatte, isOpaqueMatte, samInputSize } from './matte'
import type { CutoutMode, MatteSpec, SegmentPoint } from './matte'

/**
 * 去除背景与点选抠图的入口：取画面像素、交给与修瑕清晰化共用的 AI Worker，再把结果做成遮罩画布。
 * 遮罩是原图尺寸、alpha 通道为保留程度的画布，挂在图片上（image.matte），预览与导出按它合成。
 */

/** 一个去背景模型能不能用（由 App 按模型下载状态算出）；spec 为 null 是自定义模型，第一次用时试算。 */
export type MatteModelChoice =
  | { ready: true; key: string; label: string; modelUrl: string; runtimeUrl: string; spec: MatteSpec | null }
  | { ready: false; key: string; label: string; reason: string }

/** 一个抠图模型（图像编码器 + 掩码解码器）能不能用。 */
export type SegmentModelChoice =
  | { ready: true; key: string; label: string; encoderUrl: string; decoderUrl: string; runtimeUrl: string }
  | { ready: false; key: string; label: string; reason: string }

type ReadyMatte = Extract<MatteModelChoice, { ready: true }>
type ReadySegment = Extract<SegmentModelChoice, { ready: true }>

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) {
    throw new Error('当前浏览器不支持 Canvas 2D')
  }
  return context
}

/** 把画面画成 width × height（可拉伸）后取出 RGBA。 */
function pixelsOf(source: CanvasImageSource, width: number, height: number): Uint8ClampedArray {
  const canvas = createCanvas(width, height)
  const context = context2d(canvas)
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)
  const data = context.getImageData(0, 0, width, height).data
  canvas.width = 0
  return data
}

/** 0–255 透明度 → 白色、按透明度显示的画布（遮罩只看 alpha）。 */
export function alphaToCanvas(alpha: ArrayLike<number>, width: number, height: number): HTMLCanvasElement {
  const canvas = createCanvas(width, height)
  const image = new ImageData(width, height)
  for (let index = 0; index < width * height; index += 1) {
    image.data[index * 4] = 255
    image.data[index * 4 + 1] = 255
    image.data[index * 4 + 2] = 255
    image.data[index * 4 + 3] = alpha[index]
  }
  context2d(canvas).putImageData(image, 0, 0)
  return canvas
}

/** 把遮罩（任意尺寸）平滑缩放到 width × height 后取出 alpha。 */
function alphaAt(mask: CanvasImageSource, width: number, height: number): Uint8ClampedArray {
  const data = pixelsOf(mask, width, height)
  const alpha = new Uint8ClampedArray(width * height)
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = data[index * 4 + 3]
  }
  return alpha
}

const matteProbes = new Map<string, Promise<MatteSpec>>()

/** 自定义去背景模型：第一次用时在 Worker 里试出输入尺寸与归一化（按模型地址缓存，失败的不缓存）。 */
function matteSpecOf(choice: ReadyMatte): Promise<MatteSpec> {
  if (choice.spec) {
    return Promise.resolve(choice.spec)
  }
  const cached = matteProbes.get(choice.modelUrl)
  if (cached) {
    return cached
  }
  const probe = callAi(() => ({
    payload: {
      kind: 'matte-probe',
      model: choice.key,
      modelUrl: choice.modelUrl,
      runtimeUrl: choice.runtimeUrl,
      width: 0,
      height: 0,
      rgba: new Uint8ClampedArray(0),
    },
    transfer: [],
  })).then((message) => {
    const spec = message.matteSpec as MatteSpec | undefined
    if (!spec || !Number.isInteger(spec.size)) {
      throw new Error('读不出这个模型的输入要求')
    }
    return spec
  })
  matteProbes.set(choice.modelUrl, probe)
  probe.catch(() => matteProbes.delete(choice.modelUrl))
  return probe
}

/**
 * 去除背景：整张画面拉伸到模型边长送进去，得到前景透明度，再平滑放大回原图尺寸，
 * 与原有遮罩取交集（先抠过一部分再去背景时不会把抠掉的找回来）。整张都保留时返回 null。
 */
export async function removeBackground(
  source: CanvasImageSource,
  width: number,
  height: number,
  current: HTMLCanvasElement | null,
  choice: ReadyMatte,
  onProgress?: (fraction: number) => void,
): Promise<HTMLCanvasElement | null> {
  const spec = await matteSpecOf(choice)
  const rgba = pixelsOf(source, spec.size, spec.size)
  const message = await callAi(() => {
    const pixels = new Uint8ClampedArray(rgba)
    return {
      payload: {
        kind: 'matte',
        model: choice.key,
        modelUrl: choice.modelUrl,
        runtimeUrl: choice.runtimeUrl,
        width: spec.size,
        height: spec.size,
        matteSpec: spec,
        rgba: pixels,
      },
      transfer: [pixels.buffer],
    }
  }, onProgress)
  const outWidth = Number(message.width)
  const outHeight = Number(message.height)
  if (!(message.alpha instanceof Uint8ClampedArray) || !outWidth || !outHeight) {
    throw new Error('去除背景没有返回结果')
  }
  const small = alphaToCanvas(message.alpha, outWidth, outHeight)
  const result = applySelection(current, small, 'keep', width, height)
  small.width = 0
  return result
}

/** 抠图编码用的尺寸：长边 1024。点的坐标按它换算。 */
export interface SegmentInput {
  imageKey: string
  width: number
  height: number
  scale: number
}

/** 分析画面（每张图一次，几秒）：长边缩到 1024 送进编码器，结果留在 Worker 里。 */
export async function encodeForSegment(
  imageKey: string,
  source: CanvasImageSource,
  width: number,
  height: number,
  choice: ReadySegment,
  onProgress?: (fraction: number) => void,
): Promise<SegmentInput> {
  const size = samInputSize(width, height)
  const rgba = pixelsOf(source, size.width, size.height)
  await callAi(() => {
    const pixels = new Uint8ClampedArray(rgba)
    return {
      payload: {
        kind: 'segment-encode',
        model: choice.key,
        modelUrl: choice.encoderUrl,
        decoderUrl: choice.decoderUrl,
        runtimeUrl: choice.runtimeUrl,
        imageKey,
        width: size.width,
        height: size.height,
        rgba: pixels,
      },
      transfer: [pixels.buffer],
    }
  }, onProgress)
  return { imageKey, ...size }
}

/** 按提示点（原图坐标）解码，返回从小到大的几档选区（编码尺寸的 0–255 透明度）。 */
export async function decodeSegment(
  input: SegmentInput,
  points: readonly SegmentPoint[],
  choice: ReadySegment,
): Promise<Uint8ClampedArray[]> {
  const message = await callAi(() => ({
    payload: {
      kind: 'segment-decode',
      model: choice.key,
      modelUrl: choice.encoderUrl,
      decoderUrl: choice.decoderUrl,
      runtimeUrl: choice.runtimeUrl,
      imageKey: input.imageKey,
      width: input.width,
      height: input.height,
      points: points.map((point) => ({ ...point, x: point.x * input.scale, y: point.y * input.scale })),
      rgba: new Uint8ClampedArray(0),
    },
    transfer: [],
  }))
  const masks = message.masks
  if (!Array.isArray(masks) || masks.length === 0 || !masks.every((mask) => mask instanceof Uint8ClampedArray)) {
    throw new Error('抠图没有返回选区')
  }
  return masks as Uint8ClampedArray[]
}

/**
 * 把选区（任意尺寸的遮罩画布）合到当前遮罩上，得到原图尺寸的新遮罩：
 * keep 只留选区（与原遮罩取交集），remove 从原遮罩里扣掉选区。结果整张不透明时返回 null（等于没抠）。
 */
export function applySelection(
  current: HTMLCanvasElement | null,
  selection: CanvasImageSource,
  mode: CutoutMode,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  const picked = alphaAt(selection, width, height)
  const base = current ? alphaAt(current, width, height) : null
  const combined = combineMatte(base, picked, mode)
  return isOpaqueMatte(combined) ? null : alphaToCanvas(combined, width, height)
}

/** 页面强调色（CSS 变量 --accent，#rrggbb）→ RGB；读不到时用默认的青绿色。 */
export function accentRgb(): [number, number, number] {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value)
  return match
    ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)]
    : [15, 118, 110]
}

/**
 * 把选区（alpha 表示）着色成预览高亮：选区内盖一层半透明的 color。
 * target 给了就画在它上面（尺寸跟着选区），涂抹时逐帧重画不必每次新建画布。
 */
export function tintSelection(
  selection: HTMLCanvasElement,
  color: readonly [number, number, number],
  target: HTMLCanvasElement = createCanvas(selection.width, selection.height),
): HTMLCanvasElement {
  target.width = selection.width
  target.height = selection.height
  const context = context2d(target)
  context.clearRect(0, 0, target.width, target.height)
  context.fillStyle = `rgba(${color[0]}, ${color[1]}, ${color[2]}, 0.5)`
  context.fillRect(0, 0, target.width, target.height)
  context.globalCompositeOperation = 'destination-in'
  context.drawImage(selection, 0, 0)
  context.globalCompositeOperation = 'source-over'
  return target
}

/** 新建一张整张不透明的遮罩（还没抠过的图开始擦除时用）。 */
export function opaqueMask(width: number, height: number): HTMLCanvasElement {
  const canvas = createCanvas(width, height)
  const context = context2d(canvas)
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
  return canvas
}

/** 复制一张画布（撤销记录要留住涂抹前的样子）。 */
export function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = createCanvas(source.width, source.height)
  context2d(canvas).drawImage(source, 0, 0)
  return canvas
}

/**
 * 在 alpha 画布上涂一段圆头线：erase 为 false 时涂成不透明（加进选区 / 恢复原图），
 * 为 true 时擦成透明（减出选区 / 擦除）。坐标与半径都是这张画布的像素。
 */
export function paintAlphaStroke(
  canvas: HTMLCanvasElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
  radius: number,
  erase: boolean,
): void {
  const context = context2d(canvas)
  context.save()
  context.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
  context.strokeStyle = '#ffffff'
  context.fillStyle = '#ffffff'
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.lineWidth = Math.max(1, radius * 2)
  context.beginPath()
  context.moveTo(from.x, from.y)
  context.lineTo(to.x + (from.x === to.x && from.y === to.y ? 0.01 : 0), to.y)
  context.stroke()
  context.restore()
}

const sourceTokens = new WeakMap<object, number>()
let tokenSequence = 0

/** 抠图编码结果的编号：同一张图、同一份画面（清晰化结果换了就是另一份）才能复用。 */
export function segmentImageKey(imageId: string, source: CanvasImageSource): string {
  let token = sourceTokens.get(source)
  if (token === undefined) {
    tokenSequence += 1
    token = tokenSequence
    sourceTokens.set(source, token)
  }
  return `${imageId}:${token}`
}
