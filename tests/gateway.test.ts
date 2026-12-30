import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { getMimeType } from 'hono/utils/mime'
import { HTML_CSP, OAUTH_CALLBACK_CSP, WORKER_CSP, applySecurityHeaders, classifyProxyPath, createGatewayApp, resolveGatewayConfig, type GatewayConfigOptions, type SkillTreeCache } from '../src/gateway/app.ts'
import { QuotaDurableObject, handleCloudflareRequest, type CfEnv } from '../src/gateway/entry-cf.ts'
import { DatabaseSync } from 'node:sqlite'
import { extractClientIp, maskIpPrefix, normalizeIp } from '../src/gateway/client-ip.ts'
import { MemoryQuotaStore } from '../src/gateway/quota-store.ts'
import { solvePow, verifyPow } from '../src/shared/pow.ts'
import { SKILL_MAX_FILES, SKILL_MAX_TOTAL_BYTES, SKILL_MD_MAX_BYTES } from '../src/shared/skill-validation.ts'
import {
  BYOK_MAX_BODY_BYTES, FREE_ASR_MAX_BODY_BYTES, FREE_MAX_BODY_BYTES,
  HEADER_DAILY_BUDGET_EXHAUSTED, HEADER_PROXY_MODE, HEADER_QUOTA_REMAINING,
  type QuotaChallenge, type QuotaClaimResponse,
} from '../src/shared/protocol.ts'

const IP_A = '203.0.113.7'
const IP_B = '198.51.100.22'
const baseEnv = {
  UPSTREAM_MODE: 'mock',
  POW_BASE_DIFFICULTY: '4',
  POW_INCREMENT_PER_CLAIM: '2',
  FREE_DAILY_IP_REQUESTS: '20',
  FREE_DAILY_IP_TOKENS: '1000000',
  DAILY_FREE_BUDGET_USD: '1',
  QUOTA_HMAC_SECRET: 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
}

function makeApp(env: Record<string, string | undefined> = {}, options: GatewayConfigOptions = {}) {
  const store = options.store ?? new MemoryQuotaStore()
  const config = resolveGatewayConfig({ ...baseEnv, ...env }, { ipMode: 'node', store, ...options })
  return { app: createGatewayApp(config), store, config }
}

function envFor(remoteAddress: string) {
  return { remoteAddress }
}

async function getChallenge(app: ReturnType<typeof createGatewayApp>, remote = IP_A): Promise<QuotaChallenge> {
  const response = await app.request('http://localhost/_quota/challenge', { method: 'POST', body: '{}' }, envFor(remote))
  expect(response.status).toBe(200)
  return await response.json() as QuotaChallenge
}

async function getToken(app: ReturnType<typeof createGatewayApp>, remote = IP_A): Promise<string> {
  const challenge = await getChallenge(app, remote)
  const solution = await solvePow(challenge.nonce, challenge.difficulty)
  const response = await app.request('http://localhost/_quota/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challenge, solution }),
  }, envFor(remote))
  expect(response.status).toBe(200)
  return (await response.json() as QuotaClaimResponse).token
}

const messagesBody = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
  model: 'deepseek-flash',
  max_tokens: 1000,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...overrides,
})

function freeRequest(
  app: ReturnType<typeof createGatewayApp>,
  token: string,
  remote = IP_A,
  body: string = messagesBody(),
  path = '/anthropic/messages',
) {
  return app.request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': token, accept: 'text/event-stream' },
    body,
  }, envFor(remote))
}

describe('client IP extraction', () => {
  it('ignores X-Forwarded-For entirely when trustProxyHops is 0 and uses the TCP peer', () => {
    const ip = extractClientIp(new Headers({ 'x-forwarded-for': '1.2.3.4' }), {
      mode: 'node', remoteAddress: '9.9.9.9', trustProxyHops: 0,
    })
    expect(ip).toBe('9.9.9.9')
    expect(maskIpPrefix(ip as string)).toBe('9.9.9.0/24')
  })

  it('walks from the right by the trusted hop count when trustProxyHops > 0', () => {
    const headers = new Headers({ 'x-forwarded-for': '10.0.0.1, 198.51.100.22, 172.16.0.9' })
    expect(extractClientIp(headers, { mode: 'node', remoteAddress: '127.0.0.1', trustProxyHops: 1 })).toBe('172.16.0.9')
    expect(extractClientIp(headers, { mode: 'node', remoteAddress: '127.0.0.1', trustProxyHops: 2 })).toBe('198.51.100.22')
    expect(extractClientIp(headers, { mode: 'node', remoteAddress: '127.0.0.1', trustProxyHops: 3 })).toBe('10.0.0.1')
  })

  it('Cloudflare mode reads only CF-Connecting-IP and ignores X-Forwarded-For / socket', () => {
    const headers = new Headers({
      'cf-connecting-ip': '192.0.2.33',
      'x-forwarded-for': '1.1.1.1, 8.8.8.8',
    })
    expect(extractClientIp(headers, { mode: 'cf', remoteAddress: '10.0.0.2', trustProxyHops: 5 })).toBe('192.0.2.33')
    expect(maskIpPrefix('192.0.2.33')).toBe('192.0.2.0/24')
    expect(maskIpPrefix('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48')
    expect(extractClientIp(new Headers({ 'x-forwarded-for': '1.1.1.1' }), { mode: 'cf' })).toBeUndefined()
  })

  it('falls back to the TCP peer when X-Forwarded-For has fewer entries than trusted hops, and folds hex IPv4-mapped IPv6', () => {
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4' })
    expect(extractClientIp(headers, { mode: 'node', remoteAddress: '203.0.113.9', trustProxyHops: 2 })).toBe('203.0.113.9')
    expect(extractClientIp(headers, { mode: 'node', remoteAddress: '203.0.113.9', trustProxyHops: 1 })).toBe('1.2.3.4')
    expect(normalizeIp('::ffff:c000:0201')).toBe('192.0.2.1')
    expect(maskIpPrefix('::ffff:c000:0201')).toBe('192.0.2.0/24')
  })

  it('gateway challenge uses socket IP when trustProxyHops is 0 and CF header in CF mode', async () => {
    const { app } = makeApp({ TRUST_PROXY_HOPS: '0' })
    const res = await app.request('http://localhost/_quota/challenge', {
      method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' },
    }, envFor(IP_A))
    expect((await res.json() as QuotaChallenge).ipPrefix).toBe('203.0.113.0/24')

    const { app: cfApp } = makeApp({}, { ipMode: 'cf' })
    const cfRes = await cfApp.request('http://localhost/_quota/challenge', {
      method: 'POST', headers: { 'cf-connecting-ip': IP_B, 'x-forwarded-for': '1.2.3.4' },
    }, envFor('10.0.0.1'))
    expect((await cfRes.json() as QuotaChallenge).ipPrefix).toBe('198.51.100.0/24')
  })
})

describe('quota challenge and claim', () => {
  it('issues a solvable challenge and escalates difficulty after each claim', async () => {
    const { app } = makeApp()
    const first = await getChallenge(app)
    expect(first.difficulty).toBe(4)
    expect(first.ipPrefix).toBe('203.0.113.0/24')
    const solution = await solvePow(first.nonce, first.difficulty)
    expect(await verifyPow(first.nonce, first.difficulty, solution)).toBe(true)
    let wrong = ''
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = `bad-${String(attempt)}`
      if (!(await verifyPow(first.nonce, first.difficulty, candidate))) {
        wrong = candidate
        break
      }
    }
    expect(wrong).not.toBe('')
    expect(await verifyPow(first.nonce, first.difficulty, wrong)).toBe(false)
    const claim = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: first, solution }),
    }, envFor(IP_A))
    expect(claim.status).toBe(200)
    const token = (await claim.json() as QuotaClaimResponse).token
    expect(token.startsWith('dsh_anon_')).toBe(true)
    const second = await getChallenge(app)
    expect(second.difficulty).toBe(6)
  })

  it('rejects nonce replay', async () => {
    const { app } = makeApp()
    const challenge = await getChallenge(app)
    const solution = await solvePow(challenge.nonce, challenge.difficulty)
    const body = JSON.stringify({ challenge, solution })
    const first = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }, envFor(IP_A))
    expect(first.status).toBe(200)
    const replay = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }, envFor(IP_A))
    expect(replay.status).toBe(409)
    expect((await replay.json() as { error: { code: string } }).error.code).toBe('nonce_replayed')
  })

  it('rejects forged signatures and IP-prefix mismatches', async () => {
    const { app } = makeApp()
    const challenge = await getChallenge(app, IP_A)
    const solution = await solvePow(challenge.nonce, challenge.difficulty)
    const forged = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: { ...challenge, sig: 'AAAA' }, solution }),
    }, envFor(IP_A))
    expect(forged.status).toBe(403)
    expect((await forged.json() as { error: { code: string } }).error.code).toBe('invalid_signature')

    const mismatch = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, solution }),
    }, envFor(IP_B))
    expect(mismatch.status).toBe(403)
    expect((await mismatch.json() as { error: { code: string } }).error.code).toBe('ip_prefix_mismatch')
  })

  it('rejects expired challenges', async () => {
    let clock = 1_700_000_000_000
    const { app } = makeApp({}, { now: () => clock })
    const challenge = await getChallenge(app)
    const solution = await solvePow(challenge.nonce, challenge.difficulty)
    clock += 61_000
    const response = await app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, solution }),
    }, envFor(IP_A))
    expect(response.status).toBe(400)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('challenge_expired')
  })

  it('binds anonymous tokens to the issuing network prefix', async () => {
    const { app } = makeApp()
    const token = await getToken(app, IP_A)
    const wrongNetwork = await freeRequest(app, token, IP_B)
    expect(wrongNetwork.status).toBe(401)
  })

  it('enforces the claim-window cap even for pre-issued challenges', async () => {
    const { app } = makeApp({ POW_MAX_CLAIMS_PER_WINDOW: '1' })
    const first = await getChallenge(app)
    const second = await getChallenge(app)
    const claim = (challenge: QuotaChallenge, solution: string) => app.request('http://localhost/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, solution }),
    }, envFor(IP_A))
    expect((await claim(first, await solvePow(first.nonce, first.difficulty))).status).toBe(200)
    const overCap = await claim(second, await solvePow(second.nonce, second.difficulty))
    expect(overCap.status).toBe(429)
    expect((await overCap.json() as { error: { code: string } }).error.code).toBe('pow_claim_limit')
  })
})

