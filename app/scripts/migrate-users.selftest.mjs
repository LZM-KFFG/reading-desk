// 迁移脚本自测：造一个迷你旧库 → apply → 校验 → rollback → 校验
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP = path.resolve(__dirname, '..')
const TMP = path.join(APP, 'data', '_migtest')
const KEEP = process.argv.includes('--keep')
const DB = path.join(TMP, 'app/data/db.sqlite')
const NOTES = path.join(TMP, 'notes-test')
const BACKUP = path.join(TMP, 'backup')

fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(path.dirname(DB), { recursive: true })
fs.mkdirSync(path.join(TMP, '书'), { recursive: true })
fs.mkdirSync(NOTES, { recursive: true })

const db = new DatabaseSync(DB)
db.exec(`
CREATE TABLE books(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT DEFAULT '', format TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT DEFAULT '未开读', position TEXT DEFAULT NULL,
  added_at TEXT NOT NULL, notes_dir TEXT, coach TEXT, extracted INTEGER, category_id TEXT, last_opened_at TEXT);
CREATE TABLE annotations(
  id TEXT PRIMARY KEY, book_id TEXT NOT NULL, kind TEXT NOT NULL, element TEXT, color TEXT,
  anchor_type TEXT NOT NULL, anchor_value TEXT NOT NULL, quote TEXT DEFAULT '', note TEXT DEFAULT '',
  chapter TEXT DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE texts(book_id TEXT PRIMARY KEY, content TEXT NOT NULL, kind TEXT NOT NULL, pages INTEGER);
CREATE TABLE reviews(id TEXT PRIMARY KEY, book_id TEXT NOT NULL, round INTEGER NOT NULL, due_at TEXT NOT NULL, done_at TEXT);
CREATE TABLE categories(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
`)
const books = [
  { id: 'b1', title: '甲书', dir: '甲书', cat: 'c1', status: '阅读中' },
  { id: 'b2', title: '乙书', dir: '乙书', cat: 'c2', status: '未开读' },
]
for (const b of books) {
  const file = path.join(TMP, '书', b.title + '.epub')
  fs.writeFileSync(file, 'dummy')
  const dir = path.join(NOTES, b.dir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '00-目标卡片.md'), `---\n书名: "${b.title}"\n书库ID: "${b.id}"\n---\n\n# 目标卡片\n`)
  fs.writeFileSync(path.join(dir, '03-九要素笔记.md'), `# ${b.title} 笔记\n`)
  db.prepare(`INSERT INTO books(id,title,author,format,file_path,status,position,added_at,notes_dir,coach,extracted,category_id,last_opened_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(b.id, b.title, '作者', 'epub', file, b.status, JSON.stringify({ cfi: 'x' }), new Date().toISOString(), path.join('notes-test', b.dir), null, 1, b.cat, null)
  db.prepare('INSERT INTO texts(book_id,content,kind,pages) VALUES(?,?,?,?)').run(b.id, '正文', 'epub', 10)
}
db.prepare('INSERT INTO categories(id,name,created_at) VALUES(?,?,?)').run('c1', '心理学', 'x')
db.prepare('INSERT INTO categories(id,name,created_at) VALUES(?,?,?)').run('c2', '文学小说', 'x')
db.prepare(`INSERT INTO annotations(id,book_id,kind,element,anchor_type,anchor_value,quote,note,chapter,created_at)
            VALUES('a1','b1','highlight','核心概念','cfi','{"cfi":"x"}','引文','想法','第一章',?)`).run(new Date().toISOString())
db.prepare('INSERT INTO reviews(id,book_id,round,due_at) VALUES(?,?,?,?)').run('r1', 'b1', 1, new Date().toISOString())

// 模拟「旧版服务误启动过」：新表已建但为空，user_books 还引用旧 books
db.exec(`
CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', status TEXT NOT NULL DEFAULT 'active',
  notes_slug TEXT NOT NULL UNIQUE, must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_login_at TEXT);
CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, ip TEXT, user_agent TEXT);
CREATE TABLE user_books(user_id TEXT NOT NULL REFERENCES users(id), book_id TEXT NOT NULL REFERENCES books(id),
  status TEXT NOT NULL DEFAULT '未开读', position TEXT, coach TEXT, category_id TEXT, notes_dir TEXT,
  added_at TEXT NOT NULL, last_opened_at TEXT, removed_at TEXT, PRIMARY KEY(user_id, book_id));
