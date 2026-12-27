import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import type { Message } from '../../shared/types.ts'
import { errorText, newClientId, sendMessage } from './api.ts'
import { ErrorText, formatSize, Icon } from './ui.tsx'

const MAX_FILES = 10
// チャンネルを切り替えても、書きかけの内容を残す(再読み込みすると消える)
const drafts = new Map<number, { body: string; files: File[] }>()
export const clearDrafts = () => drafts.clear()

export function Composer({ channelId, title, maxFileMb, onSent }: {
  channelId: number; title: string; maxFileMb: number; onSent: (m: Message) => void
}) {
  const [body, setBody] = useState(drafts.get(channelId)?.body ?? '')
  const [files, setFiles] = useState<File[]>(drafts.get(channelId)?.files ?? [])
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  // 同じ内容を再送するときは同じIDを使い、二重投稿を防ぐ
  const attempt = useRef({ key: '', id: '' })
  const sending = progress !== null

  useEffect(() => {
    if (body || files.length) drafts.set(channelId, { body, files })
    else drafts.delete(channelId)
  }, [channelId, body, files])

  useEffect(() => {
    const el = input.current!
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [body])

  function addFiles(list: Iterable<File>) {
    const incoming = [...list]
    const ok = incoming.filter((f) => f.size <= maxFileMb * 1024 * 1024)
    const next = [...files, ...ok]
    setFiles(next.slice(0, MAX_FILES))
    setError(ok.length < incoming.length ? `ファイルは1件${maxFileMb}MBまでです`
      : next.length > MAX_FILES ? `ファイルは一度に${MAX_FILES}件までです` : '')
  }

  async function send() {
    const text = body.trim()
    if (sending || (!text && !files.length)) return
    const key = JSON.stringify([text, files.map((f) => [f.name, f.size, f.lastModified])])
    if (attempt.current.key !== key) attempt.current = { key, id: newClientId() }
    setProgress(0)
    setError('')
    try {
      const message = await sendMessage(channelId, text, files, attempt.current.id, setProgress)
      attempt.current = { key: '', id: '' }
      drafts.delete(channelId)
      setBody('')
      setFiles([])
      onSent(message)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setProgress(null)
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    // 日本語の変換確定のEnterでは送らない(keyCode 229 はSafari向け)。スマホのEnterは改行にする
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (matchMedia('(pointer: coarse)').matches) return
    e.preventDefault()
    void send()
  }
  function onPaste(e: ClipboardEvent) {
    if (!e.clipboardData.files.length) return
    e.preventDefault()
    addFiles(e.clipboardData.files)
  }
  function onDrop(e: DragEvent) {
    e.preventDefault()
    if (!sending) addFiles(e.dataTransfer.files)
  }

  return (
    <div className="composer" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <ErrorText>{error}</ErrorText>
      {files.length > 0 && (
        <ul className="pending-files">
          {files.map((f, i) => (
            <li key={i}><Icon name="file" /><span>{f.name}</span><small>{formatSize(f.size)}</small>
              <button className="icon-button" aria-label={`${f.name}を外す`} disabled={sending}
                onClick={() => setFiles(files.filter((_, n) => n !== i))}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
      {sending && files.length > 0 && <progress value={progress} aria-label="送信中" />}
      <div className="composer-row">
        <input ref={picker} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files!); e.target.value = '' }} />
        <button className="icon-button" aria-label="ファイルを添付" disabled={sending} onClick={() => picker.current!.click()}><Icon name="clip" /></button>
        <textarea ref={input} rows={1} value={body} maxLength={10000} readOnly={sending} onChange={(e) => setBody(e.target.value)}
          onKeyDown={onKeyDown} onPaste={onPaste} placeholder={`${title} へのメッセージ`} aria-label="メッセージ" />
        <button className="icon-button send" aria-label="送信" disabled={sending || (!body.trim() && !files.length)}
          onPointerDown={(e) => e.preventDefault()} onClick={send}><Icon name="send" /></button>
      </div>
    </div>
  )
}
