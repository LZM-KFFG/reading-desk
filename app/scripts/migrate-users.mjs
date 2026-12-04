#!/usr/bin/env node
// 单用户 → 多用户迁移（T01）
//
//   node scripts/migrate-users.mjs --dry-run          # 只读，打印计划（默认）
//   node scripts/migrate-users.mjs --apply --admin-user louis --admin-pass '至少十位的口令'
//   node scripts/migrate-users.mjs --rollback 20261024-153000
//
// 约定：
//   - dry-run 不打任何文件，不建表，不搬目录；数据库以 readOnly 打开。
//   - apply 会重建 books / categories 表，必须在「新版服务上线窗口」执行，执行前停服务与 frpc。
//   - 备份落在 app/data/backup/users-<ts>/（db 副本 + 笔记整目录 + manifest.json）。
//   - 迁移中途失败会自动回滚数据库与已搬目录。
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')
const DEFAULT_ROOT = path.resolve(APP_ROOT, '..')

const scryptAsync = promisify(scrypt)

// ---------- 参数 ----------
function parseArgs(argv) {
  const out = {
    mode: 'dry-run',
    root: process.env.READING_ROOT || DEFAULT_ROOT,
    db: process.env.READING_DB || path.join(APP_ROOT, 'data', 'db.sqlite'),
    notes: process.env.READING_NOTES || '',
    backup: process.env.READING_BACKUP || path.join(APP_ROOT, 'data', 'backup'),
    adminUser: process.env.ADMIN_USER || '',
    adminName: process.env.ADMIN_NAME || '',
    adminPass: process.env.ADMIN_PASSWORD || '',
    notesSlug: process.env.NOTES_SLUG || 'u01',
    rollbackTs: '',
    yes: false,
    skipNotesBackup: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--dry-run') out.mode = 'dry-run'
    else if (a === '--apply') out.mode = 'apply'
    else if (a === '--rollback') { out.mode = 'rollback'; out.rollbackTs = next() }
    else if (a === '--root') out.root = next()
    else if (a === '--db') out.db = next()
    else if (a === '--notes') out.notes = next()
    else if (a === '--backup') out.backup = next()
    else if (a === '--admin-user') out.adminUser = next()
    else if (a === '--admin-name') out.adminName = next()
    else if (a === '--admin-pass') out.adminPass = next()
    else if (a === '--notes-slug') out.notesSlug = next()
    else if (a === '--yes') out.yes = true
    else if (a === '--skip-notes-backup') out.skipNotesBackup = true
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0) }
    else { console.error(`未知参数：${a}`); printHelp(); process.exit(2) }
  }
  out.root = path.resolve(out.root)
  out.db = path.resolve(out.db)
  out.notes = out.notes ? path.resolve(out.notes) : path.join(out.root, '笔记')
  out.backup = path.resolve(out.backup)
  return out
}

function printHelp() {
  console.log(`用法：
  node scripts/migrate-users.mjs --dry-run
  node scripts/migrate-users.mjs --apply --admin-user <用户名> --admin-pass <口令> [--admin-name <显示名>] [--notes-slug u01] [--skip-notes-backup] --yes
  node scripts/migrate-users.mjs --rollback <时间戳>

环境变量：ADMIN_USER / ADMIN_PASSWORD / ADMIN_NAME / NOTES_SLUG / READING_ROOT / READING_DB / READING_NOTES
`)
}

const args = parseArgs(process.argv.slice(2))
const ROOT = args.root
const NOTES_ROOT = args.notes
const DB_PATH = args.db
const BACKUP_ROOT = args.backup

const log = (...a) => console.log(...a)
const warn = (...a) => console.warn('  ! ' + a.join(' '))

// ---------- 小工具 ----------
const ts = () => {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
const isInside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const toRel = abs => path.relative(ROOT, abs)
const cut = (s, n) => {
  let w = 0, out = ''
  for (const ch of String(s)) {
    const cw = ch.charCodeAt(0) > 255 ? 2 : 1
    if (w + cw > n - 1) return out + '…'
    out += ch
    w += cw
  }
  return out
}
const pad = (s, n) => {
  const str = String(s)
  const width = [...str].reduce((w, ch) => w + (ch.charCodeAt(0) > 255 ? 2 : 1), 0)
  return str + ' '.repeat(Math.max(0, n - width))
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}
function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name)
}
function count(db, table) {
  try { return db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c } catch { return null }
}

