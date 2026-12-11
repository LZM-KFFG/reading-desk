import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../api'
import type { Annotation, Anchor, Book, CoachState, ElementKind, ReviewItem, TocNode } from '../types'
import { ELEMENTS } from '../types'
import type { Engine, SelectionInfo } from '../engines/types'
import { FoliateEngine } from '../engines/foliateEngine'
import { PdfEngine } from '../engines/pdfEngine'
import CoachDrawer from '../components/CoachDrawer'
import RangeRow from '../components/RangeRow'
import { attachSwipe, SWIPE_PRESETS } from '../swipe'
import { createWheelTurner } from '../wheel'
import { bindTapZone } from '../tapzone'
import InkLayer from '../components/InkLayer'
import TextReader from '../components/TextReader'
import ChapterReader from '../components/ChapterReader'
import { isEinkDisplay, pageKeyOf } from '../ink'
import { useDevice, saveUiMode } from '../device'
import MindmapView from '../components/MindmapView'
import { loadSettings, saveSettings, THEMES, FONTS, colorOf, filterOf, DEFAULT_SETTINGS, type ReadingSettings, type Theme } from '../settings'

// 红绿灯三色：绿=理解（普通划线）、黄=存疑、红=不懂（后两者自动归入「任何疑问」）
const HL_COLORS = [
  { name: '绿灯·懂了', value: 'rgba(105, 240, 174, 0.4)', element: '普通划线' as ElementKind, tag: '' },
  { name: '黄灯·存疑', value: 'rgba(255, 213, 0, 0.45)', element: '任何疑问' as ElementKind, tag: '【黄灯·存疑】' },
  { name: '红灯·不懂', value: 'rgba(255, 110, 110, 0.4)', element: '任何疑问' as ElementKind, tag: '【红灯·不懂】' },
]

const toAnchor = (a: Annotation): Anchor => ({ type: a.anchor_type, value: a.anchor_value } as Anchor)

const NOTE_FILES: Record<string, string> = {
  '00': '目标卡片', '01': '概念清单', '02': '思维导图', '03': '九要素笔记', '04': '读书文章',
}

