import { useState } from 'react'
import type { FormEvent } from 'react'
import { api, friendlyError } from '../api'
import type { User } from '../types'

export default function Login({ needsSetup, onLogin }: {
  needsSetup: boolean
  onLogin: (u: User) => void
}) {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setErr('')
    if (needsSetup && password !== confirm) { setErr('两次输入的口令不一致'); return }
    if (password.length < 10) { setErr('口令至少 10 位'); return }
    setBusy(true)
    try {
      const r = needsSetup
        ? await api.setup({ username, password, displayName: displayName || undefined })
        : await api.login({ username, password })
      onLogin(r.user)
    } catch (e2) {
      setErr(friendlyError(e2))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <h1 className="auth-title">阅读台</h1>
        <p className="auth-sub">
          {needsSetup ? '第一次使用，先创建管理员账号。这个账号可以给家人建号。' : '登录后继续读你的书。'}
        </p>

        <label className="auth-field">
          <span>用户名</span>
          <input autoFocus autoComplete="username" value={username}
            onChange={e => setUsername(e.target.value)} placeholder={needsSetup ? '例如 louis' : ''} />
        </label>

        {needsSetup && (
          <label className="auth-field">
            <span>显示名（可选）</span>
            <input value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="书架上显示的名字" />
          </label>
        )}

        <label className="auth-field">
          <span>口令</span>
          <input type="password" autoComplete={needsSetup ? 'new-password' : 'current-password'}
            value={password} onChange={e => setPassword(e.target.value)} placeholder="至少 10 位" />
        </label>

        {needsSetup && (
          <label className="auth-field">
            <span>再输一次</span>
            <input type="password" autoComplete="new-password" value={confirm}
              onChange={e => setConfirm(e.target.value)} />
          </label>
        )}

        {err && <div className="auth-error">{err}</div>}

        <button className="btn auth-submit" type="submit" disabled={busy || !username || !password}>
          {busy ? '请稍候…' : needsSetup ? '创建管理员并进入' : '登录'}
        </button>

        <p className="auth-note">
          {needsSetup
            ? '初始化只能在局域网内完成；创建后请立刻记住口令，公网入口不提供注册。'
            : '没有账号？让管理员在「账号管理」里创建。'}
        </p>
      </form>
    </div>
  )
}
