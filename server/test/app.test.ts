import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { AdminUser, Channel, Message, Me, ServerEvent, User } from '../../shared/types.ts'
import { buildApp } from '../src/app.ts'

const PASSWORD = 'password-123'
let dataDir: string
let app: Awaited<ReturnType<typeof buildApp>>
let base: string
let admin: Client

class Client {
  cookie = ''
  id = 0
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const form = body instanceof FormData
    const res = await fetch(base + path, {
      method,
      headers: { cookie: this.cookie, ...(body && !form ? { 'content-type': 'application/json' } : {}), ...headers },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    })
    const set = res.headers.getSetCookie()[0]
    if (set) this.cookie = set.split(';')[0]
    return res
  }
  async json<T>(path: string) {
    const res = await this.req('GET', path)
    assert.equal(res.status, 200, path)
    return (await res.json()) as T
  }
  async login(loginId: string, password = PASSWORD) {
    const res = await this.req('POST', '/api/login', { loginId, password })
    if (res.ok) this.id = (await this.json<Me>('/api/me')).id
    return res
  }
  post(channelId: number, body: string, files: File[] = [], clientId?: string) {
    const form = new FormData()
    form.set('body', body)
    if (clientId) form.set('clientId', clientId)
    for (const f of files) form.append('files', f)
    return this.req('POST', `/api/channels/${channelId}/messages`, form)
  }
  async messages(channelId: number, query = '') {
    return this.json<{ messages: Message[]; more: boolean }>(`/api/channels/${channelId}/messages${query}`)
  }
  async createChannel(name: string, ...others: Client[]) {
    const res = await this.req('POST', '/api/channels', { name, userIds: others.map((o) => o.id) })
    assert.ok(res.ok)
    return ((await res.json()) as { id: number }).id
  }
}

const register = (loginId: string) =>
  new Client().req('POST', '/api/register', { loginId, displayName: `名前 ${loginId}`, password: PASSWORD })

const findUser = async (loginId: string) =>
  (await admin.json<AdminUser[]>('/api/admin/users')).find((u) => u.loginId === loginId)!

const act = (id: number, action: string) => admin.req('POST', `/api/admin/users/${id}/status`, { action })

async function newUser(loginId: string) {
  assert.equal((await register(loginId)).status, 201)
  assert.equal((await act((await findUser(loginId)).id, 'approve')).status, 200)
  const c = new Client()
  assert.equal((await c.login(loginId)).status, 200)
  return c
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'antler-test-'))
  app = await buildApp({ dataDir, adminPassword: PASSWORD, maxFileMb: 2 })
  base = await app.listen({ host: '127.0.0.1', port: 0 })
  admin = new Client()
  assert.equal((await admin.login('admin')).status, 200)
})

after(async () => {
  await app.close()
  rmSync(dataDir, { recursive: true })
})

test('申請は承認されるまでログインできず、却下・停止も反映される', async () => {
  assert.equal((await register('flow')).status, 201)
  assert.equal((await register('FLOW')).status, 409)
  const c = new Client()
  assert.equal((await c.login('flow')).status, 403)
  const { id } = await findUser('flow')
  assert.equal((await act(id, 'reject')).status, 200)
  assert.equal((await c.login('flow')).status, 403)
  assert.equal((await act(id, 'approve')).status, 200)
  assert.equal((await act(id, 'approve')).status, 409)
  assert.equal((await c.login('flow', 'wrong-password')).status, 401)
  assert.equal((await c.login('flow')).status, 200)
  assert.equal((await act(id, 'suspend')).status, 200)
  assert.equal((await c.req('GET', '/api/me')).status, 401)
  assert.equal((await c.login('flow')).status, 403)
})

test('未ログインと一般ユーザは、保護されたAPIを使えない', async () => {
  const guest = new Client()
  for (const p of ['/api/me', '/api/users', '/api/channels', '/api/events', '/api/files/x', '/api/admin/users']) {
    assert.equal((await guest.req('GET', p)).status, 401, p)
  }
  const user = await newUser('plain')
  assert.equal((await user.req('GET', '/api/admin/users')).status, 403)
  assert.equal((await user.req('POST', `/api/admin/users/${user.id}/role`, { role: 'admin' })).status, 403)
  assert.equal((await user.req('POST', `/api/admin/users/${admin.id}/password`, { password: PASSWORD })).status, 403)
  assert.equal((await admin.req('POST', `/api/admin/users/${admin.id}/status`, { action: 'suspend' })).status, 400)
})

