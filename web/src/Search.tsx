import { useState, type FormEvent } from 'react'
import type { Me, SearchResult } from '../../shared/types.ts'
import { api, errorText } from './api.ts'
import { channelTitle, Dialog, ErrorText, formatDay, formatTime } from './ui.tsx'

type Page = { results: SearchResult[]; more: boolean }

export function Search({ me, onClose }: { me: Me; onClose: () => void }) {
  const [query, setQuery] = useState('')
  // 入力途中の文字と区別するため、検索した言葉も結果と一緒に持つ
  const [found, setFound] = useState<Page & { query: string }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load(q: string, previous: SearchResult[]) {
    setBusy(true)
    setError('')
    try {
      const before = previous.length ? `&before=${previous.at(-1)!.message.id}` : ''
      const page = await api<Page>(`/search?q=${encodeURIComponent(q)}${before}`)
      setFound({ query: q, results: [...previous, ...page.results], more: page.more })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!busy) void load(query, [])
  }

  return (
    <Dialog title="検索" onClose={onClose}>
      <form className="search-form" onSubmit={submit}>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} required maxLength={100} autoFocus
          placeholder="メッセージとファイル名" aria-label="検索する言葉" />
        <button className="primary" disabled={busy}>検索</button>
      </form>
      <ErrorText>{error}</ErrorText>
      <div className="results" role="region" aria-label="検索結果" aria-live="polite">
        {found && !found.results.length && <p className="empty">「{found.query}」は見つかりませんでした</p>}
        {found?.results.map(({ channel, message: m }) => (
          <a key={m.id} href={`#/c/${channel.id}/m/${m.id}`} onClick={onClose}>
            <small>{channel.name && '#'}{channelTitle(channel, me.id)}・{formatDay(m.createdAt)} {formatTime(m.createdAt)}</small>
            <strong>{m.user.displayName}</strong>
            <span>{m.body}</span>
            {m.attachments.map((a) => <span key={a.id}>📎 {a.name}</span>)}
          </a>
        ))}
        {found?.more && <button className="link" disabled={busy} onClick={() => load(found.query, found.results)}>さらに表示</button>}
      </div>
    </Dialog>
  )
}
