import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { normPoint, pressureScale, type InkPage, type InkPoint, type InkStroke } from '../ink'

// 手写批注层：盖在 .page-area 上，激活期间独占指针事件（翻页热区/横滑由 Reader 同步挂起）。
// 契约规则：pen 优先防掌触（pointerType==='pen' 直接画；touch 默认整层忽略）；
// 无二级菜单——粗细/颜色用点按循环档；清空二次确认；关闭/翻页即保存。
// 验收修复：保存一律用「加载时快照的 pageKey」，杜绝翻页串页；撤销为快照栈（覆盖橡皮/清空）。

const WIDTHS = [2, 4, 8]
const COLORS = [
  { key: 'black', label: '黑', value: '#000000' },
  { key: 'red', label: '红', value: '#c0392b' },
]
const UNDO_CAP = 50
const STROKE_CAP = 200

interface PageRef { pageKey: string; chapter: string; percent: number }

interface Props {
  bookId: string
  pageKey: string
  chapter: string
  percent: number
  side: 'left' | 'right'
  inkWidth: number
  inkColor: 'black' | 'red'
  fingerMode: 'ignore' | 'draw'
  forceBlack: boolean            // 墨水主题：笔迹强制 1-bit 纯黑
  onPrev: () => void
  onNext: () => void
  onClose: () => void
  onError: (msg: string) => void
  onWidthChange: (w: number) => void
  onColorChange: (c: 'black' | 'red') => void
}

