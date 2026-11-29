/**
 * 发丝 / 毛边的透明度细化（本地颜色模型抠图）：在「待定区」（用户涂过的发丝、选区边缘一圈）里，
 * 就近统计确定前景与确定背景的平均颜色 F、B，把每个像素的颜色投影到 F→B 这条线上得出透明度：
 * α = (I − B)·(F − B) / |F − B|²。胡须、绒毛这类细线比模型能分辨的还细，靠颜色能一根根算出来。
 * F、B 在缩小的网格上按多档半径的方框平均求（颜色在局部变化慢），透明度按原图分辨率逐像素算。
 */

/** 透明度 ≥ 它算确定前景，≤ 255 − 它算确定背景 */
const SURE_ALPHA = 242
/** F、B 网格的长边上限 */
const GRID_SIDE = 512
/** 估计主体色 / 背景色的几档方框半径（网格像素），从近到远 */
const RADII = [2, 6, 16, 48, 128]
/** 一格里至少要有这么多样本（以网格格子计）才算可信 */
const MIN_SUPPORT = 0.5
/** F 与 B 太接近（每通道约 6%）时颜色分不开，保留原来的透明度 */
const MIN_CONTRAST = 0.06 * 0.06 * 3
/** 投影结果两头各留一点死区：背景的杂色不至于留下一层薄雾，发丝本身也能到全不透明 */
const DEAD_ZONE = 0.06
/**
 * 背景杂色的幅度（0–1，约 10/255）。主体色和背景色越接近，同样的杂色投影出的透明度越大，
 * 死区按「杂色 ÷ 两色间距」放宽，最多到 MAX_DEAD_ZONE。
 */
const COLOR_NOISE = 0.04
const MAX_DEAD_ZONE = 0.3

/** 一维方框求和（不是平均）：每格 = 自己左右各 r 格之和，越界部分不计。 */
function boxSumRows(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const out = new Float32Array(source.length)
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    let sum = 0
    for (let x = 0; x < Math.min(width, radius + 1); x += 1) {
      sum += source[row + x]
    }
    for (let x = 0; x < width; x += 1) {
      out[row + x] = sum
      const add = x + radius + 1
      const remove = x - radius
      if (add < width) sum += source[row + add]
      if (remove >= 0) sum -= source[row + remove]
    }
  }
  return out
}

function boxSumColumns(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const out = new Float32Array(source.length)
  for (let x = 0; x < width; x += 1) {
    let sum = 0
    for (let y = 0; y < Math.min(height, radius + 1); y += 1) {
      sum += source[y * width + x]
    }
    for (let y = 0; y < height; y += 1) {
      out[y * width + x] = sum
      const add = y + radius + 1
      const remove = y - radius
      if (add < height) sum += source[add * width + x]
      if (remove >= 0) sum -= source[remove * width + x]
    }
  }
  return out
}

function boxSum(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  return boxSumColumns(boxSumRows(source, width, height, radius), width, height, radius)
}

/** 一层估计：每格的平均颜色（cells × 3，0–1），没有样本的格子是 NaN */
type ColorLevel = Float32Array

/**
 * 网格上每格的前景 / 背景平均颜色，按 RADII 每档半径各估一层（近处一层、远处一层……），
 * 每个像素之后在这些层里挑最能解释它的颜色：离得近的样本最准，近处没有样本时远处的兜底。
 */
function estimateColors(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
): {
  grid: number
  gridWidth: number
  gridHeight: number
  fgLevels: ColorLevel[]
  bgLevels: ColorLevel[]
  fgMean: [number, number, number] | null
  bgMean: [number, number, number] | null
} {
  const grid = Math.max(1, Math.ceil(Math.max(width, height) / GRID_SIDE))
  const gridWidth = Math.ceil(width / grid)
  const gridHeight = Math.ceil(height / grid)
  const cells = gridWidth * gridHeight
  // 每格累加：前景 / 背景的 RGB 之和与个数（个数按「占一格的比例」计）
  const sums = Array.from({ length: 8 }, () => new Float32Array(cells))
  const unit = 1 / (grid * grid)
  for (let y = 0; y < height; y += 1) {
    const cellRow = Math.floor(y / grid) * gridWidth
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      if (unknown[index] > 127) {
        continue
      }
      const a = alpha[index]
      const base = a >= SURE_ALPHA ? 0 : a <= 255 - SURE_ALPHA ? 4 : -1
      if (base < 0) {
        continue
      }
      const cell = cellRow + Math.floor(x / grid)
      sums[base][cell] += (rgba[index * 4] / 255) * unit
      sums[base + 1][cell] += (rgba[index * 4 + 1] / 255) * unit
      sums[base + 2][cell] += (rgba[index * 4 + 2] / 255) * unit
      sums[base + 3][cell] += unit
    }
  }
  const levels = (base: number): ColorLevel[] =>
    RADII.map((radius) => {
      const blurred = [0, 1, 2, 3].map((channel) => boxSum(sums[base + channel], gridWidth, gridHeight, radius))
      const level = new Float32Array(cells * 3).fill(Number.NaN)
      for (let cell = 0; cell < cells; cell += 1) {
        if (blurred[3][cell] >= MIN_SUPPORT) {
          level[cell * 3] = blurred[0][cell] / blurred[3][cell]
          level[cell * 3 + 1] = blurred[1][cell] / blurred[3][cell]
          level[cell * 3 + 2] = blurred[2][cell] / blurred[3][cell]
        }
      }
      return level
    })
  const mean = (base: number): [number, number, number] | null => {
    let count = 0
    const total = [0, 0, 0]
    for (let cell = 0; cell < cells; cell += 1) {
      count += sums[base + 3][cell]
      total[0] += sums[base][cell]
      total[1] += sums[base + 1][cell]
      total[2] += sums[base + 2][cell]
    }
    return count > 0 ? [total[0] / count, total[1] / count, total[2] / count] : null
  }
  return {
    grid,
    gridWidth,
    gridHeight,
    fgLevels: levels(0),
    bgLevels: levels(4),
    fgMean: mean(0),
    bgMean: mean(4),
  }
}

