import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Channel, Message, SearchResult, StorageUsage } from '../../shared/types.ts'
import { migrations, openDb } from '../src/db.ts'
import { form, start } from './helper.ts'

type Server = Awaited<ReturnType<typeof start>>
type U = { id: number; cookie: string }

async function setup(names = ['a', 'b', 'c', 'out']) {
  const s = await start()
  const users: U[] = []
  for (const n of names) users.push(await s.user(`user-${n}`))
  const json = async <T>(u: U, path: string) => (await (await s.request(u.cookie, 'GET', path)).json()) as T
  const status = async (u: U, method: string, path: string, body?: unknown) => (await s.request(u.cookie, method, path, body)).status
  const post = async (u: U, ch: number, body: string, ...files: File[]) => {
    const res = await s.request(u.cookie, 'POST', `/api/channels/${ch}/messages`, form(body, ...files))
    assert.equal(res.status, 201)
    return (await res.json()) as Message
  }
  const create = async (u: U, name: string, ...others: U[]) => ((await (await s.request(u.cookie, 'POST', '/api/channels',
    { name, userIds: others.map((o) => o.id) })).json()) as { id: number }).id
  const messages = async (u: U, ch: number) => (await json<{ messages: Message[] }>(u, `/api/channels/${ch}/messages`)).messages
  const search = async (u: U, q: string, rest = '') =>
    json<{ results: SearchResult[]; more: boolean }>(u, `/api/search?q=${encodeURIComponent(q)}${rest}`)
  return { s, users, json, status, post, create, messages, search }
}
const uploads = (s: Server) => readdirSync(join(s.dataDir, 'uploads')).length

test('編集と削除は本人だけができ、削除した内容はサーバに残らない', async () => {
  const { s, users: [a, b, , out], json, status, post, create, messages, search } = await setup()
  const ch = await create(a, '編集', b)
  const m = await post(a, ch, '元の文章', new File(['秘密の中身'], '秘密.txt'))
  const url = `/api/messages/${m.id}`
  for (const [u, code] of [[b, 403], [out, 404], [{ id: 0, cookie: '' }, 401], [{ id: 0, cookie: s.admin }, 404]] as [U, number][]) {
    assert.equal(await status(u, 'PATCH', url, { body: '改ざん' }), code)
    assert.equal(await status(u, 'DELETE', url), code)
    assert.equal(await status(u, 'DELETE', `/api/files/${m.attachments[0].id}`), code)
  }
  assert.equal((await messages(b, ch)).at(-1)!.body, '元の文章')

  assert.equal(await status(a, 'PATCH', url, { body: '直した文章\u0000' }), 200)
  const edited = (await messages(b, ch)).at(-1)!
  assert.deepEqual([edited.body, edited.edited, edited.deleted], ['直した文章', true, false])
  assert.equal(await status(a, 'PATCH', url, { body: 'あ'.repeat(10_001) }), 400)

  assert.equal((await json<Channel[]>(b, '/api/channels'))[0].unread, 1)
  assert.equal(await status(a, 'DELETE', url), 200)
  const deleted = (await messages(b, ch)).at(-1)!
  assert.deepEqual([deleted.body, deleted.attachments, deleted.deleted, deleted.edited], ['', [], true, false])
  assert.equal((await json<Channel[]>(b, '/api/channels'))[0].unread, 0)
  assert.equal(uploads(s), 0)
  assert.equal(await status(b, 'GET', `/api/files/${m.attachments[0].id}`), 404)
  assert.equal(await status(a, 'PATCH', url, { body: '復活' }), 404)
  assert.equal((await search(a, '直した')).results.length, 0)
  assert.equal(((await (await s.request(s.admin, 'GET', '/api/admin/storage')).json()) as StorageUsage).used, 0)
  const system = (await messages(a, ch))[0]
  assert.equal(await status(a, 'DELETE', `/api/messages/${system.id}`), 403)
})

