import type { ServerResponse } from 'node:http'
import type { ServerEvent } from '../../shared/types.ts'

interface Client { res: ServerResponse; userId: number; tokenHash: string }

/** SSEで接続中のブラウザを管理し、ユーザ単位でイベントを配る */
export class Hub {
  #clients = new Set<Client>()
  #timer: NodeJS.Timeout

  constructor(isSessionValid: (tokenHash: string) => boolean) {
    // 無通信による切断を防ぎつつ、期限切れのセッションを切る
    this.#timer = setInterval(() => {
      for (const c of this.#clients) {
        if (isSessionValid(c.tokenHash)) this.#write(c, ': ping\n\n')
        else c.res.end()
      }
    }, 25_000)
    this.#timer.unref()
  }

  count(userId: number) {
    let n = 0
    for (const c of this.#clients) if (c.userId === userId) n++
    return n
  }

  add(client: Client) {
    this.#clients.add(client)
    client.res.on('close', () => this.#clients.delete(client))
    this.#write(client, 'retry: 3000\n\n')
  }

  send(userIds: Iterable<number>, event: ServerEvent) {
    const targets = new Set(userIds)
    const data = `data: ${JSON.stringify(event)}\n\n`
    for (const c of this.#clients) if (targets.has(c.userId)) this.#write(c, data)
  }

  disconnect(match: (c: Client) => boolean) {
    for (const c of this.#clients) if (match(c)) c.res.end()
  }

  close() {
    clearInterval(this.#timer)
    this.disconnect(() => true)
  }

  #write(c: Client, data: string) {
    // 受信が滞った接続は切る。ブラウザが再接続して差分を取り直す
    if (c.res.writableLength > 1_000_000) c.res.destroy()
    else if (!c.res.writableEnded) c.res.write(data)
  }
}
