import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import multipart from '@fastify/multipart'
import { unzipSync } from 'fflate'
import { createReadStream, existsSync, readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { exec as cpExec, spawn } from 'node:child_process'
import os from 'node:os'
import { createNoteStore } from './noteStore.js'
import { loadLlmConfig, chat, buildCoachSystemPrompt, buildAskMessages } from './llm.js'
import { openDb, createRepo } from './db.js'
import {
  registerAuthRoutes, authHook, securityHeaders, isLanHost, requireAdmin,
} from './auth.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')          // app/
const PROJECT_ROOT = path.resolve(process.env.READING_ROOT || path.resolve(APP_ROOT, '..'))
const BOOKS_DIR = path.join(PROJECT_ROOT, '书')
const NOTES_DIR = path.resolve(process.env.READING_NOTES || path.join(PROJECT_ROOT, '笔记'))   // 每本书的笔记文件夹（00-04）
const DATA_DIR = path.resolve(process.env.READING_DATA_DIR || path.join(APP_ROOT, 'data'))
const COVERS_DIR = path.join(DATA_DIR, 'covers')
const DIST_DIR = path.join(APP_ROOT, 'dist')
const PORT = Number(process.env.PORT || 6161)

const SUPPORTED = new Set(['.epub', '.mobi', '.azw', '.azw3', '.pdf', '.fb2', '.txt'])

// ---------- 书源路径解析 ----------
// 数据库里存的是绝对路径，换了机器（Windows 的 D:\projects\reading\书\x.epub 搬到 Linux）
// 就全失效，表现为打开书籍 404。这里按「书/ 之后的相对部分」重挂到当前书库根，
// 再不行就按文件名在书库里找回，避免迁移一次就要改一次数据库。
let bookFileIndex = null
function bookFileByName(name) {
  if (!bookFileIndex) {
    const map = new Map()
    const walk = dir => {
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else if (!map.has(e.name)) map.set(e.name, p)
      }
    }
    walk(BOOKS_DIR)
    bookFileIndex = map
  }
  return bookFileIndex.get(name)
}

function resolveBookFile(filePath) {
  if (!filePath) return filePath
  const raw = String(filePath)
  if (existsSync(raw)) return raw
  const norm = raw.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/书/')
  if (idx >= 0) {
    const cand = path.join(BOOKS_DIR, norm.slice(idx + 3))
    if (existsSync(cand)) return cand
  }
  const byName = bookFileByName(path.basename(norm))
  if (byName && existsSync(byName)) return byName
  return raw
}

const MIME = {
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.mobi': 'application/x-mobipocket-ebook',
  '.azw': 'application/x-mobipocket-ebook',
  '.azw3': 'application/x-mobipocket-ebook',
  '.fb2': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
}

// ---------- storage ----------
await fs.mkdir(DATA_DIR, { recursive: true })
await fs.mkdir(COVERS_DIR, { recursive: true })
await fs.mkdir(NOTES_DIR, { recursive: true })

const db = openDb(path.join(DATA_DIR, 'db.sqlite'))
const repo = createRepo(db)
const TRUST_PROXY = process.env.TRUST_PROXY === '1'
const config = {
  sessionDays: Number(process.env.SESSION_DAYS || 30),
  secureMode: process.env.COOKIE_SECURE || 'auto',
  httpsHosts: new Set(String(process.env.HTTPS_HOSTS || '').split(',')
    .map(s => s.trim().toLowerCase()).filter(Boolean)),
  allowedOrigins: String(process.env.ALLOWED_ORIGINS || '').split(',')
    .map(s => s.trim()).filter(Boolean),
  trustProxy: TRUST_PROXY,
}
repo.purgeExpiredSessions()
setInterval(() => repo.purgeExpiredSessions(), 3600e3).unref()

// ---------- 封面提取（EPUB 解包 / FB2 内嵌图），落盘缓存 ----------
const IMG_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
}
const attr = (tag, name) => new RegExp(`${name}=["']([^"']+)["']`).exec(tag)?.[1]

