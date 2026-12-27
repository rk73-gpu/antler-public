// 画面テスト用のサーバ。使い捨てのデータで動き、数百人が登録済みの状態を再現する
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildApp } from '../server/src/app.ts'
import { openDb, transaction } from '../server/src/db.ts'
import { hashPassword } from '../server/src/password.ts'
import { PASSWORD } from './shared.ts'

const dataDir = mkdtempSync(join(tmpdir(), 'antler-e2e-'))
const app = await buildApp({ dataDir, webRoot: resolve(import.meta.dirname, '../web/dist'), adminPassword: PASSWORD, maxFileMb: 2, maxUserDailyMb: 25 })
const hash = await hashPassword(PASSWORD)
const db = openDb(dataDir)
const insert = db.prepare("INSERT INTO users (login_id, display_name, password_hash, status, created_at) VALUES (?, ?, ?, 'approved', 0)")
const others = process.env.E2E_EMPTY ? 0 : 400
transaction(db, () => { for (let i = 0; i < others; i++) insert.run(`other${i}`, `その他${i}`, hash) })
// テストごとに、承認済みの新しいユーザを1人作る
let created = 0
app.post('/e2e/user', () => {
  const n = ++created
  insert.run(`user${n}`, `職員${n}番`, hash)
  return { loginId: `user${n}`, name: `職員${n}番` }
})
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT) })
console.log('antler e2e ready')
for (const s of ['SIGINT', 'SIGTERM'] as const) {
  process.once(s, () => void app.close().then(() => { rmSync(dataDir, { recursive: true }); process.exit(0) }))
}