// ---------- 口令 ----------
function assertPassword(pass, username) {
  if (!pass || pass.length < 10) throw new Error('管理员口令至少 10 位')
  if (pass.toLowerCase() === String(username).toLowerCase()) throw new Error('口令不能与用户名相同')
}
async function hashPassword(pass) {
  const N = 32768, r = 8, p = 1
  const salt = randomBytes(16)
  const key = await scryptAsync(pass, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${Buffer.from(key).toString('base64')}`
}

// ---------- 预检（只读） ----------
function preflight(db, { forApply }) {
  const blockers = []
  const warnings = []
  const info = {
    counts: {
      books: count(db, 'books'),
      texts: count(db, 'texts'),
      annotations: count(db, 'annotations'),
      reviews: count(db, 'reviews'),
      categories: count(db, 'categories'),
    },
    books: [],
    orphanNotes: [],
    usersExists: tableExists(db, 'users'),
    legacySchema: false,
    userCount: 0,
    alreadyMigrated: false,
    cardsUnverified: 0,
  }

  if (tableExists(db, 'books_legacy')) blockers.push('检测到 books_legacy：上一次迁移未清理，请先回滚或人工处理')
  if (tableExists(db, 'users')) {
    info.userCount = count(db, 'users') || 0
    if (info.userCount > 0) info.alreadyMigrated = true
  }

  const cols = columns(db, 'books')
  info.legacySchema = cols.includes('status') || cols.includes('notes_dir')
  if (!info.legacySchema && cols.includes('retired_at')) blockers.push('books 已是新结构（含 retired_at），无需迁移')
  if (!cols.includes('notes_dir')) blockers.push('books.notes_dir 不存在，库结构与预期不符')

  const rows = db.prepare('SELECT * FROM books ORDER BY added_at').all()
  const seenTargets = new Map()

  for (const b of rows) {
    const item = {
      id: b.id,
      title: b.title,
      status: b.status || '未开读',
      file: b.file_path,
      fileOk: false,
      notesDir: b.notes_dir || '',
      notesExists: false,
      target: '',
      cardIdOk: null,
    }
    try { item.fileOk = fs.statSync(b.file_path).isFile() } catch { item.fileOk = false }
    if (!item.fileOk) warnings.push(`书源文件不存在：${cut(b.title, 24)}`)

    if (b.notes_dir) {
      const src = path.isAbsolute(b.notes_dir) ? b.notes_dir : path.join(ROOT, b.notes_dir)
      item.notesExists = fs.existsSync(src)
      if (!item.notesExists) warnings.push(`笔记目录不存在：${cut(b.title, 24)}`)
      if (path.isAbsolute(b.notes_dir) && !isInside(NOTES_ROOT, src)) {
        blockers.push(`笔记目录在 笔记/ 之外，需人工确认：${src}`)
      }
      const target = path.join(NOTES_ROOT, args.notesSlug, path.basename(src))
      item.target = toRel(target)
      if (fs.existsSync(target)) blockers.push(`目标目录已存在：${item.target}`)
      const prev = seenTargets.get(target)
      if (prev) blockers.push(`两本书指向同一目标目录：${cut(prev, 20)} / ${cut(b.title, 20)}`)
      seenTargets.set(target, b.title)

      const card = path.join(src, '00-目标卡片.md')
      if (fs.existsSync(card)) {
        try {
          const txt = fs.readFileSync(card, 'utf8')
          const m = /书库ID:\s*"?([^"\n]+)"?/.exec(txt)
          item.cardIdOk = !!m && m[1].trim() === b.id
          if (!item.cardIdOk) warnings.push(`目标卡片的书库ID 与书目不匹配：${cut(b.title, 24)}`)
        } catch {
          item.cardIdOk = null
          info.cardsUnverified++
        }
      } else {
        item.cardIdOk = false
        warnings.push(`缺少 00-目标卡片.md：${cut(b.title, 24)}`)
      }
    }
    info.books.push(item)
  }

  if (fs.existsSync(NOTES_ROOT)) {
    const used = new Set(rows.filter(b => b.notes_dir).map(b => path.basename(b.notes_dir)))
    info.orphanNotes = fs.readdirSync(NOTES_ROOT, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name !== args.notesSlug && !used.has(e.name))
      .map(e => e.name)
    if (info.orphanNotes.length) warnings.push(`笔记/ 下存在 ${info.orphanNotes.length} 个未被书目引用的目录（不会搬动）`)
  } else {
    blockers.push(`笔记目录不存在：${NOTES_ROOT}`)
  }

  if (forApply) {
    try { assertPassword(args.adminPass, args.adminUser) } catch (e) { blockers.push(e.message) }
    if (!args.adminUser) blockers.push('缺少 --admin-user')
    if (!/^[a-z0-9_-]{2,20}$/i.test(args.notesSlug)) blockers.push('--notes-slug 只允许字母数字下划线短横线，2~20 位')
    if (!args.yes) blockers.push('apply 需要显式加 --yes（会重建 books / categories 表）')
  }

  return { blockers, warnings, info }
}

// ---------- 打印计划 ----------
function printPlan(pf) {
  const { info } = pf
  log('')
  log('=== 用户系统迁移计划 ===')
  log(`项目根：${ROOT}`)
  log(`数据库：${DB_PATH}`)
  log(`笔记根：${NOTES_ROOT}`)
  log(`管理员：${args.adminUser || '(未指定)'}   笔记目录：笔记/${args.notesSlug}/`)
  log('')
  log(`数据量：books=${info.counts.books}  texts=${info.counts.texts}  annotations=${info.counts.annotations}  reviews=${info.counts.reviews}  categories=${info.counts.categories}`)
  log('')
  log(`${pad('#', 4)}${pad('书名', 30)}${pad('状态', 10)}${pad('笔记目录', 12)}${pad('书源', 8)}目标`)
  info.books.forEach((b, i) => {
    log(
      pad(i + 1, 4) +
      pad(cut(b.title, 28), 30) +
      pad(b.status, 10) +
      pad(b.notesExists ? '存在' : '缺失', 12) +
      pad(b.fileOk ? 'OK' : '缺失', 8) +
      (b.target ? cut(b.target, 44) : '(无，首次打开时创建)')
    )
  })
  log('')
  log('即将执行：')
  log(args.skipNotesBackup
    ? '  1) 备份 db.sqlite 到 app/data/backup/users-<时间戳>/（跳过大目录笔记备份，仅靠 manifest 可回滚搬迁）'
    : '  1) 备份 db.sqlite 与 笔记/ 到 app/data/backup/users-<时间戳>/')
  log(`  2) 新建 users / sessions / user_books / audit_log，写入管理员 ${args.adminUser || '(待指定)'}`)
  log('  3) 重建 books（去掉 status/position/coach/category_id/notes_dir，新增 retired_at）')
  log('  4) 重建 categories（唯一键改为 user_id + name），annotations/reviews 增加 user_id')
  log(`  5) 把每本书的笔记目录搬到 笔记/${args.notesSlug}/<书名>/，并更新 notes_dir`)
  log('  6) 校验行数、外键、目录与目标卡片后输出报告')
  log('')
  if (info.cardsUnverified) warn(`${info.cardsUnverified} 张目标卡片因权限无法读取，未校验书库ID（apply 时会在本机重试）`)
  if (pf.warnings.length) {
    log(`警告（${pf.warnings.length}）：`)
    pf.warnings.forEach(w => log('  - ' + w))
  } else {
    log('警告：无')
  }
  if (pf.blockers.length) {
    log('')
    log(`阻塞项（${pf.blockers.length}）：`)
    pf.blockers.forEach(b => log('  x ' + b))
  }
}

// ---------- 备份 ----------
function backup(db, stamp) {
  const dir = path.join(BACKUP_ROOT, `users-${stamp}`)
  fs.mkdirSync(dir, { recursive: true })
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 服务未运行时可能没有 WAL */ }
  fs.copyFileSync(DB_PATH, path.join(dir, 'db.sqlite'))
  for (const ext of ['-wal', '-shm']) {
    const f = DB_PATH + ext
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, 'db.sqlite' + ext))
  }
  const notesBackup = args.skipNotesBackup ? null : path.join(dir, 'notes')
  if (notesBackup) fs.cpSync(NOTES_ROOT, notesBackup, { recursive: true, force: true })
  const manifest = {
    version: 1,
    created_at: new Date().toISOString(),
    admin_user: args.adminUser,
    admin_name: args.adminName || args.adminUser,
    notes_slug: args.notesSlug,
    db_backup: path.join(dir, 'db.sqlite'),
    notes_backup: notesBackup,
    moves: [],
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { dir, manifest }
}

function saveManifest(dir, manifest) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
}

// ---------- 建表 / 迁移 SQL ----------
function migrateSchema(db, adminHash) {
  // 旧版服务误启动过时，可能留下空的 users / sessions / user_books / audit_log
  // （user_books 还引用着旧 books 表，会阻碍 books 重建）。空表先清掉，重建成正确结构。
  const hasUsers = tableExists(db, 'users')
  const hasShelf = tableExists(db, 'user_books')
  if (hasUsers && (count(db, 'users') || 0) === 0 && (!hasShelf || (count(db, 'user_books') || 0) === 0)) {
    db.exec(`
      DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS user_books;
      DROP TABLE IF EXISTS audit_log;
      DROP TABLE IF EXISTS users;
    `)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id            TEXT PRIMARY KEY,
      username      TEXT NOT NULL COLLATE NOCASE UNIQUE,
      display_name  TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('admin','member')),
      status        TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
      notes_slug    TEXT NOT NULL UNIQUE,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions(
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash   TEXT NOT NULL UNIQUE,
      created_at   TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at   TEXT NOT NULL,
      ip           TEXT,
      user_agent   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS audit_log(
      id TEXT PRIMARY KEY,
      actor_id TEXT,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      ip TEXT,
      created_at TEXT NOT NULL
    );
  `)

  const now = new Date().toISOString()
  const adminId = 'u_' + randomBytes(8).toString('hex')
  db.prepare(`INSERT INTO users(id,username,display_name,password_hash,role,status,notes_slug,created_at)
              VALUES(?,?,?,?, 'admin','active',?,?)`)
    .run(adminId, args.adminUser, args.adminName || args.adminUser, adminHash, args.notesSlug, now)

  const annCols = columns(db, 'annotations')
  if (!annCols.includes('user_id')) db.exec('ALTER TABLE annotations ADD COLUMN user_id TEXT REFERENCES users(id)')
  const revCols = columns(db, 'reviews')
  if (!revCols.includes('user_id')) db.exec('ALTER TABLE reviews ADD COLUMN user_id TEXT REFERENCES users(id)')

  // books → books_legacy → 新 books
  db.exec('ALTER TABLE books RENAME TO books_legacy')
  db.exec(`
    CREATE TABLE books(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT DEFAULT '',
      format TEXT NOT NULL,
      file_path TEXT NOT NULL,
      added_at TEXT NOT NULL,
      extracted INTEGER,
      retired_at TEXT
    )
  `)
  db.exec(`
    INSERT INTO books(id,title,author,format,file_path,added_at,extracted,retired_at)
    SELECT id,title,author,format,file_path,added_at,extracted,NULL FROM books_legacy
  `)

  db.exec(`
    CREATE TABLE user_books(
      user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      book_id        TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      status         TEXT NOT NULL DEFAULT '未开读',
      position       TEXT,
      coach          TEXT,
      category_id    TEXT,
      notes_dir      TEXT,
      added_at       TEXT NOT NULL,
      last_opened_at TEXT,
      removed_at     TEXT,
      PRIMARY KEY(user_id, book_id)
    );
    CREATE INDEX idx_user_books_book ON user_books(book_id);
  `)
  db.prepare(`
    INSERT INTO user_books(user_id,book_id,status,position,coach,category_id,notes_dir,added_at,last_opened_at,removed_at)
    SELECT ?,id,COALESCE(status,'未开读'),position,coach,category_id,notes_dir,added_at,last_opened_at,NULL
      FROM books_legacy
  `).run(adminId)

  // categories 重建：去掉全局 name UNIQUE，改为 (user_id, name)
  db.exec(`
    CREATE TABLE categories_new(
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    )
  `)
  db.prepare('INSERT INTO categories_new(id,user_id,name,created_at) SELECT id,?,name,created_at FROM categories').run(adminId)
  db.exec('DROP TABLE categories')
  db.exec('ALTER TABLE categories_new RENAME TO categories')

  db.prepare('UPDATE annotations SET user_id=? WHERE user_id IS NULL').run(adminId)
  db.prepare('UPDATE reviews SET user_id=? WHERE user_id IS NULL').run(adminId)

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ann_user_book ON annotations(user_id, book_id);
    CREATE INDEX IF NOT EXISTS idx_rev_user ON reviews(user_id, due_at);
    DROP TABLE books_legacy;
  `)

  return adminId
}

// ---------- 搬目录 ----------
function moveNotes(db, manifest, planDir) {
  const rows = db.prepare('SELECT book_id, notes_dir FROM user_books WHERE notes_dir IS NOT NULL').all()
  const slugRoot = path.join(NOTES_ROOT, args.notesSlug)
  fs.mkdirSync(slugRoot, { recursive: true })

  for (const r of rows) {
    const src = path.isAbsolute(r.notes_dir) ? r.notes_dir : path.join(ROOT, r.notes_dir)
    if (!fs.existsSync(src)) continue
    const target = path.join(slugRoot, path.basename(src))
    const entry = { book_id: r.book_id, from: src, to: target, status: 'planned' }
    manifest.moves.push(entry)
    saveManifest(planDir, manifest)

    if (fs.existsSync(target)) throw new Error(`目标目录已存在，停止搬运：${toRel(target)}`)
    fs.renameSync(src, target)
    entry.status = 'done'
    db.prepare('UPDATE user_books SET notes_dir=? WHERE user_id=? AND book_id=?')
      .run(toRel(target), manifest.admin_id, r.book_id)
    saveManifest(planDir, manifest)
  }
}

function unmoveNotes(manifest) {
  for (const m of [...manifest.moves].reverse()) {
    if (m.status !== 'done') continue
    if (!fs.existsSync(m.to)) continue
    if (fs.existsSync(m.from)) {
      warn(`回滚跳过（原路径已存在）：${toRel(m.from)}`)
      continue
    }
    fs.mkdirSync(path.dirname(m.from), { recursive: true })
    fs.renameSync(m.to, m.from)
  }
}

function restoreDb(backupDb) {
  for (const ext of ['', '-wal', '-shm']) {
    const f = DB_PATH + ext
    if (fs.existsSync(f)) fs.rmSync(f, { force: true })
  }
  fs.copyFileSync(backupDb, DB_PATH)
}

// ---------- 校验 ----------
function verify(db, before) {
  const after = {
    books: count(db, 'books'),
    texts: count(db, 'texts'),
    annotations: count(db, 'annotations'),
    reviews: count(db, 'reviews'),
    categories: count(db, 'categories'),
    userBooks: count(db, 'user_books'),
  }
  const problems = []
  for (const k of Object.keys(before)) {
    if (before[k] !== after[k]) problems.push(`${k}: ${before[k]} -> ${after[k]}`)
  }
  if (after.userBooks !== after.books) problems.push(`user_books=${after.userBooks} 与 books=${after.books} 不一致`)
  const fk = db.prepare('PRAGMA foreign_key_check').all()
  if (fk.length) problems.push(`外键检查失败 ${fk.length} 条`)
  const noUser = db.prepare('SELECT COUNT(*) c FROM annotations WHERE user_id IS NULL').get().c
  if (noUser) problems.push(`${noUser} 条标注没有 user_id`)
  return { after, problems }
}

// ---------- 主流程 ----------
async function runDryRun() {
  if (!fs.existsSync(DB_PATH)) throw new Error(`数据库不存在：${DB_PATH}`)
  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  try {
    const pf = preflight(db, { forApply: false })
    printPlan(pf)
    if (pf.info.alreadyMigrated) {
      log('')
      log(`本库已完成迁移（users=${pf.info.userCount}），dry-run 无动作。`)
      return
    }
    log('')
    log('DRY RUN：未写入任何文件、未修改数据库。')
    if (pf.blockers.length) process.exitCode = 1
  } finally { db.close() }
}

async function runApply() {
  if (!fs.existsSync(DB_PATH)) throw new Error(`数据库不存在：${DB_PATH}`)

  const probe = new DatabaseSync(DB_PATH, { readOnly: true })
  const pf = preflight(probe, { forApply: true })
  probe.close()
  printPlan(pf)
  if (pf.info.alreadyMigrated) {
    log('')
    log(`本库已完成迁移（users=${pf.info.userCount}），未执行任何写入。`)
    return
  }
  if (pf.blockers.length) {
    log('')
    log('存在阻塞项，未执行任何写入。')
    process.exit(1)
  }

  log('')
  log('停服务、停 frpc 后再继续；3 秒后开始...')
  await new Promise(r => setTimeout(r, 3000))

  const stamp = ts()
  const db = new DatabaseSync(DB_PATH)
  let backupInfo = null
  let adminId = null

  try {
    db.exec('PRAGMA busy_timeout = 5000')
    backupInfo = backup(db, stamp)
    log(`备份完成：${backupInfo.dir}`)

    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN IMMEDIATE')
    const hash = await hashPassword(args.adminPass)
    adminId = migrateSchema(db, hash)
    db.exec('COMMIT')
    db.exec('PRAGMA foreign_keys = ON')
    log(`账号已创建：${args.adminUser}（id=${adminId}）`)

    backupInfo.manifest.admin_id = adminId
    saveManifest(backupInfo.dir, backupInfo.manifest)
    moveNotes(db, backupInfo.manifest, backupInfo.dir)
    saveManifest(backupInfo.dir, backupInfo.manifest)
    log(`笔记目录已迁移：${backupInfo.manifest.moves.filter(m => m.status === 'done').length} 个`)

    const { after, problems } = verify(db, pf.info.counts)
    log('')
    log(`校验：books=${after.books} texts=${after.texts} annotations=${after.annotations} reviews=${after.reviews} categories=${after.categories} user_books=${after.userBooks}`)
    if (problems.length) throw new Error('校验失败：\n  - ' + problems.join('\n  - '))

    log('')
    log('迁移完成。下一步：')
    log('  1) 用新版服务启动，局域网登录验证管理员账号')
    log(`  2) 确认无误后启动 frpc；回滚命令：node scripts/migrate-users.mjs --rollback ${stamp}`)
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 事务可能已提交 */ }
    console.error('')
    console.error('迁移失败：' + e.message)
    if (backupInfo) {
      console.error('正在回滚...')
      try {
        try { db.close() } catch { /* 已关闭 */ }
        unmoveNotes(backupInfo.manifest)
        restoreDb(path.join(backupInfo.dir, 'db.sqlite'))
        console.error('已回滚到迁移前状态。备份保留在：' + backupInfo.dir)
      } catch (re) {
        console.error('回滚失败，请手工恢复：' + backupInfo.dir)
        console.error(re.message)
      }
    }
    process.exitCode = 1
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

async function runRollback() {
  const dirName = args.rollbackTs.startsWith('users-') ? args.rollbackTs : `users-${args.rollbackTs}`
  const dir = path.join(BACKUP_ROOT, dirName)
  const manifestPath = path.join(dir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`找不到备份清单：${manifestPath}`)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  log(`回滚到 ${manifest.created_at}（管理员 ${manifest.admin_user}）`)
  unmoveNotes(manifest)
  restoreDb(path.join(dir, 'db.sqlite'))
  log('已还原数据库与笔记目录。请用旧版服务启动确认。')
}

try {
  if (args.mode === 'dry-run') await runDryRun()
  else if (args.mode === 'apply') await runApply()
  else await runRollback()
} catch (e) {
  console.error('错误：' + e.message)
  process.exitCode = 1
}