async function readEpubCover(filePath) {
  const buf = new Uint8Array(await fs.readFile(filePath))
  const zip = unzipSync(buf)
  const dec = new TextDecoder()
  const readZip = name => { const hit = zip[name] ?? zip[name.replace(/^\//, '')]; return hit ? dec.decode(hit) : '' }
  const container = readZip('META-INF/container.xml')
  const opfPathM = /full-path=["']([^"']+)["']/.exec(container)
  if (!opfPathM) throw new Error('container.xml 无 rootfile')
  const opfPath = decodeURIComponent(opfPathM[1])
  const opf = readZip(opfPath)
  if (!opf) throw new Error('OPF 缺失')
  const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const images = new Map()
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const tag = m[0]
    const type = attr(tag, 'media-type')
    if (!type?.startsWith('image/')) continue
    const id = attr(tag, 'id')
    const href = attr(tag, 'href')
    if (id && href) images.set(id, { href, type })
  }
  let picked = null
  const propTag = [...opf.matchAll(/<item\b[^>]*>/g)].map(m => m[0])
    .find(t => /properties=["'][^"']*cover-image/.test(t))
  if (propTag) picked = images.get(attr(propTag, 'id'))
  if (!picked) {
    const metaM = /<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["']/.exec(opf)
      ?? /<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']cover["']/.exec(opf)
    if (metaM) picked = images.get(metaM[1])
  }
  if (!picked) for (const v of images.values()) if (/cover/i.test(v.href)) { picked = v; break }
  if (!picked && images.size) picked = images.values().next().value
  if (!picked) throw new Error('manifest 无图片')
  const key = dir + decodeURIComponent(picked.href)
  const data = zip[key] ?? zip[key.replace(/^\//, '')]
  if (!data) throw new Error('封面文件缺失')
  return { data: Buffer.from(data), type: picked.type }
}

async function readFb2Cover(filePath) {
  const xml = await fs.readFile(filePath, 'utf8')
  const bins = [...xml.matchAll(/<binary\b([^>]*)>([\s\S]*?)<\/binary>/gi)]
    .map(m => ({ attrs: m[1], body: m[2].replace(/\s+/g, '') }))
    .filter(b => /image\//.test(b.attrs) && b.body)
  const pick = bins.find(b => /id=["'][^"']*cover/i.test(b.attrs)) ?? bins[0]
  if (!pick) throw new Error('FB2 无内嵌图片')
  const type = /content-type=["']([^"']+)["']/i.exec(pick.attrs)?.[1] ?? 'image/jpeg'
  return { data: Buffer.from(pick.body, 'base64'), type }
}

// PDF 封面：poppler pdftoppm 渲染首页（便携版在 app/tools/poppler，勿用客户端整书拉取——
// 浏览器下载管理器会按 application/pdf MIME 拦截弹出下载框）
const PDFTOPPM = await (async () => {
  const bundled = path.join(APP_ROOT, 'tools', 'poppler', 'Library', 'bin',
    process.platform === 'win32' ? 'pdftoppm.exe' : 'pdftoppm')
  if (await fs.stat(bundled).then(() => true, () => false)) return bundled
  return 'pdftoppm'
})()

async function readPdfCover(filePath) {
  const tmp = path.join(COVERS_DIR, 'tmp-' + randomUUID())
  await fs.mkdir(tmp, { recursive: true })
  try {
    await execp(PDFTOPPM, ['-f', '1', '-l', '1', '-jpeg', '-scale-to', '360', '-singlefile', filePath, path.join(tmp, 'cover')])
    return { data: await fs.readFile(path.join(tmp, 'cover.jpg')), type: 'image/jpeg' }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

// MOBI/AZW 封面：PDB 记录表 → MOBI 头 → EXTH 201/202（封面记录号，相对 rec0+108 的
// resourceStart 首图片记录），图片数据按记录边界截取。解析失败回 404，由前端 foliate 兜底。
function readMobiCoverData(buf) {
  const nRec = buf.readUInt16BE(76)
  const off = i => buf.readUInt32BE(78 + i * 8)
  const rec0 = off(0)
  if (buf.toString('ascii', rec0 + 16, rec0 + 20) !== 'MOBI') throw new Error('not mobi')
  const resourceStart = buf.readUInt32BE(rec0 + 108)
  if (!resourceStart || resourceStart >= nRec) throw new Error('无资源区')
  let p = rec0 + 16 + buf.readUInt32BE(rec0 + 20)
  if (buf.toString('ascii', p, p + 4) !== 'EXTH') throw new Error('EXTH 头缺失')
  const count = buf.readUInt32BE(p + 8)
  let coverRec = -1
  for (let i = 0, q = p + 12; i < count; i++, q += buf.readUInt32BE(q + 4)) {
    const type = buf.readUInt32BE(q)
    if (type === 201 || (coverRec < 0 && type === 202)) coverRec = buf.readUInt32BE(q + 8)
    if (type === 201) break
  }
  if (coverRec < 0 || coverRec === 0xffffffff) throw new Error('EXTH 无封面记录')
  const start = off(resourceStart + coverRec)
  const end = resourceStart + coverRec + 1 < nRec ? off(resourceStart + coverRec + 1) : buf.length
  const img = buf.subarray(start, end)
  if (img[0] === 0xff && img[1] === 0xd8) return { data: Buffer.from(img), type: 'image/jpeg' }
  if (img[0] === 0x89 && img[1] === 0x50) return { data: Buffer.from(img), type: 'image/png' }
  if (img[0] === 0x47 && img[1] === 0x49 && img[2] === 0x46) return { data: Buffer.from(img), type: 'image/gif' }
  throw new Error('封面记录不是图片')
}

// ---------- helpers ----------
function cleanTitle(filename) {
  let t = filename.replace(/\.[a-z0-9]+$/i, '')
  t = t.split(/\s+=\s+/)[0]                                  // “思考, 快与慢 = Thinking...”
  t = t.replace(/\s*[（(]((z-library|1lib|z-lib)[^）)]*)?[）)]?\s*$/gi, '')
  t = t.replace(/\s*[（(][^（）()]*(z-library|1lib|z-lib)[^（）()]*[）)]/gi, '')
  t = t.replace(/\s*[(（]([^()（）]{1,12})[)）]\s*$/, '')      // 去掉尾部 (作者)
  return t.trim() || filename
}
function guessAuthor(filename) {
  const m = filename.replace(/\.[a-z0-9]+$/i, '').match(/[（(]([^()（）]{1,12})[)）]/)
  return m && !/z-lib|1lib/i.test(m[1]) ? m[1].trim() : ''
}
async function addBook(filePath) {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('not a file')
  const ext = path.extname(filePath).toLowerCase()
  if (!SUPPORTED.has(ext)) throw new Error(`unsupported format: ${ext}`)
  const filename = path.basename(filePath)
  const id = randomUUID()
  repo.addAsset({
    id, title: cleanTitle(filename), author: guessAuthor(filename),
    format: ext.slice(1), filePath,
  })
  void ingestBookText(id)
  return repo.getAsset(id)
}
const getUserBook = (userId, id) => repo.bookForUser(userId, id)
const safeName = name => path.basename(name) // 拒绝路径穿越

// ---------- 书/ 文件夹管理（物理目录） ----------
const httpError = (code, msg) => Object.assign(new Error(msg), { statusCode: code })
// 把「书/ 内的相对路径」解析成绝对路径，拒绝 .. 与越界（穿越）访问
const resolveInBooks = rel => {
  const norm = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!norm || norm === '.') return BOOKS_DIR
  if (norm.split('/').some(seg => !seg || seg === '.' || seg === '..'))
    throw httpError(400, '非法路径')
  const abs = path.resolve(BOOKS_DIR, norm)
  if (abs !== BOOKS_DIR && !abs.startsWith(BOOKS_DIR + path.sep))
    throw httpError(400, '非法路径')
  return abs
}

async function walkBooks(dir, rel = '', depth = 0) {
  const folders = [], files = []
  if (depth > 4) return { folders, files }
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.')) continue
    const childRel = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      folders.push({ name: e.name, rel: childRel })
      const sub = await walkBooks(path.join(dir, e.name), childRel, depth + 1)
      folders.push(...sub.folders)
      files.push(...sub.files)
    } else if (e.isFile() && SUPPORTED.has(path.extname(e.name).toLowerCase())) {
      const abs = path.join(dir, e.name)
      const asset = repo.findAssetByPath(abs)
      files.push({
        fileName: childRel, name: e.name, folder: rel,
        size: (await fs.stat(abs)).size,
        registered: !!asset && !asset.retired_at,
      })
    }
  }
  return { folders, files }
}

// v1 不提供物理删除。保留封面清理函数供管理员手工维护使用，路由不再调用。
async function removeBookCovers(id) {
  for (const f of await fs.readdir(COVERS_DIR).catch(() => []))
    if (f.startsWith(id + '.')) await fs.rm(path.join(COVERS_DIR, f), { force: true }).catch(() => {})
}

// ---------- 笔记文件夹同步（note-store，按用户绑定） ----------
const notesFor = user => createNoteStore({
  PROJECT_ROOT,
  NOTES_ROOT: NOTES_DIR,
  user,
  getBook: id => repo.bookForUser(user.id, id),
  listAnnotations: id => repo.listAnnotations(user.id, id),
  updateBookNotesDir: (id, rel) => repo.updateUserBook(user.id, id, { notes_dir: rel }),
})
const syncNotes = (user, bookId) =>
  notesFor(user).syncBookNotes(bookId).catch(err => console.error('[notes] sync failed:', err))

// ---------- 指导层（coach 状态机 + LLM 追问） ----------
const STAGES = ['未开读', '速读期', '精读期', '输出期', '已速读']
const defaultCoach = { stage: '未开读', checklist: [false, false, false, false, false, false, false], motivationDone: false }
function getCoach(book) {
  try { return { ...defaultCoach, ...JSON.parse(book.coach || '{}') } } catch { return { ...defaultCoach } }
}
const llmConfig = await loadLlmConfig(DATA_DIR)

// ---------- 入库全文提取（全书检索/问答的地基） ----------
const EXTRACT_SCRIPT = path.join(os.homedir(), '.agents', 'skills', 'book-to-skill', 'scripts', 'extract.py')
const execp = (cmd, args) => new Promise((resolve, reject) => {
  // spawn 数组参数不经 shell：避免 cmd.exe 对中文/全角字符文件名的编码与引号问题
  const child = spawn(cmd, args, { windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  child.on('error', reject)
  child.on('close', code => {
    if (code !== 0 && !stdout.trim()) reject(new Error(`exit ${code}: ${stderr.slice(0, 300)}`))
    else resolve({ stdout, stderr })
  })
})

/** 去掉标签取纯文本：给没有 python 提取脚本的环境（比如服务器）兜底用 */
function htmlToText(html) {
  return String(html)
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 没有 python3 / extract.py 时，用自带的 EPUB 解包能力提取全文 */
async function extractEpubTextLocal(book) {
  const data = await loadEpub(book)
  const parts = []
  for (const ch of data.chapters) {
    try {
      const text = htmlToText(chapterHtml(book.id, data, ch.href))
      if (text) parts.push(text)
    } catch { /* 单章失败不影响整本 */ }
  }
  if (!parts.length) throw new Error('EPUB 内没有可提取的正文')
  return parts.join('\n\n')
}

async function extractBookText(book) {
  book = { ...book, file_path: resolveBookFile(book.file_path) }
  if (book.format === 'pdf') {
    const { stdout } = await execp('pdftotext', ['-enc', 'UTF-8', book.file_path, '-'])
    return { content: stdout, kind: 'pdf' }
  }
  // READING_NO_PYTHON=1：强制走内置提取（服务器上没有 book-to-skill 时用）
  const usePython = !process.env.READING_NO_PYTHON
    && await fs.stat(EXTRACT_SCRIPT).then(() => true, () => false)
  if (!usePython) {
    if (book.format === 'epub') return { content: await extractEpubTextLocal(book), kind: 'epub' }
    throw new Error('没有可用的全文提取器（缺 python3 / extract.py）')
  }
  const { stdout } = await execp('python3', [EXTRACT_SCRIPT, book.file_path, '--mode', 'text', '--install-missing', 'no'])
  const m = /Workdir -> (.+)/.exec(stdout)
  if (!m) throw new Error('extract.py 未输出工作目录')
  const dir = m[1].trim()
  try {
    const content = await fs.readFile(path.join(dir, 'full_text.txt'), 'utf8')
    return { content, kind: book.format }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function ingestBookText(bookId) {
  const book = repo.getAsset(bookId)
  if (!book) return
  try {
    const { content, kind } = await extractBookText(book)
    if (!content.trim()) throw new Error('提取结果为空')
    repo.saveText(bookId, content, kind)
    repo.updateAsset(bookId, { extracted: 1 })
    console.log(`[ingest] ${book.title} 全文已索引（${content.length} 字符）`)
  } catch (e) {
    repo.updateAsset(bookId, { extracted: -1 })
    console.error(`[ingest] ${book.title} 提取失败:`, e.message)
  }
}

// ---------- 全文检索（中文 2-gram LIKE，本地规模够用且对中文友好） ----------
function extractTerms(q) {
  const terms = new Set()
  for (const seg of String(q).split(/[\s，。？！、；：""''（）【】\[\]{},.?!;:*"'()\-—…·]+/u)) {
    if (!seg) continue
    if (/^[\u4e00-\u9fff]+$/.test(seg)) {
      if (seg.length <= 3) terms.add(seg)
      else for (let i = 0; i + 2 <= seg.length && terms.size < 12; i++) terms.add(seg.slice(i, i + 2))
    } else if (seg.length >= 2) {
      terms.add(seg.toLowerCase())
    }
  }
  return [...terms]
}

function searchContent(row, q, cap = 20) {
  const terms = extractTerms(q)
  const hits = []
  for (const term of terms) {
    let idx = row.content.indexOf(term)
    let count = 0
    while (idx >= 0 && count < 8) {
      const start = Math.max(0, idx - 60)
      const end = Math.min(row.content.length, idx + term.length + 90)
      const locator = row.kind === 'pdf'
        ? { type: 'pdf', page: row.content.slice(0, idx).split('\f').length }
        : { type: 'percent', percent: Math.round((idx / row.content.length) * 1000) / 10 }
      hits.push({ term, pos: idx, context: row.content.slice(start, end).replace(/\s+/g, ' ').trim(), locator })
      count++
      idx = row.content.indexOf(term, idx + term.length)
    }
  }
  hits.sort((a, b) => a.pos - b.pos)
  const out = []
  for (const h of hits) {
    if (out.length && h.pos - out[out.length - 1].pos < 100) continue
    out.push(h)
    if (out.length >= cap) break
  }
  return out.map(({ term, context, locator }) => ({ term, context, locator }))
}

// ---------- server ----------
const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, trustProxy: TRUST_PROXY })
// fileSize 不设会回落到 bodyLimit(8MB)，大书上传直接 413；JSON 接口仍用 bodyLimit
await app.register(multipart, { limits: { fileSize: 512 * 1024 * 1024 } })
await app.register(fastifyStatic, { root: DIST_DIR, prefix: '/' })

// 鉴权与安全头必须在业务路由之前注册
app.addHook('onRequest', authHook(repo, config))
app.addHook('onSend', securityHeaders(config))
// index.html 必须禁缓存：它指向带哈希的资源名，入口一旦过期，改版后浏览器会一直渲染旧界面
app.addHook('onSend', async (req, reply, payload) => {
  if (req.url === '/' || req.url.startsWith('/index.html'))
    reply.header('cache-control', 'no-cache')
  return payload
})
registerAuthRoutes(app, { repo, config })

app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }))

// 书库：列出 / 扫描 / 添加 / 删除 / 更新
app.get('/api/books', async req =>
  repo.listUserBooks(req.user.id, { includeRemoved: req.query.includeRemoved === '1' }))

app.get('/api/books/:id', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  return book
})

// 纯文本兜底：某些手机内核跑不动 foliate / pdf.js 的排版引擎时，直接用入库的全文来读。
// 分片返回，前端按需往后追加，避免一次塞几兆字符串把老机器撑爆。
app.get('/api/books/:id/text', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const row = repo.getText(book.id)
  if (!row?.content) return reply.code(409).send({ error: '这本书还没有可用的纯文本（提取中或提取失败）' })
  const total = row.content.length
  const limit = Math.min(Math.max(Number(req.query.limit) || 40000, 2000), 200000)
  const offset = Math.min(Math.max(Number(req.query.offset) || 0, 0), total)
  return {
    total,
    offset,
    kind: row.kind,
    // \f 是 pdftotext 的换页符，替换成空行让段落更自然
    text: row.content.slice(offset, offset + limit).replace(/\f/g, '\n\n'),
    done: offset + limit >= total,
  }
})

app.get('/api/scan', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  return walkBooks(BOOKS_DIR)
})

app.post('/api/books/scan', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const { fileName } = req.body ?? {}
  if (!fileName) return reply.code(400).send({ error: 'fileName required' })
  bookFileIndex = null   // 书库有变动，按文件名兜底的索引要重建
  const asset = await addBook(resolveInBooks(fileName))
  return repo.bookForUser(req.user.id, asset.id)
})

app.post('/api/books/upload', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const data = await req.file()
  if (!data) return reply.code(400).send({ error: 'file required' })
  const dir = resolveInBooks(String(data.fields?.folder?.value ?? ''))
  await fs.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, safeName(data.filename))
  await fs.writeFile(filePath, await data.toBuffer())
  bookFileIndex = null
  const asset = await addBook(filePath)
  return repo.bookForUser(req.user.id, asset.id)
})

// 新建文件夹（parent 为书/ 内相对路径，可嵌套）
app.post('/api/folders', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const name = String(req.body?.name ?? '').trim()
  const parent = resolveInBooks(String(req.body?.parent ?? ''))
  if (!name) return reply.code(400).send({ error: '文件夹名不能为空' })
  if (/[\\/:*?"<>|]/.test(name) || name.startsWith('.'))
    return reply.code(400).send({ error: '文件夹名不能包含 \\ / : * ? " < > | ，也不能以点开头' })
  await fs.mkdir(path.join(parent, name), { recursive: true })
  return { ok: true }
})

// 删除文件夹：v1 不动物化数据，只把目录内的书「下架」，笔记与标注全部保留
app.post('/api/folders/delete', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const abs = resolveInBooks(String(req.body?.path ?? ''))
  if (abs === BOOKS_DIR) return reply.code(400).send({ error: '不能删除书库根目录' })
  if (!await fs.stat(abs).then(s => s.isDirectory(), () => false))
    return reply.code(404).send({ error: 'folder not found' })
  const retired = repo.retireAssetsUnder(abs)
  await fs.rm(abs, { recursive: true, force: true })
  return { ok: true, retiredBooks: retired }
})

// 删除书/ 里的单个文件：已入库则下架，记录与用户数据保留
app.post('/api/scan/delete', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const abs = resolveInBooks(String(req.body?.fileName ?? ''))
  if (abs === BOOKS_DIR) return reply.code(400).send({ error: 'fileName required' })
  if (!await fs.stat(abs).then(s => s.isFile(), () => false))
    return reply.code(404).send({ error: 'file not found' })
  const asset = repo.findAssetByPath(abs)
  if (asset) repo.retireAsset(asset.id, true)
  await fs.rm(abs, { force: true })
  return { ok: true, retiredBook: !!asset }
})

// 移动文件到文件夹：已入库则同步更新 file_path
app.post('/api/scan/move', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const src = resolveInBooks(String(req.body?.fileName ?? ''))
  if (src === BOOKS_DIR) return reply.code(400).send({ error: 'fileName required' })
  const dstDir = resolveInBooks(String(req.body?.folder ?? ''))
  const dst = path.join(dstDir, path.basename(src))
  if (dst === src) return { ok: true }
  if (await fs.stat(dst).then(() => true, () => false))
    return reply.code(400).send({ error: '目标位置已有同名文件' })
  await fs.mkdir(dstDir, { recursive: true })
  await fs.rename(src, dst)
  const asset = repo.findAssetByPath(src)
  if (asset) repo.updateAsset(asset.id, { file_path: dst })
  return { ok: true }
})

app.patch('/api/books/:id', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const { status, position, title, category_id } = req.body ?? {}
  if (title !== undefined) {
    if (!requireAdmin(req, reply)) return
    repo.updateAsset(book.id, { title: String(title).trim().slice(0, 200) })
  }
  if (status !== undefined) {
    repo.updateUserBook(req.user.id, book.id, { status: String(status) })
    notesFor(req.user).updateCardStatus(getUserBook(req.user.id, book.id)).catch(() => {})
  }
  if (category_id !== undefined) {
    if (category_id && !repo.getCategory(req.user.id, category_id))
      return reply.code(400).send({ error: 'category not found' })
    repo.updateUserBook(req.user.id, book.id, { category_id: category_id || null })
  }
  if (position !== undefined) {
    repo.updateUserBook(req.user.id, book.id, {
      position: JSON.stringify(position), last_opened_at: new Date().toISOString(),
    })
  }
  return getUserBook(req.user.id, book.id)
})

