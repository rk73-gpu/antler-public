import { fail } from './errors.ts'

/** 一定時間内の回数を、キーごとにメモリ上で数える */
export class Throttle {
  #entries = new Map<string, { count: number; until: number }>()
  #max: number
  #windowMs: number

  constructor(max: number, windowMs: number) {
    this.#max = max
    this.#windowMs = windowMs
  }

  /** 1回分を数える。上限に達していたら429にする */
  hit(key: string) {
    const now = Date.now()
    for (const [k, e] of this.#entries) if (e.until <= now) this.#entries.delete(k)
    const entry = this.#entries.get(key) ?? { count: 0, until: now + this.#windowMs }
    if (entry.count >= this.#max) {
      fail(429, `回数が多すぎます。${Math.ceil((entry.until - now) / 60_000)}分ほど待ってからやり直してください`)
    }
    entry.count++
    this.#entries.set(key, entry)
  }

  /** 成功した分は数えなかったことにする */
  undo(key: string) {
    const entry = this.#entries.get(key)
    if (entry && entry.count > 0) entry.count--
  }

  reset(key: string) {
    this.#entries.delete(key)
  }
}
