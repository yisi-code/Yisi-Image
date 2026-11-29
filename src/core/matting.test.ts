import { describe, expect, it } from 'vitest'
import { edgeBand, refineAlpha, refineMatte } from './matting'

/** 60 × 40：左半边白色毛（确定前景），右半边深色背景（确定背景），右半边第 20 行一根白胡须。 */
function whiskerScene() {
  const width = 60
  const height = 40
  const rgba = new Uint8ClampedArray(width * height * 4)
  const alpha = new Uint8ClampedArray(width * height)
  const unknown = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const isFur = x < 30
      const isWhisker = !isFur && y === 20
      const value = isFur || isWhisker ? 245 : 40
      rgba[index * 4] = value
      rgba[index * 4 + 1] = value
      rgba[index * 4 + 2] = isFur || isWhisker ? 240 : 60
      rgba[index * 4 + 3] = 255
      alpha[index] = isFur ? 255 : 0
      // 用户粗略涂过胡须：第 17–23 行、x 30–55 都标成待定
      unknown[index] = !isFur && y >= 17 && y <= 23 && x <= 55 ? 255 : 0
    }
  }
  return { width, height, rgba, alpha, unknown }
}

describe('refineAlpha', () => {
  it('keeps the whisker and drops the background between strokes', () => {
    const scene = whiskerScene()
    const out = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, scene.unknown)
    const at = (x: number, y: number) => out[y * scene.width + x]
    expect(at(40, 20)).toBeGreaterThan(220)
    expect(at(40, 18)).toBeLessThan(20)
    expect(at(50, 22)).toBeLessThan(20)
    // 待定区外不动
    expect(at(10, 10)).toBe(255)
    expect(at(45, 5)).toBe(0)
  })

  it('only softens the edge where foreground and background look alike', () => {
    const width = 20
    const height = 10
    const rgba = new Uint8ClampedArray(width * height * 4).fill(200)
    const alpha = new Uint8ClampedArray(width * height).map((_, index) => (index % width < 10 ? 255 : 0))
    const unknown = new Uint8ClampedArray(width * height).map((_, index) => (index % width === 10 ? 255 : 0))
    const out = refineAlpha(rgba, width, height, alpha, unknown)
    // 分不开时不会凭空判成全选或全去，只是原来的硬边被抹成软边
    expect(out[5 * width + 10]).toBeGreaterThan(0)
    expect(out[5 * width + 10]).toBeLessThan(200)
    expect(out[5 * width + 3]).toBe(255)
    expect(out[5 * width + 16]).toBe(0)
  })
})

describe('edgeBand', () => {
  it('marks only the soft transition', () => {
    expect(Array.from(edgeBand([0, 5, 30, 128, 240, 250, 255]))).toEqual([0, 0, 255, 255, 255, 0, 0])
  })
})

describe('refineAlpha without samples', () => {
  it('leaves alpha alone when there is no sure foreground', () => {
    const width = 10
    const height = 4
    const rgba = new Uint8ClampedArray(width * height * 4).map((_, index) => (index % 4 === 3 ? 255 : (index >> 2) % width < 5 ? 250 : 20))
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height).fill(255, 0, 5)
    expect(Array.from(refineAlpha(rgba, width, height, alpha, unknown))).toEqual(Array.from(alpha))
  })
})

describe('refineAlpha feathering', () => {
  it('blends with the original alpha by the unknown weight', () => {
    const scene = whiskerScene()
    const half = scene.unknown.map((value) => (value > 0 ? 128 : 0))
    const out = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, half)
    const whisker = out[20 * scene.width + 40]
    expect(whisker).toBeGreaterThan(100)
    expect(whisker).toBeLessThan(160)
  })
})

describe('refineMatte decontamination', () => {
  it('recovers the whisker color from a half-covered pixel', () => {
    const scene = whiskerScene()
    // 第 21 行改成胡须盖住一半：像素色 = 0.5 × 白 + 0.5 × 背景
    for (let x = 30; x < scene.width; x += 1) {
      const index = 21 * scene.width + x
      scene.rgba[index * 4] = Math.round((245 + 40) / 2)
      scene.rgba[index * 4 + 1] = Math.round((245 + 40) / 2)
      scene.rgba[index * 4 + 2] = Math.round((240 + 60) / 2)
    }
    const { alpha, colors } = refineMatte(scene.rgba, scene.width, scene.height, scene.alpha, scene.unknown)
    const index = 21 * scene.width + 40
    expect(alpha[index]).toBeGreaterThan(100)
    expect(alpha[index]).toBeLessThan(160)
    expect(colors[index * 4 + 3]).toBe(255)
    // 扣掉背景色后接近胡须本来的白，而不是灰绿
    expect(colors[index * 4]).toBeGreaterThan(220)
    expect(colors[index * 4 + 2]).toBeGreaterThan(215)
    // 胡须本身（几乎不透明）即使去色也还是白的
    const whisker = (20 * scene.width + 40) * 4
    expect(colors[whisker + 3] === 0 || colors[whisker] > 220).toBe(true)
  })
})

