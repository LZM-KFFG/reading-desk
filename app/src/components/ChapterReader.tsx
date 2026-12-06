// 按章阅读器（服务端分章模式的客户端）
//
// 和 foliate 的区别：不下载整本 zip，只取当前这一章的 HTML（几 KB~几十 KB）。
// 章节 HTML 放在 iframe 里渲染，原因有两条：
//   1) EPUB 自带的 CSS 会污染整个页面（它会给 body/p/h1 定样式），iframe 天然隔离；
//   2) 滚动、选中、相对定位都在独立文档里，行为和真实阅读器一致。
// 代价：没有 foliate 那套 CFI 锚点，所以这个模式下不提供划线/批注（原版排版模式仍然有）。
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { colorOf, fontStack, type ReadingSettings } from '../settings'
import { attachSwipe, SWIPE_PRESETS } from '../swipe'
import { createWheelTurner } from '../wheel'

interface Props {
  bookId: string
  settings: ReadingSettings
  /** 打开完成后回调（外层用来收起加载遮罩） */
  onReady?: () => void
  /** 阅读位置百分比（0-100），用于进度条与存档 */
  onProgress?: (pct: number, chapterIndex: number, total: number) => void
  onError?: (msg: string) => void
  /** 轻点正文（非链接、非拖拽）时回调：手机端用来呼出/收起工具栏 */
  onTap?: () => void
  /** 想回到原版排版（划线与批注只有那个模式有） */
  onExit?: () => void
  /**
   * 把翻页能力挂给外层：分页模式下外层的左右热区要能翻页，
   * 而轻量模式的正文在 iframe 里、翻页逻辑在本组件内，外层拿不到。
   */
  turnerRef?: MutableRefObject<{ next: () => void; prev: () => void } | null>
}

interface ChapterMeta { i: number; title: string; size: number }

const chapterKey = (bookId: string) => `rd-chapter:${bookId}`

