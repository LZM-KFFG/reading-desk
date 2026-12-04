import { useCallback, useEffect, useState } from 'react'
import Shelf from './pages/Shelf'
import Reader from './pages/Reader'
import DevView from './pages/DevView'
import SysView from './pages/SysView'
import Login from './pages/Login'
import Account from './pages/Account'
import AdminUsers from './pages/AdminUsers'
import { api } from './api'
import type { User } from './types'
import { loadThemeState, applyTheme } from './theme'

function useHash() {
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const f = () => setHash(window.location.hash)
    window.addEventListener('hashchange', f)
    return () => window.removeEventListener('hashchange', f)
  }, [])
  return hash
}

export default function App() {
  const hash = useHash()
  const [user, setUser] = useState<User | null>(null)
  const [needsSetup, setNeedsSetup] = useState(false)
  const [loading, setLoading] = useState(true)

  // 启动时应用持久化的自定义主题（开发者视图的调色结果）
  useEffect(() => {
    const st = loadThemeState()
    applyTheme(st.mode, st.colors)
  }, [])

  useEffect(() => {
    let alive = true
    api.me()
      .then(r => { if (!alive) return; setUser(r.user); setNeedsSetup(!!r.needsSetup) })
      .catch(() => { /* 服务未启动，登录页会提示 */ })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [])

  // 任意接口返回 401 时退回登录页；登录/初始化接口自身不派发
  useEffect(() => {
    const f = () => setUser(null)
    window.addEventListener('rd:unauthorized', f)
    return () => window.removeEventListener('rd:unauthorized', f)
  }, [])

  const logout = useCallback(async () => {
    try { await api.logout() } catch { /* 会话可能已失效 */ }
    setUser(null)
    window.location.hash = ''
  }, [])

  if (loading) return <div className="auth-loading">正在连接阅读台…</div>
  if (!user) return <Login needsSetup={needsSetup} onLogin={u => { setUser(u); setNeedsSetup(false) }} />

  if (hash === '#/account') return <Account user={user} onBack={() => { window.location.hash = '' }} onLogout={() => void logout()} />
  if (hash === '#/admin/users') {
    if (user.role !== 'admin') return <div className="auth-loading">没有权限访问该页面</div>
    return <AdminUsers onBack={() => { window.location.hash = '' }} />
  }

  const m = hash.match(/^#\/read\/([\w-]+)$/)
  if (hash === '#/dev') return <DevView onBack={() => { window.location.hash = '' }} />
  if (hash === '#/sys') return <SysView onBack={() => { window.location.hash = '' }} onOpenBook={id => { window.location.hash = `#/read/${id}` }} />
  if (m) return <Reader key={m[1]} bookId={m[1]} onBack={() => { window.location.hash = '' }} />
  return <Shelf user={user} onOpen={id => { window.location.hash = `#/read/${id}` }} />
}