describe('free pool guardrails', () => {
  it('allows 4 concurrent free requests by default and releases individual leases on stream cancel', async () => {
    expect(resolveGatewayConfig({ ...baseEnv }).freeMaxConcurrency).toBe(4)
    expect(resolveGatewayConfig({ ...baseEnv, FREE_MAX_CONCURRENCY: '0' }).freeMaxConcurrency).toBe(1)
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = []
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls++
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controllers.push(controller) },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })
    const token = await getToken(app)

    const active = []
    for (let index = 0; index < 4; index++) {
      const response = await freeRequest(app, token)
      expect(response.status).toBe(200)
      active.push(response)
    }
    expect(controllers).toHaveLength(4)

    const rejected = await freeRequest(app, token)
    expect(rejected.status).toBe(429)
    expect(rejected.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBeNull()
    expect(rejected.headers.get('retry-after')).toBe('1')
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe('concurrency_limit')

    await active[0]?.body?.cancel()
    const fifth = await freeRequest(app, token)
    expect(fifth.status).toBe(200)
    expect(controllers).toHaveLength(5)
    const sixth = await freeRequest(app, token)
    expect(sixth.status).toBe(429)
    for (const controller of controllers) {
      try { controller.close() } catch { /* stream already cancelled */ }
    }
  })

  it('releases the concurrency slot when the upstream request throws', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls++
      if (calls === 1) throw new Error('network down')
      return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })
    const token = await getToken(app)
    const failed = await freeRequest(app, token)
    expect(failed.status).toBe(502)
    const next = await freeRequest(app, token)
    expect(next.status).toBe(200)
    await next.text()
  })

  it('accepts a 300 KB free-pool message under the default 1 MiB limit and returns actionable 413 above it', async () => {
    expect(FREE_MAX_BODY_BYTES).toBe(1024 * 1024)
    expect(FREE_ASR_MAX_BODY_BYTES).toBe(6 * 1024 * 1024)
    expect(BYOK_MAX_BODY_BYTES).toBe(24 * 1024 * 1024)
    const { app } = makeApp()
    const token = await getToken(app)
    const body = messagesBody({ padding: 'x'.repeat(300 * 1024) })
    const ok = await freeRequest(app, token, IP_A, body)
    expect(ok.status).toBe(200)
    await ok.text()

    const huge = JSON.stringify({ model: 'deepseek-flash', max_tokens: 10, padding: 'x'.repeat(1024 * 1024) })
    const response = await freeRequest(app, token, IP_A, huge)
    expect(response.status).toBe(413)
    const error = await response.json() as { error: { message: string; code?: string } }
    expect(error.error.code).toBe('body_too_large')
    expect(error.error.message).toContain('Free tier request body limit exceeded')
    expect(error.error.message).toContain('start a new session')
    expect(error.error.message).toContain('Settings → Models')
  })

  it('rejects models outside the free allow-list and clamps max_tokens to default 16384 or FREE_MAX_TOKENS', async () => {
    const { app } = makeApp()
    const token = await getToken(app)
    const rejected = await freeRequest(app, token, IP_A, messagesBody({ model: 'deepseek-v4-pro' }))
    expect(rejected.status).toBe(403)
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe('model_not_allowed')

    let capturedBody = ''
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedBody = typeof init?.body === 'string'
        ? init.body
        : new TextDecoder().decode(init?.body as Uint8Array)
      return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const custom = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })
    const customToken = await getToken(custom.app)
    const ok = await freeRequest(custom.app, customToken, IP_A, messagesBody({ max_tokens: 256000 }))
    expect(ok.status).toBe(200)
    await ok.text()
    expect(JSON.parse(capturedBody).max_tokens).toBe(16384)

    const overridden = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key', FREE_MAX_TOKENS: '8192' }, { fetchImpl })
    const overriddenToken = await getToken(overridden.app)
    const okOverride = await freeRequest(overridden.app, overriddenToken, IP_A, messagesBody({ max_tokens: 256000 }))
    expect(okOverride.status).toBe(200)
    await okOverride.text()
    expect(JSON.parse(capturedBody).max_tokens).toBe(8192)
  })

  it('trips the global daily budget breaker with 429 + exhaustion header, while BYOK bypasses it', async () => {
    const { app } = makeApp({ DAILY_FREE_BUDGET_USD: '0' })
    const token = await getToken(app)
    const blocked = await freeRequest(app, token)
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBe('1')
    expect(blocked.headers.get(HEADER_PROXY_MODE)).toBe('anon-free')

    const byok = await app.request('http://localhost/anthropic/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-byok' },
      body: messagesBody(),
    }, envFor(IP_A))
    expect(byok.status).toBe(200)
    expect(byok.headers.get(HEADER_PROXY_MODE)).toBe('byok-passthrough')
    await byok.text()
  })

  it('accounts SSE usage and daily request counts after a free stream completes', async () => {
    const { app, store } = makeApp()
    const token = await getToken(app)
    const response = await freeRequest(app, token)
    expect(response.status).toBe(200)
    expect(response.headers.get(HEADER_PROXY_MODE)).toBe('anon-free')
    expect(response.headers.get(HEADER_QUOTA_REMAINING)).toBe('19')
    const text = await response.text()
    expect(text).toContain('message_start')
    expect(text).toContain('message_stop')
    const day = new Date().toISOString().slice(0, 10)
    const usage = await store.getDailyIpUsage(maskIpPrefix(IP_A), day)
    expect(usage.requests).toBe(1)
    expect(usage.tokens).toBeGreaterThan(0)
    expect(await store.getDailyGlobalMicroUsd(day)).toBeGreaterThan(0)
  })

  it('rejects malformed anthropic paths and enforces the whitelist and max_tokens on canonical message paths', async () => {
    const { app } = makeApp()
    const token = await getToken(app)
    const disallowed = messagesBody({ model: 'deepseek-v4-pro', max_tokens: 256000 })
    for (const path of ['/anthropic//messages', '/anthropic/v1/messages/', '/anthropic/%2e%2e/messages', '/anthropic/files/']) {
      const response = await freeRequest(app, token, IP_A, disallowed, path)
      expect(response.status).toBe(404)
      const payload = await response.json() as { error: { code?: string; type?: string } }
      expect(['invalid_path', 'not_found_error']).toContain(payload.error.code ?? payload.error.type)
    }

    const viaV1 = await freeRequest(app, token, IP_A, disallowed, '/anthropic/v1/messages')
    expect(viaV1.status).toBe(403)
    expect((await viaV1.json() as { error: { code: string } }).error.code).toBe('model_not_allowed')

    let captured = ''
    const fetchImpl: typeof fetch = async (_input, init) => {
      captured = new TextDecoder().decode(init?.body as Uint8Array)
      return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const custom = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })
    const customToken = await getToken(custom.app)
    const ok = await freeRequest(custom.app, customToken, IP_A, messagesBody({ max_tokens: 256000.9 }), '/anthropic/v1/messages')
    expect(ok.status).toBe(200)
    await ok.text()
    expect(JSON.parse(captured).max_tokens).toBe(16384)
    const fractional = await freeRequest(custom.app, customToken, IP_A, messagesBody({ max_tokens: 100.9 }), '/anthropic/v1/messages')
    expect(fractional.status).toBe(200)
    await fractional.text()
    expect(JSON.parse(captured).max_tokens).toBe(100)
  })

  it('counts top-level JSON usage for non-streaming free messages responses', async () => {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
      id: 'msg_json', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 50000, output_tokens: 4096 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const { app, store } = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })
    const token = await getToken(app)
    const response = await freeRequest(app, token, IP_A, messagesBody({ stream: false }))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    const body = await response.json() as { usage: { input_tokens: number } }
    expect(body.usage.input_tokens).toBe(50000)
    const day = new Date().toISOString().slice(0, 10)
    const usage = await store.getDailyIpUsage(maskIpPrefix(IP_A), day)
    expect(usage.requests).toBe(1)
    expect(usage.tokens).toBe(54096)
    expect(await store.getDailyGlobalMicroUsd(day)).toBeCloseTo(50000 * 0.28 + 4096 * 0.42, 4)
  })

  it('keeps Authorization Bearer for free Search/Fetch calls and charges fixed micro-USD with an independent daily cap', async () => {
    const seen: Headers[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers))
      return new Response(JSON.stringify({ results: [], content: 'ok' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    const { app, store } = makeApp({
      UPSTREAM_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'server-free-key',
      FREE_TOOL_MICRO_USD: '1500',
      FREE_DAILY_IP_TOOL_REQUESTS: '2',
    }, { fetchImpl })
    const token = await getToken(app)
    for (const path of ['/v1/tools/search', '/v1/tools/fetch']) {
      const response = await app.request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: 'hello' }),
      }, envFor(IP_A))
      expect(response.status).toBe(200)
      await response.text()
    }
    expect(seen).toHaveLength(2)
    for (const headers of seen) {
      expect(headers.get('authorization')).toBe('Bearer server-free-key')
      expect(headers.get('x-api-key')).toBeNull()
    }
    const day = new Date().toISOString().slice(0, 10)
    const usage = await store.getDailyIpUsage(maskIpPrefix(IP_A), day)
    expect(usage.requests).toBe(2)
    expect(usage.tools).toBe(2)
    expect(await store.getDailyGlobalMicroUsd(day)).toBeCloseTo(3000, 4)

    const capped = await app.request('http://localhost/v1/tools/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: 'over' }),
    }, envFor(IP_A))
    expect(capped.status).toBe(429)
    expect(capped.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBe('1')
    expect((await capped.json() as { error: { code: string } }).error.code).toBe('ip_daily_tool_limit')
  })

  it('disables the Files API on the free pool while allowing BYOK files paths', async () => {
    const fetchImpl: typeof fetch = async () => new Response('{"ok":true}', {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek' }, { fetchImpl })
    const token = await getToken(app)
    const blocked = await app.request('http://localhost/anthropic/files', {
      method: 'GET', headers: { 'x-api-key': token },
    }, envFor(IP_A))
    expect(blocked.status).toBe(403)
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe('files_not_allowed_on_free_pool')

    const byok = await app.request('http://localhost/anthropic/files/file_123', {
      method: 'GET', headers: { 'x-api-key': 'test-key-byok' },
    }, envFor(IP_A))
    expect(byok.status).toBe(200)
    await byok.text()
  })

  it('classifies /anthropic/v1/files routes, enforces free-pool 403, and proxies BYOK list/upload/query/delete parity', async () => {
    expect(classifyProxyPath('/anthropic/v1/files')).toEqual({ ok: true, kind: 'files', path: '/anthropic/v1/files' })
    expect(classifyProxyPath('/anthropic/v1/files/file_123')).toEqual({ ok: true, kind: 'file', path: '/anthropic/v1/files/file_123' })
    expect(classifyProxyPath('/anthropic/files')).toEqual({ ok: true, kind: 'files', path: '/anthropic/files' })
    expect(classifyProxyPath('/anthropic/files/file_123')).toEqual({ ok: true, kind: 'file', path: '/anthropic/files/file_123' })
    for (const malformed of [
      '/anthropic/v1/files/', '/anthropic/v1/files/a/b', '/anthropic/v1/files/%2e%2e', '/anthropic/v2/files',
    ]) {
      expect(classifyProxyPath(malformed), malformed).toEqual({ ok: false })
    }

    const calls: Array<{
      url: string
      method: string
      headers: Headers
      body: Uint8Array | undefined
      hasBody: boolean
    }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : undefined
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body,
        hasBody: init !== undefined && Object.prototype.hasOwnProperty.call(init, 'body'),
      })
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const { app } = makeApp({
      UPSTREAM_MODE: 'deepseek', UPSTREAM_BASE_URL: 'https://upstream.example', DEEPSEEK_API_KEY: 'server-key',
    }, { fetchImpl })
    const token = await getToken(app)

    for (const [method, path] of [
      ['GET', '/anthropic/v1/files'],
      ['POST', '/anthropic/v1/files'],
      ['GET', '/anthropic/v1/files/file_123'],
      ['DELETE', '/anthropic/v1/files/file_123'],
    ] as const) {
      const response = await app.request(`http://localhost${path}`, {
        method, headers: { 'x-api-key': token },
      }, envFor(IP_A))
      expect(response.status, `${method} ${path}`).toBe(403)
      expect((await response.json() as { error: { code: string } }).error.code).toBe('files_not_allowed_on_free_pool')
    }

    const boundary = '----dshfilesboundary'
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\nPDFDATA\r\n--${boundary}--\r\n`
    const post = await app.request('http://localhost/anthropic/v1/files', {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'anthropic-beta': 'files-api-2025-04-14',
        'anthropic-version': '2023-06-01',
        'x-api-key': 'test-key-byok',
      },
      body: multipart,
    }, envFor(IP_A))
    expect(post.status).toBe(200)
    await post.text()
    expect(calls[0]).toMatchObject({
      url: 'https://upstream.example/anthropic/v1/files',
      method: 'POST',
      hasBody: true,
    })
    expect(calls[0]?.headers.get('content-type')).toBe(`multipart/form-data; boundary=${boundary}`)
    expect(calls[0]?.headers.get('anthropic-beta')).toBe('files-api-2025-04-14')
    expect(calls[0]?.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(calls[0]?.headers.get('x-api-key')).toBe('test-key-byok')
    expect(new TextDecoder().decode(calls[0]?.body)).toBe(multipart)

    const list = await app.request('http://localhost/anthropic/v1/files?limit=50&after_id=file_1', {
      method: 'GET', headers: { 'x-api-key': 'test-key-byok' },
    }, envFor(IP_A))
    expect(list.status).toBe(200)
    await list.text()
    expect(calls[1]).toMatchObject({
      url: 'https://upstream.example/anthropic/v1/files?limit=50&after_id=file_1',
      method: 'GET',
      body: undefined,
      hasBody: false,
    })

    const getFile = await app.request('http://localhost/anthropic/v1/files/file_123', {
      method: 'GET', headers: { 'x-api-key': 'test-key-byok' },
    }, envFor(IP_A))
    expect(getFile.status).toBe(200)
    await getFile.text()
    expect(calls[2]).toMatchObject({
      url: 'https://upstream.example/anthropic/v1/files/file_123',
      method: 'GET',
      body: undefined,
      hasBody: false,
    })

    const removeFile = await app.request('http://localhost/anthropic/v1/files/file_123', {
      method: 'DELETE', headers: { 'x-api-key': 'test-key-byok' },
    }, envFor(IP_A))
    expect(removeFile.status).toBe(200)
    await removeFile.text()
    expect(calls[3]).toMatchObject({
      url: 'https://upstream.example/anthropic/v1/files/file_123',
      method: 'DELETE',
      body: undefined,
      hasBody: false,
    })

    for (const malformed of [
      '/anthropic/v1/files/', '/anthropic/v1/files/a/b', '/anthropic/v1/files/%2e%2e', '/anthropic/v2/files',
    ]) {
      const response = await app.request(`http://localhost${malformed}`, {
        method: 'GET', headers: { 'x-api-key': 'test-key-byok' },
      }, envFor(IP_A))
      expect(response.status, malformed).toBe(404)
    }
  })

  it('returns 402 quota-exceeded headers when FREE_ALLOW_SPEECH is disabled and keeps BYOK speech up to 6 MiB', async () => {
    const disabled = makeApp({ UPSTREAM_MODE: 'mock', FREE_ALLOW_SPEECH: '0' })
    const disabledToken = await getToken(disabled.app)
    for (const path of ['/v1/tools/asr', '/v1/tools/tts']) {
      const response = await disabled.app.request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${disabledToken}` },
        body: '{}',
      }, envFor(IP_A))
      expect(response.status).toBe(402)
      expect(response.headers.get(HEADER_PROXY_MODE)).toBe('anon-free')
      expect(response.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBe('1')
      expect((await response.json() as { error: { code: string } }).error.code).toBe('speech_not_allowed_on_free_pool')
    }
    expect(resolveGatewayConfig({ ...baseEnv, FREE_ALLOW_SPEECH: 'false' }).freeAllowSpeech).toBe(false)
    expect(resolveGatewayConfig({ ...baseEnv }).freeAllowSpeech).toBe(true)

    const calls: Array<{ url: string; method: string; headers: Headers; body: Uint8Array | undefined; signal: AbortSignal | null | undefined }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body instanceof Uint8Array ? init.body : undefined,
        signal: init?.signal,
      })
      if (url.endsWith('/v1/tools/asr')) {
        return new Response(JSON.stringify({ text: 'hello transcript', duration_ms: 1000 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/v1/tools/tts')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]))
            controller.enqueue(new Uint8Array([3, 4]))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key' }, { fetchImpl })

    const boundary = '----dshspeechboundary'
    const wavPadding = 'a'.repeat(5 * 1024 * 1024)
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n`
      + 'Content-Type: audio/wav\r\n\r\n' + wavPadding + `\r\n--${boundary}--\r\n`
    const asr = await app.request('http://localhost/v1/tools/asr', {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        authorization: 'Bearer test-key-speech',
      },
      body: multipart,
    }, envFor(IP_A))
    expect(asr.status).toBe(200)
    expect(await asr.json()).toEqual({ text: 'hello transcript', duration_ms: 1000 })
    expect(calls[0]?.url).toBe('https://api.deepseek.com/v1/tools/asr')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.headers.get('content-type')).toBe(`multipart/form-data; boundary=${boundary}`)
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer test-key-speech')
    expect(calls[0]?.headers.get('x-api-key')).toBeNull()
    expect(new TextDecoder().decode(calls[0]?.body)).toBe(multipart)
    expect(calls[0]?.body?.byteLength).toBeGreaterThan(5 * 1024 * 1024)
    expect(calls[0]?.signal).toBeDefined()

    const tts = await app.request('http://localhost/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-key-speech' },
      body: JSON.stringify({ text: 'hi' }),
    }, envFor(IP_A))
    expect(tts.status).toBe(200)
    expect(tts.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await tts.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(calls[1]?.url).toBe('https://api.deepseek.com/v1/tools/tts')
    expect(calls[1]?.headers.get('authorization')).toBe('Bearer test-key-speech')
    expect(calls[1]?.headers.get('x-api-key')).toBeNull()

    const malformed = await app.request('http://localhost/v1/tools/asr/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-key-speech' },
      body: '{}',
    }, envFor(IP_A))
    expect(malformed.status).toBe(404)

    const mock = makeApp()
    const mockAsr = await mock.app.request('http://localhost/v1/tools/asr', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-user' }, body: '{}',
    }, envFor(IP_A))
    expect(mockAsr.status).toBe(200)
    expect(await mockAsr.json()).toEqual({ text: 'mock transcript', duration_ms: 1000 })
    const mockTts = await mock.app.request('http://localhost/v1/tools/tts', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-user' }, body: '{}',
    }, envFor(IP_A))
    expect(mockTts.status).toBe(200)
    expect(mockTts.headers.get('content-type')).toBe('application/octet-stream')
    expect((await mockTts.arrayBuffer()).byteLength).toBeGreaterThan(0)
  })

  it('allows free-pool ASR/TTS by default, streams raw PCM TTS, and accounts tool quotas and configurable micro-USD', async () => {
    const calls: Array<{ url: string; headers: Headers; body: Uint8Array | undefined }> = []
    let heldController: ReadableStreamDefaultController<Uint8Array> | undefined
    let holdTts = false
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, headers: new Headers(init?.headers), body: init?.body instanceof Uint8Array ? init.body : undefined })
      if (url.endsWith('/v1/tools/asr')) {
        return new Response(JSON.stringify({ text: 'free transcript', duration_ms: 1000 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/v1/tools/tts')) {
        if (holdTts) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) { heldController = controller; controller.enqueue(new Uint8Array([9, 8])) },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]))
            controller.enqueue(new Uint8Array([3, 4]))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const { app, store } = makeApp({
      UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-key',
      FREE_SPEECH_MICRO_USD: '12345', FREE_DAILY_IP_TOOL_REQUESTS: '3',
      FREE_MAX_CONCURRENCY: '1',
    }, { fetchImpl })
    const token = await getToken(app)
    const day = new Date().toISOString().slice(0, 10)

    const boundary = '----freeboundary'
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n`
      + 'Content-Type: audio/wav\r\n\r\n' + 'b'.repeat(2 * 1024 * 1024) + `\r\n--${boundary}--\r\n`
    const asr = await app.request('http://localhost/v1/tools/asr', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${token}` },
      body: multipart,
    }, envFor(IP_A))
    expect(asr.status).toBe(200)
    expect(await asr.json()).toEqual({ text: 'free transcript', duration_ms: 1000 })
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer server-key')
    expect(calls[0]?.headers.get('content-type')).toBe(`multipart/form-data; boundary=${boundary}`)
    expect(calls[0]?.body?.byteLength).toBe(new TextEncoder().encode(multipart).byteLength)
    expect(await store.getDailyIpUsage(maskIpPrefix(IP_A), day)).toMatchObject({ tools: 1 })
    expect(await store.getDailyGlobalMicroUsd(day)).toBe(12345)

    const tts = await app.request('http://localhost/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'hi' }),
    }, envFor(IP_A))
    expect(tts.status).toBe(200)
    expect(tts.headers.get(HEADER_PROXY_MODE)).toBe('anon-free')
    expect(new Uint8Array(await tts.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(await store.getDailyIpUsage(maskIpPrefix(IP_A), day)).toMatchObject({ tools: 2 })
    expect(await store.getDailyGlobalMicroUsd(day)).toBe(24690)

    holdTts = true
    const held = await app.request('http://localhost/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'held' }),
    }, envFor(IP_A))
    expect(held.status).toBe(200)
    const reader = held.body?.getReader()
    expect(reader).toBeDefined()
    const first = await reader!.read()
    expect(first.value).toEqual(new Uint8Array([9, 8]))
    const concurrent = await freeRequest(app, token, IP_A)
    expect(concurrent.status).toBe(429)
    expect((await concurrent.json() as { error: { code: string } }).error.code).toBe('concurrency_limit')
    await reader!.cancel()
    try { heldController?.close() } catch { /* upstream already cancelled */ }

    const next = await freeRequest(app, token, IP_A)
    expect(next.status).toBe(200)
    await next.text()
    expect(await store.getDailyIpUsage(maskIpPrefix(IP_A), day)).toMatchObject({ tools: 3 })

    const overTools = await app.request('http://localhost/v1/tools/asr', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    }, envFor(IP_A))
    expect(overTools.status).toBe(429)
    expect(overTools.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBe('1')
    expect((await overTools.json() as { error: { code: string } }).error.code).toBe('ip_daily_tool_limit')

    const budget = makeApp({ UPSTREAM_MODE: 'mock', DAILY_FREE_BUDGET_USD: '0' })
    const budgetToken = await getToken(budget.app)
    const blocked = await budget.app.request('http://localhost/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${budgetToken}` },
      body: '{}',
    }, envFor(IP_A))
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED)).toBe('1')
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe('daily_budget_exhausted')
  })
})

