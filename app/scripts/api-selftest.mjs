// 认证与隔离自测：起一个临时实例，跑 setup → 建号 → 越权 → 移除/下架 → 停用。
// 用法：node scripts/api-selftest.mjs [--keep]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb, createRepo } from '../server/db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP = path.resolve(__dirname, '..')
const TMP = path.join(APP, 'data', '_apitest')
const KEEP = process.argv.includes('--keep')
const PORT = 6191
const BASE = `http://127.0.0.1:${PORT}`

fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(path.join(TMP, 'data'), { recursive: true })
fs.mkdirSync(path.join(TMP, '书'), { recursive: true })

const db = openDb(path.join(TMP, 'data', 'db.sqlite'))
const repo = createRepo(db)
for (const [id, title] of [['b1', '测试甲书'], ['b2', '测试乙书']]) {
  const file = path.join(TMP, '书', `${title}.txt`)
  fs.writeFileSync(file, 'hello world')
  repo.addAsset({ id, title, author: '作者', format: 'txt', filePath: file })
  repo.updateAsset(id, { extracted: 1 })
}
db.close()

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: APP,
  env: {
    ...process.env,
    READING_ROOT: TMP,
    READING_DATA_DIR: path.join(TMP, 'data'),
    READING_NOTES: path.join(TMP, 'notes-test'),
    HOST: '127.0.0.1',
    PORT: String(PORT),
    COOKIE_SECURE: '0',
    ADMIN_USER: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverOut = ''
child.stdout.on('data', d => { serverOut += d })
child.stderr.on('data', d => { serverOut += d })

let failed = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  if (!cond) failed++
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + '/api/health')
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await sleep(100)
  }
  return false
}

async function call(method, p, body, cookie, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  const setCookies = res.headers.getSetCookie?.() || []
  const raw = setCookies[0] || res.headers.get('set-cookie') || ''
  return { status: res.status, data, cookie: raw ? raw.split(';')[0] : null }
}

