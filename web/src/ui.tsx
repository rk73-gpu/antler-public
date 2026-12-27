import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { Channel, User } from '../../shared/types.ts'

const paths = {
  back: 'M15 5l-7 7 7 7',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  send: 'M4 12l16-8-6 16-3-7-7-1z',
  clip: 'M20 11l-8.500 8.500a5 5 0 01-7-7L13 4a3.300 3.300 0 014.700 4.700L9 17.300a1.600 1.600 0 01-2.300-2.300L14.500 7',
  people: 'M9 11a3.500 3.500 0 100-7 3.500 3.500 0 000 7zM2.500 20c0-4 3-6 6.500-6s6.500 2 6.500 6M16 4.500a3.500 3.500 0 010 6M18 14.500c2.200.8 3.500 2.600 3.500 5.500',
  shield: 'M12 3l7.500 3v5.500c0 4.500-3 8-7.500 9.500-4.500-1.500-7.500-5-7.500-9.500V6L12 3zM9 12l2.200 2.200L15.200 10',
  down: 'M12 5v14M6 13l6 6 6-6',
  file: 'M7 3h7l5 5v13H7zM14 3v5h5',
  search: 'M10.500 17a6.500 6.500 0 100-13 6.500 6.500 0 000 13zM15.500 15.500L20 20',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
}

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>
  )
}

export function Avatar({ user }: { user: User }) {
  return <span className={`avatar c${user.id % 8}`} aria-hidden="true">{[...user.displayName][0]}</span>
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  // 要素が消える前に閉じないと、ブラウザが元のボタンへフォーカスを戻せないため、useEffectではなくこちらを使う
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={(e) => e.target === ref.current && onClose()}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button className="icon-button" aria-label="閉じる" onClick={onClose}><Icon name="close" /></button></header>
        {children}
      </div>
    </dialog>
  )
}

export const ErrorText = ({ children }: { children: string }) =>
  children ? <p className="error" role="alert">{children}</p> : null

export function channelTitle(channel: Pick<Channel, 'name' | 'members'>, meId: number) {
  return channel.name || channel.members.filter((m) => m.id !== meId).map((m) => m.displayName).join('、') || '(自分だけ)'
}

export const formatTime = (t: number) => new Date(t).toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit' })

export function formatDay(t: number) {
  const day = new Date(t)
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (day.toDateString() === today.toDateString()) return '今日'
  if (day.toDateString() === yesterday.toDateString()) return '昨日'
  const year = day.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  return day.toLocaleDateString('ja-JP', { year, month: 'long', day: 'numeric', weekday: 'short' })
}

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${Math.ceil(n / 1024)} KB`
  return n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`
}
