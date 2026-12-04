// 数据访问层：所有带用户归属的查询收口在这里。
// 约定：路由层不得直接写 SQL 访问 books / user_books / annotations / categories / reviews。
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const SCHEMA = `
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
CREATE TABLE IF NOT EXISTS books(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT DEFAULT '',
  format TEXT NOT NULL,
  file_path TEXT NOT NULL,
  added_at TEXT NOT NULL,
  extracted INTEGER,
  retired_at TEXT
);
CREATE TABLE IF NOT EXISTS user_books(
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
CREATE INDEX IF NOT EXISTS idx_user_books_book ON user_books(book_id);
CREATE TABLE IF NOT EXISTS texts(
  book_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  kind TEXT NOT NULL,
  pages INTEGER
);
CREATE TABLE IF NOT EXISTS annotations(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  element TEXT DEFAULT NULL,
  color TEXT DEFAULT NULL,
  anchor_type TEXT NOT NULL,
  anchor_value TEXT NOT NULL,
  quote TEXT DEFAULT '',
  note TEXT DEFAULT '',
  chapter TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ann_user_book ON annotations(user_id, book_id);
CREATE TABLE IF NOT EXISTS reviews(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  due_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rev_user ON reviews(user_id, due_at);
CREATE TABLE IF NOT EXISTS categories(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, name)
);
CREATE TABLE IF NOT EXISTS audit_log(
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
`

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')

  // 旧库保护：必须在建索引之前判断，否则 annotations.user_id 不存在会先报 SQL 错误
  const hasBooks = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='books'").get()
  if (hasBooks) {
    const cols = db.prepare('PRAGMA table_info(books)').all().map(r => r.name)
    const annCols = db.prepare('PRAGMA table_info(annotations)').all().map(r => r.name)
    if (cols.includes('status') || !cols.includes('retired_at') || !annCols.includes('user_id')) {
      db.close()
      throw new Error(
        '数据库仍是单用户结构。请先停服务与 frpc，执行：node scripts/migrate-users.mjs --apply --admin-user <用户名> --admin-pass <口令> --yes'
      )
    }
  }

  db.exec(SCHEMA)
  return db
}

const toBook = r => r && ({ ...r, position: r.position ? safeJson(r.position) : null })
const toAnn = r => r && ({ ...r, anchor_value: safeJson(r.anchor_value) })
const safeJson = s => { try { return JSON.parse(s) } catch { return s } }
const now = () => new Date().toISOString()