test('ファイルだけを消せる。何も残らなければメッセージごと消える', async () => {
  const { s, users: [a, b], status, post, create, messages } = await setup()
  const ch = await create(a, 'x', b)
  const m = await post(a, ch, '', new File(['1'], '1'), new File(['2'], '2'))
  assert.equal(await status(a, 'DELETE', `/api/files/${m.attachments[0].id}`), 200)
  assert.deepEqual((await messages(b, ch)).at(-1)!.attachments.map((x) => x.name), ['2'])
  assert.equal(uploads(s), 1)
  assert.equal(await status(a, 'DELETE', `/api/files/${m.attachments[1].id}`), 200)
  assert.equal((await messages(b, ch)).at(-1)!.deleted, true)
  assert.equal(uploads(s), 0)
})

test('切断中の編集・削除を取り直せる。招待前の分は途中参加者に渡らない', async () => {
  const { users: [a, b, c, out], json, status, post, create } = await setup()
  const ch = await create(a, 'x', b)
  const old = await post(a, ch, '招待前')
  await status(a, 'POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  const after = await post(a, ch, '招待後')
  type Changes = { messages: Message[]; rev: number }
  const { rev } = await json<Changes>(b, `/api/channels/${ch}/messages`)
  assert.equal(rev, 0)
  await status(a, 'PATCH', `/api/messages/${old.id}`, { body: '招待前を編集' })
  await status(a, 'DELETE', `/api/messages/${after.id}`)
  const forB = await json<Changes>(b, `/api/channels/${ch}/changes?since=0`)
  assert.deepEqual([forB.messages.map((m) => m.id), forB.rev], [[old.id, after.id], 2])
  const forC = await json<Changes>(c, `/api/channels/${ch}/changes?since=0`)
  assert.deepEqual(forC.messages.map((m) => m.id), [after.id])
  assert.deepEqual((await json<Changes>(b, `/api/channels/${ch}/changes?since=2`)).messages, [])
  assert.equal(await status(out, 'GET', `/api/channels/${ch}/changes?since=0`), 404)
})

test('検索は、見える範囲のメッセージとファイル名だけを探す', async () => {
  const { users: [a, b, c, out], status, post, create, search } = await setup()
  const ch = await create(a, '検索', b)
  await post(a, ch, '勤務表 招待前', new File(['x'], '勤務表.csv'))
  await status(a, 'POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  await post(b, ch, '100%の勤務表 ABC')
  await post(b, ch, '写真です', new File(['x'], '勤務表_1月.png'))
  const found = async (u: U, q: string) => (await search(u, q)).results.map((r) => r.message.body)
  assert.deepEqual(await found(a, '勤務表'), ['写真です', '100%の勤務表 ABC', '勤務表 招待前'])
  assert.deepEqual(await found(c, '勤務表'), ['写真です', '100%の勤務表 ABC'])
  assert.deepEqual(await found(out, '勤務表'), [])
  assert.deepEqual(await found(a, '0%'), ['100%の勤務表 ABC'])
  assert.deepEqual(await found(a, '表_1'), ['写真です'])
  assert.deepEqual(await found(a, '%_%'), [])
  assert.deepEqual(await found(a, '\\'), [])
  assert.deepEqual(await found(a, '勤務表　abc'), ['100%の勤務表 ABC'])
  assert.deepEqual(await found(a, "' OR 1=1 --"), [])
  assert.deepEqual(await found(a, 'チャンネルを作成'), [])
  assert.equal(await status(a, 'GET', '/api/search?q=%20'), 400)

  await status(a, 'DELETE', `/api/channels/${ch}/members/${b.id}`)
  assert.deepEqual(await found(b, '勤務表'), [])
  for (let i = 0; i < 22; i++) await post(a, ch, `連番${i}`)
  const first = await search(a, '連番')
  assert.deepEqual([first.results.length, first.more, first.results[0].message.body], [20, true, '連番21'])
  const next = await search(a, '連番', `&before=${first.results.at(-1)!.message.id}`)
  assert.deepEqual([next.results.map((r) => r.message.body), next.more], [['連番1', '連番0'], false])
  let limited = 0
  for (let i = 0; i < 31; i++) if (await status(a, 'GET', '/api/search?q=x') === 429) limited++
  assert.ok(limited > 0)
})

test('名前の変更とメンバーを外す操作は、チャンネルの管理者だけができる', async () => {
  const { users: [a, b, c, out], json, status, create, messages } = await setup()
  const ch = await create(a, '旧名', b, c)
  for (const [u, code] of [[b, 403], [out, 404]] as [U, number][]) {
    assert.equal(await status(u, 'PATCH', `/api/channels/${ch}`, { name: '乗っ取り' }), code)
    assert.equal(await status(u, 'DELETE', `/api/channels/${ch}/members/${c.id}`), code)
  }
  assert.equal(await status(a, 'PATCH', `/api/channels/${ch}`, { name: ' \u200b ' }), 400)
  assert.equal(await status(a, 'PATCH', `/api/channels/${ch}`, { name: '新名' }), 200)
  assert.equal((await json<Channel[]>(b, '/api/channels'))[0].name, '新名')
  assert.equal((await messages(b, ch)).at(-1)!.body, 'チャンネル名を「新名」に変更しました')
  assert.equal(await status(a, 'DELETE', `/api/channels/${ch}/members/${out.id}`), 404)
  assert.equal(await status(a, 'DELETE', `/api/channels/${ch}/members/${c.id}`), 200)
  assert.equal((await messages(b, ch)).at(-1)!.body, 'user-cさんをメンバーから外しました')
})

test('外された人は何も見られず、招待し直しても以前の内容は見えない', async () => {
  const { s, users: [a, b, c], json, status, post, create, messages } = await setup()
  const ch = await create(a, 'x', b, c)
  const mine = await post(c, ch, '外される前', new File(['x'], 'x'))
  assert.equal(await status(a, 'DELETE', `/api/channels/${ch}/members/${c.id}`), 200)
  assert.deepEqual(await json(c, '/api/channels'), [])
  for (const [method, path, body] of [
    ['GET', `/api/channels/${ch}/messages`], ['GET', `/api/channels/${ch}/changes?since=0`], ['GET', `/api/files/${mine.attachments[0].id}`],
    ['PATCH', `/api/messages/${mine.id}`, { body: 'x' }], ['DELETE', `/api/messages/${mine.id}`], ['DELETE', `/api/files/${mine.attachments[0].id}`],
    ['POST', `/api/channels/${ch}/members`, { userIds: [c.id] }], ['PATCH', `/api/channels/${ch}`, { name: 'x' }],
    ['DELETE', `/api/channels/${ch}/members/${c.id}`], ['DELETE', `/api/channels/${ch}/members/${a.id}`],
  ] as [string, string, unknown?][]) assert.equal(await status(c, method, path, body), 404, `${method} ${path}`)
  assert.equal((await s.request(c.cookie, 'POST', `/api/channels/${ch}/messages`, form('x'))).status, 404)

  await status(b, 'POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  assert.deepEqual((await messages(c, ch)).map((m) => m.body), ['user-cさんを招待しました'])
  assert.equal(await status(c, 'DELETE', `/api/messages/${mine.id}`), 404)
})

test('管理者が退出すると引き継がれ、最後の1人が退出すると内容もファイルも消える', async () => {
  const { s, users: [a, b, c], json, status, post, create } = await setup()
  const ch = await create(a, 'x', b)
  await status(a, 'POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  await post(a, ch, 'x', new File(['x'], 'x'))
  assert.equal(await status(a, 'DELETE', `/api/channels/${ch}/members/${a.id}`), 200)
  assert.equal((await json<Channel[]>(c, '/api/channels'))[0].ownerId, b.id)
  assert.equal(await status(b, 'DELETE', `/api/channels/${ch}/members/${b.id}`), 200)
  assert.equal(uploads(s), 1)
  assert.equal(await status(c, 'DELETE', `/api/channels/${ch}/members/${c.id}`), 200)
  assert.equal(uploads(s), 0)
  const db = openDb(s.dataDir)
  for (const t of ['channels', 'messages', 'attachments', 'channel_members']) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n, 0, t)
  }
  db.close()
})

test('前の版のデータを引き継げる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'antler-migrate-'))
  const old = new DatabaseSync(join(dir, 'antler.db'))
  old.exec(`${migrations[0]}; PRAGMA user_version = 1;
    INSERT INTO users (id, login_id, display_name, password_hash, created_at) VALUES (7, 'x', 'x', 'x', 0);
    INSERT INTO channels (id, name, created_by, created_at) VALUES (1, 'x', 7, 0);
    INSERT INTO channel_members VALUES (1, 7, 0, 0);
    INSERT INTO messages (channel_id, user_id, kind, body, created_at) VALUES (1, 7, 'text', '残る', 0)`)
  old.close()
  const db = openDb(dir)
  const row = db.prepare('SELECT x.body, x.rev, x.deleted_at, c.owner_id FROM messages x JOIN channels c ON c.id = x.channel_id').get()
  assert.deepEqual({ ...row }, { body: '残る', rev: 0, deleted_at: null, owner_id: 7 })
  db.close()
  rmSync(dir, { recursive: true })
})

test('操作の記録が残り、あとから書き換えられず、本文やパスワードは含まない', async () => {
  const { s, users: [a, b, c], status, post, create } = await setup()
  await s.login('user-a', 'secret-attempt')
  const ch = await create(a, '=1+1の部屋', b)
  await status(a, 'POST', `/api/channels/${ch}/members`, { userIds: [c.id] })
  await status(a, 'PATCH', `/api/channels/${ch}`, { name: '新名' })
  const m = await post(a, ch, '秘密の本文', new File(['x'], '患者.txt'))
  await status(b, 'GET', `/api/files/${m.attachments[0].id}`)
  await status(a, 'PATCH', `/api/messages/${m.id}`, { body: '編集後の本文' })
  await status(a, 'DELETE', `/api/files/${m.attachments[0].id}`)
  await status(a, 'DELETE', `/api/messages/${m.id}`)
  await status(a, 'DELETE', `/api/channels/${ch}/members/${c.id}`)
  await status(b, 'DELETE', `/api/channels/${ch}/members/${b.id}`)
  await status(a, 'DELETE', `/api/channels/${ch}/members/${a.id}`)
  await status(b, 'POST', '/api/logout')

  const db = openDb(s.dataDir)
  const rows = db.prepare('SELECT action, actor_id, user_id FROM audit_log ORDER BY id').all() as
    { action: string; actor_id: number; user_id: number | null }[]
  const from = rows.findIndex((r) => r.action === 'login_failed')
  assert.deepEqual(rows.slice(from).map((r) => [r.action, r.actor_id, r.user_id]), [
    ['login_failed', a.id, null], ['channel_created', a.id, null], ['member_invited', a.id, b.id], ['member_invited', a.id, c.id],
    ['channel_renamed', a.id, null], ['file_opened', b.id, null], ['message_edited', a.id, null], ['file_deleted', a.id, null],
    ['message_deleted', a.id, null], ['member_removed', a.id, c.id], ['channel_left', b.id, b.id], ['channel_left', a.id, a.id],
    ['channel_deleted', a.id, null], ['logout', b.id, null],
  ])
  assert.deepEqual(rows.slice(1, 4).map((r) => r.action), ['register', 'user_approve', 'login'])
  assert.throws(() => db.exec("UPDATE audit_log SET action = 'x'"), /append-only/)
  assert.throws(() => db.exec('DELETE FROM audit_log'), /append-only/)
  db.close()

  const csv = spawnSync(process.execPath, ['server/src/audit-export.ts'], { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' })
  assert.equal(csv.status, 0, csv.stderr)
  assert.equal(csv.stdout.trim().split('\r\n').length, rows.length + 1)
  assert.match(csv.stdout, /"user_approve","admin","user-a"/)
  for (const secret of ['秘密', '編集後', '患者', 'secret-attempt', '1+1']) assert.ok(!csv.stdout.includes(secret), secret)
})