/** 去色时透明度的下限：太透明的像素反推出的颜色会被噪点放大，按这个值算 */
const MIN_DECONTAMINATE_ALPHA = 0.35
/** 每个像素最多用几档自动估计（从近到远，有样本的前几档） */
const AUTO_CANDIDATES = 3
/** 方向采样：从每格朝 8 个方向找最近有确定样本的那一格，最远找这么多格 */
const RAY_STEPS = 64
const RAY_DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
]

/**
 * 方向采样：从格子 (cx, cy) 朝 8 个方向各走到第一个有样本的格子，取那里的局部平均色（最近一档，
 * 约 5 × 5 格）写进 out。大范围平均在背景颜色杂（白墙、蓝盒子、深色家具挨在一起）时哪个都不像；
 * 最近那处的颜色更像这里实际的背景 / 主体。只取单格会被伸出待定区的同一根毛带偏，所以用局部平均。
 * 返回写了几个。
 */
function raySamples(cells: ColorLevel, cx: number, cy: number, gridWidth: number, gridHeight: number, out: Float32Array): number {
  let count = 0
  for (const [dx, dy] of RAY_DIRECTIONS) {
    let x = cx
    let y = cy
    for (let step = 0; step < RAY_STEPS; step += 1) {
      x += dx
      y += dy
      if (x < 0 || y < 0 || x >= gridWidth || y >= gridHeight) {
        break
      }
      const cell = (y * gridWidth + x) * 3
      if (!Number.isNaN(cells[cell])) {
        out[count * 3] = cells[cell]
        out[count * 3 + 1] = cells[cell + 1]
        out[count * 3 + 2] = cells[cell + 2]
        count += 1
        break
      }
    }
  }
  return count
}

/** 一个参考色（0–255 的 RGB） */
export type MattingColor = readonly [number, number, number]

/** 每种参考色最多手动取几个（逐像素要试每一对，太多会慢） */
export const MAX_REFERENCE_COLORS = 5

/**
 * 手动取的参考色：主体、背景各可取多个（边缘各处颜色不一样时，比如黑白花猫、发梢渐变）。
 * 附近有确定的主体 / 背景时，自动估计的颜色也一起参与比较。
 */
export interface MattingReference {
  foreground?: readonly MattingColor[]
  background?: readonly MattingColor[]
}

/** 细化结果：透明度，以及半透明处扣掉背景色后的颜色（RGBA，A 为 255 的像素才换色） */
export interface RefinedMatte {
  alpha: Uint8ClampedArray
  colors: Uint8ClampedArray
}

/** 像素比「这一对颜色按算出的透明度混合」暗至少这么多（亮度 0–1）才按阴影处理 */
const SHADOW_MARGIN = 0.03
/** 按色相投影时，像素色相离主体—背景连线的距离² 不超过两色色相间距² 的这么多倍才算（影子只变暗、色相仍在两者之间） */
const MAX_SHADOW_FIT_ERROR = 0.1
/** 主体色与背景色的色相（去掉亮度后）至少差这么多才能用色相判断 */
const MIN_CHROMA_CONTRAST = 0.0025

/**
 * 贴边阴影的透明度：毛在阴影里变暗时（爪子与地板交界的暗影、腿边背光的毛），按 RGB 投影会被判成背景，
 * 主体与外圈毛之间断出一道缝、或者腿边一串小黑点。阴影只变暗、不改色相，所以去掉亮度（各通道除以
 * 三通道之和）再投影一次：影子的色相像主体（灰白毛）就判回主体。不是阴影、或两色色相分不开时返回 null。
 * 只在像素比「这一对按 rgbRatio 混合出的颜色」明显暗时才按阴影判（腿边背光的毛和橙色地板一样暗，
 * 但比「白毛混一点地板」暗得多）；色相也要真的落在两色之间的连线附近：橄榄绿夹在奶油色与深绿之间
 * 时亮度不比混合色暗，深棕杂物的色相离白毛—蓝墙连线很远，都不会被当成影子判回主体。
 */
