/**
 * 延伸毛发：顺着毛发的走向，把伸出细化范围的长毛、绒毛、胡须接出来。自动细化毛边只算选区外一圈（约 4% 长边），
 * 更长的毛在那一圈外面被齐齐切断；拍糊了的毛、绒毛本身半透明，也常被当成背景。这里在整块区域里找「细线」
 * （比两侧都亮或都暗、宽几个像素的线），从细化结果里已经留下一些的那段毛出发，沿线的方向一路往外接，
 * 接到的线按两侧背景色算出透明度，再补回结果里；毛色按每根毛分别估，拍糊的毛按主体的毛色接成半透明。
 * 只沿方向一致的细线走：背景里方向不同的纹理、宽的亮块（柜子、墙上的灯带）、明暗交界（一侧亮一侧暗）都接不上。
 */

/** 两档线宽（三次 3 × 3 / 5 × 5 方框平均近似高斯，σ 约 1.4 / 2.4 像素），细毛和粗一点、拍糊一点的毛都能找到。
 * 再粗一档（σ 约 3.5）会把背景里虚化的细杆也当成毛接出去，不加 */
const SCALES = [1, 2] as const
/** 细线强度（按尺度归一化的二阶导，亮度 0–255）：起点要达到前者，沿线接下去达到后者即可 */
const STRONG_RIDGE = 4
const WEAK_RIDGE = 1.5
/** 线比两侧都亮（或都暗）至少这么多（亮度 0–255）才算细线：起点 / 接下去 */
const STRONG_CONTRAST = 14
const WEAK_CONTRAST = 6
/** 相邻两点的方向最多差这么多（余弦），往前走的一步与线的方向最多差这么多（余弦） */
const ORIENTATION_COS = Math.cos((30 * Math.PI) / 180)
const STEP_COS = Math.cos((50 * Math.PI) / 180)
/** 线断开（和背景一样亮的一小段）时最多往前跳几个像素去找下一段 */
const MAX_GAP = 4
/** 细化结果里留下这么多（0–255）以上的明显细线就当起点（拍糊的毛留不到一半） */
const SEED_ALPHA = 48
/** 细化结果里这么不透明（0–255）以上算主体本身，用来估毛色 */
const SOLID_ALPHA = 250
/** 接到的线最亮的一成比主体最亮的一成暗这么多（亮度 0–255）以上，就当是拍糊了的毛，改按主体的毛色算 */
const BLURRED_GAP = 60
/** 一条链至少接出这么多点才单独估毛色 */
const MIN_CHAIN = 6
/** 透明度两头的死区：两侧背景有一点起伏不会被当成半透明的毛 */
const DEAD_ZONE = 0.1
/** 主体与背景的平均亮度（0–255）差超过这么多，才只接与主体同一种明暗的线 */
const POLARITY_GAP = 15
/** 毛色与两侧背景色至少差这么多（0–1，三通道合起来）才按颜色算透明度，差到两倍时完全可信 */
const MIN_SPREAD = 0.1
/** 去色后的颜色离毛色最多差这么多（0–1，三通道合起来） */
const MAX_DEVIATION = 0.06

interface Ridge {
  /** 细线强度（0 = 不是细线） */
  strength: Float32Array
  /** 线的法向（垂直于线） */
  nx: Float32Array
  ny: Float32Array
  /** 1 = 比两侧亮，-1 = 比两侧暗，0 = 不是 */
  polarity: Int8Array
  /** 线的半宽（像素） */
  half: Uint8Array
}

function boxBlur3(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  let current = source
  for (let pass = 0; pass < 3; pass += 1) {
    const rows = new Float32Array(current.length)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let sum = 0
        for (let k = -radius; k <= radius; k += 1) {
          sum += current[y * width + Math.min(width - 1, Math.max(0, x + k))]
        }
        rows[y * width + x] = sum / (radius * 2 + 1)
      }
    }
    const cols = new Float32Array(current.length)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let sum = 0
        for (let k = -radius; k <= radius; k += 1) {
          sum += rows[Math.min(height - 1, Math.max(0, y + k)) * width + x]
        }
        cols[y * width + x] = sum / (radius * 2 + 1)
      }
    }
    current = cols
  }
  return current
}

