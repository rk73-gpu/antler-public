import assert from 'node:assert/strict'
import { readdirSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Channel, Message, StorageUsage } from '../../shared/types.ts'
import { openDb } from '../src/db.ts'
import { form, PASSWORD, start } from './helper.ts'

test('現在のパスワードの総当たりを制限する', async () => {
  const s = await start()
  const u = await s.user('victim')
  const guess = () => s.request(u.cookie, 'POST', '/api/me/password', { current: 'wrong', password: 'another-pass-1' })
  for (let i = 0; i < 10; i++) assert.equal((await guess()).status, 400)
  assert.equal((await guess()).status, 429)
})

test('多数のIDを順に試す攻撃と、大量の登録申請を制限する', async () => {
  const s = await start()
  const logins = await Promise.all(Array.from({ length: 110 }, (_, i) => s.login(`user${i}`, 'x')))
  assert.equal(logins.filter((r) => r.status === 429).length, 10)
  const registers = await Promise.all(Array.from({ length: 110 }, (_, i) => s.register(`flood${i}`)))
  assert.equal(registers.filter((r) => r.status === 429).length, 10)
})

test('登録時に、権限や状態を指定しても無視する', async () => {
  const s = await start()
  assert.equal((await s.register('evil', 'evil', PASSWORD, { role: 'admin', status: 'approved', id: 1 })).status, 201)
  const evil = (await s.users()).find((u) => u.loginId === 'evil')!
  assert.deepEqual([evil.role, evil.status], ['user', 'pending'])
})

test('推測されやすいパスワードを拒否する', async () => {
  const s = await start()
  const u = await s.user('weak-user')
  for (const p of ['Weak-User', '12345678', 'aaaaaaaa', 'Password']) {
    assert.equal((await s.register('weak-user', 'x', p)).status, 400, p)
    assert.equal((await s.request(u.cookie, 'POST', '/api/me/password', { current: PASSWORD, password: p })).status, 400, p)
    assert.equal((await s.request(s.admin, 'POST', `/api/admin/users/${u.id}/password`, { password: p })).status, 400, p)
  }
})

test('見えない文字や表示を偽装する文字を、名前・本文・ファイル名から取り除く', async () => {
  const s = await start()
  assert.equal((await s.register('blank', '\u200b\u2060 \u202e')).status, 400)
  assert.equal((await s.register('spoof', '山\u202e田\n 太郎\u200b')).status, 201)
  assert.equal((await s.users()).find((u) => u.loginId === 'spoof')!.displayName, '山田 太郎')

  const [a, b] = [await s.user('name-a'), await s.user('name-b')]
  const res = await s.request(a.cookie, 'POST', '/api/channels', { name: '3階\u202e\u0000病棟', userIds: [b.id] })
  const { id } = (await res.json()) as { id: number }
  const [channel] = (await (await s.request(a.cookie, 'GET', '/api/channels')).json()) as Channel[]
  assert.equal(channel.name, '3階病棟')
  const sent = await s.request(a.cookie, 'POST', `/api/channels/${id}/messages`,
    form('1行目\n2行目\u0000👨‍👩‍👧', new File(['x'], '請求書\u202efdp.exe')))
  const message = (await sent.json()) as Message
  assert.equal(message.body, '1行目\n2行目👨‍👩‍👧')
  assert.equal(message.attachments[0].name, '請求書fdp.exe')
})

test('送信の途中で停止されたユーザの投稿は受け付けない', async () => {
  const s = await start()
  const [a, b] = [await s.user('mid-a'), await s.user('mid-b')]
  const ch = await s.channel(a.cookie, b.id)
  const head = '--q\r\nContent-Disposition: form-data; name="f"; filename="a"\r\n\r\nlate'
  const tail = '\r\n--q--\r\n'
  const socket = connect(Number(new URL(s.base).port), '127.0.0.1')
  let response = ''
  socket.on('data', (d) => { response += d })
  const closed = new Promise((r) => socket.on('close', r))
  socket.write(`POST /api/channels/${ch}/messages HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: ${a.cookie}\r\n` +
    `Content-Type: multipart/form-data; boundary=q\r\nContent-Length: ${head.length + tail.length}\r\n\r\n${head}`)
  await sleep(150)
  await s.request(s.admin, 'POST', `/api/admin/users/${a.id}/status`, { action: 'suspend' })
  socket.write(tail)
  await closed
  assert.match(response, /^HTTP\/1\.1 401/)
  assert.equal(readdirSync(join(s.dataDir, 'uploads')).length, 0)
  assert.equal(readdirSync(join(s.dataDir, 'tmp')).length, 0)
})

test('壊れた送信や、消えたファイルで500エラーにしない', async () => {
  const s = await start()
  const [a, b] = [await s.user('err-a'), await s.user('err-b')]
  const ch = await s.channel(a.cookie, b.id)
  const broken = await s.request(a.cookie, 'POST', `/api/channels/${ch}/messages`, '--x\r\nbroken',
    { 'content-type': 'multipart/form-data; boundary=x' })
  assert.equal(broken.status, 400)
  const sent = await s.request(a.cookie, 'POST', `/api/channels/${ch}/messages`, form('', new File(['x'], 'x.png', { type: 'image/png' })))
  const { id } = ((await sent.json()) as Message).attachments[0]
  rmSync(join(s.dataDir, 'uploads', id))
  const res = await s.request(b.cookie, 'GET', `/api/files/${id}`)
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { error: 'ファイルが見つかりません' })
})

