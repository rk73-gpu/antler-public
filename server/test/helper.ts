import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'node:test'
import type { AdminUser } from '../../shared/types.ts'
import { buildApp, type Options } from '../src/app.ts'

// 回数制限の状態が混ざらないよう、テストごとにサーバを作り直す
export const PASSWORD = 'correct-horse-1'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn() })

export async function start(options: Partial<Options> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'antler-sec-'))
  const app = await buildApp({ dataDir, adminPassword: PASSWORD, ...options })
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  cleanups.push(async () => { await app.close(); rmSync(dataDir, { recursive: true }) })

  const request = (cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method,
      headers: { cookie, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body instanceof FormData || typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined,
    })
  const login = async (loginId: string, password = PASSWORD) => {
    const res = await request('', 'POST', '/api/login', { loginId, password })
    return { status: res.status, cookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '' }
  }
  const register = (loginId: string, displayName = loginId, password = PASSWORD, extra = {}) =>
    request('', 'POST', '/api/register', { loginId, displayName, password, ...extra })
  const admin = (await login('admin')).cookie
  const users = async () => (await (await request(admin, 'GET', '/api/admin/users')).json()) as AdminUser[]
  const user = async (loginId: string) => {
    assert.equal((await register(loginId)).status, 201)
    const { id } = (await users()).find((u) => u.loginId === loginId)!
    await request(admin, 'POST', `/api/admin/users/${id}/status`, { action: 'approve' })
    return { id, cookie: (await login(loginId)).cookie }
  }
  const channel = async (cookie: string, userId: number) =>
    ((await (await request(cookie, 'POST', '/api/channels', { name: 'x', userIds: [userId] })).json()) as { id: number }).id
  return { app, base, dataDir, request, login, register, admin, users, user, channel }
}

export const form = (body: string, ...files: File[]) => {
  const f = new FormData()
  f.set('body', body)
  for (const x of files) f.append('files', x)
  return f
}