export default function ChapterReader({ bookId, settings, onReady, onProgress, onError, onTap, onExit, turnerRef }: Props) {
  // 竖排（vertical-rl）的书转成横排显示：手机屏宽下竖排会把一页挤成一条
  const [vertical, setVertical] = useState(false)
  const verticalRef = useRef(vertical)
  verticalRef.current = vertical
  const frameRef = useRef<HTMLIFrameElement>(null)
  const swipeOffRef = useRef<(() => void) | null>(null)
  const onTapRef = useRef(onTap)
  onTapRef.current = onTap
  const onExitRef = useRef(onExit)
  onExitRef.current = onExit
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  /** 下次文档加载完要落到的滚动比例（0 = 顶部） */
  const pendingRatio = useRef(0)
  /** 章末/章首「继续滚就换章」的冷却时间戳，防止一路滚过去连跳好几章 */
  const edgeTurnRef = useRef(0)
  /** 当前章的原始 HTML（改字号/切分页模式时重排用，避免从渲染后的文档里再抠一次） */
  const rawRef = useRef('')
  /** 分页模式（CSS 多栏 + 横向滚动）还是滚动模式 */
  const paginatedRef = useRef(settings.flow === 'paginated')
  paginatedRef.current = settings.flow === 'paginated'
  const [list, setList] = useState<ChapterMeta[]>([])
  const [idx, setIdx] = useState<number>(() => {
    try { return Math.max(0, Number(localStorage.getItem(chapterKey(bookId))) || 0) } catch { return 0 }
  })
  const [doc, setDoc] = useState('')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(true)
  const [err, setErr] = useState('')
  const idxRef = useRef(idx)
  idxRef.current = idx
  const totalRef = useRef(0)

  // 章节列表只取一次
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const r = await fetch(`/api/books/${bookId}/chapters`)
        const j = await r.json()
        if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
        if (!alive) return
        setList(j.chapters ?? [])
        totalRef.current = j.total ?? (j.chapters?.length ?? 0)
        const start = Math.min(idxRef.current, Math.max(0, (j.total ?? 1) - 1))
        if (start !== idxRef.current) { idxRef.current = start; setIdx(start) }
      } catch (e) {
        const msg = String((e as any)?.message ?? e)
        if (!alive) return
        setErr(`分章模式不可用：${msg}`)
        onErrorRef.current?.(msg)
      }
    })()
    return () => { alive = false }
    // onError 每次渲染都是新函数，放进依赖会让「滚一页进度变一下」就重新拉一次章节列表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId])

  // 取当前章
  useEffect(() => {
    let alive = true
    void (async () => {
      setBusy(true)
      try {
        const r = await fetch(`/api/books/${bookId}/chapter/${idx}`)
        const j = await r.json()
        if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
        if (!alive) return
        rawRef.current = j.html || ''
        if (typeof j.vertical === 'boolean') setVertical(j.vertical)
        setDoc(buildDoc(rawRef.current, settings, footHtml(j.total, idx, Boolean(onExitRef.current)), Boolean(j.vertical)))
        setTitle(j.title || '')
        totalRef.current = j.total ?? totalRef.current
        setErr('')
        try { localStorage.setItem(chapterKey(bookId), String(idx)) } catch { /* ignore */ }
      } catch (e) {
        const msg = String((e as any)?.message ?? e)
        if (!alive) return
        setErr(`第 ${idx + 1} 章加载失败：${msg}`)
        onErrorRef.current?.(msg)
      } finally {
        if (alive) setBusy(false)
      }
    })()
    return () => { alive = false }
    // settings 变了要重排，这里只依赖换章；主题变化由下面单独的 effect 处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, idx])

  // 字号/主题变化：重写文档，尽量保住滚动位置。
  // buildDoc 用到什么字段就得进这个 key，否则改了设置（段距/字重/自定义配色）分章模式不生效
  const settingsKey = `${settings.theme}|${settings.customBg}|${settings.customFg}|${settings.fontSize}|${settings.fontWeight}|${settings.lineHeight}|${settings.paraGap}|${settings.fontFamily}|${settings.indent}|${settings.flow}`
  const lastKey = useRef(settingsKey)
  useEffect(() => {
    if (lastKey.current === settingsKey) return
    lastKey.current = settingsKey
    const frame = frameRef.current
    const ratio = scrollRatio(frame)
    pendingRatio.current = ratio
    // 用抓下来的原始章节 HTML 重建：不能从当前文档里抠 body —— 分页包装层会被一起抠出来
    setDoc(buildDoc(rawRef.current, settings, footHtml(totalRef.current, idxRef.current, Boolean(onExitRef.current)), verticalRef.current))
  }, [settingsKey, settings])

  const report = useCallback(() => {
    const frame = frameRef.current
    const total = totalRef.current || 1
    const r = scrollRatio(frame)
    const pct = Math.round(((idxRef.current + (Number.isFinite(r) ? r : 0)) / total) * 1000) / 10
    onProgress?.(Math.min(100, Math.max(0, pct)), idxRef.current, total)
  }, [onProgress])

  const go = (delta: number) => {
    const next = Math.min(Math.max(0, idxRef.current + delta), Math.max(0, (totalRef.current || 1) - 1))
    if (next === idxRef.current) return
    idxRef.current = next
    pendingRatio.current = 0   // 换章从头开始
    setIdx(next)
    const frame = frameRef.current
    if (frame?.contentWindow) frame.contentWindow.scrollTo(0, 0)
    const flow = flowEl(frame)
    if (flow) applyPage(flow, 0)
  }

  /**
   * 分页模式：一次翻一屏（CSS 多栏 + 横向滚动）；
   * 翻到本章头/尾再翻，就抛给上一章/下一章。滚动模式保持原样（横滑直接切章）。
   */
  const turnPage = (dir: 1 | -1) => {
    const frame = frameRef.current
    const el = flowEl(frame)
    if (!paginatedRef.current || !el) { go(dir); return }
    const { total, page } = pageInfo(el)
    const target = page + dir
    // 到头了就把方向抛给上一章/下一章
    if (target < 0 || target >= total) { go(dir); return }
    applyPage(el, target)
    setTimeout(report, 60)
  }

  // 把翻页挂给外层热区：轻量模式没有排版引擎，外层点左/右热区只能走这里
  const turnPageRef = useRef(turnPage)
  turnPageRef.current = turnPage
  useEffect(() => {
    if (!turnerRef) return
    turnerRef.current = {
      next: () => turnPageRef.current(1),
      prev: () => turnPageRef.current(-1),
    }
    return () => { turnerRef.current = null }
  }, [turnerRef])

  // 桌面端方向键：分页模式翻页、滚动模式切章
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 在检索框 / 笔记输入框里按方向键是移动光标，不是翻页
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); turnPage(1) }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); turnPage(-1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // turnPage 只读 ref，闭包无副作用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 卸载时解绑 iframe 内的滑动手势
  useEffect(() => () => { swipeOffRef.current?.(); swipeOffRef.current = null }, [])

  return (
    <div className="chapter-reader">
      <iframe
        ref={frameRef}
        className="chapter-frame"
        title={title || '章节'}
        srcDoc={doc}
        onLoad={() => {
          const frame = frameRef.current
          if (frame?.contentDocument) {
            // 分页模式下滚动的是内层 #rd-flow，滚动模式是文档本身
            const scroller: any = flowEl(frame) ?? frame.contentDocument
            scroller.addEventListener('scroll', report, { passive: true })
            // 换章回顶部；改字号/主题时按比例回到原处（onLoad 里恢复，避免和重排抢时序）
            restoreRatio(frame, pendingRatio.current)
            // 横滑：分页=翻屏，滚动=切章。正文在 iframe 里，事件不会冒泡，必须绑在内容文档上
            swipeOffRef.current?.()
            swipeOffRef.current = attachSwipe(frame.contentDocument, {
              ...SWIPE_PRESETS.loose,
              onNext: () => turnPage(1),
              onPrev: () => turnPage(-1),
            })
            bindTap(frame.contentDocument, () => onTapRef.current?.())
            // 分页模式下的滚轮翻页（正文在 iframe 里，外层的滚轮根本进不来，
            // 之前这里只有滚动模式的边界判定，分页下滚轮是死的）
            const turner = createWheelTurner({
              isScrolled: () => false,
              onNext: () => turnPage(1),
              onPrev: () => turnPage(-1),
              onScrollPx: () => {},
            })
            // 滚动连续模式下的章末出口：滚到底再往下滚就进下一章（滚到顶再往上滚上一章）。
            // 分章模式是整章连续滚动，读者不会为了换章专门去找底栏按钮，
            // 所以这里要跟原版排版模式一样「滚到头自然接上下一章」。
            frame.contentDocument.addEventListener('wheel', e => {
              if (paginatedRef.current) { turner(e); return }
              const doc = frame.contentDocument!
              const el: any = doc.scrollingElement || doc.documentElement
              const max = el.scrollHeight - el.clientHeight
              const now = Date.now()
              // max ≤ 2：整章一屏就装得下，往下滚就该直接换章，否则会卡住
              const fits = max <= 2
              if (now - edgeTurnRef.current < 900) return
              if (e.deltaY > 0 && (fits || max - el.scrollTop <= 2)) { edgeTurnRef.current = now; go(1) }
              else if (e.deltaY < 0 && (fits || el.scrollTop <= 2)) { edgeTurnRef.current = now; go(-1) }
            }, { passive: true })
            // 章末出口：点「下一章」不再经过手势；「改用原版排版」清掉轻量模式
            frame.contentDocument.getElementById('rd-next')?.addEventListener('click', () => go(1))
            frame.contentDocument.getElementById('rd-exit')?.addEventListener('click', () => onExitRef.current?.())
            // 分页模式下：旋转屏幕 / 图片加载完成都会让列宽列数变化，
            // 已翻到的位置要按「页号」重新落位，否则会停在半页处
            const reflow = () => {
              const el = flowEl(frame)
              if (el) applyPage(el, Number(el.dataset.page || 0))
              report()
            }
            frame.contentDocument.addEventListener('load', e => {
              if ((e.target as HTMLElement | null)?.tagName === 'IMG') reflow()
            }, true)
            frame.contentDocument.defaultView?.addEventListener('resize', reflow)
          }
          setBusy(false)
          onReady?.()
          report()
        }}
      />
      {err && <div className="chapter-err">{err}</div>}
      {busy && <div className="chapter-tip">正在取第 {idx + 1} 章…</div>}
      <div className="chapter-nav">
        <button className="chapter-btn" disabled={idx <= 0} onClick={() => go(-1)}>‹ 上一章</button>
        <span className="chapter-pos">{idx + 1} / {totalRef.current || list.length || '?'}{title ? ` · ${title.slice(0, 10)}` : ''}{vertical ? ' · 竖排转横排' : ''}</span>
        <button className="chapter-btn" disabled={idx >= (totalRef.current || 1) - 1} onClick={() => go(1)}>下一章 ›</button>
      </div>
    </div>
  )
}

