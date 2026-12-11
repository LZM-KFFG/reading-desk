// 触摸横滑翻页。
// 放在引擎层而不是 React 层：foliate 的正文在 iframe 里，指针事件不会冒泡到外层容器。
// 只用位移阈值 + 方向比 + 时限做判定，避免把纵向滚动、长按拖动误判成翻页。

export interface SwipeOptions {
  /** 触发翻页的最小横向位移（px），默认 48 */
  minX?: number
  /** |dx| 至少是 |dy| 的多少倍才算横向意图，默认 1.2 */
  ratio?: number
  /** 手势最长时长（ms），超时视为拖动/长按，默认 800 */
  maxMs?: number
  /** 距离左右边缘多少像素内不接管（留给浏览器自带的滑动导航手势），默认 32 */
  edgeGuard?: number
  /** 返回 true 时整层挂起（如手写批注模式），默认 undefined */
  disabled?: () => boolean
  onNext: () => void
  onPrev: () => void
}

/** 灵敏度预设（设计契约）：宽松=旧默认值，标准=墨水屏推荐，严格=防斜滑误翻 */
export const SWIPE_PRESETS = {
  loose:    { minX: 48, ratio: 1.2, maxMs: 800, edgeGuard: 24 },
  standard: { minX: 72, ratio: 1.5, maxMs: 600, edgeGuard: 32 },
  strict:   { minX: 96, ratio: 2.0, maxMs: 500, edgeGuard: 40 },
} as const

/** 绑定滑动手势，返回解绑函数 */
export function attachSwipe(target: EventTarget, opts: SwipeOptions): () => void {
  const minX = opts.minX ?? 72
  const ratio = opts.ratio ?? 1.5
  const maxMs = opts.maxMs ?? 600
  const edgeGuard = opts.edgeGuard ?? 32

  let tracking = false
  let x0 = 0
  let y0 = 0
  let t0 = 0

  const widthOf = () =>
    (target as any).documentElement?.clientWidth ?? (target as any).clientWidth ?? 0

  const begin = (x: number, y: number) => {
    if (opts.disabled?.()) return
    // 边缘留给浏览器的滑动导航（手机上从左缘右滑＝返回上一页），不抢
    const width = widthOf()
    if (width && (x <= edgeGuard || x >= width - edgeGuard)) return
    tracking = true
    x0 = x
    y0 = y
    t0 = Date.now()
  }

  const finish = (x: number, y: number) => {
    if (!tracking) return
    tracking = false
    if (opts.disabled?.()) return
    const dt = Date.now() - t0
    const dx = x - x0
    const dy = y - y0
    if (dt > maxMs) return
    if (Math.abs(dx) < minX) return
    if (Math.abs(dx) < Math.abs(dy) * ratio) return
    if (dx < 0) opts.onNext()
    else opts.onPrev()
  }

  const abort = () => { tracking = false }

  const hasPointer = typeof (window as any).PointerEvent === 'function'
  const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0

  // 触屏优先用 touch（一定会派发），鼠标才用 pointer。
  // 移动版 Edge 会派发 pointerdown 却不派发 pointerup，走 pointer 会让横滑翻页失效。
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') return // 鼠标走滚轮 / 点击区
    if (e.isPrimary === false) return
    begin(e.clientX, e.clientY)
  }
  const onUp = (e: PointerEvent) => {
    if (e.isPrimary === false) return
    finish(e.clientX, e.clientY)
  }
  const onStart = (e: TouchEvent) => {
    const t = e.touches[0]
    if (t) begin(t.clientX, t.clientY)
  }
  const onEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0]
    if (t) finish(t.clientX, t.clientY)
    else abort()
  }

  if (hasTouch) {
    target.addEventListener('touchstart', onStart as EventListener, { passive: true })
    target.addEventListener('touchend', onEnd as EventListener, { passive: true })
    target.addEventListener('touchcancel', abort as EventListener)
  } else if (hasPointer) {
    target.addEventListener('pointerdown', onDown as EventListener, { passive: true })
    target.addEventListener('pointerup', onUp as EventListener, { passive: true })
    target.addEventListener('pointercancel', abort as EventListener)
  }

  return () => {
    target.removeEventListener('touchstart', onStart as EventListener)
    target.removeEventListener('touchend', onEnd as EventListener)
    target.removeEventListener('touchcancel', abort as EventListener)
    target.removeEventListener('pointerdown', onDown as EventListener)
    target.removeEventListener('pointerup', onUp as EventListener)
    target.removeEventListener('pointercancel', abort as EventListener)
  }
}
