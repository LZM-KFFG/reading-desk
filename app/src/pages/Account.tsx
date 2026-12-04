import { useState } from 'react'
import type { FormEvent } from 'react'
import { api, friendlyError, isOfflineError } from '../api'
import type { User } from '../types'

// 服务维护：重启后进程退出，由 systemd（Restart=always）拉起
function ServicePanel() {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const restart = async () => {
    if (!window.confirm('重启阅读台服务？正在进行的请求会中断，约 3 秒后自动恢复。')) return
    setBusy(true); setMsg(''); setErr('')
    try {
      await api.restartServer()
    } catch (e) {
      // 重启瞬间连接会被切断，属于正常现象；只有明确的业务错误才当失败
      if (!isOfflineError(e)) { setErr(friendlyError(e)); setBusy(false); return }
    }
    setMsg('已发送重启指令，等待服务恢复…')
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 1000))
      try {
        const r = await fetch('/api/health', { cache: 'no-store' })
        if (r.ok) { window.location.reload(); return }
      } catch { /* 还没起来，继续等 */ }
    }
    setBusy(false)
    setMsg('')
    setErr('40 秒内没等到服务恢复，请到服务器查看：systemctl status reading-desk')
  }

  return (
    <div className="admin-form" style={{ marginTop: 24 }}>
      <h2 className="auth-title" style={{ fontSize: 16 }}>服务维护</h2>
      <p className="auth-sub">重启只会重新拉起阅读台进程，书库、数据库、登录状态都不受影响。</p>
      {err && <div className="auth-error">{err}</div>}
      {msg && <div className="notice">{msg}</div>}
      <div className="admin-actions">
        <button className="btn ghost" type="button" disabled={busy} onClick={restart}>
          {busy ? '正在重启…' : '重启服务'}
        </button>
      </div>
    </div>
  )
}

export default function Account({ user, onBack, onLogout }: {
  user: User
  onBack: () => void
  onLogout: () => void
}) {
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setErr(''); setMsg('')
    if (newPassword !== confirm) { setErr('两次输入的新口令不一致'); return }
    if (newPassword.length < 10) { setErr('新口令至少 10 位'); return }
    setBusy(true)
    try {
      await api.changePassword({ oldPassword, newPassword })
      setMsg('口令已更新，其他设备上的登录已失效。')
      setOldPassword(''); setNewPassword(''); setConfirm('')
    } catch (e2) {
      setErr(friendlyError(e2))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card wide">
        <div className="admin-head">
          <div>
            <h1 className="auth-title">我的账号</h1>
            <p className="auth-sub">{user.displayName}（{user.username}）· {user.role === 'admin' ? '管理员' : '成员'}</p>
          </div>
          <button className="btn ghost" onClick={onBack}>返回书架</button>
        </div>

        {user.mustChangePassword && (
          <div className="notice">这是管理员给你的初始口令，请先改成自己的口令。</div>
        )}

        <form onSubmit={submit} className="admin-form">
          <label className="auth-field">
            <span>当前口令</span>
            <input type="password" autoComplete="current-password" value={oldPassword}
              onChange={e => setOldPassword(e.target.value)} />
          </label>
          <label className="auth-field">
            <span>新口令</span>
            <input type="password" autoComplete="new-password" value={newPassword}
              onChange={e => setNewPassword(e.target.value)} placeholder="至少 10 位" />
          </label>
          <label className="auth-field">
            <span>再输一次</span>
            <input type="password" autoComplete="new-password" value={confirm}
              onChange={e => setConfirm(e.target.value)} />
          </label>
          {err && <div className="auth-error">{err}</div>}
          {msg && <div className="notice">{msg}</div>}
          <div className="admin-actions">
            <button className="btn" type="submit" disabled={busy || !oldPassword || !newPassword}>
              {busy ? '保存中…' : '修改口令'}
            </button>
            {user.role === 'admin' && (
              <button className="btn ghost" type="button"
                onClick={() => { window.location.hash = '#/admin/users' }}>账号管理</button>
            )}
            <button className="btn ghost danger-text" type="button" onClick={onLogout}>退出登录</button>
          </div>
        </form>

        {user.role === 'admin' && <ServicePanel />}
      </div>
    </div>
  )
}
