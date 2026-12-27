import { useState, type FormEvent } from 'react'
import type { Message } from '../../shared/types.ts'
import { api, errorText } from './api.ts'
import { Dialog, ErrorText, Icon } from './ui.tsx'

export function EditMessage({ message, onChanged, onClose }: {
  message: Message; onChanged: (m: Message) => void; onClose: () => void
}) {
  const [body, setBody] = useState(message.body)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function run(action: () => Promise<Message>, close: boolean) {
    setBusy(true)
    setError('')
    try {
      const changed = await action()
      onChanged(changed)
      if (close || changed.deleted) onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  function save(e: FormEvent) {
    e.preventDefault()
    void run(() => api<Message>(`/messages/${message.id}`, { body }, 'PATCH'), true)
  }
  function remove() {
    if (!confirm('このメッセージを削除しますか?\n添付ファイルも消え、元に戻せません。')) return
    void run(() => api<Message>(`/messages/${message.id}`, undefined, 'DELETE'), true)
  }
  function removeFile(id: string, name: string) {
    if (!confirm(`「${name}」を削除しますか?\n元に戻せません。`)) return
    void run(() => api<Message>(`/files/${id}`, undefined, 'DELETE'), false)
  }

  return (
    <Dialog title="メッセージの編集・削除" onClose={onClose}>
      <form onSubmit={save}>
        <label>本文
          <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={5} maxLength={10000} required={!message.attachments.length} />
        </label>
        <button className="primary" disabled={busy || body.trim() === message.body}>保存する</button>
      </form>
      {message.attachments.length > 0 && (
        <ul className="pending-files">
          {message.attachments.map((a) => (
            <li key={a.id}><Icon name="file" /><span>{a.name}</span>
              <button className="icon-button" disabled={busy} aria-label={`${a.name}を削除`} onClick={() => removeFile(a.id, a.name)}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
      <ErrorText>{error}</ErrorText>
      <button className="danger" disabled={busy} onClick={remove}>メッセージを削除</button>
    </Dialog>
  )
}
