// 纯文本阅读器 —— 排版引擎（foliate / pdf.js）在这台设备上跑不动时的兜底。
//
// 为什么要有它：
//   foliate 的分页要在一个 iframe 里做 CSS 多栏布局，某些手机内核上 iframe 的 load
//   事件迟迟不来，分页初始化就永远等不到结果 → 用户只能看着「正在打开…」。
//   正文其实服务端早已提取入库（检索用的那份全文），直接按块吐出来读，
//   排版差一点，但任何内核都能显示。
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { attachSwipe, SWIPE_PRESETS } from '../swipe'
import { createWheelTurner } from '../wheel'
import { bindContentTap } from '../tapzone'

const CHUNK = 40000          // 每次取多少字符（约 2 万字，手机内存友好）
const NEAR_BOTTOM = 600      // 滚动模式：距底部多少像素开始续取

interface Props {
  bookId: string
  /** 上次读到全书的位置（0-100），首次进入用来定位 */
  startPercent?: number
  /** 分页 / 纵向滚动，跟随「排版」设置 */
  paginated?: boolean
  onPercent?: (pct: number) => void
  onReady?: () => void
  onError?: (msg: string) => void
  /** 轻点正文时回调：带坐标与「是否点中链接」 */
  onTap?: (x: number, width: number, isLink: boolean) => void
  /** 用户想再试一次原版排版 */
  onRetryEngine?: () => void
  /** 把翻页能力挂给外层热区（轻量模式没有排版引擎，外层拿不到 next/prev） */
  turnerRef?: MutableRefObject<{ next: () => void; prev: () => void } | null>
}