test('ログアウト後は同じCookieを使えず、他サイトからの書き込みは拒否する', async () => {
  const c = await newUser('logout')
  const old = c.cookie
  assert.equal((await c.req('POST', '/api/logout', undefined, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await c.req('POST', '/api/logout', undefined, { origin: base })).status, 200)
  c.cookie = old
  assert.equal((await c.req('GET', '/api/me')).status, 401)
})

test('ログインの連続失敗を制限する', async () => {
  const c = new Client()
  for (let i = 0; i < 10; i++) assert.equal((await c.login('nobody')).status, 401)
  assert.equal((await c.login('nobody')).status, 429)
})

test('パスワード変更で、ほかの端末はログアウトされる', async () => {
  const a = await newUser('pw-user')
  const b = new Client()
  await b.login('pw-user')
  assert.equal((await a.req('POST', '/api/me/password', { current: 'bad', password: 'new-password' })).status, 400)
  assert.equal((await a.req('POST', '/api/me/password', { current: PASSWORD, password: 'new-password' })).status, 200)
  assert.equal((await a.req('GET', '/api/me')).status, 200)
  assert.equal((await b.req('GET', '/api/me')).status, 401)
  assert.equal((await b.login('pw-user', 'new-password')).status, 200)
})

test('途中参加者には、招待前のメッセージもファイルも見せない', async () => {
  const [a, b, c, outsider] = await Promise.all(['h-a', 'h-b', 'h-c', 'h-out'].map(newUser))
  const ch = await a.createChannel('履歴', b)
  const old = (await (await a.post(ch, '招待前', [new File(['secret'], '秘密.txt')])).json()) as Message
  const oldFile = `/api/files/${old.attachments[0].id}`
  assert.equal((await b.req('GET', oldFile)).status, 200)
  assert.equal((await c.req('GET', oldFile)).status, 404)
  assert.equal((await outsider.req('GET', `/api/channels/${ch}/messages`)).status, 404)
  assert.equal((await outsider.post(ch, 'x')).status, 404)
  assert.equal((await outsider.req('POST', `/api/channels/${ch}/members`, { userIds: [outsider.id] })).status, 404)

  // 作成者ではないメンバーが招待する
  assert.equal((await b.req('POST', `/api/channels/${ch}/members`, { userIds: [c.id] })).status, 200)
  await a.post(ch, '招待後')
  for (const q of ['', '?after=0', '?before=999999']) {
    const { messages, more } = await c.messages(ch, q)
    assert.deepEqual(messages.map((m) => m.body), ['名前 h-cさんを招待しました', '招待後'], q)
    assert.equal(more, false)
  }
  assert.equal((await c.req('GET', oldFile)).status, 404)
  const mine = (await c.json<Channel[]>('/api/channels')).find((x) => x.id === ch)!
  assert.equal(mine.unread, 1)
  assert.equal(mine.lastMessage!.body, '招待後')
  assert.equal(mine.members.length, 3)
  assert.equal((await a.messages(ch)).messages.length, 4)

  // もう一度招待しても、見える範囲は変わらない
  await a.req('POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  assert.equal((await c.messages(ch)).messages.length, 2)
})

test('招待直後は、過去の内容が一覧にも出ない', async () => {
  const [a, b, c] = await Promise.all(['i-a', 'i-b', 'i-c'].map(newUser))
  const ch = await a.createChannel('', b)
  await a.post(ch, '見せない内容')
  await a.req('POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  const [mine] = await c.json<Channel[]>('/api/channels')
  assert.ok(!JSON.stringify(mine).includes('見せない内容'))
  assert.equal(mine.unread, 0)
})

test('承認済みユーザだけを指定でき、1対1は重複して作られない', async () => {
  const [a, b] = await Promise.all(['c-a', 'c-b'].map(newUser))
  await register('c-pending')
  const pending = (await findUser('c-pending')).id
  assert.equal((await a.req('POST', '/api/channels', { userIds: [pending] })).status, 400)
  assert.equal((await a.req('POST', '/api/channels', { userIds: [a.id] })).status, 400)
  const ch = await a.createChannel('', b)
  assert.equal(await b.createChannel('', a), ch)
  assert.equal((await a.req('POST', `/api/channels/${ch}/members`, { userIds: [pending] })).status, 400)
  assert.ok(!(await a.json<User[]>('/api/users')).some((u) => u.id === pending))
})

test('履歴をページに分けて取得でき、未読と再送が正しく扱われる', async () => {
  const [a, b] = await Promise.all(['p-a', 'p-b'].map(newUser))
  const ch = await a.createChannel('長い', b)
  for (let i = 0; i < 60; i++) await a.post(ch, `m${i}`)
  const latest = await b.messages(ch)
  assert.equal(latest.messages.length, 50)
  assert.equal(latest.more, true)
  assert.equal(latest.messages.at(-1)!.body, 'm59')
  const older = await b.messages(ch, `?before=${latest.messages[0].id}`)
  assert.equal(older.messages.length, 11)
  assert.equal(older.more, false)

  const unread = async () => (await b.json<Channel[]>('/api/channels'))[0].unread
  assert.equal(await unread(), 60)
  await b.req('POST', `/api/channels/${ch}/read`, { messageId: latest.messages.at(-1)!.id })
  assert.equal(await unread(), 0)
  // 大きすぎる値を送っても、その後のメッセージは未読になる
  await b.req('POST', `/api/channels/${ch}/read`, { messageId: 999_999 })
  const first = (await (await a.post(ch, '再送', [new File(['x'], 'x')], 'cid')).json()) as Message
  const again = (await (await a.post(ch, '再送', [new File(['x'], 'x')], 'cid')).json()) as Message
  assert.equal(first.id, again.id)
  assert.equal(await unread(), 1)
  assert.equal((await a.post(ch, '   ')).status, 400)
  assert.equal((await a.post(ch, 'あ'.repeat(10_001))).status, 400)
})

test('ファイルは日本語名と中身が保たれ、危険な形式は必ずダウンロードになる', async () => {
  const [a, b] = await Promise.all(['f-a', 'f-b'].map(newUser))
  const ch = await a.createChannel('', b)
  const bytes = crypto.getRandomValues(new Uint8Array(65_536))
  const big = Buffer.concat(Array(24).fill(bytes)) // 1.5MB
  const res = await a.post(ch, '', [
    new File([big], '検査 (1).bin'),
    new File(['<script>alert(1)</script>'], 'a.html', { type: 'text/html' }),
    new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }),
    new File([bytes], 'a.png', { type: 'image/png' }),
    new File([bytes], 'a.m4a', { type: 'audio/mp4' }),
    new File([], 'empty.txt'),
  ])
  assert.equal(res.status, 201)
  const { attachments } = (await res.json()) as Message
  assert.deepEqual(attachments.map((x) => x.view), ['file', 'file', 'file', 'image', 'audio', 'file'])
  assert.equal(attachments[0].name, '検査 (1).bin')
  const get = (i: number, q = '', h = {}) => b.req('GET', `/api/files/${attachments[i].id}${q}`, undefined, h)

  const bin = await get(0)
  assert.ok(Buffer.from(await bin.arrayBuffer()).equals(big))
  assert.match(bin.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''%E6%A4%9C%E6%9F%BB%20%281%29\.bin$/)
  for (const i of [1, 2]) {
    const r = await get(i)
    assert.equal(r.headers.get('content-type'), 'application/octet-stream')
    assert.match(r.headers.get('content-disposition')!, /^attachment/)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  }
  assert.match((await get(3)).headers.get('content-disposition')!, /^inline/)
  assert.match((await get(3, '?download')).headers.get('content-disposition')!, /^attachment/)

  const part = await get(4, '', { range: 'bytes=10-19' })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 10-19/65536')
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(10, 20))
  assert.deepEqual(new Uint8Array(await (await get(4, '', { range: 'bytes=-5' })).arrayBuffer()), bytes.slice(-5))
  assert.equal((await get(4, '', { range: 'bytes=70000-' })).status, 416)
  assert.equal((await get(5)).status, 200)
  assert.equal((await get(3, '', { 'if-none-match': `"${attachments[3].id}"` })).status, 304)
})

