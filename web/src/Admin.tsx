import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { AdminUser, Me, StorageUsage } from '../../shared/types.ts'
import { api, errorText, subscribe } from './api.ts'
import { Avatar, Dialog, ErrorText, formatSize, Icon } from './ui.tsx'

const statusLabel = { pending: '承認待ち', approved: '利用中', rejected: '却下', suspended: '停止中' }

export function Admin({ me }: { me: Me }) {
  const [users, setUsers] = useState<AdminUser[]>()
  const [storage, setStorage] = useState<StorageUsage>()
  const [error, setError] = useState('')
  const [resetting, setResetting] = useState<AdminUser>()

  const load = useCallback(async () => {
    try {
      const [users, storage] = await Promise.all([api<AdminUser[]>('/admin/users'), api<StorageUsage>('/admin/storage')])
      setUsers(users)
      setStorage(storage)
    } catch (e) {
      setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    void load()
    return subscribe((e) => { if (e.type === 'admin' || e.type === 'sync') void load() })
  }, [load])

  async function run(path: string, body: unknown, confirmText?: string) {
    if (confirmText && !confirm(confirmText)) return
    setError('')
    try {
      await api(path, body)
    } catch (e) {
      setError(errorText(e))
    }
    await load()
  }
  const status = (u: AdminUser, action: string, confirmText?: string) =>
    run(`/admin/users/${u.id}/status`, { action }, confirmText)

  const pending = users?.filter((u) => u.status === 'pending') ?? []
  const others = users?.filter((u) => u.status !== 'pending') ?? []
  const info = (u: AdminUser) => (
    <div className="person">
      <Avatar user={u} />
      <span>{u.displayName}<small>{u.loginId}・{new Date(u.createdAt).toLocaleDateString('ja-JP')} 申請</small></span>
    </div>
  )

  return (
    <>
      <header className="main-header">
        <a href="#/" className="icon-button back" aria-label="一覧に戻る"><Icon name="back" /></a><h1>ユーザ管理</h1>
      </header>
      <div className="admin">
        <ErrorText>{error}</ErrorText>
        <h2>登録申請 <span className="count">{pending.length}</span></h2>
        {users && !pending.length && <p className="empty">承認待ちの申請はありません</p>}
        {pending.map((u) => (
          <section key={u.id} className="row">
            {info(u)}
            <div className="actions">
              <button className="secondary" onClick={() => status(u, 'reject', `${u.displayName}さんの申請を却下しますか?`)}>却下</button>
              <button className="primary" onClick={() => status(u, 'approve')}>承認</button>
            </div>
          </section>
        ))}
        <h2>ユーザ <span className="count">{others.length}</span></h2>
        {others.map((u) => (
          <section key={u.id} className="row">
            {info(u)}
            <div className="tags">
              <span className={`tag ${u.status}`}>{statusLabel[u.status]}</span>
              {u.role === 'admin' && <span className="tag">管理者</span>}
            </div>
            {u.id !== me.id && (
              <details className="menu">
                <summary>操作</summary>
                <div className="actions">
                  {u.status === 'rejected' && <button className="secondary" onClick={() => status(u, 'approve')}>承認する</button>}
                  {u.status === 'suspended' && <button className="secondary" onClick={() => status(u, 'resume')}>停止を解除</button>}
                  {u.status !== 'rejected' && <button className="secondary" onClick={() => setResetting(u)}>パスワード再設定</button>}
                  {u.status === 'approved' && <>
                    <button className="secondary" onClick={() => run(`/admin/users/${u.id}/role`, { role: u.role === 'admin' ? 'user' : 'admin' },
                      u.role === 'admin' ? `${u.displayName}さんを管理者から外しますか?` : `${u.displayName}さんを管理者にしますか?`)}>
                      {u.role === 'admin' ? '管理者から外す' : '管理者にする'}
                    </button>
                    <button className="danger" onClick={() => status(u, 'suspend', `${u.displayName}さんのアカウントを停止しますか?\nすぐにログアウトされます。`)}>停止</button>
                  </>}
                </div>
              </details>
            )}
          </section>
        ))}
        {storage && <>
          <h2>共有ファイルの容量</h2>
          <p id="storage">{formatSize(storage.used)} / {formatSize(storage.total)}
            {storage.used > storage.total * 0.8 && <strong className="error"> 残りが少なくなっています</strong>}</p>
          <meter aria-labelledby="storage" value={storage.used} max={storage.total} high={storage.total * 0.8} optimum={0} />
        </>}
      </div>
      {resetting && <ResetPassword user={resetting} onClose={() => setResetting(undefined)} />}
    </>
  )
}

function ResetPassword({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  async function submit(e: FormEvent) {
    e.preventDefault()
    try {
      await api(`/admin/users/${user.id}/password`, { password })
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <Dialog title="パスワード再設定" onClose={onClose}>
      <form onSubmit={submit}>
        <p>{user.displayName}さんの新しいパスワードを決めて、本人に伝えてください。本人はログイン後に「設定」から変更できます。</p>
        <label>新しいパスワード
          <input value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} maxLength={200}
            autoComplete="off" autoCapitalize="none" spellCheck={false} />
          <small>8文字以上</small>
        </label>
        <ErrorText>{error}</ErrorText>
        <button className="primary">再設定する</button>
      </form>
    </Dialog>
  )
}
