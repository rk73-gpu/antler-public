import type { DatabaseSync } from 'node:sqlite'
import { fail } from './errors.ts'

const MB = 1024 ** 2
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_UPLOADS_PER_USER = 3

/** 共有ファイルの容量を制限する。1人が全体を使い切らないよう、直近24時間と累計の両方で数える */
export class Storage {
  readonly userDailyMb: number
  readonly userTotalMb: number
  readonly totalMb: number
  #uploading = new Map<number, number>()
  #userUsage
  #totalUsage

  constructor(db: DatabaseSync, userDailyMb: number, userTotalMb: number, totalMb: number) {
    this.userDailyMb = userDailyMb
    this.userTotalMb = userTotalMb
    this.totalMb = totalMb
    this.#userUsage = db.prepare(`
      SELECT COALESCE(SUM(a.size), 0) AS total, COALESCE(SUM(a.size) FILTER (WHERE x.created_at > ?), 0) AS daily
      FROM messages x JOIN attachments a ON a.message_id = x.id WHERE x.user_id = ?`)
    this.#totalUsage = db.prepare('SELECT COALESCE(SUM(size), 0) AS size FROM attachments')
  }

  usedBytes() {
    return (this.#totalUsage.get() as { size: number }).size
  }

  /** あとincomingバイト受け取れるか。受け取れなければ413にする */
  check(userId: number, incoming: number) {
    if (this.usedBytes() + incoming > this.totalMb * MB) {
      fail(413, '共有ファイル全体の容量が上限に達したため、送れません。管理者に連絡してください')
    }
    const { total, daily } = this.#userUsage.get(Date.now() - DAY_MS, userId) as { total: number; daily: number }
    if (total + incoming > this.userTotalMb * MB) {
      fail(413, `1人が送れるファイルの累計(${this.userTotalMb}MB)に達したため、送れません。管理者に連絡してください`)
    }
    if (daily + incoming > this.userDailyMb * MB) {
      const left = Math.max(0, Math.floor(this.userDailyMb - daily / MB))
      fail(413, `1人が24時間に送れるファイルは合計${this.userDailyMb}MBまでです(残り約${left}MB)`)
    }
  }

  /** 受信中のファイルはまだ使用量に含まれないため、同時に送れる数も制限する */
  begin(userId: number) {
    const n = this.#uploading.get(userId) ?? 0
    if (n >= MAX_UPLOADS_PER_USER) fail(429, 'ほかのファイルを送信中です。終わってからやり直してください')
    this.#uploading.set(userId, n + 1)
    return () => {
      const left = this.#uploading.get(userId)! - 1
      if (left) this.#uploading.set(userId, left)
      else this.#uploading.delete(userId)
    }
  }
}
