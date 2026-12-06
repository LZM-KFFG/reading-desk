// 翻页热区的手势绑定。
//
// 为什么不直接用 React 的 onClick：
//   墨水屏阅读器（掌阅 iReader、文石 Boox、Kindle 定制浏览器）和部分老 WebView 里，
//   ① PointerEvent 可能整体缺失，或者 pointerup 根本不派发；
//   ② click 有 300ms 延迟，甚至第一次触摸只当成 hover 预览、压根不给 click。
//   只绑 onClick 的后果就是「点了没反应」——这正是墨水屏上翻不了页的主因。
//
// 这里按能力降级：Pointer → Touch → Click，一次手势只翻一页；
// 同时把「在热区上横滑」也接过来——热区是浮在正文之上的，iframe 里的
// attachSwipe 收不到落在热区上的手指，边缘 1/5 的区域原本滑不动。
//
// 另外热区必须配 CSS `touch-action: none`，否则浏览器会把横滑当成页面滚动，
// 发一个 pointercancel 把 pointerup 吞掉。

export interface TapZoneOptions {
  /** 点击（没有明显滑动）时朝哪边翻：左侧热区 -1，右侧热区 +1 */
  clickDir: 1 | -1
  onPrev: () => void
  onNext: () => void
  /** 横向滑动的最小位移（px），默认 44 */
  minX?: number
  /** 横向位移至少是纵向的多少倍才认作滑动，默认 1.2 */
  ratio?: number
}

/** 绑定热区手势，返回解绑函数 */
export function bindTapZone(el: HTMLElement, o: TapZoneOptions): () => void {
  const minX = o.minX ?? 44
  const ratio = o.ratio ?? 1.2

  let active = false
  let x0 = 0
  let y0 = 0
  let t0 = 0
  /** 最近一次由 pointer/touch 处理手势的时间，用来吃掉紧随其后的 click */
  let lastGesture = 0

  const begin = (x: number, y: number) => {
    active = true
    x0 = x
    y0 = y
    t0 = Date.now()
  }
  const cancel = () => { active = false }
  const finish = (x: number, y: number) => {
    if (!active) return
    active = false
    lastGesture = Date.now()
    const dx = x - x0
    const dy = y - y0
    const dt = Date.now() - t0
    // 长按（> 900ms）当成长按选词 / 长按菜单，不翻页
    if (dt > 900) return
    if (Math.abs(dx) >= minX && Math.abs(dx) >= Math.abs(dy) * ratio) {
      if (dx < 0) o.onNext()
      else o.onPrev()
      return
    }
    // 原地轻点：按热区所在的半边翻页
    if (o.clickDir < 0) o.onPrev()
    else o.onNext()
  }

  // 用 typeof 而不是 `in`：有的内核把 PointerEvent 挂成 undefined，
  // `in` 仍然是 true（属性存在），typeof 才反映「能不能用」。
  const hasPointer = typeof window !== 'undefined' && typeof (window as any).PointerEvent === 'function'
  const hasTouch = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0)

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    begin(e.clientX, e.clientY)
  }
  const onPointerUp = (e: PointerEvent) => finish(e.clientX, e.clientY)
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0]
    if (t) begin(t.clientX, t.clientY)
  }
  const onTouchEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0]
    if (!t) { cancel(); return }
    // 吞掉紧随其后的 click：一次触摸只翻一页
    e.preventDefault()
    finish(t.clientX, t.clientY)
  }
  const onClick = (e: MouseEvent) => {
    // 不往外冒：否则会触发 page-area 的 clearSel 和正文轻点
    e.stopPropagation()
    // pointer / touch 已经处理过这次手势，click 只是它的尾巴
    if (Date.now() - lastGesture < 600) return
    lastGesture = Date.now()
    if (o.clickDir < 0) o.onPrev()
    else o.onNext()
  }

  // 同一台设备上 pointer 和 touch 会成对派发，两套都绑会翻两页 —— 只取一套
  const usePointer = hasPointer
  if (usePointer) {
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointerup', onPointerUp)
    el.addEventListener('pointercancel', cancel)
  } else if (hasTouch) {
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchend', onTouchEnd)
    el.addEventListener('touchcancel', cancel)
  }
  // click 永远兜底：鼠标端只有它；墨水屏上 pointerup 不派发时也只剩它能救场
  el.addEventListener('click', onClick)

  return () => {
    el.removeEventListener('pointerdown', onPointerDown)
    el.removeEventListener('pointerup', onPointerUp)
    el.removeEventListener('pointercancel', cancel)
    el.removeEventListener('touchstart', onTouchStart)
    el.removeEventListener('touchend', onTouchEnd)
    el.removeEventListener('touchcancel', cancel)
    el.removeEventListener('click', onClick)
  }
}
