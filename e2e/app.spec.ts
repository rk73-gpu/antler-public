import { AxeBuilder } from '@axe-core/playwright'
import { test as base, expect, request, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { PASSWORD } from './shared.ts'

interface Person { id: number; loginId: string; name: string; api: APIRequestContext; open: (path?: string) => Promise<Page> }
interface Fixtures { person: () => Promise<Person>; admin: APIRequestContext }

const signIn = async (baseURL: string, loginId: string) => {
  const api = await request.newContext({ baseURL })
  expect((await api.post('/api/login', { data: { loginId, password: PASSWORD } })).ok()).toBe(true)
  return api
}

const test = base.extend<Fixtures>({
  person: async ({ browser, contextOptions, baseURL, request: http }, use) => {
    const errors: string[] = []
    const people: Person[] = []
    const contexts: Awaited<ReturnType<Browser['newContext']>>[] = []
    await use(async () => {
      const { loginId, name } = await (await http.post('/e2e/user')).json()
      const api = await signIn(baseURL!, loginId)
      const { id } = await (await api.get('/api/me')).json()
      const person: Person = {
        id, loginId, name, api,
        open: async (path = '/') => {
          const context = await browser.newContext({ ...contextOptions, storageState: await api.storageState() })
          contexts.push(context)
          const page = await context.newPage()
          page.on('pageerror', (e) => errors.push(String(e)))
          await page.goto(path)
          return page
        },
      }
      people.push(person)
      return person
    })
    for (const c of contexts) await c.close()
    for (const p of people) await p.api.dispose()
    expect(errors, '画面で例外が起きていない').toEqual([])
  },
  admin: async ({ baseURL }, use) => {
    const api = await signIn(baseURL!, 'admin')
    await use(api)
    await api.dispose()
  },
})

const mobile = (page: Page) => page.viewportSize()!.width < 768
const input = (page: Page) => page.getByRole('textbox', { name: 'メッセージ' })
const bodies = (page: Page) => page.locator('.message .body')

async function createChannel(a: Person, name: string, ...others: Person[]) {
  const res = await a.api.post('/api/channels', { data: { name, userIds: others.map((o) => o.id) } })
  return (await res.json()).id as number
}
async function post(p: Person, channel: number, body: string) {
  const res = await p.api.post(`/api/channels/${channel}/messages`, { multipart: { body } })
  expect(res.status()).toBe(201)
}
async function send(page: Page, text: string) {
  await input(page).fill(text)
  await page.getByRole('button', { name: '送信' }).click()
  await expect(input(page)).toHaveValue('')
}
const noOverflow = (page: Page) => expect.poll(() =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .disableRules('landmark-one-main') // スマホの一覧画面は、画面全体がナビゲーションのため
    .analyze()
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual([])
}

test('登録申請から承認、ログイン、ログアウトまで', async ({ page, admin }, info) => {
  const loginId = `new-${info.project.name}-${info.workerIndex}`
  const login = async () => {
    await page.getByLabel('ID').fill(loginId)
    await page.getByLabel('パスワード').fill(PASSWORD)
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
  }
  await page.goto('/')
  await accessible(page)
  await page.getByRole('button', { name: '利用を申請' }).click()
  await accessible(page)
  await page.getByLabel('ID').fill(loginId)
  await page.getByLabel('表示名').fill('新人 さくら')
  await page.getByLabel('パスワード').fill('12345678')
  await page.getByRole('button', { name: '申請する' }).click()
  await expect(page.getByRole('alert')).toContainText('推測されやすい')
  await page.getByLabel('パスワード').fill(PASSWORD)
  await page.getByRole('button', { name: '申請する' }).click()
  await page.getByRole('button', { name: 'ログイン画面へ' }).click()
  await login()
  await expect(page.getByRole('alert')).toContainText('承認待ち')

  const users = await (await admin.get('/api/admin/users')).json() as { id: number; loginId: string }[]
  await admin.post(`/api/admin/users/${users.find((u) => u.loginId === loginId)!.id}/status`, { data: { action: 'approve' } })
  await login()
  await expect(page.getByText('まだチャンネルがありません')).toBeVisible()
  await expect(page.getByRole('link', { name: 'ユーザ管理' })).toHaveCount(0)
  await page.getByRole('button', { name: /設定・ログアウト/ }).click()
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible()
  await page.goto('/#/admin')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible()
})

test('チャンネルを作成し、双方向にすぐ届き、未読が付いて消える', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const pa = await a.open()
  const pb = await b.open()
  await pa.getByRole('button', { name: 'チャンネルを作成', exact: true }).click()
  const dialog = pa.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: '相手を選んでください' })).toBeDisabled()
  await dialog.getByLabel(/チャンネル名/).fill('3階病棟')
  await dialog.getByRole('searchbox').fill('該当なし')
  await expect(dialog.getByText('該当する人がいません')).toBeVisible()
  await dialog.getByRole('searchbox').fill(b.name)
  await dialog.getByRole('checkbox', { name: new RegExp(b.name) }).check()
  await accessible(pa)
  await dialog.getByRole('button', { name: '1人と作成' }).click()
  await expect(pa.locator('.main-header h1')).toContainText('3階病棟')
  await expect(dialog).toHaveCount(0)

  await expect(pb.getByRole('link', { name: /3階病棟/ })).toBeVisible()
  await send(pa, '1行目\n2行目')
  await expect(pb.getByLabel('未読1件')).toBeVisible()
  await expect(pb).toHaveTitle('(1) antler')
  await accessible(pb)
  await pb.getByRole('link', { name: /3階病棟/ }).click()
  await expect(bodies(pb)).toHaveText(['1行目\n2行目'], { useInnerText: true })
  await expect(pb).toHaveTitle('antler')
  await send(pb, '了解です')
  await expect(bodies(pa).last()).toHaveText('了解です')
  await accessible(pa)
  await noOverflow(pa)
})

