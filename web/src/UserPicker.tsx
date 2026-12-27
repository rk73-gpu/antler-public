import { useEffect, useState } from 'react'
import type { User } from '../../shared/types.ts'
import { api, errorText } from './api.ts'
import { Avatar, ErrorText } from './ui.tsx'

export function UserPicker({ exclude, selected, onChange }: {
  exclude: number[]; selected: number[]; onChange: (ids: number[]) => void
}) {
  const [users, setUsers] = useState<User[]>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    api<User[]>('/users').then(setUsers, (e) => setError(errorText(e)))
  }, [])

  const q = query.trim().toLowerCase()
  const candidates = users?.filter((u) => !exclude.includes(u.id))
  const shown = candidates?.filter((u) => `${u.displayName} ${u.loginId}`.toLowerCase().includes(q))
  return (
    <div className="picker">
      <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="名前またはIDで検索" aria-label="名前またはIDで検索" />
      <ErrorText>{error}</ErrorText>
      <div className="picker-list">
        {shown?.map((u) => (
          <label key={u.id} className="person">
            <input type="checkbox" checked={selected.includes(u.id)}
              onChange={(e) => onChange(e.target.checked ? [...selected, u.id] : selected.filter((id) => id !== u.id))} />
            <Avatar user={u} /><span>{u.displayName}<small>{u.loginId}</small></span>
          </label>
        ))}
        {shown && !shown.length && <p className="empty">{candidates!.length ? '該当する人がいません' : '追加できる人がいません'}</p>}
      </div>
    </div>
  )
}