function shadowRatio(
  red: number,
  green: number,
  blue: number,
  fg: Float32Array,
  fgOffset: number,
  bg: Float32Array,
  bgOffset: number,
  rgbRatio: number,
): number | null {
  const luma = (r: number, g: number, b: number) => r * 0.299 + g * 0.587 + b * 0.114
  const pixelLuma = luma(red, green, blue)
  const fgLuma = luma(fg[fgOffset], fg[fgOffset + 1], fg[fgOffset + 2])
  const bgLuma = luma(bg[bgOffset], bg[bgOffset + 1], bg[bgOffset + 2])
  const mixedLuma = bgLuma + (fgLuma - bgLuma) * Math.min(1, Math.max(0, rgbRatio))
  if (pixelLuma > mixedLuma - SHADOW_MARGIN) {
    return null
  }
  const chroma = (r: number, g: number, b: number): [number, number, number] => {
    const sum = r + g + b + 1e-3
    return [r / sum, g / sum, b / sum]
  }
  const p = chroma(red, green, blue)
  const f = chroma(fg[fgOffset], fg[fgOffset + 1], fg[fgOffset + 2])
  const b = chroma(bg[bgOffset], bg[bgOffset + 1], bg[bgOffset + 2])
  const d = [f[0] - b[0], f[1] - b[1], f[2] - b[2]]
  const contrast = d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
  if (contrast < MIN_CHROMA_CONTRAST) {
    return null
  }
  const ratio = ((p[0] - b[0]) * d[0] + (p[1] - b[1]) * d[1] + (p[2] - b[2]) * d[2]) / contrast
  const t = Math.min(1, Math.max(0, ratio))
  const error = (p[0] - b[0] - t * d[0]) ** 2 + (p[1] - b[1] - t * d[1]) ** 2 + (p[2] - b[2] - t * d[2]) ** 2
  return error <= contrast * MAX_SHADOW_FIT_ERROR ? ratio : null
}

/**
 * 某档估计在像素 (x, y) 处的颜色：按周围四格的中心双线性插值（没有样本的格子不参与，权重重新归一），
 * 格子之间平滑过渡，结果不会一格一格地跳。四格都没有样本时返回 false。
 */
function sampleLevel(
  level: ColorLevel,
  gx: number,
  gy: number,
  gridWidth: number,
  gridHeight: number,
  out: Float32Array,
  offset: number,
): boolean {
  const x0 = Math.max(0, Math.min(gridWidth - 1, Math.floor(gx)))
  const y0 = Math.max(0, Math.min(gridHeight - 1, Math.floor(gy)))
  const x1 = Math.min(gridWidth - 1, x0 + 1)
  const y1 = Math.min(gridHeight - 1, y0 + 1)
  const fx = Math.max(0, Math.min(1, gx - x0))
  const fy = Math.max(0, Math.min(1, gy - y0))
  let r = 0
  let g = 0
  let b = 0
  let weight = 0
  const add = (cx: number, cy: number, w: number) => {
    const cell = (cy * gridWidth + cx) * 3
    if (w <= 0 || Number.isNaN(level[cell])) {
      return
    }
    r += level[cell] * w
    g += level[cell + 1] * w
    b += level[cell + 2] * w
    weight += w
  }
  add(x0, y0, (1 - fx) * (1 - fy))
  add(x1, y0, fx * (1 - fy))
  add(x0, y1, (1 - fx) * fy)
  add(x1, y1, fx * fy)
  if (weight <= 0) {
    return false
  }
  out[offset] = r / weight
  out[offset + 1] = g / weight
  out[offset + 2] = b / weight
  return true
}

/** 引导滤波的窗口半径（像素）与正则：窗口里原图越平（白毛对白墙），透明度越被抹平 */
const GUIDED_RADIUS = 4
const GUIDED_EPSILON = 0.002

/**
 * 用原图（灰度）当参照对透明度做引导滤波：每个小窗口里把透明度拟合成「原图亮度的线性函数」。
 * 原图上有边（深色背景前的白毛）时透明度跟着边走，细毛保得住；原图上没边（白毛对白墙、
 * 同色区域）时就是平滑，逐像素挑颜色对造成的方块、棋盘格被抹掉。只改待定区里的像素。
 */
