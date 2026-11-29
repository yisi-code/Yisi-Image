import { callAi } from './aiWorkerClient'
import { pixelSizeOf } from './image'
import { combineMatte, isOpaqueMatte, samInputSize } from './matte'
import type { CutoutMode, MatteSpec, SegmentPoint } from './matte'
import { edgeBand } from './matting'
import type { MattingReference } from './matting'
import { WorkerClient } from './workerClient'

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

const mattingWorker = new WorkerClient(
  () => new Worker(new URL('./matting.worker.ts', import.meta.url), { type: 'module' }),
  '细化发丝失败',
)

/** 画布里 alpha 不为 0 的外接矩形（画布像素）；整张透明时返回 null。 */
function opaqueBounds(canvas: HTMLCanvasElement): { x0: number; y0: number; x1: number; y1: number } | null {
  const data = context2d(canvas).getImageData(0, 0, canvas.width, canvas.height).data
  let x0 = canvas.width
  let y0 = canvas.height
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      if (data[(y * canvas.width + x) * 4 + 3] > 0) {
        x0 = Math.min(x0, x)
        x1 = Math.max(x1, x)
        y0 = Math.min(y0, y)
        y1 = Math.max(y1, y)
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 }
}

/** 细化结果：原图尺寸的选区（alpha 表示），以及毛边去色后的颜色层（见 ImageMatte.edgeColors） */
export interface RefinedSelection {
  mask: HTMLCanvasElement
  colors: HTMLCanvasElement | null
}

/** 「保护内部」的深度：离选区边缘超过约 2 × 长边 / 128（1600 宽的图约 25 px）算内部 */
const PROTECT_BLUR_DIVISOR = 128
/** 取色边距（长边的比例）：发丝旁边要能找到确定的毛和确定的背景 */
const COLOR_MARGIN = 0.15
/** 延伸毛发时往外最多接多长（长边的比例，1440 × 1920 的图约 380 px），取色边距也放宽到这么多 */
const HAIR_REACH = 0.2

/**
 * 按颜色细化发丝：base 是选区（任意尺寸，alpha 表示），hair 是用户标出的发丝 / 毛边待定区（同一坐标）。
 * 在原图分辨率下只算待定区附近那一块（四周留出取色用的边距），其余照 base 放大。
 * protectInterior 为 true 时选区内部（离边缘有一段距离）只许变得更不透明，标记涂进内部也不会把内部去掉。
 * extendHair 为 true 时顺着毛发走向把伸出待定区的长毛、绒毛、胡须接出来（见 strands.ts 的 extendHair）。
 */
