import type { FastifyInstance, FastifyReply } from 'fastify'
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Me, Role, UserStatus } from '../../../shared/types.ts'
import type { Context } from '../app.ts'
import { audit } from '../audit.ts'
import { fail } from '../errors.ts'
import { hashPassword, requireStrong, verifyPassword } from '../password.ts'
import { cleanLine } from '../text.ts'
import { Throttle } from '../throttle.ts'

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: number; loginId: string; displayName: string; role: Role }
    tokenHash: string
  }
}

const COOKIE = 'antler_session'
const SESSION_MS = 7 * 24 * 60 * 60 * 1000
const MINUTE = 60 * 1000
const MAX_STREAMS_PER_USER = 20
const publicPaths = new Set(['/api/login', '/api/register'])

export const passwordSchema = { type: 'string', minLength: 8, maxLength: 200 } as const

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export function isSessionValid(db: DatabaseSync, tokenHash: string) {
  return !!db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, Date.now())
}

export function endSessions(ctx: Context, userId: number, exceptTokenHash = '') {
  ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, exceptTokenHash)
  ctx.hub.disconnect((c) => c.userId === userId && c.tokenHash !== exceptTokenHash)
}

/** /api/ 以下は、publicPaths を除いてすべてログイン必須にする */
export function registerAuth(app: FastifyInstance, { db }: Context) {
  const find = db.prepare(`
    SELECT u.id, u.login_id AS loginId, u.display_name AS displayName, u.role, s.expires_at AS expiresAt
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'approved'`)
  const extend = db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')

  app.addHook('onRequest', async (req, reply) => {
    const path = req.routeOptions.url
    if (!path?.startsWith('/api/')) return

    // 他サイトからの書き込み(CSRF)を拒否する
    const { origin } = req.headers
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin) {
      if (!URL.canParse(origin) || new URL(origin).host !== req.headers.host) fail(403, '不正なリクエストです')
    }
    if (publicPaths.has(path)) return

    const token = req.cookies[COOKIE]
    const tokenHash = token ? sha256(token) : ''
    const row = find.get(tokenHash, Date.now()) as (typeof req.user & { expiresAt: number }) | undefined
    if (!row) fail(401, 'ログインしてください')
    // 使っている間は期限を延ばす。毎回書き込まないよう1日単位にする
    if (row.expiresAt - Date.now() < SESSION_MS - 24 * 60 * 60 * 1000) {
      extend.run(Date.now() + SESSION_MS, tokenHash)
      setCookie(reply, token!)
    }
    req.user = { id: row.id, loginId: row.loginId, displayName: row.displayName, role: row.role }
    req.tokenHash = tokenHash
  })
}

// 要件どおりHTTPで動かすため、secure属性は付けられない
function setCookie(reply: FastifyReply, token: string) {
  reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', maxAge: SESSION_MS / 1000 })
}

