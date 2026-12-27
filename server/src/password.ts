import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { fail } from './errors.ts'

const N = 2 ** 15
const common = new Set(['password', 'password1', 'passw0rd', '12345678', '123456789', '1234567890', '87654321', 'qwertyui', 'qwerty123', 'abcd1234'])

export function requireStrong(password: string, loginId: string) {
  const p = password.toLowerCase()
  if (p === loginId.toLowerCase() || common.has(p) || /^(.)\1*$/u.test(p)) {
    fail(400, '推測されやすいパスワードは使えません。別のものにしてください')
  }
}

function derive(password: string, salt: Buffer, n: number) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, { N: n, r: 8, p: 1, maxmem: 256 * n * 8 }, (e, key) =>
      e ? reject(e) : resolve(key)))
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  return `scrypt$${N}$${salt.toString('base64')}$${(await derive(password, salt, N)).toString('base64')}`
}

export async function verifyPassword(password: string, stored: string) {
  const [, n, salt, key] = stored.split('$')
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64'), Number(n)), Buffer.from(key, 'base64'))
}