/** 按 Hessian（二阶导）找细线：垂直于线的方向弯得厉害、沿线方向几乎不弯 */
function findRidges(luma: Float32Array, width: number, height: number): Ridge {
  const size = width * height
  const ridge: Ridge = {
    strength: new Float32Array(size),
    nx: new Float32Array(size),
    ny: new Float32Array(size),
    polarity: new Int8Array(size),
    half: new Uint8Array(size),
  }
  for (const radius of SCALES) {
    const g = boxBlur3(luma, width, height, radius)
    // 三次方框平均的方差 = 3 × r(r + 1) / 3
    const variance = radius * (radius + 1)
    const half = Math.ceil(Math.sqrt(variance) * 1.5) + 1
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const index = y * width + x
        const hxx = g[index + 1] - 2 * g[index] + g[index - 1]
        const hyy = g[index + width] - 2 * g[index] + g[index - width]
        const hxy = (g[index + width + 1] - g[index + width - 1] - g[index - width + 1] + g[index - width - 1]) / 4
        const mean = (hxx + hyy) / 2
        const root = Math.sqrt(((hxx - hyy) / 2) ** 2 + hxy * hxy)
        const a = mean + root
        const b = mean - root
        // l1：绝对值大的那个（垂直于线），l2：沿线
        const [l1, l2] = Math.abs(a) >= Math.abs(b) ? [a, b] : [b, a]
        const strength = variance * (Math.abs(l1) - Math.abs(l2))
        if (strength <= ridge.strength[index]) {
          continue
        }
        // l1 对应的特征向量就是法向
        let vx = hxy
        let vy = l1 - hxx
        if (Math.abs(vx) + Math.abs(vy) < 1e-6) {
          vx = l1 - hyy
          vy = hxy
        }
        const norm = Math.hypot(vx, vy)
        if (norm < 1e-6) {
          continue
        }
        ridge.strength[index] = strength
        ridge.nx[index] = vx / norm
        ridge.ny[index] = vy / norm
        ridge.polarity[index] = l1 < 0 ? 1 : -1
        ridge.half[index] = half
      }
    }
  }
  return ridge
}

function bilinear(values: ArrayLike<number>, width: number, height: number, x: number, y: number, stride = 1, channel = 0): number {
  const cx = Math.max(0, Math.min(width - 1.001, x))
  const cy = Math.max(0, Math.min(height - 1.001, y))
  const x0 = Math.floor(cx)
  const y0 = Math.floor(cy)
  const fx = cx - x0
  const fy = cy - y0
  const at = (px: number, py: number) => values[(py * width + px) * stride + channel]
  return (
    at(x0, y0) * (1 - fx) * (1 - fy) +
    at(x0 + 1, y0) * fx * (1 - fy) +
    at(x0, y0 + 1) * (1 - fx) * fy +
    at(x0 + 1, y0 + 1) * fx * fy
  )
}

/**
 * 把伸出去的毛发接回来：out 是细化后的透明度（原地修改），selection 是原选区，colors 是去色层（原地修改，
 * A = 255 的像素才换色）。从 out 留下一些（SEED_ALPHA 以上）、又是明显细线的地方出发，沿线最多往外接
 * maxLength 个像素（在 out 过半的地方走不算长度）。原选区外按颜色补透明度；原选区里只补被挖掉的亮线。
 */
