// foliate-js 引擎：EPUB / MOBI / AZW3 / FB2
// 锚点策略：自有"节点路径"编码（section index + DOM childIndex 路径 + 字符偏移），
// 保证任意格式精确往返；CFI 字符串仅作存储兼容与降级跳转。
// （foliate-js 对无 book.resolveCFI 的格式（MOBI/FB2）反解 CFI 会把 spine 路径
//   混入章节文档导致空 Range，故不依赖其 CFI 反解。）
import 'foliate-js/view.js'
import { Overlayer } from 'foliate-js/overlayer.js'
import type { Annotation, TocNode, Anchor } from '../types'
import type { Engine, EngineOpenOpts, RelocateInfo, SelectionInfo } from './types'
import { THEMES, colorOf, filterOf, fontStack, type ReadingSettings } from '../settings'
import { attachSwipe } from '../swipe'
import { createWheelTurner } from '../wheel'
import { bindContentTap } from '../tapzone'

interface PathAnchor {
  index: number
  s: number[]
  so: number
  e: number[]
  eo: number
}

const childIndex = (node: ChildNode): number => {
  let i = 0
  let prev = node.previousSibling
  while (prev) { i++; prev = prev.previousSibling }
  return i
}

const pathOf = (doc: Document, node: Node): number[] => {
  const path: number[] = []
  let cur: Node | null = node
  while (cur && cur !== doc.documentElement) {
    path.unshift(childIndex(cur as ChildNode))
    cur = cur.parentNode
  }
  return path
}

const nodeAtPath = (doc: Document, path: number[]): Node | null => {
  let node: Node = doc.documentElement
  for (const i of path) {
    node = node.childNodes[i]
    if (!node) return null
  }
  return node
}

const encodeRange = (doc: Document, index: number, range: Range): PathAnchor => ({
  index,
  s: pathOf(doc, range.startContainer),
  so: range.startOffset,
  e: pathOf(doc, range.endContainer),
  eo: range.endOffset,
})

const decodeRange = (doc: Document, a: PathAnchor): Range | null => {
  const sn = nodeAtPath(doc, a.s)
  const en = nodeAtPath(doc, a.e)
  if (!sn || !en) return null
  try {
    const range = doc.createRange()
    range.setStart(sn, a.so)
    range.setEnd(en, a.eo)
    return range
  } catch { return null }
}

const anchorOf = (a: Annotation): PathAnchor & { value?: string } =>
  (typeof a.anchor_value === 'object' && a.anchor_value !== null ? a.anchor_value : {}) as PathAnchor & { value?: string }