describe('gateway configuration fail-closed checks', () => {
  it('serves /wasm with immutable cache headers and no CSP', async () => {
    const headers = new Headers({ 'content-type': 'application/wasm' })
    applySecurityHeaders(headers, '/wasm/sqlite3.test.wasm')
    expect(headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(headers.get('content-security-policy')).toBeNull()
    expect(headers.get('x-content-type-options')).toBe('nosniff')

    const workerHeaders = new Headers({ 'content-type': 'application/javascript' })
    applySecurityHeaders(workerHeaders, '/assets/worker-abc.js')
    expect(workerHeaders.get('content-security-policy')).toBe(WORKER_CSP)
    const pyodideHeaders = new Headers({ 'content-type': 'application/javascript' })
    applySecurityHeaders(pyodideHeaders, '/pyodide/pyodide.test.js')
    expect(pyodideHeaders.get('content-security-policy')).toBeNull()
    const fontHeaders = new Headers({ 'content-type': 'font/woff2' })
    applySecurityHeaders(fontHeaders, '/fonts/newsreader-latin-500-v1.woff2')
    expect(fontHeaders.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(fontHeaders.get('content-security-policy')).toBeNull()
    const htmlHeaders = new Headers({ 'content-type': 'text/html; charset=utf-8' })
    applySecurityHeaders(htmlHeaders, '/')
    expect(htmlHeaders.get('content-security-policy')).toBe(HTML_CSP)
    expect(htmlHeaders.get('content-type')).toBe('text/html; charset=utf-8')
    const htmlNoCharset = new Headers({ 'content-type': 'text/html' })
    applySecurityHeaders(htmlNoCharset, '/zh')
    expect(htmlNoCharset.get('content-type')).toBe('text/html; charset=utf-8')
    const htmlWithCharset = new Headers({ 'content-type': 'text/html; charset=iso-8859-1' })
    applySecurityHeaders(htmlWithCharset, '/zh')
    expect(htmlWithCharset.get('content-type')).toBe('text/html; charset=iso-8859-1')

    const pdfWorkerMime = getMimeType('pdf.worker.abcdef123456.mjs') ?? ''
    expect(pdfWorkerMime).toContain('javascript')
    const pdfWorkerHeaders = new Headers({ 'content-type': pdfWorkerMime })
    applySecurityHeaders(pdfWorkerHeaders, '/pdfjs/pdf.worker.abcdef123456.mjs')
    expect(pdfWorkerHeaders.get('content-type')).toContain('javascript')
    expect(pdfWorkerHeaders.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(pdfWorkerHeaders.get('content-security-policy')).toBeNull()
    const cmapHeaders = new Headers({ 'content-type': 'application/octet-stream' })
    applySecurityHeaders(cmapHeaders, '/pdfjs/cmaps/UniGB-UCS2-H.bcmap')
    expect(cmapHeaders.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(cmapHeaders.get('content-security-policy')).toBeNull()

    const { app } = makeApp()
    const response = await app.request('http://localhost/wasm/sqlite3.test.wasm')
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-security-policy')).toBeNull()
  })

  it('applies immutable caching only to 2xx/304 static assets and no-store to error responses', () => {
    const cases: Array<[string, string]> = [
      ['/pyodide/fonts/NotoSerifSC-Regular.test.ttf', 'font/ttf'],
      ['/assets/worker-abc.js', 'application/javascript'],
      ['/wasm/sqlite3.test.wasm', 'application/wasm'],
    ]
    for (const [path, contentType] of cases) {
      for (const [status, expected] of [
        [200, 'public, max-age=31536000, immutable'],
        [304, 'public, max-age=31536000, immutable'],
        [404, 'no-store'],
        [500, 'no-store'],
      ] as const) {
        const headers = new Headers({ 'content-type': contentType })
        applySecurityHeaders(headers, path, status)
        expect(headers.get('cache-control'), `${path} ${status}`).toBe(expected)
        expect(headers.get('x-content-type-options'), `${path} ${status}`).toBe('nosniff')
        expect(headers.get('referrer-policy'), `${path} ${status}`).toBe('no-referrer')
        expect(headers.get('x-frame-options'), `${path} ${status}`).toBe('DENY')
        if (path.startsWith('/assets/') && (status === 200 || status === 304)) {
          expect(headers.get('content-security-policy'), `${path} ${status}`).toBe(WORKER_CSP)
        } else {
          expect(headers.get('content-security-policy'), `${path} ${status}`).toBeNull()
        }
      }
    }
  })

  it('serves a static stateless OAuth callback page with its own strict CSP and rejects invalid ids/methods', async () => {
    const { app } = makeApp()
    const callback = await app.request('http://localhost/mcp/oauth/callback/callback-id_123?code=secret_code&state=secret_state')
    expect(callback.status).toBe(200)
    expect(callback.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(callback.headers.get('cache-control')).toBe('no-store')
    expect(callback.headers.get('pragma')).toBe('no-cache')
    expect(callback.headers.get('referrer-policy')).toBe('no-referrer')
    expect(callback.headers.get('x-frame-options')).toBe('DENY')
    expect(callback.headers.get('x-content-type-options')).toBe('nosniff')
    expect(callback.headers.get('content-security-policy')).toBe(OAUTH_CALLBACK_CSP)
    const html = await callback.text()
    expect(html).toContain('BroadcastChannel')
    expect(html).toContain('history.replaceState')
    expect(html).toContain('miuagent:mcp-oauth-callback')
    expect(html).not.toContain('secret_code')
    expect(html).not.toContain('secret_state')
    expect(html).not.toContain('callback-id_123')

    for (const invalid of [
      '/mcp/oauth/callback/',
      '/mcp/oauth/callback/bad.id',
      '/mcp/oauth/callback/extra/segments',
      `/mcp/oauth/callback/${'a'.repeat(129)}`,
    ]) {
      const response = await app.request(`http://localhost${invalid}`)
      expect(response.status, invalid).toBe(404)
      expect(response.headers.get('cache-control'), invalid).toBe('no-store')
    }
    const methodNotAllowed = await app.request('http://localhost/mcp/oauth/callback/valid-id', { method: 'POST' })
    expect(methodNotAllowed.status).toBe(405)
    expect(methodNotAllowed.headers.get('allow')).toBe('GET')
    expect(methodNotAllowed.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects missing or short QUOTA_HMAC_SECRET when UPSTREAM_MODE=deepseek', () => {
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'deepseek' })).toThrow(/QUOTA_HMAC_SECRET/)
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'deepseek', QUOTA_HMAC_SECRET: '' })).toThrow(/QUOTA_HMAC_SECRET/)
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'deepseek', QUOTA_HMAC_SECRET: 'too-short' })).toThrow(/QUOTA_HMAC_SECRET/)
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'deepseek', QUOTA_HMAC_SECRET: 'x'.repeat(31) })).toThrow(/QUOTA_HMAC_SECRET/)
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'deepseek', QUOTA_HMAC_SECRET: 'x'.repeat(32) })).not.toThrow()
    expect(() => resolveGatewayConfig({ UPSTREAM_MODE: 'mock' })).not.toThrow()
  })

  it('uses lease ids and injectable clock for MemoryQuotaStore concurrency TTL', async () => {
    let clock = 1_000_000
    const store = new MemoryQuotaStore(() => clock)
    const first = await store.tryAcquireConcurrency('203.0.113.0/24', 5_000, 2)
    expect(typeof first).toBe('string')
    const second = await store.tryAcquireConcurrency('203.0.113.0/24', 5_000, 2)
    expect(typeof second).toBe('string')
    expect(second).not.toBe(first)
    expect(await store.tryAcquireConcurrency('203.0.113.0/24', 5_000, 2)).toBeNull()
    await store.releaseConcurrency('203.0.113.0/24', first as string)
    await store.releaseConcurrency('203.0.113.0/24', first as string)
    const third = await store.tryAcquireConcurrency('203.0.113.0/24', 5_000, 2)
    expect(typeof third).toBe('string')
    clock += 5_000
    expect(typeof await store.tryAcquireConcurrency('203.0.113.0/24', 5_000, 2)).toBe('string')
  })

  it('enforces leased concurrency in the Cloudflare Durable Object SQLite store', async () => {
    const db = new DatabaseSync(':memory:')
    const sql = {
      exec(query: string, ...bindings: Array<string | number | null>) {
        const trimmed = query.trimStart().toUpperCase()
        if (trimmed.startsWith('SELECT')) {
          const rows = db.prepare(query).all(...bindings) as Array<Record<string, unknown>>
          return { toArray: <T>() => rows as T[] }
        }
        db.prepare(query).run(...bindings)
        return { toArray: <T>() => [] as T[] }
      },
    }
    const state = {
      storage: { sql },
      blockConcurrencyWhile: async <T>(callback: () => Promise<T>): Promise<T> => await callback(),
    }
    const object = new QuotaDurableObject(state as never, {})
    const call = async (op: string, args: unknown[]): Promise<unknown> => {
      const response = await object.fetch(new Request('https://quota.internal/op', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, args }),
      }))
      expect(response.status).toBe(200)
      return (await response.json() as { result: unknown }).result
    }
    const leases: string[] = []
    for (let index = 0; index < 4; index++) {
      const lease = await call('tryAcquireConcurrency', ['203.0.113.0/24', 60_000, 4])
      expect(typeof lease).toBe('string')
      leases.push(lease as string)
    }
    expect(await call('tryAcquireConcurrency', ['203.0.113.0/24', 60_000, 4])).toBeNull()
    await call('releaseConcurrency', ['203.0.113.0/24', leases[0]])
    await call('releaseConcurrency', ['203.0.113.0/24', leases[0]])
    expect(typeof await call('tryAcquireConcurrency', ['203.0.113.0/24', 60_000, 4])).toBe('string')
    await call('releaseConcurrency', ['203.0.113.0/24', leases[1]])
    await call('releaseConcurrency', ['203.0.113.0/24', leases[2]])
    await call('releaseConcurrency', ['203.0.113.0/24', leases[3]])
    await call('releaseConcurrency', ['203.0.113.0/24', leases[0]])
    const short = await call('tryAcquireConcurrency', ['203.0.113.0/24', 1, 4])
    expect(typeof short).toBe('string')
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(typeof await call('tryAcquireConcurrency', ['203.0.113.0/24', 60_000, 4])).toBe('string')
  })
})