test('上限を超えるファイルは拒否し、残骸を残さない', async () => {
  const [a, b] = await Promise.all(['l-a', 'l-b'].map(newUser))
  const ch = await a.createChannel('', b)
  const count = () => readdirSync(join(dataDir, 'uploads')).length + readdirSync(join(dataDir, 'tmp')).length
  const n = count()
  const res = await a.post(ch, 'x', [new File(['ok'], 'ok'), new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big')])
  assert.equal(res.status, 413)
  assert.match(((await res.json()) as { error: string }).error, /2MB/)
  assert.equal((await a.post(ch, 'x', Array.from({ length: 11 }, () => new File(['x'], 'x')))).status, 413)
  assert.equal(count(), n)
  assert.equal((await b.messages(ch)).messages.length, 1)
})

test('新着はメンバーだけにすぐ届き、停止すると接続が切れる', async () => {
  const [a, b, outsider] = await Promise.all(['s-a', 's-b', 's-out'].map(newUser))
  const listen = async (c: Client) => {
    const res = await c.req('GET', '/api/events')
    assert.equal(res.headers.get('content-type'), 'text/event-stream')
    const events: ServerEvent[] = []
    const done = (async () => {
      let buf = ''
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        buf += chunk
        const blocks = buf.split('\n\n')
        buf = blocks.pop()!
        for (const x of blocks) if (x.startsWith('data: ')) events.push(JSON.parse(x.slice(6)))
      }
    })()
    return { events, done }
  }
  const sb = await listen(b)
  const so = await listen(outsider)
  const ch = await a.createChannel('SSE', b)
  await a.post(ch, 'こんにちは')
  await act(b.id, 'suspend')
  await act(outsider.id, 'suspend')
  await Promise.all([sb.done, so.done])
  assert.deepEqual(sb.events.map((e) => e.type), ['channels', 'message'])
  assert.equal(sb.events[1].type === 'message' && sb.events[1].message.body, 'こんにちは')
  assert.deepEqual(so.events, [])
})