test('途中参加者には招待前の内容が見えない。作成者以外も招待できる', async ({ person }) => {
  const [a, b, c] = [await person(), await person(), await person()]
  const ch = await createChannel(a, '履歴', b)
  await post(a, ch, '招待前の内容')
  const pc = await c.open()
  const pb = await b.open(`/#/c/${ch}`)
  await expect(bodies(pb)).toHaveText(['招待前の内容'])
  await pb.getByRole('button', { name: 'メンバー2人' }).click()
  await accessible(pb)
  await pb.getByRole('button', { name: 'メンバーを招待' }).click()
  await pb.getByRole('searchbox').fill(c.name)
  await pb.getByRole('checkbox', { name: new RegExp(c.name) }).check()
  await pb.getByRole('button', { name: '1人を招待' }).click()
  await expect(pb.getByRole('button', { name: 'メンバー3人' })).toBeVisible()
  await pc.getByRole('link', { name: /履歴/ }).click()
  await expect(pc.locator('.system')).toHaveCount(1)
  await post(a, ch, '招待後の内容')
  await expect(bodies(pc)).toHaveText(['招待後の内容'])
  await expect(pc.getByText('招待前の内容')).toHaveCount(0)
})

test('画像と音声は画面内で開け、ほかの形式は元の名前でダウンロードできる', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, 'ファイル', b)
  const [pa, pb] = [await a.open(`/#/c/${ch}`), await b.open(`/#/c/${ch}`)]
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const wav = Buffer.alloc(8044, 128)
  wav.write('RIFF', 0); wav.writeUInt32LE(8036, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28)
  wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(8000, 40)
  const picker = pa.locator('input[type=file]')
  await picker.setInputFiles([
    { name: '写真.png', mimeType: 'image/png', buffer: png },
    { name: '申し送り.wav', mimeType: 'audio/wav', buffer: wav },
    { name: '勤務表 (1).csv', mimeType: 'text/csv', buffer: Buffer.from('a,b') },
    { name: '不要.txt', mimeType: 'text/plain', buffer: Buffer.from('x') },
  ])
  await pa.getByRole('button', { name: '不要.txtを外す' }).click()
  await picker.setInputFiles({ name: '大きい.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) })
  await expect(pa.getByRole('alert')).toContainText('1件2MBまで')
  await expect(pa.locator('.pending-files li')).toHaveCount(3)
  await pa.getByRole('button', { name: '送信' }).click()

  await expect(pb.locator('.file')).toHaveCount(3)
  await expect.poll(() => pb.getByRole('img', { name: '写真.png' }).evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(1)
  await expect.poll(() => pb.locator('audio').evaluate((e: HTMLAudioElement) => e.duration)).toBeCloseTo(1, 1)
  const download = pb.waitForEvent('download')
  await pb.getByRole('link', { name: /勤務表/ }).click()
  expect((await download).suggestedFilename()).toBe('勤務表 (1).csv')
  await accessible(pb)
})

test('容量の上限に達すると、理由を表示して添付を残す。管理画面で使用量を確認できる', async ({ person, admin, browser, contextOptions }) => {
  const [a, b] = [await person(), await person()]
  const page = await a.open(`/#/c/${await createChannel(a, '容量', b)}`)
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `${i}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(1.9 * 1024 * 1024) }))
  await page.locator('input[type=file]').setInputFiles(files)
  await page.getByRole('button', { name: '送信' }).click()
  await expect(page.locator('.file')).toHaveCount(10)
  await page.locator('input[type=file]').setInputFiles(files)
  await page.getByRole('button', { name: '送信' }).click()
  await expect(page.getByRole('alert')).toContainText('24時間に送れるファイルは合計25MBまで')
  await expect(page.locator('.pending-files li')).toHaveCount(10)

  const context = await browser.newContext({ ...contextOptions, storageState: await admin.storageState() })
  const adminPage = await context.newPage()
  await adminPage.goto('/#/admin')
  await expect(adminPage.getByText(/MB \/ 50.0 GB/)).toBeVisible()
  await context.close()
})

test('HTMLやスクリプトを含む入力は、文字として表示される', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const xss = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>'
  const ch = await createChannel(a, xss.slice(0, 50), b)
  await post(a, ch, `${xss} javascript:alert(1) https://example.com/"onmouseover="window.pwned=1`)
  await a.api.post(`/api/channels/${ch}/messages`, { multipart: { f: { name: '"><img src=x onerror=pwned=1>.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="window.pwned=1"/>') } } })
  const page = await b.open(`/#/c/${ch}`)
  await expect(bodies(page).first()).toContainText(xss)
  await expect(page.locator('.file')).toHaveCount(1)
  await expect(page.locator('.message img, .channel img, main script')).toHaveCount(0)
  await expect(page.locator('.body a')).toHaveAttribute('href', 'https://example.com/')
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false)
})