function smoothAlpha(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
  protect?: ArrayLike<number>,
): void {
  const size = width * height
  const guide = new Float32Array(size)
  const value = new Float32Array(size)
  const ones = new Float32Array(size).fill(1)
  for (let index = 0; index < size; index += 1) {
    guide[index] = (rgba[index * 4] * 0.299 + rgba[index * 4 + 1] * 0.587 + rgba[index * 4 + 2] * 0.114) / 255
    value[index] = out[index] / 255
  }
  const r = GUIDED_RADIUS
  const count = boxSum(ones, width, height, r)
  const meanOf = (source: Float32Array): Float32Array => {
    const summed = boxSum(source, width, height, r)
    for (let index = 0; index < size; index += 1) {
      summed[index] /= count[index]
    }
    return summed
  }
  const product = (a: Float32Array, b: Float32Array): Float32Array => {
    const result = new Float32Array(size)
    for (let index = 0; index < size; index += 1) {
      result[index] = a[index] * b[index]
    }
    return result
  }
  const meanI = meanOf(guide)
  const meanP = meanOf(value)
  const meanII = meanOf(product(guide, guide))
  const meanIP = meanOf(product(guide, value))
  const a = new Float32Array(size)
  const b = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    const variance = meanII[index] - meanI[index] * meanI[index]
    const covariance = meanIP[index] - meanI[index] * meanP[index]
    a[index] = covariance / (variance + GUIDED_EPSILON)
    b[index] = meanP[index] - a[index] * meanI[index]
  }
  const meanA = meanOf(a)
  const meanB = meanOf(b)
  for (let index = 0; index < size; index += 1) {
    const weight = unknown[index] / 255
    if (weight <= 0) {
      continue
    }
    const filtered = Math.min(1, Math.max(0, meanA[index] * guide[index] + meanB[index])) * 255
    let next = Math.round(out[index] + (filtered - out[index]) * weight)
    if (protect && protect[index] > 127 && next < alpha[index]) {
      next = alpha[index]
    }
    out[index] = next
  }
}

/** 去色后的颜色再在这个半径（像素）内按「透明度 × 去色程度」加权平均：相邻像素挑到的主体色不同（阴影里的暗毛、亮毛），
 * 不平均时去色后的颜色忽明忽暗，半透明的毛边在深色底上看着像一串小洞 */
const COLOR_SMOOTH_RADIUS = 3

/** 去色后的颜色离挑中的主体色最多差这么多（0–1，各通道合起来的距离） */
const MAX_UNMIX_DEVIATION = 0.06

/**
 * 半透明的像素去色：像素色 = α·主体色 + (1 − α)·背景色，反推出主体色，换到别的底色上时毛边
 * 不再泛着原背景的颜色；很透明的像素反推不准（会把噪点放大成彩色光晕），逐渐改用挑中的主体色。
 * 反推的颜色离挑中的主体色最多差 MAX_UNMIX_DEVIATION：透明度估低了时公式会沿「远离背景色」一路推到
 * 反色（白毛压在橙色地板上推成深蓝），看着像毛里被挖了洞，限幅后只做到接近主体色为止。
 * pairs 是每个像素挑中的主体色、背景色，blends 是去色程度（随标记深浅与可信度）。
 */
function decontaminate(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  pairs: Uint8ClampedArray,
  blends: Uint8ClampedArray,
  colors: Uint8ClampedArray,
): void {
  const size = out.length
  // 先算每个像素去色后的「干净颜色」与权重，再加权平滑，最后按去色程度与原像素混合
  const clean = [new Float32Array(size), new Float32Array(size), new Float32Array(size)]
  const weights = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    const blend = blends[index] / 255
    const finalAlpha = out[index] / 255
    if (blend <= 0 || finalAlpha <= 0.02 || finalAlpha >= 0.98) {
      continue
    }
    const trust = Math.min(1, finalAlpha / MIN_DECONTAMINATE_ALPHA)
    const divisor = Math.max(MIN_DECONTAMINATE_ALPHA, finalAlpha)
    const unmixed = [0, 0, 0]
    let deviation = 0
    for (let channel = 0; channel < 3; channel += 1) {
      const f = pairs[index * 6 + channel] / 255
      const b = pairs[index * 6 + 3 + channel] / 255
      const pixel = rgba[index * 4 + channel] / 255
      unmixed[channel] = Math.min(1, Math.max(0, b + (pixel - b) / divisor))
      deviation += (unmixed[channel] - f) * (unmixed[channel] - f)
    }
    // 离主体色太远就往主体色拉回到限幅处
    const pull = Math.min(1, MAX_UNMIX_DEVIATION / Math.max(1e-6, Math.sqrt(deviation)))
    const weight = finalAlpha * blend
    weights[index] = weight
    for (let channel = 0; channel < 3; channel += 1) {
      const f = pairs[index * 6 + channel] / 255
      const limited = f + (unmixed[channel] - f) * pull
      clean[channel][index] = (f + (limited - f) * trust) * weight
    }
  }
  const weightSum = boxSum(weights, width, height, COLOR_SMOOTH_RADIUS)
  const sums = clean.map((channel) => boxSum(channel, width, height, COLOR_SMOOTH_RADIUS))
  for (let index = 0; index < size; index += 1) {
    if (weights[index] <= 0 || weightSum[index] <= 0) {
      continue
    }
    const blend = blends[index] / 255
    for (let channel = 0; channel < 3; channel += 1) {
      const pixel = rgba[index * 4 + channel] / 255
      const smoothed = sums[channel][index] / weightSum[index]
      colors[index * 4 + channel] = Math.round((pixel + (smoothed - pixel) * blend) * 255)
    }
    colors[index * 4 + 3] = 255
  }
}