export default function InkLayer(p: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokesRef = useRef<InkStroke[]>([])
  const undoRef = useRef<InkStroke[][]>([])   // 快照栈：新增/擦除/清空前各压一份
  const curRef = useRef<InkStroke | null>(null)
  const activeId = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  // 当前画布上笔迹所属的页（加载时快照）——保存只认它，不认渲染期的最新 props
  const loadedRef = useRef<PageRef | null>(null)
  const [tool, setTool] = useState<'pen' | 'eraser'>('pen')
  const [ver, setVer] = useState(0)
  const [savedTick, setSavedTick] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const clearTimer = useRef<number | undefined>(undefined)
  const savedTimer = useRef<number | undefined>(undefined)
  const redrawRef = useRef<() => void>(() => {})

  const colorVal = useCallback((key: string) =>
    p.forceBlack ? '#000000' : (COLORS.find(c => c.key === key) ?? COLORS[0]).value, [p.forceBlack])

  // 画布尺寸跟随容器（含 dpr 缩放；墨水屏 dpr 常为 1，天然 1:1）
  useEffect(() => {
    const cv = canvasRef.current!
    const host = cv.parentElement!
    const fit = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const r = host.getBoundingClientRect()
      cv.width = Math.max(1, Math.round(r.width * dpr))
      cv.height = Math.max(1, Math.round(r.height * dpr))
      redrawRef.current()
    }
    const ro = new ResizeObserver(fit)
    ro.observe(host)
    fit()
    return () => ro.disconnect()
  }, [])

  const redraw = useCallback(() => {
    const cv = canvasRef.current
    if (!cv) return
    const ctx = cv.getContext('2d')!
    const r = cv.getBoundingClientRect()
    const dpr = cv.width / Math.max(1, r.width)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, r.width, r.height)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    const all = curRef.current ? [...strokesRef.current, curRef.current] : strokesRef.current
    for (const s of all) {
      if (s.pts.length < 1) continue
      ctx.strokeStyle = s.color
      if (s.pts.length === 1) {
        ctx.fillStyle = s.color
        const pt = s.pts[0]
        ctx.beginPath()
        ctx.arc(pt.x * r.width, pt.y * r.height, (s.width * pressureScale(pt.p)) / 2, 0, Math.PI * 2)
        ctx.fill()
        continue
      }
      for (let i = 1; i < s.pts.length; i++) {
        const a = s.pts[i - 1]
        const b = s.pts[i]
        ctx.lineWidth = s.width * pressureScale((a.p + b.p) / 2)
        ctx.beginPath()
        ctx.moveTo(a.x * r.width, a.y * r.height)
        ctx.lineTo(b.x * r.width, b.y * r.height)
        ctx.stroke()
      }
    }
  }, [])
  redrawRef.current = redraw

  const showSaved = useCallback(() => {
    setSavedTick(true)
    clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSavedTick(false), 1500) as unknown as number
  }, [])

  /** 保存指定页的笔迹（默认当前已加载页）。串页防护的核心：key 来自 loadedRef 快照 */
  const save = useCallback(async (target?: PageRef) => {
    if (savingRef.current) return
    const t = target ?? loadedRef.current
    if (!t) return
    if (!dirtyRef.current && !strokesRef.current.length) return
    savingRef.current = true
    try {
      const page: InkPage = {
        version: 1, pageKey: t.pageKey, chapter: t.chapter, percent: t.percent,
        updatedAt: new Date().toISOString(),
        strokes: strokesRef.current,
      }
      await api.saveInk(p.bookId, t.pageKey, page)
      if (t.pageKey === loadedRef.current?.pageKey) dirtyRef.current = false
      showSaved()
    } catch {
      p.onError('手写批注保存失败（已保留在内存，翻页/关闭时重试）')
    } finally { savingRef.current = false }
  }, [p.bookId, p.onError, showSaved])
  const saveRef = useRef(save)
  saveRef.current = save

  // 按页加载；pageKey 变化（翻页）时先把旧页笔迹存回旧页，再加载新页
  useEffect(() => {
    let stale = false
    const prev = loadedRef.current
    void (async () => {
      if (prev && prev.pageKey !== p.pageKey) await saveRef.current(prev)
      if (stale) return
      strokesRef.current = []
      undoRef.current = []
      dirtyRef.current = false
      const mine: PageRef = { pageKey: p.pageKey, chapter: p.chapter, percent: p.percent }
      loadedRef.current = mine
      try {
        const page = await api.getInk(p.bookId, p.pageKey)
        if (!stale && page?.strokes) strokesRef.current = page.strokes
      } catch { /* 无旧笔迹 */ }
      if (!stale) { setVer(v => v + 1); redrawRef.current() }
    })()
    return () => { stale = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.bookId, p.pageKey])

  // 卸载（关闭手写层）时保存当前页
  useEffect(() => () => { void saveRef.current() }, [])
  useEffect(() => () => { clearTimeout(clearTimer.current); clearTimeout(savedTimer.current) }, [])

  const pushUndo = useCallback(() => {
    undoRef.current = [...undoRef.current.slice(-(UNDO_CAP - 1)), strokesRef.current]
  }, [])

  const eraseAt = useCallback((pt: InkPoint) => {
    const cv = canvasRef.current
    if (!cv) return
    const r = cv.getBoundingClientRect()
    const px = pt.x * r.width
    const py = pt.y * r.height
    const R = 14 // 橡皮半径 px
    const kept = strokesRef.current.filter(s =>
      !s.pts.some(q => {
        const dx = q.x * r.width - px
        const dy = q.y * r.height - py
        return dx * dx + dy * dy < (R + s.width) * (R + s.width)
      }))
    if (kept.length !== strokesRef.current.length) {
      pushUndo()
      strokesRef.current = kept
      dirtyRef.current = true
      setVer(v => v + 1)
      redraw()
    }
  }, [redraw, pushUndo])

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activeId.current !== null) return
    const isPen = e.pointerType === 'pen'
    // 防掌触：非笔触控按设置忽略；手指书写模式仅接受单指
    if (!isPen && (p.fingerMode === 'ignore' || !e.isPrimary)) return
    const erasing = tool === 'eraser' || (e.buttons & 32) !== 0 // 笔尾橡皮/侧键
    const cv = canvasRef.current!
    cv.setPointerCapture(e.pointerId)
    activeId.current = e.pointerId
    const rect = cv.getBoundingClientRect()
    if (erasing) {
      curRef.current = null
      ;(cv as any)._erasing = true
      eraseAt(normPoint(e.nativeEvent, rect))
      return
    }
    ;(cv as any)._erasing = false
    curRef.current = { tool: 'pen', color: colorVal(p.inkColor), width: p.inkWidth, pts: [normPoint(e.nativeEvent, rect)] }
    dirtyRef.current = true
    redraw()
  }

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activeId.current !== e.pointerId) return
    const cv = canvasRef.current!
    const rect = cv.getBoundingClientRect()
    // 合并事件拿全采样点（高回报率手写笔的关键）
    const evts = typeof e.nativeEvent.getCoalescedEvents === 'function'
      ? e.nativeEvent.getCoalescedEvents()
      : [e.nativeEvent]
    if ((cv as any)._erasing) {
      for (const ev of evts) eraseAt(normPoint(ev, rect))
      return
    }
    const cur = curRef.current
    if (!cur) return
    let changed = false
    for (const ev of evts) {
      const pt = normPoint(ev, rect)
      const last = cur.pts[cur.pts.length - 1]
      // 过滤抖动：与上一点不足 1.5px 丢弃
      if (last && Math.hypot((pt.x - last.x) * rect.width, (pt.y - last.y) * rect.height) < 1.5) continue
      cur.pts.push(pt)
      changed = true
    }
    if (changed) redraw()
  }

  const onUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activeId.current !== e.pointerId) return
    activeId.current = null
    ;(canvasRef.current as any)._erasing = false
    if (curRef.current) {
      pushUndo()
      strokesRef.current = [...strokesRef.current, curRef.current].slice(-STROKE_CAP)
      curRef.current = null
      setVer(v => v + 1)
      redraw()
    }
  }

  const undo = () => {
    const prev = undoRef.current.pop()
    if (!prev) return
    strokesRef.current = prev
    dirtyRef.current = true
    setVer(v => v + 1)
    redraw()
  }

  const clearAll = () => {
    if (!confirmClear) {
      setConfirmClear(true)
      clearTimeout(clearTimer.current)
      clearTimer.current = setTimeout(() => setConfirmClear(false), 3000) as unknown as number
      return
    }
    clearTimeout(clearTimer.current)
    setConfirmClear(false)
    pushUndo()
    strokesRef.current = []
    dirtyRef.current = true
    setVer(v => v + 1)
    redraw()
  }

  const cycleWidth = () => {
    const i = WIDTHS.indexOf(p.inkWidth)
    p.onWidthChange(WIDTHS[(i + 1) % WIDTHS.length])
  }
  const cycleColor = () => p.onColorChange(p.inkColor === 'black' ? 'red' : 'black')

  const turn = (dir: 1 | -1) => { dir > 0 ? p.onNext() : p.onPrev() } // 翻页时 pageKey 变化 effect 会先存旧页
  const close = async () => {
    await save()          // 先存后关，「已存」可见再退出
    setTimeout(() => p.onClose(), 600)
  }

  const canUndo = ver >= 0 && (undoRef.current.length > 0)

  return (
    <>
      <canvas ref={canvasRef} className="ink-canvas"
        onPointerDown={onDown} onPointerMove={onMove}
        onPointerUp={onUp} onPointerCancel={onUp} />
      <div className={`ink-bar ${p.side}`} onClick={e => e.stopPropagation()}>
        <button className={`ink-btn ${tool === 'pen' ? 'on' : ''}`} onClick={() => setTool('pen')}>
          <span className="ink-ico">✒</span><span className="ink-lbl">笔</span>
        </button>
        <button className={`ink-btn ${tool === 'eraser' ? 'on' : ''}`} onClick={() => setTool('eraser')}>
          <span className="ink-ico">◫</span><span className="ink-lbl">橡皮</span>
        </button>
        <button className="ink-btn" onClick={cycleWidth} title="点按切换 2/4/8px">
          <span className="ink-ico"><i className="ink-dot" style={{ width: 6 + p.inkWidth * 2, height: 6 + p.inkWidth * 2 }} /></span>
          <span className="ink-lbl">{p.inkWidth}px</span>
        </button>
        <button className="ink-btn" onClick={cycleColor} disabled={p.forceBlack}
          title={p.forceBlack ? '墨水主题锁定纯黑' : '点按切换 黑/红'}>
          <span className="ink-ico"><i className="ink-dot" style={{ width: 18, height: 18, background: colorVal(p.inkColor) }} /></span>
          <span className="ink-lbl">{p.forceBlack ? '纯黑' : (p.inkColor === 'black' ? '黑' : '红')}</span>
        </button>
        <button className="ink-btn" disabled={!canUndo} onClick={undo}>
          <span className="ink-ico">↩</span><span className="ink-lbl">撤销</span>
        </button>
        <button className={`ink-btn ${confirmClear ? 'warn' : ''}`} onClick={clearAll}>
          <span className="ink-ico">⌫</span><span className="ink-lbl">{confirmClear ? '确认?' : '清空'}</span>
        </button>
        <div className="ink-turn">
          <button className="ink-btn turn" onClick={() => turn(-1)}><span className="ink-ico">‹</span><span className="ink-lbl">上页</span></button>
          <button className="ink-btn turn" onClick={() => turn(1)}><span className="ink-ico">›</span><span className="ink-lbl">下页</span></button>
        </div>
        <button className="ink-btn" onClick={() => void close()}>
          <span className="ink-ico">✕</span><span className="ink-lbl">{savedTick ? '已存' : '关闭'}</span>
        </button>
      </div>
    </>
  )
}