export function extendHair(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  selection: ArrayLike<number>,
  colors: Uint8ClampedArray,
  maxLength: number,
): void {
  if (maxLength <= 0 || width < 3 || height < 3) {
    return
  }
  const size = width * height
  const luma = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    luma[index] = rgba[index * 4] * 0.299 + rgba[index * 4 + 1] * 0.587 + rgba[index * 4 + 2] * 0.114
  }
  const ridge = findRidges(luma, width, height)
  // 每个细线点两侧的背景（取更像背景的那一侧：亮线取暗的一侧，旁边并排的另一根毛不会被当成背景）
  const contrast = new Float32Array(size)
  const sideX = new Float32Array(size)
  const sideY = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    const polarity = ridge.polarity[index]
    if (polarity === 0 || ridge.strength[index] < WEAK_RIDGE) {
      continue
    }
    const x = index % width
    const y = (index - x) / width
    const reach = ridge.half[index] + 1
    const ax = x + ridge.nx[index] * reach
    const ay = y + ridge.ny[index] * reach
    const bx = x - ridge.nx[index] * reach
    const by = y - ridge.ny[index] * reach
    const la = bilinear(luma, width, height, ax, ay)
    const lb = bilinear(luma, width, height, bx, by)
    // 两侧都要比线暗（亮线）或都要比线亮（暗线）：明暗交界只有一侧满足，不算
    const value = polarity * (luma[index] - (polarity > 0 ? Math.max(la, lb) : Math.min(la, lb)))
    if (value < WEAK_CONTRAST) {
      continue
    }
    contrast[index] = value
    const useA = polarity > 0 ? la <= lb : la >= lb
    sideX[index] = useA ? ax : bx
    sideY[index] = useA ? ay : by
  }
  // 只接与主体「同一种明暗」的线：主体比背景亮（白猫）时伸出去的毛也比背景亮，只接亮线；
  // 否则两根亮毛之间露出的那条暗背景也会被当成暗线接出来。主体、背景明暗差不多时两种都接。
  let fgLuma = 0
  let fgCount = 0
  let bgLuma = 0
  let bgCount = 0
  for (let index = 0; index < size; index += 1) {
    if (selection[index] >= 250) {
      fgLuma += luma[index]
      fgCount += 1
    } else if (selection[index] === 0 && out[index] < 13) {
      bgLuma += luma[index]
      bgCount += 1
    }
  }
  const lumaGap = fgCount > 0 && bgCount > 0 ? fgLuma / fgCount - bgLuma / bgCount : 0
  const allowed = Math.abs(lumaGap) > POLARITY_GAP ? Math.sign(lumaGap) : 0
  for (let index = 0; index < size; index += 1) {
    if (allowed !== 0 && ridge.polarity[index] !== allowed) {
      contrast[index] = 0
    }
  }
  const isWeak = (index: number) => contrast[index] > 0
  // 起点：细化结果里已经留下一些（SEED_ALPHA 以上）的明显细线。拍糊了的毛、绒毛本身就半透明，
  // 细化后到不了一半，也要能从那里接出去
  const depth = new Int32Array(size).fill(-1)
  // 每个点从哪个起点接出来（同一根毛一条链），毛色按链分别估：清楚的长毛胡须、拍糊的绒毛各用各的
  const chain = new Int32Array(size).fill(-1)
  const queue: number[] = []
  for (let index = 0; index < size; index += 1) {
    if (out[index] >= SEED_ALPHA && contrast[index] >= STRONG_CONTRAST && ridge.strength[index] >= STRONG_RIDGE) {
      depth[index] = 0
      chain[index] = index
      queue.push(index)
    }
  }
  const traced: number[] = []
  // 要刷的点：x、y、取线参数的那个细线点（接上的点本身，以及跳过断口时中间那几个像素）
  const points: number[] = []
  for (let head = 0; head < queue.length; head += 1) {
    const index = queue[head]
    const x = index % width
    const y = (index - x) / width
    // 沿线方向 = 法向转 90°
    const tx = -ridge.ny[index]
    const ty = ridge.nx[index]
    if (out[index] < 128) {
      traced.push(index)
      points.push(x, y, index)
    }
    for (const direction of [1, -1]) {
      for (let step = 1; step <= MAX_GAP; step += 1) {
        // 往前一步，连同左右各偏一格里挑线最强的那个：一直走在线的正中，不会滑到线边上断掉
        let next = -1
        let nextLength = 0
        for (const side of [0, -1, 1]) {
          const qx = Math.round(x + tx * direction * step + ridge.nx[index] * side)
          const qy = Math.round(y + ty * direction * step + ridge.ny[index] * side)
          if (qx < 0 || qy < 0 || qx >= width || qy >= height) {
            continue
          }
          const candidate = qy * width + qx
          if (candidate === index || !isWeak(candidate) || ridge.polarity[candidate] !== ridge.polarity[index]) {
            continue
          }
          const dx = qx - x
          const dy = qy - y
          const length = Math.hypot(dx, dy)
          const along = Math.abs(dx * tx + dy * ty) / length
          const parallel = Math.abs(ridge.nx[candidate] * ridge.nx[index] + ridge.ny[candidate] * ridge.ny[index])
          if (along < STEP_COS || parallel < ORIENTATION_COS) {
            continue
          }
          if (next < 0 || ridge.strength[candidate] > ridge.strength[next]) {
            next = candidate
            nextLength = length
          }
        }
        if (next < 0) {
          continue
        }
        if (depth[next] < 0) {
          const nextDepth = out[next] >= 128 ? 0 : depth[index] + Math.round(nextLength)
          if (nextDepth <= maxLength) {
            depth[next] = nextDepth
            chain[next] = chain[index]
            queue.push(next)
            // 跳过的断口也刷上（按这一点的线宽、背景），不然毛上会留一个个缺口
            const nextX = next % width
            const nextY = (next - nextX) / width
            for (let gap = 1; gap < step; gap += 1) {
              points.push(x + ((nextX - x) * gap) / step, y + ((nextY - y) * gap) / step, index)
            }
          }
        }
        break
      }
    }
  }
  if (traced.length === 0) {
    return
  }
  // 毛色：细毛几乎没有一个像素是完全不透明的，平均会偏向背景，所以每条链取它最亮（暗线取最暗）的一成。
  // 拍糊了的毛、绒毛整根都混着背景，最亮的一成也比主体本身（细化后不透明的部分）最亮的一成暗得多
  // （超过 BLURRED_GAP）：这条链按主体的毛色算，成一条淡淡的半透明带，不会变成一条不透明的灰条。
  // 太短的链（少于 MIN_CHAIN 点）样本不够，用所有接出去的线合起来的毛色。
  const tenthOf = (polarity: number, indices: number[]) => {
    const sorted = indices.slice().sort((a, b) => polarity * (luma[b] - luma[a]))
    const top = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 10)))
    const sum = [0, 0, 0]
    for (const index of top) {
      sum[0] += rgba[index * 4]
      sum[1] += rgba[index * 4 + 1]
      sum[2] += rgba[index * 4 + 2]
    }
    return {
      color: [sum[0] / top.length / 255, sum[1] / top.length / 255, sum[2] / top.length / 255] as [number, number, number],
      luma: luma[top[top.length - 1]],
    }
  }
  // 主体最亮（暗）的一成：按亮度直方图定门槛，不用给几百万个像素排序
  const bodyTenth = (polarity: number) => {
    const histogram = new Uint32Array(256)
    let count = 0
    for (let index = 0; index < size; index += 1) {
      if (out[index] >= SOLID_ALPHA) {
        histogram[Math.round(luma[index])] += 1
        count += 1
      }
    }
    if (count === 0) {
      return null
    }
    let needed = Math.max(1, Math.ceil(count / 10))
    let threshold = polarity > 0 ? 255 : 0
    for (let step = 0; step < 256 && needed > 0; step += 1) {
      threshold = polarity > 0 ? 255 - step : step
      needed -= histogram[threshold]
    }
    const sum = [0, 0, 0]
    let picked = 0
    for (let index = 0; index < size; index += 1) {
      if (out[index] >= SOLID_ALPHA && polarity * (Math.round(luma[index]) - threshold) >= 0) {
        sum[0] += rgba[index * 4]
        sum[1] += rgba[index * 4 + 1]
        sum[2] += rgba[index * 4 + 2]
        picked += 1
      }
    }
    return { color: [sum[0] / picked / 255, sum[1] / picked / 255, sum[2] / picked / 255] as [number, number, number], luma: threshold }
  }
  const pickColor = (polarity: number, lines: { color: [number, number, number]; luma: number }, body: ReturnType<typeof bodyTenth>) =>
    body && polarity * (body.luma - lines.luma) > BLURRED_GAP ? body.color : lines.color
  const bodies = new Map([
    [1, bodyTenth(1)],
    [-1, bodyTenth(-1)],
  ])
  const byPolarity = new Map<number, [number, number, number] | null>()
  for (const polarity of [1, -1]) {
    const picked = traced.filter((index) => ridge.polarity[index] === polarity)
    byPolarity.set(polarity, picked.length > 0 ? pickColor(polarity, tenthOf(polarity, picked), bodies.get(polarity) ?? null) : null)
  }
  const chains = new Map<number, number[]>()
  for (const index of traced) {
    const list = chains.get(chain[index])
    if (list) {
      list.push(index)
    } else {
      chains.set(chain[index], [index])
    }
  }
  const chainColors = new Map<number, [number, number, number]>()
  for (const [seed, list] of chains) {
    const polarity = ridge.polarity[seed]
    if (list.length >= MIN_CHAIN) {
      chainColors.set(seed, pickColor(polarity, tenthOf(polarity, list), bodies.get(polarity) ?? null))
    }
  }
  const strandAlpha = new Float32Array(size)
  const strandRgb = new Float32Array(size * 3)
  for (let point = 0; point < points.length; point += 3) {
    const x = points[point]
    const y = points[point + 1]
    const index = points[point + 2]
    const f = chainColors.get(chain[index]) ?? byPolarity.get(ridge.polarity[index])
    if (!f) {
      continue
    }
    const b = [0, 1, 2].map((channel) => bilinear(rgba, width, height, sideX[index], sideY[index], 4, channel) / 255)
    const d = [f[0] - b[0], f[1] - b[1], f[2] - b[2]]
    const spread = d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
    // 可信度：毛色与背景色差得越少、这一点的线越淡，算出的透明度越不可信（浅色柜子上的纹理不会被刷成白块）
    const spreadTrust = Math.min(1, Math.max(0, (Math.sqrt(spread) - MIN_SPREAD) / MIN_SPREAD))
    const lineTrust = Math.min(1, Math.max(0, (contrast[index] - WEAK_CONTRAST) / (STRONG_CONTRAST - WEAK_CONTRAST)))
    const half = ridge.half[index]
    // 原选区里的亮线（胡须、长毛横过主体边上，比旁边的毛亮、又和远处浅色背景像，会被当成背景挖掉）：
    // 不比两侧的毛更透明（取两侧透明度较低的那个）
    const reach = half + 1
    const sides = Math.min(
      bilinear(out, width, height, x + ridge.nx[index] * reach, y + ridge.ny[index] * reach),
      bilinear(out, width, height, x - ridge.nx[index] * reach, y - ridge.ny[index] * reach),
    ) / 255
    // 线宽之内照算，往外到 half 逐渐不算：两侧取的背景色和贴着线的背景有一点差，不会刷出一条宽带
    const core = Math.max(1, half - 2)
    const sideLuma = b[0] * 0.299 + b[1] * 0.587 + b[2] * 0.114
    const centerLuma = luma[index] / 255
    const tx = -ridge.ny[index]
    const ty = ridge.nx[index]
    // 逐像素按到这一点的距离算覆盖：垂直于线按线宽渐变，沿线方向前后各约一个像素（相邻点接得上，不留空洞，线头也不是方的）
    for (let qy = Math.max(0, Math.floor(y - half)); qy <= Math.min(height - 1, Math.ceil(y + half)); qy += 1) {
      for (let qx = Math.max(0, Math.floor(x - half)); qx <= Math.min(width - 1, Math.ceil(x + half)); qx += 1) {
        const rx = qx - x
        const ry = qy - y
        const across = Math.abs(rx * ridge.nx[index] + ry * ridge.ny[index])
        const along = Math.abs(rx * tx + ry * ty)
        const coverage =
          Math.min(1, Math.max(0, (half + 0.5 - across) / (half + 0.5 - core))) * Math.min(1, Math.max(0, 1.5 - along))
        if (coverage <= 0) {
          continue
        }
        const q = qy * width + qx
        const inside = selection[q] >= 128
        if (inside && ridge.polarity[index] < 0) {
          // 原选区里的暗线多半是毛与毛之间露出的背景，不补
          continue
        }
        const pixel = [rgba[q * 4] / 255, rgba[q * 4 + 1] / 255, rgba[q * 4 + 2] / 255]
        const ratio = spread > 1e-4 ? ((pixel[0] - b[0]) * d[0] + (pixel[1] - b[1]) * d[1] + (pixel[2] - b[2]) * d[2]) / spread : 0
        const byColor = coverage * lineTrust * spreadTrust * Math.min(1, Math.max(0, (ratio - DEAD_ZONE) / (1 - DEAD_ZONE * 2)))
        // 原选区里：按这个像素比旁边亮出多少定宽窄，只补这根毛本身，不补出一条宽带
        const shape = Math.min(1, Math.max(0, (luma[q] / 255 - sideLuma) / Math.max(1e-3, centerLuma - sideLuma)))
        const bySides = inside ? coverage * lineTrust * sides * shape : 0
        const value = Math.max(byColor, bySides)
        if (value <= strandAlpha[q]) {
          continue
        }
        strandAlpha[q] = value
        if (bySides >= byColor) {
          // 这根毛压在主体上：两侧本来就是主体，像素色就是毛的颜色，不用去色
          strandRgb[q * 3] = pixel[0]
          strandRgb[q * 3 + 1] = pixel[1]
          strandRgb[q * 3 + 2] = pixel[2]
          continue
        }
        // 去色：反推毛本来的颜色，离毛色太远就拉回到限幅处
        const divisor = Math.max(0.35, value)
        const unmixed = pixel.map((p, channel) => Math.min(1, Math.max(0, b[channel] + (p - b[channel]) / divisor)))
        const deviation = Math.hypot(unmixed[0] - f[0], unmixed[1] - f[1], unmixed[2] - f[2])
        const pull = Math.min(1, MAX_DEVIATION / Math.max(1e-6, deviation))
        for (let channel = 0; channel < 3; channel += 1) {
          strandRgb[q * 3 + channel] = f[channel] + (unmixed[channel] - f[channel]) * pull
        }
      }
    }
  }
  for (let index = 0; index < size; index += 1) {
    const value = Math.round(strandAlpha[index] * 255)
    if (value <= out[index]) {
      continue
    }
    out[index] = value
    colors[index * 4] = Math.round(strandRgb[index * 3] * 255)
    colors[index * 4 + 1] = Math.round(strandRgb[index * 3 + 1] * 255)
    colors[index * 4 + 2] = Math.round(strandRgb[index * 3 + 2] * 255)
    colors[index * 4 + 3] = 255
  }
}