test('Enterの扱い: PCは送信、変換中とShift+Enterは送らない。スマホは改行', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const page = await a.open(`/#/c/${await createChannel(a, 'Enter', b)}`)
  await input(page).fill('かんじ')
  await input(page).evaluate((e) => e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true })))
  await input(page).press('Shift+Enter')
  await expect(input(page)).toHaveValue('かんじ\n')
  await input(page).fill('送る')
  await input(page).press('Enter')
  if (mobile(page)) await expect(input(page)).toHaveValue('送る\n')
  else await expect(bodies(page)).toHaveText(['送る'])
})

test('長い履歴: 最新から表示し、さかのぼっても欠けや重複がなく、読んでいる位置が動かない', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, '長い履歴', b)
  for (let i = 0; i < 120; i++) await post(a, ch, `連絡${i}`)
  const page = await b.open(`/#/c/${ch}`)
  await expect(bodies(page).last()).toBeInViewport()
  await expect(bodies(page).last()).toHaveText('連絡119')
  const timeline = page.locator('.timeline')
  await expect(async () => {
    await timeline.evaluate((e) => { e.scrollTop = -e.scrollHeight })
    await expect(bodies(page)).toHaveCount(120, { timeout: 300 })
  }).toPass()
  expect(await bodies(page).allTextContents()).toEqual(Array.from({ length: 120 }, (_, i) => `連絡${i}`))

  const target = page.getByText('連絡60', { exact: true })
  await target.evaluate((e) => e.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(200)
  const before = (await target.boundingBox())!.y
  await post(a, ch, '新着\n2行\n3行')
  await expect(bodies(page)).toHaveCount(121)
  await page.waitForTimeout(100)
  expect(Math.abs((await target.boundingBox())!.y - before)).toBeLessThan(3)
  await page.getByRole('button', { name: '最新へ' }).click()
  await expect(bodies(page).last()).toBeInViewport()
})