/**
 * 细化透明度：unknown 大于 0 的像素按颜色重算，按 unknown 的深浅与原值过渡（标记边缘不留硬边），
 * 其余保持 alpha 原值；unknown 过半的像素不当取色样本。都是原图尺寸的 0–255。
 * 每个像素的候选主体色 / 背景色 = 近、中、远几档自动估计（插值到这个像素）+ 手动取的，
 * 在所有组合里挑最能解释它的一对（像素色离 F—B 连线的距离，按两色间距归一化：主体色和背景色
 * 本来就接近的一对不可信，否则背景上稍偏主体色的杂色会被当成半透明的毛，留下一层薄雾），
 * 再按这一对投影出透明度。两色越接近，越不信这次重算（逐渐退回原来的透明度，不会一刀切出方块）。
 * 同时给半透明的像素去色：像素色 = α·主体色 + (1 − α)·背景色，反推出主体色，
 * 换到别的底色上时毛边不再泛着原背景的颜色；很透明的像素反推不准，逐渐改用这一对的主体色。
 * protect 给了时，其中大于 127 的像素（选区内部）只许升高透明度、不许降低。
 * fallback 给了时，待定区里颜色分不开、退回原值的那部分用它（平滑过的原选区）代替原值：
 * 模型的选区是低分辨率放大来的，边上一级级台阶，直接退回会留下方块。
 */