describe('Cloudflare production entry, config and extension packaging', () => {
  const cfBase = {
    UPSTREAM_MODE: 'mock',
    QUOTA_HMAC_SECRET: 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
    FREE_MAX_CONCURRENCY: '4',
    FREE_ALLOW_SPEECH: '1',
  }

  it('redirects www.miuagent.com to the apex origin with 301 and preserves path/query', async () => {
    let assetCalls = 0
    const env = {
      ...cfBase,
      ASSETS: { fetch: async () => { assetCalls += 1; return new Response('asset') } },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    const response = await handleCloudflareRequest(new Request('https://www.miuagent.com/foo?x=1'), env)
    expect(response.status).toBe(301)
    expect(response.headers.get('location')).toBe('https://miuagent.com/foo?x=1')
    expect(assetCalls).toBe(0)
  })

  it('301-redirects legacy /about and /about/zh paths without touching ASSETS', async () => {
    let assetCalls = 0
    const env = {
      ...cfBase,
      ASSETS: { fetch: async () => { assetCalls += 1; return new Response('asset') } },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    const cases: Array<[string, string]> = [
      ['/about', 'https://miuagent.com/'],
      ['/about/', 'https://miuagent.com/'],
      ['/about/?x=1', 'https://miuagent.com/?x=1'],
      ['/about/zh', 'https://miuagent.com/zh'],
      ['/about/zh/', 'https://miuagent.com/zh'],
      ['/about/zh?x=1&y=2', 'https://miuagent.com/zh?x=1&y=2'],
    ]
    for (const [path, location] of cases) {
      for (const method of ['GET', 'HEAD']) {
        const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), env)
        expect(response.status, `${method} ${path}`).toBe(301)
        expect(response.headers.get('location'), `${method} ${path}`).toBe(location)
      }
    }
    expect(assetCalls).toBe(0)
  })

  it('301-redirects legacy /?lang=zh root requests to /zh while preserving other query params and without touching ASSETS', async () => {
    let assetCalls = 0
    const redirectEnv = {
      ...cfBase,
      ASSETS: { fetch: async () => { assetCalls += 1; return new Response('asset') } },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    for (const method of ['GET', 'HEAD']) {
      for (const [path, location] of [
        ['/?lang=zh', 'https://miuagent.com/zh'],
        ['/?lang=ZH', 'https://miuagent.com/zh'],
        ['/?lang=zh&utm_source=v2ex', 'https://miuagent.com/zh?utm_source=v2ex'],
        ['/?utm_source=v2ex&lang=zh', 'https://miuagent.com/zh?utm_source=v2ex'],
      ] as const) {
        const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), redirectEnv)
        expect(response.status, `${method} ${path}`).toBe(301)
        expect(response.headers.get('location'), `${method} ${path}`).toBe(location)
      }
    }
    expect(assetCalls).toBe(0)

    const seen: string[] = []
    const serveEnv = {
      ...cfBase,
      ASSETS: {
        fetch: async (request: Request) => {
          seen.push(request.url)
          return new Response('<!doctype html><html><body>Home</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        },
      },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    for (const path of ['/', '/?lang=en']) {
      const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`), serveEnv)
      expect(response.status, path).toBe(200)
    }
    expect(seen).toEqual(['https://miuagent.com/', 'https://miuagent.com/?lang=en'])
  })

  it('rewrites GET/HEAD /app and /zh to trailing-slash assets paths with 200 and HTML security headers', async () => {
    const seen: Array<{ url: string; method: string }> = []
    const env = {
      ...cfBase,
      ASSETS: {
        fetch: async (request: Request) => {
          seen.push({ url: request.url, method: request.method })
          return new Response('<!doctype html><html><body>App</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        },
      },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    for (const path of ['/app', '/app/', '/zh']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), env)
        expect(response.status, `${method} ${path}`).toBe(200)
        expect(response.headers.get('content-security-policy')).toBe(HTML_CSP)
        expect(response.headers.get('x-frame-options')).toBe('DENY')
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      }
    }
    expect(seen).toEqual([
      { url: 'https://miuagent.com/app/', method: 'GET' },
      { url: 'https://miuagent.com/app/', method: 'HEAD' },
      { url: 'https://miuagent.com/app/', method: 'GET' },
      { url: 'https://miuagent.com/app/', method: 'HEAD' },
      { url: 'https://miuagent.com/zh/', method: 'GET' },
      { url: 'https://miuagent.com/zh/', method: 'HEAD' },
    ])
    const seenBeforeRedirects = seen.length
    for (const [method, path, location] of [
      ['GET', '/zh/', 'https://miuagent.com/zh'],
      ['HEAD', '/zh/', 'https://miuagent.com/zh'],
      ['GET', '/zh/?utm_source=test', 'https://miuagent.com/zh?utm_source=test'],
      ['HEAD', '/zh/?utm_source=test', 'https://miuagent.com/zh?utm_source=test'],
    ] as const) {
      const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), env)
      expect(response.status, `${method} ${path}`).toBe(301)
      expect(response.headers.get('location'), `${method} ${path}`).toBe(location)
    }
    expect(seen.slice(seenBeforeRedirects)).toEqual([])
  })

  it('serves community skill pages through ASSETS and redirects trailing-slash GET/HEAD requests while preserving query', async () => {
    const seen: Array<{ url: string; method: string }> = []
    const env = {
      ...cfBase,
      ASSETS: {
        fetch: async (request: Request) => {
          seen.push({ url: request.url, method: request.method })
          return new Response('<!doctype html><html><body>Skill page</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        },
      },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    for (const path of ['/skills/pstack', '/skills/humanizer']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), env)
        expect(response.status, `${method} ${path}`).toBe(200)
        expect(response.headers.get('content-security-policy')).toBe(HTML_CSP)
        expect(response.headers.get('x-frame-options')).toBe('DENY')
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      }
    }
    expect(seen).toEqual([
      { url: 'https://miuagent.com/skills/pstack/', method: 'GET' },
      { url: 'https://miuagent.com/skills/pstack/', method: 'HEAD' },
      { url: 'https://miuagent.com/skills/humanizer/', method: 'GET' },
      { url: 'https://miuagent.com/skills/humanizer/', method: 'HEAD' },
    ])
    const seenBeforeRedirects = seen.length
    for (const [method, path, location] of [
      ['GET', '/skills/pstack/', 'https://miuagent.com/skills/pstack'],
      ['HEAD', '/skills/pstack/', 'https://miuagent.com/skills/pstack'],
      ['GET', '/skills/pstack/?utm_source=test', 'https://miuagent.com/skills/pstack?utm_source=test'],
      ['HEAD', '/skills/pstack/?utm_source=test', 'https://miuagent.com/skills/pstack?utm_source=test'],
      ['GET', '/skills/humanizer/', 'https://miuagent.com/skills/humanizer'],
      ['HEAD', '/skills/humanizer/', 'https://miuagent.com/skills/humanizer'],
      ['GET', '/skills/humanizer/?utm_source=test', 'https://miuagent.com/skills/humanizer?utm_source=test'],
      ['HEAD', '/skills/humanizer/?utm_source=test', 'https://miuagent.com/skills/humanizer?utm_source=test'],
    ] as const) {
      const response = await handleCloudflareRequest(new Request(`https://miuagent.com${path}`, { method }), env)
      expect(response.status, `${method} ${path}`).toBe(301)
      expect(response.headers.get('location'), `${method} ${path}`).toBe(location)
    }
    expect(seen.slice(seenBeforeRedirects)).toEqual([])
  })

  it('routes OAuth callback pages through the gateway instead of the ASSETS binding', async () => {
    let assetCalls = 0
    const env = {
      ...cfBase,
      ASSETS: { fetch: async () => { assetCalls += 1; return new Response('asset') } },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    const response = await handleCloudflareRequest(
      new Request('https://miuagent.com/mcp/oauth/callback/valid-id?code=secret_code&state=secret_state'), env,
    )
    expect(response.status).toBe(200)
    expect(assetCalls).toBe(0)
    expect(response.headers.get('content-security-policy')).toBe(OAUTH_CALLBACK_CSP)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toContain('BroadcastChannel')
  })

  it('serves immutable caching for 200 static assets and no-store for missing static assets through ASSETS', async () => {
    for (const [status, expected] of [
      [200, 'public, max-age=31536000, immutable'],
      [404, 'no-store'],
    ] as const) {
      const env = {
        ...cfBase,
        ASSETS: {
          fetch: async (request: Request) => {
            expect(request.url).toBe('https://miuagent.com/pyodide/fonts/NotoSerifSC-Regular.test.ttf')
            return new Response(status === 200 ? new Uint8Array([0, 1]) : 'not found', {
              status,
              headers: { 'content-type': status === 200 ? 'font/ttf' : 'text/plain' },
            })
          },
        },
        QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
      } as unknown as CfEnv
      const response = await handleCloudflareRequest(
        new Request('https://miuagent.com/pyodide/fonts/NotoSerifSC-Regular.test.ttf'), env,
      )
      expect(response.status, String(status)).toBe(status)
      expect(response.headers.get('cache-control'), String(status)).toBe(expected)
    }
  })

  it('serves downloads as 200 without forcing immutable caching in security headers', async () => {
    const headers = new Headers({ 'content-type': 'application/zip' })
    applySecurityHeaders(headers, '/downloads/miuagent-companion-v0.1.1.zip')
    expect(headers.get('cache-control') ?? '').not.toContain('immutable')
    const zipResponse = await handleCloudflareRequest(
      new Request('https://miuagent.com/downloads/miuagent-companion-v0.1.1.zip'),
      {
        ...cfBase,
        ASSETS: {
          fetch: async () => new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
            status: 200,
            headers: { 'content-type': 'application/zip' },
          }),
        },
        QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
      } as unknown as CfEnv,
    )
    expect(zipResponse.status).toBe(200)
    expect(zipResponse.headers.get('cache-control') ?? '').not.toContain('immutable')
  })

  it('passes unknown paths through to ASSETS without falling back to an HTML shell', async () => {
    const seen: string[] = []
    const env = {
      ...cfBase,
      ASSETS: {
        fetch: async (request: Request) => {
          seen.push(request.url)
          return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
        },
      },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    const response = await handleCloudflareRequest(new Request('https://miuagent.com/missing-page'), env)
    expect(response.status).toBe(404)
    expect(seen).toEqual(['https://miuagent.com/missing-page'])
  })

  it('creates a fresh Durable Object stub and gateway app for every gateway request', async () => {
    let idCalls = 0
    let getCalls = 0
    const stub = {
      fetch: async () => Response.json({ result: 0 }),
    }
    const env = {
      ...cfBase,
      ASSETS: { fetch: async () => new Response('asset') },
      QUOTA_DO: {
        idFromName: (_name: string) => { idCalls += 1; return { id: idCalls } },
        get: (_id: unknown) => { getCalls += 1; return stub },
      },
    } as unknown as CfEnv
    const request = (): Request => new Request('https://miuagent.com/_quota/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP_A },
      body: '{}',
    })
    const first = await handleCloudflareRequest(request(), env)
    expect(first.status).toBe(200)
    const second = await handleCloudflareRequest(request(), env)
    expect(second.status).toBe(200)
    expect(idCalls).toBe(2)
    expect(getCalls).toBe(2)
  })

  it('ships a generic safe wrangler template, ignored local prod config and deploy scripts', () => {
    const wranglerText = readFileSync(resolve(process.cwd(), 'wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(wranglerText) as {
      name?: string
      workers_dev?: boolean
      routes?: Array<{ pattern?: string; custom_domain?: boolean }>
      vars?: Record<string, string>
      observability?: { enabled?: boolean; traces?: { enabled?: boolean } }
    }
    expect(wrangler.name).toBe('miuagent')
    expect(wrangler.workers_dev).toBe(false)
    expect(wrangler.routes).toEqual([
      { pattern: 'your-domain.example', custom_domain: true },
      { pattern: 'www.your-domain.example', custom_domain: true },
    ])
    expect(wranglerText).not.toContain('miuagent.com')
    expect(wrangler.vars).toMatchObject({
      UPSTREAM_MODE: 'deepseek',
      UPSTREAM_BASE_URL: 'https://api.deepseek.com',
      FREE_ALLOWED_MODELS: 'deepseek-flash',
      DAILY_FREE_BUDGET_USD: '1',
      FREE_DAILY_IP_TOKENS: '500000',
      FREE_DAILY_IP_REQUESTS: '50',
      FREE_DAILY_IP_TOOL_REQUESTS: '10',
      POW_BASE_DIFFICULTY: '16',
      POW_INCREMENT_PER_CLAIM: '2',
      POW_MAX_CLAIMS_PER_WINDOW: '8',
      TRUST_PROXY_HOPS: '0',
      FREE_MAX_CONCURRENCY: '2',
      FREE_ALLOW_SPEECH: '1',
    })
    expect(wrangler.observability?.enabled).toBe(true)
    expect(wrangler.observability?.traces?.enabled).toBe(true)

    expect(readFileSync(resolve(process.cwd(), '.gitignore'), 'utf8')).toMatch(/^wrangler\.prod\.jsonc$/mu)
    expect(readFileSync(resolve(process.cwd(), '.gitignore'), 'utf8')).toMatch(/^wrangler\.local\.jsonc$/mu)

    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
      devDependencies?: Record<string, string>
      dependencies?: Record<string, string>
    }
    expect(manifest.scripts?.['pack:extension']).toBe('node scripts/pack-extension.mjs')
    expect(manifest.scripts?.['deploy:cf:dry']).toBe('wrangler deploy --dry-run')
    expect(manifest.scripts?.['deploy:cf']).toBe('npm run pack:vfs && npm run pack:extension && npm run build && wrangler deploy')
    expect(manifest.scripts?.['deploy:cf:prod']).toBe(
      'npm run pack:vfs && npm run pack:extension && npm run build && wrangler deploy --config wrangler.prod.jsonc',
    )
    expect(manifest.devDependencies?.wrangler).toMatch(/^\d+\.\d+\.\d+$/u)
    expect(manifest.dependencies?.wrangler).toBeUndefined()
  })

  it('keeps the in-memory BYOK rate limiter effective across per-request Cloudflare gateway instances', async () => {
    let idCalls = 0
    let getCalls = 0
    const env = {
      ...cfBase,
      ASSETS: { fetch: async () => new Response('asset') },
      QUOTA_DO: {
        idFromName: (_name: string) => { idCalls += 1; return { id: idCalls } },
        get: (_id: unknown) => { getCalls += 1; return { fetch: async () => Response.json({ result: 0 }) } },
      },
    } as unknown as CfEnv
    const request = (): Request => new Request('https://miuagent.com/models', {
      method: 'GET',
      headers: {
        'cf-connecting-ip': '203.0.113.200',
        'x-api-key': 'test-byok-cf-limit',
      },
    })
    for (let index = 0; index < 600; index += 1) {
      const response = await handleCloudflareRequest(request(), env)
      expect(response.status, `request ${String(index + 1)}`).toBe(200)
    }
    const limited = await handleCloudflareRequest(request(), env)
    expect(limited.status).toBe(429)
    const payload = await limited.json() as { error?: { code?: string } }
    expect(payload.error?.code).toBe('byok_rate_limit')
    expect(getCalls).toBe(601)
    expect(idCalls).toBe(601)
  })
})

describe('BYOK passthrough and header whitelist', () => {
  it('passes the user key through, strips Cookie/Forwarded/custom headers, and filters response headers', async () => {
    let seenHeaders: Headers | undefined
    let seenBody = ''
    const fetchImpl: typeof fetch = async (_input, init) => {
      seenHeaders = new Headers(init?.headers)
      seenBody = typeof init?.body === 'string'
        ? init.body
        : new TextDecoder().decode(init?.body as Uint8Array)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-internal-stack': 'secret-stack-trace',
          'set-cookie': 'session=leak',
          'x-request-id': 'req_123',
        },
      })
    }
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek' }, { fetchImpl })
    const response = await app.request('http://localhost/anthropic/messages?beta=1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'test-key-user-secret',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'prompt-caching',
        accept: 'text/event-stream',
        cookie: 'a=b',
        forwarded: 'for=1.2.3.4',
        'x-forwarded-for': '1.2.3.4',
        'x-evil': 'nope',
      },
      body: messagesBody(),
    }, envFor(IP_A))
    expect(response.status).toBe(200)
    expect(response.headers.get(HEADER_PROXY_MODE)).toBe('byok-passthrough')
    expect(response.headers.get('x-internal-stack')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-request-id')).toBe('req_123')
    expect(await response.json()).toEqual({ ok: true })

    expect(seenHeaders?.get('x-api-key')).toBe('test-key-user-secret')
    expect(seenHeaders?.get('authorization')).toBeNull()
    expect(seenHeaders?.get('anthropic-version')).toBe('2023-06-01')
    expect(seenHeaders?.get('anthropic-beta')).toBe('prompt-caching')
    expect(seenHeaders?.get('cookie')).toBeNull()
    expect(seenHeaders?.get('forwarded')).toBeNull()
    expect(seenHeaders?.get('x-forwarded-for')).toBeNull()
    expect(seenHeaders?.get('x-evil')).toBeNull()
    expect(seenHeaders?.get('host')).toBeNull()
    expect(JSON.parse(seenBody).model).toBe('deepseek-flash')
  })

  it('supports Bearer authorization credential replacement on the free pool', async () => {
    let seenAuth: string | null = null
    let seenApiKey: string | null = null
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers)
      seenAuth = headers.get('authorization')
      seenApiKey = headers.get('x-api-key')
      return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek', DEEPSEEK_API_KEY: 'server-free-key' }, { fetchImpl })
    const token = await getToken(app)
    const response = await app.request('http://localhost/anthropic/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: messagesBody(),
    }, envFor(IP_A))
    expect(response.status).toBe(200)
    await response.text()
    expect(seenAuth).toBe('Bearer server-free-key')
    expect(seenApiKey).toBeNull()
  })

  it('allows BYOK bodies above 6 MiB up to the 24 MiB limit and rejects oversized bodies with actionable 413', async () => {
    expect(BYOK_MAX_BODY_BYTES).toBe(24 * 1024 * 1024)
    const { app } = makeApp({ UPSTREAM_MODE: 'mock' })
    const request = async (size: number): Promise<Response> => app.request('http://localhost/anthropic/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-test' },
      body: 'x'.repeat(size),
    }, envFor(IP_A))
    const large = await request(8 * 1024 * 1024)
    expect(large.status).toBe(200)
    await large.text()
    const atLimit = await request(24 * 1024 * 1024)
    expect(atLimit.status).toBe(200)
    await atLimit.text()
    const tooLarge = await request(24 * 1024 * 1024 + 1)
    expect(tooLarge.status).toBe(413)
    const error = await tooLarge.json() as { error: { message: string; code?: string } }
    expect(error.error.code).toBe('body_too_large')
    expect(error.error.message).toBe('Request body too large (exceeds BYOK proxy limit); start a new session or remove large image attachments.')

    // The free pool keeps its 1 MiB anti-abuse ceiling regardless of BYOK's limit.
    const token = await getToken(app)
    const freeTooLarge = await freeRequest(app, token, IP_A, JSON.stringify({ model: 'deepseek-flash', padding: 'x'.repeat(1024 * 1024) }))
    expect(freeTooLarge.status).toBe(413)
    expect((await freeTooLarge.json() as { error: { message: string } }).error.message).toContain('Free tier request body limit exceeded')
  })

  it('returns a generic error without stack details for upstream 5xx', async () => {
    const fetchImpl: typeof fetch = async () => new Response('internal stack at secret.ts', {
      status: 500, headers: { 'content-type': 'text/plain' },
    })
    const { app } = makeApp({ UPSTREAM_MODE: 'deepseek' }, { fetchImpl })
    const response = await app.request('http://localhost/anthropic/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-test' },
      body: messagesBody(),
    }, envFor(IP_A))
    expect(response.status).toBe(502)
    const text = await response.text()
    expect(text).not.toContain('secret.ts')
    expect(text).toContain('Upstream service unavailable')
  })
})


