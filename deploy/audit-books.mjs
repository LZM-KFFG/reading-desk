// 只读取的自查：逐本核对书源、封面、全文，以及 EPUB 能否正常解包拆章
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

const BOOKS = process.env.BOOKS || '/opt/reading/书'
const DATA = process.env.DATA || '/opt/reading/data'
const { unzipSync } = await import('/opt/reading/app/node_modules/fflate/esm/index.mjs')

const db = new DatabaseSync(path.join(DATA, 'db.sqlite'), { readOnly: true })
const books = db.prepare('select id,title,format,file_path,extracted,retired_at from books').all()
const textLen = new Map(db.prepare('select book_id, length(content) n from texts').all().map(r => [r.book_id, r.n]))
const annCount = new Map(db.prepare('select book_id, count(*) n from annotations group by book_id').all().map(r => [r.book_id, r.n]))
const covers = new Set(fs.readdirSync(path.join(DATA, 'covers')).map(f => path.basename(f, path.extname(f))))
db.close()

const problems = []
const ok = { file: 0, cover: 0, text: 0, epub: 0 }

for (const b of books) {
  const label = `${b.format} ${String(b.title).slice(0, 18)}`
  if (!fs.existsSync(b.file_path)) { problems.push(`[文件缺失] ${label} -> ${b.file_path}`); continue }
  const size = fs.statSync(b.file_path).size
  ok.file++
  if (size < 1024) problems.push(`[文件过小] ${label} ${size}B`)
  if (size > 60 * 1024 * 1024) problems.push(`[文件偏大] ${label} ${(size / 1048576).toFixed(0)}MB`)
  if (covers.has(b.id)) ok.cover++; else problems.push(`[缺封面] ${label}`)
  const tl = textLen.get(b.id) || 0
  if (tl > 0) ok.text++
  else problems.push(`[无全文] ${label} extracted=${b.extracted}`)
  if (tl > 0 && tl < 2000) problems.push(`[全文过短] ${label} ${tl} 字`)

  if (b.format === 'epub') {
    try {
      const zip = unzipSync(new Uint8Array(fs.readFileSync(b.file_path)))
      const names = Object.keys(zip)
      const container = names.find(n => n.endsWith('container.xml'))
      if (!container) throw new Error('缺 container.xml')
      const opfPath = /full-path="([^"]+)"/.exec(new TextDecoder().decode(zip[container]))?.[1]
      if (!opfPath || !zip[opfPath]) throw new Error('OPF 缺失')
      const spine = (new TextDecoder().decode(zip[opfPath]).match(/<itemref\b/g) || []).length
      if (!spine) throw new Error('脊骨为空')
      if (spine === 1) problems.push(`[单段脊骨] ${label} 只有 1 段，分章模式无意义`)
      const vrtl = /<html[^>]*class=["'][^"']*\bvrtl\b/.test(
        names.filter(n => n.endsWith('.xhtml') || n.endsWith('.html')).slice(0, 3)
          .map(n => new TextDecoder().decode(zip[n])).join(''))
      ok.epub++
      if (vrtl) problems.push(`[竖排] ${label} 已按横排渲染（需人工确认观感）`)
      if (names.length > 300) problems.push(`[条目多] ${label} ${names.length} 个文件，解包缓存吃内存`)
    } catch (e) {
      problems.push(`[EPUB 解析失败] ${label} ${String(e.message || e).slice(0, 60)}`)
    }
  }
}

console.log(`书籍 ${books.length} 本，书源可用 ${ok.file}，有封面 ${ok.cover}，有全文 ${ok.text}，EPUB 可解析 ${ok.epub}`)
console.log(`\n发现 ${problems.length} 条：`)
for (const p of problems) console.log('  ' + p)
const retired = books.filter(b => b.retired_at).length
console.log(`\n下架书籍 ${retired} 本；有标注的书 ${annCount.size} 本`)