const withTimeout = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} 超时 (${ms}ms)`)), ms)),
  ])

const fmtSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/**
 * 流式取书 + 上报进度。
 * foliate 的 view.open(url) 内部是 fetch → blob → File，整份下完才开始解析，全程无进度；
 * 手机上看就是「正在打开…」干等。这里自己读流，把已下载字节数抛给界面，
 * 再把拼好的 File 交给 foliate（它接受 File/Blob，解析逻辑完全不变）。
 */
async function downloadBook(url: string, onStage?: (s: string) => void): Promise<File> {
  const t0 = performance.now()
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const name = decodeURIComponent((res.url || url).split('/').pop()?.split('?')[0] || 'book')
  const total = Number(res.headers.get('content-length')) || 0
  if (!res.body) return new File([await res.blob()], name)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let reported = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) { chunks.push(value); loaded += value.length }
    // 每 128KB 刷一次，别让 setState 把主线程刷爆
    if (loaded - reported >= 131072) {
      reported = loaded
      onStage?.(total ? `加载书籍 ${fmtSize(loaded)} / ${fmtSize(total)}` : `加载书籍 ${fmtSize(loaded)}`)
    }
  }
  // 区分「真下载」和「浏览器缓存命中」：transferSize=0 且 encodedBodySize>0 就是缓存。
  // 以前一律显示「下载完成」，命中缓存时用户也以为每次都重新下了一遍。
  let cached = false
  try {
    const urlAbs = res.url || new URL(url, location.href).href
    const entries = performance.getEntriesByName(urlAbs) as PerformanceResourceTiming[]
    const e = entries[entries.length - 1]
    cached = !!e && e.transferSize === 0 && e.encodedBodySize > 0
  } catch { /* ignore */ }
  const ms = Math.round(performance.now() - t0)
  onStage?.(cached
    ? `读取本地缓存 ${fmtSize(loaded)}（${ms}ms），正在解析…`
    : `下载完成 ${fmtSize(loaded)}（${ms}ms），正在解析…`)
  return new File(chunks as BlobPart[], name, { type: res.headers.get('content-type') || '' })
}

/** 把「像卡死」的底层错误翻成人话 */
function friendlyOpenError(e: unknown): Error {
  const m = String((e as any)?.message ?? e)
  if (/withResolvers|is not a function|not a constructor|structuredClone|ResizeObserver|undefined is not/i.test(m))
    return new Error(`这台手机的浏览器内核版本太旧，跑不动书籍解析引擎（${m}）。请升级系统自带浏览器；在微信里打开的话，点右上角「…」→「在浏览器打开」再试。`)
  if (/超时/.test(m)) return new Error(`书籍载入${m}：这台设备的排版引擎没能在限时内排好首屏，多半是内核太旧或性能不够，可以直接用文字模式读（内容完全一样）。`)
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return new Error('取书失败：手机和服务器的连接断了（服务器重启、Wi-Fi 切换或防火墙拦截）。请稍后重试。')
  return new Error(`书籍打开失败：${m}`)
}

export class FoliateEngine implements Engine {
  toc: TocNode[] = []
  private view: any = null
  private container: HTMLElement | null = null
  private annotations: Annotation[] = []
  private byId = new Map<string, Annotation>()
  private annIndex = new Map<string, number>()
  private relocCbs: ((r: RelocateInfo) => void)[] = []
  private selCbs: ((s: SelectionInfo | null) => void)[] = []
  private annCbs: ((a: Annotation, rect: DOMRect) => void)[] = []
  private tapCbs: ((x: number, width: number, isLink: boolean) => void)[] = []
  private keyHandler = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev() }
    else if (e.key === 'ArrowRight') { e.preventDefault(); this.next() }
  }

  private settings: ReadingSettings | null = null
  private swipeOffs: (() => void)[] = []
  private turnQueue: (1 | -1)[] = []
  private draining = false
  /** 滚动连续模式：同一拍内的滚轮位移先累积，避免一帧里多次 setTimeout 互相盖掉 */
  private pendingPx = 0
  private pendingTimer: number | undefined
  /** 章末换章节流：滚着滚轮不连跳好几章 */
  private lastEdgeTurn = 0
  /** 浏览器会不会把 iframe 里滚不动的滚轮「链」到外层滚动容器：null = 还没测出来 */
  private chainWorks: boolean | null = null
  /** 本次滚轮是不是落在正文 iframe 里（决定要不要先赌浏览器原生滚动） */
  private inFrame = false
  /** 滚轮：分页模式翻页，滚动模式滚容器（判定见 wheel.ts） */
  private wheelTurner = createWheelTurner({
    isScrolled: () => this.settings?.flow === 'scrolled',
    onNext: () => this.next(),
    onPrev: () => this.prev(),
    onScrollPx: px => this.scrollByPx(px),
  })
  private onDocWheel = (e: WheelEvent) => {
    // 内容 iframe 会吞掉滚轮事件，必须挂在内容文档上才能翻页 / 滚动
    this.inFrame = true
    try { this.wheelTurner(e) } finally { this.inFrame = false }
  }
  /** 外层（正文热区之上）的滚轮也走同一套判定，避免两条路径两套手感 */
  wheel(e: WheelEvent) {
    this.inFrame = false
    this.wheelTurner(e)
  }

  onRelocate(cb: (r: RelocateInfo) => void) { this.relocCbs.push(cb) }
  onSelect(cb: (s: SelectionInfo | null) => void) { this.selCbs.push(cb) }

  /** 通知外层选区已取消（点击正文空白 / iframe 内滚动） */
  private emitSelCleared() {
    for (const cb of this.selCbs) cb(null)
  }
  onAnnotationClick(cb: (a: Annotation, rect: DOMRect) => void) { this.annCbs.push(cb) }
  onTap(cb: (x: number, width: number, isLink: boolean) => void) { this.tapCbs.push(cb) }
  onError(_cb: (msg: string) => void) { /* foliate 错误经 Reader 的 open try/catch 捕获 */ }

  async open({ container, url, startPosition, annotations, onStage }: EngineOpenOpts) {
    this.container = container
    const view = this.view = document.createElement('foliate-view') as any
    view.style.cssText = 'width:100%;height:100%;display:block'
    container.append(view)

    for (const a of annotations) {
      this.byId.set(a.id, a)
      const idx = anchorOf(a).index
      if (idx !== undefined) this.annIndex.set(a.id, idx)
    }
    this.annotations = annotations

    view.addEventListener('relocate', ({ detail }: any) => {
      const chapter = (detail.tocItem?.label ?? '').trim()
      const percent = Math.round((detail.fraction ?? 0) * 1000) / 10
      // 附带路径锚点，书签可精确恢复；失败则退化为 CFI（章节级）
      // 注意：detail.section 是 {current,total} 进度对象，spine 索引要从 getContents() 取
      const contents: any[] = view.renderer.getContents?.() ?? []
      const idx = contents[0]?.index ?? detail.index
      const value: any = { value: detail.cfi }
      try {
        const sec = contents.find((x: any) => x.index === idx)
        if (sec?.doc && detail.range) Object.assign(value, encodeRange(sec.doc, idx, detail.range))
      } catch { /* ignore */ }
      for (const cb of this.relocCbs)
        cb({ anchor: { type: 'cfi', value }, percent, chapter })
    })

    // 章节加载时重绘属于该章节的高亮
    view.addEventListener('create-overlay', ({ detail }: any) => {
      const { index } = detail
      for (const a of this.annotations) {
        if (a.kind === 'bookmark') continue
        if (this.annIndex.get(a.id) === index) this.drawOn(a)
      }
    })

    view.addEventListener('draw-annotation', ({ detail }: any) => {
      const { draw, annotation } = detail
      draw(Overlayer.highlight, { color: annotation.color || 'rgba(255, 213, 0, 0.4)' })
    })

    // 点击已有高亮 → 回调（用于弹出笔记/删除）；key 即标注 id
    view.addEventListener('show-annotation', ({ detail }: any) => {
      const a = this.byId.get(detail.value)
      if (a && detail.range) this.annCbs.forEach(cb => cb(a, detail.range.getBoundingClientRect()))
    })

    // 内容文档：键翻页 + 选中捕获 + 滚轮翻页（iframe 内事件不会冒泡到外层，必须挂到内容 doc 上）
    view.addEventListener('load', ({ detail }: any) => {
      const { doc } = detail
      // 竖排原版（Kobo / 電書協 的 .vrtl）在手机窄屏上会渲成一窄列、右侧大片留白，
      // 看起来就是「排版坏了」。这里转横排：class 换成 hltr 让書式走横排分支，
      // 再用 !important 盖掉 writing-mode。
      const htmlEl = doc.documentElement as HTMLElement | null
      const vrtl = !!htmlEl && /\bvrtl\b/.test(htmlEl.className || '')
      if (vrtl) {
        htmlEl!.classList.remove('vrtl')
        htmlEl!.classList.add('hltr')
        const st = doc.createElement('style')
        // 書式把 vertical-rl 直接写在 .main 上，只改 html/body 没用，得让所有后代都吃横排
        st.textContent = 'html,body,body *{writing-mode:horizontal-tb!important;-webkit-writing-mode:horizontal-tb!important;-epub-writing-mode:horizontal-tb!important;text-orientation:mixed!important}'
        doc.head?.appendChild(st)
      }
      doc.addEventListener('keydown', this.keyHandler)
      doc.addEventListener('pointerup', () => setTimeout(() => this.captureSelection(), 0))
      doc.addEventListener('wheel', this.onDocWheel, { passive: true })
      // 轻点：按 Pointer → Touch → Click 降级（墨水屏上 click 有延迟甚至不派发）。
      // 只把坐标交出去，翻不翻页由外层按位置判断——触屏不再需要挡在正文前的热区。
      // 宽度必须取容器宽度。foliate 的内容 iframe 布局视口是「所有列排在一起」的宽度
      // （实测 1.1 万 px），拿 doc.defaultView.innerWidth 当宽度，边缘判断永远不成立。
      bindContentTap(
        doc,
        (x, w, isLink) => { for (const cb of this.tapCbs) cb(x, w, isLink) },
        () => this.container?.clientWidth ?? 0,
      )
      // iframe 内事件不会冒泡到外层：点击空白使选区塌陷、或滚动正文时，主动通知外层关掉划词弹层
      doc.addEventListener('pointerdown', () => setTimeout(() => {
        const s = doc.getSelection?.()
        if (!s || s.isCollapsed || !s.rangeCount) this.emitSelCleared()
      }, 0))
      doc.addEventListener('scroll', () => this.emitSelCleared(), { passive: true, capture: true })
      // 连续滚动模式的「滚到章末自然接下一章」原来只挂在 wheel 上，
      // 手机根本没有 wheel 事件 —— 滚到章节末尾再怎么拉都不会换章。
      // 这里补一条触摸版本：滚到底（或整章一屏）后继续往上划就换下一章。
      let touchY = 0
      let touchAt = 0
      doc.addEventListener('touchstart', (e: TouchEvent) => {
        touchY = e.touches[0]?.clientY ?? 0
        touchAt = Date.now()
      }, { passive: true })
      doc.addEventListener('touchend', (e: TouchEvent) => {
        if (Date.now() - touchAt > 900) return
        const y = e.changedTouches[0]?.clientY ?? 0
        const dy = touchY - y          // >0 = 手指往上划（继续往下读）
        if (Math.abs(dy) < 56) return  // 太小的划动当误触
        const el: any = doc.scrollingElement || doc.documentElement
        const pos = el ? el.scrollTop : 0
        this.advanceIfAtEdge(dy, pos)
      }, { passive: true })
      // 触摸横滑翻页：iframe 内的指针事件不会冒泡到外层，必须在内容文档上接管
      this.swipeOffs.push(attachSwipe(doc, {
        onNext: () => this.turn(1),
        onPrev: () => this.turn(-1),
      }))
    })

    onStage?.('正在加载书籍…')
    // 手机浏览器会复用长连接：服务端刚好在此时回收了那条 socket，首个请求就会
    // 直接 Failed to fetch。这种失败重试一次就好，不必让用户看到错误页。
    const isNetErr = (e: unknown) => /Failed to fetch|NetworkError|Load failed|connection was lost|ERR_/i.test(String((e as any)?.message ?? e))
    for (let attempt = 0; ; attempt++) {
      try {
        // 自己下载并上报进度，而不是直接把 URL 丢给 foliate：
        // foliate 内部是 fetch → blob → File，整份取完才开始解析，中途没有任何进度，
        // 8MB 的书在手机上看起来就跟卡死一样。这里换成流式读取，界面能显示「2.1 / 8.3 MB」。
        const file = await withTimeout(downloadBook(url, onStage), 120000, '书籍下载')
        onStage?.('解析书籍…')
        await withTimeout(view.open(file), 60000, '书籍解析')
        break
      } catch (e) {
        if (attempt === 0 && isNetErr(e)) {
          onStage?.('连接重试…')
          await new Promise(r => setTimeout(r, 400))
          continue
        }
        throw friendlyOpenError(e)
      }
    }

    // 目录拍平
    const acc: TocNode[] = []
    const walk = (items: any[], depth: number) => {
      for (const it of items ?? []) {
        acc.push({ label: String(it.label ?? '').trim(), href: it.href, depth })
        if (it.subitems?.length) walk(it.subitems, depth + 1)
      }
    }
    walk(view.book.toc ?? [], 0)
    this.toc = acc

    // 恢复位置：优先用自有路径锚点精确恢复；文字模式留下的百分比锚点按比例跳；否则从开头
    onStage?.('恢复阅读位置…')
    const sp = startPosition?.type === 'cfi' ? (startPosition.value as any) : null
    // 有些书签 / 旧存档只带了 CFI 字符串（没有路径锚点），也得能落到那个位置
    const spCfi = typeof sp === 'string' ? sp : (typeof sp?.value === 'string' ? sp.value : '')
    const pct = startPosition?.type === 'text' ? Number((startPosition.value as any)?.percent) : NaN
    try {
      if (sp && typeof sp.index === 'number' && Array.isArray(sp.s)) {
        await withTimeout(view.init({}), 20000, '分页初始化')
        await withTimeout(view.renderer.goTo({
          index: sp.index,
          anchor: (doc: Document) => decodeRange(doc, sp) ?? doc.createRange(),
        }), 30000, '跳转阅读位置')
      } else if (Number.isFinite(pct) && pct > 0) {
        await withTimeout(view.init({}), 20000, '分页初始化')
        await withTimeout(Promise.resolve(view.goToFraction?.(Math.min(1, Math.max(0, pct / 100)))), 30000, '跳转阅读位置')
      } else {
        await withTimeout(view.init({ lastLocation: spCfi || undefined }), 20000, '分页初始化')
      }
    } catch (e) {
      throw friendlyOpenError(e)
    }

    // 预热：首屏排版要等字体/图片加载完才收敛（页数会从 3 跳到 6 之类），
    // 这期间第一次翻页会被重排回滚，表现为「第一页怎么翻都不动」。
    // 趁加载遮罩还在，先翻一页再翻回来，把这次重排消化掉，用户第一下就能翻动。
    try {
      await withTimeout(Promise.resolve(view.next?.()), 5000, '预热排版')
      await withTimeout(Promise.resolve(view.prev?.()), 5000, '预热排版')
      if (sp && typeof sp.index === 'number' && Array.isArray(sp.s)) {
        await view.renderer.goTo({ index: sp.index, anchor: (doc: Document) => decodeRange(doc, sp) ?? doc.createRange() })
      } else if (Number.isFinite(pct) && pct > 0) {
        await Promise.resolve(view.goToFraction?.(Math.min(1, Math.max(0, pct / 100))))
      } else if (spCfi) {
        // 刚才的 CFI 恢复：预热里翻了一页又回来，得把 lastLocation 再跳回去，
        // 不然只带 CFI 的存档会被预热重置到开头
        try { await view.goTo?.(spCfi) } catch { /* ignore */ }
      } else {
        await view.renderer.goTo({ index: 0, anchor: 0 })
      }
    } catch { /* 预热失败不影响基本阅读 */ }
  }

  private captureSelection() {
    const contents: any[] = this.view?.renderer?.getContents?.() ?? []
    for (const { doc, index } of contents) {
      const sel = doc.getSelection?.()
      if (!sel || sel.isCollapsed || !sel.rangeCount) continue
      const range = sel.getRangeAt(0)
      let cfi: string
      try { cfi = this.view.getCFI(index, range) } catch { cfi = '' }
      const inner = range.getBoundingClientRect()
      // iframe 内坐标 → 页面坐标
      const frame = doc.defaultView?.frameElement as HTMLElement | null
      const fr = frame?.getBoundingClientRect()
      const rect = fr
        ? new DOMRect(fr.x + inner.x, fr.y + inner.y, inner.width, inner.height)
        : inner
      if (rect.width < 2 && rect.height < 2) continue
      const enc = encodeRange(doc, index, range)
      for (const cb of this.selCbs)
        cb({
          text: sel.toString().replace(/\s+/g, ' ').trim(),
          anchor: { type: 'cfi', value: { value: cfi, ...enc } },
          rect,
        })
      return
    }
  }

  private sectionOf(index: number) {
    return (this.view?.renderer?.getContents?.() ?? []).find((x: any) => x.index === index)
  }

  private drawOn(a: Annotation) {
    const idx = this.annIndex.get(a.id)
    if (idx === undefined) return
    const sec = this.sectionOf(idx)
    if (!sec?.overlayer) return
    const range = decodeRange(sec.doc, anchorOf(a))
    if (!range) return
    try {
      sec.overlayer.add(a.id, range, Overlayer.highlight, { color: a.color || 'rgba(255, 213, 0, 0.4)' })
    } catch { /* ignore */ }
  }

  async goTo(anchor: Anchor) {
    const v = anchor.value as any
    if (anchor.type === 'cfi' && v && typeof v === 'object' && typeof v.index === 'number' && Array.isArray(v.s)) {
      await this.view?.renderer?.goTo({
        index: v.index,
        anchor: (doc: Document) => decodeRange(doc, v) ?? doc.createRange(),
      })
      return
    }
    // 降级：只有 CFI 字符串（直接存的、或对象里只留了 value）
    if (anchor.type === 'cfi') {
      const cfi = typeof v === 'string' ? v : (typeof v?.value === 'string' ? v.value : '')
      if (cfi) await this.view?.goTo(cfi)
    }
  }

  async goToToc(node: TocNode) {
    if (node.href) await this.view?.goTo(node.href)
  }

  async goToFraction(f: number) {
    await this.view?.goToFraction?.(Math.min(Math.max(0, f), 1))
  }

  /**
   * 滚动连续模式：把滚轮位移交给分页容器。
   *
   * 分页容器的滚动节点在 foliate 的 closed shadow root 里，从外面拿不到，
   * 只能借 `renderer.start`（当前滚动位置）/ `viewSize`（内容总高）算。
   *
   * 关键是不能「一边让浏览器原生滚、一边自己再补一次」——
   * 实测那样一格 240px 的滚轮会滚出 480px。所以先探一次：
   * 这批位移浏览器到底有没有自己滚（Chrome/Edge 会把 iframe 里滚不动的滚轮链到外层容器），
   * 有就只做边界判定，没有就把这一批一次性补到「起点 + 位移」这个绝对目标上。
   * 测出来的结果记住（chainWorks），后续不再反复试探。
   */
  scrollByPx(px: number) {
    const r: any = this.view?.renderer
    if (!r) return
    // 热区上的滚轮不会落到分页容器，浏览器也无从链，直接自己滚
    if (!this.inFrame || this.chainWorks === false) {
      this.scrollNow(px)
      return
    }
    this.pendingPx += px
    if (this.pendingTimer) return
    const before = Math.abs(Number(r.start) || 0)
    this.pendingTimer = setTimeout(() => {
      const delta = this.pendingPx
      this.pendingPx = 0
      this.pendingTimer = undefined
      const rr: any = this.view?.renderer
      if (!rr) return
      const now = Math.abs(Number(rr.start) || 0)
      if (this.chainWorks === null) this.chainWorks = Math.abs(now - before) >= 1
      if (!this.chainWorks) {
        const max = this.scrollMax()
        const target = Math.min(max, Math.max(0, before + delta))
        try { rr.containerPosition = target } catch { /* ignore */ }
        this.advanceIfAtEdge(delta, target)
        return
      }
      this.advanceIfAtEdge(delta, now)
    }, 140) as unknown as number
  }

  /** 手动滚一段（绝对目标，不会叠加）；顺带做章末/章首判定 */
  private scrollNow(px: number) {
    const r: any = this.view?.renderer
    if (!r) return
    const before = Math.abs(Number(r.start) || 0)
    const max = this.scrollMax()
    const target = Math.min(max, Math.max(0, before + px))
    try { r.containerPosition = target } catch { /* ignore */ }
    this.advanceIfAtEdge(px, target)
  }

  private scrollMax(): number {
    const r: any = this.view?.renderer
    if (!r) return 0
    return Math.max(0, (Number(r.viewSize) || 0) - (Number(r.size) || 0))
  }

  /**
   * 滚动连续模式的一个硬伤：本章滚到底以后就停住了，得自己去点目录才能换章。
   * 滚到头还在往下滚，就把这一格交给「下一节」——读起来才是真正连续的。
   * 换章后 800ms 内不再吃「到底」判定，不然一直滚着滚轮会连着跳好几章。
   */
  private advanceIfAtEdge(px: number, pos: number) {
    if (this.settings?.flow !== 'scrolled') return
    const r: any = this.view?.renderer
    if (!r) return
    const viewSize = Number(r.viewSize) || 0
    // 首屏还没排版时 viewSize 是 0，这时候「到底了」是假的，别一滚就跳章
    if (viewSize <= 0 || !Number.isFinite(pos)) return
    const now = Date.now()
    if (now - this.lastEdgeTurn < 800) return
    const max = this.scrollMax()
    if (px > 0 && pos >= max - 2 && !r.atEnd) { this.lastEdgeTurn = now; this.enqueueTurn(1) }
    else if (px < 0 && pos <= 2 && !r.atStart) { this.lastEdgeTurn = now; this.enqueueTurn(-1) }
  }

  /** 全书检索：返回摘录 + CFI 锚点（结果同时以轮廓高亮画在正文里） */
  async search(query: string, cap = 40): Promise<{ excerpt: string; anchor: Anchor }[]> {
    const out: { excerpt: string; anchor: Anchor }[] = []
    try {
      for await (const r of this.view.search({ query })) {
        if (r === 'done') break
        if (r?.subitems) {
          for (const s of r.subitems) {
            out.push({ excerpt: String(s.excerpt ?? '').replace(/\s+/g, ' ').trim(), anchor: { type: 'cfi', value: s.cfi } })
            if (out.length >= cap) return out
          }
        }
      }
    } catch { /* 检索失败返回已有结果 */ }
    return out
  }

  deselect() {
    try { this.view?.deselect?.() } catch { /* ignore */ }
  }

  private lastLayoutKey = ''

  applySettings(s: ReadingSettings) {
    // 切换排版（分页 ↔ 滚动）后 iframe 会重建，之前测的「浏览器会不会链式滚动」不再作数
    if (this.settings && this.settings.flow !== s.flow) this.chainWorks = null
    this.settings = s
    // 只要动了排版相关字段才重排；拉「亮度/对比度/护眼黄」只改容器滤镜，
    // 走这里也会让整本书重排一次——拖动滑块时会一卡一卡地重排
    const layoutKey = [s.flow, s.columns, s.maxWidth, s.fontSize, s.fontFamily, s.fontWeight,
      s.lineHeight, s.paraGap, s.indent, s.theme, s.customBg, s.customFg].join('|')
    const layoutChanged = layoutKey !== this.lastLayoutKey
    this.lastLayoutKey = layoutKey
    const r = this.view?.renderer
    if (!layoutChanged) {
      const { bg } = colorOf(s)
      if (this.container) {
        this.container.style.background = bg
        this.container.style.filter = filterOf(s)
      }
      return
    }
    const { bg, fg } = colorOf(s)
    if (r) {
      r.setAttribute('flow', s.flow === 'scrolled' ? 'scrolled' : 'paginated')
      r.setAttribute('max-column-count', String(s.columns))
      r.setAttribute('max-inline-size', `${s.maxWidth}px`)
      r.setAttribute('max-block-size', '1600px')
      try {
        r.setStyles(`body {
  font-family: ${fontStack(s.fontFamily)} !important;
  font-size: ${Math.round(17 * s.fontSize)}px !important;
  font-weight: ${s.fontWeight} !important;
  background: ${bg} !important;
  color: ${fg} !important;
}
${s.theme === 'ink' ? `/* 墨水屏：正文内同样禁动画/阴影/灰阶半透明，防抖动噪点 */
*, *::before, *::after { transition: none !important; animation: none !important; scroll-behavior: auto !important; }
img { filter: grayscale(1) !important; }
a { color: #000 !important; text-decoration: underline !important; }` : ''}
p {
  line-height: ${s.lineHeight} !important;
  margin: ${s.paraGap}em 0 !important;
  ${s.indent ? 'text-indent: 2em !important;' : ''}
  text-align: justify;
}
${s.flow === 'paginated' ? `/* 分页模式：横滑是我们的翻页手势，浏览器不能把它当成滚动，
   否则会在滑动中途发 touchcancel，pointerup / touchend 全收不到，滑动翻页失效 */
html, body, body * { touch-action: none !important; }` : ''}
/* 图片必须同时限宽和重置高度。
   很多 EPUB 给 <img> 写死了 height="2200"，只限 max-width 时高度还是 2200px，
   在 748px 高的页面上会被算成 3 页；folioate 节内翻页用的是 rAF 动画 + 锁，
   墨水屏上 rAF 一被节流，锁就永远解不开 —— 表现就是「翻到图片页彻底卡死」。 */
