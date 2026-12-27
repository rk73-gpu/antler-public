import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import type { Attachment, Channel, Me, Message, User } from '../../shared/types.ts'
import { api, errorText, subscribe } from './api.ts'
import { Composer } from './Composer.tsx'
import { Avatar, channelTitle, Dialog, ErrorText, formatDay, formatSize, formatTime, Icon } from './ui.tsx'
import { EditMessage } from './EditMessage.tsx'
import { UserPicker } from './UserPicker.tsx'

type Page = { messages: Message[]; more: boolean; rev: number }
const GROUP_MS = 5 * 60 * 1000

function merge(a: Message[], b: Message[]) {
  const map = new Map(a.map((m) => [m.id, m]))
  // 応答と通知は前後して届くことがあるため、revの大きいほうを残す
  for (const m of b) if (m.rev >= (map.get(m.id)?.rev ?? 0)) map.set(m.id, m)
  return [...map.values()].sort((x, y) => x.id - y.id)
}

/** targetIdがあるときは、そのメッセージの前後から表示する */
export function ChannelView({ channel, me, targetId }: { channel: Channel; me: Me; targetId: number }) {
  const [messages, setMessages] = useState<Message[]>()
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [showMembers, setShowMembers] = useState(false)
  const [away, setAway] = useState(false)
  const [selected, setSelected] = useState<Message>()
  // 過去の一部だけを表示していて、最新までつながっていない状態
  const [detached, setDetached] = useState(targetId > 0)
  const detachedRef = useRef(targetId > 0)
  const scroller = useRef<HTMLDivElement>(null)
  const loadingOlder = useRef(false)
  // 途切れなく取得できている最新のID。新着通知だけで進めると、切断中の分を飛ばしてしまう
  const synced = useRef<number | null>(null)
  const syncedRev = useRef(0)
  const syncing = useRef<Promise<void> | null>(null)
  const path = `/channels/${channel.id}`

  const add = useCallback((list: Message[]) => setMessages((prev) => merge(prev ?? [], list)), [])
  // 編集・削除は、表示中のメッセージにだけ反映する
  const update = useCallback((list: Message[]) => setMessages((prev) =>
    prev && merge(prev, list.filter((m) => prev.some((p) => p.id === m.id)))), [])
  const attach = useCallback((more: boolean) => { detachedRef.current = more; setDetached(more) }, [])

  const sync = useCallback(async () => {
    // 実行中の取得が終わってから、もう一度取り直す
    while (syncing.current) await syncing.current
    const run = async () => {
      try {
        if (synced.current === null) {
          const page = await api<Page>(`${path}/messages${targetId ? `?before=${targetId + 1}` : ''}`)
          const newer = targetId ? await api<Page>(`${path}/messages?after=${targetId}`) : null
          setMore(page.more)
          add([...page.messages, ...(newer?.messages ?? [])])
          synced.current = newer?.messages.at(-1)?.id ?? page.messages.at(-1)?.id ?? 0
          syncedRev.current = page.rev
          attach(newer?.more ?? false)
        } else {
          let page: Page
          do {
            page = await api<Page>(`${path}/changes?since=${syncedRev.current}`)
            update(page.messages)
            syncedRev.current = page.rev
          } while (page.more)
          if (detachedRef.current) return setError('')
          do {
            page = await api<Page>(`${path}/messages?after=${synced.current}`)
            add(page.messages)
            synced.current = page.messages.at(-1)?.id ?? synced.current
          } while (page.more)
        }
        setError('')
      } catch (e) {
        setError(errorText(e))
      }
    }
    syncing.current = run()
    await syncing.current
    syncing.current = null
  }, [path, add, update, attach, targetId])

  useEffect(() => {
    void sync()
    return subscribe((e) => {
      // 最初の読み込み中に届いた変更は、読み込み後に取り直す
      const mine = (e.type === 'message' || e.type === 'message-changed') && e.message.channelId === channel.id
      if (e.type === 'sync' || (mine && synced.current === null)) void sync()
      else if (e.type === 'message' && e.message.channelId === channel.id && !detachedRef.current) add([e.message])
      else if (e.type === 'message-changed' && e.message.channelId === channel.id) update([e.message])
    })
  }, [sync, add, update, channel.id])

  // 検索結果から開いたメッセージを画面の中央に出す
  const found = !!messages?.some((m) => m.id === targetId)
  useEffect(() => {
    if (found) document.getElementById(`m${targetId}`)?.scrollIntoView({ block: 'center' })
  }, [found, targetId])

  // 画面を見ている間だけ既読にする
  const lastId = messages?.at(-1)?.id ?? 0
  useEffect(() => {
    if (!lastId) return
    const markRead = () => {
      if (document.visibilityState === 'visible') api(`${path}/read`, { messageId: lastId }).catch(() => {})
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [lastId, path])

  async function loadOlder() {
    if (loadingOlder.current || !more || !messages?.length) return
    loadingOlder.current = true
    try {
      const page = await api<Page>(`${path}/messages?before=${messages[0].id}`)
      setMore(page.more)
      add(page.messages)
    } catch (e) {
      setError(errorText(e))
    } finally {
      loadingOlder.current = false
    }
  }

  async function loadNewer() {
    if (loadingOlder.current || synced.current === null) return
    loadingOlder.current = true
    try {
      const page = await api<Page>(`${path}/messages?after=${synced.current}`)
      const el = scroller.current!
      const fromTop = el.scrollHeight + el.scrollTop
      flushSync(() => add(page.messages))
      // 下端基準の並びなので、下に足した分だけ位置を戻して、読んでいた場所を保つ
      el.scrollTop = fromTop - el.scrollHeight
      synced.current = page.messages.at(-1)?.id ?? synced.current
      attach(page.more)
      if (!page.more) void sync()
    } catch (e) {
      setError(errorText(e))
    } finally {
      loadingOlder.current = false
    }
  }

  function onScroll() {
    // 並びを下端基準にしているため、scrollTop は最新位置が0で、さかのぼるほど負になる
    const el = scroller.current!
    setAway(el.scrollTop < -300)
    if (el.scrollHeight + el.scrollTop - el.clientHeight < 400) void loadOlder()
  }
  const toLatest = () => {
    if (detachedRef.current) location.hash = `#/c/${channel.id}`
    else scroller.current?.scrollTo({ top: 0 })
  }

  return (
    <>
      <header className="main-header">
        <a href="#/" className="icon-button back" aria-label="一覧に戻る"><Icon name="back" /></a>
        <h1>{channel.name && <span className="hash">#</span>}{channelTitle(channel, me.id)}</h1>
        <button className="members-button" onClick={() => setShowMembers(true)} aria-label={`メンバー${channel.members.length}人`}>
          <Icon name="people" />{channel.members.length}
        </button>
      </header>
      <div className="timeline" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="メッセージ">
        <div>
          {more && <button className="link older" onClick={loadOlder}>以前のメッセージを読み込む</button>}
          {messages?.map((m, i) => {
            const prev = messages[i - 1]
            const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString()
            const grouped = !newDay && prev.kind === 'text' && prev.user.id === m.user.id && m.createdAt - prev.createdAt < GROUP_MS
            return (
              <Fragment key={m.id}>
                {newDay && <div className="day"><span>{formatDay(m.createdAt)}</span></div>}
                {m.kind === 'system'
                  ? <p className="system">{m.user.displayName}さんが{m.body}<time>{formatTime(m.createdAt)}</time></p>
                  : <MessageRow message={m} grouped={grouped} target={m.id === targetId}
                      onSelect={m.user.id === me.id && !m.deleted ? () => setSelected(m) : undefined} />}
              </Fragment>
            )
          })}
          {detached && messages && <button className="link older newer" onClick={loadNewer}>続きを読み込む</button>}
        </div>
      </div>
      {(away || detached) && <button className="to-latest" onClick={toLatest}><Icon name="down" />最新へ</button>}
      <ErrorText>{error}</ErrorText>
      <Composer channelId={channel.id} title={channelTitle(channel, me.id)} maxFileMb={me.maxFileMb}
        onSent={(m) => { if (!detachedRef.current) add([m]); requestAnimationFrame(toLatest) }} />
      {showMembers && <Members channel={channel} me={me} onClose={() => setShowMembers(false)} />}
      {selected && <EditMessage message={messages?.find((m) => m.id === selected.id) ?? selected}
        onChanged={(m) => update([m])} onClose={() => setSelected(undefined)} />}
    </>
  )
}

function MessageRow({ message: m, grouped, target, onSelect }: {
  message: Message; grouped: boolean; target: boolean; onSelect?: () => void
}) {
  return (
    <article id={`m${m.id}`} className={`message ${grouped ? 'grouped' : ''} ${target ? 'target' : ''}`}>
      {grouped ? <time className="side-time">{formatTime(m.createdAt)}</time> : <Avatar user={m.user} />}
      <div className="message-main">
        {!grouped && <header><strong>{m.user.displayName}</strong><time>{formatTime(m.createdAt)}</time></header>}
        {m.deleted && <p className="deleted">このメッセージは削除されました</p>}
        {m.body && <p className="body">{linkify(m.body)}</p>}
        {m.attachments.map((a) => <AttachmentView key={a.id} file={a} />)}
        {m.edited && <small>(編集済み)</small>}
      </div>
      {onSelect && <button className="icon-button message-menu" aria-label="メッセージを編集・削除" onClick={onSelect}><Icon name="more" /></button>}
    </article>
  )
}

function linkify(text: string) {
  return text.split(/(https?:\/\/[^\s<>"'、。「」()]+)/).map((part, i) =>
    i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a> : part)
}

function AttachmentView({ file }: { file: Attachment }) {
  const url = `/api/files/${file.id}`
  return (
    <div className="attachment">
      {file.view === 'image' && (
        <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={file.name} loading="lazy" /></a>
      )}
      {file.view === 'audio' && <audio controls preload="metadata" src={url} aria-label={file.name} />}
      <a className="file" href={`${url}?download`} download={file.name}>
        <Icon name="file" /><span>{file.name}</span><small>{formatSize(file.size)}</small><Icon name="down" />
      </a>
    </div>
  )
}

function Members({ channel, me, onClose }: { channel: Channel; me: Me; onClose: () => void }) {
  const [inviting, setInviting] = useState(false)
  const [selected, setSelected] = useState<number[]>([])
  const [name, setName] = useState(channel.name)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const canManage = channel.ownerId === me.id || me.role === 'admin'

  async function run(action: () => Promise<unknown>, done?: () => void) {
    setBusy(true)
    setError('')
    try {
      await action()
      done?.()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const invite = () => run(() => api(`/channels/${channel.id}/members`, { userIds: selected }), onClose)
  const rename = (e: FormEvent) => {
    e.preventDefault()
    void run(() => api(`/channels/${channel.id}`, { name }, 'PATCH'), onClose)
  }
  const remove = (user: User) => {
    if (!confirm(`${user.displayName}さんをメンバーから外しますか?\nこれまでの内容も見られなくなります。`)) return
    void run(() => api(`/channels/${channel.id}/members/${user.id}`, undefined, 'DELETE'))
  }
  const leave = () => {
    if (!confirm(channel.members.length === 1
      ? 'あなたが最後のメンバーです。退出すると、メッセージとファイルはすべて削除され、元に戻せません。退出しますか?'
      : '退出しますか?\nこれまでの内容は見られなくなり、招待し直されても以前の分は表示されません。')) return
    void run(() => api(`/channels/${channel.id}/members/${me.id}`, undefined, 'DELETE'), () => { location.hash = '#/' })
  }

  if (inviting) {
    return (
      <Dialog title="メンバーを招待" onClose={onClose}>
        <p className="note">招待した人には、これまでのメッセージとファイルは表示されません。</p>
        <UserPicker exclude={channel.members.map((m) => m.id)} selected={selected} onChange={setSelected} />
        <ErrorText>{error}</ErrorText>
        <button className="primary" disabled={busy || !selected.length} onClick={invite}>
          {selected.length ? `${selected.length}人を招待` : '招待する人を選んでください'}
        </button>
      </Dialog>
    )
  }
  return (
    <Dialog title={`メンバー(${channel.members.length}人)`} onClose={onClose}>
      {canManage && (
        <form className="search-form" onSubmit={rename}>
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={50} aria-label="チャンネル名" placeholder="チャンネル名" />
          <button className="secondary" disabled={busy || name.trim() === channel.name}>名前を変更</button>
        </form>
      )}
      <ErrorText>{error}</ErrorText>
      <button className="secondary" onClick={() => setInviting(true)}><Icon name="plus" />メンバーを招待</button>
      <div className="picker-list">
        {channel.members.map((m) => (
          <div key={m.id} className="person"><Avatar user={m} /><span>{m.displayName}<small>{m.loginId}{m.id === channel.ownerId && '・チャンネルの管理者'}</small></span>
            {canManage && m.id !== me.id && <button className="secondary" disabled={busy} aria-label={`${m.displayName}さんを外す`} onClick={() => remove(m)}>外す</button>}
          </div>
        ))}
      </div>
      <button className="danger" disabled={busy} onClick={leave}>チャンネルから退出</button>
    </Dialog>
  )
}