try {
  const ready = await waitReady()
  check('服务启动并可访问 /api/health', ready)
  if (!ready) throw new Error('服务未启动：\n' + serverOut)

  const home = await fetch(BASE + '/')
  check('首页 HTML 可访问', home.ok && (await home.text()).includes('id="root"'))

  // 未登录
  check('未登录 /api/books 返回 401', (await call('GET', '/api/books')).status === 401)
  check('未登录 /files/b1 返回 401', (await fetch(BASE + '/files/b1')).status === 401)

  // 初始化管理员
  const setup = await call('POST', '/api/auth/setup', { username: 'admin', password: 'admin-pass-123' })
  check('局域网 Host 可完成 setup', setup.status === 201, `status=${setup.status}`)
  const adminCookie = setup.cookie
  check('setup 下发会话 Cookie', !!adminCookie)

  const setupAgain = await call('POST', '/api/auth/setup', { username: 'admin2', password: 'admin-pass-123' })
  check('重复 setup 返回 409', setupAgain.status === 409)

  const me = await call('GET', '/api/auth/me', null, adminCookie)
  check('/api/auth/me 返回管理员', me.status === 200 && me.data.user?.role === 'admin')

  // 建普通用户
  const created = await call('POST', '/api/admin/users', { username: 'member', displayName: '成员' }, adminCookie)
  check('管理员可建号', created.status === 201 && !!created.data.initialPassword)
  const memberId = created.data.user?.id
  const initial = created.data.initialPassword

  const mLogin = await call('POST', '/api/auth/login', { username: 'member', password: initial })
  check('新用户可用初始口令登录', mLogin.status === 200 && !!mLogin.cookie)
  let memberCookie = mLogin.cookie

  const blocked = await call('GET', '/api/books', null, memberCookie)
  check('首次登录强制改密（其他接口 403）', blocked.status === 403 && blocked.data.code === 'password_change_required')

  const changed = await call('POST', '/api/auth/password', { oldPassword: initial, newPassword: 'member-pass-123' }, memberCookie)
  check('改密成功', changed.status === 200)
  check('改密后可正常访问', (await call('GET', '/api/books', null, memberCookie)).status === 200)

  // 共享书库
  const adminBooks = await call('GET', '/api/books', null, adminCookie)
  const memberBooks = await call('GET', '/api/books', null, memberCookie)
  check('管理员看到 2 本共享书', adminBooks.status === 200 && adminBooks.data.length === 2, `n=${adminBooks.data?.length}`)
  check('成员也看到 2 本共享书', memberBooks.status === 200 && memberBooks.data.length === 2)
  const mFileRaw = await fetch(BASE + '/files/b1', { headers: { cookie: memberCookie } })
  check('登录后可读共享书源', mFileRaw.status === 200)

  // 隐私状态
  const patched = await call('PATCH', '/api/books/b1', { status: '精读期', position: { cfi: 'x' } }, adminCookie)
  check('管理员写自己的进度', patched.status === 200 && patched.data.status === '精读期')
  const mBook = await call('GET', '/api/books/b1', null, memberCookie)
  check('成员看不到管理员的进度/状态', mBook.data.status === '未开读' && mBook.data.position === null, `status=${mBook.data.status}`)

  // 标注隔离
  const ann = await call('POST', '/api/books/b1/annotations', {
    kind: 'highlight', element: '核心概念', anchor_type: 'cfi', anchor_value: { cfi: 'x' },
    quote: '管理员引文', note: '管理员想法', chapter: '第一章',
  }, adminCookie)
  check('管理员创建标注', ann.status === 200 && !!ann.data.id)
  const adminAnnId = ann.data.id
  const mAnns = await call('GET', '/api/books/b1/annotations', null, memberCookie)
  check('成员看不到管理员的标注', mAnns.status === 200 && mAnns.data.length === 0, `n=${mAnns.data?.length}`)
  const patchOther = await call('PATCH', `/api/annotations/${adminAnnId}`, { note: '篡改' }, memberCookie)
  check('成员改管理员标注返回 404', patchOther.status === 404)
  const delOther = await call('DELETE', `/api/annotations/${adminAnnId}`, null, memberCookie)
  check('成员删管理员标注返回 404', delOther.status === 404)

  // 笔记隔离
  const aNotes = await call('GET', '/api/books/b1/notes', null, adminCookie)
  const mNotes = await call('GET', '/api/books/b1/notes', null, memberCookie)
  check('管理员笔记目录在 u01', aNotes.status === 200 && String(aNotes.data.relative).includes('u01'), aNotes.data.relative)
  check('成员笔记目录在 u02', mNotes.status === 200 && String(mNotes.data.relative).includes('u02'), mNotes.data.relative)
  const aFile = await call('GET', '/api/books/b1/note-files/03', null, adminCookie)
  const mFile = await call('GET', '/api/books/b1/note-files/03', null, memberCookie)
  check('管理员 03 含自己的引文', aFile.status === 200 && String(aFile.data).includes('管理员引文'))
  check('成员 03 不含管理员引文', mFile.status === 200 && !String(mFile.data).includes('管理员引文'))

  // 权限
  check('成员不能入库', (await call('POST', '/api/books/upload', {}, memberCookie)).status === 403)
  check('成员不能进管理接口', (await call('GET', '/api/admin/users', null, memberCookie)).status === 403)
  check('成员不能读 LLM 配置', (await call('GET', '/api/llm/config', null, memberCookie)).status === 403)
  check('成员不能下架书', (await call('POST', '/api/admin/books/b2/retire', { retired: true }, memberCookie)).status === 403)

  // 移除 / 全部书库 / 加回
  check('成员移除书', (await call('DELETE', '/api/books/b1', null, memberCookie)).status === 200)
  const afterRemove = await call('GET', '/api/books', null, memberCookie)
  check('移除后默认书架少一本', afterRemove.data.length === 1, `n=${afterRemove.data.length}`)
  const all = await call('GET', '/api/books?includeRemoved=1', null, memberCookie)
  check('全部书库仍能看到被移除的书', all.data.length === 2, `n=${all.data.length}`)
  check('加回书架', (await call('POST', '/api/books/b1/restore', null, memberCookie)).status === 200)
  check('加回后书架恢复', (await call('GET', '/api/books', null, memberCookie)).data.length === 2)
  const mFile2 = await call('GET', '/api/books/b1/note-files/03', null, memberCookie)
  check('加回后笔记还在', mFile2.status === 200 && String(mFile2.data).includes('九要素笔记'))

  // 下架 / 恢复
  check('管理员下架书', (await call('POST', '/api/admin/books/b2/retire', { retired: true }, adminCookie)).status === 200)
  check('下架后成员书架看不到', (await call('GET', '/api/books', null, memberCookie)).data.length === 1)
  check('下架后全部书库也看不到', (await call('GET', '/api/books?includeRemoved=1', null, memberCookie)).data.length === 1)
  check('恢复下架', (await call('POST', '/api/admin/books/b2/retire', { retired: false }, adminCookie)).status === 200)
  check('恢复后重新可见', (await call('GET', '/api/books', null, memberCookie)).data.length === 2)

  // 停用即踢下线
  check('管理员停用成员', (await call('PATCH', `/api/admin/users/${memberId}`, { status: 'disabled' }, adminCookie)).status === 200)
  check('停用后旧会话 401', (await call('GET', '/api/books', null, memberCookie)).status === 401)
  check('停用后无法再登录', (await call('POST', '/api/auth/login', { username: 'member', password: 'member-pass-123' })).status === 401)

  // 外站 Origin
  const csrf = await call('POST', '/api/categories', { name: 'x' }, adminCookie, { origin: 'https://evil.example' })
  check('外站 Origin 的写请求被拒绝', csrf.status === 403)

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
} catch (e) {
  console.error('\n测试中断：' + e.message)
  console.error(serverOut.slice(-2000))
  failed++
} finally {
  child.kill()
  await sleep(300)
  if (!failed && !KEEP) fs.rmSync(TMP, { recursive: true, force: true })
  process.exitCode = failed ? 1 : 0
}