// 移除 = 只从自己的书架隐藏；共享书、标注、笔记全部保留
app.delete('/api/books/:id', async (req, reply) => {
  const book = repo.bookForUser(req.user.id, req.params.id, { includeRemoved: true })
  if (!book) return reply.code(404).send({ error: 'book not found' })
  repo.removeFromShelf(req.user.id, book.id)
  return { ok: true }
})

app.post('/api/books/:id/restore', async (req, reply) => {
  const asset = repo.getAsset(req.params.id)
  if (!asset || asset.retired_at) return reply.code(404).send({ error: 'book not found' })
  repo.restoreToShelf(req.user.id, asset.id)
  return repo.bookForUser(req.user.id, asset.id)
})

// 批量归类：多选书籍一键设置分类（category_id 为空 = 移回未分类）
app.post('/api/books/batch-category', async (req, reply) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : []
  if (ids.length === 0) return reply.code(400).send({ error: 'ids 不能为空' })
  if (ids.length > 500) return reply.code(400).send({ error: '一次最多批量操作 500 本' })
  const categoryId = req.body?.category_id ?? null
  if (categoryId && !repo.getCategory(req.user.id, String(categoryId)))
    return reply.code(400).send({ error: 'category not found' })
  let updated = 0
  db.exec('BEGIN')
  try {
    for (const id of ids) {
      const book = repo.bookForUser(req.user.id, id)
      if (!book) continue
      repo.updateUserBook(req.user.id, id, { category_id: categoryId || null })
      updated++
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    return reply.code(500).send({ error: String(e) })
  }
  return { ok: true, updated }
})