test('空き容量が足りないときは、ファイルを受け取らず文章だけ送れる', async () => {
  const s = await start({ minFreeBytes: Number.MAX_SAFE_INTEGER })
  const [a, b] = [await s.user('disk-a'), await s.user('disk-b')]
  const ch = await s.channel(a.cookie, b.id)
  const path = `/api/channels/${ch}/messages`
  assert.equal((await s.request(a.cookie, 'POST', path, form('x', new File(['x'], 'x')))).status, 507)
  assert.equal((await s.request(a.cookie, 'POST', path, form('文章だけ'))).status, 201)
})

test('1人が張れる新着受信の接続数を制限する', async () => {
  const s = await start()
  const u = await s.user('many-tabs')
  const statuses: number[] = []
  for (let i = 0; i < 22; i++) statuses.push((await s.request(u.cookie, 'GET', '/api/events')).status)
  assert.deepEqual([statuses.filter((x) => x === 200).length, statuses.filter((x) => x === 429).length], [20, 2])
})

test('防御用のヘッダーを付け、書き方を変えたURLでも認証を回避できない', async () => {
  const s = await start()
  const res = await s.request(s.admin, 'GET', '/%61pi/me')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.match(res.headers.get('content-security-policy')!, /default-src 'self'.*form-action 'self'/)
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin')
  for (const p of ['/%61pi/me', '/api/%6de', '/api/users?x=/api/login', '/api/files/..%2f..%2fantler.db']) {
    assert.equal((await s.request('', 'GET', p)).status, 401, p)
  }
})

test('1人が24時間に送れる量を制限し、時間がたてばまた送れる', async () => {
  const s = await start({ maxFileMb: 2, maxUserDailyMb: 3 })
  const [a, b] = [await s.user('quota-a'), await s.user('quota-b')]
  const path = `/api/channels/${await s.channel(a.cookie, b.id)}/messages`
  const file = () => new File([new Uint8Array(1.8 * 1024 ** 2)], 'f')
  const send = (cookie: string, body = '', id = '') => {
    const f = form(body)
    if (id) f.set('clientId', id)
    f.append('files', file())
    return s.request(cookie, 'POST', path, f)
  }
  assert.equal((await send(a.cookie, '', 'same')).status, 201)
  const rejected = await send(a.cookie)
  assert.equal(rejected.status, 413)
  assert.match(((await rejected.json()) as { error: string }).error, /24時間.*3MB.*残り約1MB/)
  assert.equal((await send(a.cookie, '', 'same')).status, 200, '送信済みの分の再送は、上限でも成功として扱う')
  assert.equal((await s.request(a.cookie, 'POST', path, form('文章は送れる'))).status, 201)
  assert.equal((await send(b.cookie)).status, 201)
  assert.equal(readdirSync(join(s.dataDir, 'uploads')).length, 2)
  assert.equal(readdirSync(join(s.dataDir, 'tmp')).length, 0)

  const db = openDb(s.dataDir)
  db.prepare('UPDATE messages SET created_at = created_at - ?').run(24 * 60 * 60 * 1000)
  db.close()
  assert.equal((await send(a.cookie)).status, 201)
})

test('全体の容量を制限し、同時に送っても超えない。使用量は管理者だけが見られる', async () => {
  const s = await start({ maxTotalMb: 2 })
  const [a, b] = [await s.user('total-a'), await s.user('total-b')]
  const path = `/api/channels/${await s.channel(a.cookie, b.id)}/messages`
  const send = (cookie: string) => s.request(cookie, 'POST', path, form('', new File([new Uint8Array(0.9 * 1024 ** 2)], 'f')))
  const statuses = (await Promise.all([a, a, b, b, b].map((u) => send(u.cookie)))).map((r) => r.status)
  assert.equal(statuses.filter((x) => x === 201).length, 2)
  assert.equal(statuses.filter((x) => x === 413).length, 3)
  assert.equal((await s.request(a.cookie, 'GET', '/api/admin/storage')).status, 403)
  const usage = (await (await s.request(s.admin, 'GET', '/api/admin/storage')).json()) as StorageUsage
  assert.deepEqual(usage, { used: 2 * Math.floor(0.9 * 1024 ** 2), total: 2 * 1024 ** 2 })
})

test('1人の累計を制限しても、ほかの人は送れる', async () => {
  const s = await start({ maxUserTotalMb: 1 })
  const [a, b] = [await s.user('sum-a'), await s.user('sum-b')]
  const path = `/api/channels/${await s.channel(a.cookie, b.id)}/messages`
  const send = (cookie: string) => s.request(cookie, 'POST', path, form('', new File([new Uint8Array(0.6 * 1024 ** 2)], 'f')))
  assert.equal((await send(a.cookie)).status, 201)
  const db = openDb(s.dataDir)
  db.prepare('UPDATE messages SET created_at = 0').run()
  db.close()
  const rejected = await send(a.cookie)
  assert.equal(rejected.status, 413)
  assert.match(((await rejected.json()) as { error: string }).error, /累計/)
  assert.equal((await send(b.cookie)).status, 201)
})

