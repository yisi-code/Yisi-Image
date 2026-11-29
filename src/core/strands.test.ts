import { describe, expect, it } from 'vitest'
import { extendHair } from './strands'

/**
 * 120 × 40：左边 x < 30 是毛（主体，选区内），右边深色背景；第 20、21 行一根亮胡须从 x = 5 一直伸到 x = 110。
 * out 模拟细化后的结果：毛全选，胡须只留到 x = 45（自动细化那一圈到此为止），再往外被切断。
 * 另有一块宽的亮块（x 60–110、y 2–8）和一根不连着主体的细线（第 33 行 x 60–110）。
 */
function whiskerScene(furValue = 200) {
  const width = 120
  const height = 40
  const rgba = new Uint8ClampedArray(width * height * 4)
  const selection = new Uint8ClampedArray(width * height)
  const out = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const fur = x < 30
      const whisker = (y === 20 || y === 21) && x >= 5 && x <= 110
      const block = x >= 60 && x <= 110 && y >= 2 && y <= 8
      const loose = y === 33 && x >= 60 && x <= 110
      const value = whisker ? 240 : block || loose ? 230 : fur ? furValue : 50
      rgba.set([value, value, value - 5, 255], index * 4)
      selection[index] = fur ? 255 : 0
      out[index] = fur || (whisker && x <= 45) ? 255 : 0
    }
  }
  return { width, height, rgba, selection, out, colors: new Uint8ClampedArray(width * height * 4) }
}

describe('extendHair', () => {
  it('follows a whisker out past the refined band', () => {
    const scene = whiskerScene()
    extendHair(scene.rgba, scene.width, scene.height, scene.out, scene.selection, scene.colors, 100)
    const at = (x: number, y: number) => scene.out[y * scene.width + x]
    // 胡须接出去了
    expect(at(80, 20)).toBeGreaterThan(150)
    expect(at(105, 21)).toBeGreaterThan(150)
    // 胡须旁边的背景不刷成一条带
    expect(at(80, 16)).toBe(0)
    expect(at(80, 25)).toBe(0)
    // 宽亮块、不连着主体的细线都不接
    expect(at(85, 5)).toBe(0)
    expect(at(85, 33)).toBe(0)
    // 接出去的胡须按胡须的颜色去色（不带深色背景）
    const index = 20 * scene.width + 80
    expect(scene.colors[index * 4 + 3]).toBe(255)
    expect(scene.colors[index * 4]).toBeGreaterThan(200)
  })

  it('stops after maxLength pixels outside the kept part', () => {
    const scene = whiskerScene()
    extendHair(scene.rgba, scene.width, scene.height, scene.out, scene.selection, scene.colors, 15)
    expect(scene.out[20 * scene.width + 55]).toBeGreaterThan(150)
    expect(scene.out[20 * scene.width + 80]).toBe(0)
  })

  it('does nothing when maxLength is 0', () => {
    const scene = whiskerScene()
    const before = Array.from(scene.out)
    extendHair(scene.rgba, scene.width, scene.height, scene.out, scene.selection, scene.colors, 0)
    expect(Array.from(scene.out)).toEqual(before)
  })

  it('restores a whisker carved out inside the selection', () => {
    // 毛偏暗（150），胡须压在毛上那段比伸到背景上的暗一些（190），横过选区边上那一段（x 20–29）
    // 被细化当成背景挖掉了：只按颜色算只有一半左右，要靠「不比两侧的毛更透明」补回
    const scene = whiskerScene(150)
    for (const y of [20, 21]) {
      for (let x = 5; x < 30; x += 1) {
        scene.rgba.set([190, 190, 185], (y * scene.width + x) * 4)
        if (x >= 20) {
          scene.out[y * scene.width + x] = 0
        }
      }
    }
    extendHair(scene.rgba, scene.width, scene.height, scene.out, scene.selection, scene.colors, 100)
    expect(scene.out[20 * scene.width + 25]).toBeGreaterThan(200)
    // 挖掉的那段按像素本身的颜色补回（胡须压在毛上，不用去色）
    const index = 20 * scene.width + 25
    expect(scene.colors[index * 4]).toBe(190)
  })

  it('extends a blurred hair as a faint band in the body color', () => {
    // 拍糊了的一根亮毛（整图高斯模糊 σ ≈ 3）：细化后只留下三成左右，最亮处也比主体暗得多
    const width = 160
    const height = 60
    const sharp = new Float32Array(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const hair = (y === 30 || y === 31) && x >= 5 && x <= 150
        sharp[y * width + x] = hair ? 240 : x < 30 ? 200 : 50
      }
    }
    const luma = blur(sharp, width, height, 3)
    const rgba = new Uint8ClampedArray(width * height * 4)
    const selection = new Uint8ClampedArray(width * height)
    const out = new Uint8ClampedArray(width * height)
    for (let index = 0; index < width * height; index += 1) {
      const x = index % width
      const value = luma[index]
      rgba.set([value, value, value - 5, 255], index * 4)
      selection[index] = x < 30 ? 255 : 0
      // 细化范围（到 x = 45）里按亮度留下一部分
      out[index] = x < 30 ? 255 : x <= 45 ? Math.min(255, ((value - 50) / 190) * 255 * 1.2) : 0
    }
    const colors = new Uint8ClampedArray(width * height * 4)
    extendHair(rgba, width, height, out, selection, colors, 200)
    const center = 30 * width + 100
    // 接出去了，但只是淡淡的半透明（不是一条不透明的灰条）
    expect(out[center]).toBeGreaterThan(20)
    expect(out[center]).toBeLessThan(120)
    // 颜色按主体的毛色（亮），不是拍糊后的灰
    expect(colors[center * 4]).toBeGreaterThan(180)
    // 两侧不刷出宽带
    expect(out[38 * width + 100]).toBe(0)
  })
})

/** 三次方框平均近似高斯模糊（四边按边缘延伸） */
function blur(source: Float32Array, width: number, height: number, sigma: number): Float32Array {
  const radius = Math.max(1, Math.round(Math.sqrt(4 * sigma * sigma + 1) / 2 - 0.5))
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