describe('refineMatte manual reference', () => {
  it('uses a picked background color when there is no sure background nearby', () => {
    const scene = whiskerScene()
    // 背景全标成待定：附近没有确定的背景样本，自动估计不了
    const unknown = scene.alpha.map((value) => (value > 0 ? 0 : 255))
    const auto = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, unknown)
    expect(auto[18 * scene.width + 40]).toBe(0)
    expect(auto[20 * scene.width + 40]).toBe(0)
    const picked = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, unknown, {
      background: [[40, 40, 60]],
    })
    expect(picked[20 * scene.width + 40]).toBeGreaterThan(220)
    expect(picked[18 * scene.width + 40]).toBeLessThan(20)
  })
})

describe('refineMatte multiple foreground colors', () => {
  it('keeps edge hairs whose color differs from the body once that color is picked', () => {
    // 左半边黑色主体，右边绿背景；第 10 行伸出一根白毛、第 30 行伸出一根黑毛（边缘颜色和主体不一样）
    const width = 60
    const height = 40
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    const white = [240, 240, 235]
    const black = [25, 22, 20]
    const green = [60, 130, 70]
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const body = x < 30
        const color = body ? black : y === 10 ? white : y === 30 ? black : green
        rgba.set([...color, 255], index * 4)
        alpha[index] = body ? 255 : 0
        unknown[index] = !body && x <= 55 && (Math.abs(y - 10) <= 3 || Math.abs(y - 30) <= 3) ? 255 : 0
      }
    }
    const at = (out: Uint8ClampedArray, x: number, y: number) => out[y * width + x]
    // 只有自动估计（附近的主体是黑色）：黑毛留下，白毛被当成背景去掉
    const auto = refineAlpha(rgba, width, height, alpha, unknown)
    expect(at(auto, 45, 30)).toBeGreaterThan(200)
    expect(at(auto, 45, 10)).toBeLessThan(20)
    // 再手动取一个白色作主体色：白毛也留下，背景仍去掉
    const picked = refineAlpha(rgba, width, height, alpha, unknown, { foreground: [[240, 240, 235]] })
    expect(at(picked, 45, 10)).toBeGreaterThan(200)
    expect(at(picked, 45, 30)).toBeGreaterThan(200)
    expect(at(picked, 45, 12)).toBeLessThan(20)
    expect(at(picked, 45, 28)).toBeLessThan(20)
  })
})

describe('refineMatte low-contrast picked color', () => {
  it('does not turn mottled background into a faint haze when a dark foreground color is picked', () => {
    // 奶油色主体在左，右边是深绿 / 偏棕的斑驳背景；取了一个和背景很接近的深棕主体色
    const width = 60
    const height = 40
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const body = x < 30
        const mottled = (Math.floor(x / 3) + Math.floor(y / 3)) % 2 === 0
        const color = body ? [230, 212, 182] : mottled ? [40, 70, 45] : [62, 66, 40]
        rgba.set([...color, 255], index * 4)
        alpha[index] = body ? 255 : 0
        unknown[index] = !body && x < 45 && y > 5 && y < 35 ? 255 : 0
      }
    }
    const out = refineAlpha(rgba, width, height, alpha, unknown, { foreground: [[85, 56, 36]] })
    let worst = 0
    for (let y = 6; y < 35; y += 1) {
      for (let x = 30; x < 45; x += 1) {
        worst = Math.max(worst, out[y * width + x])
      }
    }
    expect(worst).toBeLessThan(30)
  })
})