img, svg, video {
  max-width: 100% !important;
  max-height: 100% !important;
  height: auto !important;
  object-fit: contain;
}`)
      } catch { /* 部分格式不支持注入样式 */ }
    }
    if (this.container) {
      this.container.style.background = bg
      this.container.style.filter = filterOf(s)
      // iframe 外层同样不能让浏览器接管横滑
      this.container.style.touchAction = s.flow === 'paginated' ? 'none' : 'auto'
    }
    // 字号/栏宽变化后会重新分页，pages 要等一帧才收敛；先主动重算一次，
    // 免得用户看到的第一屏还是旧分页、第一下翻页又被重排吞掉
    requestAnimationFrame(() => {
      try { (this.view?.renderer as any)?.expand?.() } catch { /* ignore */ }
    })
  }

  /** 滑动翻页：滚动连续模式交给原生滚动；翻页前清掉划词选区，避免弹层残留 */
  private turn(dir: 1 | -1) {
    if (this.settings?.flow === 'scrolled') return
    this.deselect()
    if (dir > 0) this.next()
    else this.prev()
  }

  /**
   * foliate 的 paginator 在翻页进行中会 `if (this.#locked) return` 把请求直接吞掉，
   * 而换节又要等下一节加载完（几百毫秒）—— 快速连滑就会丢页。
   * 这里改成排队串行执行，把「被吞掉」变成「等前一次翻完再翻」。
   */
  private enqueueTurn(dir: 1 | -1) {
    this.turnQueue.push(dir)
    if (!this.draining) void this.drainTurns()
  }

  /** 当前阅读位置（section 索引 + 页号），用来判断一次翻页到底有没有生效 */
  private position(): string {
    const r: any = this.view?.renderer
    if (!r) return ''
    const sec = r.getContents?.()[0]?.index
    // 用实际滚动位置判重：直接写 containerPosition 时 page getter 不一定跟着变
    return `${sec ?? 'x'}:${Math.round(Math.abs(Number(r.start) || 0))}`
  }

  /**
   * 翻页。
   *
   * 这里有一个 foliate 的坑，必须绕：
   *   ① renderer 的 `viewSize` 在换节时不重算 —— 从封面（被排成 3 列）换到图片页，
   *      `viewSize` 还是 3 列宽，`pages` 就永远是 3；
   *   ② `next()` 内部走 `#scrollToPage`，那是 rAF 动画 + `#locked` 互斥。
   *      墨水屏 / 页面不可见时 rAF 被节流，动画不结束，`#locked` 永远为 true，
   *      之后 next / prev / goTo 全被挡 —— 这就是「翻到某一页彻底卡死」的成因。
   *
   * 所以：**一屏就装得下的短页（图片页、扉页、版权页）不交给 next**，
   * 直接 `goTo` 换节（goTo 不带动画，没进过锁就能用）。正常的多页章节仍用 next，
   * 方向和分页都交给 foliate，行为跟以前一致。
   */
  private async turnPage(dir: 1 | -1) {
    const v = this.view
    const r: any = v?.renderer
    if (!v || !r) return

    const c = r.getContents?.()[0]
    const doc: Document | undefined = c?.doc
    if (!doc) {
      if (dir > 0) await (v.next ? v.next() : v.goRight?.())
      else await (v.prev ? v.prev() : v.goLeft?.())
      return
    }

    const pageH = doc.documentElement?.clientHeight || 0
    const bodyH = doc.body?.scrollHeight || 0
    // 内容一屏装得下 → 本节只有一页，直接换节
    if (pageH > 0 && bodyH > 0 && bodyH <= pageH + 4) {
      try { await r.goTo({ index: (Number(c?.index) || 0) + dir, anchor: 0 }) } catch { /* ignore */ }
      return
    }

    if (dir > 0) await (v.next ? v.next() : v.goRight?.())
    else await (v.prev ? v.prev() : v.goLeft?.())
  }

  private async drainTurns() {
    this.draining = true
    try {
      while (this.turnQueue.length && this.view) {
        const dir = this.turnQueue.shift()!
        const before = this.position()
        try {
          await this.turnPage(dir)
        } catch { /* 单次翻页失败不阻塞后续请求 */ }
        // 首屏刚渲染完时，字体/图片还会触发一次重排（pages 会从 3 变 6），
        // 这一次翻页会被重排回滚掉 —— 位置没变就补一次，否则用户会觉得「第一页翻不动」。
        if (this.view && this.position() === before) {
          await new Promise(r => setTimeout(r, 60))
          try {
            await this.turnPage(dir)
          } catch { /* ignore */ }
        }
      }
    } finally {
      this.draining = false
      this.turnQueue = []
    }
  }

  next() { this.enqueueTurn(1) }
  prev() { this.enqueueTurn(-1) }

  async addHighlight(a: Annotation) {
    this.byId.set(a.id, a)
    if (!this.annotations.some(x => x.id === a.id)) this.annotations.push(a)
    const idx = anchorOf(a).index
    if (idx !== undefined) this.annIndex.set(a.id, idx)
    this.drawOn(a)
  }

  async removeHighlight(a: Annotation) {
    this.byId.delete(a.id)
    this.annotations = this.annotations.filter(x => x.id !== a.id)
    const idx = this.annIndex.get(a.id)
    this.annIndex.delete(a.id)
    if (idx !== undefined) {
      const sec = this.sectionOf(idx)
      try { sec?.overlayer?.remove?.(a.id) } catch { /* ignore */ }
    }
  }

  destroy() {
    this.turnQueue = []
    clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
    this.pendingPx = 0
    for (const off of this.swipeOffs) off()
    this.swipeOffs = []
    try { this.view?.close?.() } catch { /* ignore */ }
    this.view?.remove()
    this.view = null
  }
}