/** 正文轻点（非链接、非拖拽、非长按）→ 回调。用于呼出/收起工具栏。
 *  正文在 iframe 里，事件不会冒泡到外层，必须绑在内容文档上。 */
function bindTap(doc: Document, onTap: () => void) {
  let x0 = 0
  let y0 = 0
  let t0 = 0
  doc.addEventListener('pointerdown', e => { x0 = e.clientX; y0 = e.clientY; t0 = Date.now() }, { passive: true, capture: true })
  doc.addEventListener('click', e => {
    const t = e.target as HTMLElement | null
    if (t?.closest?.('a[href], button')) return
    if (Date.now() - t0 > 600) return
    if (Math.abs(e.clientX - x0) > 14 || Math.abs(e.clientY - y0) > 14) return
    onTap()
  }, true)
}

/** 分页模式下的翻页容器（不存在就是滚动模式）。
 *  用 transform 平移而不是原生 scrollLeft：原生横滑会和我们的手势叠加，导致半页偏移。 */
function flowEl(frame: HTMLIFrameElement | null): HTMLElement | null {
  return (frame?.contentDocument?.getElementById('rd-flow-inner') as HTMLElement | null) ?? null
}

function pageInfo(el: HTMLElement): { w: number; total: number; page: number } {
  const w = el.clientWidth || 1
  const total = Math.max(1, Math.round(el.scrollWidth / w))
  const page = Math.min(total - 1, Math.max(0, Number(el.dataset.page || 0)))
  return { w, total, page }
}