// ---------- 书架分类（每用户独立） ----------
app.get('/api/categories', async req => repo.listCategories(req.user.id))

app.post('/api/categories', async (req, reply) => {
  const name = String(req.body?.name ?? '').trim()
  if (!name) return reply.code(400).send({ error: '分类名称不能为空' })
  if (name.length > 50) return reply.code(400).send({ error: '分类名称最长 50 字' })
  if (repo.findCategoryByName(req.user.id, name))
    return reply.code(400).send({ error: `分类「${name}」已存在` })
  return repo.createCategory(req.user.id, name)
})

app.patch('/api/categories/:id', async (req, reply) => {
  const row = repo.getCategory(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'category not found' })
  const name = String(req.body?.name ?? '').trim()
  if (!name) return reply.code(400).send({ error: '分类名称不能为空' })
  if (name.length > 50) return reply.code(400).send({ error: '分类名称最长 50 字' })
  const dup = repo.findCategoryByName(req.user.id, name)
  if (dup && dup.id !== row.id) return reply.code(400).send({ error: `分类「${name}」已存在` })
  return repo.renameCategory(req.user.id, row.id, name)
})

app.delete('/api/categories/:id', async (req, reply) => {
  const row = repo.getCategory(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'category not found' })
  repo.deleteCategory(req.user.id, row.id)
  return { ok: true }
})

// 封面：EPUB/FB2 服务端提取并落盘缓存；其余格式 404，由前端自行渲染或生成兜底封面
app.get('/cover/:id', async (req, reply) => {
  const book = repo.bookForUser(req.user.id, req.params.id, { includeRemoved: true })
  if (!book) return reply.code(404).send({ error: 'book not found' })
  // 直接按扩展名探测，别每次请求都把封面目录读一遍（书架一屏 20 本就 20 次 readdir）
  for (const ext of Object.keys(IMG_MIME)) {
    const hit = path.join(COVERS_DIR, book.id + ext)
    const data = await fs.readFile(hit).catch(() => null)
    if (data) {
      reply.header('cache-control', 'public, max-age=604800')
      reply.type(IMG_MIME[ext])
      return reply.send(data)
    }
  }
  // 没有封面的书（纯文字 EPUB）每次进书架都会重新解包去找 —— 落一个标记，之后直接 404
  const missMark = path.join(COVERS_DIR, book.id + '.nocover')
  if (await fs.readFile(missMark).then(() => true, () => false)) {
    return reply.code(404).send({ error: 'no cover' })
  }
  try {
    const coverPath = resolveBookFile(book.file_path)
    const r = book.format === 'epub' ? await readEpubCover(coverPath)
      : book.format === 'fb2' ? await readFb2Cover(coverPath)
      : book.format === 'pdf' ? await readPdfCover(coverPath)
      : ['mobi', 'azw', 'azw3'].includes(book.format)
        ? readMobiCoverData(await fs.readFile(coverPath))
      : null
    if (!r?.data?.length) throw new Error('no cover')
    const ext = Object.entries(IMG_MIME).find(([, v]) => v === r.type)?.[0] ?? '.jpg'
    await fs.writeFile(path.join(COVERS_DIR, book.id + ext), r.data)
    reply.header('cache-control', 'public, max-age=604800').type(r.type)
    return reply.send(r.data)
  } catch {
    await fs.writeFile(missMark, '').catch(() => {})
    return reply.code(404).send({ error: 'no cover' })
  }
})

