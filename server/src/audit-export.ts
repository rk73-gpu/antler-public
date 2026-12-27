// 操作の記録をCSVで標準出力に書き出す: node server/src/audit-export.ts
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(join(resolve(process.env.DATA_DIR || 'data'), 'antler.db'), { readOnly: true })
const rows = db.prepare(`
  SELECT l.id, l.at, l.action, a.login_id AS actor, u.login_id AS user, l.channel_id, l.message_id, l.detail, l.ip
  FROM audit_log l LEFT JOIN users a ON a.id = l.actor_id LEFT JOIN users u ON u.id = l.user_id ORDER BY l.id`)

// 表計算ソフトで開いたとき、値が数式として実行されないようにする
const cell = (v: unknown) => {
  const s = String(v ?? '')
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`
}
const line = (values: unknown[]) => process.stdout.write(values.map(cell).join(',') + '\r\n')

process.stdout.write('\ufeff') // Excelで文字化けしないようにする
line(['番号', '日時(UTC)', '操作', '操作した人', '操作された人', 'チャンネル', 'メッセージ', '補足', '接続元'])
for (const r of rows.iterate() as Iterable<Record<string, unknown>>) {
  line([r.id, new Date(Number(r.at)).toISOString(), r.action, r.actor, r.user, r.channel_id, r.message_id, r.detail, r.ip])
}
db.close()