function applyPage(el: HTMLElement, page: number) {
  const { w, total } = pageInfo(el)
  const p = Math.min(total - 1, Math.max(0, page))
  el.dataset.page = String(p)
  el.style.transform = `translateX(${-p * w}px)`
}

/** 章末出口：下一章 / 改回原版排版。放在正文末尾，滚到底或翻到最后自然看到 */
function footHtml(total: number, idx: number, canExit: boolean): string {
  const hasNext = Number.isFinite(total) && total > 0 ? idx < total - 1 : true
  const next = hasNext ? '<button id="rd-next" type="button">下一章 →</button>' : '<span>已是最后一章</span>'
  const exit = canExit ? '<button id="rd-exit" type="button">改用原版排版</button>' : ''
  return `<div class="rd-end">— 本章完 —<br>${next}${exit}</div>`
}

function scrollRatio(frame: HTMLIFrameElement | null): number {
  const flow = flowEl(frame)
  if (flow) {
    const { total, page } = pageInfo(flow)
    return total <= 1 ? 1 : page / (total - 1)
  }
  const doc = frame?.contentDocument
  if (!doc) return 0
  const el = doc.scrollingElement || doc.documentElement
  const max = el.scrollHeight - el.clientHeight
  if (max <= 0) return 1
  return Math.min(1, Math.max(0, el.scrollTop / max))
}

