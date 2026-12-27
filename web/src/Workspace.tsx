import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdminUser, Channel, Me } from '../../shared/types.ts'
import { Admin } from './Admin.tsx'
import { api, connectEvents, errorText, subscribe } from './api.ts'
import { ChannelView } from './ChannelView.tsx'
import { NewChannel } from './NewChannel.tsx'
import { Search } from './Search.tsx'
import { Settings } from './Settings.tsx'
import { Avatar, channelTitle, Icon } from './ui.tsx'

/** 端末の「戻る」で画面を戻れるよう、表示中の画面をURLの # に持たせる */
function useHash() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onChange = () => setHash(location.hash)
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

const activity = (c: Channel) => c.lastMessage?.createdAt ?? c.createdAt

export function Workspace({ me }: { me: Me }) {
  const hash = useHash()
  const [channels, setChannels] = useState<Channel[]>()
  const [pending, setPending] = useState(0)
  const [online, setOnline] = useState(true)
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState<'new' | 'search' | 'settings' | null>(null)
  const latest = useRef(0)

  // #/c/チャンネル または #/c/チャンネル/m/メッセージ(検索結果から開いたとき)
  const route = /^#\/c\/(\d+)(?:\/m\/(\d+))?$/.exec(hash)
  const channelId = Number(route?.[1] ?? 0)
  const targetId = Number(route?.[2] ?? 0)
  const isAdmin = me.role === 'admin'
  const showAdmin = isAdmin && hash === '#/admin'

  const loadChannels = useCallback(async () => {
    const request = ++latest.current
    try {
      const list = await api<Channel[]>('/channels')
      if (request !== latest.current) return // より新しい取得があれば、そちらを使う
      setChannels(list)
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const loadPending = useCallback(async () => {
    if (!isAdmin) return
    const users = await api<AdminUser[]>('/admin/users').catch(() => null)
    if (users) setPending(users.filter((u) => u.status === 'pending').length)
  }, [isAdmin])

  useEffect(() => {
    void loadChannels()
    void loadPending()
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = subscribe((e) => {
      if (e.type === 'admin' || e.type === 'sync') void loadPending()
      if (e.type === 'admin') return
      // 続けて届いた通知は1回の取得にまとめる
      clearTimeout(timer)
      timer = setTimeout(loadChannels, 150)
    })
    const disconnect = connectEvents(setOnline)
    return () => { clearTimeout(timer); unsubscribe(); disconnect() }
  }, [loadChannels, loadPending])

  const unread = channels?.reduce((n, c) => n + c.unread, 0) ?? 0
  useEffect(() => {
    document.title = unread ? `(${unread}) antler` : 'antler'
    return () => { document.title = 'antler' }
  }, [unread])

  const channel = channels?.find((c) => c.id === channelId)
  const sorted = [...(channels ?? [])].sort((a, b) => activity(b) - activity(a))
  const rooms = sorted.filter((c) => c.name)
  const directs = sorted.filter((c) => !c.name)

  const item = (c: Channel) => {
    const partner = c.members.find((m) => m.id !== me.id)
    const last = c.lastMessage
    return (
      <a key={c.id} href={`#/c/${c.id}`} className={`channel ${c.id === channelId ? 'active' : ''} ${c.unread ? 'unread' : ''}`}
        aria-current={c.id === channelId ? 'page' : undefined}>
        {c.name || !partner ? <span className="hash" aria-hidden="true">#</span> : <Avatar user={partner} />}
        <span className="channel-text">
          <span className="channel-name">{channelTitle(c, me.id)}</span>
          {last && <span className="preview">{last.kind === 'text' && `${last.user.displayName}: `}{last.deleted ? '削除されました' : last.body || last.attachments[0]?.name}</span>}
        </span>
        {c.unread > 0 && <span className="badge" aria-label={`未読${c.unread}件`}>{c.unread > 99 ? '99+' : c.unread}</span>}
      </a>
    )
  }

  return (
    <div className={`workspace ${channelId || showAdmin ? 'show-main' : ''}`}>
      <nav className="sidebar" aria-label="チャンネル">
        <header>
          <img src="/icon.svg" alt="" /><h1>antler</h1>
          <button className="icon-button" aria-label="検索" onClick={() => setDialog('search')}><Icon name="search" /></button>
          <button className="icon-button" aria-label="チャンネルを作成" onClick={() => setDialog('new')}><Icon name="plus" /></button>
        </header>
        <div className="channel-list">
          {isAdmin && (
            <a href="#/admin" className={`channel ${showAdmin ? 'active' : ''} ${pending ? 'unread' : ''}`}>
              <span className="hash"><Icon name="shield" /></span>
              <span className="channel-text"><span className="channel-name">ユーザ管理</span></span>
              {pending > 0 && <span className="badge" aria-label={`承認待ち${pending}件`}>{pending}</span>}
            </a>
          )}
          {error && !channels && <p className="empty">{error}<button className="link" onClick={loadChannels}>再読み込み</button></p>}
          {channels && !channels.length && (
            <p className="empty">まだチャンネルがありません。<button className="link" onClick={() => setDialog('new')}>最初のチャンネルを作成</button></p>
          )}
          {rooms.length > 0 && <><h2>チャンネル</h2>{rooms.map(item)}</>}
          {directs.length > 0 && <><h2>ダイレクトメッセージ</h2>{directs.map(item)}</>}
        </div>
        <button className="profile" onClick={() => setDialog('settings')}>
          <Avatar user={me} /><span>{me.displayName}<small>設定・ログアウト</small></span>
        </button>
      </nav>
      <main className="main">
        {!online && <p className="offline" role="status">接続が切れています。再接続しています…</p>}
        {showAdmin ? <Admin me={me} />
          : channel ? <ChannelView key={`${channel.id}/${targetId}`} channel={channel} me={me} targetId={targetId} />
          : channelId && channels ? <div className="placeholder"><p>チャンネルが見つかりません</p><a href="#/">一覧に戻る</a></div>
          : <div className="placeholder"><img src="/icon.svg" alt="" /><p>チャンネルを選んでください</p></div>}
      </main>
      {dialog === 'new' && (
        <NewChannel me={me} onClose={() => setDialog(null)}
          onCreated={async (id) => { await loadChannels(); setDialog(null); location.hash = `#/c/${id}` }} />
      )}
      {dialog === 'search' && <Search me={me} onClose={() => setDialog(null)} />}
      {dialog === 'settings' && <Settings me={me} onClose={() => setDialog(null)} />}
    </div>
  )
}