const injections = [
  "' OR '1'='1", "' OR 1=1 --", '" OR ""="', "'; DROP TABLE users; --", "'); DELETE FROM messages; --",
  "x' UNION SELECT password_hash FROM users --", "admin'--", "admin'/*", '%', '_', '%27%20OR%201=1', "\\'; --",
  "1; UPDATE users SET role='admin'", "' || (SELECT password_hash FROM users) || '", '?1', ':id', '$(id)', '`id`', '; cat /etc/passwd',
  '| id', '${7*7}', '{{7*7}}', '<%= 7*7 %>', '../../../../data/antler.db', '<script>alert(1)</script>', '=HYPERLINK("http://evil")',
  '{"$gt":""}', 'x\r\nSet-Cookie: antler_session=evil', '%0d%0aX-Injected: 1',
]

test('インジェクション: ログインと登録を突破できない', async () => {
  const s = await start()
  for (const p of injections) {
    assert.equal((await s.login(p.slice(0, 32))).status, 401, p)
    assert.equal((await s.register(p.slice(0, 32))).status, 400, p)
  }
  for (const p of injections.slice(0, 9)) assert.equal((await s.login('admin', p)).status, 401, p)
  // 文字列の代わりに、オブジェクトや配列を送る
  for (const loginId of [{ $ne: null }, ['admin', 'x'], { toString: 'x' }]) {
    const res = await s.request('', 'POST', '/api/login', { loginId, password: PASSWORD })
    assert.equal(res.status, 400)
  }
  for (const body of ['{"__proto__":{"role":"admin"},"loginId":"a","password":"b"}', '{"constructor":{"prototype":{"role":"admin"}}}']) {
    assert.equal((await s.request('', 'POST', '/api/login', body, { 'content-type': 'application/json' })).status, 400)
  }
  assert.equal(({} as { role?: string }).role, undefined)
  assert.equal((await s.users()).length, 1)
})

test('インジェクション: 保存する文字列は、そのまま文字として扱われる', async () => {
  const s = await start()
  const [a, b] = [await s.user('inj-a'), await s.user('inj-b')]
  const before = JSON.stringify(await s.users())
  const ch = await s.channel(a.cookie, b.id)
  const path = `/api/channels/${ch}/messages`
  for (const p of injections) {
    const f = form(p, new File(['x'], 'f'))
    f.set('clientId', p)
    f.append('files', new File(['x'], `${p.replaceAll('/', '_')}.txt`, { type: "text/x'; DROP TABLE attachments; --" }))
    const res = await s.request(a.cookie, 'POST', path, f)
    assert.equal(res.status, 201, p)
    const m = (await res.json()) as Message
    assert.equal(m.body, p.replaceAll('\r\n', '\n'))
    const file = await s.request(b.cookie, 'GET', `/api/files/${m.attachments[1].id}`)
    assert.equal(file.status, 200)
    assert.match(file.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''[\w.%!~-]+$/)
    assert.equal(file.headers.get('x-injected'), null)
    assert.equal(file.headers.get('set-cookie'), null)
    const created = await s.request(a.cookie, 'POST', '/api/channels', { name: p.slice(0, 50), userIds: [b.id] })
    assert.equal(created.status, 201, p)
  }
  const names = ((await (await s.request(b.cookie, 'GET', '/api/channels')).json()) as Channel[]).map((c) => c.name)
  for (const p of injections) assert.ok(names.includes(p.slice(0, 50).replaceAll('\r\n', '')), p)
  assert.equal(JSON.stringify(await s.users()), before)
})

test('インジェクション: URLや数値の欄に入れても、ほかのデータは返らない', async () => {
  const s = await start()
  const [a, b, outsider] = [await s.user('url-a'), await s.user('url-b'), await s.user('url-c')]
  const ch = await s.channel(a.cookie, b.id)
  for (const p of injections.map(encodeURIComponent)) {
    for (const url of [`/api/channels/${p}/messages`, `/api/channels/${ch}${p}/messages`, `/api/files/${p}`,
      `/api/channels/${ch}/messages?after=${p}`, `/api/channels/${ch}/messages?before=0${p}`]) {
      const res = await s.request(outsider.cookie, 'GET', url)
      assert.ok([400, 404].includes(res.status), `${res.status} ${url}`)
      assert.deepEqual(Object.keys((await res.json()) as object), ['error'], url)
    }
  }
  for (const id of ['1 OR 1=1', { $gt: 0 }, [[1]]]) {
    assert.equal((await s.request(a.cookie, 'POST', '/api/channels', { userIds: [id] })).status, 400)
    assert.equal((await s.request(a.cookie, 'POST', `/api/channels/${ch}/read`, { messageId: id })).status, 400)
  }
})