/** 极简 Markdown 预览：标题 / 列表 / 引用 / 加粗（仅笔记预览用） */
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
function renderMdLite(text: string): string {
  return text.split('\n').map(line => {
    const esc = escHtml(line)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    if (/^###\s/.test(line)) return `<div class="md-h3">${esc.replace(/^###\s*/, '')}</div>`
    if (/^##\s/.test(line)) return `<div class="md-h2">${esc.replace(/^##\s*/, '')}</div>`
    if (/^#\s/.test(line)) return `<div class="md-h1">${esc.replace(/^#\s*/, '')}</div>`
    if (/^>\s?/.test(line)) return `<div class="md-quote">${esc.replace(/^>\s?/, '')}</div>`
    if (/^[-*]\s/.test(line)) return `<div class="md-li">• ${esc.replace(/^[-*]\s*/, '')}</div>`
    if (!line.trim()) return '<div class="md-blank">&nbsp;</div>'
    return `<div>${esc}</div>`
  }).join('')
}

export default function Reader({ bookId, onBack }: { bookId: string; onBack: () => void }) {
  const [book, setBook] = useState<Book | null>(null)
  const [annotations, setAnnotations] = useState<Annotation[]>([])
  const [tab, setTab] = useState<'toc' | 'marks' | 'bookmarks' | 'mindmap' | 'search'>('toc')
  const [toc, setToc] = useState<TocNode[]>([])
  const [chapter, setChapter] = useState('')
  const [percent, setPercent] = useState(0)
  const [pageLabel, setPageLabel] = useState('')
  const [loading, setLoading] = useState(true)
  const [stage, setStage] = useState('')
  const [openSecs, setOpenSecs] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  // 轻量模式：不走 foliate / pdf.js 排版引擎，直接读服务端拆好的内容
  //   'chapter' = 服务端分章（EPUB，保留原版 CSS 与图片，首屏只取一章）
  //   'text'    = 纯文字（任何格式都能读，最省资源）
  //   null      = 原版排版
  const [liteMode, setLiteMode] = useState<'chapter' | 'text' | null>(() => {
    try {
      const q = new URLSearchParams(window.location.search)
      if (q.has('text')) return 'text'
      if (q.has('chapter') || q.has('lite')) return 'chapter'
      const saved = localStorage.getItem(`rd-lite:${bookId}`)
      if (saved === 'chapter' || saved === 'text') return saved
      return null
    } catch { return null }
  })
  const [liteStartPct, setLiteStartPct] = useState(0)
  const [error, setError] = useState('')
  const [sel, setSel] = useState<SelectionInfo | null>(null)
  const [noteDraft, setNoteDraft] = useState<{ quote: string; anchor: Anchor; chapter: string } | null>(null)
  const [annPopup, setAnnPopup] = useState<{ a: Annotation; rect: DOMRect } | null>(null)
  const [editEl, setEditEl] = useState<ElementKind>('普通划线')
  const [editNote, setEditNote] = useState('')
  const [notesInfo, setNotesInfo] = useState<{ dir: string; relative: string } | null>(null)
  const [outline, setOutline] = useState('')
  const [coach, setCoach] = useState<CoachState | null>(null)
  const [coachOpen, setCoachOpen] = useState(false)
  const [askCtx, setAskCtx] = useState<{ quote: string; chapter: string } | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [searchQ, setSearchQ] = useState('')
  const [hits, setHits] = useState<{ excerpt: string; label: string; anchor: Anchor | null }[]>([])
  const [searchNote, setSearchNote] = useState('')
  const [qaQ, setQaQ] = useState('')
  const [qaAnswer, setQaAnswer] = useState<string | null>(null)
  const [qaBusy, setQaBusy] = useState(false)
  const [dueReview, setDueReview] = useState<ReviewItem | null>(null)
  const [mmView, setMmView] = useState<'map' | 'outline'>('map')
  const [mmZoom, setMmZoom] = useState(false)
  const [editNoteFile, setEditNoteFile] = useState<{ key: string; name: string } | null>(null)
  const [noteText, setNoteText] = useState('')
  const [notePreview, setNotePreview] = useState(false)
  const [settings, setSettings] = useState<ReadingSettings>(() => loadSettings())
  const [showSettings, setShowSettings] = useState(false)
  const [sideOpen, setSideOpen] = useState(false) // 窄屏侧栏抽屉
  const [inkOn, setInkOn] = useState(false)       // 手写批注模式：挂起翻页热区/横滑/选词
  const [inkPrompt, setInkPrompt] = useState(false) // 墨水屏一次性主题推荐
  // ---- 设备档位与沉浸式外壳 ----
  const dev = useDevice()
  const phone = dev.layout === 'phone'             // 手机：极简顶栏 + 底部工具条 + 点按呼出
  const [chrome, setChrome] = useState(true)       // 顶栏/底栏是否展开（沉浸式）
  const [sheet, setSheet] = useState(false)        // 手机动作面板
  const [sideOff, setSideOff] = useState(false)    // 宽屏收起侧栏，正文吃满
  const [setSec, setSetSec] = useState<'type' | 'theme' | 'gesture'>('type')
  const [dragPct, setDragPct] = useState<number | null>(null) // 进度条拖动中的草稿值
  const inkOnRef = useRef(false)
  inkOnRef.current = inkOn
  const settingsRef = useRef<ReadingSettings>(settings)
  const containerRef = useRef<HTMLDivElement>(null)
  const pageAreaRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<Engine | null>(null)
  const posTimer = useRef<number | undefined>(undefined)
  const toastTimer = useRef<number | undefined>(undefined)
  const anchorRef = useRef<Anchor | null>(null)
  const coachRef = useRef<CoachState | null>(null)
  const prevChapterRef = useRef('')
  const statusPatched = useRef(false)
  // 轻点正文的判定要用「点击那一刻」的状态：引擎回调只注册一次，闭包会过期
  const uiRef = useRef({ phone: false, busy: false })
  uiRef.current = {
    phone,
    busy: !!(sel || annPopup || noteDraft || editNoteFile || mmZoom || sheet || showSettings || sideOpen || coachOpen),
  }
  // 轻点正文：引擎（foliate/pdf）和分章/文字模式都要用，统一放这里。
  // 带坐标——触屏上左右边缘要翻页，不再靠一层挡在正文前面的热区。
  const handleTapRef = useRef<(x?: number, w?: number, isLink?: boolean) => void>(() => {})

  /**
   * 平板 / 宽窗口的跨页双栏：正文区够宽才排两栏（每栏 ≈ 30–40 字），
   * 手机、墨水屏、以及正文区被侧栏挤窄时一律单栏。
   */
  const effSettings = useMemo<ReadingSettings>(() => {
    const pageWidth = dev.width - (phone || sideOff ? 0 : 300)
    if (!settings.spreadAuto || phone || dev.eink || pageWidth < 900) return settings
    const col = Math.round(Math.min(620, Math.max(380, pageWidth / 2 - 28)))
    return { ...settings, columns: 2, maxWidth: col }
  }, [settings, dev.width, dev.eink, phone, sideOff])
  const effRef = useRef(effSettings)
  const liteRef = useRef(liteMode)
  liteRef.current = liteMode
  /** 切换并记住：这本书在这台设备上该走哪种读法（原版 / 分章 / 纯文字） */
  const useLite = useCallback((m: 'chapter' | 'text' | null) => {
    setLiteMode(m)
    try {
      if (m) localStorage.setItem(`rd-lite:${bookId}`, m)
      else localStorage.removeItem(`rd-lite:${bookId}`)
    } catch { /* ignore */ }
  }, [bookId])
  effRef.current = effSettings

  const loadNotes = useCallback(async () => {
    try {
      setNotesInfo(await api.getNotesInfo(bookId))
      setOutline(await api.getNoteFile(bookId, '02'))
    } catch { /* 笔记夹未就绪时忽略 */ }
  }, [bookId])

  useEffect(() => { void loadNotes() }, [loadNotes])

  // 阅读设置：变化即应用并持久化
  const updateSettings = useCallback((patch: Partial<ReadingSettings>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch }
      settingsRef.current = next
      saveSettings(next)
      return next
    })
  }, [])
  useEffect(() => { engineRef.current?.applySettings?.(effSettings) }, [effSettings])

  // 进入手机档位：默认把顶栏/底栏收起来，让正文吃满整屏；首次给一次手势提示
  useEffect(() => {
    if (!phone) { setChrome(true); return }
    setChrome(false)
    if (dev.eink) return   // 墨水屏刷新慢，别用一条 6 秒后消失的提示制造额外残影
    try {
      if (localStorage.getItem('rd-immersive-tip')) return
      localStorage.setItem('rd-immersive-tip', '1')
    } catch { /* ignore */ }
    setToast('轻点正文呼出工具栏 · 左右边缘轻点翻页')
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 6000) as unknown as number
  }, [phone, dev.eink])

  // 阅读主题同步到 body：CSS 按 [data-reader-theme="ink"] 做墨水屏纯黑白/去动画覆盖
  useEffect(() => {
    document.body.dataset.readerTheme = settings.theme
    return () => { delete document.body.dataset.readerTheme }
  }, [settings.theme])

  // 墨水屏一次性推荐：检测到慢刷新/单色屏且未选墨水主题时询问
  useEffect(() => {
    try {
      if (isEinkDisplay() && settingsRef.current.theme !== 'ink'
        && !localStorage.getItem('rd-eink-prompted')) setInkPrompt(true)
    } catch { /* ignore */ }
  }, [])

  // 本书是否有到期的复习
  useEffect(() => {
    api.getReviews().then(rs => {
      setDueReview(rs.find(r => r.book_id === bookId && r.due) ?? null)
    }).catch(() => {})
  }, [bookId])

  useEffect(() => {
    let disposed = false
    let startPct = 0
    let fmt = ''
    setLoading(true)
    setError('')
    setStage('')
    void (async () => {
      try {
        setStage('读取书籍信息…')
        const b = await api.getBook(bookId)
        if (disposed) return
        setBook(b)
        startPct = b.position?.percent ?? 0
        fmt = b.format
        api.getCoach(bookId).then(c => { coachRef.current = c; setCoach(c) }).catch(() => {})
        setStage('载入标注…')
        const anns = await api.listAnnotations(bookId)
        if (disposed) return
        setAnnotations(anns)
        // 已经选了轻量模式（?chapter=1 / ?text=1 或上次引擎失败后记住的）：不必再拉起排版引擎
        if (liteRef.current) { setLoading(false); return }
        const engine: Engine = b.format === 'pdf' ? new PdfEngine() : new FoliateEngine()
        engineRef.current = engine
        engine.onRelocate(r => {
          setChapter(r.chapter)
          setPercent(r.percent)
          if (r.pageLabel !== undefined) setPageLabel(r.pageLabel)
          anchorRef.current = r.anchor
          // 章节边界提示（仅精读期，教练默认静默）
          if (r.chapter && prevChapterRef.current && r.chapter !== prevChapterRef.current
            && coachRef.current?.stage === '精读期') {
            setToast(`已读完「${prevChapterRef.current}」— 提取关键词，做这章的导图分支了吗？`)
            clearTimeout(toastTimer.current)
            toastTimer.current = setTimeout(() => setToast(null), 6000) as unknown as number
          }
          if (r.chapter) prevChapterRef.current = r.chapter
          clearTimeout(posTimer.current)
          posTimer.current = setTimeout(() => {
            if (disposed) return
            void api.updateBook(bookId, {
              position: { anchor_type: r.anchor.type, anchor_value: r.anchor.value, percent: r.percent, chapter: r.chapter },
            })
            if (!statusPatched.current && (coachRef.current?.stage ?? '未开读') === '未开读') {
              statusPatched.current = true
              void api.updateBook(bookId, { status: '阅读中' })
            }
          }, 800) as unknown as number
        })
        engine.onSelect(s => { setAnnPopup(null); setSel(s) })
        engine.onAnnotationClick((a, rect) => {
          setSel(null)
          setEditEl(a.element ?? '普通划线')
          setEditNote(a.note ?? '')
          setAnnPopup({ a, rect })
        })
        engine.onError(msg => setError(msg))
        // 手机：轻点正文空白 = 呼出 / 收起工具栏；有面板开着时先关面板
        // （手机上没有桌面那种「点外面关掉」的出口，正文是最顺手的关闭手势）
        engine.onTap?.((x, w, isLink) => handleTapRef.current(x, w, isLink))
        await engine.open({
          container: containerRef.current!,
          url: api.fileUrl(b),
          startPosition: b.position ? ({ type: b.position.anchor_type, value: b.position.anchor_value } as Anchor) : null,
          annotations: anns,
          onStage: s => { if (!disposed) setStage(s) },
        })
        setToc(engine.toc)
        engine.applySettings(effRef.current)
        if (!disposed) setLoading(false)
      } catch (e) {
        // 关键：失败时必须摘掉 loading 遮罩，否则错误被「正在打开…」盖住，看起来就是永久卡死
        if (disposed) return
        setLoading(false)
        const msg = String((e as any)?.message ?? e)
        // 引擎起不来（超时 / 内核不支持 / PDF worker 报错）时不再让用户对着错误页发呆：
        // EPUB 走服务端分章（保留原版图片和排版样式，首屏只取一章），其他格式走纯文字。
        if (/超时|内核|引擎|分页|排版|Worker|not a function|渲染失败/.test(msg)) {
          setLiteStartPct(startPct)
          const mode = fmt === 'epub' ? 'chapter' : 'text'
          useLite(mode)
          setError('')
          setToast(mode === 'chapter'
            ? '这台手机的排版引擎没跑起来，已切到分章模式：只取当前这一章，图片和原版样式都在'
            : '这台手机的排版引擎没跑起来，已切到文字模式：内容一样，只是没有原版排版')
          clearTimeout(toastTimer.current)
          toastTimer.current = setTimeout(() => setToast(null), 8000) as unknown as number
        } else {
          setError(msg)
        }
      }
    })()
    return () => {
      disposed = true
      clearTimeout(posTimer.current)
      engineRef.current?.destroy()
      engineRef.current = null
    }
  }, [bookId, reloadKey])

  // 打开计时：没有这台手机无法调试时，「已等 12 秒」和「卡在下载 3.2/12 MB」
  // 就是判断「慢」还是「死」的唯一线索
  useEffect(() => {
    if (!loading) return
    const t0 = Date.now()
    setOpenSecs(0)
    const h = setInterval(() => setOpenSecs(Math.round((Date.now() - t0) / 1000)), 500)
    return () => clearInterval(h)
  }, [loading, reloadKey])

  const clearSel = useCallback(() => {
    setSel(null)
    engineRef.current?.deselect()
  }, [])

  // 轻点正文：有面板开着就先全部收起，否则切换顶栏/底栏的显隐。
  // 这条路径原版排版和分章/文字模式共用，否则进入轻量模式后就没有任何入口能叫出「Aa 排版」。
  // 桌面端也必须先收起：正文在 iframe 里，点击压根冒泡不到外层那个 onClick，
  // 不做这一步就会出现「点正文空白处，排版面板还挂在那儿下不来」。
  const toggleChrome = useCallback(() => {
    if (uiRef.current.busy) {
      setShowSettings(false); setSheet(false); setSideOpen(false)
      setAnnPopup(null); setSel(null); clearSel()
      return
    }
    if (!uiRef.current.phone) return
    setChrome(v => !v)
  }, [clearSel])

  // 弹窗（选词菜单 / 标注编辑）打开时：点击外部、滚轮、滚动任意一处即关闭。
  // 注意用 capture 阶段监听 window——正文在 iframe 外层的点击/滚动也要能收到。
  useEffect(() => {
    if (!sel && !annPopup) return
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('.popup')) return
      setAnnPopup(null)
      clearSel()
    }
    const onScroll = () => { setAnnPopup(null); clearSel() }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('wheel', onScroll, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('wheel', onScroll, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [sel, annPopup, clearSel])

  // 排版面板 / 更多面板打开时，点面板之外的任何地方都收起。
  // 正文在 iframe 里那部分靠 toggleChrome（引擎的轻点回调）兜住，这里管的是侧栏、
  // 顶栏按钮、以及各种 stopPropagation 过的按钮 —— 否则会出现「点了别处面板还赖着」。
  useEffect(() => {
    if (!showSettings && !sheet) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest?.('.settings-pop, .sheet, [data-pop-anchor]')) return
      setShowSettings(false); setSheet(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [showSettings, sheet])

  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (noteDraft || annPopup) return
      // 在输入框 / 下拉框 / 笔记编辑器里按方向键是移动光标，不是翻页
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'Escape') { clearSel(); setAnnPopup(null); setShowSettings(false); setSheet(false) }
      if (e.key === 'ArrowLeft') { e.preventDefault(); engineRef.current?.prev() }
      if (e.key === 'ArrowRight') { e.preventDefault(); engineRef.current?.next() }
    }
    window.addEventListener('keydown', f)
    return () => window.removeEventListener('keydown', f)
  }, [noteDraft, annPopup, clearSel])

  // 滚轮翻页（统一判定：离散格一格一页、触控板累积+防惯性连翻）；滚动模式下交给滚动容器。
  // 正文在 iframe 里的滚轮由引擎自己在内容文档上接管（见 foliateEngine 的 onDocWheel），
  // 这里只处理落在热区 / 边条上的滚轮，两条路径共用同一套判定，手感才一致。
  useEffect(() => {
    const area = pageAreaRef.current
    if (!area) return
    const turner = createWheelTurner({
      isScrolled: () => settingsRef.current.flow === 'scrolled' && !!engineRef.current?.scrollByPx,
      onNext: () => engineRef.current?.next(),
      onPrev: () => engineRef.current?.prev(),
      onScrollPx: px => engineRef.current?.scrollByPx?.(px),
    })
    const onWheel = (e: WheelEvent) => {
      const eng = engineRef.current
      if (eng?.wheel) { eng.wheel(e); return }
      turner(e)
    }
    area.addEventListener('wheel', onWheel, { passive: true })
    return () => area.removeEventListener('wheel', onWheel)
  }, [])

  // 触摸横滑翻页：正文在 iframe 里由引擎接管，但两侧的点击翻页区盖在 iframe 之上，
  // 落在热区上的滑动进不了 iframe，这里补一层。
  // PDF 由引擎直接在容器上接管（事件会冒泡到这里），跳过以免一次滑动翻两页。
  useEffect(() => {
    const area = pageAreaRef.current
    if (!area || book?.format === 'pdf') return
    const turn = (dir: 1 | -1) => {
      if (settingsRef.current.flow === 'scrolled') return
      clearSel()
      if (dir > 0) engineRef.current?.next()
      else engineRef.current?.prev()
    }
    const preset = SWIPE_PRESETS[settings.swipePreset] ?? SWIPE_PRESETS.standard
    return attachSwipe(area, {
      ...preset,
      disabled: () => inkOnRef.current,   // 手写模式整层挂起
      onNext: () => turn(1), onPrev: () => turn(-1),
    })
  }, [book?.format, clearSel, settings.swipePreset])

  const createMark = async (body: Parameters<typeof api.createAnnotation>[1]) => {
    if (!book || !engineRef.current) return null
    const a = await api.createAnnotation(book.id, body)
    if (a.kind !== 'bookmark') await engineRef.current.addHighlight(a)
    setAnnotations(xs => [...xs, a])
    void loadNotes()
    return a
  }

  const doHighlight = async (c: typeof HL_COLORS[number]) => {
    if (!sel) return
    // 墨水主题不用半透明彩色（墨水屏灰阶=抖动噪点），落实心浅灰
    const color = settingsRef.current.theme === 'ink' ? '#dcdcdc' : c.value
    await createMark({
      kind: 'highlight', element: c.element, color,
      anchor_type: sel.anchor.type, anchor_value: sel.anchor.value,
      quote: sel.text, note: c.tag, chapter,
    })
    clearSel()
  }

  const doBookmark = async () => {
    if (!anchorRef.current) return
    await createMark({ kind: 'bookmark', anchor_type: anchorRef.current.type, anchor_value: anchorRef.current.value, chapter })
  }

  const saveNote = async (note: string, element: ElementKind) => {
    if (!noteDraft) return
    await createMark({
      kind: 'note', element, color: 'rgba(100, 181, 246, 0.35)',
      anchor_type: noteDraft.anchor.type, anchor_value: noteDraft.anchor.value,
      quote: noteDraft.quote, note, chapter: noteDraft.chapter,
    })
    setNoteDraft(null)
    clearSel()
  }

  const saveEdit = async () => {
    if (!annPopup) return
    const updated = await api.patchAnnotation(annPopup.a.id, { element: editEl, note: editNote })
    setAnnotations(xs => xs.map(x => (x.id === updated.id ? updated : x)))
    setAnnPopup(null)
    void loadNotes()
  }

  const openNoteEditor = async (key: string, name: string) => {
    try {
      setNoteText(await api.getNoteFile(bookId, key))
      setEditNoteFile({ key, name })
      setNotePreview(false)
    } catch (e) { setError(String(e)) }
  }

  const saveNoteFile = async () => {
    if (!editNoteFile) return
    await api.saveNoteFile(bookId, editNoteFile.key, noteText)
    setEditNoteFile(null)
    void loadNotes()
  }

  const doSearch = async () => {
    const q = searchQ.trim()
    if (!q || !book) return
    setSearchNote('检索中…'); setHits([]); setQaAnswer(null)
    try {
      // PDF 与轻量模式（分章 / 纯文字）都没有可检索的排版引擎，走服务端全文；
      // 原来这里直接 `!engineRef.current` 返回，轻量模式下点「搜」毫无反应。
      if (book.format === 'pdf' || !engineRef.current) {
        const r = await api.searchBook(bookId, q)
        if (!r.available) { setSearchNote('本书全文未提取，检索不可用'); return }
        if (!r.matches.length) { setSearchNote('（无结果）'); return }
        setHits(r.matches.map(m => ({
          excerpt: m.context,
          label: m.locator.page ? `第 ${m.locator.page} 页` : (m.locator.percent != null ? `约 ${m.locator.percent}%` : ''),
          anchor: m.locator.page ? ({ type: 'pdf', value: { page: m.locator.page } } as Anchor) : null,
        })))
        setSearchNote('')
      } else {
        const found = await engineRef.current.search?.(q) ?? []
        if (!found.length) { setSearchNote('（无结果）'); return }
        setHits(found.map(h => ({ excerpt: h.excerpt, label: '', anchor: h.anchor })))
        setSearchNote('')
      }
    } catch (e) { setSearchNote(String(e).slice(0, 160)) }
  }

  const doAsk = async () => {
    const q = qaQ.trim()
    if (!q || !book) return
    setQaBusy(true); setSearchNote('检索全书并思考中…'); setHits([]); setQaAnswer(null)
    try {
      let excerpts: string[] | undefined
      if (book.format !== 'pdf' && engineRef.current?.search) {
        const terms = q.split(/[，。？！、；：\s]+/).filter(t => t.length >= 2).slice(0, 2)
        const found = await engineRef.current.search(terms[0] || q, 8)
        excerpts = found.map(h => h.excerpt)
      }
      const r = await api.askBook(bookId, q, excerpts)
      if (!r.available) { setSearchNote('本书全文未提取（如 MOBI 暂不支持提取），问答不可用；可试试上方"检索"。'); return }
      setHits(r.matches.map(m => ({
        excerpt: m.context,
        label: m.locator.type === 'pdf' ? `第 ${m.locator.page} 页` : (m.locator.label ?? ''),
        anchor: m.locator.type === 'pdf' ? ({ type: 'pdf', value: { page: m.locator.page! } } as Anchor) : null,
      })))
      setQaAnswer(r.answer ?? '（LLM 未配置——以下为原文参考片段，点击可跳转）')
      setSearchNote('')
    } catch (e) { setSearchNote(String(e).slice(0, 200)) } finally { setQaBusy(false) }
  }

  const removeMark = async (a: Annotation) => {
    await api.deleteAnnotation(a.id)
    setAnnotations(xs => xs.filter(x => x.id !== a.id))
    if (a.kind !== 'bookmark') await engineRef.current?.removeHighlight(a)
    setAnnPopup(null)
    void loadNotes()
  }

  const marks = annotations.filter(a => a.kind !== 'bookmark')
  const bookmarks = annotations.filter(a => a.kind === 'bookmark')
  // 热区实体只在桌面端存在（触屏由 CSS 隐藏，翻页走点击坐标判定），
  // 所以这里只需要一个鼠标端的窄条宽度。
  const zoneStyle = { width: '44px' }

  // 轻量模式（分章 / 纯文字）没有排版引擎，翻页函数要由子组件挂进来
  const liteTurner = useRef<{ next: () => void; prev: () => void; goToChapter?: (i: number) => void } | null>(null)

  // 分章模式不初始化排版引擎，engine.toc 一直是空的 ——
  // 侧栏目录改用服务端拆好的章节表（标题是它从 EPUB 的 nav / NCX 解析出来的，
  // 和原版排版那份目录同源）。没有这步，墨水屏上「目录」永远是空的。
  useEffect(() => {
    if (liteMode === 'text') { setToc([]); return }
    if (liteMode !== 'chapter') return
    let alive = true
    void api.chapters(bookId)
      .then(r => {
        if (!alive) return
        setToc(r.chapters.map(c => ({ label: c.title, index: c.i, depth: 0 })))
      })
      .catch(() => { if (alive) setToc([]) })
    return () => { alive = false }
  }, [liteMode, bookId])
  const zoneLeftRef = useRef<HTMLDivElement>(null)
  const zoneRightRef = useRef<HTMLDivElement>(null)
  /** 热区回调固定引用最新的翻页入口，避免重复绑定 */
  const zoneTurnRef = useRef({ next: () => {}, prev: () => {} })
  zoneTurnRef.current = {
    next: () => {
      if (liteMode) liteTurner.current?.next()
      else engineRef.current?.next()
    },
    prev: () => {
      if (liteMode) liteTurner.current?.prev()
      else engineRef.current?.prev()
    },
  }
  const showZones = (!dev.touch || settings.flow !== 'scrolled') && !inkOn && !loading

  // 热区手势：Pointer → Touch → Click 三档降级（见 tapzone.ts）。
  // 只绑 onClick 在墨水屏上会「点了没反应」，这是翻不了页的主因。
  useEffect(() => {
    if (!showZones) return
    const offs: (() => void)[] = []
    const bind = (el: HTMLDivElement | null, dir: 1 | -1) => {
      if (!el) return
      offs.push(bindTapZone(el, {
        clickDir: dir,
        // 墨水屏手指更粗，滑动阈值跟着放宽，避免点一下就判成滑动
        minX: dev.eink ? 56 : 44,
        onPrev: () => zoneTurnRef.current.prev(),
        onNext: () => zoneTurnRef.current.next(),
      }))
    }
    bind(zoneLeftRef.current, -1)
    bind(zoneRightRef.current, 1)
    return () => offs.forEach(f => f())
  }, [showZones, dev.eink])

  // 轻点正文的坐标判定：触屏分页模式下左右边缘 = 翻页。
  // 用坐标而不是覆盖层，是为了让这两条边不再挡住正文的选词、链接和滑动手势——
  // 覆盖层只要存在，就一定会把边缘的文字「吃掉」，宽一点更严重。
  const handleTap = useCallback((x?: number, w?: number, isLink?: boolean) => {
    // 有面板开着：先全收（原逻辑，不翻页）
    if (uiRef.current.busy) { toggleChrome(); return }
    if (
      typeof x === 'number'
      && !inkOnRef.current
      && settingsRef.current.flow === 'paginated'
    ) {
      // 宽度基准优先用窗口宽：传入的容器宽在移动版 Edge 上可能是 0，
      // 那样边缘判定永远不成立，点侧边会变成「调出菜单」。
      const W = (typeof w === 'number' && w > 0 ? w : 0) || window.innerWidth || 0
      // x 是换算后的屏幕坐标；明显越界说明换算不可信，不拿它翻页（宁可不动，别乱翻）
      const sane = W > 0 && x >= -2 && x <= W + 2
      if (sane) {
        const xx = Math.max(0, Math.min(W, x))
        // 边缘判定放在「链接检查」之前：很多书的封面就是 <a href><img></a>，
        // 先判链接会让「点封面边缘」永远没反应。手机手指粗，给到 18% / 至少 64px。
        const edge = dev.eink ? 84 : dev.touch ? Math.max(64, Math.round(W * 0.18)) : 56
        if (xx <= edge) { zoneTurnRef.current.prev(); return }
        if (xx >= W - edge) { zoneTurnRef.current.next(); return }
      }
    }
    // 点中间落在链接上：让浏览器自己跳，别抢去切工具栏
    if (isLink) return
    toggleChrome()
  }, [dev.touch, dev.eink, toggleChrome])
  handleTapRef.current = handleTap

  // 划词/标注弹层定位：
  // - 窄屏返回 undefined，位置完全交给 CSS（贴底固定面板），避免右侧/底部选中时飞出屏幕
  // - 宽屏在选区下方弹出，并夹在视口内
  const popupPos = (rect: { x: number; y: number; height: number }) => {
    if (typeof window === 'undefined') return undefined
    if (window.matchMedia('(max-width: 760px)').matches) return undefined
    const w = 380
    const h = 72
    return {
      left: Math.min(Math.max(8, rect.x), Math.max(8, window.innerWidth - w - 8)),
      top: Math.min(Math.max(8, rect.y + rect.height + 8), Math.max(8, window.innerHeight - h - 8)),
    }
  }

  const openSide = (t: typeof tab) => { setTab(t); setSideOpen(true); setSheet(false) }

  /** 跳转到百分比位置（手机底栏进度条、宽屏都可用） */
  const commitJump = () => {
    if (dragPct == null) return
    const f = Math.min(100, Math.max(0, dragPct)) / 100
    void engineRef.current?.goToFraction(f)
    setDragPct(null)
  }

  return (
    <div className={`reader${phone ? ' compact' : ''}${phone && !chrome ? ' no-chrome' : ''}${!phone && sideOff ? ' side-off' : ''}`}
      onClick={() => { setAnnPopup(null); setShowSettings(false); setSheet(false) }}>
      <header className="reader-head">
        <button className="btn ghost ico" title={phone ? '目录 / 标注 / 检索' : sideOff ? '展开侧栏' : '收起侧栏'}
          onClick={e => { e.stopPropagation(); if (phone) setSideOpen(v => !v); else setSideOff(v => !v) }}>☰</button>
        <button className="btn ghost" title="回到书架" onClick={onBack}>←{!phone && <span className="btn-txt"> 书架</span>}</button>
        <div className="rtitle">
          <span className="t">{book?.title}</span>
          <span className="c">{chapter}{pageLabel && ` · ${pageLabel}`}</span>
        </div>
        <span className="pct">{Math.round(percent)}%</span>
        {!phone && (
          <>
            <button className="btn ghost" onClick={e => { e.stopPropagation(); void doBookmark() }}>🔖<span className="btn-txt"> 书签</span></button>
            <button className={`btn ghost ${showSettings ? 'on-a' : ''}`} data-pop-anchor="1"
              onClick={e => { e.stopPropagation(); setShowSettings(v => !v) }}>Aa</button>
            {settings.inkEnabled && (
              <button className={`btn ghost ${inkOn ? 'on-a' : ''}`} title="手写批注（压感笔 / 防掌触）"
                onClick={e => { e.stopPropagation(); clearSel(); setAnnPopup(null); setInkOn(v => !v) }}>✍<span className="btn-txt"> 批注</span></button>
            )}
            <button className={`btn ghost coach-btn ${coach && coach.stage === '未开读' && !coach.motivationDone ? 'hint' : ''}`}
              onClick={e => { e.stopPropagation(); setCoachOpen(true) }}>🧭<span className="btn-txt"> 教练</span></button>
          </>
        )}
        {phone && (
          <button className="btn ghost ico" title="更多" aria-label="更多操作"
            onClick={e => { e.stopPropagation(); setChrome(true); setSheet(true) }}>⋯</button>
        )}
        {showSettings && createPortal(
          <div className="settings-pop tall" onClick={e => e.stopPropagation()}>
            {/* 分组：手机上把 20 多行摊平会滚半天，先分三页各自很短 */}
            <div className="set-tabs">
              {([['type', '排版'], ['theme', '外观'], ['gesture', '交互']] as const).map(([k, l]) => (
                <button key={k} className={setSec === k ? 'on' : ''} onClick={() => setSetSec(k)}>{l}</button>
              ))}
              <button className="set-close" title="关闭" aria-label="关闭设置" onClick={() => setShowSettings(false)}>✕</button>
            </div>

            {setSec === 'type' && (
              <>
                {book?.format === 'pdf' ? (
                  <p className="set-note">PDF 按原版面渲染，不参与重排。字号 / 行距对 PDF 不生效，可用双指缩放。</p>
                ) : (
                  <>
                    <div className="set-row">
                      <span className="set-label">字体</span>
                      <select className="set-select" value={settings.fontFamily}
                        onChange={e => updateSettings({ fontFamily: e.target.value })}>
                        {Object.entries(FONTS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
                      </select>
                    </div>
                    <RangeRow label="字号" min={80} max={160} step={5} eink={dev.eink}
                      value={Math.round(settings.fontSize * 100)} format={v => `${v}%`}
                      onChange={v => updateSettings({ fontSize: v / 100 })} />
                    <div className="set-row">
                      <span className="set-label">字重</span>
                      <div className="seg">
                        {([[400, '标准'], [500, '适中'], [600, '加粗']] as const).map(([v, l]) => (
                          <button key={v} className={settings.fontWeight === v ? 'on' : ''}
                            onClick={() => updateSettings({ fontWeight: v })}>{l}</button>
                        ))}
                      </div>
                    </div>
                    <RangeRow label="行距" min={14} max={26} eink={dev.eink}
                      value={Math.round(settings.lineHeight * 10)} format={v => (v / 10).toFixed(1)}
                      onChange={v => updateSettings({ lineHeight: v / 10 })} />
                    <RangeRow label="段距" min={0} max={20} eink={dev.eink}
                      value={Math.round(settings.paraGap * 10)} format={v => `${(v / 10).toFixed(1)}em`}
                      onChange={v => updateSettings({ paraGap: v / 10 })} />
                    <div className="set-row">
                      <span className="set-label">缩进</span>
                      <div className="seg">
                        <button className={settings.indent ? 'on' : ''} onClick={() => updateSettings({ indent: true })}>首行缩进</button>
                        <button className={!settings.indent ? 'on' : ''} onClick={() => updateSettings({ indent: false })}>齐头</button>
                      </div>
                    </div>
                    <div className="set-row">
                      <span className="set-label">翻页</span>
                      <div className="seg">
                        <button className={settings.flow === 'paginated' ? 'on' : ''}
                          onClick={() => updateSettings({ flow: 'paginated' })}>分页</button>
                        <button className={settings.flow === 'scrolled' ? 'on' : ''}
                          onClick={() => updateSettings({ flow: 'scrolled' })}>滚动连续</button>
                      </div>
                    </div>
                    <div className="set-row">
                      <span className="set-label">分栏</span>
                      <div className="seg">
                        <button className={!settings.spreadAuto && settings.columns === 1 ? 'on' : ''}
                          onClick={() => updateSettings({ columns: 1, spreadAuto: false })}>单栏</button>
                        <button className={!settings.spreadAuto && settings.columns === 2 ? 'on' : ''}
                          onClick={() => updateSettings({ columns: 2, spreadAuto: false })}>双栏</button>
                        <button className={settings.spreadAuto ? 'on' : ''}
                          onClick={() => updateSettings({ spreadAuto: true })}>自动</button>
                      </div>
                    </div>
                    <p className="set-note">
                      「自动」在平板横屏 / 宽窗口下排成纸书式跨页双栏（每栏 30–40 字），
                      手机与墨水屏始终单栏。
                    </p>
                  </>
                )}
                <RangeRow label="页宽" min={520} max={1000} step={20} eink={dev.eink}
                  value={settings.maxWidth} format={v => `${v}px`}
                  onChange={v => updateSettings({ maxWidth: v })} />
              </>
            )}

            {setSec === 'theme' && (
              <>
                <div className="set-row">
                  <span className="set-label">配色</span>
                  <div className="seg">
                    {(Object.keys(THEMES) as Theme[]).map(t => (
                      <button key={t} className={settings.theme === t && !settings.customBg ? 'on' : ''}
                        onClick={() => updateSettings({ theme: t, customBg: '', customFg: '' })}>{THEMES[t].label}</button>
                    ))}
                  </div>
                </div>
                <div className="set-row">
                  <span className="set-label">自定义</span>
                  <div className="seg colors">
                    <label className="color-pick" title="背景色">
                      <input type="color" value={settings.customBg || colorOf(settings).bg}
                        onChange={e => updateSettings({ customBg: e.target.value })} />
                      <span>背景</span>
                    </label>
                    <label className="color-pick" title="文字色">
                      <input type="color" value={settings.customFg || colorOf(settings).fg}
                        onChange={e => updateSettings({ customFg: e.target.value })} />
                      <span>文字</span>
                    </label>
                    {(settings.customBg || settings.customFg) && (
                      <button className="mini" onClick={() => updateSettings({ customBg: '', customFg: '' })}>跟随主题</button>
                    )}
                  </div>
                </div>
                {settings.theme === 'ink' ? (
                  <p className="set-note">
                    墨水主题不启用亮度 / 对比度 / 护眼滤镜——CSS 滤镜在墨水屏上会引入灰阶抖动和整屏残影，
                    白底黑字本身就是最高对比度。
                  </p>
                ) : (
                  <>
                    <RangeRow label="亮度" min={50} max={130} step={5} eink={dev.eink}
                      value={settings.brightness} format={v => `${v}%`}
                      onChange={v => updateSettings({ brightness: v })} />
                    <RangeRow label="对比度" min={50} max={150} step={5} eink={dev.eink}
                      value={settings.contrast} format={v => `${v}%`}
                      onChange={v => updateSettings({ contrast: v })} />
                    <RangeRow label="护眼黄" min={0} max={100} step={5} eink={dev.eink}
                      value={settings.warmth} format={v => `${v}%`}
                      onChange={v => updateSettings({ warmth: v })} />
                    {dev.eink && (
                      <p className="set-note">当前是慢刷新单色屏，建议直接用「墨水」配色，并保持亮度 / 对比度为 100%。</p>
                    )}
                  </>
                )}
              </>
            )}

            {setSec === 'gesture' && (
              <>
                <div className="set-row">
                  <span className="set-label">界面</span>
                  <div className="seg">
                    {([['auto', '自动'], ['phone', '手机'], ['tablet', '平板'], ['eink', '墨水屏']] as const).map(([v, l]) => (
                      <button key={v} className={dev.mode === v ? 'on' : ''} onClick={() => saveUiMode(v)}>{l}</button>
                    ))}
                  </div>
                </div>
                <p className="set-note">
                  当前：{dev.layout === 'phone' ? '手机' : dev.layout === 'tablet' ? '平板' : '桌面'}布局
                  {dev.eink && ' · 已识别墨水屏'}
                  {dev.touch && ' · 触屏'}
                  {dev.pen && ' · 检测到手写笔'}。
                  手机档位会隐藏顶栏、用底部工具条；墨水屏档位关闭全部动画。
                  分页模式下点正文最左 / 最右一条即可翻页（触屏墨迹屏同理）。
                </p>
                <div className="set-row">
                  <span className="set-label">滑动</span>
                  <div className="seg">
                    {([['loose', '宽松'], ['standard', '标准'], ['strict', '严格']] as const).map(([v, l]) => (
                      <button key={v} className={settings.swipePreset === v ? 'on' : ''}
                        onClick={() => updateSettings({ swipePreset: v })}>{l}</button>
                    ))}
                  </div>
                </div>
                <p className="set-note">墨水屏建议：热区 30% · 滑动「严格」，避免慢刷新下的误翻。</p>
                <div className="set-row">
                  <span className="set-label">手写</span>
                  <div className="seg">
                    <button className={settings.inkEnabled ? 'on' : ''} onClick={() => updateSettings({ inkEnabled: true })}>启用批注</button>
                    <button className={!settings.inkEnabled ? 'on' : ''} onClick={() => { updateSettings({ inkEnabled: false }); setInkOn(false) }}>关闭</button>
                  </div>
                </div>
                {settings.inkEnabled && (
                  <>
                    <div className="set-row">
                      <span className="set-label">工具条</span>
                      <div className="seg">
                        <button className={settings.inkSide === 'right' ? 'on' : ''} onClick={() => updateSettings({ inkSide: 'right' })}>右侧</button>
                        <button className={settings.inkSide === 'left' ? 'on' : ''} onClick={() => updateSettings({ inkSide: 'left' })}>左侧（左利手）</button>
                      </div>
                    </div>
                    <div className="set-row">
                      <span className="set-label">手指</span>
                      <div className="seg">
                        <button className={settings.inkFinger === 'ignore' ? 'on' : ''} onClick={() => updateSettings({ inkFinger: 'ignore' })}>忽略（防掌触）</button>
                        <button className={settings.inkFinger === 'draw' ? 'on' : ''} onClick={() => updateSettings({ inkFinger: 'draw' })}>手指书写</button>
                      </div>
                    </div>
                  </>
                )}
              </>
            )}

            <div className="set-foot">
              <button className="mini" onClick={() => updateSettings(DEFAULT_SETTINGS)}>恢复默认</button>
            </div>
          </div>,
          document.body,
        )}
      </header>

      {error && (
        <div className="error pad">
          <div className="error-text">{error}</div>
          <div className="error-actions">
            <button className="btn small" onClick={() => { setError(''); setReloadKey(k => k + 1) }}>重试</button>
            {!liteMode && book && (
              <>
                {book.format === 'epub' && (
                  <button className="btn small" onClick={() => { setError(''); useLite('chapter') }}>按章读</button>
                )}
                <button className="btn small" onClick={() => { setError(''); setLiteStartPct(percent); useLite('text') }}>
                  {book.format === 'epub' ? '纯文字' : '用文字模式打开'}
                </button>
              </>
            )}
            <button className="btn small ghost" onClick={onBack}>返回书架</button>
            <button className="btn small ghost" onClick={() => {
              const info = `UA: ${navigator.userAgent}\n书籍: ${book?.title ?? ''} (${book?.format ?? ''})\n阶段: ${stage}\n已等: ${openSecs}s\n错误: ${error}`
              // 局域网 http 不是安全上下文，navigator.clipboard 不可用，退回 prompt 让用户手动复制
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(info).then(() => setToast('诊断信息已复制')).catch(() => window.prompt('复制下面的诊断信息', info))
              } else window.prompt('复制下面的诊断信息', info)
            }}>复制诊断</button>
          </div>
        </div>
      )}

      <div className="reader-main">
        {sideOpen && <div className="side-mask" onClick={() => setSideOpen(false)} />}
        <aside className={`side${sideOpen ? ' open' : ''}`}>
          <nav className="tabs">
            <button className={tab === 'toc' ? 'on' : ''} onClick={() => setTab('toc')}>目录</button>
            <button className={tab === 'marks' ? 'on' : ''} onClick={() => setTab('marks')}>标注 {marks.length > 0 && `(${marks.length})`}</button>
            <button className={tab === 'bookmarks' ? 'on' : ''} onClick={() => setTab('bookmarks')}>书签 {bookmarks.length > 0 && `(${bookmarks.length})`}</button>
            <button className={tab === 'mindmap' ? 'on' : ''} onClick={() => setTab('mindmap')}>导图</button>
            <button className={tab === 'search' ? 'on' : ''} onClick={() => setTab('search')}>检索</button>
          </nav>
          <div className="side-list">
            {tab === 'toc' && toc.map((t, i) => (
              <div key={i} className="toc-item" style={{ paddingLeft: 8 + t.depth * 14 }}
                onClick={() => {
                  setSideOpen(false)
                  // 分章模式没有排版引擎，目录是服务端的章节表，直接跳章
                  if (t.index != null && liteTurner.current?.goToChapter) { liteTurner.current.goToChapter(t.index); return }
                  void engineRef.current?.goToToc(t)
                }}>
                {t.label || '(无标题)'}
              </div>
            ))}
            {tab === 'toc' && toc.length === 0 && <div className="side-empty">（本书未检测到目录）</div>}

            {tab === 'marks' && marks.map(a => (
              <div key={a.id} className="mark-item" onClick={() => { setSideOpen(false); void engineRef.current?.goTo(toAnchor(a)) }}>
                <div className="mark-top">
                  {a.element && a.element !== '普通划线' && <span className="badge el">{a.element}</span>}
                  <span className="mark-ch">{a.chapter}</span>
                  <button className="del small" onClick={e => { e.stopPropagation(); void removeMark(a) }}>×</button>
                </div>
                {a.quote && <div className="mark-quote">{a.quote}</div>}
                {a.note && <div className="mark-note">{a.note}</div>}
              </div>
            ))}
            {tab === 'marks' && marks.length === 0 && <div className="side-empty">划一段文字试试 →</div>}

            {tab === 'bookmarks' && bookmarks.map(a => (
              <div key={a.id} className="mark-item" onClick={() => { setSideOpen(false); void engineRef.current?.goTo(toAnchor(a)) }}>
                <div className="mark-top">
                  <span>🔖 {a.chapter}</span>
                  <button className="del small" onClick={e => { e.stopPropagation(); void removeMark(a) }}>×</button>
                </div>
                <div className="mark-note">{new Date(a.created_at).toLocaleString()}</div>
              </div>
            ))}
            {tab === 'bookmarks' && bookmarks.length === 0 && <div className="side-empty">顶部「🔖 书签」随手一按</div>}

            {tab === 'mindmap' && (
              <div className="mindmap-pane">
                <div className="mm-tools">
                  <div className="seg">
                    <button className={mmView === 'map' ? 'on' : ''} onClick={() => setMmView('map')}>导图</button>
                    <button className={mmView === 'outline' ? 'on' : ''} onClick={() => setMmView('outline')}>大纲</button>
                  </div>
                  {mmView === 'map' && outline && (
                    <button className="btn small ghost" onClick={() => setMmZoom(true)}>放大</button>
                  )}
                </div>
                {mmView === 'map'
                  ? (outline ? <MindmapView text={outline} height={380} /> : <div className="side-empty">笔记夹尚未生成</div>)
                  : <OutlineView text={outline} />}
              </div>
            )}

            {tab === 'search' && (
              <div className="search-pane">
                <div className="search-row">
                  <input placeholder="在全书检索…" value={searchQ}
                    onChange={e => setSearchQ(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') void doSearch() }} />
                  <button className="btn small" onClick={() => void doSearch()}>搜</button>
                </div>
                <div className="search-row">
                  <input placeholder="问这本书一个问题（AI 问答）…" value={qaQ}
                    onChange={e => setQaQ(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') void doAsk() }} />
                  <button className="btn small" disabled={qaBusy} onClick={() => void doAsk()}>问</button>
                </div>
                {qaBusy && <div className="side-empty">{searchNote || '思考中…'}</div>}
                {qaAnswer && <div className="qa-book">{qaAnswer}</div>}
                {hits.map((h, i) => (
                  <div key={i} className="mark-item" onClick={() => { setSideOpen(false); if (h.anchor) void engineRef.current?.goTo(h.anchor) }}>
                    <div className="mark-quote">{h.excerpt}</div>
                    {h.label && <div className="mark-note">{h.label}{h.anchor ? ' · 点击跳转' : ''}</div>}
                  </div>
                ))}
                {!qaBusy && searchNote && <div className="side-empty">{searchNote}</div>}
              </div>
            )}
          </div>
          {notesInfo && (
            <div className="side-foot" onClick={e => e.stopPropagation()}>
              <span className="foot-path" title={notesInfo.dir}>📁 笔记夹</span>
              <button className="btn small ghost" onClick={() => void openNoteEditor('03', '九要素笔记')}>编辑</button>
              <button className="btn small ghost" onClick={() => void api.openNotesDir(bookId)}>打开</button>
              <button className="btn small ghost" onClick={() => void loadNotes()}>刷新</button>
            </div>
          )}
        </aside>

        {/* 轻量模式没有排版引擎的容器滤镜，亮度/对比度/护眼黄滑杆原本拖了没反应。
            原版排版交给 engine-host 自己处理，这里只在分章 / 纯文字模式下补上同一套滤镜。 */}
        <main className="page-area" ref={pageAreaRef} onClick={() => clearSel()}
          style={liteMode ? { filter: filterOf(effSettings) || undefined } : undefined}>
          <div ref={containerRef} className="engine-host" style={liteMode ? { display: 'none' } : undefined} />
          {liteMode === 'chapter' && (
            <ChapterReader
              bookId={bookId}
              settings={effSettings}
              turnerRef={liteTurner}
              onProgress={p => {
                setPercent(p)
                clearTimeout(posTimer.current)
                posTimer.current = setTimeout(() => {
                  void api.updateBook(bookId, {
                    position: { anchor_type: 'text', anchor_value: { percent: p }, percent: p, chapter: '' },
                  })
                }, 800) as unknown as number
              }}
              onReady={() => setLoading(false)}
              onTap={(x, w) => handleTapRef.current(x, w)}
              // 轻量模式随时能回到原版排版（划线与批注只在这个模式里）
              onExit={() => { useLite(null); setError(''); setReloadKey(k => k + 1) }}
              // 分章失败（不是 EPUB、解包出错）就退到纯文字，别让用户卡在错误页
              onError={() => useLite('text')}
            />
          )}
          {liteMode === 'text' && (
            <TextReader
              bookId={bookId}
              startPercent={liteStartPct}
              turnerRef={liteTurner}
              paginated={effSettings.flow === 'paginated'}
              onPercent={p => {
                setPercent(p)
                clearTimeout(posTimer.current)
                posTimer.current = setTimeout(() => {
                  void api.updateBook(bookId, {
                    position: { anchor_type: 'text', anchor_value: { percent: p }, percent: p, chapter: '' },
                  })
                }, 800) as unknown as number
              }}
              onReady={() => setLoading(false)}
              onTap={(x, w) => handleTapRef.current(x, w)}
              onError={msg => { setError(msg) }}
              onRetryEngine={() => { useLite(null); setError(''); setReloadKey(k => k + 1) }}
            />
          )}
          {loading && !liteMode && (
            <div className="loading">
              <div className="loading-box">
                <div className="loading-title">正在打开…{openSecs >= 3 ? ` ${openSecs}s` : ''}</div>
                {stage && <div className="loading-stage">{stage}</div>}
                {openSecs >= 8 && !liteMode && (
                  <div className="loading-actions">
                    {book?.format === 'epub'
                      ? <button className="btn small" onClick={() => { setLoading(false); useLite('chapter') }}>按章读（更快）</button>
                      : <button className="btn small" onClick={() => { setLoading(false); setLiteStartPct(percent); useLite('text') }}>用文字模式打开</button>}
                    {openSecs >= 12 && <button className="btn small ghost" onClick={() => setReloadKey(k => k + 1)}>重试</button>}
                  </div>
                )}
                {openSecs >= 20 && (
                  <div className="loading-hint">原版排版要把整本书取回来再排；等不及可以按章读，只取当前这一章。</div>
                )}
              </div>
            </div>
          )}
          {/* 翻页热区：
              - 触屏：按「热区宽」取百分比（手指够得着）
              - 鼠标：固定 44px 窄条 —— 22% 的热区在 1400px 宽屏上要吃掉 300px，
                连正文边缘的字都点不动、选不了；鼠标用户本来就用滚轮和方向键
              - 滚动连续模式：只有鼠标端还留着（点一下滚一屏，到章末自动进下一章）；
                触屏端必须撤掉，否则 22% 宽的浮层会把上下滑动的滚动直接吃掉 */}
          {showZones && (
            <>
              <div className="page-zone left" ref={zoneLeftRef} style={zoneStyle}
                title={settings.flow === 'scrolled' ? '向上滚一屏' : '上一页'}>‹</div>
              <div className="page-zone right" ref={zoneRightRef} style={zoneStyle}
                title={settings.flow === 'scrolled' ? '向下滚一屏' : '下一页'}>›</div>
            </>
          )}
          {inkOn && book && !liteMode && (
            <InkLayer
              bookId={book.id}
              pageKey={pageKeyOf(anchorRef.current, chapter, percent)}
              chapter={chapter}
              percent={percent}
              side={settings.inkSide}
              inkWidth={settings.inkWidth}
              inkColor={settings.inkColor}
              fingerMode={settings.inkFinger}
              forceBlack={settings.theme === 'ink'}
              onError={msg => {
                setToast(msg)
                clearTimeout(toastTimer.current)
                toastTimer.current = setTimeout(() => setToast(null), 5000) as unknown as number
              }}
              onPrev={() => engineRef.current?.prev()}
              onNext={() => engineRef.current?.next()}
              onClose={() => setInkOn(false)}
              onWidthChange={w => updateSettings({ inkWidth: w })}
              onColorChange={c => updateSettings({ inkColor: c })}
            />
          )}
        </main>
      </div>

      {sel && (
        <div className="popup" style={popupPos(sel.rect)}
          onClick={e => e.stopPropagation()}>
          {HL_COLORS.map((c, i) => (
            <button key={c.name} className="hl-btn" data-light={['green', 'yellow', 'red'][i]} title={`红绿灯：${c.name}`}
              onClick={() => void doHighlight(c)}>
              <span className="hl-dot" style={{ background: c.value }} />{c.name.split('·')[0]}
            </button>
          ))}
          <button className="popup-btn" onClick={() => { setAskCtx({ quote: sel.text, chapter }); setSel(null); setCoachOpen(true) }}>追问</button>
          <button className="popup-btn" onClick={() => { setNoteDraft({ quote: sel.text, anchor: sel.anchor, chapter }); setSel(null) }}>笔记</button>
        </div>
      )}

      {annPopup && (
        <div className="popup col" style={popupPos(annPopup.rect)}
          onClick={e => e.stopPropagation()}>
          {annPopup.a.quote && <div className="popup-note">{annPopup.a.quote}</div>}
          <div className="popup-row">
            <select value={editEl} onChange={e => setEditEl(e.target.value as ElementKind)}>
              {ELEMENTS.map(el => <option key={el} value={el}>{el}</option>)}
            </select>
          </div>
          <textarea className="popup-edit" rows={2} placeholder="想法（联想、疑问、洞见、行动……）"
            value={editNote} onChange={e => setEditNote(e.target.value)} />
          <div className="popup-actions">
            <button className="popup-btn danger" onClick={() => void removeMark(annPopup.a)}>删除</button>
            <button className="popup-btn" onClick={() => void saveEdit()}>保存（同步笔记）</button>
          </div>
        </div>
      )}

      {noteDraft && (
        <div className="dialog-mask" onClick={() => setNoteDraft(null)}>
          <div className="dialog" onClick={e => e.stopPropagation()}>
            <h3>笔记（九要素）</h3>
            <NoteForm quote={noteDraft.quote} onCancel={() => setNoteDraft(null)} onSave={(n, el) => void saveNote(n, el)} />
          </div>
        </div>
      )}

      {mmZoom && (
        <div className="dialog-mask" onClick={() => setMmZoom(false)}>
          <div className="mm-zoom" onClick={e => e.stopPropagation()}>
            <div className="mm-zoom-head">
              <span>思维导图 · {book?.title}</span>
              <button className="btn ghost small" onClick={() => setMmZoom(false)}>关闭</button>
            </div>
            <MindmapView text={outline} height={Math.round(window.innerHeight * 0.78)} />
          </div>
        </div>
      )}

      {editNoteFile && (
        <div className="dialog-mask" onClick={() => setEditNoteFile(null)}>
          <div className="note-editor" onClick={e => e.stopPropagation()}>
            <div className="ne-head">
              <select value={editNoteFile.key} onChange={e => { void openNoteEditor(e.target.value, NOTE_FILES[e.target.value]) }}>
                {Object.entries(NOTE_FILES).map(([k, f]) => <option key={k} value={k}>{f}</option>)}
              </select>
              <div className="seg">
                <button className={!notePreview ? 'on' : ''} onClick={() => setNotePreview(false)}>编辑</button>
                <button className={notePreview ? 'on' : ''} onClick={() => setNotePreview(true)}>预览</button>
              </div>
              <button className="btn small" onClick={() => void saveNoteFile()}>保存</button>
              <button className="btn ghost small" onClick={() => setEditNoteFile(null)}>关闭</button>
            </div>
            {editNoteFile.key === '03' && (
              <p className="ne-warn">⚠ 「手动区」标记之间的内容在自动同步时不会被覆盖，请保留标记。</p>
            )}
            {notePreview
              ? <div className="ne-preview" dangerouslySetInnerHTML={{ __html: renderMdLite(noteText) }} />
              : <textarea className="ne-text" value={noteText} onChange={e => setNoteText(e.target.value)} />}
          </div>
        </div>
      )}

      {coachOpen && book && coach && (
        <CoachDrawer
          bookId={bookId}
          coach={coach}
          chapter={chapter}
          chapterMarks={marks.filter(m => m.chapter === chapter).length}
          askQuote={askCtx?.quote ?? null}
          dueReview={dueReview}
          outline={outline}
          redCount={marks.filter(m => (m.note || '').startsWith('【红灯')).length}
          onCoach={c => { coachRef.current = c; setCoach(c) }}
          onReviewDone={() => {
            setDueReview(null)
            setToast('复习完成 ✓ 下一轮按四时机自动提醒')
            clearTimeout(toastTimer.current)
            toastTimer.current = setTimeout(() => setToast(null), 5000) as unknown as number
          }}
          onWrite04={() => { setCoachOpen(false); void openNoteEditor('04', '读书文章') }}
          onClose={() => { setCoachOpen(false); setAskCtx(null) }}
        />
      )}

      {inkPrompt && (
        <div className="eink-prompt" onClick={e => e.stopPropagation()}>
          <span>检测到墨水屏 / 慢刷新屏幕，切换到纯黑白「墨水」主题？</span>
          <button className="btn small" onClick={() => {
            updateSettings({ theme: 'ink', customBg: '', customFg: '', brightness: 100, contrast: 100, warmth: 0 })
            try { localStorage.setItem('rd-eink-prompted', '1') } catch { /* ignore */ }
            setInkPrompt(false)
          }}>切换</button>
          <button className="btn ghost small" onClick={() => {
            try { localStorage.setItem('rd-eink-prompted', '1') } catch { /* ignore */ }
            setInkPrompt(false)
          }}>暂不</button>
        </div>
      )}

      {phone && (
        <>
          {/* 常驻的阅读进度细线：工具栏收起时也能一眼看到位置，不占版面 */}
          <div className="read-progress" aria-hidden="true">
            <i style={{ width: `${Math.min(100, percent)}%` }} />
          </div>
          <div className={`reader-bar${chrome ? '' : ' hidden'}`} onClick={e => e.stopPropagation()}>
            <button className="rb-btn" onClick={() => openSide('toc')}>
              <span>☰</span><em>目录</em>
            </button>
            <div className="rb-mid">
              <input type="range" min={0} max={100} step={1} aria-label="阅读进度"
                value={dragPct ?? Math.round(percent)}
                onChange={e => setDragPct(Number(e.target.value))}
                onPointerUp={commitJump} onPointerCancel={commitJump}
                onMouseUp={commitJump} onTouchEnd={commitJump} onKeyUp={commitJump} onBlur={commitJump} />
              <span className="rb-pct">{dragPct ?? Math.round(percent)}%</span>
            </div>
            <button className={`rb-btn${showSettings ? ' on' : ''}`} data-pop-anchor="1" onClick={() => setShowSettings(v => !v)}>
              <span>Aa</span><em>排版</em>
            </button>
            <button className="rb-btn" onClick={() => setSheet(true)}>
              <span>⋯</span><em>更多</em>
            </button>
          </div>
        </>
      )}

      {sheet && (
        <div className="sheet-mask" onClick={e => { e.stopPropagation(); setSheet(false) }}>
          <div className="sheet" onClick={e => e.stopPropagation()}>
            <div className="sheet-grip" />
            <div className="sheet-grid">
              <button onClick={() => openSide('toc')}><span className="ico">☰</span>目录</button>
              <button onClick={() => openSide('marks')}><span className="ico">✎</span>标注 {marks.length > 0 && `(${marks.length})`}</button>
              <button onClick={() => openSide('bookmarks')}><span className="ico">🔖</span>书签</button>
              <button onClick={() => openSide('search')}><span className="ico">🔍</span>检索</button>
              <button onClick={() => { setSheet(false); void doBookmark() }}><span className="ico">➕</span>加书签</button>
              <button onClick={() => { setSheet(false); setCoachOpen(true) }}><span className="ico">🧭</span>教练</button>
              {settings.inkEnabled && (
                <button className={inkOn ? 'on' : ''}
                  onClick={() => { setSheet(false); clearSel(); setAnnPopup(null); setInkOn(v => !v) }}>
                  <span className="ico">✍</span>{inkOn ? '退出批注' : '手写批注'}
                </button>
              )}
              <button onClick={() => { setSheet(false); void openNoteEditor('03', '九要素笔记') }}><span className="ico">📝</span>笔记</button>
              <button onClick={() => { setSheet(false); setShowSettings(true) }}><span className="ico">Aa</span>排版</button>
              {liteMode && (
                <button onClick={() => {
                  setSheet(false); useLite(null); setError(''); setReloadKey(k => k + 1)
                }}><span className="ico">📖</span>原版排版</button>
              )}
              <button onClick={() => { setSheet(false); onBack() }}><span className="ico">←</span>书架</button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}

function OutlineView({ text }: { text: string }) {
  if (!text) return <div className="side-empty">笔记夹尚未生成</div>
  const lines = text.split('\n').filter(l => /^\s*(-|#)/.test(l))
  if (!lines.length) return <div className="side-empty">（草稿为空，划线后自动汇总）</div>
  return (
    <div className="outline">
      {lines.map((l, i) => {
        const h = l.match(/^(#{1,4})\s+(.*)/)
        if (h) {
          const lv = h[1].length
          return (
            <div key={i} className="outline-h" style={{ paddingLeft: 10 + (lv - 1) * 10, fontSize: lv <= 2 ? 13 : 12 }}>
              {h[2]}
            </div>
          )
        }
        const indent = (l.match(/^\s*/) ?? [''])[0].length
        const content = l.trim().replace(/^-\s*/, '').slice(0, 60)
        return <div key={i} className="outline-item" style={{ paddingLeft: 10 + Math.min(indent, 12) * 3 }}>{content}</div>
      })}
    </div>
  )
}

function NoteForm({ quote, onCancel, onSave }: {
  quote: string
  onCancel: () => void
  onSave: (note: string, element: ElementKind) => void
}) {
  const [note, setNote] = useState('')
  const [element, setElement] = useState<ElementKind>('金句收集')
  return (
    <>
      {quote && <blockquote className="dialog-quote">{quote}</blockquote>}
      <div className="dialog-row">
        <label>要素</label>
        <select value={element} onChange={e => setElement(e.target.value as ElementKind)}>
          {ELEMENTS.map(el => <option key={el} value={el}>{el}</option>)}
        </select>
      </div>
      <textarea autoFocus placeholder="你的想法（联想发散、疑问、洞见、情绪、行动灵感……）" value={note}
        onChange={e => setNote(e.target.value)} rows={5} />
      <div className="dialog-actions">
        <button className="btn ghost" onClick={onCancel}>取消</button>
        <button className="btn" disabled={!note.trim()} onClick={() => onSave(note.trim(), element)}>保存</button>
      </div>
    </>
  )
}
