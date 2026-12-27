import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Attachment, Channel, Message, SearchResult, User } from '../../../shared/types.ts'
import type { Context } from '../app.ts'
import { audit } from '../audit.ts'
import { transaction } from '../db.ts'
import { fail } from '../errors.ts'
import { cleanBody, cleanLine } from '../text.ts'
import { Throttle } from '../throttle.ts'
import { isSessionValid } from './auth.ts'
import { viewOf } from './files.ts'

const PAGE = 50
const SEARCH_PAGE = 20
const MAX_BODY = 10_000

const params = { type: 'object', properties: { id: { type: 'integer' } } } as const
const userIdsSchema = { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 500 } as const

interface Membership { visible_after: number; last_read: number }
interface MessageRow {
  id: number; channel_id: number; kind: 'text' | 'system'; body: string; client_id: string | null; created_at: number
  rev: number; edited_at: number | null; deleted_at: number | null
  user_id: number; login_id: string; display_name: string
}

export function channelRoutes(app: FastifyInstance, { db, hub, uploadDir, tmpDir, maxFileMb, minFreeBytes, storage }: Context) {
  const membership = db.prepare('SELECT visible_after, last_read FROM channel_members WHERE channel_id = ? AND user_id = ?')
  const selectMembers = db.prepare(`
    SELECT u.id, u.login_id AS loginId, u.display_name AS displayName
    FROM channel_members m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ? ORDER BY u.display_name, u.id`)
  const selectAttachments = db.prepare('SELECT id, name, mime, size FROM attachments WHERE message_id = ? ORDER BY rowid')
  const messageSql = `
    SELECT x.*, u.login_id, u.display_name FROM messages x JOIN users u ON u.id = x.user_id`
  const selectMessage = db.prepare(`${messageSql} WHERE x.id = ?`)
  const selectBefore = db.prepare(`${messageSql} WHERE x.channel_id = ? AND x.id > ? AND x.id < ? ORDER BY x.id DESC LIMIT ?`)
  const selectAfter = db.prepare(`${messageSql} WHERE x.channel_id = ? AND x.id > ? ORDER BY x.id LIMIT ?`)
  const insertMessage = db.prepare(`
    INSERT INTO messages (channel_id, user_id, kind, body, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
  const insertMember = db.prepare(`
    INSERT INTO channel_members (channel_id, user_id, visible_after, last_read, joined_at) VALUES (?, ?, ?, ?, ?)`)
  const selectApproved = db.prepare(`
    SELECT id, login_id AS loginId, display_name AS displayName FROM users WHERE id = ? AND status = 'approved'`)

  const requireMember = (channelId: number, userId: number) =>
    (membership.get(channelId, userId) as Membership | undefined) ?? fail(404, 'チャンネルが見つかりません')

  const currentRev = (channelId: number) =>
    (db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM messages WHERE channel_id = ? AND rev > 0').get(channelId) as { rev: number }).rev

  const members = (channelId: number) => selectMembers.all(channelId) as unknown as User[]

  const toMessage = (r: MessageRow): Message => ({
    id: r.id,
    channelId: r.channel_id,
    user: { id: r.user_id, loginId: r.login_id, displayName: r.display_name },
    kind: r.kind,
    body: r.body,
    createdAt: r.created_at,
    clientId: r.client_id,
    edited: r.edited_at !== null && r.deleted_at === null,
    deleted: r.deleted_at !== null,
    rev: r.rev,
    attachments: (selectAttachments.all(r.id) as { id: string; name: string; mime: string; size: number }[])
      .map(({ mime, ...a }): Attachment => ({ ...a, view: viewOf(mime) })),
  })
  const getMessage = (id: number | bigint) => toMessage(selectMessage.get(id) as unknown as MessageRow)

  const requireApproved = (ids: number[]) =>
    ids.map((id) => (selectApproved.get(id) as User | undefined) ?? fail(400, '承認済みのユーザだけを指定できます'))

  const broadcast = (message: Message) =>
    hub.send(members(message.channelId).map((m) => m.id), { type: 'message', message })

  app.get('/api/users', async (): Promise<User[]> =>
    db.prepare(`
      SELECT id, login_id AS loginId, display_name AS displayName FROM users
      WHERE status = 'approved' ORDER BY display_name, id`).all() as unknown as User[])

  app.get('/api/channels', async (req): Promise<Channel[]> => {
    const rows = db.prepare(`
      SELECT c.id, c.name, c.created_at AS createdAt, c.owner_id AS ownerId, m.visible_after AS visibleAfter,
        (SELECT COUNT(*) FROM messages x WHERE x.channel_id = c.id AND x.id > MAX(m.last_read, m.visible_after)
          AND x.kind = 'text' AND x.deleted_at IS NULL AND x.user_id <> m.user_id) AS unread
      FROM channel_members m JOIN channels c ON c.id = m.channel_id WHERE m.user_id = ?`)
      .all(req.user.id) as { id: number; name: string; createdAt: number; ownerId: number; visibleAfter: number; unread: number }[]
    return rows.map(({ visibleAfter, ...c }) => {
      const last = selectBefore.get(c.id, visibleAfter, Number.MAX_SAFE_INTEGER, 1) as MessageRow | undefined
      return { ...c, members: members(c.id), lastMessage: last ? toMessage(last) : null }
    })
  })

  app.post<{ Body: { name?: string; userIds: number[] } }>('/api/channels', {
    schema: {
      body: {
        type: 'object',
        required: ['userIds'],
        properties: { name: { type: 'string', maxLength: 50 }, userIds: userIdsSchema },
      },
    },
  }, async (req, reply) => {
    const me = req.user.id
    const name = cleanLine(req.body.name ?? '')
    const others = [...new Set(req.body.userIds)].filter((id) => id !== me)
    if (!others.length) fail(400, '相手を選んでください')
    requireApproved(others)

    // 名前なしの1対1は、同じ相手とのものがあればそれを使う
    if (!name && others.length === 1) {
      const existing = db.prepare(`
        SELECT c.id FROM channels c WHERE c.name = ''
          AND (SELECT COUNT(*) FROM channel_members WHERE channel_id = c.id) = 2
          AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND user_id = ?)
          AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND user_id = ?)`)
        .get(me, others[0]) as { id: number } | undefined
      if (existing) return { id: existing.id }
    }

    const id = transaction(db, () => {
      const now = Date.now()
      const channelId = Number(db.prepare('INSERT INTO channels (name, created_by, owner_id, created_at) VALUES (?, ?, ?, ?)')
        .run(name, me, me, now).lastInsertRowid)
      for (const userId of [me, ...others]) insertMember.run(channelId, userId, 0, 0, now)
      insertMessage.run(channelId, me, 'system', 'チャンネルを作成しました', null, now)
      return channelId
    })
    audit(db, req, 'channel_created', { channelId: id })
    for (const userId of others) audit(db, req, 'member_invited', { userId, channelId: id })
    hub.send([me, ...others], { type: 'channels' })
    return reply.code(201).send({ id })
  })

  app.post<{ Params: { id: number }; Body: { userIds: number[] } }>('/api/channels/:id/members', {
    schema: { params, body: { type: 'object', required: ['userIds'], properties: { userIds: userIdsSchema } } },
  }, async (req) => {
    const channelId = req.params.id
    requireMember(channelId, req.user.id)
    const added = requireApproved([...new Set(req.body.userIds)]).filter((u) => !membership.get(channelId, u.id))
    if (!added.length) return { ok: true }

    const messageId = transaction(db, () => {
      const { last } = db.prepare('SELECT COALESCE(MAX(id), 0) AS last FROM messages WHERE channel_id = ?')
        .get(channelId) as { last: number }
      // 招待の時点より前は見せない
      for (const u of added) insertMember.run(channelId, u.id, last, last, Date.now())
      const names = added.map((u) => `${u.displayName}さん`).join('、')
      return insertMessage.run(channelId, req.user.id, 'system', `${names}を招待しました`, null, Date.now()).lastInsertRowid
    })
    for (const u of added) audit(db, req, 'member_invited', { userId: u.id, channelId })
    hub.send(members(channelId).map((m) => m.id), { type: 'channels' })
    broadcast(getMessage(messageId))
    return { ok: true }
  })

  app.get<{ Params: { id: number }; Querystring: { before?: number; after?: number } }>('/api/channels/:id/messages', {
    schema: {
      params,
      querystring: { type: 'object', properties: { before: { type: 'integer' }, after: { type: 'integer' } } },
    },
  }, async (req): Promise<{ messages: Message[]; more: boolean; rev: number }> => {
    const { visible_after } = requireMember(req.params.id, req.user.id)
    const { before, after } = req.query
    const rows = (after !== undefined
      ? selectAfter.all(req.params.id, Math.max(after, visible_after), PAGE + 1)
      : selectBefore.all(req.params.id, visible_after, before ?? Number.MAX_SAFE_INTEGER, PAGE + 1)
    ) as unknown as MessageRow[]
    const page = rows.slice(0, PAGE)
    if (after === undefined) page.reverse()
    return { messages: page.map(toMessage), more: rows.length > PAGE, rev: currentRev(req.params.id) }
  })

  // sinceより後に編集・削除されたメッセージ。切断中の変更を画面に反映するために使う
  app.get<{ Params: { id: number }; Querystring: { since: number } }>('/api/channels/:id/changes', {
    schema: {
      params,
      querystring: { type: 'object', required: ['since'], properties: { since: { type: 'integer' } } },
    },
  }, async (req): Promise<{ messages: Message[]; more: boolean; rev: number }> => {
    const { visible_after } = requireMember(req.params.id, req.user.id)
    const rows = db.prepare(`${messageSql} WHERE x.channel_id = ? AND x.rev > 0 AND x.rev > ? AND x.id > ? ORDER BY x.rev LIMIT ?`)
      .all(req.params.id, req.query.since, visible_after, PAGE + 1) as unknown as MessageRow[]
    const page = rows.slice(0, PAGE)
    const more = rows.length > PAGE
    return { messages: page.map(toMessage), more, rev: more ? page.at(-1)!.rev : currentRev(req.params.id) }
  })

  app.post<{ Params: { id: number }; Body: { messageId: number } }>('/api/channels/:id/read', {
    schema: { params, body: { type: 'object', required: ['messageId'], properties: { messageId: { type: 'integer' } } } },
  }, async (req) => {
    requireMember(req.params.id, req.user.id)
    const result = db.prepare(`
      UPDATE channel_members SET last_read = MIN(?1, (SELECT COALESCE(MAX(id), 0) FROM messages WHERE channel_id = ?2))
      WHERE channel_id = ?2 AND user_id = ?3 AND last_read < ?1`).run(req.body.messageId, req.params.id, req.user.id)
    if (result.changes) hub.send([req.user.id], { type: 'read', channelId: req.params.id })
    return { ok: true }
  })

  const requireManager = (channelId: number, user: { id: number; role: string }) => {
    requireMember(channelId, user.id)
    const { owner_id } = db.prepare('SELECT owner_id FROM channels WHERE id = ?').get(channelId) as { owner_id: number }
    if (owner_id !== user.id && user.role !== 'admin') fail(403, 'チャンネルの管理者だけが実行できます')
  }
  const addSystemMessage = (channelId: number, userId: number, body: string) =>
    insertMessage.run(channelId, userId, 'system', body, null, Date.now()).lastInsertRowid
  const removeFiles = async (ids: string[], log: FastifyBaseLogger) => {
    for (const id of ids) {
      await rm(join(uploadDir, id), { force: true }).catch((err) => log.error({ err, fileId: id }, 'ファイルを消せませんでした'))
    }
  }

  app.patch<{ Params: { id: number }; Body: { name: string } }>('/api/channels/:id', {
    schema: { params, body: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 50 } } } },
  }, async (req) => {
    const channelId = req.params.id
    requireManager(channelId, req.user)
    const name = cleanLine(req.body.name)
    if (!name) fail(400, 'チャンネル名を入力してください')
    const messageId = transaction(db, () => {
      const result = db.prepare('UPDATE channels SET name = ?1 WHERE id = ?2 AND name <> ?1').run(name, channelId)
      return result.changes ? addSystemMessage(channelId, req.user.id, `チャンネル名を「${name}」に変更しました`) : null
    })
    if (messageId !== null) {
      audit(db, req, 'channel_renamed', { channelId })
      broadcast(getMessage(messageId))
    }
    return { ok: true }
  })

  // 自分を指定すると退出、ほかの人を指定するとメンバーから外す
  app.delete<{ Params: { id: number; userId: number } }>('/api/channels/:id/members/:userId', {
    schema: { params: { type: 'object', properties: { id: { type: 'integer' }, userId: { type: 'integer' } } } },
  }, async (req) => {
    const { id: channelId, userId } = req.params
    const leaving = userId === req.user.id
    if (leaving) requireMember(channelId, userId)
    else requireManager(channelId, req.user)
    if (!membership.get(channelId, userId)) fail(404, 'メンバーではありません')

    const { messageId, files } = transaction(db, () => {
      const { name } = db.prepare('SELECT display_name AS name FROM users WHERE id = ?').get(userId) as { name: string }
      db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channelId, userId)
      const next = db.prepare(`
        SELECT m.user_id AS id FROM channel_members m JOIN users u ON u.id = m.user_id
        WHERE m.channel_id = ? ORDER BY u.status = 'approved' DESC, m.joined_at, m.user_id LIMIT 1`)
        .get(channelId) as { id: number } | undefined
      if (!next) {
        // 誰も見られなくなるため、内容もすべて消す
        const files = db.prepare('SELECT a.id FROM attachments a JOIN messages x ON x.id = a.message_id WHERE x.channel_id = ?')
          .all(channelId) as { id: string }[]
        db.prepare('DELETE FROM attachments WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(channelId)
        db.prepare('DELETE FROM messages WHERE channel_id = ?').run(channelId)
        db.prepare('DELETE FROM channels WHERE id = ?').run(channelId)
        return { messageId: null, files: files.map((f) => f.id) }
      }
      // 管理者が抜けたら、いちばん長くいる人に引き継ぐ
      db.prepare('UPDATE channels SET owner_id = ? WHERE id = ? AND owner_id = ?').run(next.id, channelId, userId)
      return {
        messageId: addSystemMessage(channelId, req.user.id, leaving ? '退出しました' : `${name}さんをメンバーから外しました`),
        files: [],
      }
    })
    await removeFiles(files, req.log)
    audit(db, req, leaving ? 'channel_left' : 'member_removed', { userId, channelId })
    if (messageId === null) audit(db, req, 'channel_deleted', { channelId })
    hub.send([userId, ...members(channelId).map((m) => m.id)], { type: 'channels' })
    if (messageId !== null) broadcast(getMessage(messageId))
    return { ok: true }
  })

  /** 自分が書いた、いま見える範囲の、削除されていないメッセージだけを返す */
  const requireOwnMessage = (messageId: number, userId: number) => {
    const row = selectMessage.get(messageId) as MessageRow | undefined
    const member = row && (membership.get(row.channel_id, userId) as Membership | undefined)
    if (!row || !member || row.id <= member.visible_after || row.deleted_at !== null) fail(404, 'メッセージが見つかりません')
    if (row.user_id !== userId || row.kind !== 'text') fail(403, '自分のメッセージだけ変更できます')
    return row
  }
  const deleteMessage = (row: MessageRow) => {
    const files = selectAttachments.all(row.id) as { id: string }[]
    db.prepare('DELETE FROM attachments WHERE message_id = ?').run(row.id)
    db.prepare("UPDATE messages SET body = '', deleted_at = ?, rev = ? WHERE id = ?").run(Date.now(), currentRev(row.channel_id) + 1, row.id)
    return files.map((f) => f.id)
  }
  const broadcastChange = (message: Message) => {
    const ids = db.prepare('SELECT user_id AS id FROM channel_members WHERE channel_id = ? AND visible_after < ?')
      .all(message.channelId, message.id) as { id: number }[]
    hub.send(ids.map((m) => m.id), { type: 'message-changed', message })
  }

  app.patch<{ Params: { id: number }; Body: { body: string } }>('/api/messages/:id', {
    schema: { params, body: { type: 'object', required: ['body'], properties: { body: { type: 'string', maxLength: MAX_BODY } } } },
  }, async (req): Promise<Message> => {
    const row = requireOwnMessage(req.params.id, req.user.id)
    const body = cleanBody(req.body.body)
    if (!body && !selectAttachments.get(row.id)) fail(400, 'メッセージを入力してください')
    if (body !== row.body) {
      transaction(db, () => db.prepare('UPDATE messages SET body = ?, edited_at = ?, rev = ? WHERE id = ?')
        .run(body, Date.now(), currentRev(row.channel_id) + 1, row.id))
      audit(db, req, 'message_edited', { channelId: row.channel_id, messageId: row.id })
      broadcastChange(getMessage(row.id))
    }
    return getMessage(row.id)
  })

  app.delete<{ Params: { id: number } }>('/api/messages/:id', { schema: { params } }, async (req): Promise<Message> => {
    const row = requireOwnMessage(req.params.id, req.user.id)
    const files = transaction(db, () => deleteMessage(row))
    const message = getMessage(row.id)
    broadcastChange(message)
    await removeFiles(files, req.log)
    audit(db, req, 'message_deleted', { channelId: row.channel_id, messageId: row.id })
    return message
  })

  app.delete<{ Params: { id: string } }>('/api/files/:id', async (req): Promise<Message> => {
    const file = db.prepare('SELECT message_id FROM attachments WHERE id = ?').get(req.params.id) as { message_id: number } | undefined
    if (!file) fail(404, 'ファイルが見つかりません')
    const row = requireOwnMessage(file.message_id, req.user.id)
    transaction(db, () => {
      if (!row.body && selectAttachments.all(row.id).length === 1) return deleteMessage(row)
      db.prepare('DELETE FROM attachments WHERE id = ?').run(req.params.id)
      db.prepare('UPDATE messages SET edited_at = ?, rev = ? WHERE id = ?').run(Date.now(), currentRev(row.channel_id) + 1, row.id)
    })
    const message = getMessage(row.id)
    broadcastChange(message)
    await removeFiles([req.params.id], req.log)
    audit(db, req, 'file_deleted', { channelId: row.channel_id, messageId: row.id, detail: req.params.id })
    return message
  })

  const searchByUser = new Throttle(30, 60 * 1000)
  app.get<{ Querystring: { q: string; before?: number } }>('/api/search', {
    schema: {
      querystring: {
        type: 'object',
        required: ['q'],
        properties: { q: { type: 'string', maxLength: 100 }, before: { type: 'integer' } },
      },
    },
  }, async (req): Promise<{ results: SearchResult[]; more: boolean }> => {
    const words = cleanLine(req.query.q).split(/\s+/).filter(Boolean).slice(0, 5)
    if (!words.length) fail(400, '検索する言葉を入力してください')
    searchByUser.hit(String(req.user.id))
    // LIKEの記号(% と _)も、普通の文字として探す
    const patterns = words.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`)
    const match = `(x.body LIKE ? ESCAPE '\\' OR EXISTS (
      SELECT 1 FROM attachments a WHERE a.message_id = x.id AND a.name LIKE ? ESCAPE '\\'))`
    // 新しい順にたどり、件数がそろったところで止める
    const rows = db.prepare(`${messageSql} CROSS JOIN channel_members m
      WHERE m.channel_id = x.channel_id AND m.user_id = ? AND x.id > m.visible_after AND x.id < ?
        AND x.kind = 'text' AND x.deleted_at IS NULL AND ${patterns.map(() => match).join(' AND ')}
      ORDER BY x.id DESC LIMIT ?`)
      .all(req.user.id, req.query.before ?? Number.MAX_SAFE_INTEGER, ...patterns.flatMap((p) => [p, p]), SEARCH_PAGE + 1) as unknown as MessageRow[]
    return {
      results: rows.slice(0, SEARCH_PAGE).map((r) => {
        const { name } = db.prepare('SELECT name FROM channels WHERE id = ?').get(r.channel_id) as { name: string }
        return { channel: { id: r.channel_id, name, members: members(r.channel_id) }, message: toMessage(r) }
      }),
      more: rows.length > SEARCH_PAGE,
    }
  })

  // 本文(body)、再送判定用のID(clientId)、ファイルを multipart/form-data で受け取る
  app.post<{ Params: { id: number } }>('/api/channels/:id/messages', { schema: { params } }, async (req, reply) => {
    const channelId = req.params.id
    requireMember(channelId, req.user.id)
    const fields: Record<string, string> = {}
    const files: { id: string; name: string; mime: string; size: number }[] = []
    let release = () => {}
    const findSent = () => {
      const clientId = fields.clientId?.slice(0, 64)
      return clientId
        ? db.prepare('SELECT id FROM messages WHERE user_id = ? AND client_id = ? AND channel_id = ?')
          .get(req.user.id, clientId, channelId) as { id: number } | undefined
        : undefined
    }
    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          fields[part.fieldname] = String(part.value)
          continue
        }
        if (!files.length) {
          release = storage.begin(req.user.id)
          const incoming = Number(req.headers['content-length']) || 0
          await requireSpace(incoming)
          // 無駄に受信しないための早めの確認。区切り文字などの分は大目に見て、正確な判定は受信後に行う
          if (!findSent()) storage.check(req.user.id, Math.max(0, incoming - 1024 ** 2))
        }
        const file = { id: randomUUID(), name: cleanName(part.filename), mime: part.mimetype.toLowerCase(), size: 0 }
        files.push(file)
        const out = createWriteStream(join(tmpDir, file.id))
        await pipeline(part.file, out)
        if (part.file.truncated) fail(413, `ファイルは1件${maxFileMb}MBまでです`)
        file.size = out.bytesWritten
      }
      const body = cleanBody(fields.body ?? '')
      const clientId = fields.clientId?.slice(0, 64) || null
      if (!body && !files.length) fail(400, 'メッセージを入力してください')
      if (body.length > MAX_BODY) fail(400, `メッセージは${MAX_BODY}文字までです`)

      for (const f of files) await rename(join(tmpDir, f.id), join(uploadDir, f.id))
      // 送信に時間がかかる間に、停止やログアウト、メンバーから外すなどの操作をされていないか確かめ直す
      if (!isSessionValid(db, req.tokenHash)) fail(401, 'ログインしてください')
      requireMember(channelId, req.user.id)
      // 通信断のあとの再送なら、二重に投稿しない
      const sent = findSent()
      if (sent) {
        await discard()
        return getMessage(sent.id)
      }
      if (files.length) storage.check(req.user.id, files.reduce((n, f) => n + f.size, 0))
      const messageId = transaction(db, () => {
        const id = insertMessage.run(channelId, req.user.id, 'text', body, clientId, Date.now()).lastInsertRowid
        const insert = db.prepare('INSERT INTO attachments (id, message_id, name, mime, size) VALUES (?, ?, ?, ?, ?)')
        for (const f of files) insert.run(f.id, id, f.name, f.mime, f.size)
        return id
      })
      const message = getMessage(messageId)
      broadcast(message)
      return reply.code(201).send(message)
    } catch (e) {
      // 残りも読み捨てないと、送信中のブラウザには通信エラーとしか伝わらない
      req.raw.unpipe()
      req.raw.resume()
      await discard()
      // multipartの読み取りエラーには、statusCodeもcodeも付かない
      if (e instanceof Error && !('statusCode' in e) && !('code' in e)) fail(400, '送信内容が途中で途切れました')
      throw e
    } finally {
      release()
    }

    async function requireSpace(incoming: number) {
      const { bavail, bsize } = await statfs(tmpDir)
      if (bavail * bsize - incoming < minFreeBytes) {
        req.log.error('空き容量が不足しているため、ファイルを受け取れません')
        fail(507, 'サーバの空き容量が足りないため、ファイルを送れません。管理者に連絡してください')
      }
    }

    async function discard() {
      for (const f of files) {
        await rm(join(tmpDir, f.id), { force: true })
        await rm(join(uploadDir, f.id), { force: true })
      }
    }
  })
}

function cleanName(name: string | undefined) {
  const base = cleanLine((name ?? '').split(/[\\/]/).pop()!)
  return base.slice(-200) || 'file'
}
