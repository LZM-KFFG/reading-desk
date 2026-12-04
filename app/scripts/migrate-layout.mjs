import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'D:\\projects\\reading'
const NOTES_NAME = '笔记'
const BOOKS_NAME = '书'
const DRY = process.argv.includes('--dry')

const notesRoot = path.join(ROOT, NOTES_NAME)
const booksRoot = path.join(ROOT, BOOKS_NAME)
const db = new DatabaseSync(path.join(ROOT, 'app', 'data', 'db.sqlite'))
const rows = db.prepare('SELECT id,title,notes_dir FROM books').all()

const move = (src, dst) => {
  if (!fs.existsSync(src)) { console.log('SKIP missing:', src); return false }
  if (fs.existsSync(dst)) { console.log('SKIP exists:', path.basename(dst)); return false }
  console.log((DRY ? '[dry] MOVE ' : 'MOVE ') + path.basename(src) + '  ->  ' + path.relative(ROOT, dst))
  if (!DRY) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.renameSync(src, dst) }
  return true
}

if (!DRY) fs.mkdirSync(notesRoot, { recursive: true })

// 1) DB 引用的笔记文件夹
const updates = []
for (const r of rows) {
  if (!r.notes_dir || path.isAbsolute(r.notes_dir)) continue
  if (r.notes_dir.split(/[\\/]/)[0] === NOTES_NAME) continue
  const dst = path.join(notesRoot, r.notes_dir)
  if (move(path.join(ROOT, r.notes_dir), dst)) updates.push([path.join(NOTES_NAME, r.notes_dir), r.id])
}

// 2) 根目录遗留的孤儿笔记文件夹（含 00-目标卡片.md 且未被 DB 引用）
const dbDirs = new Set(rows.map(r => r.notes_dir).filter(Boolean))
for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (!e.isDirectory() || [NOTES_NAME, BOOKS_NAME, 'app', 'book-to-skill'].includes(e.name)) continue
  if (dbDirs.has(e.name)) continue
  if (!fs.existsSync(path.join(ROOT, e.name, '00-目标卡片.md'))) continue
  move(path.join(ROOT, e.name), path.join(notesRoot, e.name))
}

// 3) 网文小说 -> 书/网文小说
const novels = path.join(ROOT, '网文小说')
if (fs.existsSync(novels)) move(novels, path.join(booksRoot, '网文小说'))

// 4) 更新 DB notes_dir
if (!DRY) {
  const stmt = db.prepare('UPDATE books SET notes_dir=? WHERE id=?')
  for (const [rel, id] of updates) stmt.run(rel, id)
  console.log('DB rows updated: ' + updates.length)
} else {
  console.log('would update DB rows: ' + updates.length)
}
db.close()
