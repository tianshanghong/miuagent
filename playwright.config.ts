import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

const systemChrome = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((candidate): candidate is string => candidate !== undefined && existsSync(candidate))

const E2E_PORT = process.env.E2E_PORT ?? '8791'
const E2E_ORIGIN = `http://127.0.0.1:${E2E_PORT}`

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: E2E_ORIGIN,
    headless: true,
    launchOptions: {
      ...(systemChrome === undefined ? {} : { executablePath: systemChrome }),
      args: ['--no-sandbox'],
    },
  },
  webServer: {
    // Keep fresh-context PoW claims cheap and bounded across the serial suite:
    // 32 claims cover every new BrowserContext, and a flat difficulty keeps
    // late scenarios from spending minutes solving an escalating challenge.
    command: `UPSTREAM_MODE=mock POW_BASE_DIFFICULTY=8 POW_INCREMENT_PER_CLAIM=0 POW_MAX_CLAIMS_PER_WINDOW=32 PORT=${E2E_PORT} node --import tsx/esm src/gateway/entry-node.ts`,
    url: `${E2E_ORIGIN}/`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