export function refineMatte(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
  reference: MattingReference = {},
  protect?: ArrayLike<number>,
  fallback?: ArrayLike<number>,
): RefinedMatte {
  const out = new Uint8ClampedArray(width * height)
  const colors = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < out.length; index += 1) {
    out[index] = alpha[index]
  }
  const { grid, gridWidth, gridHeight, fgLevels, bgLevels, fgMean, bgMean } = estimateColors(
    rgba,
    width,
    height,
    alpha,
    unknown,
  )
  const pickedF = (reference.foreground ?? []).slice(0, MAX_REFERENCE_COLORS)
  const pickedB = (reference.background ?? []).slice(0, MAX_REFERENCE_COLORS)
  if ((!fgMean && pickedF.length === 0) || (!bgMean && pickedB.length === 0)) {
    // 主体色、背景色都要知道（附近有样本或手动取了），才能分出发丝和背景
    return { alpha: out, colors }
  }
  // 候选表：这个像素的自动估计（最多 AUTO_CANDIDATES 档，都没有时用整张平均）、方向采样（最多 8 个）、手动取的
  const rayCount = RAY_DIRECTIONS.length
  const fgTable = new Float32Array((AUTO_CANDIDATES + rayCount + pickedF.length) * 3)
  const bgTable = new Float32Array((AUTO_CANDIDATES + rayCount + pickedB.length) * 3)
  // 方向采样按格缓存（同一格里的像素共用）
  const fgRays = new Map<number, Float32Array>()
  const bgRays = new Map<number, Float32Array>()
  const raysOf = (cache: Map<number, Float32Array>, cellsOf: ColorLevel, cx: number, cy: number): Float32Array => {
    const key = cy * gridWidth + cx
    let found = cache.get(key)
    if (!found) {
      const buffer = new Float32Array(rayCount * 3)
      found = buffer.subarray(0, raySamples(cellsOf, cx, cy, gridWidth, gridHeight, buffer) * 3)
      cache.set(key, found)
    }
    return found
  }
  const fill = (
    table: Float32Array,
    levelsOf: ColorLevel[],
    meanColor: [number, number, number] | null,
    picked: readonly MattingColor[],
    gx: number,
    gy: number,
    rays: Float32Array,
  ): number => {
    let count = 0
    for (const level of levelsOf) {
      if (count >= AUTO_CANDIDATES) {
        break
      }
      if (sampleLevel(level, gx, gy, gridWidth, gridHeight, table, count * 3)) {
        count += 1
      }
    }
    if (count === 0 && meanColor && picked.length === 0) {
      table[0] = meanColor[0]
      table[1] = meanColor[1]
      table[2] = meanColor[2]
      count = 1
    }
    table.set(rays, count * 3)
    count += rays.length / 3
    for (const color of picked) {
      table[count * 3] = color[0] / 255
      table[count * 3 + 1] = color[1] / 255
      table[count * 3 + 2] = color[2] / 255
      count += 1
    }
    return count
  }
  // 每个像素挑中的那一对颜色（主体 RGB、背景 RGB，0–255）与去色程度，滤波后去色用
  const pairs = new Uint8ClampedArray(width * height * 6)
  const blends = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    const gy = (y + 0.5) / grid - 0.5
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const weight = unknown[index] / 255
      if (weight <= 0) {
        continue
      }
      const gx = (x + 0.5) / grid - 0.5
      const cx = Math.min(gridWidth - 1, Math.floor(x / grid))
      const cy = Math.min(gridHeight - 1, Math.floor(y / grid))
      const fgCount = fill(fgTable, fgLevels, fgMean, pickedF, gx, gy, raysOf(fgRays, fgLevels[0], cx, cy))
      const bgCount = fill(bgTable, bgLevels, bgMean, pickedB, gx, gy, raysOf(bgRays, bgLevels[0], cx, cy))
      const red = rgba[index * 4] / 255
      const green = rgba[index * 4 + 1] / 255
      const blue = rgba[index * 4 + 2] / 255
      let bestError = Number.POSITIVE_INFINITY
      let bestRatio = 0
      let bestContrast = 1
      let bestF = -1
      let bestB = -1
      for (let f = 0; f < fgCount; f += 1) {
        for (let b = 0; b < bgCount; b += 1) {
          const br = bgTable[b * 3]
          const bgn = bgTable[b * 3 + 1]
          const bb = bgTable[b * 3 + 2]
          const dr = fgTable[f * 3] - br
          const dg = fgTable[f * 3 + 1] - bgn
          const db = fgTable[f * 3 + 2] - bb
          const contrast = dr * dr + dg * dg + db * db
          if (contrast < MIN_CONTRAST * 0.25) {
            continue
          }
          const ratio = ((red - br) * dr + (green - bgn) * dg + (blue - bb) * db) / contrast
          const t = Math.min(1, Math.max(0, ratio))
          const er = red - br - t * dr
          const eg = green - bgn - t * dg
          const eb = blue - bb - t * db
          const error = (er * er + eg * eg + eb * eb) / contrast
          if (error < bestError) {
            bestError = error
            bestRatio = ratio
            bestContrast = contrast
            bestF = f
            bestB = b
          }
        }
      }
      // 退回的原值：平滑过的原选区按标记深浅过渡（标记边上仍接回原值，不留缝）
      const original = fallback ? alpha[index] + (fallback[index] - alpha[index]) * weight : alpha[index]
      if (bestB < 0) {
        // 一对都分不开：只退回原值
        out[index] = Math.max(Math.round(original), protect && protect[index] > 127 ? alpha[index] : 0)
        continue
      }
      // 两色越接近越不信：间距在 MIN_CONTRAST 的 0.25–2 倍之间时，重算的分量从 0 渐变到 1
      const confidence = Math.min(1, Math.max(0, (bestContrast - MIN_CONTRAST * 0.25) / (MIN_CONTRAST * 1.75)))
      const deadZone = Math.min(MAX_DEAD_ZONE, Math.max(DEAD_ZONE, COLOR_NOISE / Math.sqrt(bestContrast)))
      // 比这一对主体色、背景色都暗的像素多半是贴边的阴影：只看色相再判一次，取两者中更像主体的那个
      const shadow = shadowRatio(red, green, blue, fgTable, bestF * 3, bgTable, bestB * 3, bestRatio)
      const ratio = Math.max(bestRatio, shadow ?? Number.NEGATIVE_INFINITY)
      const value = Math.min(1, Math.max(0, (ratio - deadZone) / (1 - deadZone * 2)))
      const blend = weight * confidence
      out[index] = Math.round(original + (value * 255 - original) * blend)
      // 选区内部（离边缘有一段距离）受保护：只许变得更不透明，不会被当成背景去掉
      if (protect && protect[index] > 127 && out[index] < alpha[index]) {
        out[index] = alpha[index]
      }
      // 记下这一对颜色与去色程度，等引导滤波之后按最终透明度去色。按阴影判回主体的像素本身就是暗处的毛，
      // 主体色记成它自己：去色只在它附近微调，不会被拉向亮处的白毛、在暗边上留下一块块浅斑
      const shaded = shadow !== null && shadow > bestRatio
      for (let channel = 0; channel < 3; channel += 1) {
        pairs[index * 6 + channel] = shaded
          ? rgba[index * 4 + channel]
          : Math.round(fgTable[bestF * 3 + channel] * 255)
        pairs[index * 6 + 3 + channel] = Math.round(bgTable[bestB * 3 + channel] * 255)
      }
      blends[index] = Math.round(blend * 255)
    }
  }
  smoothAlpha(rgba, width, height, out, alpha, unknown, protect)
  // 在引导滤波之后：滤波会按一块浅色背景的边「学」出「亮 = 不透明」，把刚判掉的里面又填回来
  dropBackgroundHaze(rgba, width, height, out, fallback ?? alpha, unknown, blends)
  decontaminate(rgba, width, height, out, pairs, blends, colors)
  return { alpha: out, colors }
}

