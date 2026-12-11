// PDF 引擎：PDF.js 渲染 + 文本层选择 + 归一化矩形锚点
// 用 legacy 构建：它自带 core-js 补丁（Promise.withResolvers 等），
// 标准构建在旧内核上会因缺少新 API 让 worker 静默失联 —— 表现就是永远停在「正在打开…」。
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
// @ts-ignore legacy 目录没有导出类型，但运行时有 worker 文件
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

import type { Annotation, TocNode, Anchor } from '../types'
import type { Engine, EngineOpenOpts, RelocateInfo, SelectionInfo } from './types'
import { colorOf, filterOf, type ReadingSettings } from '../settings'
import { attachSwipe } from '../swipe'

const withTimeout = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} 超时 (${ms}ms)`)), ms)),
  ])

const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** 把 worker / API 缺失这类「像卡死」的错误翻成人话，避免用户只看到 TypeError */
function friendlyPdfError(e: unknown): string {
  const m = String((e as any)?.message ?? e)
  if (/withResolvers|is not a function|not a constructor|Worker|module|import|undefined is not/i.test(m))
    return `这台手机的浏览器内核跑不动 PDF 引擎（${m}）。通常是系统或浏览器版本太旧：请升级系统自带浏览器；在微信里打开的话，点右上角「…」→「在浏览器打开」再试。`
  if (/超时/.test(m)) return `PDF ${m}。整本书要先下载完才能翻页，文件大或信号弱时会比较慢，请连同一个 Wi-Fi 后重试。`
  return `PDF 打开失败：${m}`
}

const HOST_CLASS = 'pdf-host'

export class PdfEngine implements Engine {
  toc: TocNode[] = []
  private doc: any = null
  private url = ''
  private container: HTMLElement | null = null
  private settings: ReadingSettings | null = null
  private pageNum = 1
  private numPages = 0
  private labels: string[] | null = null
  private pageLabel = ''
  private annotations: Annotation[] = []
  private relocCbs: ((r: RelocateInfo) => void)[] = []
  private selCbs: ((s: SelectionInfo) => void)[] = []
  private annCbs: ((a: Annotation, rect: DOMRect) => void)[] = []
  private tapCbs: ((x: number, width: number, isLink: boolean) => void)[] = []
  private onContainerClick = (e: MouseEvent) => {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.rangeCount) return   // 刚划完词
    const t = e.target as HTMLElement | null
    if (t?.closest?.('a[href]')) return
    // 坐标换成「相对内容区左上角」，外层据此判断有没有点中左右边缘
    const rect = this.container?.getBoundingClientRect()
    const w = this.container?.clientWidth ?? 0
    const x = e.clientX - (rect?.left ?? 0)
    const isLink = !!t?.closest?.('a[href]')
    for (const cb of this.tapCbs) cb(x, w, isLink)
  }
  private errCbs: ((msg: string) => void)[] = []
  private rendering = false
  private queuedPage: number | null = null
  private onDocUp = () => setTimeout(() => this.captureSelection(), 0)
  private onResize = () => {
    clearTimeout(this.resizeTimer)
    this.resizeTimer = setTimeout(() => void this.renderPage(this.pageNum), 200) as unknown as number
  }
  private resizeTimer: number | undefined = undefined
  private swipeOff: (() => void) | null = null

  onRelocate(cb: (r: RelocateInfo) => void) { this.relocCbs.push(cb) }
  onSelect(cb: (s: SelectionInfo) => void) { this.selCbs.push(cb) }
  onAnnotationClick(cb: (a: Annotation, rect: DOMRect) => void) { this.annCbs.push(cb) }
  onTap(cb: (x: number, width: number, isLink: boolean) => void) { this.tapCbs.push(cb) }
  onError(cb: (msg: string) => void) { this.errCbs.push(cb) }

  async open({ container, url, startPosition, annotations, onStage }: EngineOpenOpts) {
    this.container = container
    this.url = url
    this.annotations = annotations
    container.classList.add(HOST_CLASS)

    onStage?.('连接服务器…')
    const loadOnce = () => {
      const task = pdfjsLib.getDocument({ url })
      // 下载进度直接报到界面上：手机端能看出「是在下，还是卡死了」
      task.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
        onStage?.(total ? `下载 PDF ${fmtBytes(loaded)} / ${fmtBytes(total)}` : `下载 PDF ${fmtBytes(loaded)}`)
      }
      return task
    }
    for (let attempt = 0; ; attempt++) {
      const task = loadOnce()
      try {
        this.doc = await withTimeout(task.promise, 120000, 'PDF 载入')
        break
      } catch (e) {
        try { await task.destroy() } catch { /* ignore */ }
        // 复用连接被服务端回收之类的偶发网络错误，重试一次就能过
        const netErr = /Failed to fetch|NetworkError|Load failed|connection was lost|ERR_/i.test(String((e as any)?.message ?? e))
        if (attempt === 0 && netErr) { onStage?.('连接重试…'); await new Promise(r => setTimeout(r, 400)); continue }
        throw new Error(friendlyPdfError(e))
      }
    }
    this.numPages = this.doc.numPages
    onStage?.('读取目录…')
    try { this.labels = await this.doc.getPageLabels() } catch { this.labels = null }
    this.toc = await this.buildOutline()

    document.addEventListener('pointerup', this.onDocUp)
    window.addEventListener('resize', this.onResize)
    container.addEventListener('click', this.onContainerClick)
    // 触摸横滑翻页（PDF 正文在宿主 DOM 内，直接挂在容器上；页内容纵向滚动走原生滚动）
    this.swipeOff = attachSwipe(container, {
      onNext: () => this.turn(1),
      onPrev: () => this.turn(-1),
    })

    // 文字模式里存下的是全书百分比，换算成页码后再接着读
    const fromTextPct = Math.max(1, Math.round(((Number((startPosition?.value as any)?.percent) || 0) / 100) * this.numPages))
    const start = startPosition?.type === 'pdf' ? startPosition.value.page
      : startPosition?.type === 'text' ? fromTextPct
      : 1
    ;(window as any).__pdfEngine = this
    onStage?.('渲染首页…')
    await this.renderPage(start)
  }

  private async buildOutline(): Promise<TocNode[]> {
    const outline = await this.doc.getOutline()
    if (!outline?.length) return []
    const walk = async (items: any[], depth: number): Promise<TocNode[]> => {
      const out: TocNode[] = []
      for (const it of items) {
        let page: number | undefined
        try {
          let dest = it.dest
          if (typeof dest === 'string') dest = await this.doc.getDestination(dest)
          if (Array.isArray(dest)) page = (await this.doc.getPageIndex(dest[0])) + 1
        } catch { /* 无效目标 */ }
        out.push({ label: String(it.title ?? '').trim(), page, depth })
        if (it.items?.length) out.push(...(await walk(it.items, depth + 1)))
      }
      return out
    }
    return walk(outline, 0)
  }

  private async emitRelocate() {
    this.pageLabel = this.labels?.[this.pageNum - 1] ?? String(this.pageNum)
    for (const cb of this.relocCbs)
      cb({
        anchor: { type: 'pdf', value: { page: this.pageNum } },
        percent: Math.round((this.pageNum / this.numPages) * 1000) / 10,
        chapter: `第 ${this.pageNum} 页`,
        pageIndex: this.pageNum,
        pageLabel: this.pageLabel,
      })
  }

  /** 队列化渲染：同一时刻只有一个渲染任务，后到的页号排队，杜绝竞态空窗 */
  private async renderPage(n: number) {
    if (!this.container || !this.doc) return
    const target = Math.min(Math.max(1, n), this.numPages)
    if (this.rendering) {
      this.queuedPage = target
      return
    }
    this.rendering = true
    try {
      this.pageNum = target
      const page = await this.doc.getPage(this.pageNum)
      const hostW = this.container.clientWidth || 800
      const base = page.getViewport({ scale: 1 })
      // 页宽设置：既不超过容器，也不超过用户设定的正文宽度
      const maxW = Math.min(hostW - 48, this.settings?.maxWidth ?? 900)
      const scale = Math.max(0.2, maxW / base.width)
      const viewport = page.getViewport({ scale })
      // 限制 dpr 上限，控制 canvas 内存峰值
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5)

      this.container.innerHTML = ''
      const wrap = document.createElement('div')
      wrap.className = 'pdf-page'
      wrap.dataset.page = String(this.pageNum)
      wrap.style.width = `${viewport.width}px`
      wrap.style.height = `${viewport.height}px`

      const canvas = document.createElement('canvas')
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      canvas.style.width = '100%'
      canvas.style.height = '100%'
      const ctx = canvas.getContext('2d')!
      const task = page.render({ canvasContext: ctx, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined })
      try {
        await withTimeout(task.promise, 15000, '页面渲染')
      } catch (e) {
        try { task.cancel() } catch { /* ignore */ }
        try { page.cleanup() } catch { /* ignore */ }
        throw e
      }

      const textDiv = document.createElement('div')
      textDiv.className = 'pdf-text'
      textDiv.style.setProperty('--scale-factor', String(scale))
      const tl = new (pdfjsLib as any).TextLayer({
        textContentSource: page.streamTextContent(),
        container: textDiv,
        viewport,
      })
      try {
        await withTimeout(tl.render(), 15000, '文本层渲染')
      } catch (e) {
        try { page.cleanup() } catch { /* ignore */ }
        throw e
      }

      const overlay = document.createElement('div')
      overlay.className = 'pdf-overlay'
      wrap.append(canvas, textDiv, overlay)
      this.container.append(wrap)
      this.drawOverlays(overlay, viewport)
      await this.emitRelocate()
    } catch (e) {
      const msg = String(e)
      for (const cb of this.errCbs) cb(`PDF 渲染失败（第 ${target} 页）: ${msg}`)
      // 渲染超时通常意味着 worker 失联：销毁并重建文档，下一次渲染自愈
      if (msg.includes('超时') && this.url) {
        try { this.doc?.destroy?.() } catch { /* ignore */ }
        this.doc = null
        try {
          this.doc = await pdfjsLib.getDocument({ url: this.url }).promise
          this.numPages = this.doc.numPages
        } catch { /* 重建失败则等待下次交互重试 */ }
      }
    } finally {
      this.rendering = false
      if (this.queuedPage != null) {
        const q = this.queuedPage
        this.queuedPage = null
        if (q !== this.pageNum) void this.renderPage(q)
      }
    }
  }

  private drawOverlays(overlay: HTMLDivElement, viewport: any) {
    for (const a of this.annotations) {
      if (a.kind === 'bookmark') continue
      const v = a.anchor_value as { page?: number; rects?: number[][] }
      if (a.anchor_type !== 'pdf' || v?.page !== this.pageNum) continue
      for (const [x, y, w, h] of v.rects ?? []) {
        const d = document.createElement('div')
        d.className = 'pdf-hl'
        d.style.left = `${x * viewport.width}px`
        d.style.top = `${y * viewport.height}px`
        d.style.width = `${w * viewport.width}px`
        d.style.height = `${h * viewport.height}px`
        d.style.background = a.color || 'rgba(255, 213, 0, 0.4)'
        overlay.append(d)
      }
    }
  }

  private captureSelection() {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) return
    const range = sel.getRangeAt(0)
    const node = range.startContainer
    const el = (node.nodeType === 1 ? node : node.parentElement) as HTMLElement | null
    const pageWrap = el?.closest('.pdf-page') as HTMLElement | null
    if (!pageWrap) return
    const textDiv = pageWrap.querySelector('.pdf-text') as HTMLElement
    const box = (textDiv ?? pageWrap).getBoundingClientRect()
    const rects: number[][] = []
    let firstRect: DOMRect | null = null
    for (const r of Array.from(range.getClientRects())) {
      if (r.width < 2 || r.height < 2) continue
      const x = (r.x - box.x) / box.width
      const y = (r.y - box.y) / box.height
      if (x < -0.02 || x > 1.02 || y < -0.02 || y > 1.02) continue // 跨页选择只取本页
      rects.push([x, y, r.width / box.width, r.height / box.height])
      if (!firstRect) firstRect = r
    }
    if (!rects.length) return
    const page = Number(pageWrap.dataset.page)
    const text = sel.toString().replace(/\s+/g, ' ').trim()
    for (const cb of this.selCbs)
      cb({
        text,
        anchor: { type: 'pdf', value: { page, rects } },
        rect: firstRect!,
      })
  }

  async goTo(anchor: Anchor) {
    if (anchor.type !== 'pdf') return
    window.getSelection()?.removeAllRanges()
    await this.renderPage(anchor.value.page)
  }

  async goToToc(node: TocNode) {
    if (node.page) await this.renderPage(node.page)
  }

  async goToFraction(f: number) {
    await this.renderPage(Math.max(1, Math.round(Math.min(Math.max(0, f), 1) * this.numPages)))
  }

  deselect() {
    window.getSelection()?.removeAllRanges()
  }

  applySettings(s: ReadingSettings) {
    this.settings = s
    if (!this.container) return
    this.container.classList.toggle('pdf-night', s.theme === 'night')
    this.container.style.background = s.theme === 'night' ? '#14161a' : colorOf(s).bg
    this.container.style.filter = filterOf(s)
  }

  /** 滑动翻页：滚动连续模式交给原生滚动；翻页前清掉划词选区 */
  private turn(dir: 1 | -1) {
    if (this.settings?.flow === 'scrolled') return
    this.deselect()
    if (dir > 0) this.next()
    else this.prev()
  }

  next() { void this.renderPage(this.pageNum + 1) }
  prev() { void this.renderPage(this.pageNum - 1) }
  async setPage(n: number) { await this.renderPage(n) }

  async addHighlight(a: Annotation) {
    this.annotations.push(a)
    await this.renderPage(this.pageNum)
  }

  async removeHighlight(a: Annotation) {
    this.annotations = this.annotations.filter(x => x.id !== a.id)
    await this.renderPage(this.pageNum)
  }

  destroy() {
    this.swipeOff?.()
    this.swipeOff = null
    document.removeEventListener('pointerup', this.onDocUp)
    window.removeEventListener('resize', this.onResize)
    this.container?.removeEventListener('click', this.onContainerClick)
    clearTimeout(this.resizeTimer)
    try { this.doc?.destroy?.() } catch { /* ignore */ }
    this.doc = null
  }
}
