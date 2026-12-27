import type { FastifyInstance } from 'fastify'
import type { AdminUser, Role, StorageUsage, UserStatus } from '../../../shared/types.ts'
import type { Context } from '../app.ts'
import { audit, type AuditAction } from '../audit.ts'
import { fail } from '../errors.ts'
import { hashPassword, requireStrong } from '../password.ts'
import { endSessions, passwordSchema } from './auth.ts'

// 操作ごとに、実行できる元の状態と、実行後の状態
const actions: Record<string, { from: UserStatus[]; to: UserStatus }> = {
  approve: { from: ['pending', 'rejected'], to: 'approved' },
  reject: { from: ['pending'], to: 'rejected' },
  suspend: { from: ['approved'], to: 'suspended' },
  resume: { from: ['suspended'], to: 'approved' },
}

const params = { type: 'object', properties: { id: { type: 'integer' } } } as const

export function adminRoutes(app: FastifyInstance, ctx: Context) {
  const { db, hub } = ctx

  app.register(async (admin) => {
    admin.addHook('onRequest', async (req) => {
      if (req.user.role !== 'admin') fail(403, '管理者だけが利用できます')
    })

    const notifyAdmins = () => {
      const ids = db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as { id: number }[]
      hub.send(ids.map((a) => a.id), { type: 'admin' })
    }
    // 自分自身は変更できないので、有効な管理者が必ず1人は残る
    const target = (id: number, selfId: number) => {
      if (id === selfId) fail(400, '自分自身には実行できません')
      const user = db.prepare('SELECT login_id AS loginId, status FROM users WHERE id = ?').get(id) as
        { loginId: string; status: UserStatus } | undefined
      return user ?? fail(404, 'ユーザが見つかりません')
    }

    admin.get('/api/admin/users', async (): Promise<AdminUser[]> =>
      db.prepare(`
        SELECT id, login_id AS loginId, display_name AS displayName, role, status, created_at AS createdAt
        FROM users ORDER BY created_at DESC, id DESC`).all() as unknown as AdminUser[])

    admin.get('/api/admin/storage', async (): Promise<StorageUsage> => ({
      used: ctx.storage.usedBytes(),
      total: ctx.storage.totalMb * 1024 ** 2,
    }))

    admin.post<{ Params: { id: number }; Body: { action: string } }>('/api/admin/users/:id/status', {
      schema: {
        params,
        body: { type: 'object', required: ['action'], properties: { action: { enum: Object.keys(actions) } } },
      },
    }, async (req) => {
      const { from, to } = actions[req.body.action]
      const user = target(req.params.id, req.user.id)
      if (!from.includes(user.status)) fail(409, 'ほかの管理者がすでに処理しました。一覧を更新してください')
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(to, req.params.id)
      if (to === 'suspended') endSessions(ctx, req.params.id)
      audit(db, req, `user_${req.body.action}` as AuditAction, { userId: req.params.id })
      notifyAdmins()
      return { ok: true }
    })

    admin.post<{ Params: { id: number }; Body: { role: Role } }>('/api/admin/users/:id/role', {
      schema: {
        params,
        body: { type: 'object', required: ['role'], properties: { role: { enum: ['admin', 'user'] } } },
      },
    }, async (req) => {
      if (target(req.params.id, req.user.id).status !== 'approved') fail(409, '承認済みのユーザではありません')
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, req.params.id)
      // 権限の変化を画面に反映させるため、ログインし直してもらう
      endSessions(ctx, req.params.id)
      audit(db, req, 'role_changed', { userId: req.params.id, detail: req.body.role })
      notifyAdmins()
      return { ok: true }
    })

    admin.post<{ Params: { id: number }; Body: { password: string } }>('/api/admin/users/:id/password', {
      schema: { params, body: { type: 'object', required: ['password'], properties: { password: passwordSchema } } },
    }, async (req) => {
      requireStrong(req.body.password, target(req.params.id, req.user.id).loginId)
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(req.body.password), req.params.id)
      endSessions(ctx, req.params.id)
      audit(db, req, 'password_reset', { userId: req.params.id })
      return { ok: true }
    })
  })
}