// ---------- EPUB 按章拆分 ----------
// 目的：手机端打开一本书不必先下整本 zip。服务端解包、按 spine 拆成章，
// 只把当前这一章（连同它用到的图片/字体 URL）发给前端，首屏从几 MB 降到几十~几百 KB。
// 解包后的整本 zip 会常驻内存，小内存机器（1G 云主机）要用环境变量压小
const EPUB_CACHE_MAX = Math.max(1, Number(process.env.EPUB_CACHE) || 3)
const epubCache = new Map()

const zipEntry = (zip, name) => zip[name] ?? zip[name.replace(/^\//, '')]

/** 把 a/b/../c.css 这种相对路径解析成 zip 内的绝对路径 */
function resolveZipPath(baseDir, rel) {
  try {
    const u = new URL(String(rel), `http://e/${baseDir || ''}`)
    return decodeURIComponent(u.pathname.replace(/^\//, ''))
  } catch {
    return String(rel).replace(/^\.\//, '')
  }
}

async function loadEpub(book) {
  book = { ...book, file_path: resolveBookFile(book.file_path) }
  const st = await fs.stat(book.file_path)
  const hit = epubCache.get(book.id)
  if (hit && hit.mtimeMs === st.mtimeMs) return hit

  const zip = unzipSync(new Uint8Array(await fs.readFile(book.file_path)))
  const dec = new TextDecoder('utf-8')
  const read = name => { const e = zipEntry(zip, name); return e ? dec.decode(e) : '' }

  const container = read('META-INF/container.xml')
  const opfPathRaw = /full-path=["']([^"']+)["']/.exec(container)?.[1]
  if (!opfPathRaw) throw new Error('不是有效的 EPUB（缺 container.xml）')
  const opfPath = decodeURIComponent(opfPathRaw)
  const opf = read(opfPath)
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''

  const manifest = new Map()
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const tag = m[0]
    const id = attr(tag, 'id')
    const href = attr(tag, 'href')
    if (id && href) manifest.set(id, { href: decodeURIComponent(href), media: attr(tag, 'media-type') || '' })
  }

  const spine = []
  for (const m of opf.matchAll(/<itemref\b[^>]*>/g)) {
    const it = manifest.get(attr(m[0], 'idref'))
    if (it && (/x?html/i.test(it.media) || /\.x?html?$/i.test(it.href))) spine.push(resolveZipPath(opfDir, it.href))
  }
  if (!spine.length) throw new Error('EPUB 脊骨为空')

  // 目录标题：NCX 优先，nav.xhtml 兜底
  const titles = new Map()
  const ncx = [...manifest.values()].find(v => /ncx/i.test(v.media) || /\.ncx$/i.test(v.href))
  if (ncx) {
    const xml = read(resolveZipPath(opfDir, ncx.href))
    for (const m of xml.matchAll(/<navLabel>\s*<text[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content[^>]*src=["']([^"']+)["']/g)) {
      const t = m[1].replace(/<[^>]+>/g, '').trim()
      const p = resolveZipPath(opfDir, m[2].split('#')[0])
      if (t && p && !titles.has(p)) titles.set(p, t)
    }
  }
  const nav = [...manifest.values()].find(v => /(^|\/)nav\.x?html?$/i.test(v.href))
  if (nav) {
    const xml = read(resolveZipPath(opfDir, nav.href))
    for (const m of xml.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/g)) {
      const t = m[2].replace(/<[^>]+>/g, '').trim()
      const p = resolveZipPath(opfDir, m[1].split('#')[0])
      if (t && p && !titles.has(p)) titles.set(p, t)
    }
  }

  let verticalBook = false
  const chapters = spine.map((href, i) => {
    const html = read(href)
    if (/<html[^>]*class=["'][^"']*\bvrtl\b/i.test(html)) verticalBook = true
    const title = titles.get(href)
      || (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').replace(/\s+/g, ' ').trim()
      || (/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(html)?.[1] || '').replace(/<[^>]+>/g, '').trim()
      || `第 ${i + 1} 章`
    return { i, href, title, size: zipEntry(zip, href)?.length ?? 0 }
  })

  const data = { mtimeMs: st.mtimeMs, zip, opfDir, chapters, vertical: verticalBook }
  epubCache.delete(book.id)
  epubCache.set(book.id, data)
  while (epubCache.size > EPUB_CACHE_MAX) epubCache.delete(epubCache.keys().next().value)
  return data
}

/** 取一章的 HTML，并把样式表内联、图片/字体改写到资源接口 */
function chapterHtml(bookId, data, href) {
  const dec = new TextDecoder('utf-8')
  const entry = zipEntry(data.zip, href)
  if (!entry) throw new Error('章节文件缺失')
  let html = dec.decode(entry)
  const dir = href.includes('/') ? href.slice(0, href.lastIndexOf('/') + 1) : ''
  const assetUrl = p => `/api/books/${bookId}/epub-asset?p=${encodeURIComponent(p)}`

  // 样式表要连 @import 一起内联：電書協/Kobo 的书都是 book-style.css 里 @import 五六个文件，
  // 只内联第一层的话排版规则基本没生效（标题字号、行高、竖排全部丢失）
  const inlineCss = (cssPath, depth = 0, seen = new Set()) => {
    if (depth > 5 || seen.has(cssPath)) return ''
    const entry = zipEntry(data.zip, cssPath)
    if (!entry) return ''
    seen.add(cssPath)
    const cssDir = cssPath.includes('/') ? cssPath.slice(0, cssPath.lastIndexOf('/') + 1) : ''
    let css = dec.decode(entry)
    // @import 提到最前面也不影响层叠顺序（@import 本来就只能在开头）
    css = css.replace(/@import\s+(?:url\()?\s*["']([^"')]+)["']\s*\)?\s*;/gi, (_m, u) => {
      if (/^(https?:|\/\/)/i.test(u)) return ''
      return inlineCss(resolveZipPath(cssDir, u), depth + 1, seen)
    })
    return css.replace(/url\((["']?)([^)"']+)\1\)/gi, (m, _q, u) => {
      if (/^(data:|https?:|\/\/|#)/i.test(u)) return m
      return `url("${assetUrl(resolveZipPath(cssDir, u))}")`
    })
  }

  html = html.replace(/<link\b[^>]*>/gi, tag => {
    if (!/stylesheet/i.test(tag)) return ''
    const h = attr(tag, 'href')
    if (!h) return ''
    const css = inlineCss(resolveZipPath(dir, h))
    return css ? `<style>${css}</style>` : ''
  })

  html = html.replace(/\b(src|href|xlink:href|poster)=(["'])([^"']+)\2/gi, (m, name, q, val) => {
    if (/^(data:|https?:|\/\/|#|mailto:|javascript:)/i.test(val)) return m
    if (!val.split('#')[0]) return m
    return `${name}=${q}${assetUrl(resolveZipPath(dir, val.split('#')[0]))}${q}`
  })

  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html
  // EPUB 自带的脚本一律不执行：阅读器不需要，也不该让书里的 JS 碰页面
  return body.replace(/<script\b[\s\S]*?<\/script>/gi, '')
}

const ASSET_MIME = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
}

app.get('/api/books/:id/chapters', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  if (book.format !== 'epub') return reply.code(409).send({ error: '只有 EPUB 支持分章' })
  try {
    const data = await loadEpub(book)
    return {
      total: data.chapters.length,
      vertical: Boolean(data.vertical),
      chapters: data.chapters.map(({ i, title, size }) => ({ i, title, size })),
    }
  } catch (e) {
    return reply.code(500).send({ error: String(e?.message || e) })
  }
})

app.get('/api/books/:id/chapter/:i', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  if (book.format !== 'epub') return reply.code(409).send({ error: '只有 EPUB 支持分章' })
  try {
    const data = await loadEpub(book)
    const i = Number(req.params.i) | 0
    const ch = data.chapters[i]
    if (!ch) return reply.code(404).send({ error: '章节不存在' })
    return {
      i, title: ch.title, total: data.chapters.length,
      vertical: Boolean(data.vertical),
      html: chapterHtml(book.id, data, ch.href),
    }
  } catch (e) {
    return reply.code(500).send({ error: String(e?.message || e) })
  }
})

app.get('/api/books/:id/epub-asset', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  if (book.format !== 'epub') return reply.code(409).send({ error: '只有 EPUB 支持分章' })
  try {
    const data = await loadEpub(book)
    const p = String(req.query.p || '')
    // 只按 zip 内的完整路径精确查找，不接受 .. 之类的路径拼接
    const entry = p ? zipEntry(data.zip, p) : null
    if (!entry) return reply.code(404).send({ error: '资源不存在' })
    const type = IMG_MIME[path.extname(p).toLowerCase()] ?? ASSET_MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream'
    reply.header('cache-control', 'private, max-age=604800').type(type)
    return reply.send(Buffer.from(entry))
  } catch (e) {
    return reply.code(500).send({ error: String(e?.message || e) })
  }
})

// 书籍文件：支持 Range（foliate / pdf.js 渐进加载需要）
app.get('/files/:id', async (req, reply) => {
  const book = repo.bookForUser(req.user.id, req.params.id, { includeRemoved: true })
  if (!book) return reply.code(404).send({ error: 'book not found' })
  // 数据库里的绝对路径可能是另一台机器的（迁移/搬家），解析不到就按书库根重挂
  const filePath = resolveBookFile(book.file_path)
  const stat = await fs.stat(filePath).catch(() => null)
  if (!stat) return reply.code(404).send({ error: 'file missing', path: book.file_path })

  const size = stat.size
  const type = MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  // 强校验器：pdf.js 分片重试、浏览器断点续传都靠它判断「文件还是不是同一份」
  const etag = `W/"${size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`
  const lastModified = stat.mtime.toUTCString()

  reply.header('accept-ranges', 'bytes')
    .header('etag', etag)
    .header('last-modified', lastModified)
    // 书文件按 id 固定不变，给 1 小时缓存：以前是 5 分钟，等于每隔一会儿重开就要
    // 重新拉一遍整本（书有 3~10MB）。换了同名文件也不会一直读旧的：ETag 是 size+mtime，
    // 过期后一定带 If-None-Match 校验；真要立刻生效，客户端清缓存即可。
    .header('cache-control', 'private, max-age=3600')
    .type(type)

  const full = () => {
    reply.header('content-length', String(size))
    return reply.send(createReadStream(filePath))
  }

  const rangeHeader = req.headers.range
  if (!rangeHeader) {
    if (req.headers['if-none-match'] === etag) { reply.code(304); return reply.send() }
    return full()
  }

  // If-Range 不匹配说明文件已经换过，不能给旧区间，退回整份
  const ifRange = req.headers['if-range']
  if (ifRange && ifRange !== etag && ifRange !== lastModified) return full()

  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim())
  let start = -1
  let end = -1
  if (m) {
    if (m[1] !== '') {
      start = Number.parseInt(m[1], 10)
      end = m[2] !== '' ? Number.parseInt(m[2], 10) : size - 1
    } else if (m[2] !== '') {
      // bytes=-500：末尾 500 字节（旧实现会错当成 0-500，PDF 尾表读不出来就卡住）
      start = Math.max(0, size - Number.parseInt(m[2], 10))
      end = size - 1
    }
  }

  // 越界必须回 416 且带 Content-Range: bytes */size —— iOS Safari 收不到这个头会一直等
  if (m && (start < 0 || end < start || start >= size)) {
    reply.code(416).header('content-range', `bytes */${size}`)
    return reply.send()
  }
  // 语法不合法的 Range 按 RFC 7233 忽略，整份返回，别让客户端死等
  if (!m) return full()

  end = Math.min(end, size - 1)
  reply.code(206)
    .header('content-range', `bytes ${start}-${end}/${size}`)
    .header('content-length', String(end - start + 1))
  return reply.send(createReadStream(filePath, { start, end }))
})

// 标注（每用户独立）
app.get('/api/books/:id/annotations', async (req, reply) => {
  if (!getUserBook(req.user.id, req.params.id)) return reply.code(404).send({ error: 'book not found' })
  return repo.listAnnotations(req.user.id, req.params.id)
})

app.post('/api/books/:id/annotations', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const { kind, element, color, anchor_type, anchor_value, quote, note, chapter } = req.body ?? {}
  if (!kind || !anchor_type || anchor_value === undefined)
    return reply.code(400).send({ error: 'kind / anchor_type / anchor_value required' })
  const ann = repo.createAnnotation(req.user.id, book.id, {
    kind: String(kind), element: element ?? null, color: color ?? null, anchor_type: String(anchor_type),
    anchor_value, quote: quote ?? '', note: note ?? '', chapter: chapter ?? '',
  })
  await syncNotes(req.user, book.id)
  return ann
})

app.patch('/api/annotations/:id', async (req, reply) => {
  const row = repo.getAnnotation(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'annotation not found' })
  const { note, element } = req.body ?? {}
  const updated = repo.updateAnnotation(req.user.id, row.id, { note, element })
  await syncNotes(req.user, row.book_id)
  return updated
})

app.delete('/api/annotations/:id', async (req, reply) => {
  const row = repo.deleteAnnotation(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'annotation not found' })
  await syncNotes(req.user, row.book_id)
  return { ok: true }
})

// 笔记文件夹（00-04 Markdown，Obsidian 可直接打开；按用户分根）
app.get('/api/books/:id/notes', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const notes = notesFor(req.user)
  const dir = await notes.ensureBookNotes(book)
  await notes.ensureFiveFiles(book, dir)
  const fresh = getUserBook(req.user.id, book.id)
  return { dir, relative: fresh?.notes_dir ?? null }
})

app.get('/api/books/:id/note-files/:key', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const text = await notesFor(req.user).readNoteFile(book, req.params.key)
  if (text == null) return reply.code(404).send({ error: 'file not found' })
  reply.type('text/markdown; charset=utf-8')
  return text
})

app.post('/api/books/:id/note-files/:key', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  if (!book.notes_dir) return reply.code(400).send({ error: 'notes dir not ready' })
  const ok = await notesFor(req.user).writeNoteFile(book, req.params.key, String(req.body?.content ?? ''))
  if (!ok) return reply.code(404).send({ error: 'unknown file key' })
  return { ok: true }
})

// 手写批注（墨水屏/手写笔）：笔迹 JSON 按 pageKey 存 笔记夹/03-阅读批注/，并维护 _index.md 便于 Obsidian 浏览
const inkDir = async (user, book) => {
  const dir = path.join(await notesFor(user).ensureBookNotes(book), '03-阅读批注')
  await fs.mkdir(dir, { recursive: true })
  return dir
}
// Windows NTFS 禁冒号（会被当成 ADS 流分隔符写入失败）——白名单只留 \w . -
const inkFileName = key => 'ink-' + String(key).replace(/[^\w.-]+/g, '_').slice(0, 80) + '.json'

app.get('/api/books/:id/ink/:key', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const dir = await inkDir(req.user, book)
  const text = await fs.readFile(path.join(dir, inkFileName(req.params.key)), 'utf8').catch(() => null)
  if (text == null) return reply.code(404).send({ error: 'no ink for page' })
  reply.type('application/json; charset=utf-8')
  return text
})

app.post('/api/books/:id/ink/:key', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const dir = await inkDir(req.user, book)
  const page = req.body && typeof req.body === 'object' ? req.body : {}
  const strokes = (Array.isArray(page.strokes) ? page.strokes : []).slice(0, 500) // 防呆上限
  const file = inkFileName(req.params.key)
  if (!strokes.length) {
    await fs.rm(path.join(dir, file), { force: true }) // 空页清除文件
  } else {
    await fs.writeFile(path.join(dir, file), JSON.stringify({ ...page, pageKey: req.params.key, strokes }), 'utf8')
  }
  // 索引：每行一页，Obsidian 里直接看哪些页有手写
  const idx = path.join(dir, '_index.md')
  let lines = (await fs.readFile(idx, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  lines = lines.filter(l => !l.startsWith(req.params.key + '|'))
  if (strokes.length) {
    lines.push([req.params.key, page.chapter || '', page.percent ?? '', page.updatedAt || '', file].join('|'))
    lines.sort()
  }
  await fs.writeFile(idx, '# 手写批注索引（pageKey|章节|进度|更新时间|文件）\n\n' + lines.join('\n') + '\n', 'utf8')
  return { ok: true }
})

app.post('/api/books/:id/open-notes-dir', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  if (!isLanHost(req)) return reply.code(403).send({ error: '仅局域网内可用' })
  const book = getUserBook(req.user.id, req.params.id)
  if (!book?.notes_dir) return reply.code(400).send({ error: 'notes dir not ready' })
  const notes = notesFor(req.user)
  notes.revealDir(notes.resolveDir(book))
  return { ok: true }
})

// 指导层：coach 状态机（状态与复习队列按用户）
app.get('/api/books/:id/coach', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  return getCoach(book)
})

app.patch('/api/books/:id/coach', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const coach = getCoach(book)
  const { stage, checklist, motivationDone } = req.body ?? {}
  if (stage !== undefined) {
    if (!STAGES.includes(stage)) return reply.code(400).send({ error: `stage must be one of ${STAGES.join('/')}` })
    coach.stage = stage
    repo.updateUserBook(req.user.id, book.id, { status: stage })
    // 进入输出期 → 按四时机调度复习（当天睡前/1天后/1周后/1月后，近似 8h/1d/7d/30d）
    if (stage === '输出期' && !repo.hasReviews(req.user.id, book.id)) {
      const hours = [8, 24, 24 * 7, 24 * 30]
      for (let i = 0; i < 4; i++) {
        repo.addReview(req.user.id, book.id, i + 1, new Date(Date.now() + hours[i] * 3600e3).toISOString())
      }
    }
  }
  if (Array.isArray(checklist)) coach.checklist = checklist.map(Boolean).slice(0, 7)
  if (motivationDone !== undefined) coach.motivationDone = !!motivationDone
  repo.updateUserBook(req.user.id, book.id, { coach: JSON.stringify(coach) })
  return getCoach(getUserBook(req.user.id, book.id))
})