CREATE TABLE audit_log(id TEXT PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, target TEXT, detail TEXT, ip TEXT, created_at TEXT NOT NULL);
`)
db.close()

const node = process.execPath
const run = (args) => {
  const r = spawnSync(node, [path.join(__dirname, 'migrate-users.mjs'), ...args], { encoding: 'utf8' })
  console.log(r.stdout)
  if (r.status !== 0) console.error(r.stderr)
  return r
}

let failed = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  if (!cond) failed++
}

const apply = run(['--apply', '--root', TMP, '--db', DB, '--notes', NOTES, '--backup', BACKUP,
  '--admin-user', 'tester', '--admin-pass', 'test-password-123', '--notes-slug', 'u01', '--yes'])
check('apply 退出码为 0', apply.status === 0)

const db2 = new DatabaseSync(DB, { readOnly: true })
const cols = db2.prepare('PRAGMA table_info(books)').all().map(r => r.name)
check('books 已重建（无 status，有 retired_at）', !cols.includes('status') && cols.includes('retired_at'))
check('users=1', db2.prepare('SELECT COUNT(*) c FROM users').get().c === 1)
check('user_books=2', db2.prepare('SELECT COUNT(*) c FROM user_books').get().c === 2)
check('annotations 有 user_id', db2.prepare('SELECT COUNT(*) c FROM annotations WHERE user_id IS NULL').get().c === 0)
check('reviews 有 user_id', db2.prepare('SELECT COUNT(*) c FROM reviews WHERE user_id IS NULL').get().c === 0)
check('categories 归属正确', db2.prepare('SELECT COUNT(*) c FROM categories WHERE user_id IS NULL').get().c === 0)
const ub = db2.prepare('SELECT notes_dir FROM user_books WHERE book_id=?').get('b1')
check('notes_dir 已指向 u01', String(ub.notes_dir).includes('u01'), ub.notes_dir)
check('外键检查通过', db2.prepare('PRAGMA foreign_key_check').all().length === 0)
db2.close()

check('笔记已搬到 u01', fs.existsSync(path.join(NOTES, 'u01', '甲书', '03-九要素笔记.md')))
check('原笔记目录已移走', !fs.existsSync(path.join(NOTES, '甲书')))

const stamp = fs.readdirSync(BACKUP).find(d => d.startsWith('users-'))
check('manifest 存在', !!stamp && fs.existsSync(path.join(BACKUP, stamp, 'manifest.json')))
const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP, stamp, 'manifest.json'), 'utf8'))
check('manifest 记录 2 次搬运', manifest.moves.filter(m => m.status === 'done').length === 2)

const applyArgs = ['--apply', '--root', TMP, '--db', DB, '--notes', NOTES, '--backup', BACKUP,
  '--admin-user', 'tester', '--admin-pass', 'test-password-123', '--notes-slug', 'u01', '--yes']
const applyAgain = run(applyArgs)
check('重复 apply 退出码为 0（幂等）', applyAgain.status === 0)
check('重复 apply 提示已完成迁移', applyAgain.stdout.includes('已完成迁移'))

const rb = run(['--rollback', stamp, '--root', TMP, '--db', DB, '--notes', NOTES, '--backup', BACKUP])
check('rollback 退出码为 0', rb.status === 0)
const db3 = new DatabaseSync(DB, { readOnly: true })
const cols3 = db3.prepare('PRAGMA table_info(books)').all().map(r => r.name)
check('回滚后 books 恢复旧结构', cols3.includes('status') && cols3.includes('notes_dir'))
check('回滚后 users 为空或不存在', (() => {
  const has = db3.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get()
  return !has || db3.prepare('SELECT COUNT(*) c FROM users').get().c === 0
})())
check('回滚后 books=2', db3.prepare('SELECT COUNT(*) c FROM books').get().c === 2)
db3.close()
check('笔记已搬回', fs.existsSync(path.join(NOTES, '甲书', '00-目标卡片.md')))
check('u01 已清空/移除', !fs.existsSync(path.join(NOTES, 'u01', '甲书')))

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
if (!failed && !KEEP) fs.rmSync(TMP, { recursive: true, force: true })
process.exitCode = failed ? 1 : 0
