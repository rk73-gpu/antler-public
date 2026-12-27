import type { FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'

export type AuditAction =
  | 'register' | 'login' | 'login_failed' | 'logout' | 'password_changed'
  | 'user_approve' | 'user_reject' | 'user_suspend' | 'user_resume' | 'role_changed' | 'password_reset'
  | 'channel_created' | 'channel_renamed' | 'channel_left' | 'channel_deleted' | 'member_invited' | 'member_removed'
  | 'message_edited' | 'message_deleted' | 'file_opened' | 'file_deleted'

interface Target {
  /** 操作した人。省略するとログイン中の本人 */
  actorId?: number | null
  /** 操作された人 */
  userId?: number
  channelId?: number
  messageId?: number
  detail?: string
}

/** 操作の記録を残す。本文やパスワードなど、内容そのものは渡さないこと */
export function audit(db: DatabaseSync, req: FastifyRequest, action: AuditAction, target: Target = {}) {
  const actorId = target.actorId === undefined ? req.user.id : target.actorId
  db.prepare(`
    INSERT INTO audit_log (at, action, actor_id, user_id, channel_id, message_id, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(Date.now(), action, actorId, target.userId ?? null, target.channelId ?? null, target.messageId ?? null,
      target.detail ?? null, req.ip)
}