describe('GET /_skill/tree skill discovery plane', () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
  const requestUrl = (input: RequestInfo | URL): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const treePath = (query: string): string => `http://localhost/_skill/tree?${query}`

  const rootWithDirs = (firstEntryUrl = 'https://api.github.com/repos/octo/repo/contents/skills/demo/SKILL.md?ref=trunk'): unknown[] => [
    { name: 'helper.py', type: 'file', size: 12, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'templates', type: 'dir', size: 0, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'SKILL.md', type: 'file', size: 20, url: firstEntryUrl, download_url: 'https://evil.example/SKILL.md' },
    { name: 'preview.png', type: 'file', size: 1024, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'oversized.txt', type: 'file', size: 600_000, url: 'https://api.github.com/x?ref=trunk' },
    { name: '.hidden', type: 'file', size: 3, url: 'https://api.github.com/x?ref=trunk' },
    { name: '.git', type: 'dir', size: 0, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'node_modules', type: 'dir', size: 0, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'link.py', type: 'symlink', size: 3, url: 'https://api.github.com/x?ref=trunk' },
    { name: 'submodule', type: 'submodule', size: 0, url: 'https://api.github.com/x?ref=trunk' },
  ]

  class TestSkillTreeCache implements SkillTreeCache {
    readonly entries = new Map<string, Response>()
    readonly matchCalls: string[] = []
    readonly putCalls: Array<{ readonly key: string; readonly response: Response }> = []
    async match(key: string): Promise<Response | undefined> {
      this.matchCalls.push(key)
      return this.entries.get(key)?.clone()
    }
    async put(key: string, response: Response): Promise<void> {
      this.putCalls.push({ key, response: response.clone() })
      this.entries.set(key, response.clone())
    }
  }

  it('lists multi-level metadata, filters trees, extracts ref from the first entry, and verifies upstream request controls', async () => {
    const calls: Array<{ url: string; headers: Headers; init: RequestInit }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers, init: init ?? {} })
      if (url === 'https://api.github.com/repos/octo/repo/contents/skills/demo') {
        return json(rootWithDirs())
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/skills/demo/templates?ref=trunk') {
        return json([{ name: 'out.j2', type: 'file', size: 17 }])
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const { app } = makeApp({}, { fetchImpl })
    const response = await app.request(treePath('owner=octo&repo=repo&path=skills%2Fdemo'), {}, envFor(IP_A))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('public, max-age=60')
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    const body = await response.json() as Record<string, unknown>
    expect(body).toEqual({
      owner: 'octo',
      repo: 'repo',
      ref: 'trunk',
      dirPath: 'skills/demo',
      files: ['SKILL.md', 'helper.py', 'templates/out.j2'],
      skippedFiles: ['preview.png', 'oversized.txt'],
    })
    expect(JSON.stringify(body)).not.toContain('download_url')
    expect(JSON.stringify(body)).not.toContain('evil.example')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://api.github.com/repos/octo/repo/contents/skills/demo')
    expect(calls[1]?.url).toBe('https://api.github.com/repos/octo/repo/contents/skills/demo/templates?ref=trunk')
    for (const call of calls) {
      expect(call.init.method).toBe('GET')
      expect(call.init.redirect).toBe('manual')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(call.headers.get('user-agent')).toBe('miuagent-skill-tree/1')
      expect(call.headers.get('accept')).toBe('application/vnd.github+json')
      expect(call.headers.get('x-github-api-version')).toBe('2022-11-28')
      expect(call.headers.get('authorization')).toBeNull()
    }
  })

  it('sends Authorization only when GITHUB_TOKEN is configured and trims whitespace', async () => {
    const calls: Headers[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls.push(new Headers(init?.headers))
      return json([{ name: 'SKILL.md', type: 'file', size: 5 }])
    }
    const noToken = makeApp({}, { fetchImpl })
    const anonymous = await noToken.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(anonymous.status).toBe(200)
    expect(calls[0]?.get('authorization')).toBeNull()

    const withToken = makeApp({ GITHUB_TOKEN: '  ghp_secret_token  ' }, { fetchImpl })
    const authed = await withToken.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_B))
    expect(authed.status).toBe(200)
    expect(calls[1]?.get('authorization')).toBe('Bearer ghp_secret_token')
  })

  it('retries anonymously once on a 401 from an expired token and stays anonymous for later subdirectories', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const headersSeen: Headers[] = []
    let upstreamCalls = 0
    const fetchImpl: typeof fetch = async (input, init) => {
      upstreamCalls += 1
      headersSeen.push(new Headers(init?.headers))
      const url = requestUrl(input)
      if (upstreamCalls === 1) return new Response('unauthorized', { status: 401 })
      if (url === 'https://api.github.com/repos/octo/repo/contents/') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 20 },
          { name: 'templates', type: 'dir', size: 0 },
        ])
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/templates?ref=HEAD') {
        return json([{ name: 'out.j2', type: 'file', size: 10 }])
      }
      throw new Error(`unexpected upstream ${url}`)
    }
    try {
      const { app } = makeApp({ GITHUB_TOKEN: 'ghp_expired_secret' }, { fetchImpl })
      const response = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ files: ['SKILL.md', 'templates/out.j2'] })
      expect(upstreamCalls).toBe(3)
      expect(headersSeen[0]?.get('authorization')).toBe('Bearer ghp_expired_secret')
      expect(headersSeen[1]?.get('authorization')).toBeNull()
      expect(headersSeen[2]?.get('authorization')).toBeNull()
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).not.toContain('ghp_expired_secret')
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses upstream redirects with 502 instead of following them', async () => {
    for (const status of [301, 302] as const) {
      let calls = 0
      const fetchImpl: typeof fetch = async (_input, init) => {
        calls += 1
        expect(init?.redirect).toBe('manual')
        return new Response(null, { status, headers: { location: 'https://evil.example/redirect' } })
      }
      const { app } = makeApp({}, { fetchImpl })
      const response = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
      expect(response.status, String(status)).toBe(502)
      expect((await response.json() as { error: { code: string } }).error.code).toBe('http_error')
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(calls).toBe(1)
    }
  })

  it('rejects adversarial coordinates with 400 invalid_url without touching upstream', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => { calls += 1; return json([]) }
    const badQueries = [
      'repo=repo',
      'owner=octo',
      'owner=..&repo=repo',
      'owner=bad_owner&repo=repo',
      'owner=octo&repo=..',
      'owner=octo&repo=repo&path=..',
      `owner=octo&repo=repo&path=${encodeURIComponent('../secret')}`,
      'owner=octo&repo=repo&path=%2e%2e%2fsecret',
      'owner=octo&repo=repo&path=%252e%252e%252fsecret',
      `owner=octo&repo=repo&path=${encodeURIComponent('.git/config')}`,
      `owner=octo&repo=repo&path=${encodeURIComponent('a\\b')}`,
      `owner=octo&repo=repo&path=${encodeURIComponent('a\u0001b')}`,
      `owner=octo&repo=repo&path=${'a'.repeat(513)}`,
      `owner=octo&repo=repo&path=${Array.from({ length: 17 }, () => 'a').join('/')}`,
      `owner=${'a'.repeat(40)}&repo=repo`,
      `owner=octo&repo=${'a'.repeat(101)}`,
      `owner=octo&repo=repo&ref=${'a'.repeat(129)}`,
      `owner=octo&repo=repo&ref=${encodeURIComponent('../bad')}`,
    ]
    for (const query of badQueries) {
      const { app } = makeApp({}, { fetchImpl })
      const response = await app.request(treePath(query), {}, envFor(IP_A))
      expect(response.status, query).toBe(400)
      expect((await response.json() as { error: { code: string } }).error.code, query).toBe('invalid_url')
      expect(response.headers.get('cache-control'), query).toBe('no-store')
    }
    expect(calls).toBe(0)
  })

  it('enforces 404, root SKILL.md gate, JSON shape, file budget, and directory request budget', async () => {
    const notFound = makeApp({}, { fetchImpl: async () => new Response('not found', { status: 404 }) })
    const missingResponse = await notFound.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(missingResponse.status).toBe(404)
    expect((await missingResponse.json() as { error: { code: string } }).error.code).toBe('not_found')

    let missingSkillCalls = 0
    const missingSkill = makeApp({}, {
      fetchImpl: async (input) => {
        missingSkillCalls += 1
        const url = requestUrl(input)
        if (url.startsWith('https://api.github.com/repos/octo/repo/git/trees/')) {
          return json({ sha: 'tree-1', tree: [], truncated: false })
        }
        return json([{ name: 'README.md', type: 'file', size: 3 }, { name: 'templates', type: 'dir', size: 0 }])
      },
    })
    const noSkill = await missingSkill.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(noSkill.status).toBe(422)
    expect((await noSkill.json() as { error: { code: string } }).error.code).toBe('missing_skill_md')
    expect(missingSkillCalls).toBe(2)

    const singleFile = makeApp({}, {
      fetchImpl: async () => json({ name: 'SKILL.md', type: 'file', size: 3 }),
    })
    const notArray = await singleFile.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(notArray.status).toBe(422)
    expect((await notArray.json() as { error: { code: string } }).error.code).toBe('invalid_skill')

    let twentyOneCalls = 0
    const twentyOneFiles = makeApp({}, {
      fetchImpl: async () => {
        twentyOneCalls += 1
        return json([
          { name: 'SKILL.md', type: 'file', size: 3 },
          ...Array.from({ length: SKILL_MAX_FILES }, (_, index) => ({ name: `f${index}.txt`, type: 'file', size: 2 })),
        ])
      },
    })
    const tooMany = await twentyOneFiles.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(tooMany.status).toBe(422)
    expect((await tooMany.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')
    expect(twentyOneCalls).toBe(1)

    const twentyFiles = makeApp({}, {
      fetchImpl: async () => json([
        { name: 'SKILL.md', type: 'file', size: 3 },
        ...Array.from({ length: SKILL_MAX_FILES - 1 }, (_, index) => ({ name: `f${index}.txt`, type: 'file', size: 2 })),
      ]),
    })
    const atLimit = await twentyFiles.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(atLimit.status).toBe(200)
    expect((await atLimit.json() as { files: string[] }).files).toHaveLength(SKILL_MAX_FILES)

    let rootBytesCalls = 0
    const rootBytes = makeApp({}, {
      fetchImpl: async (input) => {
        rootBytesCalls += 1
        const url = requestUrl(input)
        if (url === 'https://api.github.com/repos/octo/repo/contents/') {
          return json([
            { name: 'SKILL.md', type: 'file', size: 100 },
            { name: 'a.txt', type: 'file', size: 300_000 },
            { name: 'b.txt', type: 'file', size: 300_000 },
            { name: 'templates', type: 'dir', size: 0 },
          ])
        }
        throw new Error(`unexpected child request ${url}`)
      },
    })
    const tooManyBytes = await rootBytes.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(tooManyBytes.status).toBe(422)
    expect((await tooManyBytes.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')
    expect(rootBytesCalls).toBe(1)

    const manyDirUrls: string[] = []
    const manyDirs = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        manyDirUrls.push(url)
        if (url === 'https://api.github.com/repos/octo/repo/contents/') {
          return json([
            { name: 'SKILL.md', type: 'file', size: 3 },
            ...Array.from({ length: 10 }, (_, index) => ({ name: `d${index}`, type: 'dir', size: 0 })),
          ])
        }
        return json([])
      },
    })
    const tooManyDirs = await manyDirs.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(tooManyDirs.status).toBe(422)
    expect((await tooManyDirs.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')
    expect(manyDirUrls.length).toBeLessThanOrEqual(10)

    let oversizedRootCalls = 0
    const oversizedRoot = makeApp({}, {
      fetchImpl: async () => {
        oversizedRootCalls += 1
        return json([
          { name: 'SKILL.md', type: 'file', size: SKILL_MD_MAX_BYTES + 1 },
          { name: 'templates', type: 'dir', size: 0 },
        ])
      },
    })
    const oversizedSkill = await oversizedRoot.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(oversizedSkill.status).toBe(422)
    const oversizedSkillBody = await oversizedSkill.json() as { error: { code: string; message: string } }
    expect(oversizedSkillBody.error.code).toBe('limit_exceeded')
    expect(oversizedSkillBody.error.message).toBe('SKILL.md exceeds 65536 bytes')
    expect(oversizedRootCalls).toBe(1)

    const skillBoundary = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        if (url === 'https://api.github.com/repos/octo/repo/contents/') {
          return json([
            { name: 'SKILL.md', type: 'file', size: SKILL_MD_MAX_BYTES },
            { name: 'templates', type: 'dir', size: 0 },
          ])
        }
        return json([{ name: 'out.j2', type: 'file', size: 12 }])
      },
    })
    const boundaryResponse = await skillBoundary.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(boundaryResponse.status).toBe(200)
    expect(await boundaryResponse.json()).toMatchObject({ files: ['SKILL.md', 'templates/out.j2'] })
  })

  it('skips non-SKILL binary and >512KiB single files, accumulates knownBytes, and fails after root/child limits', async () => {
    const skippedCalls: string[] = []
    const skippedFetch: typeof fetch = async (input) => {
      const url = requestUrl(input)
      skippedCalls.push(url)
      if (url === 'https://api.github.com/repos/octo/repo/contents/') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 100 },
          { name: 'preview.png', type: 'file', size: 50 },
          { name: 'huge.txt', type: 'file', size: SKILL_MAX_TOTAL_BYTES + 1 },
          { name: 'negative.txt', type: 'file', size: -1 },
          { name: 'sub', type: 'dir', size: 0 },
        ])
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/sub?ref=HEAD') {
        return json([
          { name: 'a.txt', type: 'file', size: 200_000 },
          { name: 'b.txt', type: 'file', size: 200_000 },
          { name: 'diagram.pdf', type: 'file', size: 10 },
        ])
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const skipped = makeApp({}, { fetchImpl: skippedFetch })
    const skippedResponse = await skipped.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(skippedResponse.status).toBe(200)
    expect(await skippedResponse.json()).toMatchObject({
      files: ['SKILL.md', 'negative.txt', 'sub/a.txt', 'sub/b.txt'],
      skippedFiles: ['preview.png', 'huge.txt', 'sub/diagram.pdf'],
    })
    expect(skippedCalls).toHaveLength(2)

    const childBytesFetch: typeof fetch = async (input) => {
      const url = requestUrl(input)
      if (url === 'https://api.github.com/repos/octo/repo/contents/') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 100 },
          { name: 'sub', type: 'dir', size: 0 },
        ])
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/sub?ref=HEAD') {
        return json([
          { name: 'a.txt', type: 'file', size: 300_000 },
          { name: 'b.txt', type: 'file', size: 300_000 },
        ])
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const childBytes = makeApp({}, { fetchImpl: childBytesFetch })
    const childBytesResponse = await childBytes.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(childBytesResponse.status).toBe(422)
    expect((await childBytesResponse.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')

    const childSkillFetch: typeof fetch = async (input) => {
      const url = requestUrl(input)
      if (url === 'https://api.github.com/repos/octo/repo/contents/') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 100 },
          { name: 'sub', type: 'dir', size: 0 },
        ])
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/sub?ref=HEAD') {
        return json([{ name: 'SKILL.md', type: 'file', size: SKILL_MD_MAX_BYTES + 1 }])
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const childSkill = makeApp({}, { fetchImpl: childSkillFetch })
    const childSkillResponse = await childSkill.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(childSkillResponse.status).toBe(200)
    expect(await childSkillResponse.json()).toMatchObject({ files: ['SKILL.md', 'sub/SKILL.md'] })

    let childCallsAfterLimit = 0
    const childCountFetch: typeof fetch = async (input) => {
      childCallsAfterLimit += 1
      const url = requestUrl(input)
      if (url === 'https://api.github.com/repos/octo/repo/contents/') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 100 },
          { name: 'sub', type: 'dir', size: 0 },
          ...Array.from({ length: SKILL_MAX_FILES - 1 }, (_, index) => ({ name: `f${index}.txt`, type: 'file', size: 2 })),
        ])
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/sub?ref=HEAD') {
        return json([{ name: 'overflow.txt', type: 'file', size: 2 }])
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const childCount = makeApp({}, { fetchImpl: childCountFetch })
    const childCountResponse = await childCount.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(childCountResponse.status).toBe(422)
    expect((await childCountResponse.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')
    expect(childCallsAfterLimit).toBe(2)
  })

  it('maps GitHub 403 remaining=0 and 429 to 429 rate_limit, and enforces per-IP skillTreeRpm', async () => {
    for (const status of [403, 429] as const) {
      const { app } = makeApp({}, {
        fetchImpl: async () => new Response('limited', {
          status,
          headers: status === 403 ? { 'x-ratelimit-remaining': '0' } : {},
        }),
      })
      const response = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
      expect(response.status, String(status)).toBe(429)
      expect(response.headers.get('retry-after')).toBe('60')
      expect((await response.json() as { error: { code: string } }).error.code).toBe('rate_limit')
      expect(response.headers.get('cache-control')).toBe('no-store')
    }

    let upstreamCalls = 0
    const { app } = makeApp({ SKILL_TREE_RPM: '2' }, {
      fetchImpl: async () => {
        upstreamCalls += 1
        return json([{ name: 'SKILL.md', type: 'file', size: 3 }])
      },
    })
    for (let index = 0; index < 2; index++) {
      const ok = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
      expect(ok.status).toBe(200)
    }
    const limited = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect((await limited.json() as { error: { code: string } }).error.code).toBe('rate_limit')
    expect(upstreamCalls).toBe(2)
  })

  it('discovers collections from subdirectory and repository-root git trees, filtering ineligible and unsafe entries', async () => {
    const calls: string[] = []
    const subdirFetch: typeof fetch = async (input) => {
      const url = requestUrl(input)
      calls.push(url)
      if (url === 'https://api.github.com/repos/octo/openhire/contents/skills?ref=trunk') {
        return json([{ name: 'demo', type: 'dir', size: 0 }, { name: '.hidden', type: 'dir', size: 0 }])
      }
      if (url === 'https://api.github.com/repos/octo/openhire/git/trees/trunk%3Askills?recursive=1') {
        return json({
          sha: 'tree-main',
          truncated: false,
          tree: [
            { path: 'good/SKILL.md', type: 'blob', mode: '100644', size: 20 },
            { path: 'good/scripts/run.py', type: 'blob', mode: '100755', size: 10 },
            { path: 'good/preview.png', type: 'blob', mode: '100644', size: 100 },
            { path: 'good/huge.txt', type: 'blob', mode: '100644', size: SKILL_MAX_TOTAL_BYTES + 1 },
            { path: 'big/SKILL.md', type: 'blob', mode: '100644', size: 70_000 },
            {
              path: 'many/SKILL.md', type: 'blob', mode: '100644', size: 10,
            },
            ...Array.from({ length: 60 }, (_, index) => ({
              path: `many/f${String(index)}.txt`, type: 'blob', mode: '100644', size: 1,
            })),
            { path: 'large/SKILL.md', type: 'blob', mode: '100644', size: 10 },
            { path: 'large/a.txt', type: 'blob', mode: '100644', size: 300_000 },
            { path: 'large/b.txt', type: 'blob', mode: '100644', size: 300_000 },
            { path: 'link/SKILL.md', type: 'blob', mode: '120000', size: 10 },
            { path: 'submodule/SKILL.md', type: 'blob', mode: '160000', size: 10 },
            { path: 'parent/SKILL.md', type: 'blob', mode: '100644', size: 10 },
            { path: 'parent/child/SKILL.md', type: 'blob', mode: '100644', size: 10 },
            { path: '.hidden/SKILL.md', type: 'blob', mode: '100644', size: 10 },
            { path: 'good/node_modules/SKILL.md', type: 'blob', mode: '100644', size: 10 },
          ],
        })
      }
      throw new Error(`unexpected upstream URL ${url}`)
    }
    const subdirApp = makeApp({}, { fetchImpl: subdirFetch })
    const subdirResponse = await subdirApp.app.request(treePath('owner=octo&repo=openhire&ref=trunk&path=skills'), {}, envFor(IP_A))
    expect(subdirResponse.status).toBe(200)
    const subdirPayload = await subdirResponse.json() as {
      kind: string
      owner: string
      repo: string
      ref: string
      dirPath: string
      totalFound: number
      truncated: boolean
      skills: Array<Record<string, unknown>>
    }
    expect(subdirPayload.kind).toBe('collection')
    expect(subdirPayload).toMatchObject({
      owner: 'octo', repo: 'openhire', ref: 'trunk', dirPath: 'skills', totalFound: 5, truncated: false,
    })
    expect(subdirPayload.skills.map(skill => skill.relDir)).toEqual(['big', 'good', 'large', 'many', 'parent'])
    expect(subdirPayload.skills.find(skill => skill.relDir === 'big')).toMatchObject({
      eligible: false, reason: 'skill_md_too_large',
    })
    expect(subdirPayload.skills.find(skill => skill.relDir === 'many')).toMatchObject({
      eligible: false, reason: 'too_many_files', fileCount: 61,
    })
    expect(subdirPayload.skills.find(skill => skill.relDir === 'large')).toMatchObject({
      eligible: false, reason: 'too_large', knownBytes: 600_010,
    })
    expect(subdirPayload.skills.find(skill => skill.relDir === 'parent')).toMatchObject({
      eligible: true,
      files: ['SKILL.md', 'child/SKILL.md'],
      skippedFiles: [],
    })
    expect(subdirPayload.skills.find(skill => skill.relDir === 'good')).toMatchObject({
      eligible: true,
      files: ['SKILL.md', 'scripts/run.py'],
      skippedFiles: ['huge.txt', 'preview.png'],
      knownBytes: 30,
    })
    expect(calls).toEqual([
      'https://api.github.com/repos/octo/openhire/contents/skills?ref=trunk',
      'https://api.github.com/repos/octo/openhire/git/trees/trunk%3Askills?recursive=1',
    ])

    const rootCalls: string[] = []
    const rootApp = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        rootCalls.push(url)
        if (url === 'https://api.github.com/repos/octo/repo/contents/?ref=main') {
          return json([{ name: 'skills', type: 'dir', size: 0 }, { name: '.github', type: 'dir', size: 0 }])
        }
        if (url === 'https://api.github.com/repos/octo/repo/git/trees/main?recursive=1') {
          return json({
            sha: 'tree-root',
            truncated: false,
            tree: [
              { path: 'skills/one/SKILL.md', type: 'blob', mode: '100644', size: 12 },
              { path: 'other/two/SKILL.md', type: 'blob', mode: '100755', size: 14 },
            ],
          })
        }
        throw new Error(`unexpected root URL ${url}`)
      },
    })
    const rootResponse = await rootApp.app.request(treePath('owner=octo&repo=repo&ref=main'), {}, envFor(IP_A))
    expect(rootResponse.status).toBe(200)
    expect(await rootResponse.json()).toMatchObject({
      kind: 'collection',
      dirPath: '',
      totalFound: 2,
      truncated: false,
      skills: [
        { relDir: 'other/two', eligible: true, files: ['SKILL.md'] },
        { relDir: 'skills/one', eligible: true, files: ['SKILL.md'] },
      ],
    })
    expect(rootCalls).toEqual([
      'https://api.github.com/repos/octo/repo/contents/?ref=main',
      'https://api.github.com/repos/octo/repo/git/trees/main?recursive=1',
    ])
  })

  it('truncates collections over 100 skills, maps 4 MiB git tree bodies and truncated empty trees to 422 limit_exceeded', async () => {
    const manySkills = Array.from({ length: 105 }, (_, index) => ({
      path: `s${String(index).padStart(3, '0')}/SKILL.md`, type: 'blob', mode: '100644', size: 10,
    }))
    const truncationApp = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        if (url.startsWith('https://api.github.com/repos/octo/repo/contents/')) {
          return json([{ name: 'skills', type: 'dir', size: 0 }])
        }
        if (url.startsWith('https://api.github.com/repos/octo/repo/git/trees/')) {
          return json({ sha: 't', truncated: false, tree: manySkills })
        }
        throw new Error(`unexpected ${url}`)
      },
    })
    const truncatedResponse = await truncationApp.app.request(treePath('owner=octo&repo=repo&ref=main'), {}, envFor(IP_A))
    expect(truncatedResponse.status).toBe(200)
    const truncatedPayload = await truncatedResponse.json() as {
      skills: Array<{ relDir: string }>
      totalFound: number
      truncated: boolean
    }
    expect(truncatedPayload.skills).toHaveLength(100)
    expect(truncatedPayload.totalFound).toBe(105)
    expect(truncatedPayload.truncated).toBe(true)

    const oversizedTreeApp = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        if (url.startsWith('https://api.github.com/repos/octo/repo/contents/')) {
          return json([{ name: 'skills', type: 'dir', size: 0 }])
        }
        if (url.startsWith('https://api.github.com/repos/octo/repo/git/trees/')) {
          return new Response(`{"tree":[${' '.repeat(4 * 1024 * 1024 + 16)}]}`)
        }
        throw new Error(`unexpected ${url}`)
      },
    })
    const oversizedResponse = await oversizedTreeApp.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(oversizedResponse.status).toBe(422)
    expect((await oversizedResponse.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')

    const truncatedEmptyApp = makeApp({}, {
      fetchImpl: async (input) => {
        const url = requestUrl(input)
        if (url.startsWith('https://api.github.com/repos/octo/repo/contents/')) {
          return json([{ name: 'skills', type: 'dir', size: 0 }])
        }
        return json({ sha: 't', truncated: true, tree: [{ path: 'README.md', type: 'blob', mode: '100644', size: 4 }] })
      },
    })
    const truncatedEmpty = await truncatedEmptyApp.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(truncatedEmpty.status).toBe(422)
    expect((await truncatedEmpty.json() as { error: { code: string } }).error.code).toBe('limit_exceeded')

    let noDirCalls = 0
    const noDirApp = makeApp({}, {
      fetchImpl: async () => {
        noDirCalls += 1
        return json([{ name: 'README.md', type: 'file', size: 3 }, { name: '.github', type: 'dir', size: 0 }])
      },
    })
    const noDir = await noDirApp.app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(noDir.status).toBe(422)
    expect((await noDir.json() as { error: { code: string } }).error.code).toBe('missing_skill_md')
    expect(noDirCalls).toBe(1)
  })

  it('caches only successful responses in the canonical cache key and never charges fresh cache hits to IP RPM', async () => {
    const clock = 1_700_000_000_000
    const cache = new TestSkillTreeCache()
    const upstreamUrls: string[] = []
    const { app } = makeApp({ SKILL_TREE_RPM: '1' }, {
      now: () => clock,
      skillTreeCache: cache,
      fetchImpl: async (input) => {
        upstreamUrls.push(requestUrl(input))
        return json([{ name: 'SKILL.md', type: 'file', size: 3 }], 200, { etag: '"etag-1"' })
      },
    })
    const first = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
    expect(first.status).toBe(200)
    expect(upstreamUrls).toHaveLength(1)
    expect(cache.putCalls).toHaveLength(1)
    const storedResponse = cache.putCalls[0]!.response
    expect(storedResponse.headers.get('cache-control')).toBe('public, max-age=3600')
    const envelope = await storedResponse.json() as {
      freshUntil: number
      rootEtag?: string
      payload: { files: string[]; skippedFiles: string[]; ref: string }
    }
    expect(envelope.freshUntil).toBe(clock + 60_000)
    expect(envelope.rootEtag).toBe('"etag-1"')
    expect(envelope.payload).toEqual({
      owner: 'octo', repo: 'repo', ref: 'HEAD', dirPath: '', files: ['SKILL.md'], skippedFiles: [],
    })
    expect(JSON.stringify(envelope.payload)).not.toContain('download_url')

    const second = await app.request(treePath('owner=octo&repo=repo&foo=bar'), {}, envFor(IP_A))
    expect(second.status).toBe(200)
    expect(second.headers.get('cache-control')).toBe('public, max-age=60')
    expect(await second.json()).toEqual(envelope.payload)
    expect(upstreamUrls).toHaveLength(1)
    expect(cache.matchCalls[0]).toBe(cache.matchCalls[1])
    expect(cache.matchCalls[0]).toBe('http://localhost/__cache/skill-tree/v3?owner=octo&repo=repo')
    expect(cache.matchCalls[0]).not.toContain('foo=bar')
    expect(cache.putCalls).toHaveLength(1)
  })

  it('never caches 404, 422, 429, or 502 failures', async () => {
    const cases: Array<{ status: number; fetchImpl: typeof fetch }> = [
      { status: 404, fetchImpl: async () => new Response('not found', { status: 404 }) },
      { status: 422, fetchImpl: async () => json([{ name: 'README.md', type: 'file', size: 3 }]) },
      { status: 429, fetchImpl: async () => new Response('limited', { status: 429 }) },
      { status: 502, fetchImpl: async () => new Response('upstream failed', { status: 500 }) },
    ]
    for (const entry of cases) {
      const cache = new TestSkillTreeCache()
      const { app } = makeApp({}, { fetchImpl: entry.fetchImpl, skillTreeCache: cache })
      const response = await app.request(treePath('owner=octo&repo=repo'), {}, envFor(IP_A))
      expect(response.status, String(entry.status)).toBe(entry.status)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(cache.putCalls, String(entry.status)).toHaveLength(0)
    }
  })

  it('serves fresh cache hits for 60s and revalidates stale entries with a single If-None-Match 304 without subdirectory requests', async () => {
    const clockStart = 1_700_000_000_000
    let clock = clockStart
    const cache = new TestSkillTreeCache()
    const calls: Array<{ url: string; headers: Headers }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers })
      if (url === 'https://api.github.com/repos/octo/repo/contents/skills/demo?ref=main') {
        if (headers.get('if-none-match') === '"etag-1"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-1"' } })
        }
        return json([
          { name: 'SKILL.md', type: 'file', size: 20, url: 'https://api.github.com/x?ref=main' },
          { name: 'templates', type: 'dir', size: 0 },
        ], 200, { etag: '"etag-1"' })
      }
      if (url === 'https://api.github.com/repos/octo/repo/contents/skills/demo/templates?ref=main') {
        return json([{ name: 'out.j2', type: 'file', size: 10 }])
      }
      throw new Error(`unexpected upstream ${url}`)
    }
    const configured = makeApp({}, { now: () => clock, skillTreeCache: cache, fetchImpl })
    const query = 'owner=octo&repo=repo&ref=main&path=skills%2Fdemo'
    const first = await configured.app.request(treePath(query), {}, envFor(IP_A))
    expect(first.status).toBe(200)
    const firstBody = await first.json()
    expect(firstBody).toMatchObject({ files: ['SKILL.md', 'templates/out.j2'], ref: 'main' })
    expect(calls).toHaveLength(2)
    expect(cache.putCalls).toHaveLength(1)

    clock = clockStart + 30_000
    const fresh = await configured.app.request(treePath(`${query}&x=1`), {}, envFor(IP_A))
    expect(fresh.status).toBe(200)
    expect(await fresh.json()).toEqual(firstBody)
    expect(calls).toHaveLength(2)

    clock = clockStart + 61_000
    const revalidated = await configured.app.request(treePath(query), {}, envFor(IP_A))
    expect(revalidated.status).toBe(200)
    expect(await revalidated.json()).toEqual(firstBody)
    expect(calls).toHaveLength(3)
    expect(calls[2]?.url).toBe('https://api.github.com/repos/octo/repo/contents/skills/demo?ref=main')
    expect(calls[2]?.headers.get('if-none-match')).toBe('"etag-1"')
    expect(cache.putCalls).toHaveLength(2)
    const updatedEnvelope = await cache.putCalls[1]!.response.json() as { freshUntil: number; rootEtag?: string }
    expect(updatedEnvelope.freshUntil).toBe(clock + 60_000)
    expect(updatedEnvelope.rootEtag).toBe('"etag-1"')

    clock += 30_000
    const freshAgain = await configured.app.request(treePath(query), {}, envFor(IP_A))
    expect(freshAgain.status).toBe(200)
    expect(calls).toHaveLength(3)
  })

  it('reuses a stale 200 response with a new ETag, and surfaces stale 404 instead of returning old payload', async () => {
    const clockStart = 1_700_000_000_000
    let clock = clockStart
    const cache = new TestSkillTreeCache()
    const calls: Array<{ url: string; headers: Headers }> = []
    let mode: 'old' | 'new' | 'missing' = 'old'
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers })
      if (mode === 'missing') return new Response('missing', { status: 404 })
      if (mode === 'new') {
        return json([
          { name: 'SKILL.md', type: 'file', size: 20 },
          { name: 'new.py', type: 'file', size: 5 },
        ], 200, { etag: '"etag-2"' })
      }
      return json([
        { name: 'SKILL.md', type: 'file', size: 20 },
        { name: 'old.py', type: 'file', size: 5 },
      ], 200, { etag: '"etag-1"' })
    }
    const { app } = makeApp({}, { now: () => clock, skillTreeCache: cache, fetchImpl })
    const query = 'owner=octo&repo=repo'
    const first = await app.request(treePath(query), {}, envFor(IP_A))
    expect(await first.json()).toMatchObject({ files: ['SKILL.md', 'old.py'] })
    expect(calls).toHaveLength(1)

    clock += 61_000
    mode = 'new'
    const second = await app.request(treePath(query), {}, envFor(IP_A))
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ files: ['SKILL.md', 'new.py'] })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.headers.get('if-none-match')).toBe('"etag-1"')
    const updatedEnvelope = await cache.putCalls[1]!.response.json() as { rootEtag?: string; freshUntil: number }
    expect(updatedEnvelope.rootEtag).toBe('"etag-2"')
    expect(updatedEnvelope.freshUntil).toBe(clock + 60_000)

    clock += 30_000
    const cachedNew = await app.request(treePath(query), {}, envFor(IP_A))
    expect(await cachedNew.json()).toMatchObject({ files: ['SKILL.md', 'new.py'] })
    expect(calls).toHaveLength(2)

    clock += 31_000
    mode = 'missing'
    const staleMissing = await app.request(treePath(query), {}, envFor(IP_A))
    expect(staleMissing.status).toBe(404)
    expect((await staleMissing.json() as { error: { code: string } }).error.code).toBe('not_found')
    expect(staleMissing.headers.get('cache-control')).toBe('no-store')
    expect(cache.putCalls).toHaveLength(2)
  })

  it('omits both Authorization and If-None-Match on the anonymous retry after a stale 401', async () => {
    const clockStart = 1_700_000_000_000
    let clock = clockStart
    const cache = new TestSkillTreeCache()
    const headersSeen: Headers[] = []
    let phase = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl: typeof fetch = async (_input, init) => {
      headersSeen.push(new Headers(init?.headers))
      phase += 1
      if (phase === 1) {
        return json([{ name: 'SKILL.md', type: 'file', size: 20 }], 200, { etag: '"etag-1"' })
      }
      if (phase === 2) return new Response('unauthorized', { status: 401 })
      return json([{ name: 'SKILL.md', type: 'file', size: 20 }, { name: 'v2.py', type: 'file', size: 4 }], 200, { etag: '"etag-2"' })
    }
    try {
      const { app } = makeApp({ GITHUB_TOKEN: 'ghp_stale_secret' }, {
        now: () => clock, skillTreeCache: cache, fetchImpl,
      })
      const query = 'owner=octo&repo=repo'
      expect((await app.request(treePath(query), {}, envFor(IP_A))).status).toBe(200)
      expect(headersSeen[0]?.get('authorization')).toBe('Bearer ghp_stale_secret')
      clock += 61_000
      const stale = await app.request(treePath(query), {}, envFor(IP_A))
      expect(stale.status).toBe(200)
      expect(await stale.json()).toMatchObject({ files: ['SKILL.md', 'v2.py'] })
      expect(headersSeen[1]?.get('authorization')).toBe('Bearer ghp_stale_secret')
      expect(headersSeen[1]?.get('if-none-match')).toBe('"etag-1"')
      expect(headersSeen[2]?.get('authorization')).toBeNull()
      expect(headersSeen[2]?.get('if-none-match')).toBeNull()
      expect(JSON.stringify(warn.mock.calls)).not.toContain('ghp_stale_secret')
    } finally {
      warn.mockRestore()
    }
  })

  it('routes Cloudflare GET /_skill/tree through the gateway with security headers, edge cache adapter, and waitUntil', async () => {
    const cfBaseEnv = {
      UPSTREAM_MODE: 'mock',
      QUOTA_HMAC_SECRET: 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
    }
    let assetCalls = 0
    const env = {
      ...cfBaseEnv,
      ASSETS: { fetch: async () => { assetCalls += 1; return new Response('asset') } },
      QUOTA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ result: 0 }) }) },
    } as unknown as CfEnv
    const bad = await handleCloudflareRequest(
      new Request('https://miuagent.com/_skill/tree?owner=..&repo=repo'),
      env,
    )
    expect(bad.status).toBe(400)
    expect(assetCalls).toBe(0)
    expect(bad.headers.get('x-content-type-options')).toBe('nosniff')
    expect(bad.headers.get('referrer-policy')).toBe('no-referrer')
    expect(bad.headers.get('x-frame-options')).toBe('DENY')

    const originalFetch = globalThis.fetch
    const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
    const cacheStore = new Map<string, Response>()
    const fakeCache = {
      async match(request: Request): Promise<Response | undefined> {
        return cacheStore.get(request.url)?.clone()
      },
      async put(request: Request, response: Response): Promise<void> {
        cacheStore.set(request.url, response.clone())
      },
    }
    let upstreamCalls = 0
    try {
      Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: { default: fakeCache } })
      globalThis.fetch = (async () => {
        upstreamCalls += 1
        return json([{ name: 'SKILL.md', type: 'file', size: 20 }])
      }) as typeof fetch
      const scheduled: Promise<unknown>[] = []
      const request = (): Request => new Request('https://miuagent.com/_skill/tree?owner=octo&repo=repo', {
        headers: { 'cf-connecting-ip': IP_B },
      })
      const response = await handleCloudflareRequest(request(), env, {
        waitUntil(promise: Promise<unknown>) { scheduled.push(promise) },
      })
      await Promise.all(scheduled)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(response.headers.get('cache-control')).toBe('public, max-age=60')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(assetCalls).toBe(0)
      expect(upstreamCalls).toBe(1)
      expect(cacheStore.size).toBe(1)
      expect([...cacheStore.keys()][0]).toBe('https://miuagent.com/__cache/skill-tree/v3?owner=octo&repo=repo')
      const cached = await handleCloudflareRequest(request(), env)
      expect(cached.status).toBe(200)
      expect(await cached.json()).toMatchObject({ files: ['SKILL.md'] })
      expect(upstreamCalls).toBe(1)
      expect(assetCalls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      if (originalCaches === undefined) delete (globalThis as { caches?: unknown }).caches
      else Object.defineProperty(globalThis, 'caches', originalCaches)
    }
  })
})