test('通信が切れても入力は消えず、復帰後に取りこぼしなく1回だけ届く', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, '切断', b)
  const page = await a.open(`/#/c/${ch}`)
  await expect(page.locator('.system')).toBeVisible()
  // サーバには届いたのに応答だけ失われた場合を再現する
  let lost = false
  await page.route('**/api/channels/*/messages', async (route) => {
    if (route.request().method() !== 'POST' || lost) return route.continue()
    lost = true
    await route.fetch()
    await route.abort()
  })
  await input(page).fill('大事な連絡')
  await page.getByRole('button', { name: '送信' }).click()
  await expect(page.getByRole('alert')).toContainText('接続できません')
  await expect(input(page)).toHaveValue('大事な連絡')
  await page.getByRole('button', { name: '送信' }).click()
  await expect(input(page)).toHaveValue('')
  await expect(bodies(page)).toHaveText(['大事な連絡'])

  await page.context().setOffline(true)
  await post(b, ch, '切断中の連絡')
  await page.context().setOffline(false)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(bodies(page)).toHaveText(['大事な連絡', '切断中の連絡'])
})

test('書きかけはチャンネルごとに残り、ログアウトすると消える。戻る操作と再読み込みも効く', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const [one, two] = [await createChannel(a, '部屋1', b), await createChannel(a, '部屋2', b)]
  const page = await a.open()
  await page.getByRole('link', { name: /部屋1/ }).click()
  await input(page).fill('書きかけ')
  await page.goBack()
  if (mobile(page)) await expect(page.locator('.main-header h1')).toBeHidden()
  await page.getByRole('link', { name: /部屋2/ }).click()
  await expect(input(page)).toHaveValue('')
  await page.goto(`/#/c/${one}`)
  await expect(input(page)).toHaveValue('書きかけ')
  await page.goto(`/#/c/${two}`)
  await page.reload()
  await expect(page.locator('.main-header h1')).toContainText('部屋2')
  await page.goto('/#/c/999999')
  await expect(page.getByText('チャンネルが見つかりません')).toBeVisible()

  await page.goto(`/#/c/${one}`)
  await input(page).fill('他人に見せない')
  await page.goto('/#/')
  await page.getByRole('button', { name: /設定・ログアウト/ }).click()
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
  await page.getByLabel('ID').fill(b.loginId)
  await page.getByLabel('パスワード').fill(PASSWORD)
  await page.getByRole('button', { name: 'ログイン', exact: true }).click()
  await page.getByRole('link', { name: /部屋1/ }).click()
  await expect(input(page)).toHaveValue('')
})

