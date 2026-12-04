import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, isOfflineError, friendlyError } from '../api'
import Cover from '../components/Cover'
import { useDevice } from '../device'
import type { Book, Category, FolderItem, ReviewItem, ScanData, ScanItem, User } from '../types'

const fmtSize = (n: number) => n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`

type SortKey = 'added' | 'reading' | 'progress' | 'title'
type ShelfView = 'all' | 'folder'

export default function Shelf({ onOpen, user }: { onOpen: (id: string) => void; user: User }) {
  const isAdmin = user.role === 'admin'
  const dev = useDevice()
  const phone = dev.layout === 'phone'
  const [moreOpen, setMoreOpen] = useState(false)
  const [scope, setScope] = useState<'shelf' | 'all'>('shelf')
  const [books, setBooks] = useState<Book[]>([])
  const [scan, setScan] = useState<ScanData>({ folders: [], files: [] })
  const [dueReviews, setDueReviews] = useState<ReviewItem[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [catFilter, setCatFilter] = useState(() => localStorage.getItem('shelf.cat') || 'all')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<SortKey>(() => (localStorage.getItem('shelf.sort') as SortKey) || 'added')
  const [showScan, setShowScan] = useState(false)
  const [folder, setFolder] = useState('')
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [folderErr, setFolderErr] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [partialNote, setPartialNote] = useState('')
  const [showCatDialog, setShowCatDialog] = useState(false)
  const [newCatName, setNewCatName] = useState('')
  const [showCatManage, setShowCatManage] = useState(false)
  const [catErr, setCatErr] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [llmForm, setLlmForm] = useState({ baseUrl: '', apiKey: '', model: '' })
  const [llmTest, setLlmTest] = useState<{ ok?: boolean; msg: string } | null>(null)
  const [llmBusy, setLlmBusy] = useState(false)

  // ---------- 展示视图：分组平铺（all）/ 文件夹（folder） ----------
  const [view, setView] = useState<ShelfView>(() => (localStorage.getItem('shelf.view') as ShelfView) || 'all')
  const pickView = (v: ShelfView) => { setView(v); localStorage.setItem('shelf.view', v) }

  // ---------- 多选模式（批量归类） ----------
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchMsg, setBatchMsg] = useState('')

  const enterSelect = () => { setSelectMode(true); setSelected(new Set()); setBatchMsg('') }
  const exitSelect = () => { setSelectMode(false); setSelected(new Set()); setBatchMsg('') }
  const toggleSel = (id: string) => setSelected(s => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id); else n.add(id)
    return n
  })
  const batchSetCat = async (catId: string | null) => {
    if (selected.size === 0 || batchBusy) return
    setBatchBusy(true); setBatchMsg('')
    try {
      const r = await api.batchCategory([...selected], catId)
      setBatchMsg(`已把 ${r.updated} 本书${catId ? `归入「${categories.find(c => c.id === catId)?.name ?? catId}」` : '移回未分类'}`)
      setSelected(new Set())
      await load()
    } catch (e) { setBatchMsg(`操作失败：${String(e).replace(/^Error:\s*/, '').slice(0, 160)}`) }
    setBatchBusy(false)
  }

  const load = useCallback(async () => {
    // 并行加载，互不拖垮；已成功的数据全部保留——分类等失败绝不回退成空列表
    //（否则书架会出现「分类标签消失、所有书掉进未分类」的伪数据丢失）
    const [b, s, c, r] = await Promise.allSettled([
      api.listBooks(scope === 'all'),
      isAdmin ? api.scan() : Promise.resolve({ folders: [], files: [] } as ScanData),
      api.listCategories(), api.getReviews(),
    ])
    if (b.status === 'fulfilled') setBooks(b.value)
    if (s.status === 'fulfilled') setScan(s.value)
    if (c.status === 'fulfilled') setCategories(c.value)
    if (r.status === 'fulfilled') setDueReviews(r.value.filter(x => x.due))

    const netDown = [b, s, c, r].some(x => x.status === 'rejected' && isOfflineError(x.reason))
    setOffline(netDown)
    if (netDown) {
      // 服务连不上：不清空已有数据，由 useEffect 挂 2.5s 自动重试，服务一起来页面自己恢复
      setError('')
      setPartialNote('')
    } else if (b.status === 'rejected') {
      setError(friendlyError(b.reason))
      setPartialNote('')
    } else {
      setError('')
      const failed: string[] = []
      if (s.status === 'rejected' && isAdmin) failed.push('书源文件夹')
      if (c.status === 'rejected') failed.push('分类')
      if (r.status === 'rejected') failed.push('复习提醒')
      setPartialNote(failed.length ? `部分数据没加载上（${failed.join('、')}），点「刷新」重试` : '')
    }
  }, [scope, isAdmin])

  useEffect(() => { void load() }, [load])

  // 服务不可达时每 2.5 秒自动重试；一旦成功 offline 变 false，横幅自动消失
  useEffect(() => {
    if (!offline) return
    const t = window.setInterval(() => { void load() }, 2500)
    return () => window.clearInterval(t)
  }, [offline, load])

  const pickFilter = (f: string) => { setCatFilter(f); localStorage.setItem('shelf.cat', f) }
  const pickSort = (s: SortKey) => { setSort(s); localStorage.setItem('shelf.sort', s) }

  // 筛选器指向的分类可能已被删除，此时回落到「全部」
  const active = catFilter === 'all' || catFilter === 'none' || categories.some(c => c.id === catFilter)
    ? catFilter : 'all'

  const counts = useMemo(() => {
    const byId: Record<string, number> = {}
    let none = 0
    for (const b of books) {
      if (b.category_id) byId[b.category_id] = (byId[b.category_id] ?? 0) + 1
      else none++
    }
    return { byId, none }
  }, [books])

  const searching = !!q.trim()
  const shown = useMemo(() => {
    let list = searching ? books
      : active === 'all' ? books
      : active === 'none' ? books.filter(b => !b.category_id)
      : books.filter(b => b.category_id === active)
    if (searching) {
      const s = q.trim().toLowerCase()
      list = list.filter(b => b.title.toLowerCase().includes(s) || b.author.toLowerCase().includes(s))
    }
    const pct = (b: Book) => b.position?.percent ?? -1
    const cmp: Record<SortKey, (a: Book, b: Book) => number> = {
      added: (a, b) => b.added_at.localeCompare(a.added_at),
      reading: (a, b) => (b.last_opened_at ?? '').localeCompare(a.last_opened_at ?? ''),
      progress: (a, b) => pct(b) - pct(a),
      title: (a, b) => a.title.localeCompare(b.title, 'zh'),
    }
    // 书籍优先按分类展示：分类按创建顺序，未分类排在最后；分类内部再按所选排序
    const catRank: Record<string, number> = {}
    categories.forEach((c, i) => { catRank[c.id] = i })
    const catKey = (b: Book) => b.category_id ? (catRank[b.category_id] ?? categories.length) : categories.length + 1
    return [...list].sort((a, b) => catKey(a) - catKey(b) || cmp[sort](a, b))
  }, [books, active, q, sort, searching, categories])

  // 「全部」视图下按分类分组渲染（其余视图本身就是单一分类，不分组）
  const grouped = useMemo(() => {
    if (searching || active !== 'all') return null
    const groups: { name: string; books: Book[] }[] = []
    const idx: Record<string, number> = {}
    for (const c of categories) { idx[c.id] = groups.length; groups.push({ name: c.name, books: [] }) }
    idx[''] = groups.length; groups.push({ name: '未分类', books: [] })
    for (const b of shown) {
      const key = b.category_id && idx[b.category_id] !== undefined ? b.category_id : ''
      groups[idx[key]].books.push(b)
    }
    return groups.filter(g => g.books.length > 0)
  }, [shown, categories, active, searching])

  // 多选计数（依赖 shown，须在 shown 声明之后）
  const selectedInList = useMemo(
    () => shown.filter(b => selected.has(b.id)).length,
    [shown, selected])
  const allShownSelected = shown.length > 0 && selectedInList === shown.length
  const toggleSelAll = () => setSelected(allShownSelected
    ? new Set()
    : new Set(shown.map(b => b.id)))

  // 继续阅读：有进度的书按最近在读排序（仅在不筛选时展示，仿 Apple Books「阅读中」）
  const continueList = useMemo(() => {
    if (!searching && active === 'all') {
      return books
        .filter(b => (b.position?.percent ?? 0) > 0)
        .sort((a, b) => (b.last_opened_at ?? '').localeCompare(a.last_opened_at ?? ''))
        .slice(0, 8)
    }
    return []
  }, [books, active, searching])

  // ---------- 书/ 文件夹（物理目录导航） ----------
  const folderSegs = folder ? folder.split('/') : []
  const subFolders = scan.folders
    .filter(f => (f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '') === folder)
  const dirFiles = scan.files.filter(s => s.folder === folder)
  const filesInFolder = (rel: string) =>
    scan.files.filter(s => s.folder === rel || s.folder.startsWith(rel + '/'))

  const pendingScan = scan.files.filter(s => !s.registered).length

  const add = async (fileName: string) => {
    setBusy(fileName)
    try { await api.addFromScan(fileName); await load() }
    catch (e) { setError(String(e)) }
    setBusy('')
  }
  const upload = async (files: FileList | null, uploadFolder = '') => {
    if (!files?.length) return
    for (const f of Array.from(files)) {
      setBusy(f.name)
      try { await api.upload(f, uploadFolder) } catch (e) { setError(String(e)) }
    }
    setBusy('')
    await load()
  }
  const remove = async (b: Book) => {
    if (!confirm(`把《${b.title}》从我的书架移除？\n书还在「全部书库」，笔记与划线都会保留。`)) return
    await api.removeBook(b.id)
    await load()
  }
  const restore = async (b: Book) => {
    try {
      await api.restoreBook(b.id)
      await load()
    } catch (e) { setError(friendlyError(e)) }
  }

  const createFolder = async () => {
    const name = newFolderName.trim()
    if (!name) return
    setFolderErr('')
    try {
      await api.createFolder(name, folder)
      setNewFolderName('')
      setShowNewFolder(false)
      await load()
    } catch (e) { setFolderErr(String(e).replace(/^Error:\s*/, '').slice(0, 160)) }
  }
  const deleteFolder = async (f: FolderItem) => {
    const inner = filesInFolder(f.rel)
    const reg = inner.filter(s => s.registered).length
    if (!confirm(`删除文件夹「${f.name}」？其中 ${inner.length} 本书文件（${reg} 本已入库）及所有其他内容都会被删除，不可恢复。\n已入库的书会移出书库，笔记文件夹保留。`)) return
    try {
      await api.deleteFolder(f.rel)
      if (folder === f.rel || folder.startsWith(f.rel + '/')) setFolder('')
      await load()
    } catch (e) { setError(String(e)) }
  }
  const deleteScanFile = async (s: ScanItem) => {
    if (!confirm(s.registered
      ? `删除文件「${s.name}」？已入库的书记录会一并移出书库（笔记文件夹保留）。`
      : `删除文件「${s.name}」？`)) return
    try { await api.deleteScanFile(s.fileName); await load() }
    catch (e) { setError(String(e)) }
  }
  const moveScanFile = async (s: ScanItem, target: string) => {
    if (target === s.folder) return
    try { await api.moveScanFile(s.fileName, target); await load() }
    catch (e) { setError(String(e)) }
  }

  // ---------- 书架分类 ----------
  const createCat = async () => {
    const name = newCatName.trim()
    if (!name) return
    setCatErr('')
    try {
      const c = await api.createCategory(name)
      setNewCatName('')
      setShowCatDialog(false)
      await load()
      pickFilter(c.id)
    } catch (e) { setCatErr(String(e).replace(/^Error:\s*/, '').slice(0, 160)) }
  }
  const renameCat = async (c: Category, name: string) => {
    const n = name.trim()
    if (!n || n === c.name) return
    setCatErr('')
    try { await api.renameCategory(c.id, n); await load() }
    catch (e) { setCatErr(String(e).replace(/^Error:\s*/, '').slice(0, 160)) }
  }
  const deleteCat = async (c: Category) => {
    if (!confirm(`删除分类「${c.name}」？书不会被删，会回到未分类。`)) return
    setCatErr('')
    try {
      await api.deleteCategory(c.id)
      if (catFilter === c.id) pickFilter('all')
      await load()
      // 删掉最后一个分类后弹窗只剩空列表，直接关掉
      setShowCatManage(m => (m && categories.length <= 1 ? false : m))
    } catch (e) { setCatErr(String(e).replace(/^Error:\s*/, '').slice(0, 160)) }
  }
  const setBookCat = async (b: Book, catId: string) => {
    try { await api.updateBook(b.id, { category_id: catId || null }); await load() }
    catch (e) { setError(String(e)) }
  }

  const openSettings = async () => {
    setShowSettings(true)
    setLlmTest(null)
    try {
      const cfg = await api.getLlmConfig()
      setLlmForm({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model })
    } catch { /* 保持空表单 */ }
  }
  const saveLlm = async () => {
    setLlmBusy(true)
    try {
      const r = await api.saveLlmConfig(llmForm)
      setLlmTest({ ok: true, msg: r.configured ? '已保存 ✓ AI 功能已可用' : '已保存（配置仍不完整）' })
    } catch (e) { setLlmTest({ msg: String(e).slice(0, 160) }) } finally { setLlmBusy(false) }
  }
  const testLlmNow = async () => {
    setLlmBusy(true); setLlmTest(null)
    try {
      const r = await api.testLlm(llmForm)
      setLlmTest({ ok: r.ok, msg: r.ok ? `连接成功（模型回复：${r.answer}）` : (r.error ?? '失败') })
    } catch (e) { setLlmTest({ msg: String(e).slice(0, 160) }) } finally { setLlmBusy(false) }
  }

  // 书卡片渲染（分组 / 平铺两种视图共用）
  const renderBook = (b: Book) => {
    const percent = b.position?.percent
    const picked = selected.has(b.id)
    const gone = !!b.removed_at
    return (
      <div key={b.id} className={`book${selectMode && picked ? ' picked' : ''}${gone ? ' removed' : ''}`}
        onDoubleClick={() => { if (!selectMode && !gone) onOpen(b.id) }}>
        <div className="book-body" onClick={() => { if (selectMode) toggleSel(b.id); else if (!gone) onOpen(b.id) }}>
          <div className="cover-wrap">
            <Cover book={b} />
            {selectMode && <span className={`pick-mark${picked ? ' on' : ''}`}>{picked ? '✓' : ''}</span>}
            {percent != null && percent > 0 && (
              <div className="cover-bar"><i style={{ width: `${Math.min(100, percent)}%` }} /></div>
            )}
          </div>
          <div className="book-title" title={b.title}>{b.title}</div>
          <div className="book-author">{b.author || '佚名'}</div>
          <div className="book-meta">
            <span className="badge status">{gone ? '已移除' : b.status}</span>
            {!selectMode && (
              <select className="cat-select" value={b.category_id ?? ''} title={`格式 ${b.format.toUpperCase()} · 所属分类`}
                onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
                onChange={e => void setBookCat(b, e.target.value)}>
                <option value="">未分类</option>
                {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            )}
          </div>
        </div>
        {!selectMode && (
          gone
            ? <button className="del restore" title="加回书架" onClick={e => { e.stopPropagation(); void restore(b) }}>+</button>
            : <button className="del" title="从我的书架移除" onClick={e => { e.stopPropagation(); void remove(b) }}>×</button>
        )}
      </div>
    )
  }

  return (
    <div className="shelf">
      <header className="shelf-head">
        <h1>阅读台 <span className="sub">海绵阅读法</span></h1>
        <div className="actions">
          {isAdmin && (
            <label className="btn">
              + 扔进一本书
              <input type="file" hidden multiple accept=".epub,.mobi,.azw,.azw3,.pdf,.fb2,.txt"
                onChange={e => { void upload(e.target.files); e.currentTarget.value = '' }} />
            </label>
          )}
          {phone ? (
            /* 手机：头部只留「入库 + 更多」，其余入口收进底部面板，避免三行按钮挤掉书封 */
            <button className="btn ghost" onClick={() => setMoreOpen(true)}>⋯ 更多</button>
          ) : (
            <>
              <button className="btn ghost" onClick={() => setScope(scope === 'all' ? 'shelf' : 'all')}>
                {scope === 'all' ? '我的书架' : '全部书库'}
              </button>
              <button className="btn ghost" onClick={() => { window.location.hash = '#/sys' }}>🌐 体系</button>
              <button className="btn ghost" onClick={() => void openSettings()}>⚙ 设置</button>
              {isAdmin && (
                <button className="btn ghost" onClick={() => { window.location.hash = '#/admin/users' }}>账号管理</button>
              )}
              <button className="btn ghost" onClick={() => { window.location.hash = '#/account' }}>{user.displayName}</button>
              <button className="btn ghost" onClick={() => void load()}>刷新</button>
            </>
          )}
        </div>
      </header>

      {offline && (
        <div className="error error-offline">
          <span>连不上阅读台服务（服务没启动，或正在启动/重启中）· 每 2.5 秒自动重试，恢复后本页自动加载</span>
          <button className="btn small" onClick={() => void load()}>立即重试</button>
        </div>
      )}
      {!offline && error && (
        <div className="error">
          <span>{error}</span>
          <button className="btn small" onClick={() => void load()}>重试</button>
        </div>
      )}
      {partialNote && <div className="notice">{partialNote}</div>}

      {dueReviews.length > 0 && (
        <div className="review-banner">
          📚 到期复习（四时机）：
          {dueReviews.map(r => (
            <button key={r.id} className="rb" onClick={() => onOpen(r.book_id)}>
              《{r.title}》第 {r.round} 次
            </button>
          ))}
        </div>
      )}

      {books.length === 0 && offline && (
        <div className="empty">
          <p>正在等待阅读台服务启动…</p>
          <p>请确认服务已在运行：<code>cd app && npm start</code>，恢复后本页自动加载。</p>
        </div>
      )}

      {books.length === 0 && !offline && (
        <div className="empty">
          <p>书架空空如也。</p>
          <p>点「+ 扔进一本书」上传，或从下方 <b>书/</b> 文件夹扫描添加。</p>
        </div>
      )}

      {continueList.length > 0 && (
        <section className="continue">
          <h2>继续阅读</h2>
          <div className="continue-row">
            {continueList.map(b => (
              <button key={b.id} className="cont" onClick={() => onOpen(b.id)} title={b.title}>
                <span className="cont-cover"><Cover book={b} /></span>
                <span className="cont-info">
                  <span className="cont-title">{b.title}</span>
                  <span className="cont-bar"><i style={{ width: `${Math.min(100, b.position?.percent ?? 0)}%` }} /></span>
                  <span className="cont-pct">{b.position?.percent}%{b.position?.chapter ? ` · ${b.position.chapter}` : ''}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {books.length > 0 && (
        <>
          <div className="shelf-tools">
            <input className="shelf-search" placeholder="🔍 搜索书名 / 作者（全部书籍）" value={q}
              onChange={e => setQ(e.target.value)} />
            <select className="shelf-sort" value={sort} onChange={e => pickSort(e.target.value as SortKey)}>
              <option value="added">最近添加</option>
              <option value="reading">最近在读</option>
              <option value="progress">阅读进度</option>
              <option value="title">书名</option>
            </select>
            <div className="view-switch">
              <button className={`chip ${view === 'folder' ? 'on' : ''}`} title="以文件夹形式浏览分类"
                onClick={() => pickView(view === 'folder' ? 'all' : 'folder')}>🗂 文件夹</button>
            </div>
            {selectMode
              ? <button className="btn ghost select-toggle" onClick={exitSelect}>取消多选</button>
              : <button className="btn ghost select-toggle" onClick={enterSelect} disabled={books.length === 0}>多选</button>}
          </div>

          {selectMode && (
            <div className="batch-bar">
              <button className="chip" onClick={toggleSelAll}>
                {allShownSelected ? '取消全选' : `全选当前列表（${shown.length}）`}
              </button>
              <span className="batch-count">已选 <b>{selectedInList}</b> 本</span>
              <span className="batch-cat-label">一键归类为：</span>
              {categories.length === 0 && <span className="batch-empty-cat">还没有分类，先在下方「＋ 新建分类」建一个</span>}
              {categories.map(c => (
                <button key={c.id} className="chip" disabled={batchBusy} onClick={() => void batchSetCat(c.id)}>
                  {c.name}
                </button>
              ))}
              <button className="chip" disabled={batchBusy || selected.size === 0} onClick={() => void batchSetCat(null)}>
                移回未分类
              </button>
              {batchMsg && <span className="batch-msg">{batchMsg}</span>}
            </div>
          )}

          <div className="cat-bar">
            <button className={`chip ${active === 'all' && !searching ? 'on' : ''}`} onClick={() => pickFilter('all')}>
              全部<span className="cnt">{books.length}</span>
            </button>
            <button className={`chip ${active === 'none' && !searching ? 'on' : ''}`} onClick={() => pickFilter('none')}>
              未分类<span className="cnt">{counts.none}</span>
            </button>
            {categories.map(c => (
              <button key={c.id} className={`chip ${active === c.id && !searching ? 'on' : ''}`} onClick={() => pickFilter(c.id)}>
                {c.name}<span className="cnt">{counts.byId[c.id] ?? 0}</span>
              </button>
            ))}
            <button className="chip add" onClick={() => { setNewCatName(''); setCatErr(''); setShowCatDialog(true) }}>
              ＋ 新建分类
            </button>
            {categories.length > 0 && (
              <button className="chip manage" onClick={() => { setCatErr(''); setShowCatManage(true) }}>管理</button>
            )}
          </div>
        </>
      )}

      {books.length > 0 && view === 'folder' && !searching && active === 'all' && (
        <div className="folder-grid">
          {categories.map(c => {
            const inner = books.filter(b => b.category_id === c.id)
            return (
              <button key={c.id} className="folder-card" onClick={() => pickFilter(c.id)} title={`打开分类「${c.name}」`}>
                <span className="folder-stack">
                  {inner.slice(0, 3).map(b => <span key={b.id} className="folder-thumb"><Cover book={b} /></span>)}
                </span>
                <span className="folder-name">{c.name}</span>
                <span className="folder-count">{inner.length} 本</span>
              </button>
            )
          })}
          <button className="folder-card" onClick={() => pickFilter('none')} title="查看未分类的书">
            <span className="folder-stack">
              {books.filter(b => !b.category_id).slice(0, 3).map(b => <span key={b.id} className="folder-thumb"><Cover book={b} /></span>)}
            </span>
            <span className="folder-name">未分类</span>
            <span className="folder-count">{counts.none} 本</span>
          </button>
        </div>
      )}

      {books.length > 0 && shown.length === 0 && (
        <div className="cat-empty">{searching ? `没有匹配「${q.trim()}」的书` : '这个分类还没有书 · 在书卡片下方把书归进来'}</div>
      )}

      {shown.length > 0 && !(view === 'folder' && active === 'all' && !searching) && (grouped
        ? grouped.map(g => (
          <section key={g.name} className="cat-group">
            <h2 className="cat-group-h">{g.name}<span className="cnt">{g.books.length}</span></h2>
            <div className="grid">{g.books.map(b => renderBook(b))}</div>
          </section>
        ))
        : (
          <div className="grid">
            {shown.map(b => renderBook(b))}
          </div>
        )
      )}

      {(scan.files.length > 0 || scan.folders.length > 0) && (
        <section className="scan">
          <div className="scan-head">
            <button className="scan-toggle" onClick={() => setShowScan(s => !s)}>
              {showScan ? '▾' : '▸'} 书/ 文件夹 · {pendingScan > 0 ? `${pendingScan} 本待入库` : '全部已入库'}
            </button>
            {showScan && (
              <div className="scan-tools">
                <label className="btn small">
                  ↑ 上传到此文件夹
                  <input type="file" hidden multiple accept=".epub,.mobi,.azw,.azw3,.pdf,.fb2,.txt"
                    onChange={e => { void upload(e.target.files, folder); e.currentTarget.value = '' }} />
                </label>
                <button className="btn small ghost" onClick={() => { setNewFolderName(''); setFolderErr(''); setShowNewFolder(true) }}>
                  ＋ 新建文件夹
                </button>
              </div>
            )}
          </div>
          {showScan && (
            <>
              <div className="crumbs">
                <button onClick={() => setFolder('')}>书/</button>
                {folderSegs.map((seg, i) => (
                  <span key={i}>
                    {' › '}
                    {i === folderSegs.length - 1
                      ? <b>{seg}</b>
                      : <button onClick={() => setFolder(folderSegs.slice(0, i + 1).join('/'))}>{seg}</button>}
                  </span>
                ))}
              </div>
              <table>
                <tbody>
                  {subFolders.map(f => {
                    const inner = filesInFolder(f.rel)
                    return (
                      <tr key={'d:' + f.rel} className="folder-row">
                        <td colSpan={2}><button className="folder-link" onClick={() => setFolder(f.rel)}>📁 {f.name}</button></td>
                        <td className="fsize wide">{inner.length} 本 · {inner.filter(s => s.registered).length} 已入库</td>
                        <td><button className="cat-del" onClick={() => void deleteFolder(f)}>删除</button></td>
                      </tr>
                    )
                  })}
                  {dirFiles.map(s => (
                    <tr key={s.fileName} className={s.registered ? 'reg' : ''}>
                      <td className="fname" title={s.fileName}>{s.name}</td>
                      <td className="fsize">{fmtSize(s.size)}</td>
                      <td>
                        <select className="cat-select move-select" value={s.folder} title="移动到文件夹"
                          onChange={e => void moveScanFile(s, e.target.value)}>
                          <option value="">书/（根目录）</option>
                          {scan.folders.map(f => <option key={f.rel} value={f.rel}>{f.rel}</option>)}
                        </select>
                      </td>
                      <td>
                        {s.registered
                          ? <span className="ok">已入库</span>
                          : <button className="btn small" disabled={busy === s.fileName} onClick={() => void add(s.fileName)}>
                              {busy === s.fileName ? '添加中…' : '入库'}
                            </button>}
                        <button className="cat-del scan-file-del" onClick={() => void deleteScanFile(s)}>删除</button>
                      </td>
                    </tr>
                  ))}
                  {subFolders.length === 0 && dirFiles.length === 0 && (
                    <tr><td colSpan={4} className="fsize wide">这个文件夹是空的</td></tr>
                  )}
                </tbody>
              </table>
            </>
          )}
        </section>
      )}

      {showCatDialog && (
        <div className="dialog-mask" onClick={() => setShowCatDialog(false)}>
          <div className="dialog" onClick={e => e.stopPropagation()}>
            <h3>新建分类</h3>
            <div className="field-row">
              <label>名称</label>
              <input autoFocus placeholder="如：心理学 / 待精读 / 2026 书单" value={newCatName}
                onChange={e => setNewCatName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void createCat() }} />
            </div>
            {catErr && <div className="llm-test bad">{catErr}</div>}
            <div className="dialog-actions">
              <button className="btn" disabled={!newCatName.trim()} onClick={() => void createCat()}>创建</button>
              <button className="btn ghost" onClick={() => setShowCatDialog(false)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {showCatManage && (
        <div className="dialog-mask" onClick={() => setShowCatManage(false)}>
          <div className="dialog" onClick={e => e.stopPropagation()}>
            <h3>管理分类</h3>
            <p className="dialog-tip">改名后回车或点「重命名」保存；删除分类不影响书，书会回到未分类。</p>
            {catErr && <div className="llm-test bad">{catErr}</div>}
            {categories.map(c => (
              <CatRow key={c.id + c.name} c={c} count={counts.byId[c.id] ?? 0}
                onRename={(cc, n) => void renameCat(cc, n)}
                onDelete={cc => void deleteCat(cc)} />
            ))}
            <div className="dialog-actions">
              <button className="btn ghost" onClick={() => setShowCatManage(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {showNewFolder && (
        <div className="dialog-mask" onClick={() => setShowNewFolder(false)}>
          <div className="dialog" onClick={e => e.stopPropagation()}>
            <h3>{folder ? `在「${folder}」里新建文件夹` : '新建文件夹'}</h3>
            <div className="field-row">
              <label>名称</label>
              <input autoFocus placeholder="如：心理学 / 待读 / 2026 书单" value={newFolderName}
                onChange={e => setNewFolderName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void createFolder() }} />
            </div>
            {folderErr && <div className="llm-test bad">{folderErr}</div>}
            <div className="dialog-actions">
              <button className="btn" disabled={!newFolderName.trim()} onClick={() => void createFolder()}>创建</button>
              <button className="btn ghost" onClick={() => setShowNewFolder(false)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="dialog-mask" onClick={() => setShowSettings(false)}>
          <div className="dialog" onClick={e => e.stopPropagation()}>
            <h3>设置</h3>

            <div className="set-title">AI 模型配置</div>
            <p className="dialog-tip">OpenAI 兼容协议。配置后可用：教练追问、全书问答、AI 能力。</p>
            <div className="field-row">
              <label>Base URL</label>
              <input placeholder="https://open.bigmodel.cn/api/paas/v4" value={llmForm.baseUrl}
                onChange={e => setLlmForm(f => ({ ...f, baseUrl: e.target.value }))} />
            </div>
            <div className="field-row">
              <label>API Key</label>
              <input type="password" placeholder="sk-…" value={llmForm.apiKey}
                onChange={e => setLlmForm(f => ({ ...f, apiKey: e.target.value }))} />
            </div>
            <div className="field-row">
              <label>模型</label>
              <input placeholder="glm-4-flash / deepseek-chat / …" value={llmForm.model}
                onChange={e => setLlmForm(f => ({ ...f, model: e.target.value }))} />
            </div>
            {llmTest && (
              <div className={`llm-test ${llmTest.ok === true ? 'ok' : llmTest.ok === false ? 'bad' : ''}`}>{llmTest.msg}</div>
            )}
            <div className="dialog-actions">
              <button className="btn ghost" disabled={llmBusy} onClick={() => void testLlmNow()}>测试连接</button>
              <button className="btn" disabled={llmBusy} onClick={() => void saveLlm()}>保存</button>
            </div>

            <div className="set-title">通用</div>
            <div className="set-row">
              <span className="set-label-wide">开发者视图</span>
              <span className="set-hint">主题调色 · 组件预览</span>
              <button className="btn small ghost"
                onClick={() => { setShowSettings(false); window.location.hash = '#/dev' }}>打开</button>
            </div>

            <div className="dialog-actions">
              <button className="btn ghost" onClick={() => setShowSettings(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}
      {moreOpen && (
        <div className="sheet-mask" onClick={() => setMoreOpen(false)}>
          <div className="sheet" onClick={e => e.stopPropagation()}>
            <div className="sheet-grip" />
            <div className="sheet-grid">
              <button onClick={() => { setMoreOpen(false); setScope(scope === 'all' ? 'shelf' : 'all') }}>
                <span className="ico">📚</span>{scope === 'all' ? '我的书架' : '全部书库'}
              </button>
              <button onClick={() => { setMoreOpen(false); window.location.hash = '#/sys' }}>
                <span className="ico">🌐</span>知识体系
              </button>
              <button onClick={() => { setMoreOpen(false); void openSettings() }}>
                <span className="ico">⚙</span>设置
              </button>
              <button onClick={() => { setMoreOpen(false); enterSelect() }}>
                <span className="ico">☑</span>多选归类
              </button>
              <button onClick={() => { setMoreOpen(false); window.location.hash = '#/account' }}>
                <span className="ico">👤</span>{user.displayName}
              </button>
              {isAdmin && (
                <button onClick={() => { setMoreOpen(false); window.location.hash = '#/admin/users' }}>
                  <span className="ico">👥</span>账号管理
                </button>
              )}
              <button onClick={() => { setMoreOpen(false); void load() }}>
                <span className="ico">↻</span>刷新
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function CatRow({ c, count, onRename, onDelete }: {
  c: Category
  count: number
  onRename: (c: Category, name: string) => void
  onDelete: (c: Category) => void
}) {
  const [name, setName] = useState(c.name)
  const dirty = name.trim() !== c.name && !!name.trim()
  return (
    <div className="cat-row">
      <input value={name} onChange={e => setName(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && dirty) onRename(c, name) }} />
      <span className="cnt">{count} 本</span>
      <button className="btn small ghost" disabled={!dirty} onClick={() => onRename(c, name)}>重命名</button>
      <button className="cat-del" onClick={() => onDelete(c)}>删除</button>
    </div>
  )
}
