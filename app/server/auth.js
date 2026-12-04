// 认证与会话：scrypt 口令、服务端会话、Cookie、登录限流、管理员接口。
import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from 'node:crypto'
import { promisify } from 'node:util'

const scryptAsync = promisify(scrypt)
const COOKIE = 'rd_sid'
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const FAKE_SALT = Buffer.from('reading-desk-fake-salt')

// ---------- 基础工具 ----------
export const sha256 = s => createHash('sha256').update(s).digest('hex')
export const parseCookies = header => {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

export async function hashPassword(pass) {
  const salt = randomBytes(16)
  const key = await scryptAsync(String(pass), salt, 64, SCRYPT)
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${Buffer.from(key).toString('base64')}`
}

export async function verifyPassword(pass, stored) {
  try {
    const [alg, N, r, p, saltB64, hashB64] = String(stored || '').split('$')
    if (alg !== 'scrypt') return false
    const salt = Buffer.from(saltB64, 'base64')
    const expected = Buffer.from(hashB64, 'base64')
    const key = await scryptAsync(String(pass), salt, expected.length, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
    })
    return timingSafeEqual(Buffer.from(key), expected)
  } catch { return false }
}

async function fakeVerify(pass) {
  // 用户不存在时也跑一次同等代价的 scrypt，避免响应时间泄露账号是否存在
  await scryptAsync(String(pass), FAKE_SALT, 64, SCRYPT)
}

export function newSessionToken() { return randomBytes(32).toString('base64url') }
export function newPassword() { return randomBytes(12).toString('base64url') }

// ---------- 请求上下文 ----------
function firstHeader(req, name) {
  const v = req.headers[name]
  return String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim().toLowerCase()
}

export function hostHeader(req) { return firstHeader(req, 'x-forwarded-host') || firstHeader(req, 'host') }

export function hostname(req) {
  let h = hostHeader(req)
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 0 ? h.slice(1, end) : h
  }
  return h.replace(/:\d+$/, '')
}

export function isLanHost(req) {
  const h = hostname(req)
  if (!h) return false
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true
  if (/^10\./.test(h)) return true
  if (/^192\.168\./.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  return false
}

export function realIp(req, trustProxy) {
  if (trustProxy) {
    const xff = firstHeader(req, 'x-forwarded-for')
    if (xff) return xff
  }
  const addr = req.socket?.remoteAddress || ''
  const v = addr.startsWith('::ffff:') ? addr.slice(7) : addr
  if (v === '::1' || v === '127.0.0.1') return null // 环回：无法区分具体客户端
  return v || null
}

export function secureCookieFor(req, config) {
  if (config.secureMode === '1') return true
  if (config.secureMode === '0') return false
  if (req.protocol === 'https') return true
  if (firstHeader(req, 'x-forwarded-proto') === 'https') return true
  return config.httpsHosts.has(hostname(req))
}

function allowedHosts(req, config) {
  const set = new Set()
  for (const raw of [req.headers.host, req.headers['x-forwarded-host']]) {
    const v = String(Array.isArray(raw) ? raw[0] : raw || '').split(',')[0].trim().toLowerCase()
    if (v) set.add(v)
  }
  for (const o of config.allowedOrigins) {
    try { set.add(new URL(o).host.toLowerCase()) } catch { /* 忽略非法配置 */ }
  }
  return set
}

export function originAllowed(req, config) {
  const origin = req.headers.origin
  if (!origin) return true
  try { return allowedHosts(req, config).has(new URL(origin).host.toLowerCase()) } catch { return false }
}

export function setSessionCookie(reply, req, config, token, maxAgeSec) {
  const parts = [`${COOKIE}=${encodeURIComponent(token)}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAgeSec}`]
  if (secureCookieFor(req, config)) parts.push('Secure')
  reply.header('set-cookie', parts.join('; '))
}

export function clearSessionCookie(reply, req, config) {
  const parts = [`${COOKIE}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0']
  if (secureCookieFor(req, config)) parts.push('Secure')
  reply.header('set-cookie', parts.join('; '))
}

export function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name || u.username,
    role: u.role,
    mustChangePassword: !!u.must_change_password,
  }
}

// ---------- 会话 ----------
export function issueSession(repo, userId, req, config) {
  const token = newSessionToken()
  const expiresAt = new Date(Date.now() + config.sessionDays * 86400e3).toISOString()
  repo.createSession({
    id: randomUUID(), userId, tokenHash: sha256(token), expiresAt,
    ip: realIp(req, config.trustProxy), userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  })
  return { token, expiresAt }
}