test('管理者: 停止、解除、パスワード再設定、権限の変更', async ({ person, admin, browser, contextOptions }) => {
  const target = await person()
  const victim = await target.open()
  await expect(victim.getByText('まだチャンネルがありません')).toBeVisible()
  const context = await browser.newContext({ ...contextOptions, storageState: await admin.storageState() })
  const page = await context.newPage()
  await page.goto('/#/admin')
  const row = page.locator('.row').filter({ has: page.getByText(new RegExp(`^${target.name}`)) })
  await row.getByText('操作').click()

  page.once('dialog', (d) => d.dismiss())
  await row.getByRole('button', { name: '停止', exact: true }).click()
  await expect(row.getByText('利用中')).toBeVisible()
  page.on('dialog', (d) => d.accept())
  await row.getByRole('button', { name: '停止', exact: true }).click()
  await expect(row.getByText('停止中')).toBeVisible()
  await expect(victim.getByRole('heading', { name: 'ログイン' })).toBeVisible({ timeout: 10_000 })
  await row.getByRole('button', { name: '停止を解除' }).click()
  await expect(row.getByText('利用中')).toBeVisible()

  await row.getByRole('button', { name: 'パスワード再設定' }).click()
  await page.getByRole('dialog').getByLabel('新しいパスワード').fill('reset-by-admin')
  await page.getByRole('button', { name: '再設定する' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await row.getByRole('button', { name: '管理者にする' }).click()
  await expect(row.getByText('管理者', { exact: true })).toBeVisible()
  await victim.getByLabel('ID').fill(target.loginId)
  await victim.getByLabel('パスワード').fill('reset-by-admin')
  await victim.getByRole('button', { name: 'ログイン', exact: true }).click()
  await expect(victim.getByRole('link', { name: /ユーザ管理/ })).toBeVisible()
  await row.getByRole('button', { name: '管理者から外す' }).click()
  await expect(victim.getByRole('heading', { name: 'ログイン' })).toBeVisible({ timeout: 10_000 })
  await noOverflow(page)
  await context.close()
})

test('設定: パスワード変更。ダイアログはEscで閉じ、元のボタンに戻る', async ({ person }) => {
  const a = await person()
  const page = await a.open()
  const opener = page.getByRole('button', { name: /設定・ログアウト/ })
  await opener.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await accessible(page)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(opener).toBeFocused()
  await opener.click()
  await page.getByLabel('現在のパスワード').fill('wrong-password')
  await page.getByLabel('新しいパスワード').fill('changed-pass-1')
  await page.getByRole('button', { name: '変更する' }).click()
  await expect(page.getByRole('alert')).toContainText('現在のパスワードが違います')
  await page.getByLabel('現在のパスワード').fill(PASSWORD)
  await page.getByRole('button', { name: '変更する' }).click()
  await expect(page.getByRole('status')).toContainText('変更しました')
})

test('さまざまな画面幅と長い文字でも、はみ出さず操作できる', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, 'とても長い名前のチャンネル'.repeat(3), b)
  await post(a, ch, 'W'.repeat(400))
  await post(a, ch, `https://example.com/${'x'.repeat(300)}`)
  await a.api.post(`/api/channels/${ch}/messages`, { multipart: { f: { name: `${'長い名前'.repeat(20)}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('x') } } })
  const page = await a.open(`/#/c/${ch}`)
  await expect(page.locator('.file')).toBeVisible()
  for (const [width, height] of [[320, 568], [375, 667], [667, 375], [768, 1024], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    for (const hash of ['#/', `#/c/${ch}`]) {
      await page.evaluate((h) => { location.hash = h }, hash)
      await page.waitForTimeout(50)
      const problems = await page.evaluate(() => {
        const found: string[] = []
        if (document.documentElement.scrollWidth > innerWidth) found.push('横スクロール')
        for (const e of document.querySelectorAll<HTMLElement>('button, .icon-button, textarea, .file, .channel, .message')) {
          const r = e.getBoundingClientRect()
          if (!r.width || getComputedStyle(e).visibility === 'hidden') continue
          if (r.left < -1 || r.right > innerWidth + 1) found.push(`はみ出し ${e.className || e.tagName}`)
          if (e.matches('button, .icon-button') && r.height < 40) found.push(`小さい ${e.className} ${r.height}`)
        }
        return found
      })
      expect(problems, `${width}x${height} ${hash}`).toEqual([])
    }
    await expect(input(page)).toBeInViewport()
  }
  await page.setViewportSize({ width: 320, height: 568 })
  await page.getByRole('button', { name: 'メンバー2人' }).click()
  await page.getByRole('button', { name: 'メンバーを招待' }).click()
  await page.getByRole('button', { name: '招待する人を選んでください' }).scrollIntoViewIfNeeded()
  await expect(page.getByRole('button', { name: '招待する人を選んでください' })).toBeInViewport()
  await noOverflow(page)
})

const menu = (page: Page, text: string) => page.locator('.message', { hasText: text }).getByRole('button', { name: 'メッセージを編集・削除' })

test('メッセージの編集と削除が、相手の画面にもすぐ反映される', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, '編集', b)
  await post(a, ch, '元の文章')
  await post(b, ch, '相手の文章')
  await a.api.post(`/api/channels/${ch}/messages`, { multipart: { body: '添付つき', f: { name: 'メモ.txt', mimeType: 'text/plain', buffer: Buffer.from('x') } } })
  const [pa, pb] = [await a.open(`/#/c/${ch}`), await b.open(`/#/c/${ch}`)]
  await expect(bodies(pb)).toHaveCount(3)
  await expect(menu(pa, '相手の文章')).toHaveCount(0)
  await expect(menu(pb, '元の文章')).toHaveCount(0)

  await menu(pa, '元の文章').click()
  await accessible(pa)
  await pa.getByRole('dialog').getByLabel('本文').fill('直した文章')
  await pa.getByRole('button', { name: '保存する' }).click()
  await expect(pa.getByRole('dialog')).toHaveCount(0)
  await expect(pb.locator('.message').first()).toContainText('直した文章(編集済み)')

  pa.on('dialog', (d) => d.accept())
  await menu(pa, '添付つき').click()
  await pa.getByRole('button', { name: 'メモ.txtを削除' }).click()
  await expect(pb.locator('.file')).toHaveCount(0)
  await pa.keyboard.press('Escape')

  // 切断中に消されたメッセージも、復帰後に消える
  await expect(pb.getByText('直した文章')).toBeVisible()
  await pb.context().setOffline(true)
  await menu(pa, '直した文章').click()
  await pa.getByRole('button', { name: 'メッセージを削除' }).click()
  await expect(pa.getByText('このメッセージは削除されました')).toBeVisible()
  await pb.context().setOffline(false)
  await pb.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(pb.getByText('このメッセージは削除されました')).toBeVisible()
  await expect(pb.getByText('直した文章')).toHaveCount(0)
  await accessible(pb)
})

test('検索結果から、古いメッセージの前後を開き、最新まで読み進められる', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, '検索先', b)
  for (let i = 0; i < 180; i++) await post(a, ch, i === 40 ? '探しもの <b>重要</b>' : `連絡${i}`)
  const page = await b.open()
  await page.getByRole('button', { name: '検索', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('searchbox').fill('存在しない')
  await dialog.getByRole('button', { name: '検索', exact: true }).click()
  await expect(dialog.getByText('「存在しない」は見つかりませんでした')).toBeVisible()
  await dialog.getByRole('searchbox').fill('探しもの')
  await dialog.getByRole('button', { name: '検索', exact: true }).click()
  await expect(dialog.getByRole('link')).toHaveCount(1)
  await accessible(page)
  await dialog.getByRole('link', { name: /<b>重要<\/b>/ }).click()

  const target = page.locator('.message.target')
  await expect(target).toContainText('探しもの')
  await expect(target).toBeInViewport()
  await expect(bodies(page)).toHaveCount(91)
  // 途中を見ている間は、最新の投稿を間に挟まない
  await post(a, ch, '新着')
  await page.waitForTimeout(300)
  await expect(bodies(page)).toHaveCount(91)
  const more = page.getByRole('button', { name: '続きを読み込む' })
  await more.click()
  await expect(bodies(page)).toHaveCount(141)
  await more.click()
  await expect(bodies(page)).toHaveCount(181)
  await expect(more).toHaveCount(0)
  const texts = await bodies(page).allTextContents()
  expect(texts.filter((_, i) => i !== 40)).toEqual([...Array.from({ length: 180 }, (_, i) => `連絡${i}`).filter((_, i) => i !== 40), '新着'])
  await post(a, ch, 'さらに新着')
  await expect(bodies(page).last()).toHaveText('さらに新着')
})

test('検索先から「最新へ」で戻れ、そこで投稿しても最新が表示される', async ({ person }) => {
  const [a, b] = [await person(), await person()]
  const ch = await createChannel(a, '最新', b)
  for (let i = 0; i < 80; i++) await post(a, ch, `連絡${i}`)
  const { results } = await (await b.api.get('/api/search?q=連絡3')).json() as { results: { message: { id: number; body: string } }[] }
  const id = results.find((r) => r.message.body === '連絡3')!.message.id
  const page = await b.open(`/#/c/${ch}/m/${id}`)
  await expect(page.locator('.target')).toBeInViewport()
  await page.getByRole('button', { name: '最新へ' }).click()
  await expect(bodies(page).last()).toHaveText('連絡79')
  await expect(bodies(page).last()).toBeInViewport()
  await page.goto(`/#/c/${ch}/m/${id}`)
  await expect(page.locator('.target')).toBeInViewport()
  await send(page, '途中から投稿')
  await expect(bodies(page).last()).toHaveText('途中から投稿')
  await expect(bodies(page).last()).toBeInViewport()
})

test('チャンネル名の変更、メンバーを外す、退出と引き継ぎ', async ({ person }) => {
  const [a, b, c] = [await person(), await person(), await person()]
  const ch = await createChannel(a, '旧名', b, c)
  const [pa, pb, pc] = [await a.open(`/#/c/${ch}`), await b.open(`/#/c/${ch}`), await c.open(`/#/c/${ch}`)]
  await pb.getByRole('button', { name: 'メンバー3人' }).click()
  await expect(pb.getByRole('button', { name: '名前を変更' })).toHaveCount(0)
  await expect(pb.getByRole('button', { name: /を外す/ })).toHaveCount(0)
  await pb.keyboard.press('Escape')

  await pa.getByRole('button', { name: 'メンバー3人' }).click()
  await accessible(pa)
  await noOverflow(pa)
  await pa.getByLabel('チャンネル名').fill('新名')
  await pa.getByRole('button', { name: '名前を変更' }).click()
  await expect(pb.locator('.main-header h1')).toContainText('新名')

  await pa.getByRole('button', { name: 'メンバー3人' }).click()
  pa.once('dialog', (d) => d.dismiss())
  await pa.getByRole('button', { name: `${c.name}さんを外す` }).click()
  await expect(pa.getByRole('dialog', { name: 'メンバー(3人)' })).toBeVisible()
  pa.on('dialog', (d) => d.accept())
  await pa.getByRole('button', { name: `${c.name}さんを外す` }).click()
  await expect(pa.getByRole('dialog', { name: 'メンバー(2人)' })).toBeVisible()
  await expect(pc.getByText('チャンネルが見つかりません')).toBeVisible()
  await expect(pc.getByRole('link', { name: /新名/ })).toHaveCount(0)

  await pa.getByRole('button', { name: 'チャンネルから退出' }).click()
  await expect(pa.getByText('まだチャンネルがありません')).toBeVisible()
  await pb.getByRole('button', { name: 'メンバー1人' }).click()
  await expect(pb.getByRole('button', { name: '名前を変更' })).toBeVisible()
  let warning = ''
  pb.on('dialog', (d) => { warning = d.message(); void d.accept() })
  await pb.getByRole('button', { name: 'チャンネルから退出' }).click()
  await expect(pb.getByText('まだチャンネルがありません')).toBeVisible()
  expect(warning).toContain('すべて削除')
})