/** 「旁边的背景」取多大一块（像素半径） */
const NEAR_BACKGROUND_RADIUS = 8
/** 旁边的背景像素至少占这块的这么多，才拿它来比 */
const NEAR_BACKGROUND_SUPPORT = 0.3
/** 「和旁边背景一个颜色」最多判几轮（每轮往里推进约 NEAR_BACKGROUND_RADIUS 像素） */
const NEAR_BACKGROUND_PASSES = 4
/** 待定区里算作「多半是背景」的透明度上限（0–255） */
const PROBABLE_BACKGROUND_ALPHA = 77
/** 像素与旁边背景色的距离（0–1，三通道合起来）：低于前者当背景，高于后者照留，中间渐变 */
const NEAR_BACKGROUND_SAME = 0.05
const NEAR_BACKGROUND_DIFFERENT = 0.12
/** 细纹理（亮度减去 3 × 3 平滑后的差，5 × 5 内取最大，0–255）：低于前者算平滑，高于后者算有毛，中间渐变 */
const TEXTURE_FLAT = 4
const TEXTURE_HAIRY = 9
/** 离原选区这么近（像素）以内不按纹理判：拍糊了的毛边本身就平滑 */
const TEXTURE_EXEMPT_RADIUS = 8

/** 每个像素在 (2r + 1)² 方块里的最大值（先横后竖） */
function boxMax(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const rows = new Float32Array(source.length)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let best = 0
      for (let k = Math.max(0, x - radius); k <= Math.min(width - 1, x + radius); k += 1) {
        best = Math.max(best, source[y * width + k])
      }
      rows[y * width + x] = best
    }
  }
  const out = new Float32Array(source.length)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let best = 0
      for (let k = Math.max(0, y - radius); k <= Math.min(height - 1, y + radius); k += 1) {
        best = Math.max(best, rows[k * width + x])
      }
      out[y * width + x] = best
    }
  }
  return out
}

/** 细纹理：亮度与 3 × 3 平滑后之差的绝对值，再在 5 × 5 内取最大（细毛、胡须很高，虚化的背景、浅墙很低） */
function fineTexture(rgba: ArrayLike<number>, width: number, height: number): Float32Array {
  const size = width * height
  const luma = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    luma[index] = rgba[index * 4] * 0.299 + rgba[index * 4 + 1] * 0.587 + rgba[index * 4 + 2] * 0.114
  }
  const blurred = boxSum(luma, width, height, 1)
  const detail = new Float32Array(size)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // 边上的方块不满 9 格：按实际格数平均
      const cols = Math.min(width - 1, x + 1) - Math.max(0, x - 1) + 1
      const rows = Math.min(height - 1, y + 1) - Math.max(0, y - 1) + 1
      const index = y * width + x
      detail[index] = Math.abs(luma[index] - blurred[index] / (cols * rows))
    }
  }
  return boxMax(detail, width, height, 2)
}

/**
 * 去掉原选区外面的背景「薄雾」：浅色墙、白柜子贴着白毛时，紧挨着的那片背景整个落在待定区里，没有确定的
 * 背景样本；按远处更深的背景色算，浅色正好落在「白毛—深色背景」连线中间，被判成半透明的毛，留下灰雾。
 * 原选区外面（alpha 小于一半）、按颜色重算过（blends 是重算的分量）的像素再过两道判断，任一道说是背景就去掉：
 * ① 和旁边（半径 NEAR_BACKGROUND_RADIUS）多半是背景的像素（原选区外且算出来很透明，或确定背景）平均色几乎一样，
 *    判掉的下一轮也当样本，最多 NEAR_BACKGROUND_PASSES 轮；
 * ② 没有细纹理：伸出去的毛、胡须都是一根根的细线，平滑的一块只能是背景（离原选区很近的不按这条，
 *    拍糊的毛边本身就平滑）。
 */