// 开读仪式：阅读动机写进 00-目标卡片
app.post('/api/books/:id/motivation', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const items = (req.body?.items ?? []).map(s => String(s).trim()).filter(Boolean)
  if (!items.length) return reply.code(400).send({ error: '至少写一条阅读动机' })
  const notes = notesFor(req.user)
  await notes.ensureBookNotes(book)
  let fresh = getUserBook(req.user.id, book.id)
  await notes.ensureFiveFiles(fresh, notes.resolveDir(fresh))
  fresh = getUserBook(req.user.id, book.id)
  const ok = await notes.writeMotivation(fresh, items)
  if (!ok) return reply.code(500).send({ error: '写入 00-目标卡片 失败' })
  const coach = getCoach(fresh)
  coach.motivationDone = true
  repo.updateUserBook(req.user.id, book.id, { coach: JSON.stringify(coach) })
  return { ok: true, coach: getCoach(getUserBook(req.user.id, book.id)) }
})

// 指导层：LLM 追问
app.get('/api/llm/status', async () => ({
  configured: llmConfig.configured,
  model: llmConfig.model || null,
}))

app.post('/api/ask', async (req, reply) => {
  if (!llmConfig.configured)
    return reply.code(400).send({
      error: 'LLM 未配置',
      hint: '在 app/data/llm.json 写入 {"baseUrl","apiKey","model"}（OpenAI 兼容协议），或设置环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL，然后重启阅读台。',
    })
  const { bookId, quote, chapter, qtype, question } = req.body ?? {}
  if (!quote && !question) return reply.code(400).send({ error: 'quote 或 question 至少有一个' })
  const book = bookId ? getUserBook(req.user.id, String(bookId)) : null
  try {
    const system = await buildCoachSystemPrompt()
    const answer = await chat(llmConfig, buildAskMessages(system, {
      bookTitle: book?.title ?? '未指定',
      chapter, quote: quote ?? '', qtype, question,
    }))
    return { answer }
  } catch (e) {
    return reply.code(502).send({ error: String(e.message || e).slice(0, 400) })
  }
})

