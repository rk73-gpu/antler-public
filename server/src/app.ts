import cookie from '@fastify/cookie'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import Fastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { adminRoutes } from './routes/admin.ts'
import { authRoutes, registerAuth, isSessionValid } from './routes/auth.ts'
import { channelRoutes } from './routes/channels.ts'
import { fileRoutes } from './routes/files.ts'
import { openDb } from './db.ts'
import { ApiError } from './errors.ts'
import { Hub } from './hub.ts'
import { hashPassword } from './password.ts'
import { Storage } from './storage.ts'

export interface Options {
  dataDir: string
  webRoot?: string
  adminId?: string
  adminPassword?: string
  maxFileMb?: number
  /** 1人が24時間に送れるファイルの合計 */
  maxUserDailyMb?: number
  /** 1人が送れるファイルの累計 */
  maxUserTotalMb?: number
  /** 共有ファイル全体の合計 */
  maxTotalMb?: number
  /** 空き容量がこれを下回るときは、ファイルを受け取らない */
  minFreeBytes?: number
  logger?: boolean
}

export interface Context {
  db: DatabaseSync
  hub: Hub
  uploadDir: string
  tmpDir: string
  maxFileMb: number
  storage: Storage
  minFreeBytes: number
}

export async function buildApp(options: Options) {
  const app = Fastify({ logger: options.logger ?? false, forceCloseConnections: true })
  const db = openDb(options.dataDir)
  const ctx: Context = {
    db,
    hub: new Hub((hash) => isSessionValid(db, hash)),
    uploadDir: join(options.dataDir, 'uploads'),
    tmpDir: join(options.dataDir, 'tmp'),
    maxFileMb: options.maxFileMb ?? 50,
    storage: new Storage(db, options.maxUserDailyMb ?? 500, options.maxUserTotalMb ?? 5 * 1024, options.maxTotalMb ?? 50 * 1024),
    minFreeBytes: options.minFreeBytes ?? 1024 ** 3,
  }
  // 前回の異常終了で残った、送信途中のファイルを片付ける
  rmSync(ctx.tmpDir, { recursive: true, force: true })
  mkdirSync(ctx.tmpDir, { recursive: true })
  mkdirSync(ctx.uploadDir, { recursive: true })
  await ensureAdmin(db, options)

  app.addHook('preClose', () => ctx.hub.close())
  app.addHook('onClose', () => db.close())

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown; code?: string }, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: err.message })
    const status = err.statusCode ?? 500
    if (status >= 500) {
      req.log.error(err)
      return reply.code(500).send({ error: 'サーバでエラーが発生しました' })
    }
    let message = '入力内容を確認してください'
    if (err.code === 'FST_REQ_FILE_TOO_LARGE') message = `ファイルは1件${ctx.maxFileMb}MBまでです`
    else if (err.code === 'FST_FILES_LIMIT') message = 'ファイルは一度に10件までです'
    return reply.code(status).send({ error: message })
  })

  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    })
    if (req.routeOptions.url?.startsWith('/api/')) reply.header('Cache-Control', 'no-store')
  })

  await app.register(cookie)
  await app.register(multipart, {
    limits: { fileSize: ctx.maxFileMb * 1024 * 1024, files: 10, fields: 5, fieldSize: 64 * 1024 },
  })

  registerAuth(app, ctx)
  authRoutes(app, ctx)
  adminRoutes(app, ctx)
  channelRoutes(app, ctx)
  fileRoutes(app, ctx)
  app.get('/healthz', () => ({ ok: true }))

  if (options.webRoot && existsSync(options.webRoot)) {
    await app.register(fastifyStatic, { root: options.webRoot })
  }
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: '見つかりません' }))
  return app
}

async function ensureAdmin(db: DatabaseSync, options: Options) {
  if (db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status = 'approved'").get()) return
  const loginId = options.adminId || 'admin'
  const generated = options.adminPassword ? null : randomBytes(9).toString('base64url')
  const hash = await hashPassword(options.adminPassword || generated!)
  db.prepare(`
    INSERT INTO users (login_id, display_name, password_hash, role, status, created_at)
    VALUES (?, '管理者', ?, 'admin', 'approved', ?)
    ON CONFLICT (login_id) DO UPDATE SET password_hash = excluded.password_hash, role = 'admin', status = 'approved'
  `).run(loginId, hash, Date.now())
  if (generated) {
    console.log(`\n==== 初期管理者を作成しました ====\n  ID: ${loginId}\n  パスワード: ${generated}\n  (ログイン後に変更してください)\n`)
  }
}
