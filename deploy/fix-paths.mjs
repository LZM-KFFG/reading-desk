// 一次性修正：把数据库里另一台机器的绝对路径重挂到当前书库根
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'

const BOOKS = process.env.BOOKS || '/opt/reading/书'
const DB = process.env.DB || '/opt/reading/data/db.sqlite'
const db = new DatabaseSync(DB)

const byName = new Map()
const walk = dir => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else if (!byName.has(e.name)) byName.set(e.name, p)
  }
}
walk(BOOKS)

let ok = 0
let fixed = 0
const missing = []
for (const r of db.prepare('select id,file_path from books').all()) {
  if (fs.existsSync(r.file_path)) { ok++; continue }
  const norm = String(r.file_path).replace(/\\/g, '/')
  const i = norm.lastIndexOf('/书/')
  let cand = i >= 0 ? path.join(BOOKS, norm.slice(i + 3)) : null
  if (!cand || !fs.existsSync(cand)) cand = byName.get(path.basename(norm)) || null
  if (cand && fs.existsSync(cand)) {
    db.prepare('update books set file_path=? where id=?').run(cand, r.id)
    fixed++
  } else {
    missing.push(path.basename(norm))
  }
}
db.close()
console.log(`原有可用 ${ok} 条，修正 ${fixed} 条，未找到 ${missing.length} 条`)
for (const m of missing) console.log('  缺失:', m)