// ---------- 全书检索与问答 ----------
app.get('/api/books/:id/search', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const q = String(req.query.q ?? '').trim()
  const row = repo.getText(book.id)
  if (!row) return { available: false, matches: [] }
  if (!q) return { available: true, kind: row.kind, matches: [] }
  return { available: true, kind: row.kind, matches: searchContent(row, q) }
})

app.post('/api/books/:id/ask-book', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const { question, excerpts } = req.body ?? {}
  if (!question?.trim()) return reply.code(400).send({ error: 'question required' })
  const row = repo.getText(book.id)
  let matches = []
  let source = 'text'
  if (row) {
    matches = searchContent(row, question, 8)
  } else if (Array.isArray(excerpts) && excerpts.length) {
    source = 'client'
    matches = excerpts.slice(0, 8).map((text, i) => ({
      term: '', context: String(text).slice(0, 400), locator: { type: 'excerpt', label: `片段${i + 1}` },
    }))
  } else {
    return { available: false, answer: null, matches: [] }
  }
  if (!llmConfig.configured)
    return { available: true, degraded: 'no-llm', source, answer: null, matches }
  try {
    const system = await buildCoachSystemPrompt()
    const sys2 = system + '\n\n当前是"全书问答"模式：只依据给出的参考片段回答问题；引用信息时标注 [片段N]；片段不足以回答时直说，不要编造。'
    const user = `问题：${question.trim()}\n\n参考片段（来自《${book.title}》）：\n${
      matches.map((m, i) => `[片段${i + 1}]${m.locator.type === 'pdf' ? `（第${m.locator.page}页）` : ''} ${m.context}`).join('\n\n')
    }`
    const answer = await chat(llmConfig, [
      { role: 'system', content: sys2 },
      { role: 'user', content: user },
    ])
    return { available: true, source, answer, matches }
  } catch (e) {
    return reply.code(502).send({ error: String(e.message || e).slice(0, 300), matches })
  }
})