export default function TextReader({ bookId, startPercent = 0, paginated = false, onPercent, onReady, onError, onTap, onRetryEngine, turnerRef }: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const textRef = useRef('')        // 已加载的正文
  const offsetRef = useRef(0)       // 下一块从哪个字符开始取
  const totalRef = useRef(0)
  const restoredRef = useRef(false)
  const busyRef = useRef(false)
  const pageRef = useRef(0)         // 分页模式：当前第几屏（0 起）
  const pagesRef = useRef(1)        // 分页模式：当前已加载文本共几屏
  const pagedRef = useRef(paginated)
  pagedRef.current = paginated
  const [text, setText] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  /** 按页号汇报进度；滚动模式由 onScroll 计算 */
  const reportPaged = useCallback(() => {
    const loaded = textRef.current.length
    const total = totalRef.current || 1
    if (!loaded) return
    const ratio = pagesRef.current > 1 ? pageRef.current / (pagesRef.current - 1) : 0
    const abs = Math.min(total, offsetRef.current - loaded + loaded * ratio)
    onPercent?.(Math.round((abs / total) * 1000) / 10)
  }, [onPercent])

  const measurePages = useCallback(() => {
    const inner = innerRef.current
    if (!inner) return 1
    const w = inner.clientWidth || 1
    pagesRef.current = Math.max(1, Math.round(inner.scrollWidth / w))
    return pagesRef.current
  }, [])

  /** column-width 不接受百分比，只能量出来写死；容器尺寸变了要重设 */
  const syncColumns = useCallback(() => {
    const box = boxRef.current
    const inner = innerRef.current
    if (!box || !inner) return
    const w = box.clientWidth || 1
    inner.style.columnWidth = `${w}px`
    measurePages()
  }, [measurePages])

  const applyPage = useCallback((p: number) => {
    const inner = innerRef.current
    if (!inner) return
    const pages = measurePages()
    pageRef.current = Math.min(pages - 1, Math.max(0, p))
    inner.style.transform = `translateX(${-pageRef.current * (inner.clientWidth || 1)}px)`
    reportPaged()
  }, [measurePages, reportPaged])

  const fetchChunk = useCallback(async (offset: number): Promise<boolean> => {
    if (busyRef.current) return false
    busyRef.current = true
    setBusy(true)
    try {
      const r = await fetch(`/api/books/${bookId}/text?offset=${offset}&limit=${CHUNK}`)
      const j = await r.json()
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
      totalRef.current = j.total
      textRef.current += j.text
      offsetRef.current = j.offset + j.text.length
      setText(textRef.current)
      setErr('')
      onReady?.()
      return !j.done
    } catch (e) {
      const msg = String((e as any)?.message ?? e)
      setErr(`文字模式取正文失败：${msg}`)
      onError?.(msg)
      return false
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [bookId, onError, onReady])

  // 首块：从上次位置往前挪一点，让读到的第一屏对得上
  useEffect(() => {
    void (async () => {
      // 先拿总量（limit 很小，几乎零成本），据此算出起始偏移
      let start = 0
      try {
        const r = await fetch(`/api/books/${bookId}/text?offset=0&limit=2000`)
        const j = await r.json()
        if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
        totalRef.current = j.total
        start = Math.max(0, Math.floor(j.total * (startPercent || 0) / 100) - 2000)
      } catch (e) {
        setErr(`文字模式不可用：${String((e as any)?.message ?? e)}`)
        onError?.(String((e as any)?.message ?? e))
        return
      }
      offsetRef.current = start
      await fetchChunk(start)
      if (restoredRef.current || totalRef.current <= 0) return
      restoredRef.current = true
      const loaded = textRef.current.length
      const inChunk = (totalRef.current * (startPercent || 0) / 100) - start
      const ratio = loaded > 0 ? Math.min(1, Math.max(0, inChunk / loaded)) : 0
      requestAnimationFrame(() => {
        if (pagedRef.current) {
          // 分页模式：换算成页号后落位（列宽要等一帧才稳定）
          applyPage(Math.round(ratio * (measurePages() - 1)))
        } else if (boxRef.current) {
          boxRef.current.scrollTop = boxRef.current.scrollHeight * ratio
        }
      })
    })()
    // 只在换书时初始化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId])

  // 触底续取（仅滚动模式）
  const onScroll = useCallback(() => {
    if (pagedRef.current) return
    const box = boxRef.current
    if (!box) return
    const loaded = textRef.current.length
    const total = totalRef.current || 1
    const done = offsetRef.current >= total
    if (!done && box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM) void fetchChunk(offsetRef.current)
    if (loaded > 0) {
      const abs = Math.min(total, offsetRef.current - loaded + loaded * (box.scrollTop / Math.max(1, box.scrollHeight - box.clientHeight)))
      onPercent?.(Math.round((abs / total) * 1000) / 10)
    }
  }, [fetchChunk, onPercent])

  /** 分页模式翻屏：翻到尾巴就续取下一块正文，不再有内容就停住 */
  const turn = useCallback(async (dir: 1 | -1) => {
    const next = pageRef.current + dir
    if (next < 0) return
      if (next > pagesRef.current - 1) {
        if (offsetRef.current >= (totalRef.current || 1)) return
        await fetchChunk(offsetRef.current)
        syncColumns()
        if (next > pagesRef.current - 1) { applyPage(pagesRef.current - 1); return }
      }
      applyPage(next)
    }, [applyPage, fetchChunk, syncColumns])

  // 把翻页挂给外层热区：轻量模式没有排版引擎，外层点左/右热区只能走这里
  useEffect(() => {
    if (!turnerRef) return
    turnerRef.current = {
      next: () => void turn(1),
      prev: () => void turn(-1),
    }
    return () => { turnerRef.current = null }
  }, [turnerRef, turn])

  // 轻点正文：带坐标交给外层（触屏时左右边缘 = 翻页，其余位置 = 呼出工具栏）。
  // 走 bindContentTap 而不是 JSX 的 onClick：墨水屏上 click 有延迟、甚至不派发。
  const onTapRef = useRef(onTap)
  onTapRef.current = onTap
  useEffect(() => {
    return bindContentTap(
      document,
      (x, w, isLink) => {
        const box = boxRef.current
        // 坐标换成「相对正文左上角」：宽屏下正文不在 x=0，得减掉偏移
        const left = box?.getBoundingClientRect().left ?? 0
        onTapRef.current?.(x - left, w, isLink)
      },
      () => boxRef.current?.clientWidth ?? window.innerWidth,
    )
  }, [])

  // 分页模式：横滑翻屏 + 方向键 + 鼠标滚轮
  useEffect(() => {
    if (!paginated) {
      // 从分页切回滚动时，分页留下的内联样式还在：正文会带着平移偏移和多栏列宽
      const inner = innerRef.current
      if (inner) { inner.style.transform = ''; inner.style.columnWidth = '' }
      return
    }
    syncColumns()
    applyPage(pageRef.current)
    const off = attachSwipe(boxRef.current!, {
      ...SWIPE_PRESETS.loose,
      onNext: () => void turn(1),
      onPrev: () => void turn(-1),
    })
    // 文字模式的正文是普通 DOM，滚轮能进来；分页下必须自己翻屏（原来只有滑动和方向键）
    const turner = createWheelTurner({
      isScrolled: () => false,
      onNext: () => void turn(1),
      onPrev: () => void turn(-1),
      onScrollPx: () => {},
    })
    const box = boxRef.current!
    const onWheel = (e: WheelEvent) => turner(e)
    box.addEventListener('wheel', onWheel, { passive: true })
    const onKey = (e: KeyboardEvent) => {
      // 在检索框 / 笔记输入框里按方向键是移动光标，不是翻页
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); void turn(1) }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); void turn(-1) }
    }
    const onResize = () => { syncColumns(); applyPage(pageRef.current) }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      off()
      box.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [paginated, applyPage, syncColumns, turn])

  // 续取到新内容后重新测量，别停在第 0 页
  useEffect(() => {
    if (!paginated) return
    const page = pageRef.current
    syncColumns()
    applyPage(page)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, paginated])

  return (
    <div className={`text-reader${paginated ? ' paged' : ''}`} ref={boxRef} onScroll={onScroll}>
      <div className="text-reader-inner" ref={innerRef}>
        {err && <div className="text-reader-err">{err}</div>}
        {!text && !err && <div className="text-reader-tip">正在取正文…</div>}
        {text.split('\n').map((line, i) => {
          const t = line.trim()
          return t ? <p key={i}>{t}</p> : <div key={i} className="text-reader-gap" />
        })}
        {busy && <div className="text-reader-tip">继续加载…</div>}
        {onRetryEngine && (
          <div className="text-reader-foot">
            <button className="btn small ghost" onClick={onRetryEngine}>改用原版排版</button>
          </div>
        )}
      </div>
    </div>
  )
}
