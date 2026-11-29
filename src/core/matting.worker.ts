import { refineMatte } from './matting'
import type { MattingReference } from './matting'
import { extendHair } from './strands'

/** 在 Worker 里按颜色细化发丝 / 毛边的透明度，页面不卡；结果按请求 id 回传。 */
interface MattingRequest {
  id: number
  width: number
  height: number
  rgba: Uint8ClampedArray
  alpha: Uint8ClampedArray
  unknown: Uint8ClampedArray
  reference: MattingReference
  protect: Uint8ClampedArray | null
  fallback: Uint8ClampedArray | null
  /** 延伸毛发：顺着细线往外最多接多长（像素），0 = 不接 */
  hairReach: number
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<MattingRequest>) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

scope.onmessage = (event) => {
  const { id, width, height, rgba, alpha, unknown, reference, protect, fallback, hairReach } = event.data
  try {
    const result = refineMatte(rgba, width, height, alpha, unknown, reference, protect ?? undefined, fallback ?? undefined)
    extendHair(rgba, width, height, result.alpha, alpha, result.colors, hairReach)
    scope.postMessage({ id, type: 'done', alpha: result.alpha, colors: result.colors }, [
      result.alpha.buffer,
      result.colors.buffer,
    ])
  } catch (error) {
    scope.postMessage({
      id,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
