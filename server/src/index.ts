import { resolve } from 'node:path'
import { buildApp } from './app.ts'

const env = process.env

function positive(name: string, fallback: number) {
  const value = Number(env[name] || fallback)
  if (!(value > 0 && Number.isFinite(value))) throw new Error(`${name} には正の数を指定してください`)
  return value
}

const app = await buildApp({
  dataDir: resolve(env.DATA_DIR || 'data'),
  webRoot: resolve(import.meta.dirname, '../../web/dist'),
  adminId: env.ADMIN_ID,
  adminPassword: env.ADMIN_PASSWORD,
  maxFileMb: positive('MAX_FILE_MB', 50),
  maxUserDailyMb: positive('MAX_USER_DAILY_MB', 500),
  maxUserTotalMb: positive('MAX_USER_TOTAL_GB', 5) * 1024,
  maxTotalMb: positive('MAX_TOTAL_GB', 50) * 1024,
  logger: true,
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)))
}

await app.listen({ host: '0.0.0.0', port: Number(env.PORT || 8080) })