export function resolveSession(repo, token, config) {
  if (!token) return null
  const row = repo.getSessionByHash(sha256(token))
  if (!row) return null
  if (row.status !== 'active') return null
  const expires = Date.parse(row.expires_at)
  if (!(expires > Date.now())) {
    repo.deleteSession(row.session_id)
    return null
  }
  if (Date.now() - Date.parse(row.last_seen_at) > 3600e3) {
    const next = new Date(Date.now() + config.sessionDays * 86400e3).toISOString()
    repo.touchSession(row.session_id, next)
  }
  return {
    id: row.user_id, username: row.username, display_name: row.display_name,
    role: row.role, notes_slug: row.notes_slug, must_change_password: row.must_change_password,
    sessionId: row.session_id,
  }
}

// ---------- 登录限流（进程内） ----------
const attempts = new Map() // key -> { count, first, blockedUntil }
const WINDOW = 15 * 60e3

function bump(key, limit) {
  const now = Date.now()
  const cur = attempts.get(key)
  if (!cur || now - cur.first > WINDOW) {
    attempts.set(key, { count: 1, first: now, blockedUntil: 0 })
    return 1
  }
  cur.count++
  if (cur.count > limit) cur.blockedUntil = cur.first + WINDOW
  return cur.count
}

function blockedFor(key) {
  const cur = attempts.get(key)
  if (!cur) return 0
  const left = cur.blockedUntil - Date.now()
  return left > 0 ? Math.ceil(left / 1000) : 0
}

export const loginGuard = {
  check(username, ip) {
    const u = blockedFor('u:' + String(username).toLowerCase())
    const i = ip ? blockedFor('ip:' + ip) : 0
    return Math.max(u, i)
  },
  fail(username, ip) {
    bump('u:' + String(username).toLowerCase(), 5)
    if (ip) bump('ip:' + ip, 20)
  },
  success(username) { attempts.delete('u:' + String(username).toLowerCase()) },
  reset() { attempts.clear() },
}

// ---------- 钩子 ----------
const PUBLIC_API = new Set(['/api/health', '/api/auth/login', '/api/auth/setup', '/api/auth/me'])
const PASSWORD_ONLY = new Set(['/api/auth/me', '/api/auth/password', '/api/auth/logout'])

export function securityHeaders(config) {
  return async (req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff')
    reply.header('referrer-policy', 'same-origin')
    reply.header('x-frame-options', 'SAMEORIGIN')
    reply.header('permissions-policy', 'geolocation=(), microphone=(), camera=()')
    if (req.protocol === 'https' || firstHeader(req, 'x-forwarded-proto') === 'https' || config.httpsHosts.has(hostname(req))) {
      reply.header('strict-transport-security', 'max-age=31536000')
    }
    if (req.url.startsWith('/api/')) {
      reply.header('cache-control', 'no-store')
    }
    return payload
  }
}

export function authHook(repo, config) {
  return async (req, reply) => {
    const p = req.url.split('?')[0]
    const guarded = p.startsWith('/api') || p.startsWith('/files/') || p.startsWith('/cover/')
    if (!guarded) return
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !originAllowed(req, config)) {
      return reply.code(403).send({ error: 'bad origin' })
    }
    if (PUBLIC_API.has(p)) return

    const token = parseCookies(req.headers.cookie)[COOKIE]
    const user = resolveSession(repo, token, config)
    if (!user) return reply.code(401).send({ error: 'unauthorized' })
    req.user = user
    req.sessionId = user.sessionId

    if (user.must_change_password && !PASSWORD_ONLY.has(p)) {
      return reply.code(403).send({ error: 'password change required', code: 'password_change_required' })
    }
  }
}

export function requireAdmin(req, reply) {
  if (req.user?.role !== 'admin') {
    reply.code(403).send({ error: 'forbidden' })
    return false
  }
  return true
}