export function createRepo(db) {
  const USER_BOOK_SELECT = `
    SELECT b.id,b.title,b.author,b.format,b.file_path,b.added_at,b.extracted,b.retired_at,
           COALESCE(ub.status,'未开读') AS status,
           ub.position, ub.coach, ub.category_id, ub.notes_dir,
           COALESCE(ub.added_at,b.added_at) AS added_at,
           ub.last_opened_at, ub.removed_at
      FROM books b
      LEFT JOIN user_books ub ON ub.book_id=b.id AND ub.user_id=?`

  const repo = {
    db,

    // ---------- 用户 ----------
    listUsers() {
      return db.prepare(`
        SELECT u.id,u.username,u.display_name,u.role,u.status,u.notes_slug,u.created_at,u.last_login_at,
               (SELECT COUNT(*) FROM user_books ub WHERE ub.user_id=u.id AND ub.removed_at IS NULL) AS book_count
          FROM users u ORDER BY u.created_at`).all()
    },
    getUserById(id) { return db.prepare('SELECT * FROM users WHERE id=?').get(id) },
    getUserByName(username) { return db.prepare('SELECT * FROM users WHERE username=?').get(username) },
    countUsers() { return db.prepare('SELECT COUNT(*) c FROM users').get().c },
    countActiveAdmins() { return db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active'").get().c },
    createUser({ id, username, displayName, passwordHash, role = 'member', notesSlug, mustChange = 0 }) {
      const uid = id || randomUUID()
      db.prepare(`INSERT INTO users(id,username,display_name,password_hash,role,status,notes_slug,must_change_password,created_at)
                  VALUES(?,?,?,?,?,'active',?,?,?)`)
        .run(uid, username, displayName || username, passwordHash, role, notesSlug, mustChange ? 1 : 0, now())
      return repo.getUserById(uid)
    },
    updateUser(id, patch) {
      const allowed = ['display_name', 'role', 'status', 'must_change_password', 'last_login_at']
      const sets = [], vals = []
      for (const k of allowed) if (k in patch) { sets.push(`${k}=?`); vals.push(patch[k]) }
      if (sets.length) db.prepare(`UPDATE users SET ${sets.join(',')} WHERE id=?`).run(...vals, id)
      return repo.getUserById(id)
    },
    setPassword(id, hash, { mustChange = 0 } = {}) {
      db.prepare('UPDATE users SET password_hash=?, must_change_password=? WHERE id=?').run(hash, mustChange ? 1 : 0, id)
    },
    touchLogin(id) { db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), id) },

    // ---------- 会话 ----------
    createSession({ id, userId, tokenHash, expiresAt, ip, userAgent }) {
      db.prepare(`INSERT INTO sessions(id,user_id,token_hash,created_at,last_seen_at,expires_at,ip,user_agent)
                  VALUES(?,?,?,?,?,?,?,?)`)
        .run(id, userId, tokenHash, now(), now(), expiresAt, ip || null, userAgent || null)
    },
    getSessionByHash(hash) {
      return db.prepare(`
        SELECT s.id AS session_id, s.user_id, s.expires_at, s.last_seen_at,
               u.username, u.display_name, u.role, u.status, u.notes_slug, u.must_change_password
          FROM sessions s JOIN users u ON u.id=s.user_id
         WHERE s.token_hash=?`).get(hash)
    },
    touchSession(id, expiresAt) {
      db.prepare('UPDATE sessions SET last_seen_at=?, expires_at=? WHERE id=?').run(now(), expiresAt, id)
    },
    deleteSession(id) { db.prepare('DELETE FROM sessions WHERE id=?').run(id) },
    deleteSessionByHash(hash) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash) },
    deleteUserSessions(userId, exceptId) {
      if (exceptId) db.prepare('DELETE FROM sessions WHERE user_id=? AND id!=?').run(userId, exceptId)
      else db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId)
    },
    purgeExpiredSessions() { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()) },

    // ---------- 书目（共享） ----------
    getAsset(id) { return db.prepare('SELECT * FROM books WHERE id=?').get(id) },
    findAssetByPath(filePath) { return db.prepare('SELECT * FROM books WHERE file_path=?').get(filePath) },
    listAssets({ includeRetired = false } = {}) {
      return db.prepare(`SELECT * FROM books ${includeRetired ? '' : 'WHERE retired_at IS NULL'} ORDER BY added_at DESC`).all()
    },
    addAsset({ id, title, author, format, filePath, addedAt }) {
      db.prepare('INSERT INTO books(id,title,author,format,file_path,added_at) VALUES(?,?,?,?,?,?)')
        .run(id, title, author || '', format, filePath, addedAt || now())
      return repo.getAsset(id)
    },
    updateAsset(id, patch) {
      const allowed = ['title', 'author', 'file_path', 'extracted']
      const sets = [], vals = []
      for (const k of allowed) if (k in patch) { sets.push(`${k}=?`); vals.push(patch[k]) }
      if (sets.length) db.prepare(`UPDATE books SET ${sets.join(',')} WHERE id=?`).run(...vals, id)
      return repo.getAsset(id)
    },
    retireAsset(id, retired) {
      db.prepare('UPDATE books SET retired_at=? WHERE id=?').run(retired ? now() : null, id)
      return repo.getAsset(id)
    },
    retireAssetsUnder(dirPrefix) {
      const rows = db.prepare('SELECT id,file_path,retired_at FROM books').all()
      let n = 0
      for (const r of rows) {
        if (r.retired_at) continue
        if (r.file_path === dirPrefix || r.file_path.startsWith(dirPrefix + path.sep)) {
          db.prepare('UPDATE books SET retired_at=? WHERE id=?').run(now(), r.id)
          n++
        }
      }
      return n
    },

    // ---------- 用户书架（覆盖层） ----------
    listUserBooks(userId, { includeRemoved = false, includeRetired = false } = {}) {
      const where = ['1=1']
      if (!includeRemoved) where.push('ub.removed_at IS NULL')
      if (!includeRetired) where.push('b.retired_at IS NULL')
      return db.prepare(`${USER_BOOK_SELECT} WHERE ${where.join(' AND ')} ORDER BY b.added_at DESC`)
        .all(userId).map(toBook)
    },
    bookForUser(userId, bookId, { includeRemoved = false } = {}) {
      const extra = includeRemoved ? '' : ' AND ub.removed_at IS NULL'
      return toBook(db.prepare(`${USER_BOOK_SELECT} WHERE b.id=? AND b.retired_at IS NULL${extra}`).get(userId, bookId))
    },
    ensureUserBook(userId, bookId) {
      db.prepare(`INSERT INTO user_books(user_id,book_id,added_at) VALUES(?,?,?)
                  ON CONFLICT(user_id,book_id) DO NOTHING`).run(userId, bookId, now())
    },
    updateUserBook(userId, bookId, patch) {
      const allowed = ['status', 'position', 'coach', 'category_id', 'notes_dir', 'last_opened_at', 'removed_at']
      const sets = [], vals = []
      for (const k of allowed) if (k in patch) {
        let v = patch[k]
        if ((k === 'position' || k === 'coach') && v != null && typeof v !== 'string') v = JSON.stringify(v)
        sets.push(`${k}=?`); vals.push(v)
      }
      if (!sets.length) return
      repo.ensureUserBook(userId, bookId)
      db.prepare(`UPDATE user_books SET ${sets.join(',')} WHERE user_id=? AND book_id=?`).run(...vals, userId, bookId)
    },
    removeFromShelf(userId, bookId) { repo.updateUserBook(userId, bookId, { removed_at: now() }) },
    restoreToShelf(userId, bookId) { repo.updateUserBook(userId, bookId, { removed_at: null }) },
    countShelfBooks(userId) {
      return db.prepare('SELECT COUNT(*) c FROM user_books ub JOIN books b ON b.id=ub.book_id WHERE ub.user_id=? AND ub.removed_at IS NULL AND b.retired_at IS NULL').get(userId).c
    },

    // ---------- 分类（每用户） ----------
    listCategories(userId) { return db.prepare('SELECT * FROM categories WHERE user_id=? ORDER BY created_at').all(userId) },
    getCategory(userId, id) { return db.prepare('SELECT * FROM categories WHERE id=? AND user_id=?').get(id, userId) },
    findCategoryByName(userId, name) { return db.prepare('SELECT * FROM categories WHERE user_id=? AND name=?').get(userId, name) },
    createCategory(userId, name) {
      const id = randomUUID()
      db.prepare('INSERT INTO categories(id,user_id,name,created_at) VALUES(?,?,?,?)').run(id, userId, name, now())
      return repo.getCategory(userId, id)
    },
    renameCategory(userId, id, name) {
      db.prepare('UPDATE categories SET name=? WHERE id=? AND user_id=?').run(name, id, userId)
      return repo.getCategory(userId, id)
    },
    deleteCategory(userId, id) {
      db.prepare('UPDATE user_books SET category_id=NULL WHERE user_id=? AND category_id=?').run(userId, id)
      db.prepare('DELETE FROM categories WHERE id=? AND user_id=?').run(id, userId)
    },

    // ---------- 标注（每用户） ----------
    listAnnotations(userId, bookId) {
      return db.prepare('SELECT * FROM annotations WHERE user_id=? AND book_id=? ORDER BY created_at')
        .all(userId, bookId).map(toAnn)
    },
    getAnnotation(userId, id) {
      return toAnn(db.prepare('SELECT * FROM annotations WHERE id=? AND user_id=?').get(id, userId))
    },
    createAnnotation(userId, bookId, a) {
      const id = randomUUID()
      db.prepare(`INSERT INTO annotations(id,user_id,book_id,kind,element,color,anchor_type,anchor_value,quote,note,chapter,created_at)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, userId, bookId, a.kind, a.element ?? null, a.color ?? null, a.anchor_type,
          JSON.stringify(a.anchor_value), a.quote ?? '', a.note ?? '', a.chapter ?? '', now())
      return repo.getAnnotation(userId, id)
    },
    updateAnnotation(userId, id, patch) {
      const sets = [], vals = []
      if (patch.note !== undefined) { sets.push('note=?'); vals.push(String(patch.note)) }
      if (patch.element !== undefined) { sets.push('element=?'); vals.push(patch.element) }
      if (sets.length) db.prepare(`UPDATE annotations SET ${sets.join(',')} WHERE id=? AND user_id=?`).run(...vals, id, userId)
      return repo.getAnnotation(userId, id)
    },
    deleteAnnotation(userId, id) {
      const row = repo.getAnnotation(userId, id)
      db.prepare('DELETE FROM annotations WHERE id=? AND user_id=?').run(id, userId)
      return row
    },
    annotationCounts(userId) {
      return db.prepare(`SELECT book_id, COUNT(*) n FROM annotations WHERE user_id=? AND kind!='bookmark' GROUP BY book_id`).all(userId)
    },

    // ---------- 复习（每用户） ----------
    listReviews(userId) {
      return db.prepare(`
        SELECT r.id,r.book_id,r.round,r.due_at,r.done_at,b.title,
               COALESCE(ub.status,'未开读') AS status
          FROM reviews r
          JOIN books b ON b.id=r.book_id
          LEFT JOIN user_books ub ON ub.book_id=r.book_id AND ub.user_id=?
         WHERE r.user_id=? AND b.retired_at IS NULL
         ORDER BY r.due_at`).all(userId, userId)
    },
    getReview(userId, id) { return db.prepare('SELECT * FROM reviews WHERE id=? AND user_id=?').get(id, userId) },
    hasReviews(userId, bookId) {
      return !!db.prepare('SELECT 1 FROM reviews WHERE user_id=? AND book_id=? LIMIT 1').get(userId, bookId)
    },
    addReview(userId, bookId, round, dueAt) {
      db.prepare('INSERT INTO reviews(id,user_id,book_id,round,due_at) VALUES(?,?,?,?,?)')
        .run(randomUUID(), userId, bookId, round, dueAt)
    },
    markReviewDone(userId, id) {
      db.prepare('UPDATE reviews SET done_at=? WHERE id=? AND user_id=?').run(now(), id, userId)
    },

    // ---------- 全文 ----------
    getText(bookId) { return db.prepare('SELECT content,kind,pages FROM texts WHERE book_id=?').get(bookId) },
    saveText(bookId, content, kind) {
      db.prepare(`INSERT INTO texts(book_id,content,kind,pages) VALUES(?,?,?,NULL)
                  ON CONFLICT(book_id) DO UPDATE SET content=excluded.content, kind=excluded.kind`)
        .run(bookId, content, kind)
    },

    // ---------- 体系视图 ----------
    sysForUser(userId) {
      const books = repo.listUserBooks(userId)
      const concepts = db.prepare(`
        SELECT a.id,a.book_id,a.quote,a.note,a.chapter,a.created_at,b.title AS bookTitle
          FROM annotations a JOIN books b ON b.id=a.book_id
         WHERE a.user_id=? AND a.element='核心概念' AND b.retired_at IS NULL
         ORDER BY a.created_at`).all(userId)
      const counts = Object.fromEntries(repo.annotationCounts(userId).map(r => [r.book_id, r.n]))
      return {
        books: books.map(b => ({ ...b, conceptCount: concepts.filter(c => c.book_id === b.id).length, markCount: counts[b.id] ?? 0 })),
        concepts,
        totalMarks: books.reduce((s, b) => s + (counts[b.id] ?? 0), 0),
      }
    },

    // ---------- 审计 ----------
    audit(actorId, action, target, detail, ip) {
      db.prepare('INSERT INTO audit_log(id,actor_id,action,target,detail,ip,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), actorId || null, action, target || null, detail || null, ip || null, now())
    },
  }
  return repo
}