export function authRoutes(app: FastifyInstance, ctx: Context) {
  const { db, hub } = ctx
  const loginByAccount = new Throttle(10, 5 * MINUTE)
  const loginByIp = new Throttle(100, 5 * MINUTE)
  const registerByIp = new Throttle(100, 10 * MINUTE)
  const passwordByUser = new Throttle(10, 5 * MINUTE)
  const dummyHash = hashPassword(randomBytes(16).toString('hex'))

  app.post<{ Body: { loginId: string; displayName: string; password: string } }>('/api/register', {
    schema: {
      body: {
        type: 'object',
        required: ['loginId', 'displayName', 'password'],
        properties: {
          loginId: { type: 'string', pattern: '^[A-Za-z0-9._-]{3,32}$' },
          displayName: { type: 'string', maxLength: 40 },
          password: passwordSchema,
        },
      },
    },
  }, async (req, reply) => {
    const { loginId, password } = req.body
    const displayName = cleanLine(req.body.displayName)
    if (!displayName) fail(400, '表示名を入力してください')
    requireStrong(password, loginId)
    registerByIp.hit(req.ip)
    const hash = await hashPassword(password)
    const result = db.prepare(`
      INSERT INTO users (login_id, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (login_id) DO NOTHING`).run(loginId, displayName, hash, Date.now())
    if (!result.changes) fail(409, 'このIDはすでに使われています')
    audit(db, req, 'register', { actorId: Number(result.lastInsertRowid) })
    const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as { id: number }[]
    hub.send(admins.map((a) => a.id), { type: 'admin' })
    return reply.code(201).send({ ok: true })
  })

  app.post<{ Body: { loginId: string; password: string } }>('/api/login', {
    schema: {
      body: {
        type: 'object',
        required: ['loginId', 'password'],
        properties: { loginId: { type: 'string', maxLength: 32 }, password: { type: 'string', maxLength: 200 } },
      },
    },
  }, async (req, reply) => {
    const { loginId, password } = req.body
    const now = Date.now()
    const key = `${req.ip}|${loginId.toLowerCase()}`
    // 並行して試された分も数えるため、照合の前に加算する
    loginByAccount.hit(key)
    loginByIp.hit(req.ip)

    const user = db.prepare('SELECT id, password_hash, status FROM users WHERE login_id = ?').get(loginId) as
      { id: number; password_hash: string; status: UserStatus } | undefined
    // 登録の有無が応答時間でわからないよう、存在しないIDでも照合する
    const ok = await verifyPassword(password, user?.password_hash ?? (await dummyHash))
    if (!user || !ok) {
      // IDの欄に誤ってパスワードを入れる人がいるため、入力されたIDは記録しない
      audit(db, req, 'login_failed', { actorId: user?.id ?? null })
      fail(401, 'IDまたはパスワードが違います')
    }
    loginByAccount.reset(key)
    loginByIp.undo(req.ip)
    if (user.status === 'pending') fail(403, '管理者の承認待ちです。承認されるとログインできます')
    if (user.status === 'rejected') fail(403, '登録申請が却下されました。管理者に確認してください')
    if (user.status === 'suspended') fail(403, 'このアカウントは停止されています')

    const token = randomBytes(32).toString('base64url')
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now)
    // 照合中にパスワード変更や停止があった場合は、ログインさせない
    const created = db.prepare(`
      INSERT INTO sessions (token_hash, user_id, expires_at)
      SELECT ?, id, ? FROM users WHERE id = ? AND status = 'approved' AND password_hash = ?`)
      .run(sha256(token), now + SESSION_MS, user.id, user.password_hash)
    if (!created.changes) fail(401, 'もう一度ログインしてください')
    setCookie(reply, token)
    audit(db, req, 'login', { actorId: user.id })
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.tokenHash)
    hub.disconnect((c) => c.tokenHash === req.tokenHash)
    audit(db, req, 'logout')
    reply.clearCookie(COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/api/me', async (req): Promise<Me> => ({ ...req.user, maxFileMb: ctx.maxFileMb }))

  app.post<{ Body: { current: string; password: string } }>('/api/me/password', {
    schema: {
      body: {
        type: 'object',
        required: ['current', 'password'],
        properties: { current: { type: 'string', maxLength: 200 }, password: passwordSchema },
      },
    },
  }, async (req) => {
    const { id, loginId } = req.user
    const { current, password } = req.body
    requireStrong(password, loginId)
    passwordByUser.hit(String(id))
    const { password_hash } = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(id) as
      { password_hash: string }
    if (!(await verifyPassword(current, password_hash))) fail(400, '現在のパスワードが違います')
    passwordByUser.reset(String(id))
    // 処理中に管理者が再設定していたら、そちらを優先する
    const result = db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?')
      .run(await hashPassword(password), id, password_hash)
    if (!result.changes) fail(409, 'パスワードはすでに変更されています')
    endSessions(ctx, id, req.tokenHash)
    audit(db, req, 'password_changed')
    return { ok: true }
  })

  app.get('/api/events', async (req, reply) => {
    if (hub.count(req.user.id) >= MAX_STREAMS_PER_USER) fail(429, '開いている画面が多すぎます')
    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    })
    hub.add({ res: reply.raw, userId: req.user.id, tokenHash: req.tokenHash })
  })
}
