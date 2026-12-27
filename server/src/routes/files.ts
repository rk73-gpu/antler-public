import type { FastifyInstance } from 'fastify'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Attachment } from '../../../shared/types.ts'
import type { Context } from '../app.ts'
import { audit } from '../audit.ts'
import { fail } from '../errors.ts'

// 画面内で開いても安全な形式だけを列挙する。HTMLやSVGなどはスクリプトを含められるため、必ずダウンロードさせる
const images = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const audios = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac',
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/webm', 'audio/flac',
])

export function viewOf(mime: string): Attachment['view'] {
  return images.has(mime) ? 'image' : audios.has(mime) ? 'audio' : 'file'
}

export function fileRoutes(app: FastifyInstance, { db, uploadDir }: Context) {
  // 参加しているチャンネルの、見える範囲のメッセージに付いたファイルだけを返す
  const find = db.prepare(`
    SELECT a.id, a.name, a.mime, a.size, x.id AS messageId, x.channel_id AS channelId FROM attachments a
    JOIN messages x ON x.id = a.message_id
    JOIN channel_members m ON m.channel_id = x.channel_id AND m.user_id = ?
    WHERE a.id = ? AND x.id > m.visible_after`)

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/files/:id', async (req, reply) => {
    const file = find.get(req.user.id, req.params.id) as
      { id: string; name: string; mime: string; size: number; messageId: number; channelId: number } | undefined
    if (!file) fail(404, 'ファイルが見つかりません')

    const notModified = req.headers['if-none-match'] === `"${file.id}"`
    // ヘッダーを決める前に開き、実体がなければ404にする
    const handle = notModified ? null : await open(join(uploadDir, file.id)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
      req.log.error({ fileId: file.id }, 'ファイルの実体がありません')
      return fail(404, 'ファイルが見つかりません')
    })

    const inline = viewOf(file.mime) !== 'file' && req.query.download === undefined
    reply.headers({
      'Content-Type': inline ? file.mime : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeName(file.name)}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // 端末に保存した分も、使う前に毎回サーバで権限を確認させる
      'Cache-Control': 'private, no-cache',
      'Accept-Ranges': 'bytes',
      ETag: `"${file.id}"`,
    })
    if (!handle) return reply.code(304).send()

    // iPhoneのSafariは、範囲指定の取得に対応していないと音声を再生できない
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
    // 音声の再生では続きが何度も要求されるので、先頭から渡すときだけ記録する
    if (!range || Number(range[1]) === 0) {
      audit(db, req, 'file_opened', { channelId: file.channelId, messageId: file.messageId, detail: file.id })
    }
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1
      if (start > end) {
        await handle.close()
        return reply.code(416).header('Content-Range', `bytes */${file.size}`).send()
      }
      reply.code(206).headers({ 'Content-Range': `bytes ${start}-${end}/${file.size}`, 'Content-Length': end - start + 1 })
      return reply.send(handle.createReadStream({ start, end }))
    }
    reply.header('Content-Length', file.size)
    return reply.send(handle.createReadStream())
  })
}

function encodeName(name: string) {
  return encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