export async function refineSelectionEdges(
  source: CanvasImageSource,
  width: number,
  height: number,
  base: HTMLCanvasElement,
  hair: HTMLCanvasElement,
  reference: MattingReference = {},
  protectInterior = false,
  extendHair = false,
): Promise<RefinedSelection> {
  const out = createCanvas(width, height)
  const context = context2d(out)
  context.imageSmoothingQuality = 'high'
  context.drawImage(base, 0, 0, width, height)
  const bounds = opaqueBounds(hair)
  if (!bounds) {
    return { mask: out, colors: null }
  }
  const kx = width / hair.width
  const ky = height / hair.height
  const longSide = Math.max(width, height)
  const hairReach = extendHair ? Math.round(longSide * HAIR_REACH) : 0
  // 取色边距：发丝旁边要能找到确定的毛和确定的背景；延伸毛发时要容得下伸出去的那一截
  const margin = Math.max(96, Math.round(longSide * COLOR_MARGIN), hairReach)
  const x0 = Math.max(0, Math.floor(bounds.x0 * kx) - margin)
  const y0 = Math.max(0, Math.floor(bounds.y0 * ky) - margin)
  const x1 = Math.min(width, Math.ceil(bounds.x1 * kx) + margin)
  const y1 = Math.min(height, Math.ceil(bounds.y1 * ky) + margin)
  const cropWidth = x1 - x0
  const cropHeight = y1 - y0
  const crop = createCanvas(cropWidth, cropHeight)
  const cropContext = context2d(crop)
  // 底图可能是清晰化后放大过的画布：按它的实际像素取同一块
  const pixels = pixelSizeOf(source, { width, height })
  const sx = pixels.width / width
  const sy = pixels.height / height
  cropContext.drawImage(source, x0 * sx, y0 * sy, cropWidth * sx, cropHeight * sy, 0, 0, cropWidth, cropHeight)
  const rgba = cropContext.getImageData(0, 0, cropWidth, cropHeight).data
  cropContext.clearRect(0, 0, cropWidth, cropHeight)
  cropContext.imageSmoothingQuality = 'high'
  // 标记边缘稍微羽化，细化结果与原选区平滑过渡
  cropContext.filter = `blur(${Math.max(1, kx)}px)`
  cropContext.drawImage(hair, x0 / kx, y0 / ky, cropWidth / kx, cropHeight / ky, 0, 0, cropWidth, cropHeight)
  cropContext.filter = 'none'
  const hairData = cropContext.getImageData(0, 0, cropWidth, cropHeight).data
  const baseData = context.getImageData(x0, y0, cropWidth, cropHeight).data
  // 颜色分不开时退回的原选区：按放大倍数模糊一下，抹掉低分辨率选区放大后的台阶
  cropContext.clearRect(0, 0, cropWidth, cropHeight)
  cropContext.filter = `blur(${Math.max(1, (2 * width) / base.width)}px)`
  cropContext.drawImage(out, x0, y0, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight)
  cropContext.filter = 'none'
  const smoothData = cropContext.getImageData(0, 0, cropWidth, cropHeight).data
  const fallback = new Uint8ClampedArray(cropWidth * cropHeight)
  for (let index = 0; index < fallback.length; index += 1) {
    fallback[index] = smoothData[index * 4 + 3]
  }
  let protect: Uint8ClampedArray | null = null
  if (protectInterior) {
    // 选区模糊后仍几乎全不透明的地方就是内部（离边缘至少约 2 个模糊半径）
    cropContext.clearRect(0, 0, cropWidth, cropHeight)
    cropContext.filter = `blur(${Math.max(1, Math.max(width, height) / PROTECT_BLUR_DIVISOR)}px)`
    cropContext.drawImage(out, x0, y0, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight)
    cropContext.filter = 'none'
    const coreData = cropContext.getImageData(0, 0, cropWidth, cropHeight).data
    protect = new Uint8ClampedArray(cropWidth * cropHeight)
    for (let index = 0; index < protect.length; index += 1) {
      protect[index] = coreData[index * 4 + 3] >= 250 ? 255 : 0
    }
  }
  crop.width = 0
  const alpha = new Uint8ClampedArray(cropWidth * cropHeight)
  const unknown = new Uint8ClampedArray(cropWidth * cropHeight)
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = baseData[index * 4 + 3]
    unknown[index] = hairData[index * 4 + 3]
  }
  const message = await mattingWorker.call(
    {
      width: cropWidth,
      height: cropHeight,
      rgba,
      alpha,
      unknown,
      // 复制成普通数组：页面传来的可能是响应式代理，Worker 收不了
      reference: {
        foreground: (reference.foreground ?? []).map((color) => [color[0], color[1], color[2]] as const),
        background: (reference.background ?? []).map((color) => [color[0], color[1], color[2]] as const),
      },
      protect,
      fallback,
      hairReach,
    },
    protect
      ? [rgba.buffer, alpha.buffer, unknown.buffer, fallback.buffer, protect.buffer]
      : [rgba.buffer, alpha.buffer, unknown.buffer, fallback.buffer],
  )
  if (!(message.alpha instanceof Uint8ClampedArray) || !(message.colors instanceof Uint8ClampedArray)) {
    throw new Error('细化发丝没有返回结果')
  }
  const refined = new ImageData(cropWidth, cropHeight)
  for (let index = 0; index < message.alpha.length; index += 1) {
    refined.data[index * 4] = 255
    refined.data[index * 4 + 1] = 255
    refined.data[index * 4 + 2] = 255
    refined.data[index * 4 + 3] = message.alpha[index]
  }
  context.putImageData(refined, x0, y0)
  const colors = createCanvas(width, height)
  context2d(colors).putImageData(new ImageData(message.colors, cropWidth, cropHeight), x0, y0)
  return { mask: out, colors }
}

