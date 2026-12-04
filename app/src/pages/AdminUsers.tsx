import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, friendlyError } from '../api'
import type { AdminUser } from '../types'

const fmtTime = (s: string | null) => s ? new Date(s).toLocaleString('zh-CN', { hour12: false }) : '从未'

export default function AdminUsers({ onBack }: { onBack: () => void }) {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const [form, setForm] = useState({ username: '', displayName: '', role: 'member' as 'member' | 'admin', password: '' })
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null)

  const load = async () => {
    try {
      setUsers(await api.listUsers())
      setErr('')
    } catch (e) { setErr(friendlyError(e)) } finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [])

  const create = async (e: FormEvent) => {
    e.preventDefault()
    setErr(''); setBusy('create')
    try {
      const r = await api.createUser({
        username: form.username.trim(),
        displayName: form.displayName.trim() || undefined,
        role: form.role,
        password: form.password.trim() || undefined,
      })
      setCreated({ username: r.user.username, password: r.initialPassword })
      setForm({ username: '', displayName: '', role: 'member', password: '' })
      await load()
    } catch (e2) { setErr(friendlyError(e2)) } finally { setBusy('') }
  }

  const toggleStatus = async (u: AdminUser) => {
    setBusy(u.id); setErr('')
    try {
      await api.updateUser(u.id, { status: u.status === 'active' ? 'disabled' : 'active' })
      await load()
    } catch (e) { setErr(friendlyError(e)) } finally { setBusy('') }
  }

  const reset = async (u: AdminUser) => {
    if (!confirm(`重置 ${u.username} 的口令？该用户所有设备会立即下线。`)) return
    setBusy(u.id); setErr('')
    try {
      const r = await api.resetPassword(u.id)
      setCreated({ username: u.username, password: r.initialPassword })
    } catch (e) { setErr(friendlyError(e)) } finally { setBusy('') }
  }

  const revoke = async (u: AdminUser) => {
    if (!confirm(`让 ${u.username} 的所有设备退出登录？`)) return
    setBusy(u.id); setErr('')
    try { await api.revokeSessions(u.id) } catch (e) { setErr(friendlyError(e)) } finally { setBusy('') }
  }

  return (
    <div className="auth-page">
      <div className="auth-card wide">
        <div className="admin-head">
          <div>
            <h1 className="auth-title">账号管理</h1>
            <p className="auth-sub">共 {users.length} 个账号。新账号首次登录必须改口令。</p>
          </div>
          <button className="btn ghost" onClick={onBack}>返回书架</button>
        </div>

        {err && <div className="auth-error">{err}</div>}

        {created && (
          <div className="notice">
            <b>{created.username}</b> 的初始口令：<code>{created.password}</code>
            <div className="auth-note">只显示这一次，复制给本人后关闭本提示。</div>
            <button className="btn small" onClick={() => setCreated(null)}>已复制，关闭</button>
          </div>
        )}

        <form className="admin-form inline" onSubmit={create}>
          <label className="auth-field">
            <span>用户名</span>
            <input value={form.username} onChange={e => setForm({ ...form, username: e.target.value })}
              placeholder="字母数字，2~32 位" />
          </label>
          <label className="auth-field">
            <span>显示名</span>
            <input value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })}
              placeholder="可选" />
          </label>
          <label className="auth-field">
            <span>角色</span>
            <select value={form.role} onChange={e => setForm({ ...form, role: e.target.value as 'member' | 'admin' })}>
              <option value="member">成员</option>
              <option value="admin">管理员</option>
            </select>
          </label>
          <label className="auth-field">
            <span>初始口令</span>
            <input value={form.password} onChange={e => setForm({ ...form, password: e.target.value })}
              placeholder="留空自动生成" />
          </label>
          <button className="btn" type="submit" disabled={busy === 'create' || !form.username.trim()}>
            {busy === 'create' ? '创建中…' : '创建账号'}
          </button>
        </form>

        {loading ? <p className="auth-note">加载中…</p> : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr><th>用户名</th><th>显示名</th><th>角色</th><th>状态</th><th>书架</th><th>最近登录</th><th>操作</th></tr>
              </thead>
              <tbody>
                {users.map(u => (
                  <tr key={u.id}>
                    <td>{u.username}</td>
                    <td>{u.displayName}</td>
                    <td>{u.role === 'admin' ? '管理员' : '成员'}</td>
                    <td>{u.status === 'active' ? '正常' : '已停用'}</td>
                    <td>{u.bookCount}</td>
                    <td>{fmtTime(u.lastLoginAt)}</td>
                    <td className="admin-row-actions">
                      <button className="btn small ghost" disabled={busy === u.id}
                        onClick={() => void toggleStatus(u)}>{u.status === 'active' ? '停用' : '启用'}</button>
                      <button className="btn small ghost" disabled={busy === u.id}
                        onClick={() => void reset(u)}>重置口令</button>
                      <button className="btn small ghost" disabled={busy === u.id}
                        onClick={() => void revoke(u)}>踢下线</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
