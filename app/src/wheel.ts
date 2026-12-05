// 鼠标滚轮 → 翻页 / 滚动
//
// 为什么单独收口：滚轮在两处入口（正文 iframe 内的文档、正文外层的热区）都会来，
// 两处各写一套「350ms 节流 + delta>20」会带来两个硬伤：
//   1) 阈值只看单次事件、不做累积 —— 触控板/精密滚轮每次只给 1~5px，永远到不了 20，
//      表现为「滚轮完全没反应」；
//   2) 350ms 硬锁 —— 快速滚 5 格只翻 1 页，滚轮跟手性直接没了。
// 这里改成：离散格（鼠标滚轮，一格的 delta 通常 ≥ 40）一格一页；连续流（触控板）
// 累积到阈值才翻一页，且一次连续手势最多翻一页（惯性不连翻）。

export interface WheelTurnerOpts {
  /** 当前是不是滚动连续模式：滚动模式不翻页，把 delta 原样交给滚动 */
  isScrolled: () => boolean
  onNext: () => void
  onPrev: () => void
  /** 滚动模式下的滚动像素数（正 = 向下） */
  onScrollPx: (px: number) => void
  /** 连续流触发一次翻页所需的累积位移，默认 48 */
  threshold?: number
  /** 两次翻页之间的最小间隔（ms），默认 90 */
  gapMs?: number
}

export interface WheelTurner {
  (e: WheelEvent): void
  reset(): void
}

/** deltaMode 归一化：0=像素 1=行 2=页 */
const unitOf = (e: WheelEvent) => (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1)

export function createWheelTurner(opts: WheelTurnerOpts): WheelTurner {
  const threshold = opts.threshold ?? 48
  const gapMs = opts.gapMs ?? 90
  let acc = 0
  let lastT = 0
  let lastTurn = 0
  let streamLocked = false

  const fn = ((e: WheelEvent) => {
    // 捏合缩放（ctrl+wheel）不是翻页
    if (e.ctrlKey) return
    const unit = unitOf(e)
    const dx = e.deltaX * unit
    const dy = e.deltaY * unit
    // 以纵向为主：横向甩动（触控板左右滑）不参与翻页
    const d = Math.abs(dy) >= Math.abs(dx) ? dy : dx
    if (!d) return

    if (opts.isScrolled()) {
      opts.onScrollPx(d)
      return
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const gap = now - lastT
    lastT = now

    // 离散格（真实鼠标滚轮）：一格一次，不受「一次手势一页」限制
    if (e.deltaMode !== 0 || Math.abs(d) >= 40) {
      if (now - lastTurn < gapMs) return
      lastTurn = now
      acc = 0
      streamLocked = false
      if (d > 0) opts.onNext()
      else opts.onPrev()
      return
    }

    // 连续流（触控板 / 平滑滚轮）：手势间断就重新解锁并清空累积
    if (gap > 180) {
      streamLocked = false
      acc = 0
    }
    if (streamLocked) return

    acc += d
    if (Math.abs(acc) < threshold) return
    acc = 0
    streamLocked = true          // 惯性尾巴不再翻页，等手势真正停下来
    lastTurn = now
    if (d > 0) opts.onNext()
    else opts.onPrev()
  }) as WheelTurner

  fn.reset = () => { acc = 0; lastT = 0; lastTurn = 0; streamLocked = false }
  return fn
}