function restoreRatio(frame: HTMLIFrameElement | null, ratio: number) {
  const r = Math.min(1, Math.max(0, ratio))
  const flow = flowEl(frame)
  if (flow) {
    const { total } = pageInfo(flow)
    applyPage(flow, Math.round(r * Math.max(0, total - 1)))
    return
  }
  const doc = frame?.contentDocument
  if (!doc) return
  const el = doc.scrollingElement || doc.documentElement
  const max = el.scrollHeight - el.clientHeight
  if (max > 0) el.scrollTop = max * r
}

function buildDoc(body: string, s: ReadingSettings, foot = '', vertical = false): string {
  const { bg, fg } = colorOf(s)
  const paginated = s.flow === 'paginated'
  // 分页：正文塞进 #rd-flow，用 CSS 多栏 + 横向滚动做「一屏一页」；
  // 滚动：原来的纵向连续滚动。
  // 竖排原版：保留書式（用 hltr 让電書協模板走横排分支），再强制 horizontal-tb
  const verticalCss = vertical
    ? `html, body, body * { writing-mode: horizontal-tb !important; -webkit-writing-mode: horizontal-tb !important;
    -epub-writing-mode: horizontal-tb !important; text-orientation: mixed !important; }`
    : ''
  const layoutCss = paginated
    ? `html, body { height: 100%; overflow: hidden; }
  body { padding: 0; }
  #rd-flow {
    position: relative; width: 100%; height: 100%; overflow: hidden;
    padding: 18px 0 calc(18px + env(safe-area-inset-bottom)); box-sizing: border-box;
    touch-action: none;
  }
  #rd-flow-inner {
    height: 100%; column-width: 100vw; column-gap: 0; column-fill: auto;
    will-change: transform;
  }
  /* 多栏容器上的 padding 只作用于整块，所以左右留白放在每列的子元素上 */
  #rd-flow-inner > * { margin-left: 20px; margin-right: 20px; }`
    : `body { padding: 20px 20px 72px; }`
  return `<!DOCTYPE html><html${vertical ? ' class="hltr" lang="zh"' : ''}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
  html { -webkit-text-size-adjust: 100%; }
  html, body { margin: 0; padding: 0; background: ${bg}; color: ${fg}; }
  html, body { touch-action: pan-y pinch-zoom; }
  body {
    font-family: ${fontStack(s.fontFamily)};
    font-size: ${Math.round(17 * s.fontSize)}px;
    font-weight: ${s.fontWeight};
    line-height: ${s.lineHeight};
    overflow-wrap: break-word;
    -webkit-overflow-scrolling: touch;
  }
  ${verticalCss}
  ${layoutCss}
  p { margin: ${s.paraGap}em 0; text-align: justify; ${s.indent ? 'text-indent: 2em;' : ''} }
  img, svg, video { max-width: 100%; height: auto; }
  a { color: inherit; text-decoration: underline; }
  h1, h2, h3 { line-height: 1.5; margin: 1.2em 0 .6em; }
  table { max-width: 100%; border-collapse: collapse; }
  td, th { border: 1px solid currentColor; padding: 4px 6px; }
  .chapter-rt { text-align: center; color: ${fg}; opacity: .6; font-size: .85em; padding: 8px 0 16px; }
  .rd-end { margin: 32px 20px 24px; padding-top: 16px; border-top: 1px solid ${fg}; opacity: .75;
    text-align: center; font-size: .85em; line-height: 2; }
  .rd-end button { display: inline-block; margin: 6px 4px; padding: 8px 16px; border-radius: 999px;
    border: 1px solid currentColor; background: none; color: inherit; font-size: 1em; }
  ${s.theme === 'ink' ? '*,*::before,*::after{transition:none!important;animation:none!important;box-shadow:none!important} img{filter:grayscale(1)}' : ''}
</style></head><body>${paginated ? `<div id="rd-flow"><div id="rd-flow-inner">${body}${foot}</div></div>` : body + foot}</body></html>`
}
