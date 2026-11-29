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
/** 依次尝试的方框半径（网格像素）：近处有样本就用近处的 */
const RADII = [2, 6, 16, 48, 128]
/** 一格里至少要有这么多样本（以网格格子计）才算可信 */
const MIN_SUPPORT = 0.5
/** F 与 B 太接近（每通道约 6%）时颜色分不开，保留原来的透明度 */
const MIN_CONTRAST = 0.06 * 0.06 * 3
/** 投影结果两头各留一点死区：背景的杂色不至于留下一层薄雾，发丝本身也能到全不透明 */
const DEAD_ZONE = 0.06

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

/** 网格上每格的前景 / 背景平均颜色（0–1）；找不到样本的格子用整张的平均。 */
function estimateColors(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
): { grid: number; gridWidth: number; fg: Float32Array; bg: Float32Array; fgSampled: boolean; bgSampled: boolean } {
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
  const fg = new Float32Array(cells * 3).fill(Number.NaN)
  const bg = new Float32Array(cells * 3).fill(Number.NaN)
  const fill = (target: Float32Array, base: number) => {
    let remaining = cells
    for (const radius of RADII) {
      if (remaining === 0) {
        break
      }
      const blurred = [0, 1, 2, 3].map((channel) => boxSum(sums[base + channel], gridWidth, gridHeight, radius))
      for (let cell = 0; cell < cells; cell += 1) {
        if (!Number.isNaN(target[cell * 3]) || blurred[3][cell] < MIN_SUPPORT) {
          continue
        }
        target[cell * 3] = blurred[0][cell] / blurred[3][cell]
        target[cell * 3 + 1] = blurred[1][cell] / blurred[3][cell]
        target[cell * 3 + 2] = blurred[2][cell] / blurred[3][cell]
        remaining -= 1
      }
    }
    if (remaining > 0) {
      // 近处都没有样本：用整张的平均（整张也没有就当灰色，之后会因对比不足而保留原透明度）
      let count = 0
      const total = [0, 0, 0]
      for (let cell = 0; cell < cells; cell += 1) {
        count += sums[base + 3][cell]
        total[0] += sums[base][cell]
        total[1] += sums[base + 1][cell]
        total[2] += sums[base + 2][cell]
      }
      const mean = count > 0 ? total.map((value) => value / count) : [0.5, 0.5, 0.5]
      for (let cell = 0; cell < cells; cell += 1) {
        if (Number.isNaN(target[cell * 3])) {
          target[cell * 3] = mean[0]
          target[cell * 3 + 1] = mean[1]
          target[cell * 3 + 2] = mean[2]
        }
      }
    }
  }
  fill(fg, 0)
  fill(bg, 4)
  return {
    grid,
    gridWidth,
    fg,
    bg,
    fgSampled: sums[3].some((value) => value > 0),
    bgSampled: sums[7].some((value) => value > 0),
  }
}

/** 去色时透明度的下限：太透明的像素反推出的颜色会被噪点放大，按这个值算 */
const MIN_DECONTAMINATE_ALPHA = 0.15

/** 手动指定的参考色（0–255 的 RGB）；不给的那个按附近颜色自动估计 */
export interface MattingReference {
  foreground?: readonly [number, number, number] | null
  background?: readonly [number, number, number] | null
}

/** 细化结果：透明度，以及半透明处扣掉背景色后的颜色（RGBA，A 为 255 的像素才换色） */
export interface RefinedMatte {
  alpha: Uint8ClampedArray
  colors: Uint8ClampedArray
}

/**
 * 细化透明度：unknown 大于 0 的像素按颜色重算，按 unknown 的深浅与原值过渡（标记边缘不留硬边），
 * 其余保持 alpha 原值；unknown 过半的像素不当取色样本。都是原图尺寸的 0–255。
 * 只在 F、B 颜色分得开时重算，分不开（例如白胡须压在白墙上）的地方保留原来的透明度。
 * 同时给半透明的像素去色：像素色 = α·主体色 + (1 − α)·背景色，反推出主体色，
 * 换到别的底色上时毛边不再泛着原背景的颜色。
 * reference 给了主体色 / 背景色时整片都用它（自动估计不准、或想按某个颜色去边时用）。
 */
export function refineMatte(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
  reference: MattingReference = {},
): RefinedMatte {
  const out = new Uint8ClampedArray(width * height)
  const colors = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < out.length; index += 1) {
    out[index] = alpha[index]
  }
  const { grid, gridWidth, fg, bg, fgSampled, bgSampled } = estimateColors(rgba, width, height, alpha, unknown)
  const fixColor = (target: Float32Array, color: readonly [number, number, number] | null | undefined) => {
    if (color) {
      for (let cell = 0; cell < target.length; cell += 3) {
        target[cell] = color[0] / 255
        target[cell + 1] = color[1] / 255
        target[cell + 2] = color[2] / 255
      }
    }
  }
  fixColor(fg, reference.foreground)
  fixColor(bg, reference.background)
  if (!(fgSampled || reference.foreground) || !(bgSampled || reference.background)) {
    // 主体色、背景色都要知道（附近有样本或手动指定），才能分出发丝和背景
    return { alpha: out, colors }
  }
  for (let y = 0; y < height; y += 1) {
    const cellRow = Math.floor(y / grid) * gridWidth
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const weight = unknown[index] / 255
      if (weight <= 0) {
        continue
      }
      const cell = (cellRow + Math.floor(x / grid)) * 3
      let dot = 0
      let contrast = 0
      for (let channel = 0; channel < 3; channel += 1) {
        const f = fg[cell + channel]
        const b = bg[cell + channel]
        const d = f - b
        dot += (rgba[index * 4 + channel] / 255 - b) * d
        contrast += d * d
      }
      if (contrast < MIN_CONTRAST) {
        continue
      }
      const value = Math.min(1, Math.max(0, (dot / contrast - DEAD_ZONE) / (1 - DEAD_ZONE * 2)))
      out[index] = Math.round(alpha[index] + (value * 255 - alpha[index]) * weight)
      const finalAlpha = out[index] / 255
      if (finalAlpha <= 0.02 || finalAlpha >= 0.98) {
        continue
      }
      const divisor = Math.max(MIN_DECONTAMINATE_ALPHA, finalAlpha)
      for (let channel = 0; channel < 3; channel += 1) {
        const b = bg[cell + channel]
        const pixel = rgba[index * 4 + channel] / 255
        // 去色程度也随标记深浅过渡
        const clean = Math.min(1, Math.max(0, b + (pixel - b) / divisor))
        colors[index * 4 + channel] = Math.round((pixel + (clean - pixel) * weight) * 255)
      }
      colors[index * 4 + 3] = 255
    }
  }
  return { alpha: out, colors }
}

/** 只要透明度（见 refineMatte）。 */
export function refineAlpha(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  alpha: ArrayLike<number>,
  unknown: ArrayLike<number>,
  reference: MattingReference = {},
): Uint8ClampedArray {
  return refineMatte(rgba, width, height, alpha, unknown, reference).alpha
}

/**
 * 选区边缘一圈：选区透明度在 (lowAlpha, highAlpha) 之间的像素。
 * blurred 是把选区按圈宽模糊过的透明度（0–255），由调用方用画布滤镜算好。
 */
export function edgeBand(blurred: ArrayLike<number>, lowAlpha = 12, highAlpha = 243): Uint8ClampedArray {
  const out = new Uint8ClampedArray(blurred.length)
  for (let index = 0; index < blurred.length; index += 1) {
    out[index] = blurred[index] > lowAlpha && blurred[index] < highAlpha ? 255 : 0
  }
  return out
}
