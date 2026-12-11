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

/**
 * 正文轻点（不是划词、不是点链接、不是长按）。
 *
 * 和 bindTapZone 一样按 Pointer → Touch → Click 降级：墨水屏上只绑 click 会因为
 * 延迟或者「首次触摸只当 hover」而收不到，轻点正文和点边缘翻页就都失效。
 * 回调把点击坐标和内容宽度一起交出去，外层据此判断「点的是不是左右边缘」——
 * 这样触屏上就不需要一层挡在正文前面的热区了。
 */
export function bindContentTap(
  doc: Document,
  /** isLink：点中的是不是 <a href>。交给外层决定「边缘翻页」还是「让链接自己跳」 */
  onTap: (x: number, width: number, isLink: boolean) => void,
  widthOf?: () => number,
): () => void {
  let x0 = 0
  let y0 = 0
  let t0 = 0
  /** 最近一次由 pointer/touch 处理手势的时间：用来吃掉紧随其后的合成 click */
  let lastGesture = 0
  /** 最近一次按下的位置/时间：用来判断「这个 click 是不是滑动之后补发的」 */
  let downX = 0
  let downY = 0
  let downT = 0
  /**
   * 宽度多级兜底。传入的容器宽度在移动版 Edge 上偶发为 0，
   * 一旦为 0，边缘判定（x >= width - edge）永远不成立，
   * 点侧边就会落到「切换工具栏」——用户看到的就是「点边不翻页、反而弹菜单」。
   */
  const width = () => {
    const w = widthOf?.()
    if (w && w > 0) return w
    const fe = (doc.defaultView?.frameElement ?? null) as HTMLElement | null
    if (fe?.clientWidth) return fe.clientWidth
    return doc.defaultView?.innerWidth ?? doc.documentElement?.clientWidth ?? window.innerWidth ?? 0
  }

  /**
   * iframe 内的 clientX 不等于屏幕坐标。
   * foliate 的分页器把「所有列」排成一张大画布（实测 11309px），再把 iframe 整个平移，
   * 于是点屏幕左边 24px 处，iframe 里报的是 7000 多。换算回来必须加上 frameElement 的左偏移。
   * 主文档（frameElement 为 null）原样返回。
   */
  const toViewportX = (x: number) => {
    const fe = (doc.defaultView?.frameElement ?? null) as HTMLElement | null
    if (!fe) return x
    try { return x + fe.getBoundingClientRect().left } catch { return x }
  }

  const begin = (x: number, y: number) => { x0 = x; y0 = y; t0 = Date.now(); downX = x; downY = y; downT = Date.now() }

  /**
   * 判断一次「轻点」要不要交给外层。
   * 注意**不再直接排除 <a>**：很多书的封面就是 <a href><img></a>，
   * 提前 return 会让「点封面边缘翻页」永远失效 —— 用户看到的就是「封面卡死」。
   * 链接信息原样传出去，由外层按位置决定：边缘翻页，中间让链接跳。
   */
  const emit = (x: number, y: number, target: EventTarget | null) => {
    const el = target as HTMLElement | null
    if (el?.closest?.('button, .ne-preview')) return
    const sel = doc.getSelection?.()
    if (sel && !sel.isCollapsed && String(sel).trim()) return   // 刚划完词
    lastGesture = Date.now()
    onTap(toViewportX(x), width(), !!el?.closest?.('a[href], area[href]'))
  }

  const end = (x: number, y: number, target: EventTarget | null) => {
    if (!t0) return
    const dt = Date.now() - t0
    t0 = 0
    if (dt > 600) return
    if (Math.abs(x - x0) > 14 || Math.abs(y - y0) > 14) return
    emit(x, y, target)
  }

  const hasPointer = typeof (window as any).PointerEvent === 'function'
  const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0

  const onClick = (e: MouseEvent) => {
    // pointerup / touchend 已经处理过这次手势，click 只是尾巴
    if (Date.now() - lastGesture < 700) return
    // 手指明显划动过（滑动翻页）：有的内核仍会补一个 click，吞掉，
    // 否则「左右滑动翻页」会顺带把工具栏调出来
    if (downT && Date.now() - downT < 1000
      && (Math.abs(e.clientX - downX) > 14 || Math.abs(e.clientY - downY) > 14)) return
    const el = e.target as HTMLElement | null
    if (el?.closest?.('button, .ne-preview')) return
    lastGesture = Date.now()
    onTap(toViewportX(e.clientX), width(), !!el?.closest?.('a[href], area[href]'))
  }

  // 事件源按「触屏优先」二选一：
  //   · 有 touch 就用 touch —— 触屏设备上 touch 事件一定会派发；
  //   · 只有鼠标才用 pointer；
  //   · click 永远兜底。
  //
  // 为什么不是「pointer 优先」也不是「两套都绑」：移动版 Edge 实测会派发 pointerdown
  // 却不派发 pointerup，两套都绑时 touch 的按下会被去重逻辑跳过，结果 tracking 永远是 false，
  // 横滑翻页整个失效；pointerup 又迟迟不来，只能靠 click 兜底 —— 于是滑动被当成轻点。
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0]
    if (t) begin(t.clientX, t.clientY)
  }
  const onTouchEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0]
    if (t) end(t.clientX, t.clientY, e.target)
  }
  const onPointerDown = (e: PointerEvent) => begin(e.clientX, e.clientY)
  const onPointerUp = (e: PointerEvent) => end(e.clientX, e.clientY, e.target)

  if (hasTouch) {
    doc.addEventListener('touchstart', onTouchStart as EventListener, { passive: true, capture: true })
    doc.addEventListener('touchend', onTouchEnd as EventListener, { passive: true, capture: true })
  } else if (hasPointer) {
    doc.addEventListener('pointerdown', onPointerDown as EventListener, { passive: true, capture: true })
    doc.addEventListener('pointerup', onPointerUp as EventListener, { passive: true, capture: true })
  }
  // click 兜底：鼠标端只有它；触摸端在极端情况下（touch 也丢了）还剩它
  doc.addEventListener('click', onClick as EventListener, true)

  return () => {
    doc.removeEventListener('touchstart', onTouchStart as EventListener, true)
    doc.removeEventListener('touchend', onTouchEnd as EventListener, true)
    doc.removeEventListener('pointerdown', onPointerDown as EventListener, true)
    doc.removeEventListener('pointerup', onPointerUp as EventListener, true)
    doc.removeEventListener('click', onClick as EventListener, true)
  }
}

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