describe('refineMatte protect interior', () => {
  it('does not cut away a dark spot inside the selection when the hair mark covers it', () => {
    // 奶油色主体里有一块深色斑（像眼睛），发丝标记从边缘一直涂进了主体内部
    const scene = whiskerScene()
    for (let y = 18; y <= 22; y += 1) {
      for (let x = 22; x <= 26; x += 1) {
        scene.rgba.set([30, 30, 50, 255], (y * scene.width + x) * 4)
      }
    }
    const unknown = scene.unknown.map((value, index) => (value > 0 || (index % scene.width >= 20 && Math.floor(index / scene.width) >= 17 && Math.floor(index / scene.width) <= 23) ? 255 : 0))
    const protect = scene.alpha.map((value, index) => (value > 0 && index % scene.width < 27 ? 255 : 0))
    const at = (out: Uint8ClampedArray, x: number, y: number) => out[y * scene.width + x]
    const free = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, unknown)
    expect(at(free, 24, 20)).toBeLessThan(60)
    const kept = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, unknown, {}, protect)
    expect(at(kept, 24, 20)).toBe(255)
    // 边缘外的胡须照样能选中，背景照样去掉
    expect(at(kept, 40, 20)).toBeGreaterThan(220)
    expect(at(kept, 40, 18)).toBeLessThan(20)
  })
})

describe('edgeBand with separate widths', () => {
  it('reaches further outward than inward', () => {
    // outer：按更宽的向外宽度模糊；inner：按较窄的向内宽度模糊
    expect(Array.from(edgeBand([0, 20, 200, 250], [0, 0, 240, 250]))).toEqual([0, 255, 255, 0])
  })
})

describe('refineMatte fallback', () => {
  it('falls back to the smoothed selection where colors cannot be told apart', () => {
    // 白毛对白墙：主体和背景同一个颜色，分不开；这时退回平滑过的原选区而不是带台阶的原值
    const width = 20
    const height = 10
    const rgba = new Uint8ClampedArray(width * height * 4).fill(230)
    const alpha = new Uint8ClampedArray(width * height).map((_, index) => (index % width < 10 ? 255 : 0))
    const unknown = new Uint8ClampedArray(width * height).map((_, index) => (index % width === 10 ? 255 : 0))
    const fallback = new Uint8ClampedArray(width * height).fill(128)
    const out = refineAlpha(rgba, width, height, alpha, unknown, {}, undefined, fallback)
    expect(out[5 * width + 10]).toBe(128)
    // 待定区外不受影响
    expect(out[5 * width + 3]).toBe(255)
  })
})

describe('refineMatte decontamination limit', () => {
  it('does not push an under-estimated edge pixel into the complementary color', () => {
    // 白毛压在橙色地板上：贴边的毛在阴影里偏灰（比内部的白暗），像素是「八成灰毛 + 两成地板」，
    // 按内部的白估主体色时透明度被估低，不限幅的话反推会推成蓝色
    const width = 40
    const height = 20
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    const fur = [250, 250, 248]
    const shadowFur = [180, 180, 178]
    const floor = [205, 140, 70]
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const color =
          x < 18
            ? fur
            : x < 22
              ? shadowFur.map((value, channel) => Math.round(value * 0.8 + floor[channel] * 0.2))
              : floor
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 18 ? 255 : 0
        unknown[index] = x >= 14 && x < 28 ? 255 : 0
      }
    }
    const { colors } = refineMatte(rgba, width, height, alpha, unknown)
    for (let x = 18; x < 22; x += 1) {
      const index = (10 * width + x) * 4
      if (colors[index + 3] === 0) {
        continue
      }
      // 去色后应接近毛色：蓝色通道不会明显高于红色（不会推成蓝色）
      expect(colors[index + 2]).toBeLessThanOrEqual(colors[index] + 20)
    }
  })
})

describe('refineMatte decontamination smoothing', () => {
  it('keeps the cleaned color of neighbouring edge pixels consistent', () => {
    // 贴边的毛一半偏亮一半偏暗（阴影），各自挑到的主体色不同；去色后相邻像素的颜色不应忽明忽暗
    const width = 40
    const height = 20
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    const floor = [175, 126, 74]
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const fur = (x + y) % 2 === 0 ? [190, 182, 178] : [140, 132, 128]
        const color =
          x < 16 ? fur : x < 22 ? fur.map((value, channel) => Math.round(value * 0.5 + floor[channel] * 0.5)) : floor
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 16 ? 255 : 0
        unknown[index] = x >= 12 && x < 28 ? 255 : 0
      }
    }
    const { colors } = refineMatte(rgba, width, height, alpha, unknown)
    const values: number[] = []
    for (let x = 17; x < 21; x += 1) {
      const index = (10 * width + x) * 4
      if (colors[index + 3] > 0) {
        values.push(colors[index])
      }
    }
    expect(values.length).toBeGreaterThan(1)
    // 原像素亮暗相差 25，去色后相邻像素的差应明显更小
    expect(Math.max(...values) - Math.min(...values)).toBeLessThan(15)
  })
})

