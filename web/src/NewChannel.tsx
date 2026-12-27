import { useState, type FormEvent } from 'react'
import type { Me } from '../../shared/types.ts'
import { api, errorText } from './api.ts'
import { Dialog, ErrorText } from './ui.tsx'
import { UserPicker } from './UserPicker.tsx'

export function NewChannel({ me, onClose, onCreated }: {
  me: Me; onClose: () => void; onCreated: (id: number) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [selected, setSelected] = useState<number[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const { id } = await api<{ id: number }>('/channels', { name, userIds: selected })
      await onCreated(id)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Dialog title="チャンネルを作成" onClose={onClose}>
      <form onSubmit={submit}>
        <label>チャンネル名(任意)
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={50} placeholder="例: 3階病棟" />
          <small>空欄なら、相手の名前で表示されます</small>
        </label>
        <UserPicker exclude={[me.id]} selected={selected} onChange={setSelected} />
        <ErrorText>{error}</ErrorText>
        <button className="primary" disabled={busy || !selected.length}>
          {selected.length ? `${selected.length}人と作成` : '相手を選んでください'}
        </button>
      </form>
    </Dialog>
  )
}