// ---------- 路由 ----------
export function registerAuthRoutes(app, { repo, config }) {
  const sendUser = (reply, user) => reply.send({ user: publicUser(user) })

  app.post('/api/auth/setup', async (req, reply) => {
    if (repo.countUsers() > 0) return reply.code(409).send({ error: '已初始化' })
    if (!isLanHost(req)) return reply.code(409).send({ error: '只能在局域网内完成初始化' })
    const username = String(req.body?.username ?? '').trim()
    const password = String(req.body?.password ?? '')
    const displayName = String(req.body?.displayName ?? '').trim() || username
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username))
      return reply.code(400).send({ error: '用户名只能包含字母、数字、点、下划线、短横线（2~32 位）' })
    if (password.length < 10) return reply.code(400).send({ error: '口令至少 10 位' })
    if (password.toLowerCase() === username.toLowerCase()) return reply.code(400).send({ error: '口令不能与用户名相同' })

    const hash = await hashPassword(password)
    const user = repo.createUser({ username, displayName, passwordHash: hash, role: 'admin', notesSlug: 'u01' })
    const { token } = issueSession(repo, user.id, req, config)
    setSessionCookie(reply, req, config, token, config.sessionDays * 86400)
    repo.touchLogin(user.id)
    repo.audit(user.id, 'setup.admin', user.id, username, realIp(req, config.trustProxy))
    return reply.code(201).send({ user: publicUser(user) })
  })

  app.post('/api/auth/login', async (req, reply) => {
    const username = String(req.body?.username ?? '').trim()
    const password = String(req.body?.password ?? '')
    if (!username || !password) return reply.code(400).send({ error: '用户名与口令必填' })
    const ip = realIp(req, config.trustProxy)
    const wait = loginGuard.check(username, ip)
    if (wait) {
      reply.header('retry-after', String(wait))
      return reply.code(429).send({ error: `尝试太频繁，请 ${Math.ceil(wait / 60)} 分钟后再试` })
    }
    const user = repo.getUserByName(username)
    if (!user) {
      await fakeVerify(password)
      loginGuard.fail(username, ip)
      return reply.code(401).send({ error: '用户名或口令错误' })
    }
    if (user.status !== 'active') {
      await fakeVerify(password)
      loginGuard.fail(username, ip)
      return reply.code(401).send({ error: '用户名或口令错误' })
    }
    const ok = await verifyPassword(password, user.password_hash)
    if (!ok) {
      loginGuard.fail(username, ip)
      return reply.code(401).send({ error: '用户名或口令错误' })
    }
    loginGuard.success(username)
    const { token } = issueSession(repo, user.id, req, config)
    setSessionCookie(reply, req, config, token, config.sessionDays * 86400)
    repo.touchLogin(user.id)
    repo.audit(user.id, 'auth.login', user.id, null, ip)
    return sendUser(reply, user)
  })

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.sessionId) repo.deleteSession(req.sessionId)
    clearSessionCookie(reply, req, config)
    return { ok: true }
  })

  app.get('/api/auth/me', async (req, reply) => {
    if (repo.countUsers() === 0) return reply.send({ needsSetup: true })
    const token = parseCookies(req.headers.cookie)[COOKIE]
    const user = resolveSession(repo, token, config)
    if (!user) return reply.code(401).send({ error: 'unauthorized' })
    req.user = user
    return sendUser(reply, user)
  })

  app.post('/api/auth/password', async (req, reply) => {
    const oldPassword = String(req.body?.oldPassword ?? '')
    const newPassword = String(req.body?.newPassword ?? '')
    const user = repo.getUserById(req.user.id)
    if (!user) return reply.code(401).send({ error: 'unauthorized' })
    if (!await verifyPassword(oldPassword, user.password_hash)) return reply.code(400).send({ error: '原口令不正确' })
    if (newPassword.length < 10) return reply.code(400).send({ error: '新口令至少 10 位' })
    if (newPassword.toLowerCase() === user.username.toLowerCase()) return reply.code(400).send({ error: '口令不能与用户名相同' })
    repo.setPassword(user.id, await hashPassword(newPassword))
    repo.deleteUserSessions(user.id, req.sessionId)
    repo.audit(user.id, 'auth.password', user.id, null, realIp(req, config.trustProxy))
    return { ok: true }
  })

  // ---------- 管理员：账号 ----------
  app.get('/api/admin/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    return repo.listUsers().map(u => ({
      id: u.id, username: u.username, displayName: u.display_name, role: u.role, status: u.status,
      bookCount: u.book_count, createdAt: u.created_at, lastLoginAt: u.last_login_at,
    }))
  })

  app.post('/api/admin/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const username = String(req.body?.username ?? '').trim()
    const displayName = String(req.body?.displayName ?? '').trim() || username
    const role = req.body?.role === 'admin' ? 'admin' : 'member'
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username))
      return reply.code(400).send({ error: '用户名只能包含字母、数字、点、下划线、短横线（2~32 位）' })
    if (repo.getUserByName(username)) return reply.code(400).send({ error: '用户名已存在' })
    const initialPassword = String(req.body?.password || newPassword())
    if (initialPassword.length < 10) return reply.code(400).send({ error: '口令至少 10 位' })

    let n = repo.countUsers() + 1
    let slug = `u${String(n).padStart(2, '0')}`
    while (repo.db.prepare('SELECT 1 FROM users WHERE notes_slug=?').get(slug)) slug = `u${String(++n).padStart(2, '0')}`

    const user = repo.createUser({
      username, displayName, passwordHash: await hashPassword(initialPassword),
      role, notesSlug: slug, mustChange: 1,
    })
    repo.audit(req.user.id, 'user.create', user.id, `${username}/${role}`, realIp(req, config.trustProxy))
    return reply.code(201).send({ user: publicUser(user), initialPassword })
  })

  app.patch('/api/admin/users/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const target = repo.getUserById(req.params.id)
    if (!target) return reply.code(404).send({ error: '用户不存在' })
    const patch = {}
    if (req.body?.displayName !== undefined) patch.display_name = String(req.body.displayName).trim().slice(0, 40)
    if (req.body?.role !== undefined) {
      if (!['admin', 'member'].includes(req.body.role)) return reply.code(400).send({ error: 'role 只能是 admin/member' })
      patch.role = req.body.role
    }
    if (req.body?.status !== undefined) {
      if (!['active', 'disabled'].includes(req.body.status)) return reply.code(400).send({ error: 'status 只能是 active/disabled' })
      patch.status = req.body.status
    }
    const demoting = (patch.role && patch.role !== 'admin' && target.role === 'admin')
      || (patch.status === 'disabled' && target.role === 'admin' && target.status === 'active')
    if (demoting && repo.countActiveAdmins() <= 1) return reply.code(409).send({ error: '不能停用或降级最后一个管理员' })

    const user = repo.updateUser(target.id, patch)
    if (patch.status === 'disabled') repo.deleteUserSessions(target.id)
    repo.audit(req.user.id, 'user.update', target.id, JSON.stringify(patch), realIp(req, config.trustProxy))
    return { user: publicUser(user) }
  })

  app.post('/api/admin/users/:id/reset-password', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const target = repo.getUserById(req.params.id)
    if (!target) return reply.code(404).send({ error: '用户不存在' })
    const initialPassword = newPassword()
    repo.setPassword(target.id, await hashPassword(initialPassword), { mustChange: 1 })
    repo.deleteUserSessions(target.id)
    repo.audit(req.user.id, 'user.reset', target.id, null, realIp(req, config.trustProxy))
    return { ok: true, initialPassword }
  })

  app.post('/api/admin/users/:id/revoke-sessions', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const target = repo.getUserById(req.params.id)
    if (!target) return reply.code(404).send({ error: '用户不存在' })
    repo.deleteUserSessions(target.id)
    repo.audit(req.user.id, 'user.revoke', target.id, null, realIp(req, config.trustProxy))
    return { ok: true }
  })

  // ---------- 管理员：重启服务 ----------
  // 这里只负责「退出进程」，由守护进程（systemd Restart=always）重新拉起。
  // 没有守护进程时（比如本机双击 vbs 启动的），退出就再也回不来，所以直接拒绝。
  app.post('/api/admin/restart', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const managedBy = process.env.MANAGED_BY || (process.env.INVOCATION_ID ? 'systemd' : '')
    if (!managedBy) {
      return reply.code(409).send({ error: '当前进程不是由 systemd 托管，无法自动拉起；请手动重启服务' })
    }
    repo.audit(req.user.id, 'server.restart', null, null, realIp(req, config.trustProxy))
    // 先把响应发出去，再退出；500ms 足够让连接写完
    reply.send({ ok: true, managedBy })
    setTimeout(() => {
      console.log('[admin] 收到重启指令，进程退出，等待守护进程拉起')
      process.exit(0)
    }, 500)
  })

  // ---------- 管理员：书库元数据（无物理删除） ----------
  app.get('/api/admin/books', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    return repo.listAssets({ includeRetired: true })
  })

  app.patch('/api/admin/books/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const asset = repo.getAsset(req.params.id)
    if (!asset) return reply.code(404).send({ error: 'book not found' })
    const patch = {}
    if (req.body?.title !== undefined) patch.title = String(req.body.title).trim().slice(0, 200)
    if (req.body?.author !== undefined) patch.author = String(req.body.author).trim().slice(0, 100)
    const updated = repo.updateAsset(asset.id, patch)
    repo.audit(req.user.id, 'book.update', asset.id, JSON.stringify(patch), realIp(req, config.trustProxy))
    return updated
  })

  app.post('/api/admin/books/:id/retire', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const asset = repo.getAsset(req.params.id)
    if (!asset) return reply.code(404).send({ error: 'book not found' })
    const retired = req.body?.retired !== false
    repo.retireAsset(asset.id, retired)
    repo.audit(req.user.id, retired ? 'book.retire' : 'book.restore', asset.id, null, realIp(req, config.trustProxy))
    return { ok: true, retired }
  })
}

export { COOKIE }
