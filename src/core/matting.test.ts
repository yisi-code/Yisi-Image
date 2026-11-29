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

  it('keeps the original alpha where foreground and background look alike', () => {
    const width = 20
    const height = 10
    const rgba = new Uint8ClampedArray(width * height * 4).fill(200)
    const alpha = new Uint8ClampedArray(width * height).map((_, index) => (index % width < 10 ? 255 : 0))
    const unknown = new Uint8ClampedArray(width * height).map((_, index) => (index % width === 10 ? 255 : 0))
    const out = refineAlpha(rgba, width, height, alpha, unknown)
    expect(out[5 * width + 10]).toBe(0)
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
    // 全不透明的胡须本身不换色
    expect(colors[(20 * scene.width + 40) * 4 + 3]).toBe(0)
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
      background: [40, 40, 60],
    })
    expect(picked[20 * scene.width + 40]).toBeGreaterThan(220)
    expect(picked[18 * scene.width + 40]).toBeLessThan(20)
  })
})