function dropBackgroundHaze(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  selection: ArrayLike<number>,
  unknown: ArrayLike<number>,
  blends: ArrayLike<number>,
): void {
  const size = width * height
  const original = Uint8ClampedArray.from(out)
  // 原选区用平滑过的（模型选区是低分辨率放大来的，边上一级级台阶，直接按它判会切出锯齿）
  const alpha = selection
  // 每个像素「留下几成」，两道判断取小；只看原选区外、待定区里、还没完全透明的像素
  const keep = new Float32Array(size).fill(1)
  const inside = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    inside[index] = alpha[index] / 255
  }
  const eligible = (index: number) => unknown[index] > 0 && original[index] > 0 && alpha[index] < 128
  const apply = () => {
    for (let index = 0; index < size; index += 1) {
      if (eligible(index)) {
        // 越在原选区外面越按这两条判（原选区边上半透明的地方逐渐过渡）；颜色分不开、退回原选区的像素
        // （blends 低）不是「按远处背景算错了」，不动
        const outside = 1 - alpha[index] / 128
        const trust = blends[index] / 255
        out[index] = Math.round(original[index] * (1 - outside * trust * (1 - keep[index])))
      }
    }
  }
  // ② 细纹理：离原选区稍远处平滑的一块是背景（原选区按半径 TEXTURE_EXEMPT_RADIUS 方框平均两次，大于 0 就是挨着）
  const nearArea = (TEXTURE_EXEMPT_RADIUS * 2 + 1) ** 2
  const near = boxSum(boxSum(inside, width, height, TEXTURE_EXEMPT_RADIUS), width, height, TEXTURE_EXEMPT_RADIUS)
  const texture = fineTexture(rgba, width, height)
  for (let index = 0; index < size; index += 1) {
    if (!eligible(index)) {
      continue
    }
    const hairy = Math.min(1, Math.max(0, (texture[index] - TEXTURE_FLAT) / (TEXTURE_HAIRY - TEXTURE_FLAT)))
    // 挨着原选区时这条逐渐不算（nearness 0.1 以上完全不算）
    const nearness = near[index] / (nearArea * nearArea)
    const textureWeight = Math.max(0, 1 - nearness / 0.1)
    keep[index] = 1 - textureWeight * (1 - hairy)
  }
  apply()
  // ① 和旁边多半是背景的像素一个颜色：判掉的像素下一轮也当背景样本，一整片浅墙从远处一路判到贴着毛的地方
  const windowSize = (NEAR_BACKGROUND_RADIUS * 2 + 1) ** 2
  for (let pass = 0; pass < NEAR_BACKGROUND_PASSES; pass += 1) {
    const sums = [new Float32Array(size), new Float32Array(size), new Float32Array(size), new Float32Array(size)]
    for (let index = 0; index < size; index += 1) {
      if (alpha[index] > 255 - SURE_ALPHA || out[index] > PROBABLE_BACKGROUND_ALPHA) {
        continue
      }
      sums[0][index] = rgba[index * 4] / 255
      sums[1][index] = rgba[index * 4 + 1] / 255
      sums[2][index] = rgba[index * 4 + 2] / 255
      sums[3][index] = 1
    }
    const [red, green, blue, count] = sums.map((channel) => boxSum(channel, width, height, NEAR_BACKGROUND_RADIUS))
    let changed = false
    const offset = NEAR_BACKGROUND_RADIUS
    for (let index = 0; index < size; index += 1) {
      if (!eligible(index)) {
        continue
      }
      // 以它为中心、以及往上下左右各挪一个半径的五块里分别比，取最像的那块：贴着毛的那一列（一侧全是毛）、
      // 两种背景交界处（平均色哪边都不像）也能和同一侧的背景比上
      const x = index % width
      const y = (index - x) / width
      let distance = Number.POSITIVE_INFINITY
      for (const [ox, oy] of [[0, 0], [offset, 0], [-offset, 0], [0, offset], [0, -offset]]) {
        const sx = x + ox
        const sy = y + oy
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) {
          continue
        }
        const at = sy * width + sx
        if (count[at] < windowSize * NEAR_BACKGROUND_SUPPORT) {
          continue
        }
        const dr = rgba[index * 4] / 255 - red[at] / count[at]
        const dg = rgba[index * 4 + 1] / 255 - green[at] / count[at]
        const db = rgba[index * 4 + 2] / 255 - blue[at] / count[at]
        distance = Math.min(distance, Math.sqrt(dr * dr + dg * dg + db * db))
      }
      if (!Number.isFinite(distance)) {
        continue
      }
      const same = Math.min(1, Math.max(0, (distance - NEAR_BACKGROUND_SAME) / (NEAR_BACKGROUND_DIFFERENT - NEAR_BACKGROUND_SAME)))
      if (same < keep[index] - 0.01) {
        keep[index] = same
        changed = true
      }
    }
    if (!changed) {
      break
    }
    apply()
  }
}

/** 只要透明度（见 refineMatte）。 */
export function refineAlpha(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
  reference: MattingReference = {},
  protect?: ArrayLike<number>,
  fallback?: ArrayLike<number>,
): Uint8ClampedArray {
  return refineMatte(rgba, width, height, alpha, unknown, reference, protect, fallback).alpha
}

/**
 * 选区边缘一圈：outer 是按「向外宽度」模糊过的选区透明度，inner 是按「向内宽度」模糊过的（0–255，
 * 由调用方用画布滤镜算好）。outer 大于 lowAlpha（选区向外扩出去的范围）且 inner 小于 highAlpha
 * （还没深入内部）的像素算一圈。两边宽度可以不同：毛发多往外长，所以向外通常给得更宽。
 */
export function edgeBand(
  outer: ArrayLike<number>,
  inner: ArrayLike<number> = outer,
  lowAlpha = 12,
  highAlpha = 243,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(outer.length)
  for (let index = 0; index < outer.length; index += 1) {
    out[index] = outer[index] > lowAlpha && inner[index] < highAlpha ? 255 : 0
  }
  return out
}
