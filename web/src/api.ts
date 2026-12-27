import type { Message, ServerEvent } from '../../shared/types.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const OFFLINE = 'サーバに接続できません。電波を確認してください'

export async function api<T = unknown>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, body === undefined ? { method: method === 'POST' ? 'GET' : method } : {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new HttpError(0, OFFLINE)
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') window.dispatchEvent(new Event('antler:unauthorized'))
    throw new HttpError(res.status, data?.error ?? 'サーバでエラーが発生しました')
  }
  return data as T
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'エラーが発生しました')

// crypto.randomUUID はHTTPでは使えないため、getRandomValues で作る
export const newClientId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')

/** 進み具合を表示するため、fetchではなくXMLHttpRequestで送る */
export function sendMessage(
  channelId: number, body: string, files: File[], clientId: string, onProgress: (ratio: number) => void,
) {
  return new Promise<Message>((resolve, reject) => {
    const form = new FormData()
    form.set('body', body)
    form.set('clientId', clientId)
    for (const f of files) form.append('files', f)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/channels/${channelId}/messages`)
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onerror = () => reject(new HttpError(0, OFFLINE))
    xhr.onload = () => {
      if (xhr.status < 300 && xhr.response) return resolve(xhr.response)
      if (xhr.status === 401) window.dispatchEvent(new Event('antler:unauthorized'))
      reject(new HttpError(xhr.status, xhr.response?.error ?? '送信できませんでした'))
    }
    xhr.send(form)
  })
}

type Listener = (e: ServerEvent | { type: 'sync' }) => void
const listeners = new Set<Listener>()

export function subscribe(fn: Listener) {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

const emit: Listener = (e) => listeners.forEach((fn) => fn(e))

/** サーバからの新着通知につなぐ。(再)接続時と画面復帰時は sync を流し、取りこぼしを取り直させる */
export function connectEvents(onOnline: (online: boolean) => void) {
  let source: EventSource
  let retry: ReturnType<typeof setTimeout> | undefined
  const open = () => {
    clearTimeout(retry)
    source = new EventSource('/api/events')
    source.onopen = () => { onOnline(true); emit({ type: 'sync' }) }
    source.onmessage = (e) => emit(JSON.parse(e.data))
    source.onerror = () => {
      onOnline(false)
      if (source.readyState !== EventSource.CLOSED) return // ブラウザが自動で再接続する
      api('/me').catch(() => {}) // ログアウト済みなら、ここでログイン画面に戻る
      retry = setTimeout(open, 3000)
    }
  }
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return
    if (source.readyState === EventSource.CLOSED) open()
    else emit({ type: 'sync' })
  }
  open()
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    clearTimeout(retry)
    source.close()
    document.removeEventListener('visibilitychange', onVisible)
  }
}