describe('refineMatte boundary shadow', () => {
  it('keeps a dark contact shadow at the fur edge instead of cutting a gap', () => {
    // 灰白毛（左）与橙色地板（右）之间有一道 3 像素的暗影：比两边都暗，色相是灰的（像毛）
    const width = 40
    const height = 20
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const color = x < 18 ? [186, 178, 175] : x < 21 ? [125, 116, 110] : [175, 126, 74]
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 18 ? 255 : 0
        unknown[index] = x >= 14 && x < 28 ? 255 : 0
      }
    }
    const out = refineAlpha(rgba, width, height, alpha, unknown)
    // 暗影判回主体，后面的地板照样去掉
    expect(out[10 * width + 19]).toBeGreaterThan(150)
    expect(out[10 * width + 26]).toBeLessThan(30)
  })
})

describe('refineMatte background haze', () => {
  /** 白毛（x < 25，选区内）紧贴浅灰墙（x 25–54，整片落在待定区里），再往外是深色背景（确定背景） */
  function wallScene() {
    const width = 80
    const height = 30
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const color = x < 25 ? [235, 232, 228] : x < 55 ? [200, 196, 190] : [60, 60, 60]
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 25 ? 255 : 0
        unknown[index] = x >= 15 && x < 55 ? 255 : 0
      }
    }
    return { width, height, rgba, alpha, unknown }
  }

  it('drops a light wall next to the fur instead of keeping it as a grey haze', () => {
    const scene = wallScene()
    // 墙上一根伸出去的白毛（第 15 行）
    for (let x = 25; x < 50; x += 1) {
      scene.rgba.set([245, 243, 240], (15 * scene.width + x) * 4)
    }
    const out = refineAlpha(scene.rgba, scene.width, scene.height, scene.alpha, scene.unknown)
    let worst = 0
    for (const y of [5, 10, 25]) {
      for (let x = 30; x < 55; x += 1) {
        worst = Math.max(worst, out[y * scene.width + x])
      }
    }
    expect(worst).toBeLessThan(30)
    // 毛照留
    expect(out[15 * scene.width + 40]).toBeGreaterThan(150)
    expect(out[10 * scene.width + 10]).toBe(255)
  })

  it('drops a smooth light patch that differs from the background around it', () => {
    // 深色背景里一块 12 × 12 的浅色块（虚化的柜子，边缘约 4 像素渐变），离选区较远，整片在待定区里
    const width = 80
    const height = 40
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const dx = Math.max(45 - x, 0, x - 56)
        const dy = Math.max(14 - y, 0, y - 25)
        const patch = Math.max(0, 1 - Math.hypot(dx, dy) / 4)
        const color = x < 20 ? [235, 232, 228] : [205, 200, 195].map((value) => Math.round(60 + (value - 60) * patch))
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 20 ? 255 : 0
        unknown[index] = x >= 12 && x < 65 ? 255 : 0
      }
    }
    const out = refineAlpha(rgba, width, height, alpha, unknown)
    expect(out[20 * width + 51]).toBeLessThan(30)
  })
})

describe('refineMatte shaded fur', () => {
  it('keeps fur in shadow that is as dark as the floor and does not lighten it', () => {
    // 灰白毛（左）、腿边背光的毛（x 14–21，和橙色地板一样暗但色相是灰的）、橙色地板（右）
    const width = 40
    const height = 20
    const rgba = new Uint8ClampedArray(width * height * 4)
    const alpha = new Uint8ClampedArray(width * height)
    const unknown = new Uint8ClampedArray(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        const color = x < 14 ? [200, 195, 190] : x < 22 ? [130, 117, 108] : [160, 117, 70]
        rgba.set([...color, 255], index * 4)
        alpha[index] = x < 22 ? 255 : 0
        unknown[index] = x >= 10 && x < 32 ? 255 : 0
      }
    }
    const { alpha: out, colors } = refineMatte(rgba, width, height, alpha, unknown)
    expect(out[10 * width + 18]).toBeGreaterThan(180)
    // 去色后仍是暗处的毛色，不被拉成亮处的白毛（否则边上一块块浅斑）
    const index = 10 * width + 18
    if (colors[index * 4 + 3] === 255) {
      expect(colors[index * 4]).toBeLessThan(150)
    }
    expect(out[10 * width + 30]).toBeLessThan(30)
  })
})