/** 把选区（alpha 画布）按 radius 模糊后取出 alpha；四边按边缘像素向外延伸，贴着图片边框的选区不会在边框上生出一圈。 */
function blurredAlpha(selection: HTMLCanvasElement, radius: number): Uint8ClampedArray {
  const width = selection.width
  const height = selection.height
  const sigma = Math.max(1, radius / 2)
  const pad = Math.ceil(sigma * 3)
  const padded = createCanvas(width + pad * 2, height + pad * 2)
  const padContext = context2d(padded)
  padContext.drawImage(selection, pad, pad)
  padContext.drawImage(selection, 0, 0, width, 1, pad, 0, width, pad)
  padContext.drawImage(selection, 0, height - 1, width, 1, pad, pad + height, width, pad)
  padContext.drawImage(padded, pad, 0, 1, height + pad * 2, 0, 0, pad, height + pad * 2)
  padContext.drawImage(padded, pad + width - 1, 0, 1, height + pad * 2, pad + width, 0, pad, height + pad * 2)
  const blurred = createCanvas(width, height)
  const blurContext = context2d(blurred)
  blurContext.filter = `blur(${sigma}px)`
  blurContext.drawImage(padded, -pad, -pad)
  blurContext.filter = 'none'
  padded.width = 0
  const data = blurContext.getImageData(0, 0, width, height).data
  const alpha = new Uint8ClampedArray(width * height)
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = data[index * 4 + 3]
  }
  blurred.width = 0
  return alpha
}

/**
 * 选区边缘一圈（同一坐标的 alpha 画布）：向内约 inner、向外约 outer 像素（这张画布的像素）。
 * 选区边缘常落在毛发里面，伸出去的毛在外侧，所以向外一般给得比向内宽。
 */
export function selectionEdgeBand(selection: HTMLCanvasElement, inner: number, outer: number): HTMLCanvasElement {
  const outerAlpha = blurredAlpha(selection, Math.max(1, outer))
  const innerAlpha = blurredAlpha(selection, Math.max(1, inner))
  return alphaToCanvas(edgeBand(outerAlpha, innerAlpha), selection.width, selection.height)
}

/** 自动细化毛边的宽度：按选区画布长边的比例，向内约 1.5%、向外约 4%（1600 宽的图约 24 px / 64 px）。 */
const AUTO_BAND_INNER = 0.015
const AUTO_BAND_OUTER = 0.04

/** 自动细化毛边用的边缘一圈（不用笔刷粗细，按图的大小定）。 */
export function autoEdgeBand(selection: HTMLCanvasElement): HTMLCanvasElement {
  const longSide = Math.max(selection.width, selection.height)
  return selectionEdgeBand(selection, longSide * AUTO_BAND_INNER, longSide * AUTO_BAND_OUTER)
}

/** 吸管取色范围的直径上限（原图像素）：再大就按这个取，免得一次读太多像素 */
const MAX_SAMPLE_DIAMETER = 401

/**
 * 吸管取参考色：以原图坐标 at 为圆心、radius（原图像素）为半径的圆内平均色。
 * 半径小于 1 时就是点到的那个像素附近 1 像素。
 */
export function sampleColor(
  source: CanvasImageSource,
  width: number,
  height: number,
  at: { x: number; y: number },
  radius: number,
): [number, number, number] {
  const size = Math.max(1, Math.min(MAX_SAMPLE_DIAMETER, Math.round(radius * 2) || 1, width, height))
  const canvas = createCanvas(size, size)
  const { width: sourceWidth, height: sourceHeight } = pixelSizeOf(source, { width, height })
  const kx = sourceWidth / width
  const ky = sourceHeight / height
  const x = Math.min(Math.max(0, at.x - size / 2), width - size)
  const y = Math.min(Math.max(0, at.y - size / 2), height - size)
  const context = context2d(canvas)
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, x * kx, y * ky, size * kx, size * ky, 0, 0, size, size)
  const data = context.getImageData(0, 0, size, size).data
  canvas.width = 0
  // 圆心按点到的位置算（贴近图片边缘时取色框被推回图内，圆心不在框中央）
  const centerX = at.x - x
  const centerY = at.y - y
  const limit = (size / 2) * (size / 2)
  const total = [0, 0, 0]
  let count = 0
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const dx = column + 0.5 - centerX
      const dy = row + 0.5 - centerY
      const index = (row * size + column) * 4
      if ((size > 2 && dx * dx + dy * dy > limit) || data[index + 3] === 0) {
        continue
      }
      total[0] += data[index]
      total[1] += data[index + 1]
      total[2] += data[index + 2]
      count += 1
    }
  }
  if (count === 0) {
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0]
  }
  return [Math.round(total[0] / count), Math.round(total[1] / count), Math.round(total[2] / count)]
}
