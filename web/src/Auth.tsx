import { useState, type FormEvent } from 'react'
import { api, errorText } from './api.ts'
import { ErrorText } from './ui.tsx'

export function Auth({ onLogin }: { onLogin: () => Promise<void> }) {
  const [mode, setMode] = useState<'login' | 'register' | 'done'>('login')
  const [loginId, setLoginId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const change = (next: typeof mode) => { setMode(next); setError(''); setPassword('') }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      if (mode === 'login') {
        await api('/login', { loginId: loginId.trim(), password })
        await onLogin()
      } else {
        await api('/register', { loginId: loginId.trim(), displayName, password })
        change('done')
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="auth">
      <div className="brand"><img src="/icon.svg" alt="" /><h1>antler</h1></div>
      {mode === 'done' ? (
        <section className="card">
          <h2>申請を受け付けました</h2>
          <p>管理者が承認すると、登録したIDとパスワードでログインできます。</p>
          <button className="primary" onClick={() => change('login')}>ログイン画面へ</button>
        </section>
      ) : (
        <form className="card" onSubmit={submit}>
          <h2>{mode === 'login' ? 'ログイン' : '利用を申請する'}</h2>
          <label>ID
            <input value={loginId} onChange={(e) => setLoginId(e.target.value)} required autoComplete="username"
              autoCapitalize="none" autoCorrect="off" spellCheck={false}
              {...(mode === 'register' && { pattern: '[A-Za-z0-9._\\-]{3,32}', title: '半角英数字と . _ - で3〜32文字' })} />
            {mode === 'register' && <small>半角英数字と . _ - で3〜32文字</small>}
          </label>
          {mode === 'register' && (
            <label>表示名
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} required maxLength={40}
                autoComplete="name" />
              <small>ほかの職員に表示される名前</small>
            </label>
          )}
          <label>パスワード
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required
              minLength={mode === 'register' ? 8 : undefined} maxLength={200}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
            {mode === 'register' && <small>8文字以上</small>}
          </label>
          <ErrorText>{error}</ErrorText>
          <button className="primary" disabled={busy}>{mode === 'login' ? 'ログイン' : '申請する'}</button>
          <button type="button" className="link" onClick={() => change(mode === 'login' ? 'register' : 'login')}>
            {mode === 'login' ? 'はじめての方は利用を申請' : 'ログイン画面に戻る'}
          </button>
        </form>
      )}
    </main>
  )
}