// ---------- 复习队列（四时机，每用户） ----------
app.get('/api/reviews', async req => {
  const rows = repo.listReviews(req.user.id)
  const now = Date.now()
  return rows.map(r => ({ ...r, due: !r.done_at && new Date(r.due_at).getTime() <= now }))
})

app.post('/api/reviews/:id/done', async (req, reply) => {
  const row = repo.getReview(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'review not found' })
  repo.markReviewDone(req.user.id, row.id)
  return { ok: true }
})

// ---------- 读书文章三问陪写 ----------
app.post('/api/books/:id/output-draft', async (req, reply) => {
  const book = getUserBook(req.user.id, req.params.id)
  if (!book) return reply.code(404).send({ error: 'book not found' })
  const { oldMe, spark, newMe } = req.body ?? {}
  if (!oldMe?.trim() && !spark?.trim() && !newMe?.trim())
    return reply.code(400).send({ error: '三问答案至少填一项' })
  const notes = notesFor(req.user)
  await notes.ensureBookNotes(book)
  let fresh = getUserBook(req.user.id, book.id)
  await notes.ensureFiveFiles(fresh, notes.resolveDir(fresh))
  fresh = getUserBook(req.user.id, book.id)
  const ok = await notes.writeOutputDraft(fresh, {
    oldMe: String(oldMe ?? '').trim(), spark: String(spark ?? '').trim(), newMe: String(newMe ?? '').trim(),
  })
  if (!ok) return reply.code(500).send({ error: '写入 04-读书文章 失败' })
  return { ok: true }
})

// ---------- 体系视图：跨书核心概念聚合（只含当前用户） ----------
app.get('/api/sys', async req => repo.sysForUser(req.user.id))

// ---------- 复习：完成（带自评分级，模糊/遗忘触发补卡） ----------
app.post('/api/reviews/:id/complete', async (req, reply) => {
  const row = repo.getReview(req.user.id, req.params.id)
  if (!row) return reply.code(404).send({ error: 'review not found' })
  repo.markReviewDone(req.user.id, row.id)
  const quality = req.body?.quality
  if (quality === 'fuzzy' || quality === 'forgot') {
    const hours = quality === 'forgot' ? 24 : 72
    repo.addReview(req.user.id, row.book_id, row.round, new Date(Date.now() + hours * 3600e3).toISOString())
  }
  return { ok: true }
})

// ---------- LLM 配置界面（仅管理员） ----------
app.get('/api/llm/config', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  return {
    baseUrl: llmConfig.baseUrl,
    model: llmConfig.model,
    apiKey: llmConfig.apiKey ? '••••' + llmConfig.apiKey.slice(-4) : '',
    configured: llmConfig.configured,
  }
})

app.post('/api/llm/config', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const { baseUrl, apiKey, model } = req.body ?? {}
  if (baseUrl !== undefined) llmConfig.baseUrl = String(baseUrl).trim()
  if (model !== undefined) llmConfig.model = String(model).trim()
  if (apiKey !== undefined && !String(apiKey).startsWith('••••')) llmConfig.apiKey = String(apiKey).trim()
  llmConfig.configured = !!(llmConfig.baseUrl && llmConfig.apiKey && llmConfig.model)
  await fs.writeFile(path.join(DATA_DIR, 'llm.json'), JSON.stringify({
    baseUrl: llmConfig.baseUrl, apiKey: llmConfig.apiKey, model: llmConfig.model,
  }, null, 2), 'utf8')
  return { ok: true, configured: llmConfig.configured }
})

app.post('/api/llm/test', async (req, reply) => {
  if (!requireAdmin(req, reply)) return
  const body = req.body ?? {}
  const cfg = {
    baseUrl: String(body.baseUrl || llmConfig.baseUrl || '').trim(),
    apiKey: (body.apiKey && !String(body.apiKey).startsWith('••••')) ? String(body.apiKey).trim() : llmConfig.apiKey,
    model: String(body.model || llmConfig.model || '').trim(),
  }
  if (!(cfg.baseUrl && cfg.apiKey && cfg.model))
    return reply.code(400).send({ ok: false, error: '配置不完整：baseUrl / apiKey / model 都必填' })
  try {
    const answer = await chat(cfg, [{ role: 'user', content: '只回复两个字：成功' }])
    return { ok: true, answer }
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 240) }
  }
})

// 启动全量校验：只为已有笔记目录的用户同步（新用户按需懒创建，避免一建号就铺 22×5 个空文件）
for (const user of repo.listUsers()) {
  const rows = db.prepare(`
    SELECT b.id,b.title FROM user_books ub JOIN books b ON b.id=ub.book_id
     WHERE ub.user_id=? AND ub.notes_dir IS NOT NULL AND ub.removed_at IS NULL AND b.retired_at IS NULL`).all(user.id)
  for (const b of rows) {
    try { await notesFor(user).syncBookNotes(b.id) } catch (err) { console.error('[notes] initial sync failed:', b.title, err) }
  }
}
// 补齐缺失的全文索引（异步；MOBI 等不支持格式会快速失败并保持 -1）
for (const b of repo.listAssets().filter(x => x.extracted == null || x.extracted === -1)) {
  void ingestBookText(b.id)
}

// 局域网访问：默认监听所有网卡（手机/平板/其它电脑同 Wi-Fi 可直接打开）。
// 只想本机可用时：HOST=127.0.0.1 npm start
const HOST = process.env.HOST || '0.0.0.0'

// 兜底日志：进程无声崩溃时前端只会看到 "Failed to fetch"，这里把原因留在终端里
process.on('unhandledRejection', err => {
  console.error('[阅读台] 未处理的 Promise 拒绝（已忽略，请把这条日志发给开发者）：', err)
})
process.on('uncaughtException', err => {
  console.error('[阅读台] 未捕获异常，服务退出：', err)
  process.exit(1)
})

try {
  await app.listen({ port: PORT, host: HOST })
} catch (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[阅读台] 端口 ${PORT} 已被占用——服务很可能已经在运行。`)
    console.error(`[阅读台] 直接打开 http://127.0.0.1:${PORT} 即可；要换端口请用 PORT=6162 npm start。`)
    process.exit(1)
  }
  throw err
}

const lanAddrs = Object.values(os.networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address)

console.log('阅读台已启动:')
console.log(`  本机    http://127.0.0.1:${PORT}`)
for (const addr of lanAddrs) console.log(`  局域网  http://${addr}:${PORT}`)
if (HOST !== '0.0.0.0' && HOST !== '::') {
  console.log(`  （当前仅监听 ${HOST}；需要局域网访问请去掉 HOST 或设为 0.0.0.0）`)
} else if (!lanAddrs.length) {
  console.log('  （未检测到局域网地址，请检查网络连接）')
} else {
  console.log('  提示：外部设备与本机连同一个路由器时，用路由器网段的地址（通常是 192.168.x.x 或 10.x.x.x）；')
  console.log('        172.x / 198.18.x / 192.168.56.x 多为 WSL、Docker、VPN、虚拟网卡，手机连不上。')
}
