import { defineConfig, devices } from '@playwright/test'

const port = 28440
// E2E_HOST にIPアドレスを指定すると、localhostだけで許される機能に頼っていないか確かめられる
const baseURL = `http://${process.env.E2E_HOST || 'localhost'}:${port}`

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  workers: 6,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: 'line',
  use: { baseURL, locale: 'ja-JP', screenshot: 'only-on-failure' },
  projects: [
    { name: 'iphone', use: devices['iPhone 15'] },
    { name: 'android', use: devices['Pixel 7'] },
    { name: 'pc-chrome', use: devices['Desktop Chrome'] },
    { name: 'pc-firefox', use: devices['Desktop Firefox'] },
  ],
  webServer: {
    command: 'node e2e/server.ts',
    env: { PORT: String(port) },
    // urlでの確認は、WSLでは閉じたポートへの接続が返らず止まることがあるため使わない
    wait: { stdout: /antler e2e ready/ },
    gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 },
  },
})
