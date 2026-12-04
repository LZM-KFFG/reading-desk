import { useEffect, useRef, useState } from 'react'
import type { Book } from '../types'

// 封面缓存：内存 Map（本次会话）+ localStorage（小图持久化，防超配额）
const mem = new Map<string, string>()
const LS_KEY = 'rd-covers-v1'
const readLs = (): Record<string, string> => {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') } catch { return {} }
}
const persist = (id: string, url: string) => {
  if (url.length > 400_000) return
  const all = readLs()
  all[id] = url
  try { localStorage.setItem(LS_KEY, JSON.stringify(all)) } catch { /* 配额满则放弃持久化 */ }
}

// 生成式兜底封面：标题哈希 → 固定色对（仿微信读书无封面书的排版）
const PALETTES = [
  ['#2b4a6f', '#3e7cb1'], ['#4a2b52', '#8e4f9e'], ['#1f4a3d', '#3f8f6b'],
  ['#5a3a21', '#b07a3e'], ['#37375c', '#6a6ac9'], ['#542433', '#a04a5e'],
  ['#23424f', '#4a8496'], ['#3d3d3d', '#7a7a8c'], ['#403020', '#8c6a46'],
  ['#2d3b28', '#5e8c50'],
]
const hashOf = (s: string) => {
  let h = 0
  for (const c of s) h = (h * 31 + (c.codePointAt(0) ?? 0)) | 0
  return Math.abs(h)
}

export function GeneratedCover({ book }: { book: Book }) {
  const [c1, c2] = PALETTES[hashOf(book.title) % PALETTES.length]
  return (
    <div className="gen-cover" style={{ background: `linear-gradient(155deg, ${c1}, ${c2})` }}>
      <div className="gen-rule" />
      <div className="gen-title">{book.title}</div>
      {book.author && <div className="gen-author">{book.author}</div>}
    </div>
  )
}

// EPUB/MOBI/AZW3/FB2：foliate makeBook().getCover() → dataURL
// （PDF 不在客户端渲染：拉整本书会被浏览器的下载管理器按 application/pdf 拦截弹下载框，
//   PDF 封面由服务端 /cover/:id 用 pdftoppm 生成）
async function foliateCoverDataUrl(url: string): Promise<string> {
  const { makeBook } = await import('foliate-js/view.js')
  const blob = await fetch(url).then(r => r.blob())
  const book = await makeBook(blob)
  const cover = await book.getCover?.()
  if (!cover) throw new Error('no cover')
  return await new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result))
    fr.onerror = () => reject(new Error('read cover failed'))
    fr.readAsDataURL(cover)
  })
}

/** 书封：服务端 /cover/:id（EPUB/FB2/PDF）优先，缺失时客户端 foliate 取内嵌封面，再退生成封面 */
export default function Cover({ book }: { book: Book }) {
  const [src, setSrc] = useState<string | null>(mem.get(book.id) ?? readLs()[book.id] ?? null)
  const [gen, setGen] = useState(false)
  const tried = useRef(false)

  useEffect(() => {
    setSrc(mem.get(book.id) ?? readLs()[book.id] ?? null)
    setGen(false)
    tried.current = false
  }, [book.id])

  const onImgError = async () => {
    if (tried.current) { setGen(true); return }
    tried.current = true
    try {
      const dataUrl = ['epub', 'mobi', 'azw', 'azw3', 'fb2'].includes(book.format)
        ? await foliateCoverDataUrl(`/files/${book.id}`)
        : null
      if (!dataUrl) throw new Error('no cover')
      mem.set(book.id, dataUrl)
      persist(book.id, dataUrl)
      setSrc(dataUrl)
    } catch { setGen(true) }
  }

  if (gen) return <GeneratedCover book={book} />
  if (src) return <img className="cover-img" src={src} alt="" loading="lazy" onError={() => void onImgError()} />
  // 首次渲染：先赌服务端有封面（EPUB/FB2），404 会触发 onError 走客户端链
  return <img className="cover-img" src={`/cover/${book.id}`} alt="" loading="lazy" onError={() => void onImgError()} />
}
