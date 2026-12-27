import { useState, type FormEvent } from 'react'
import type { Me } from '../../shared/types.ts'
import { api, errorText } from './api.ts'
import { Avatar, Dialog, ErrorText } from './ui.tsx'

export function Settings({ me, onClose }: { me: Me; onClose: () => void }) {
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    setDone(false)
    try {
      await api('/me/password', { current, password })
      setDone(true)
      setCurrent('')
      setPassword('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    try {
      await api('/logout', {})
      location.hash = ''
      window.dispatchEvent(new Event('antler:unauthorized'))
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <Dialog title="設定" onClose={onClose}>
      <div className="person"><Avatar user={me} /><span>{me.displayName}<small>{me.loginId}</small></span></div>
      <form onSubmit={submit}>
        <h3>パスワードの変更</h3>
        <input type="text" value={me.loginId} autoComplete="username" readOnly hidden />
        <label>現在のパスワード
          <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} required autoComplete="current-password" />
        </label>
        <label>新しいパスワード
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} maxLength={200} autoComplete="new-password" />
          <small>8文字以上。ほかの端末はログアウトされます</small>
        </label>
        <ErrorText>{error}</ErrorText>
        {done && <p className="success" role="status">パスワードを変更しました</p>}
        <button className="secondary" disabled={busy}>変更する</button>
      </form>
      <button className="danger" onClick={logout}>ログアウト</button>
    </Dialog>
  )
}
