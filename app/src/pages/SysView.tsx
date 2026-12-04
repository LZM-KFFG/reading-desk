import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import type { SysConcept, SysData } from '../types'

const conceptName = (c: SysConcept) => (c.note || c.quote || '未命名概念').replace(/\s+/g, ' ').trim()
const groupKey = (c: SysConcept) => conceptName(c).replace(/\s+/g, '').toLowerCase().slice(0, 24) || c.id

export default function SysView({ onBack, onOpenBook }: { onBack: () => void; onOpenBook: (id: string) => void }) {
  const [data, setData] = useState<SysData | null>(null)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [onlyCross, setOnlyCross] = useState(false)

  useEffect(() => { api.getSys().then(setData).catch(e => setError(String(e))) }, [])

  const groups = useMemo(() => {
    if (!data) return []
    const map = new Map<string, { key: string; name: string; items: SysConcept[] }>()
    for (const c of data.concepts) {
      const key = groupKey(c)
      if (!map.has(key)) map.set(key, { key, name: conceptName(c), items: [] })
      map.get(key)!.items.push(c)
    }
    let list = [...map.values()]
    if (q.trim()) {
      const k = q.trim().toLowerCase()
      list = list.filter(g =>
        g.name.toLowerCase().includes(k) ||
        g.items.some(i => i.bookTitle.toLowerCase().includes(k) || i.quote.toLowerCase().includes(k)))
    }
    if (onlyCross) list = list.filter(g => new Set(g.items.map(i => i.book_id)).size > 1)
    // 跨书概念排前，组内按书名
    return list.sort((a, b) => {
      const cross = (new Set(b.items.map(i => i.book_id)).size - new Set(a.items.map(i => i.book_id)).size)
      return cross !== 0 ? cross : a.name.localeCompare(b.name)
    })
  }, [data, q, onlyCross])

  return (
    <div className="dev">
      <header className="dev-head">
        <button className="btn ghost" onClick={onBack}>← 书架</button>
        <h1>体系 <span className="sub">跨书知识地图 · 核心概念索引</span></h1>
        <div className="actions">
          <div className="seg">
            <button className={onlyCross ? '' : 'on'} onClick={() => setOnlyCross(false)}>全部</button>
            <button className={onlyCross ? 'on' : ''} onClick={() => setOnlyCross(true)}>只看跨书</button>
          </div>
        </div>
      </header>

      {error && <div className="error">{error}</div>}

      {data && (
        <div className="sys-stats">
          {data.books.map(b => (
            <div key={b.id} className="card sys-book" onClick={() => onOpenBook(b.id)}>
              <div className="card-title">{b.title}</div>
              <div className="card-author">{b.author || '佚名'} · {b.status}</div>
              <div className="card-meta">
                <span className="badge">核心概念 {b.conceptCount}</span>
                <span className="badge">标注 {b.markCount}</span>
              </div>
            </div>
          ))}
          <div className="sys-total">
            合计：{data.books.length} 本书 · {data.concepts.length} 个核心概念 · {data.totalMarks} 条标注
          </div>
        </div>
      )}

      <div className="sys-tools">
        <input className="sys-search" placeholder="搜索概念 / 书名 / 引文…" value={q}
          onChange={e => setQ(e.target.value)} />
      </div>

      {groups.length === 0 && (
        <div className="empty">
          {data && data.concepts.length === 0
            ? <>还没有核心概念。阅读时划线 → 分类为「核心概念」，它们会自动汇聚到这里，跨书长成知识体系。</>
            : <>（没有匹配的概念）</>}
        </div>
      )}

      <div className="sys-groups">
        {groups.map(g => {
          const bookIds = new Set(g.items.map(i => i.book_id))
          const cross = bookIds.size > 1
          return (
            <div key={g.key} className={`card sys-concept ${cross ? 'cross' : ''}`}>
              <div className="sys-concept-head">
                <span className="sys-name">{g.name}</span>
                {cross && <span className="badge el">跨书 ×{bookIds.size}</span>}
                <span className="sys-count">{g.items.length} 条</span>
              </div>
              {g.items.map(c => (
                <div key={c.id} className="sys-item">
                  <button className="book-chip" title="打开这本书" onClick={() => onOpenBook(c.book_id)}>
                    《{c.bookTitle}》
                  </button>
                  <span className="sys-chapter">{c.chapter}</span>
                  {c.quote && <div className="sys-quote">{c.quote.slice(0, 90)}{c.quote.length > 90 ? '…' : ''}</div>}
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
