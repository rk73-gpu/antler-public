import { useCallback, useEffect, useState } from 'react'
import type { Me } from '../../shared/types.ts'
import { api, errorText, HttpError } from './api.ts'
import { Auth } from './Auth.tsx'
import { clearDrafts } from './Composer.tsx'
import { Workspace } from './Workspace.tsx'

export function App() {
  // undefined: 確認中、null: 未ログイン
  const [me, setMe] = useState<Me | null>()
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      setMe(await api<Me>('/me'))
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) setMe(null)
      else setError(errorText(e))
    }
  }, [])

  useEffect(() => {
    void load()
    // 共有端末で、次の人に書きかけの内容が見えないようにする
    const onUnauthorized = () => { clearDrafts(); setMe(null) }
    window.addEventListener('antler:unauthorized', onUnauthorized)
    return () => window.removeEventListener('antler:unauthorized', onUnauthorized)
  }, [load])

  if (error) return <div className="splash"><p>{error}</p><button className="primary" onClick={load}>再読み込み</button></div>
  if (me === undefined) return <div className="splash" />
  if (me === null) return <Auth onLogin={load} />
  return <Workspace key={me.id} me={me} />
}
