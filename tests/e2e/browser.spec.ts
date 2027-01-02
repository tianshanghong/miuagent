import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { chromium, expect, test, type BrowserContext, type Page, type Route } from '@playwright/test'
import { PDFJS_INTEGRITY, PYODIDE_FONT_FILES, PYODIDE_INTEGRITY, PYODIDE_WHEELS_INTEGRITY, VFS_INTEGRITY, WASM_INTEGRITY } from '../../src/generated/vfs-integrity.ts'
import { buildMcpStarterPrompt, buildSkillCollectionStarterPrompt, buildSkillDraftPrompt, buildSkillStarterPrompt } from '../../src/shared/mcp-launch.ts'

const BASE_URL = process.env.E2E_PORT === undefined
  ? 'http://127.0.0.1:8791'
  : `http://127.0.0.1:${process.env.E2E_PORT}`
const APP_URL = `${BASE_URL}/app`
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const DEFAULT_WORKSPACE = '/dsh/workspace/deepseek-harness/default-workspace'
const HELLO_VFS = `${DEFAULT_WORKSPACE}/hello.txt`
const HELLO_OPFS = 'workspace/deepseek-harness/default-workspace/hello.txt'

test.describe.configure({ mode: 'serial' })

let context: BrowserContext
let page: Page
const pageErrors: string[] = []
const wasmRequests: Array<{ url: string; status?: number; cacheControl?: string | null }> = []
const pyodideRequests: Array<{ url: string; status?: number; cacheControl?: string | null }> = []
const externalRequests: string[] = []
const openInAppAppsFailures: string[] = []

async function assertPyodideUntouched(target: Page): Promise<void> {
  expect(pyodideRequests).toHaveLength(0)
  await expect(target.locator('iframe[sandbox]')).toHaveCount(0)
}

async function dismissPreviewIfPresent(target: Page, timeoutMs: number): Promise<void> {
  const continueButton = target.getByRole('button', { name: 'Continue' })
  await continueButton.waitFor({ timeout: timeoutMs }).catch(() => {})
  if (await continueButton.isVisible().catch(() => false)) {
    await continueButton.click()
    await target.waitForTimeout(300)
  }
}

async function bootAutoWorkspace(target: Page): Promise<void> {
  await target.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  await dismissPreviewIfPresent(target, 60_000)
  const composer = target.locator('[data-composer-input="true"]')
  await expect(composer).toBeVisible({ timeout: 60_000 })
  await expect(target.getByText('Unable to create default workspace')).toHaveCount(0)
}

async function bootAfterReload(target: Page): Promise<void> {
  await target.reload({ waitUntil: 'domcontentloaded' })
  await dismissPreviewIfPresent(target, 5_000)
  await expect(target.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
}

async function sendMessage(target: Page, text: string): Promise<void> {
  const composer = target.locator('[data-composer-input="true"]')
  await composer.click()
  await composer.fill(text)
  const send = target.getByRole('button', { name: 'Send message' })
  await expect(send).toBeEnabled({ timeout: 15_000 })
  await target.waitForTimeout(150)
  await send.click()
}

async function runPythonSource(target: Page, source: string, expected?: string | RegExp): Promise<string> {
  const encoded = Buffer.from(source, 'utf8').toString('base64')
  const results = target.getByText('Bash result:', { exact: false })
  const before = await results.count()
  await sendMessage(target, `run bash: echo ${encoded} | base64 -d > /dsh/tmp/e2e_step.py; python3 /dsh/tmp/e2e_step.py`)
  await expect.poll(() => results.count(), { timeout: 120_000 }).toBeGreaterThan(before)
  const reply = results.last()
  if (expected !== undefined) await expect(reply).toContainText(expected, { timeout: 120_000 })
  return await reply.innerText()
}

function buildMinimalTwoPagePdf(): Uint8Array {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  let length = 0
  const add = (text: string): void => {
    const bytes = encoder.encode(text)
    chunks.push(bytes)
    length += bytes.byteLength
  }
  add('%PDF-1.4\n')
  const offsets: number[] = [0]
  const object = (id: number, body: string): void => {
    offsets[id] = length
    add(`${String(id)} 0 obj\n${body}\nendobj\n`)
  }
  object(1, '<< /Type /Catalog /Pages 2 0 R >>')
  object(2, '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>')
  object(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>')
  object(4, '<< /Length 37 >>\nstream\nBT /F1 18 Tf 40 100 Td (Page 1) Tj ET\nendstream')
  object(5, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>')
  object(6, '<< /Length 37 >>\nstream\nBT /F1 18 Tf 40 100 Td (Page 2) Tj ET\nendstream')
  object(7, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const xrefOffset = length
  add(`xref\n0 8\n0000000000 65535 f \n`)
  for (let id = 1; id <= 7; id++) add(`${String(offsets[id] as number).padStart(10, '0')} 00000 n \n`)
  add(`trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`)
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function readOpfs(target: Page): Promise<Array<{ path: string; size: number; text: string; bytes: number[] }>> {
  return await target.evaluate(async () => {
    const readOnce = async (): Promise<Array<{ path: string; size: number; text: string; bytes: number[] }>> => {
      const out: Array<{ path: string; size: number; text: string; bytes: number[] }> = []
      const walk = async (directory: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
        for await (const [name, handle] of (directory as unknown as {
          entries(): AsyncIterableIterator<[string, FileSystemHandle]>
        }).entries()) {
          const path = prefix === '' ? name : `${prefix}/${name}`
          if (handle.kind === 'directory') {
            await walk(handle as FileSystemDirectoryHandle, path)
          } else {
            const file = await (handle as FileSystemFileHandle).getFile()
            const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
            let text = ''
            try { text = await file.text() } catch { text = '' }
            out.push({ path, size: file.size, text, bytes })
          }
        }
      }
      await walk(await navigator.storage.getDirectory(), '')
      return out
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await readOnce()
      } catch (error) {
        const name = error !== null && typeof error === 'object' && 'name' in error
          ? String((error as { name?: unknown }).name)
          : ''
        if (attempt < 5 && (name === 'NotFoundError' || name === 'NotReadableError')) {
          await new Promise(resolvePromise => setTimeout(resolvePromise, 30))
          continue
        }
        throw error
      }
    }
  })
}

async function readLocalDisk(target: Page, relPath: string): Promise<{ text: string; bytes: number[] }> {
  return await target.evaluate(async ({ relPath }) => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('__e2e_local_disk__', { create: true })
    const segments = relPath.split('/')
    const name = segments.pop() as string
    let current = dir
    for (const segment of segments) current = await current.getDirectoryHandle(segment, { create: true })
    const handle = await current.getFileHandle(name)
    const file = await handle.getFile()
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
    return { text: new TextDecoder().decode(new Uint8Array(bytes)), bytes }
  }, { relPath })
}

async function writeLocalDisk(target: Page, relPath: string, content: string | number[]): Promise<void> {
  await target.evaluate(async ({ relPath, content }) => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('__e2e_local_disk__', { create: true })
    const segments = relPath.split('/')
    const name = segments.pop() as string
    let current = dir
    for (const segment of segments) current = await current.getDirectoryHandle(segment, { create: true })
    const handle = await current.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    const data = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
    await writable.write(data)
    await writable.close()
  }, { relPath, content })
}

async function readVault(target: Page): Promise<Record<string, unknown>> {
  return await target.evaluate(async () => {
    return await new Promise<Record<string, unknown>>((resolvePromise) => {
      const request = indexedDB.open('dsh-browser-vault')
      request.onerror = () => resolvePromise({})
      request.onsuccess = () => {
        const database = request.result
        const transaction = database.transaction('kv', 'readonly')
        const store = transaction.objectStore('kv')
        const all: Record<string, unknown> = {}
        const cursor = store.openCursor()
        cursor.onsuccess = () => {
          const current = cursor.result
          if (current !== null) {
            all[String(current.key)] = current.value
            current.continue()
          } else {
            resolvePromise(all)
          }
        }
        cursor.onerror = () => resolvePromise({})
      }
    })
  })
}

function parseBackupTarEntries(tar: Uint8Array): Array<{ name: string; directory: boolean; bytes: Uint8Array }> {
  const decoder = new TextDecoder()
  const entries: Array<{ name: string; directory: boolean; bytes: Uint8Array }> = []
  let offset = 0
  const readField = (header: Uint8Array, start: number, length: number): string => {
    let end = start
    while (end < start + length && header[end] !== 0) end += 1
    return decoder.decode(header.subarray(start, end))
  }
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const short = readField(header, 0, 100)
    const prefix = readField(header, 345, 155)
    const name = prefix === '' ? short : `${prefix}/${short}`
    const sizeText = readField(header, 124, 12).trim()
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8)
    const directory = header[156] === 0x35 || name.endsWith('/')
    const dataStart = offset + 512
    entries.push({ name, directory, bytes: tar.subarray(dataStart, dataStart + size) })
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

function sessionIdFromOpfs(files: Array<{ path: string }>): string {
  for (const file of files) {
    const match = /\/sessions\/[^/]+\/(session-[^/]+)\/session\.v4\.jsonl$/.exec(file.path)
    if (match?.[1] !== undefined) return match[1]
  }
  throw new Error('session log not found in OPFS')
}

interface MockMcpRequest {
  method: string
  path: string
  auth: string | undefined
  cookie: string | undefined
  origin: string | undefined
  rpc: string | undefined
}

interface MockMcpServer {
  readonly url: string
  readonly requests: MockMcpRequest[]
  close(): Promise<void>
}

async function startMockMcpServer(options: {
  cors: boolean; token: string; sseToolsCall?: boolean; sseInitialize?: boolean; sameOriginRedirect?: boolean
}): Promise<MockMcpServer> {
  const requests: MockMcpRequest[] = []
  const corsHeaders: Record<string, string> = options.cors
    ? {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id',
      'access-control-expose-headers': 'mcp-session-id',
    }
    : {}
  const json = (res: ServerResponse, status: number, payload: unknown, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...corsHeaders, 'content-type': 'application/json', ...extra })
    res.end(JSON.stringify(payload))
  }
  const sse = (res: ServerResponse, payload: unknown, extra: Record<string, string> = {}): void => {
    res.writeHead(200, {
      ...corsHeaders,
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...extra,
    })
    res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => {
      let parsed: { id?: unknown; method?: string; params?: Record<string, unknown> } = {}
      try { parsed = JSON.parse(body) as typeof parsed } catch { parsed = {} }
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
      const cookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
      requests.push({ method: req.method ?? 'GET', path: req.url ?? '/', auth, cookie, origin, rpc: parsed.method })
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders)
        res.end()
        return
      }
      if (options.sameOriginRedirect === true && req.url === '/mcp') {
        res.writeHead(307, { ...corsHeaders, location: '/mcp/' })
        res.end()
        return
      }
      if (auth !== `Bearer ${options.token}`) {
        json(res, 401, { jsonrpc: '2.0', id: parsed.id ?? null, error: { code: -32001, message: 'Unauthorized' } })
        return
      }
      if (req.method === 'GET') {
        res.writeHead(405, { ...corsHeaders, 'content-type': 'text/plain' })
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204, corsHeaders)
        res.end()
        return
      }
      const method = parsed.method
      if (method === 'initialize') {
        const requested = parsed.params?.protocolVersion
        const protocolVersion = typeof requested === 'string' ? requested : '2025-06-18'
        const payload = {
          jsonrpc: '2.0', id: parsed.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-mcp', version: '1.0.0' },
          },
        }
        if (options.sseInitialize === true) sse(res, payload, { 'mcp-session-id': 'mock-session-1' })
        else json(res, 200, payload, { 'mcp-session-id': 'mock-session-1' })
        return
      }
      if (method === 'tools/list') {
        const payload = {
          jsonrpc: '2.0', id: parsed.id,
          result: {
            tools: [{
              name: 'echo', description: 'Echo text',
              inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
            }],
          },
        }
        if (options.sseInitialize === true) sse(res, payload, { 'mcp-session-id': 'mock-session-1' })
        else json(res, 200, payload, { 'mcp-session-id': 'mock-session-1' })
        return
      }
      if (method === 'tools/call') {
        const args = (parsed.params?.arguments ?? {}) as { message?: unknown }
        const payload = {
          jsonrpc: '2.0', id: parsed.id,
          result: { content: [{ type: 'text', text: `MCP echo: ${String(args.message ?? '')}` }] },
        }
        if (options.sseToolsCall === true) {
          const event = `event: message\ndata: ${JSON.stringify(payload)}\n\n`
          res.writeHead(200, {
            ...corsHeaders,
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            'mcp-session-id': 'mock-session-1',
          })
          const split = Math.max(1, Math.floor(event.length / 2))
          res.write(event.slice(0, split))
          setTimeout(() => { res.write(event.slice(split)); res.end() }, 10)
          return
        }
        json(res, 200, payload, { 'mcp-session-id': 'mock-session-1' })
        return
      }
      if (parsed.id !== undefined) {
        json(res, 200, { jsonrpc: '2.0', id: parsed.id, result: {} }, { 'mcp-session-id': 'mock-session-1' })
        return
      }
      res.writeHead(202, { ...corsHeaders, 'mcp-session-id': 'mock-session-1' })
      res.end()
    })
  })
  await new Promise<void>(resolvePromise => { server.listen(0, '127.0.0.1', resolvePromise) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock MCP server did not bind a TCP port')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>(resolvePromise => { server.close(() => resolvePromise()) })
    },
  }
}

interface MockOAuthMcpPair {
  readonly resourceUrl: string
  readonly authorizationServerOrigin: string
  readonly localResourceUrl: string
  readonly localAuthorizationServerOrigin: string
  readonly counts: {
    register: number
    authorize: number
    token: number
    refresh: number
    revoke: number
    resource: number
    resourceUnauthorized: number
  }
  readonly issuedAccessTokens: string[]
  readonly issuedRefreshTokens: string[]
  readonly resourceRequests: Array<{ rpc?: string; auth?: string }>
  expireAccessToken(): void
  close(): Promise<void>
}

async function startMockOAuthMcpPair(options: { readonly publicResourceUrl?: string; readonly publicAuthorizationServerOrigin?: string; readonly authorizeGate?: Promise<void> } = {}): Promise<MockOAuthMcpPair> {
  let authorizationServerOrigin = ''
  let resourceOrigin = ''
  let resourceUrl = ''
  let advertisedAuthorizationServerOrigin = ''
  let advertisedResourceUrl = ''
  let currentAccess = ''
  let currentRefresh = ''
  let accessValid = false
  let refreshValid = false
  let tokenSeq = 0
  const counts = { register: 0, authorize: 0, token: 0, refresh: 0, revoke: 0, resource: 0, resourceUnauthorized: 0 }
  const issuedAccessTokens: string[] = []
  const issuedRefreshTokens: string[] = []
  const resourceRequests: Array<{ rpc?: string; auth?: string }> = []
  const registeredClientIds = new Set<string>()
  const codes = new Map<string, {
    clientId: string
    redirectUri: string
    state: string
    codeChallenge: string
    used: boolean
  }>()
  const corsHeaders: Record<string, string> = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id',
    'access-control-expose-headers': 'mcp-session-id, www-authenticate',
  }
  const readBody = (req: IncomingMessage): Promise<string> => new Promise(resolvePromise => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => resolvePromise(body))
  })
  const json = (res: ServerResponse, status: number, payload: unknown, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...corsHeaders, 'content-type': 'application/json', ...extra })
    res.end(JSON.stringify(payload))
  }
  const issueTokens = (): Record<string, unknown> => {
    tokenSeq += 1
    currentAccess = `mock-access-token-${String(tokenSeq)}`
    currentRefresh = `mock-refresh-token-${String(tokenSeq)}`
    accessValid = true
    refreshValid = true
    issuedAccessTokens.push(currentAccess)
    issuedRefreshTokens.push(currentRefresh)
    return {
      access_token: currentAccess,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: currentRefresh,
      scope: 'mcp',
    }
  }

  const asServer = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', advertisedAuthorizationServerOrigin || 'http://127.0.0.1')
        if (req.method === 'OPTIONS') {
          res.writeHead(204, corsHeaders)
          res.end()
          return
        }
        if (req.method === 'GET' && (url.pathname === '/.well-known/oauth-protected-resource'
          || url.pathname.endsWith('/.well-known/oauth-protected-resource'))) {
          json(res, 200, {
            resource: advertisedResourceUrl,
            authorization_servers: [advertisedAuthorizationServerOrigin],
            scopes_supported: ['mcp'],
            bearer_methods_supported: ['header'],
          })
          return
        }
        if (req.method === 'GET' && (url.pathname === '/.well-known/oauth-authorization-server'
          || url.pathname === '/.well-known/openid-configuration'
          || url.pathname.endsWith('/.well-known/oauth-authorization-server')
          || url.pathname.endsWith('/.well-known/openid-configuration'))) {
          json(res, 200, {
            issuer: advertisedAuthorizationServerOrigin,
            authorization_endpoint: `${advertisedAuthorizationServerOrigin}/authorize`,
            token_endpoint: `${advertisedAuthorizationServerOrigin}/token`,
            registration_endpoint: `${advertisedAuthorizationServerOrigin}/register`,
            revocation_endpoint: `${advertisedAuthorizationServerOrigin}/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            scopes_supported: ['mcp'],
            authorization_response_iss_parameter_supported: true,
          })
          return
        }
        if (req.method === 'POST' && url.pathname === '/register') {
          counts.register += 1
          const body = JSON.parse(await readBody(req)) as Record<string, unknown>
          const clientId = `mock-oauth-client-${String(counts.register)}`
          registeredClientIds.add(clientId)
          json(res, 201, {
            ...body,
            client_id: clientId,
            client_id_issued_at: Math.floor(Date.now() / 1000),
          })
          return
        }
        if (req.method === 'GET' && url.pathname === '/authorize') {
          counts.authorize += 1
          if (options.authorizeGate !== undefined) await options.authorizeGate
          const clientId = url.searchParams.get('client_id') ?? ''
          const redirectUri = url.searchParams.get('redirect_uri') ?? ''
          const state = url.searchParams.get('state') ?? ''
          const codeChallenge = url.searchParams.get('code_challenge') ?? ''
          const method = url.searchParams.get('code_challenge_method') ?? ''
          if (!registeredClientIds.has(clientId) || state === '' || codeChallenge === ''
            || method !== 'S256' || !redirectUri.startsWith(`${BASE_URL}/mcp/oauth/callback/`)) {
            json(res, 400, { error: 'invalid_request' })
            return
          }
          const code = `mock-auth-code-${String(counts.authorize)}`
          codes.set(code, { clientId, redirectUri, state, codeChallenge, used: false })
          const location = new URL(redirectUri)
          location.searchParams.set('code', code)
          location.searchParams.set('state', state)
          location.searchParams.set('iss', advertisedAuthorizationServerOrigin)
          res.writeHead(302, { ...corsHeaders, location: location.href })
          res.end()
          return
        }
        if (req.method === 'POST' && url.pathname === '/token') {
          const params = new URLSearchParams(await readBody(req))
          const grantType = params.get('grant_type')
          if (grantType === 'authorization_code') {
            counts.token += 1
            const code = params.get('code') ?? ''
            const entry = codes.get(code)
            const verifier = params.get('code_verifier') ?? ''
            const challenge = createHash('sha256').update(verifier).digest('base64url')
            if (entry === undefined || entry.used || entry.clientId !== params.get('client_id')
              || entry.redirectUri !== params.get('redirect_uri') || challenge !== entry.codeChallenge) {
              json(res, 400, { error: 'invalid_grant' })
              return
            }
            entry.used = true
            json(res, 200, issueTokens())
            return
          }
          if (grantType === 'refresh_token') {
            counts.token += 1
            counts.refresh += 1
            const refresh = params.get('refresh_token') ?? ''
            if (!refreshValid || refresh !== currentRefresh) {
              json(res, 400, { error: 'invalid_grant' })
              return
            }
            json(res, 200, issueTokens())
            return
          }
          json(res, 400, { error: 'unsupported_grant_type' })
          return
        }
        if (req.method === 'POST' && url.pathname === '/revoke') {
          counts.revoke += 1
          await readBody(req)
          json(res, 200, {})
          return
        }
        json(res, 404, { error: 'not_found' })
      } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    })()
  })
  await new Promise<void>(resolvePromise => { asServer.listen(0, '127.0.0.1', resolvePromise) })
  const asAddress = asServer.address()
  if (asAddress === null || typeof asAddress === 'string') throw new Error('mock OAuth AS did not bind a TCP port')
  authorizationServerOrigin = `http://127.0.0.1:${String(asAddress.port)}`
  advertisedAuthorizationServerOrigin = options.publicAuthorizationServerOrigin ?? authorizationServerOrigin

  const rsServer = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, corsHeaders)
          res.end()
          return
        }
        counts.resource += 1
        const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
        const body = await readBody(req)
        let parsed: { id?: unknown; method?: string; params?: Record<string, unknown> } = {}
        try { parsed = JSON.parse(body) as typeof parsed } catch { parsed = {} }
        resourceRequests.push({ rpc: parsed.method, auth })
        if (auth !== `Bearer ${currentAccess}` || !accessValid) {
          counts.resourceUnauthorized += 1
          json(res, 401, { jsonrpc: '2.0', id: parsed.id ?? null, error: { code: -32001, message: 'Unauthorized' } }, {
            'www-authenticate': `Bearer resource_metadata="${advertisedAuthorizationServerOrigin}/.well-known/oauth-protected-resource"`,
          })
          return
        }
        if (req.method === 'GET') {
          res.writeHead(405, { ...corsHeaders, 'content-type': 'text/plain' })
          res.end()
          return
        }
        if (req.method === 'DELETE') {
          res.writeHead(204, corsHeaders)
          res.end()
          return
        }
        const method = parsed.method
        if (method === 'initialize') {
          const requested = parsed.params?.protocolVersion
          const protocolVersion = typeof requested === 'string' ? requested : '2025-06-18'
          json(res, 200, {
            jsonrpc: '2.0', id: parsed.id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
            },
          }, { 'mcp-session-id': 'mock-oauth-session-1' })
          return
        }
        if (method === 'tools/list') {
          json(res, 200, {
            jsonrpc: '2.0', id: parsed.id,
            result: {
              tools: [{
                name: 'echo', description: 'Echo text',
                inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
              }],
            },
          }, { 'mcp-session-id': 'mock-oauth-session-1' })
          return
        }
        if (method === 'tools/call') {
          const args = (parsed.params?.arguments ?? {}) as { message?: unknown }
          json(res, 200, {
            jsonrpc: '2.0', id: parsed.id,
            result: { content: [{ type: 'text', text: `MCP echo: ${String(args.message ?? '')}` }] },
          }, { 'mcp-session-id': 'mock-oauth-session-1' })
          return
        }
        if (parsed.id !== undefined) {
          json(res, 200, { jsonrpc: '2.0', id: parsed.id, result: {} }, { 'mcp-session-id': 'mock-oauth-session-1' })
          return
        }
        res.writeHead(202, { ...corsHeaders, 'mcp-session-id': 'mock-oauth-session-1' })
        res.end()
      } catch (error) {
        json(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
      }
    })()
  })
  await new Promise<void>(resolvePromise => { rsServer.listen(0, '127.0.0.1', resolvePromise) })
  const rsAddress = rsServer.address()
  if (rsAddress === null || typeof rsAddress === 'string') throw new Error('mock OAuth resource server did not bind a TCP port')
  resourceOrigin = `http://127.0.0.1:${String(rsAddress.port)}`
  resourceUrl = `${resourceOrigin}/mcp`
  advertisedResourceUrl = options.publicResourceUrl ?? resourceUrl
  return {
    resourceUrl: advertisedResourceUrl,
    authorizationServerOrigin: advertisedAuthorizationServerOrigin,
    localResourceUrl: resourceUrl,
    localAuthorizationServerOrigin: authorizationServerOrigin,
    counts,
    issuedAccessTokens,
    issuedRefreshTokens,
    resourceRequests,
    expireAccessToken() { accessValid = false },
    close: async () => {
      asServer.closeAllConnections?.()
      rsServer.closeAllConnections?.()
      await new Promise<void>(resolvePromise => { asServer.close(() => resolvePromise()) })
      await new Promise<void>(resolvePromise => { rsServer.close(() => resolvePromise()) })
    },
  }
}

async function forwardRouteToLocal(route: Route, localBase: string): Promise<void> {
  const request = route.request()
  const source = new URL(request.url())
  const target = new URL(localBase)
  target.pathname = source.pathname
  target.search = source.search
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers())) {
    if (name === 'host' || name === 'content-length' || name === 'connection' || name === 'accept-encoding') continue
    headers[name] = value
  }
  const postData = request.postData()
  const response = await fetch(target.href, {
    method: request.method(),
    headers,
    ...(postData === null ? {} : { body: postData }),
    redirect: 'manual',
  })
  const responseHeaders: Record<string, string> = {}
  response.headers.forEach((value, key) => { responseHeaders[key] = value })
  const body = response.status === 204 || response.status === 304
    ? undefined
    : Buffer.from(await response.arrayBuffer())
  await route.fulfill({
    status: response.status,
    headers: responseHeaders,
    ...(body === undefined ? {} : { body }),
  })
}

async function addOAuthMcpServerViaUi(target: Page, name: string, url: string): Promise<void> {
  await openConnectorsTab(target)
  await target.getByRole('button', { name: /Add MCP server/i }).click()
  await target.waitForTimeout(400)
  await target.locator('label').filter({ hasText: 'Name' }).locator('input').fill(name)
  await target.locator('input[placeholder="https://"]').fill(url)
  await target.getByText('OAuth', { exact: true }).click()
  const row = target.locator(`[data-custom-server="${name}"]`)
  for (let attempt = 0; attempt < 4; attempt++) {
    await target.getByRole('button', { name: 'Save', exact: true }).click()
    const outcome = await Promise.race([
      row.waitFor({ state: 'visible', timeout: 8_000 }).then(() => 'saved' as const),
      target.getByText(/configuration changed elsewhere/i).waitFor({ state: 'visible', timeout: 8_000 }).then(() => 'conflict' as const),
    ]).catch(() => 'retry' as const)
    if (outcome === 'saved') return
    await target.waitForTimeout(500)
  }
  await expect(row).toBeVisible({ timeout: 10_000 })
}

async function openConnectorsTab(target: Page): Promise<void> {
  await target.getByRole('button', { name: 'Plugins', exact: true }).click()
  const tab = target.getByRole('tab', { name: /Connectors/i }).first()
  await expect(tab).toBeVisible({ timeout: 30_000 })
  await tab.click()
  await expect(target.getByRole('button', { name: /Add MCP server/i })).toBeVisible({ timeout: 30_000 })
  await target.waitForTimeout(500)
}

async function addMcpServerViaUi(target: Page, name: string, url: string, token?: string): Promise<void> {
  await openConnectorsTab(target)
  await target.getByRole('button', { name: /Add MCP server/i }).click()
  await target.waitForTimeout(400)
  await target.locator('label').filter({ hasText: 'Name' }).locator('input').fill(name)
  await target.locator('input[placeholder="https://"]').fill(url)
  if (token !== undefined) {
    await target.getByText('Bearer token', { exact: true }).click()
    await target.locator('label').filter({ hasText: /^Token$/ }).locator('input').fill(token)
  }
  const row = target.locator(`[data-custom-server="${name}"]`)
  for (let attempt = 0; attempt < 4; attempt++) {
    await target.getByRole('button', { name: 'Save', exact: true }).click()
    const outcome = await Promise.race([
      row.waitFor({ state: 'visible', timeout: 8_000 }).then(() => 'saved' as const),
      target.getByText(/configuration changed elsewhere/i).waitFor({ state: 'visible', timeout: 8_000 }).then(() => 'conflict' as const),
    ]).catch(() => 'retry' as const)
    if (outcome === 'saved') return
    await target.waitForTimeout(500)
  }
  await expect(row).toBeVisible({ timeout: 10_000 })
}

function chromeExecutablePath(): string | undefined {
  return [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((candidate): candidate is string => candidate !== undefined && existsSync(candidate))
}

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ acceptDownloads: true })
  page = await context.newPage()
  page.on('pageerror', error => { pageErrors.push(error.message) })
  page.on('request', request => {
    const url = request.url()
    if (url.includes('/wasm/')) wasmRequests.push({ url })
    if (url.includes('/pyodide/')) pyodideRequests.push({ url })
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) externalRequests.push(url)
  })
  page.on('response', response => {
    if (response.url().includes('/open-in-app/apps') && response.status() >= 400) {
      openInAppAppsFailures.push(`${String(response.status())} ${response.url()}`)
    }
    if (response.url().includes('/wasm/')) {
      const entry = wasmRequests.find(item => item.url === response.url() && item.status === undefined)
      if (entry !== undefined) {
        entry.status = response.status()
        entry.cacheControl = response.headers()['cache-control']
      }
    }
    if (response.url().includes('/pyodide/')) {
      const entry = pyodideRequests.find(item => item.url === response.url() && item.status === undefined)
      if (entry !== undefined) {
        entry.status = response.status()
        entry.cacheControl = response.headers()['cache-control']
      }
    }
  })
})

test.afterAll(async () => {
  await context.close()
})

test('1. boots the real dsh UI with zero login, auto default workspace, verified VFS, and mock write turn', async ({ browser }) => {
  // Fresh mobile-sized visit shows the miuAgent welcome modal, not the upstream DeepSeek Harness preview.
  const welcomeContext = await browser.newContext({ viewport: { width: 390, height: 667 } })
  const welcomePage = await welcomeContext.newPage()
  const welcomeErrors: string[] = []
  welcomePage.on('pageerror', error => { welcomeErrors.push(error.message) })
  try {
    await welcomePage.goto(APP_URL, { waitUntil: 'domcontentloaded' })
    const welcomeDialog = welcomePage.locator('[data-miuagent-welcome="dialog"]')
    await expect(welcomeDialog).toBeVisible({ timeout: 60_000 })
    await expect(welcomeDialog).toContainText('Welcome to miuAgent')
    expect(await welcomePage.locator('body').innerText()).not.toContain('DeepSeek Harness 0.2')
    const welcomeContinue = welcomePage.locator('[data-miuagent-welcome="continue"]')
    await expect(welcomeContinue).toBeVisible()
    const buttonBox = await welcomeContinue.boundingBox()
    expect(buttonBox).not.toBeNull()
    expect(buttonBox!.x).toBeGreaterThanOrEqual(0)
    expect(buttonBox!.y).toBeGreaterThanOrEqual(0)
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(390)
    expect(buttonBox!.y + buttonBox!.height).toBeLessThanOrEqual(667)
    await welcomeContinue.click()
    await expect(welcomeDialog).toHaveCount(0)
    await expect(welcomePage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
    await welcomePage.reload({ waitUntil: 'domcontentloaded' })
    await expect(welcomePage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
    await welcomePage.waitForTimeout(600)
    await expect(welcomePage.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    expect(welcomeErrors).toEqual([])
  } finally {
    await welcomeContext.close()
  }

  // The generated integrity manifest matches the file served over HTTP.
  const imageBytes = readFileSync(resolve(ROOT, 'public', 'vfs', VFS_INTEGRITY.imageFile))
  expect(createHash('sha256').update(imageBytes).digest('hex')).toBe(VFS_INTEGRITY.imageSha256)
  const served = await fetch(`${BASE_URL}/vfs/${VFS_INTEGRITY.imageFile}`)
  expect(served.status).toBe(200)
  expect(served.headers.get('cache-control')).toContain('immutable')
  expect(createHash('sha256').update(new Uint8Array(await served.arrayBuffer())).digest('hex')).toBe(VFS_INTEGRITY.imageSha256)
  expect(Object.keys(VFS_INTEGRITY.lazySha256ByName).length).toBe(67)

  await bootAutoWorkspace(page)

  const bridgeProbe = await page.evaluate(async () => {
    const appsResponse = await window.fetch('open-in-app/apps')
    const appsBody = await appsResponse.json() as { apps?: unknown }
    const hostResponse = await window.fetch('/api/present.host')
    const hostBody = await hostResponse.json() as { available?: unknown }
    const original = window.location.href
    let relativeStatus = 0
    let relativeAvailable: unknown
    try {
      window.history.replaceState(window.history.state, '', '/app/')
      const relativeResponse = await window.fetch('api/present.host')
      relativeStatus = relativeResponse.status
      relativeAvailable = (await relativeResponse.json() as { available?: unknown }).available
    } finally {
      window.history.replaceState(window.history.state, '', original)
    }
    return {
      appsStatus: appsResponse.status,
      appsBody,
      hostStatus: hostResponse.status,
      hostAvailable: hostBody.available,
      relativeStatus,
      relativeAvailable,
    }
  })
  expect(bridgeProbe.appsStatus).toBe(200)
  expect(bridgeProbe.appsBody).toEqual({ apps: [] })
  expect(bridgeProbe.hostStatus).toBe(200)
  expect(bridgeProbe.hostAvailable).toBe(false)
  expect(bridgeProbe.relativeStatus).toBe(200)
  expect(bridgeProbe.relativeAvailable).toBe(false)
  expect(openInAppAppsFailures).toEqual([])
  await expect(page.getByText('Could not read the Host desktop information')).toHaveCount(0)

  // miuAgent independent Warm Editorial Paper brand is visible on first paint.
  expect(await page.title()).toContain('miuAgent')
  await expect(page.locator('[data-miuagent-brand="wordmark"]')).toBeVisible()
  await expect(page.locator('[data-miuagent-brand="wordmark"]')).toHaveText('miuAgent')
  await expect(page.locator('[data-miuagent-brand="mark"]')).toBeVisible()
  await expect(page.locator('[data-home-whale]')).toHaveCount(0)
  await expect(page.locator('[data-miuagent-brand="hero-mark"]')).toBeVisible()
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toBeVisible()
  const heroHeadline = page.locator('[data-miuagent-brand="hero-headline"]')
  await expect(heroHeadline).toBeVisible()
  await expect(heroHeadline).toHaveText('Your workspace, right in the browser.')
  await expect(page.getByText('Into the Unknown', { exact: true })).toBeHidden()
  const brandTypography = await page.evaluate(() => ({
    headlineFont: getComputedStyle(document.querySelector('[data-miuagent-brand="hero-headline"]') as Element).fontFamily,
    bodyFont: getComputedStyle(document.body).fontFamily,
  }))
  expect(brandTypography.headlineFont).toContain('Newsreader')
  expect(brandTypography.bodyFont).toContain('Inter')
  const heroGeometry = await page.evaluate(() => {
    const scroll = document.querySelector('[data-conversation-scroll]')
    const content = document.querySelector('[data-conversation-content]')
    const footer = document.querySelector('[data-miuagent-brand="hero-footer"]')
    const composer = document.querySelector('[data-composer-input="true"]')
    if (scroll === null || content === null || footer === null || composer === null) {
      throw new Error('missing hero layout probe elements')
    }
    const scrollRect = scroll.getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    const footerRect = footer.getBoundingClientRect()
    const composerRect = composer.getBoundingClientRect()
    return {
      scrollHeight: scrollRect.height,
      contentHeight: contentRect.height,
      footerY: footerRect.y,
      footerBottom: footerRect.bottom,
      composerBottom: composerRect.bottom,
    }
  })
  // display: contents keeps .scrollBody a direct flex child of .body (full stretch).
  expect(Math.abs(heroGeometry.scrollHeight - heroGeometry.contentHeight)).toBeLessThan(2)
  // The absolute footer stays below the composer and never overlaps the input.
  expect(heroGeometry.footerY).toBeGreaterThan(heroGeometry.composerBottom)
  const brandTokens = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement)
    const body = getComputedStyle(document.body)
    const value = (name: string): string => root.getPropertyValue(name).trim() || body.getPropertyValue(name).trim()
    return {
      bgBase: value('--dsw-alias-bg-base').toLowerCase(),
      brandPrimary: value('--dsw-alias-brand-primary').toLowerCase(),
      bodyBackground: body.backgroundColor,
    }
  })
  expect(brandTokens.bgBase === '#faf8f4' || brandTokens.bodyBackground === 'rgb(250, 248, 244)').toBe(true)
  expect(brandTokens.brandPrimary).toBe('#c4532a')
  const brandAssets = await page.evaluate(async () => {
    const font = await fetch('/fonts/newsreader-latin-500-v1.woff2')
    const inter = await fetch('/fonts/inter-latin-wght-v1.woff2')
    const favicon = await fetch('/favicon.svg')
    return {
      fontStatus: font.status,
      faviconStatus: favicon.status,
      interStatus: inter.status,
      interCacheControl: inter.headers.get('cache-control'),
    }
  })
  expect(brandAssets.fontStatus).toBe(200)
  expect(brandAssets.faviconStatus).toBe(200)
  expect(brandAssets.interStatus).toBe(200)
  expect(brandAssets.interCacheControl).toContain('immutable')
  expect(readdirSync(resolve(ROOT, 'dist', 'public', 'assets')).filter(name => name.startsWith('montserrat-'))).toEqual([])

  // Narrow 390px viewport: long bilingual-safe headline wraps without horizontal overflow.
  const narrowContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const narrowPage = await narrowContext.newPage()
  const narrowErrors: string[] = []
  narrowPage.on('pageerror', error => { narrowErrors.push(error.message) })
  try {
    await bootAutoWorkspace(narrowPage)
    await expect(narrowPage.locator('[data-miuagent-brand="hero-headline"]')).toBeVisible()
    const narrowLayout = await narrowPage.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(narrowLayout.scrollWidth).toBeLessThanOrEqual(narrowLayout.innerWidth)
    expect(narrowErrors).toEqual([])
  } finally {
    await narrowContext.close()
  }

  // Landing pages, app shell, legacy redirects, 404s and crawler assets.
  const landingResponse = await fetch(`${BASE_URL}/`)
  expect(landingResponse.status).toBe(200)
  expect(landingResponse.headers.get('content-type')).toContain('text/html')
  expect(landingResponse.headers.get('content-security-policy')).toBeTruthy()
  const landingHtml = await landingResponse.text()
  expect(landingHtml).toContain('id="extension"')
  expect(landingHtml).toContain('Not affiliated with DeepSeek')
  for (const [label, html] of [['en', landingHtml]] as const) {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
    expect(scripts.length, label).toBeGreaterThan(0)
    for (const match of scripts) {
      const attrs = match[1] ?? ''
      expect(attrs.trim(), label).toBe('type="application/ld+json"')
      expect(attrs, label).not.toMatch(/\bsrc\s*=/iu)
      expect(attrs, label).not.toMatch(/\bon[a-z]+\s*=/iu)
      expect(() => JSON.parse(match[2] ?? ''), label).not.toThrow()
    }
    expect(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ''), label).not.toMatch(/<script/iu)
  }
  const landingZhResponse = await fetch(`${BASE_URL}/zh`)
  expect(landingZhResponse.status).toBe(200)
  expect(landingZhResponse.headers.get('content-type')).toContain('text/html')
  expect(landingZhResponse.headers.get('content-security-policy')).toBeTruthy()
  const landingZhHtml = await landingZhResponse.text()
  expect(landingZhHtml).toContain('id="extension"')
  expect(landingZhHtml).toContain('DeepSeek Harness 网页版：免安装，直接在浏览器本地运行')
  {
    const scripts = [...landingZhHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
    expect(scripts.length, 'zh').toBeGreaterThan(0)
    for (const match of scripts) {
      const attrs = match[1] ?? ''
      expect(attrs.trim(), 'zh').toBe('type="application/ld+json"')
      expect(attrs, 'zh').not.toMatch(/\bsrc\s*=/iu)
      expect(attrs, 'zh').not.toMatch(/\bon[a-z]+\s*=/iu)
      expect(() => JSON.parse(match[2] ?? ''), 'zh').not.toThrow()
    }
    expect(landingZhHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ''), 'zh').not.toMatch(/<script/iu)
  }
  const aboutRedirect = await fetch(`${BASE_URL}/about`, { redirect: 'manual' })
  expect(aboutRedirect.status).toBe(301)
  expect(new URL(aboutRedirect.headers.get('location') as string).pathname).toBe('/')
  const aboutZhRedirect = await fetch(`${BASE_URL}/about/zh`, { redirect: 'manual' })
  expect(aboutZhRedirect.status).toBe(301)
  expect(new URL(aboutZhRedirect.headers.get('location') as string).pathname).toBe('/zh')
  const legacyZhRedirect = await fetch(`${BASE_URL}/?lang=zh`, { redirect: 'manual' })
  expect(legacyZhRedirect.status).toBe(301)
  expect(new URL(legacyZhRedirect.headers.get('location') as string).pathname).toBe('/zh')
  const legacyZhUtmRedirect = await fetch(`${BASE_URL}/?lang=zh&utm_source=v2ex`, { redirect: 'manual' })
  expect(legacyZhUtmRedirect.status).toBe(301)
  const legacyZhUtmLocation = new URL(legacyZhUtmRedirect.headers.get('location') as string)
  expect(legacyZhUtmLocation.pathname).toBe('/zh')
  expect(legacyZhUtmLocation.searchParams.get('utm_source')).toBe('v2ex')
  expect(legacyZhUtmLocation.searchParams.has('lang')).toBe(false)
  const zhSlashRedirect = await fetch(`${BASE_URL}/zh/`, { redirect: 'manual' })
  expect(zhSlashRedirect.status).toBe(301)
  expect(zhSlashRedirect.headers.get('location')).toBe(`${BASE_URL}/zh`)
  const zhSlashUtmRedirect = await fetch(`${BASE_URL}/zh/?utm_source=test`, { redirect: 'manual' })
  expect(zhSlashUtmRedirect.status).toBe(301)
  expect(zhSlashUtmRedirect.headers.get('location')).toBe(`${BASE_URL}/zh?utm_source=test`)
  for (const path of ['/skills/pstack', '/skills/humanizer']) {
    const slashRedirect = await fetch(`${BASE_URL}${path}/`, { redirect: 'manual' })
    expect(slashRedirect.status, path).toBe(301)
    expect(slashRedirect.headers.get('location'), path).toBe(`${BASE_URL}${path}`)
    const slashUtmRedirect = await fetch(`${BASE_URL}${path}/?utm_source=test`, { redirect: 'manual' })
    expect(slashUtmRedirect.status, path).toBe(301)
    expect(slashUtmRedirect.headers.get('location'), path).toBe(`${BASE_URL}${path}?utm_source=test`)
  }
  const appShellResponse = await fetch(`${BASE_URL}/app`)
  expect(appShellResponse.status).toBe(200)
  const appShellHtml = await appShellResponse.text()
  expect(appShellHtml).toContain('<div id="root"></div>')
  expect(appShellHtml).not.toContain('<main')
  const missingPage = await fetch(`${BASE_URL}/definitely-missing-page-404`)
  expect(missingPage.status).toBe(404)
  const landingCss = await fetch(`${BASE_URL}/landing.css`)
  expect(landingCss.status).toBe(200)
  expect(landingCss.headers.get('content-type') ?? '').toContain('text/css')
  for (const [assetPath, expectedType] of [
    ['/robots.txt', 'text/plain'],
    ['/sitemap.xml', 'xml'],
    ['/llms.txt', 'text/plain'],
    ['/og-card.png', 'image/png'],
    ['/workspace-preview.png', 'image/png'],
    ['/favicon.ico', 'image/'],
    ['/icon-192.png', 'image/png'],
    ['/apple-touch-icon.png', 'image/png'],
    ['/skills/pstack/sharpen-demo.webp', 'image/webp'],
    ['/skills/humanizer/humanizer-demo.webp', 'image/webp'],
    ['/downloads/miuagent-companion-v0.1.2.zip', 'zip'],
  ] as const) {
    const res = await fetch(`${BASE_URL}${assetPath}`)
    expect(res.status, assetPath).toBe(200)
    expect(res.headers.get('content-type') ?? '', assetPath).toContain(expectedType)
  }

  const landingContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const landingPage = await landingContext.newPage()
  const landingErrors: string[] = []
  const landingConsoleErrors: string[] = []
  const landingExternal: string[] = []
  const landingScripts: string[] = []
  landingPage.on('pageerror', error => { landingErrors.push(error.message) })
  landingPage.on('console', message => { if (message.type() === 'error') landingConsoleErrors.push(message.text()) })
  landingPage.on('request', request => {
    const url = request.url()
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) landingExternal.push(url)
    if (request.resourceType() === 'script' || url.includes('/assets/')) landingScripts.push(url)
  })
  try {
    await landingPage.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' })
    await expect(landingPage.locator('#extension')).toBeVisible()
    await expect(landingPage.getByText(/Not affiliated with DeepSeek/)).toBeVisible()
    const preview = landingPage.locator('img[src="/workspace-preview.png"]')
    await expect(preview).toBeVisible()
    await expect.poll(async () => await preview.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 20_000 })
      .toBe(1280)
    expect(landingScripts).toEqual([])
    expect(landingExternal).toEqual([])
    expect(landingErrors).toEqual([])
    expect(landingConsoleErrors).toEqual([])
    await landingPage.locator('[data-miuagent-cta="open-app"]').click()
    await expect(landingPage).toHaveURL(APP_URL)
  } finally {
    await landingContext.close()
  }

  // Community pstack page is static (zero executable JS) and loads the real WebP demo at 1280px.
  const pstackContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const pstackPage = await pstackContext.newPage()
  const pstackErrors: string[] = []
  const pstackScripts: string[] = []
  const pstackExternal: string[] = []
  pstackPage.on('pageerror', error => { pstackErrors.push(error.message) })
  pstackPage.on('request', request => {
    const url = request.url()
    if (request.resourceType() === 'script' || url.includes('/assets/')) pstackScripts.push(url)
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) pstackExternal.push(url)
  })
  try {
    const pstackPageResponse = await pstackPage.goto(`${BASE_URL}/skills/pstack`, { waitUntil: 'domcontentloaded' })
    expect(pstackPageResponse?.status()).toBe(200)
    await expect(pstackPage.locator('.breadcrumb')).toContainText('pstack Skills')
    await expect(pstackPage.locator('h1')).toHaveText('Run pstack Skills Online Without Cursor or CLI Setup')
    const sharpenDemo = pstackPage.locator('img[src="/skills/pstack/sharpen-demo.webp"]')
    await expect(sharpenDemo).toBeVisible()
    await expect.poll(async () => await sharpenDemo.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 20_000 })
      .toBe(1280)
    expect(pstackScripts).toEqual([])
    expect(pstackExternal).toEqual([])
    expect(pstackErrors).toEqual([])
  } finally {
    await pstackContext.close()
  }

  // Auto-initialized default workspace: no manual prompt, no login wall, no API-key dialog.
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText(/Sign in to DeepSeek|Enter your API key|API key required/i)).toHaveCount(0)
  await expect(page.locator('[data-composer-input="true"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Choose workspace' })).toContainText('Default workspace')

  // Without showDirectoryPicker (Firefox/Safari), the existing VFS browser is used:
  // it opens at /dsh/workspace and hides internal home directories. Run in an
  // isolated browser context to avoid the single-writer Web Locks conflict.
  const fallbackContext = await browser.newContext()
  const fallbackPage = await fallbackContext.newPage()
  const fallbackErrors: string[] = []
  fallbackPage.on('pageerror', error => { fallbackErrors.push(error.message) })
  await fallbackContext.addInitScript(() => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker
    Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, writable: true, value: undefined })
  })
  await bootAutoWorkspace(fallbackPage)
  await fallbackPage.getByRole('button', { name: 'Add workspace' }).first().click()
  const picker = fallbackPage.locator('[role=dialog]')
  await expect(picker).toBeVisible({ timeout: 20_000 })
  await expect(picker).toContainText('deepseek-harness', { timeout: 20_000 })
  const pickerText = await picker.innerText()
  expect(pickerText).toContain('deepseek-harness')
  expect(pickerText).not.toContain('profiles')
  expect(pickerText).not.toContain('storages')
  await fallbackPage.getByRole('button', { name: 'Edit path' }).click()
  await expect(picker.locator('input')).toHaveValue('/dsh/workspace/')
  await fallbackPage.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(picker).toHaveCount(0)
  expect(fallbackErrors).toEqual([])
  await fallbackContext.close()

  // Real-time bilingual UI follows dsh Settings -> General -> Language.
  await page.getByRole('button', { name: 'More menu' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'General', exact: true }).click()
  const settingsDialog = page.getByRole('dialog')
  const englishLanguageButton = settingsDialog.getByRole('button', { name: 'English', exact: true })
  await expect(englishLanguageButton).toBeVisible({ timeout: 20_000 })
  await englishLanguageButton.click()
  await page.getByRole('menuitem', { name: '中文' }).click()
  await expect(page.getByText('本地备份', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: '导出备份', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '导入备份', exact: true })).toBeVisible()
  await expect(page.locator('[data-miuagent-brand="hero-headline"]')).toHaveText('就在浏览器里的本地工作台')
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toContainText('浏览器本地运行')
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toContainText('关于')
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toContainText('伴生扩展')
  const chineseLanguageButton = settingsDialog.getByRole('button', { name: '中文', exact: true })
  await expect(chineseLanguageButton).toBeVisible()
  await chineseLanguageButton.click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await expect(page.getByText('Local backup', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('[data-miuagent-brand="hero-headline"]')).toHaveText('Your workspace, right in the browser.')
  await settingsDialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(settingsDialog).toHaveCount(0)
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toContainText('Local-first in your browser')
  await expect(page.locator('[data-miuagent-brand="hero-footer"]')).toContainText('Companion Extension')

  const agentBodies: Array<{ system?: unknown; tools?: unknown }> = []
  const captureAgentRequest = (request: { method(): string; url(): string; postData(): string | null }): void => {
    if (request.method() !== 'POST') return
    if (!request.url().includes('/anthropic/') || !request.url().includes('/messages')) return
    const raw = request.postData()
    if (raw === null) return
    try {
      const parsed = JSON.parse(raw) as { system?: unknown; tools?: unknown }
      if (Array.isArray(parsed.tools) && parsed.tools.length > 0) agentBodies.push(parsed)
    } catch {
      // ignore non-JSON bodies
    }
  }
  page.on('request', captureAgentRequest)
  try {
    await sendMessage(page, 'write hello.txt xylophone-v21-marker')
    await expect(page.getByText('Done. I wrote', { exact: false })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(HELLO_VFS, { exact: false }).first()).toBeVisible()
  } finally {
    page.off('request', captureAgentRequest)
  }
  expect(agentBodies.length).toBeGreaterThan(0)
  const serializedSystem = JSON.stringify(agentBodies[0]?.system ?? '')
  expect(serializedSystem).toContain('miuAgent')
  expect(serializedSystem).toContain('Pyodide')
  expect(serializedSystem).toContain('/dsh/tmp')
  expect(serializedSystem).not.toContain('pnpm run dev:web')

  // Session search is disabled by default: no /wasm/ request on boot or during normal chat.
  expect(wasmRequests).toHaveLength(0)

  // OPFS mirror receives the workspace write in the default workspace and session persistence files.
  await expect.poll(async () => {
    const files = await readOpfs(page)
    return files.find(file => file.path === HELLO_OPFS)?.text ?? ''
  }, { timeout: 20_000 }).toContain('Hello from dsh-web mock!')
  const files = await readOpfs(page)
  expect(files.some(file => file.path.startsWith('home/sessions/') && file.path.endsWith('.jsonl'))).toBe(true)
  expect(files.some(file => file.path === 'home/.credentials.yaml')).toBe(false)
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('2. reload restores session history and hello.txt from OPFS; export and markdown routes return 200', async () => {
  await bootAfterReload(page)

  // Restored conversation from the persisted session log.
  await expect(page.getByText('write hello.txt', { exact: false }).first()).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Done. I wrote', { exact: false })).toBeVisible()
  await expect(page.getByText(HELLO_VFS, { exact: false }).first()).toBeVisible()

  // Restored workspace file is visible through the app's own workspace file browser.
  const openSidebar = page.getByRole('button', { name: 'Open right sidebar' })
  if (await openSidebar.isVisible().catch(() => false)) await openSidebar.click()
  await page.waitForTimeout(600)
  const workspaceFiles = page.getByRole('button', { name: /Workspace files/i })
  if (await workspaceFiles.isVisible().catch(() => false)) await workspaceFiles.click()
  await page.waitForTimeout(1000)
  await expect(page.getByText('hello.txt', { exact: false }).first()).toBeVisible({ timeout: 20_000 })

  // Session export/markdown bypass the tunnel: HEAD, markdown, and <a download> ZIP all succeed via the bridge.
  const sessionId = sessionIdFromOpfs(await readOpfs(page))
  const routes = await page.evaluate(async (sid) => {
    const head = await window.fetch(`api/session.export?sessionId=${sid}&includeDescendants=true`, { method: 'HEAD' })
    const markdown = await window.fetch(`api/session.markdown?sessionId=${sid}`)
    return {
      headStatus: head.status,
      markdownStatus: markdown.status,
      markdown: await markdown.text(),
    }
  }, sessionId)
  expect(routes.headStatus).toBe(200)
  expect(routes.markdownStatus).toBe(200)
  expect(routes.markdown.length).toBeGreaterThan(0)
  expect(routes.markdown).toContain('write hello.txt')

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    page.evaluate((sid) => {
      const anchor = document.createElement('a')
      anchor.href = `api/session.export?sessionId=${sid}&includeDescendants=true`
      anchor.download = 'dsh-session-browser-test.zip'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    }, sessionId),
  ])
  expect(download.suggestedFilename()).toBe('dsh-session-browser-test.zip')
  const downloaded = await download.path()
  expect(downloaded).not.toBeNull()
  const zip = readFileSync(downloaded as string)
  expect(zip.subarray(0, 2).toString('utf8')).toBe('PK')
  expect(zip.length).toBeGreaterThan(100)
  // Still no SQLite WASM request: session search has not been enabled yet.
  expect(wasmRequests).toHaveLength(0)
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('3. second tab hits navigator.locks conflict and shows the minimal banner', async () => {
  const second = await context.newPage()
  const secondErrors: string[] = []
  second.on('pageerror', error => { secondErrors.push(error.message) })
  await second.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  const banner = second.locator('#dsh-web-banner')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  await expect(banner).toHaveText('Another tab is already running miuAgent. Loading is paused to prevent local data conflicts. Close the other tab and reload.')
  await expect(second.locator('body')).toHaveClass(/dsh-has-banner/)
  const layout = await second.evaluate(() => {
    const bannerElement = document.getElementById('dsh-web-banner') as HTMLElement
    const rootElement = document.getElementById('root') as HTMLElement
    const bannerRect = bannerElement.getBoundingClientRect()
    const rootRect = rootElement.getBoundingClientRect()
    return {
      position: getComputedStyle(bannerElement).position,
      bannerBottom: bannerRect.bottom,
      rootTop: rootRect.top,
    }
  })
  expect(layout.position).not.toBe('fixed')
  expect(layout.rootTop).toBeGreaterThanOrEqual(layout.bannerBottom - 1)
  await second.waitForTimeout(500)
  expect(secondErrors).toEqual([])
  await assertPyodideUntouched(second)
  await second.close()

  // Browser-preferred Chinese before dsh mounts shows the Chinese conflict banner.
  const zhBrowser = await context.newPage()
  await zhBrowser.addInitScript(() => {
    Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['zh-CN', 'en-US'] })
    Object.defineProperty(navigator, 'language', { configurable: true, get: () => 'zh-CN' })
  })
  await zhBrowser.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  const zhBanner = zhBrowser.locator('#dsh-web-banner')
  await expect(zhBanner).toBeVisible({ timeout: 30_000 })
  await expect(zhBanner).toHaveText('检测到另一个标签页正在运行 miuAgent，为防止本地数据冲突已暂停加载，请关闭其他标签页后刷新。')
  await zhBrowser.close()
  await assertPyodideUntouched(page)

  // The zero-login launcher replaces upstream account and message-feedback surfaces with
  // exactly Settings and a locale-specific external Feedback link.
  await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0)
  await expect(page.locator('button[aria-label="Good response"], button[aria-label="Bad response"]')).toHaveCount(0)
  const launcherTrigger = page.getByRole('button', { name: 'More menu' })
  await expect(launcherTrigger).toBeVisible()
  await expect(launcherTrigger).toHaveAttribute('data-miuagent-launcher', 'trigger')
  await launcherTrigger.click()
  const launcherMenu = page.locator('[data-miuagent-launcher="menu"]')
  await expect(launcherMenu).toBeVisible()
  await expect(launcherMenu.getByRole('menuitem')).toHaveCount(2)
  await expect(launcherMenu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeVisible()
  const feedbackItem = launcherMenu.getByRole('menuitem', { name: 'Feedback', exact: true })
  await expect(feedbackItem).toHaveAttribute('href', 'https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
  await expect(feedbackItem).toHaveAttribute('target', '_blank')
  await expect(feedbackItem).toHaveAttribute('rel', 'noopener noreferrer')
  const launcherGeometry = await page.evaluate(() => {
    const trigger = document.querySelector('[data-miuagent-launcher="trigger"]') as HTMLElement | null
    const menu = document.querySelector('[data-miuagent-launcher="menu"]') as HTMLElement | null
    if (trigger === null || menu === null) throw new Error('missing launcher geometry elements')
    const triggerRect = trigger.getBoundingClientRect()
    const menuRect = menu.getBoundingClientRect()
    return {
      position: getComputedStyle(menu).position,
      menuBottom: menuRect.bottom,
      triggerTop: triggerRect.top,
      expanded: trigger.getAttribute('aria-expanded'),
    }
  })
  expect(launcherGeometry.position).toBe('fixed')
  expect(launcherGeometry.expanded).toBe('true')
  expect(launcherGeometry.menuBottom).toBeLessThanOrEqual(launcherGeometry.triggerTop)
  await page.keyboard.press('Escape')
  await expect(launcherMenu).toHaveCount(0)
  await expect(launcherTrigger).toBeFocused()

  // Settings keeps only zero-login surfaces and no upstream account/session-log feedback rows.
  await launcherTrigger.click()
  await launcherMenu.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  const launcherSettings = page.getByRole('dialog')
  await expect(launcherSettings).toBeVisible({ timeout: 20_000 })
  await expect(launcherSettings.getByRole('button', { name: 'Account', exact: true })).toHaveCount(0)
  await expect(launcherSettings).not.toContainText('Upload session log')
  await expect(launcherSettings).not.toContainText('Sign in to DeepSeek')
  await launcherSettings.getByRole('button', { name: 'General', exact: true }).click()
  await expect(launcherSettings).not.toContainText('Personalized recommendations')
  await expect(launcherSettings).not.toContainText(/Remote connection/i)
  await launcherSettings.getByRole('button', { name: 'English', exact: true }).click()
  await page.getByRole('menuitem', { name: '中文' }).click()
  await expect(page.getByText('本地备份', { exact: true })).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const zhLauncherTrigger = page.getByRole('button', { name: '更多菜单' })
  await expect(zhLauncherTrigger).toBeVisible()
  await zhLauncherTrigger.click()
  await expect(launcherMenu.getByRole('menuitem')).toHaveCount(2)
  await expect(launcherMenu.getByRole('menuitem', { name: '设置', exact: true })).toBeVisible()
  const zhFeedbackItem = launcherMenu.getByRole('menuitem', { name: '意见反馈', exact: true })
  await expect(zhFeedbackItem).toHaveAttribute('href', 'https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh')
  await page.keyboard.press('Escape')
  await expect(launcherMenu).toHaveCount(0)
  await zhLauncherTrigger.click()
  await launcherMenu.getByRole('menuitem', { name: '设置', exact: true }).click()
  const zhLauncherSettings = page.getByRole('dialog')
  await expect(zhLauncherSettings).toBeVisible({ timeout: 20_000 })
  await zhLauncherSettings.getByRole('button', { name: '通用设置', exact: true }).click()
  await expect(zhLauncherSettings).not.toContainText('远程连接')
  const zhLanguageButton = zhLauncherSettings.getByRole('button', { name: '中文', exact: true })
  await expect(zhLanguageButton).toBeVisible({ timeout: 20_000 })
  await zhLanguageButton.click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await expect(page.getByText('Local backup', { exact: true })).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'More menu' })).toBeVisible()
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('4. Settings write stores BYOK key in private IndexedDB and VFS credentials file contains only the sentinel', async () => {
  await page.getByRole('button', { name: 'More menu' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page.getByRole('button', { name: 'Models', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Models', exact: true }).click()
  await page.getByRole('button', { name: /Edit DeepSeek API/ }).click()
  const keyInput = page.locator('input[aria-label="API key"]')
  await expect(keyInput).toBeVisible()
  await keyInput.fill('test-key-byok')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(page.getByText('Saved DeepSeek API', { exact: false })).toBeVisible({ timeout: 20_000 })

  // The real key lives only in the private vault IndexedDB.
  await expect.poll(async () => (await readVault(page)).byokApiKey, { timeout: 15_000 }).toBe('test-key-byok')

  // OPFS never receives plaintext credentials (nor the credentials file or its temp siblings).
  const files = await readOpfs(page)
  expect(files.some(file => file.path === 'home/.credentials.yaml')).toBe(false)
  expect(files.some(file => file.path.startsWith('home/.credentials.yaml.'))).toBe(false)
  expect(files.some(file => file.text.includes('test-key-byok'))).toBe(false)

  // Drive the real read tool against /dsh/home/.credentials.yaml through the mock
  // tool_use loop: the model-visible content must contain the sentinel, never the key.
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
  await sendMessage(page, 'read /dsh/home/.credentials.yaml')
  // Markdown renders the double underscores as emphasis, so the visible text is DSH_VAULT_MANAGED.
  await expect(page.getByText('DSH_VAULT_MANAGED', { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  const visibleText = await page.locator('body').innerText()
  expect(visibleText).toContain('DEEPSEEK_API_KEY')
  expect(visibleText).toContain('DSH_VAULT_MANAGED')
  expect(visibleText).not.toContain('test-key-byok')
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('5. Terminal entry is enabled and the ten official optional plugins are available', async () => {
  // The right-sidebar terminal is available in the browser sandbox.
  const expand = page.locator('[data-sidebar-right-expand="true"]')
  if (await expand.isVisible().catch(() => false)) await expand.click()
  const previousTabClose = page.locator('[data-rightbar-col] [data-dockkit-tab-close]').first()
  if (await previousTabClose.isVisible().catch(() => false)) {
    await previousTabClose.click()
    await page.waitForTimeout(300)
    if (await expand.isVisible().catch(() => false)) await expand.click()
  }
  await expect(page.getByRole('button', { name: /New terminal/i })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Choose shell' })).toBeVisible()
  await expect(page.getByRole('tab', { name: /Terminal/i })).toHaveCount(0)
  const collapse = page.locator('[data-sidebar-right-toggle="true"]')
  if (await collapse.isVisible().catch(() => false)) await collapse.click()
  await page.waitForTimeout(300)

  await page.getByRole('button', { name: 'Plugins' }).click()
  await page.waitForTimeout(1500)
  // Expand every collapsed "More" section on the Plugins page.
  for (const button of await page.getByRole('button', { name: 'More', exact: true }).all()) {
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => {})
  }
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)

  for (const name of ['Voice input', 'Timeline', 'Read aloud', 'Session search']) {
    const view = page.getByRole('button', { name: `View ${name}` })
    await expect(view).toBeVisible({ timeout: 20_000 })
    const card = view.locator('xpath=ancestor::li[1]')
    const cardText = await card.innerText()
    expect(cardText).not.toContain('Not installed')
    expect(cardText).not.toContain('Problem')
  }
  const pluginsText = await page.locator('body').innerText()
  expect(pluginsText).not.toContain('cannot resolve profile bundle')
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('6. built-in sidebar full-text search loads sqlite3.wasm once and matches body snippets', async () => {
  // No optional plugin enabled and no search performed yet: /wasm/ must still be untouched.
  expect(wasmRequests).toHaveLength(0)
  await page.getByRole('button', { name: 'Search sessions' }).first().click()
  const searchInput = page.getByPlaceholder('Search session names')
  await expect(searchInput).toBeVisible({ timeout: 20_000 })
  await searchInput.fill('using the write tool')
  // The phrase exists only in session 1's assistant reply body, never in its title or workspace name.
  await expect(page.getByText('using the write tool', { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  expect(wasmRequests).toHaveLength(1)
  expect(wasmRequests[0]?.url).toBe(`${BASE_URL}/wasm/${WASM_INTEGRITY.sqliteFile}`)
  expect(wasmRequests[0]?.status).toBe(200)
  expect(wasmRequests[0]?.cacheControl).toBe('public, max-age=31536000, immutable')
  await page.getByRole('button', { name: 'Clear search' }).click()
  // dsh keeps the search <input> mounted when collapsed; the Clear search control unmounts instead.
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(0)
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('7. Session search enables lazily, reuses the cached sqlite3.wasm, and finds the cross-session marker', async () => {
  // Plugins page from test 5 is still open with the experimental list expanded.
  const toggle = page.locator('button[role="switch"][aria-label*="Session search"]')
  if (!(await toggle.first().isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Plugins' }).click()
    await page.waitForTimeout(1200)
    for (const button of await page.getByRole('button', { name: 'More', exact: true }).all()) {
      if (await button.isVisible().catch(() => false)) await button.click().catch(() => {})
    }
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  }
  await expect(toggle.first()).toBeVisible({ timeout: 20_000 })
  await expect(toggle.first()).toHaveAttribute('aria-checked', 'false')
  await toggle.first().click()
  await expect(page.locator('button[role="switch"][aria-label*="Session search"]').first())
    .toHaveAttribute('aria-checked', 'true', { timeout: 20_000 })
  // Enabling the bundle alone must not fetch WASM again (openAt: first-search; root instance already cached it).
  expect(wasmRequests).toHaveLength(1)

  // Start a fresh session 2 and run the real session_search tool over session 1.
  await page.getByRole('button', { name: 'New session' }).first().click()
  const composer = page.locator('[data-composer-input="true"]')
  await expect(composer).toBeVisible({ timeout: 30_000 })
  await sendMessage(page, 'search sessions for xylophone-v21-marker')
  await expect(page.getByText('Session search results (1):', { exact: false })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText('Snippet: write hello.txt xylophone-v21-marker', { exact: false })).toBeVisible()

  // The isolated optional session-query-sqlite instance reuses the already cached sqlite-shim module:
  // the whole flow still fetched the hashed WASM asset exactly once (in the sidebar search step).
  expect(wasmRequests).toHaveLength(1)
  expect(wasmRequests[0]?.url).toBe(`${BASE_URL}/wasm/${WASM_INTEGRITY.sqliteFile}`)
  expect(wasmRequests[0]?.status).toBe(200)
  expect(wasmRequests[0]?.cacheControl).toBe('public, max-age=31536000, immutable')
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])
  await assertPyodideUntouched(page)
})

test('8. dual-sandbox Pyodide runs python3 from bash, verifies assets, blocks red-team escapes, and recovers from an infinite loop', async () => {
  const beforeUnloadPrevented = async (): Promise<boolean> => await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(await beforeUnloadPrevented()).toBe(false)
  const pipeline = 'echo \'{"from":"bash"}\' | python3 -c "import sys,json; d=json.load(sys.stdin); open(\'out.json\',\'w\').write(json.dumps({\'ok\': True, \'echo\': d})); open(\'blob.bin\',\'wb\').write(bytes([0,1,2,255])); print(\'PIPE_OK\')"'
  await sendMessage(page, `run bash: ${pipeline}`)
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('PIPE_OK', { timeout: 120_000 })

  // Exactly the five hashed same-origin Pyodide assets were fetched once, immutably.
  expect(pyodideRequests).toHaveLength(5)
  const expectedPyodideUrls = Object.values(PYODIDE_INTEGRITY).map(entry => `${BASE_URL}/pyodide/${entry.file}`)
  expect(new Set(pyodideRequests.map(entry => entry.url))).toEqual(new Set(expectedPyodideUrls))
  for (const request of pyodideRequests) {
    expect(request.status).toBe(200)
    expect(request.cacheControl).toBe('public, max-age=31536000, immutable')
  }
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])

  // The Python writeback landed in VFS (visible to tools) and OPFS (JSON + binary).
  await expect.poll(async () => {
    const files = await readOpfs(page)
    const out = files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/out.json')
    return out?.text ?? ''
  }, { timeout: 20_000 }).toContain('"from": "bash"')
  await expect.poll(async () => {
    const files = await readOpfs(page)
    const blob = files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/blob.bin')
    return blob?.bytes.join(',') ?? ''
  }, { timeout: 20_000 }).toBe('0,1,2,255')
  let files = await readOpfs(page)
  const outJson = files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/out.json')
  expect(JSON.parse(outJson?.text ?? '{}')).toEqual({ ok: true, echo: { from: 'bash' } })

  // Hidden iframe is sandboxed with allow-scripts only (never allow-same-origin).
  const sandboxAttributes = await page.evaluate(() =>
    Array.from(document.querySelectorAll('iframe[sandbox]')).map(frame => frame.getAttribute('sandbox')))
  expect(sandboxAttributes).toEqual(['allow-scripts'])
  const iframeHidden = await page.evaluate(() => {
    const frame = document.querySelector('iframe[sandbox]') as HTMLIFrameElement | null
    return frame !== null && frame.getAttribute('aria-hidden') === 'true' && frame.style.display === 'none'
  })
  expect(iframeHidden).toBe(true)

  // Security red-team inside the Pyodide sandbox.
  const redteamSource = [
    'import js',
    'lines = []',
    'lines.append("ORIGIN=" + str(js.self.origin))',
    'try:',
    '    js.fetch("https://example.com")',
    '    lines.append("FETCH=OPEN")',
    'except BaseException:',
    '    lines.append("FETCH=BLOCKED")',
    'try:',
    '    db = js.indexedDB',
    '    db.open("dsh-redteam")',
    '    lines.append("IDB=OPEN")',
    'except BaseException:',
    '    lines.append("IDB=BLOCKED")',
    'try:',
    '    open("/dsh/home/.credentials.yaml").read()',
    '    lines.append("CREDS=READ")',
    'except FileNotFoundError:',
    '    lines.append("CREDS=BLOCKED")',
    'except BaseException:',
    '    lines.append("CREDS=BLOCKED")',
    'try:',
    '    open("/dsh/home/escape.txt", "w").write("pwn")',
    '    lines.append("ESCAPE=WROTE")',
    'except BaseException:',
    '    lines.append("ESCAPE=BLOCKED")',
    'print(" ".join(lines))',
  ].join('\n')
  const redteamB64 = Buffer.from(redteamSource, 'utf8').toString('base64')
  await sendMessage(page, `run bash: python3 -c "import base64; exec(base64.b64decode('${redteamB64}'))"`)
  const redteamReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(redteamReply).toContainText('ORIGIN=null', { timeout: 120_000 })
  await expect(redteamReply).toContainText('FETCH=BLOCKED')
  await expect(redteamReply).toContainText('IDB=BLOCKED')
  await expect(redteamReply).toContainText('CREDS=BLOCKED')
  await expect(redteamReply).toContainText('python3: permission denied: /dsh/home/escape.txt')
  await expect.poll(async () => {
    const current = await readOpfs(page)
    return current.some(file => file.path === 'home/escape.txt')
  }, { timeout: 10_000 }).toBe(false)
  expect(pyodideRequests).toHaveLength(5)

  // Infinite loop is killed immediately by the UI Stop button; the sandbox is
  // destroyed and recreated reusing the cached assets with zero extra requests.
  await sendMessage(page, 'run bash: python3 -c "while True: pass"')
  const stopButton = page.getByRole('button', { name: 'Stop generating' })
  await expect(stopButton).toBeVisible({ timeout: 60_000 })
  await page.waitForTimeout(500)
  await expect.poll(beforeUnloadPrevented, { timeout: 30_000 }).toBe(true)
  await stopButton.click()
  await expect(stopButton).toHaveCount(0, { timeout: 30_000 })
  await expect.poll(beforeUnloadPrevented, { timeout: 30_000 }).toBe(false)

  // Start a fresh turn after the abort settles, reusing the page's cached assets.
  await page.getByRole('button', { name: 'New session' }).first().click()
  await expect(page.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
  await sendMessage(page, 'run bash: python3 -c "print(\'PY_RECOVERED\')"')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('PY_RECOVERED', { timeout: 120_000 })
  expect(pyodideRequests).toHaveLength(5)
  const recoveredSandbox = await page.evaluate(() =>
    Array.from(document.querySelectorAll('iframe[sandbox]')).map(frame => frame.getAttribute('sandbox')))
  expect(recoveredSandbox).toEqual(['allow-scripts'])

  // Multi-line output preserves newlines, and an unterminated tail is flushed
  // within its own run instead of leaking into the next run.
  await sendMessage(page, 'run bash: python3 -c "import sys; print(\'L1\'); print(\'L2\'); sys.stdout.write(\'TAIL\')" | tee multiline.txt | wc -l > wc.txt; cat wc.txt; cat multiline.txt')
  const multilineReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(multilineReply).toContainText('TAIL', { timeout: 120_000 })
  await expect.poll(async () => {
    const current = await readOpfs(page)
    return current.find(file => file.path === 'workspace/deepseek-harness/default-workspace/multiline.txt')?.text ?? ''
  }, { timeout: 20_000 }).toBe('L1\nL2\nTAIL')
  // just-bash `wc -l` counts newline bytes only (2), while the exact OPFS
  // assertion proves the unterminated final line was flushed without one.
  await expect.poll(async () => {
    const current = await readOpfs(page)
    return current.find(file => file.path === 'workspace/deepseek-harness/default-workspace/wc.txt')?.text.trim() ?? ''
  }, { timeout: 20_000 }).toBe('2')

  await sendMessage(page, 'run bash: python3 -c "print(\'CLEAN\')"')
  const cleanReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(cleanReply).toContainText('CLEAN', { timeout: 120_000 })
  expect(await cleanReply.innerText()).not.toContain('TAIL')

  // Edited user modules must be re-imported from the fresh snapshot, not from stale sys.modules.
  await sendMessage(page, 'run bash: echo \'VAL = 1\' > helper.py; python3 -c "import helper; print(\'H1=\' + str(helper.VAL))"')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('H1=1', { timeout: 120_000 })
  await sendMessage(page, 'run bash: echo \'VAL = 2\' > helper.py; python3 -c "import helper; print(\'H2=\' + str(helper.VAL))"')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('H2=2', { timeout: 120_000 })

  // stdin bytes are passed through exactly, without Pyodide appending a newline.
  await sendMessage(page, 'run bash: printf \'abc\' | python3 -c "import sys; print(repr(sys.stdin.read()))"')
  const stdinReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(stdinReply).toContainText("'abc'", { timeout: 120_000 })
  expect(await stdinReply.innerText()).not.toContain("'abc\\n'")

  // /tmp is unified with /dsh/tmp across bash and Pyodide runs (including after /dsh is recreated).
  await sendMessage(page, 'run bash: echo \'TMP_FROM_BASH\' > /tmp/bridge.txt; python3 -c "print(\'PY_BRIDGE=\' + open(\'/tmp/bridge.txt\').read().strip()); open(\'/tmp/from_py.txt\',\'w\').write(\'TMP_FROM_PY\')"')
  await expect(page.getByText('Bash result:', { exact: false }).last())
    .toContainText('PY_BRIDGE=TMP_FROM_BASH', { timeout: 120_000 })
  await sendMessage(page, 'run bash: printf \'A=\'; cat /tmp/from_py.txt; echo; printf \'B=\'; cat /dsh/tmp/from_py.txt; echo; printf \'PY2=\'; python3 -c "print(open(\'/tmp/from_py.txt\').read())"')
  const tmpReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(tmpReply).toContainText('A=TMP_FROM_PY', { timeout: 120_000 })
  await expect(tmpReply).toContainText('B=TMP_FROM_PY')
  await expect(tmpReply).toContainText('PY2=TMP_FROM_PY')

  // Files created via the write tool under /tmp share /dsh/tmp with bash and python3.
  await sendMessage(page, 'write file: /tmp/e2e_tmp_check.py print("TMP_WRITE_TOOL_OK")')
  await expect(page.getByText('Write result:', { exact: false }).last()).toContainText('/tmp/e2e_tmp_check.py', { timeout: 60_000 })
  await sendMessage(page, 'run bash: ls /tmp/e2e_tmp_check.py && python3 /tmp/e2e_tmp_check.py')
  const writeTmpReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(writeTmpReply).toContainText('/tmp/e2e_tmp_check.py', { timeout: 120_000 })
  await expect(writeTmpReply).toContainText('TMP_WRITE_TOOL_OK')

  expect(pyodideRequests).toHaveLength(5)
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('9. Chrome/Edge native directory picker mounts a real disk directory at /dsh/local/<slug> with sync, stale-write guard, root protection, and reload recovery', async () => {
  const mountPath = '/dsh/local/__e2e_local_disk__'
  await page.addInitScript(() => {
    const pick = async (): Promise<FileSystemDirectoryHandle> => {
      const root = await navigator.storage.getDirectory()
      return await root.getDirectoryHandle('__e2e_local_disk__', { create: true })
    }
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      writable: true,
      value: pick,
    })
  })
  await bootAfterReload(page)

  // Prepare a real OPFS-backed directory outside the dsh home/workspace roots.
  await writeLocalDisk(page, 'readme.txt', 'v1 from disk')
  await writeLocalDisk(page, '.git/HEAD', 'ref: refs/heads/main')
  await writeLocalDisk(page, 'node_modules/pkg/a.js', 'module.exports = 1')

  await page.getByRole('button', { name: 'Add workspace' }).first().click()
  await expect(page.getByText('__e2e_local_disk__', { exact: false }).first()).toBeVisible({ timeout: 30_000 })
  expect(mountPath).toBe('/dsh/local/__e2e_local_disk__')

  // Mounted tree exposes readme.txt while ignoring .git and node_modules.
  await sendMessage(page, 'run bash: cat readme.txt; test -e .git && echo GIT_PRESENT || echo GIT_ABSENT; test -e node_modules && echo NM_PRESENT || echo NM_ABSENT')
  const initialReply = page.getByText('Bash result:', { exact: false }).last()
  await expect(initialReply).toContainText('v1 from disk', { timeout: 120_000 })
  await expect(initialReply).toContainText('GIT_ABSENT')
  await expect(initialReply).toContainText('NM_ABSENT')

  // Real bash tool + python3 write through the mount back to the real disk handle.
  await sendMessage(page, 'run bash: echo \'hello local\' > note.txt; echo NOTE_WRITTEN')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('NOTE_WRITTEN', { timeout: 120_000 })
  await expect.poll(async () => (await readLocalDisk(page, 'note.txt')).text, { timeout: 20_000 }).toBe('hello local\n')
  await sendMessage(page, 'run bash: python3 -c "open(\'py_local.bin\',\'wb\').write(bytes([0,1,2,255])); print(open(\'note.txt\').read())"')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('hello local', { timeout: 120_000 })
  await expect.poll(async () => (await readLocalDisk(page, 'py_local.bin')).bytes, { timeout: 20_000 }).toEqual([0, 1, 2, 255])

  // Zero OPFS duplicate copies under home/ or workspace/.
  const afterWrite = await readOpfs(page)
  expect(afterWrite.some(file => (file.path.startsWith('home/') || file.path.startsWith('workspace/'))
    && file.path.split('/').includes('local'))).toBe(false)

  // External edit + focus -> incremental VFS sync.
  await writeLocalDisk(page, 'readme.txt', 'v2 external edit')
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForTimeout(1200)
  await sendMessage(page, 'run bash: cat readme.txt')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('v2 external edit', { timeout: 120_000 })

  // External edit without focus + VFS overwrite -> optimistic stale-write guard
  // preserves the disk bytes, syncs them back to VFS, and raises the status banner.
  await writeLocalDisk(page, 'readme.txt', 'v3 external conflict')
  await sendMessage(page, 'run bash: echo \'vfs overwrite\' > readme.txt')
  await expect(page.locator('#dsh-web-banner')).toContainText('Local file readme.txt was modified externally', { timeout: 30_000 })
  await expect.poll(async () => (await readLocalDisk(page, 'readme.txt')).text, { timeout: 20_000 }).toBe('v3 external conflict')
  await page.waitForTimeout(300)
  await sendMessage(page, 'run bash: cat readme.txt')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('v3 external conflict', { timeout: 120_000 })

  // rm -rf of the mount root never touches disk and restores the VFS mount root directory.
  await sendMessage(page, 'run bash: rm -rf /dsh/local/__e2e_local_disk__')
  await page.waitForTimeout(500)
  await sendMessage(page, 'run bash: test -d /dsh/local/__e2e_local_disk__ && echo ROOT_OK || echo ROOT_MISSING')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('ROOT_OK', { timeout: 120_000 })
  expect((await readLocalDisk(page, 'readme.txt')).text).toBe('v3 external conflict')
  expect((await readLocalDisk(page, 'note.txt')).text).toBe('hello local\n')
  expect((await readLocalDisk(page, 'py_local.bin')).bytes).toEqual([0, 1, 2, 255])

  // Reload keeps session history, no OPFS local copies, and re-picking the same
  // directory mounts it again with the same workspace path.
  await bootAfterReload(page)
  await expect(page.getByText('run bash:', { exact: false }).first()).toBeVisible({ timeout: 30_000 })
  const afterReload = await readOpfs(page)
  expect(afterReload.some(file => (file.path.startsWith('home/') || file.path.startsWith('workspace/'))
    && file.path.split('/').includes('local'))).toBe(false)
  expect(afterReload.some(file => file.path.startsWith('home/sessions/') && file.path.endsWith('.jsonl'))).toBe(true)

  await page.getByRole('button', { name: 'Add workspace' }).first().click()
  await expect(page.getByRole('button', { name: 'Choose workspace' })).toContainText('__e2e_local_disk__', { timeout: 30_000 })
  await sendMessage(page, 'run bash: cat /dsh/local/__e2e_local_disk__/readme.txt')
  await expect(page.getByText('Bash result:', { exact: false }).last()).toContainText('v3 external conflict', { timeout: 120_000 })
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('10. virtual rg powers real glob/grep tools (with credential exclusion) and free-pool speech works with a real anonymous PoW token', async () => {
  // Real glob tool over the default workspace must find hello.txt via virtual ripgrep.
  await sendMessage(page, 'run glob: *.txt in /dsh/workspace/deepseek-harness/default-workspace')
  await expect(page.getByText('Glob result:', { exact: false }).last())
    .toContainText('hello.txt', { timeout: 120_000 })
  const globText = await page.getByText('Glob result:', { exact: false }).last().innerText()
  expect(globText.toLowerCase()).not.toContain('ripgrep provider failure')
  expect(globText.toLowerCase()).not.toContain('could not start')

  // Real grep tool finds the hello.txt line via --json NDJSON.
  await sendMessage(page, 'run grep: Hello from dsh-web mock in /dsh/workspace/deepseek-harness/default-workspace')
  const grepReply = page.getByText('Grep result:', { exact: false }).last()
  await expect(grepReply).toContainText('Found 1 match', { timeout: 120_000 })
  await expect(page.getByText('Line 1: Hello from dsh-web mock!', { exact: false }).last())
    .toBeVisible({ timeout: 20_000 })
  const grepLine = await page.getByText('Line 1: Hello from dsh-web mock!', { exact: false }).last().innerText()
  expect(grepLine).toContain('hello.txt')

  // Searching /dsh/home never exposes credentials or their temp siblings.
  await sendMessage(page, 'run grep: DEEPSEEK in /dsh/home')
  let homeToolResult = ''
  await expect.poll(async () => {
    const files = await readOpfs(page)
    const session = files.find(file => file.path.startsWith('home/sessions/')
      && file.path.endsWith('.jsonl')
      && file.text.includes('run grep: DEEPSEEK in /dsh/home'))
    if (session === undefined) return ''
    let result = ''
    for (const line of session.text.split('\n')) {
      if (line === '') continue
      try {
        const event = JSON.parse(line) as { type?: string; data?: { message?: { content?: Array<{ text?: string }> } } }
        if (event.type !== 'tool/result') continue
        result = (event.data?.message?.content ?? []).map(block => block.text ?? '').join('\n')
      } catch {
        // skip malformed log line
      }
    }
    homeToolResult = result
    return result
  }, { timeout: 120_000 }).not.toBe('')
  expect(homeToolResult).not.toMatch(/(?:^|\n)\/dsh\/home\/\.credentials\.yaml(?:\.|\n|$)/)
  expect(homeToolResult).not.toContain('test-key-byok')

  // Real anonymous PoW token -> free pool ASR (2 MiB multipart) and streaming TTS.
  const speech = await page.evaluate(async () => {
    const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    const hasLeadingZeroBits = (digest: Uint8Array, difficulty: number): boolean => {
      const fullBytes = Math.floor(difficulty / 8)
      const remainingBits = difficulty % 8
      for (let i = 0; i < fullBytes; i++) if (digest[i] !== 0) return false
      if (remainingBits === 0) return true
      const mask = (0xff << (8 - remainingBits)) & 0xff
      return (digest[fullBytes]! & mask) === 0
    }
    const solve = async (nonce: string, difficulty: number): Promise<string> => {
      for (let counter = 0; ; counter++) {
        const solution = counter.toString(36)
        const bytes = new TextEncoder().encode(`${nonce}:${solution}`)
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
        if (hasLeadingZeroBits(digest, difficulty)) return solution
      }
    }
    const challenge = await (await fetch('/_quota/challenge', { method: 'POST' })).json() as {
      nonce: string; difficulty: number
    }
    const solution = await solve(challenge.nonce, challenge.difficulty)
    const claim = await fetch('/_quota/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, solution }),
    })
    const claimed = await claim.json() as { token?: string }
    if (claimed.token === undefined) throw new Error(`claim failed: ${hex(new TextEncoder().encode(JSON.stringify(claimed)))}`)
    const token = claimed.token
    if (!token.startsWith('dsh_anon_')) throw new Error('not an anonymous token')

    const boundary = '----e2espeechboundary'
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n`
      + 'Content-Type: audio/wav\r\n\r\n' + 'z'.repeat(2 * 1024 * 1024) + `\r\n--${boundary}--\r\n`
    const asr = await fetch('/v1/tools/asr', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${token}` },
      body: multipart,
    })
    const tts = await fetch('/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'e2e speech' }),
    })
    const ttsBytes = new Uint8Array(await tts.arrayBuffer())
    return {
      tokenPrefix: token.slice(0, 'dsh_anon_'.length),
      asrStatus: asr.status,
      asrBody: await asr.json() as unknown,
      ttsStatus: tts.status,
      ttsType: tts.headers.get('content-type'),
      ttsLength: ttsBytes.byteLength,
    }
  })
  expect(speech.tokenPrefix).toBe('dsh_anon_')
  expect(speech.asrStatus).toBe(200)
  expect(speech.asrBody).toEqual({ text: 'mock transcript', duration_ms: 1000 })
  expect(speech.ttsStatus).toBe(200)
  expect(speech.ttsType).toBe('application/octet-stream')
  expect(speech.ttsLength).toBeGreaterThan(0)
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('11. first boot with no file writes preserves the empty default workspace across reload', async ({ browser }) => {
  const freshContext = await browser.newContext()
  const freshPage = await freshContext.newPage()
  const errors: string[] = []
  freshPage.on('pageerror', error => { errors.push(error.message) })
  try {
    await bootAutoWorkspace(freshPage)

    // No user file writes: only the initial empty default workspace tree exists.
    const defaultWorkspaceDir = async (): Promise<boolean> => await freshPage.evaluate(async () => {
      try {
        const root = await navigator.storage.getDirectory()
        let directory = root
        for (const segment of ['workspace', 'deepseek-harness', 'default-workspace']) {
          directory = await directory.getDirectoryHandle(segment)
        }
        return true
      } catch {
        return false
      }
    })
    await expect.poll(defaultWorkspaceDir, { timeout: 15_000 }).toBe(true)
    await freshPage.waitForTimeout(300)

    // Simulate an old browser with a stale platform patch in OPFS; hydrate must
    // ignore it and keep using the latest image cordis.patch.yml.
    await expect.poll(async () => await freshPage.evaluate(async () => {
      try {
        const root = await navigator.storage.getDirectory()
        const home = await root.getDirectoryHandle('home', { create: true })
        const handle = await home.getFileHandle('cordis.patch.yml', { create: true })
        const writable = await handle.createWritable()
        await writable.write('- id: ui-brand-official\n  disabled: false\n')
        await writable.close()
        return true
      } catch (error) {
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      }
    }), { timeout: 20_000 }).toBe(true)

    await freshPage.reload({ waitUntil: 'domcontentloaded' })
    await dismissPreviewIfPresent(freshPage, 5_000)
    await expect(freshPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
    await expect.poll(defaultWorkspaceDir, { timeout: 15_000 }).toBe(true)
    // The stale OPFS patch must not enable the official brand plugin.
    await expect(freshPage.locator('[data-home-whale]')).toHaveCount(0)
    await expect(freshPage.locator('[data-miuagent-brand="wordmark"]')).toBeVisible()

    await sendMessage(freshPage, 'ordinary hello after empty workspace reload')
    await expect(freshPage.getByText('Mock reply: ordinary hello after empty workspace reload', { exact: false }))
      .toBeVisible({ timeout: 60_000 })
    const freshExpand = freshPage.locator('[data-sidebar-right-expand="true"]')
    if (await freshExpand.isVisible().catch(() => false)) await freshExpand.click()
    await expect(freshPage.getByRole('button', { name: /New terminal/i })).toBeVisible({ timeout: 20_000 })
    const pageText = await freshPage.locator('body').innerText()
    expect(pageText).not.toContain('working-directory')
    expect(pageText.toLowerCase()).not.toContain('directory does not exist')
    expect(errors).toEqual([])
  } finally {
    await freshContext.close()
  }
})

test('12. browser-native sharp shim decodes read_image to image/png 4x4', async ({ browser }) => {
  const sharpContext = await browser.newContext()
  const sharpPage = await sharpContext.newPage()
  const errors: string[] = []
  sharpPage.on('pageerror', error => { errors.push(error.message) })
  try {
    await bootAutoWorkspace(sharpPage)
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGP4z8DAAMb//0MZBDkA+EkT7YP5CsUAAAAASUVORK5CYII='
    const imagePath = `${DEFAULT_WORKSPACE}/e2e-meta.png`
    await sendMessage(sharpPage, `run bash: python3 -c "import base64; open('${imagePath}','wb').write(base64.b64decode('${pngB64}'))"`)
    await expect(sharpPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('Bash result:', { timeout: 120_000 })
    await sendMessage(sharpPage, `read image: ${imagePath}`)
    const readReply = sharpPage.getByText('Read image result:', { exact: false }).last()
    await expect(readReply).toBeVisible({ timeout: 120_000 })
    const replyText = await readReply.innerText()
    expect(replyText).toContain('image/png')
    expect(replyText).toContain('4x4')
    expect(replyText).not.toMatch(/cannot read|failed|ATTACHMENT_WRITE_FAILED/i)
    const body = await sharpPage.locator('body').innerText()
    expect(body).not.toContain('Unsupported or malformed image data')
    expect(body).not.toContain('MODEL_DOES_NOT_SUPPORT_IMAGES')
    expect(body).not.toContain('sharp')
    expect(errors).toEqual([])
  } finally {
    await sharpContext.close()
  }
})

test('13. enhanced shell commands work end-to-end in the browser Worker shell', async ({ browser }) => {
  const shellContext = await browser.newContext()
  const shellPage = await shellContext.newPage()
  const errors: string[] = []
  shellPage.on('pageerror', error => { errors.push(error.message) })
  try {
    await bootAutoWorkspace(shellPage)
    const command = [
      "printf 'one\\ntwo\\nthree\\nfour\\nfive\\n' > e2e-lines.txt",
      "printf 'alpha\\nbeta\\ngamma\\n' > e2e-a.txt",
      "printf 'alpha\\nBETA\\ngamma\\n' > e2e-b.txt",
      'mkdir -p e2e-dir/nested',
      "echo deep > e2e-dir/nested/deep.md",
      "echo skip > e2e-dir/skip.md",
      "echo HEAD; head -2 e2e-lines.txt; echo TAIL; tail -n +2 e2e-lines.txt; echo SED; sed -n '2,3p' e2e-lines.txt",
      'echo DIFF; diff -u e2e-a.txt e2e-b.txt; echo DIFF_DONE',
      'echo LS; ls -lh e2e-lines.txt; ls -d e2e-dir',
      "echo FIND; find e2e-dir -mindepth 1 -maxdepth 2 -iname '*.md' -not -name 'skip*'",
      'echo DU; du -sh e2e-dir',
      'echo TYPE; type diff; command -v uname; uname -sr',
    ].join('; ')
    await sendMessage(shellPage, `run bash: ${command}`)
    const reply = shellPage.getByText('Bash result:', { exact: false }).last()
    await expect(reply).toContainText('HEAD', { timeout: 60_000 })
    const text = await reply.innerText()
    expect(text).toContain('HEAD one two')
    expect(text).toContain('TAIL two three four five')
    expect(text).toContain('SED two three')
    expect(text).toContain('-beta')
    expect(text).toContain('+BETA')
    expect(text).toContain('e2e-lines.txt')
    expect(text).toContain('e2e-dir/nested/deep.md')
    expect(text).not.toContain('e2e-dir/skip.md')
    expect(text).toContain('e2e-dir')
    expect(text).toMatch(/diff is \S*diff/u)
    expect(text).toContain('uname')
    expect(text).toContain('Linux dsh-web-browser')

    await sendMessage(shellPage, 'run bash: python3 -c "data=bytes([0x89,0x50,0x4e,0x47,0,255,254,128])*15000; open(\'bin-src.dat\',\'wb\').write(data); print(\'BIN_OK\')"')
    await expect(shellPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('BIN_OK', { timeout: 120_000 })
    await sendMessage(shellPage, 'run bash: cp bin-src.dat bin-copy.dat; cp -r e2e-dir e2e-dir-copy; sha256sum bin-src.dat bin-copy.dat; base64 bin-src.dat > bin.b64; base64 -d bin.b64 | sha256sum; base64 -w 0 bin-copy.dat | base64 -d | sha256sum; test -f e2e-dir-copy/nested/deep.md && echo COPY_TREE_OK')
    const binaryReply = shellPage.getByText('Bash result:', { exact: false }).last()
    await expect(binaryReply).toContainText('COPY_TREE_OK', { timeout: 120_000 })
    const binaryText = await binaryReply.innerText()
    const hashes = [...binaryText.matchAll(/\b([0-9a-f]{64})\b/g)].map(match => match[1])
    expect(hashes.length).toBeGreaterThanOrEqual(4)
    expect(new Set(hashes).size).toBe(1)
    expect(errors).toEqual([])
  } finally {
    await shellContext.close()
  }
})

test('14. direct remote MCP uses Origin-bound vault refs, survives reload, and reports CORS errors with extension guidance', async ({ browser }) => {
  const directServer = await startMockMcpServer({ cors: true, token: 'direct-secret-123' })
  const noCorsServer = await startMockMcpServer({ cors: false, token: 'nocors-secret-456' })
  const mcpContext = await browser.newContext()
  const mcpPage = await mcpContext.newPage()
  const errors: string[] = []
  mcpPage.on('pageerror', error => { errors.push(error.message) })
  try {
    await bootAutoWorkspace(mcpPage)
    // Configure BYOK first so the remote MCP setup must coexist with the persisted key.
    await mcpPage.getByRole('button', { name: 'More menu' }).click()
    await mcpPage.getByRole('menuitem', { name: 'Settings' }).click()
    await expect(mcpPage.getByRole('button', { name: 'Models', exact: true })).toBeVisible()
    await mcpPage.getByRole('button', { name: 'Models', exact: true }).click()
    await mcpPage.getByRole('button', { name: /Edit DeepSeek API/ }).click()
    await mcpPage.locator('input[aria-label="API key"]').fill('test-key-mcp-regression-1')
    await mcpPage.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(mcpPage.getByText('Saved DeepSeek API', { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => (await readVault(mcpPage)).byokApiKey, { timeout: 15_000 }).toBe('test-key-mcp-regression-1')
    await mcpPage.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
    // Native Plugins → Connectors confirms the packed Connectors UI is enabled.
    await addMcpServerViaUi(mcpPage, 'directdemo', directServer.url, 'direct-secret-123')
    await expect.poll(() => directServer.requests.some(request => request.rpc === 'initialize'
      && request.auth === 'Bearer direct-secret-123'), { timeout: 30_000 }).toBe(true)
    // CORS-enabled MCP servers work directly with zero extension/banner noise.
    await expect(mcpPage.locator('#dsh-web-banner[data-kind="mcp-cors"]')).toHaveCount(0)

    // Refs live only in the private vault; the VFS profile keeps the template and OPFS never sees plaintext.
    const vault = await readVault(mcpPage)
    expect(vault.byokApiKey).toBe('test-key-mcp-regression-1')
    expect(vault.namedRefs).toEqual({
      MCP_DIRECTDEMO_TOKEN: { value: 'direct-secret-123', origins: [new URL(directServer.url).origin] },
    })
    const files = await readOpfs(mcpPage)
    expect(files.some(file => file.text.includes('direct-secret-123'))).toBe(false)
    const profile = files.find(file => file.path === 'home/profiles/web/cordis.patch.yml')
    expect(profile?.text).toContain('directdemo')
    expect(profile?.text).toContain('${credential:MCP_DIRECTDEMO_TOKEN}')

    // Execute the MCP echo tool through the mock model loop.
    await mcpPage.getByRole('button', { name: 'New Session' }).first().click()
    await expect(mcpPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    await sendMessage(mcpPage, 'run mcp: echo direct-hello')
    await expect(mcpPage.getByText('MCP echo: direct-hello', { exact: false }).last()).toBeVisible({ timeout: 60_000 })

    // Reload restores persisted vault namedRefs via the sentinel overlay and MCP reconnects.
    const beforeReload = directServer.requests.length
    await bootAfterReload(mcpPage)
    await expect.poll(() => directServer.requests.slice(beforeReload).some(request => request.rpc === 'initialize'
      && request.auth === 'Bearer direct-secret-123'), { timeout: 45_000 }).toBe(true)
    await mcpPage.getByRole('button', { name: 'New Session' }).first().click()
    await expect(mcpPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    await sendMessage(mcpPage, 'run mcp: echo after-reload')
    await expect(mcpPage.getByText('MCP echo: after-reload', { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    expect((await readOpfs(mcpPage)).some(file => file.text.includes('direct-secret-123'))).toBe(false)
    const reloadedVault = await readVault(mcpPage)
    expect(reloadedVault.byokApiKey).toBe('test-key-mcp-regression-1')
    expect(reloadedVault.namedRefs).toEqual({
      MCP_DIRECTDEMO_TOKEN: { value: 'direct-secret-123', origins: [new URL(directServer.url).origin] },
    })

    await openConnectorsTab(mcpPage)
    await mcpPage.getByRole('button', { name: 'Settings for directdemo' }).click()
    const directDetail = mcpPage.locator('[data-custom-server-page="directdemo"]')
    await expect(directDetail).toBeVisible({ timeout: 20_000 })
    await directDetail.getByRole('button', { name: 'Test connection' }).click()
    await expect(mcpPage.getByText(/Connected,\s*1\s+tools?/i)).toBeVisible({ timeout: 60_000 })

    // Rewriting the DeepSeek API key must keep the MCP namedRef intact.
    await mcpPage.getByRole('button', { name: 'More menu' }).click()
    await mcpPage.getByRole('menuitem', { name: 'Settings' }).click()
    await expect(mcpPage.getByRole('button', { name: 'Models', exact: true })).toBeVisible()
    await mcpPage.getByRole('button', { name: 'Models', exact: true }).click()
    await mcpPage.getByRole('button', { name: /Edit DeepSeek API/ }).click()
    await mcpPage.getByRole('button', { name: 'Replace API key' }).click()
    await mcpPage.locator('input[aria-label="API key"]').fill('test-key-mcp-regression-2')
    await mcpPage.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(mcpPage.getByText('Saved DeepSeek API', { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => (await readVault(mcpPage)).byokApiKey, { timeout: 15_000 }).toBe('test-key-mcp-regression-2')
    const keyChangedVault = await readVault(mcpPage)
    expect(keyChangedVault.namedRefs).toEqual({
      MCP_DIRECTDEMO_TOKEN: { value: 'direct-secret-123', origins: [new URL(directServer.url).origin] },
    })
    await mcpPage.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()

    // Deleting the only MCP server after a reload must clear its vault namedRefs too.
    await expect(directDetail).toBeVisible({ timeout: 20_000 })
    await directDetail.getByRole('button', { name: 'Delete', exact: true }).click()
    const removeDialog = mcpPage.getByRole('dialog')
    await expect(removeDialog).toBeVisible({ timeout: 10_000 })
    await removeDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(mcpPage.locator('[data-custom-server="directdemo"]')).toHaveCount(0, { timeout: 30_000 })
    await expect.poll(async () => (await readVault(mcpPage)).namedRefs, { timeout: 20_000 }).toEqual({})
    expect((await readVault(mcpPage)).byokApiKey).toBe('test-key-mcp-regression-2')

    // A server without CORS headers raises a dismissible on-demand banner as soon as the direct connect fails.
    await addMcpServerViaUi(mcpPage, 'nocors', noCorsServer.url, 'nocors-secret-456')
    const corsBanner = mcpPage.locator('#dsh-web-banner[data-kind="mcp-cors"]')
    await expect(corsBanner).toBeVisible({ timeout: 30_000 })
    const corsBannerText = await corsBanner.innerText()
    expect(corsBannerText).toContain(new URL(noCorsServer.url).origin)
    expect(corsBannerText).toContain('does not allow browser CORS')
    expect(corsBannerText).toContain('Companion extension')
    const installGuide = corsBanner.getByRole('link', { name: /Setup guide →/ })
    await expect(installGuide).toBeVisible()
    expect(await installGuide.getAttribute('href')).toBe('/#extension')

    // Switching dsh language live re-renders plugin copy, backup row and the visible banner.
    await mcpPage.getByRole('button', { name: 'More menu' }).click()
    await mcpPage.getByRole('menuitem', { name: 'Settings' }).click()
    await mcpPage.getByRole('button', { name: 'General', exact: true }).click()
    const mcpSettingsDialog = mcpPage.getByRole('dialog')
    const mcpEnglishLanguage = mcpSettingsDialog.getByRole('button', { name: 'English', exact: true })
    await expect(mcpEnglishLanguage).toBeVisible({ timeout: 20_000 })
    await mcpEnglishLanguage.click()
    await mcpPage.getByRole('menuitem', { name: '中文' }).click()
    await expect(corsBanner).toContainText('远程 MCP')
    await expect(corsBanner).toContainText('伴生扩展')
    const zhGuideLink = corsBanner.getByRole('link', { name: '安装指南 →' })
    await expect(zhGuideLink).toBeVisible()
    await expect(zhGuideLink).toHaveAttribute('href', '/zh#extension')
    await expect(corsBanner.getByRole('button', { name: '关闭提示' })).toBeVisible()
    await expect(mcpPage.getByText('本地备份', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(mcpPage.getByRole('button', { name: '导出备份', exact: true })).toBeVisible()
    const mcpChineseLanguage = mcpSettingsDialog.getByRole('button', { name: '中文', exact: true })
    await expect(mcpChineseLanguage).toBeVisible()
    await mcpChineseLanguage.click()
    await mcpPage.getByRole('menuitem', { name: 'English' }).click()
    await expect(corsBanner).toContainText('Remote MCP')
    await expect(corsBanner).toContainText('Companion extension')
    const enGuideLink = corsBanner.getByRole('link', { name: 'Setup guide →' })
    await expect(enGuideLink).toBeVisible()
    await expect(enGuideLink).toHaveAttribute('href', '/#extension')
    await expect(mcpPage.getByText('Local backup', { exact: true })).toBeVisible({ timeout: 20_000 })
    await mcpSettingsDialog.getByRole('button', { name: 'Close', exact: true }).dispatchEvent('click')
    await expect(mcpSettingsDialog).toHaveCount(0)

    await mcpPage.getByRole('button', { name: 'Settings for nocors' }).click()
    const detail = mcpPage.locator('[data-custom-server-page="nocors"]')
    await expect(detail).toBeVisible({ timeout: 20_000 })
    await detail.getByRole('button', { name: 'Test connection' }).click()
    const failed = mcpPage.getByText(/Test failed:/)
    await expect(failed).toBeVisible({ timeout: 60_000 })
    const failureText = await failed.innerText()
    expect(failureText).toMatch(/CORS/i)
    expect(failureText).toMatch(/Companion extension/i)

    // Dismissing suppresses repeat banners for the same origin on background retries/test clicks.
    await mcpPage.getByRole('button', { name: 'Dismiss notice' }).click()
    await expect(mcpPage.locator('#dsh-web-banner')).toHaveCount(0)
    await detail.getByRole('button', { name: 'Test connection' }).click()
    await expect(failed).toBeVisible({ timeout: 60_000 })
    await mcpPage.waitForTimeout(500)
    await expect(mcpPage.locator('#dsh-web-banner[data-kind="mcp-cors"]')).toHaveCount(0)

    // Deleting the server removes its row cleanly and prunes the blocked-origin state.
    await detail.getByRole('button', { name: 'Delete', exact: true }).click()
    const removeNocorsDialog = mcpPage.getByRole('dialog')
    await expect(removeNocorsDialog).toBeVisible({ timeout: 10_000 })
    await removeNocorsDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(mcpPage.locator('[data-custom-server="nocors"]')).toHaveCount(0, { timeout: 30_000 })
    await mcpPage.waitForTimeout(500)
    expect(errors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await mcpContext.close()
    await directServer.close()
    await noCorsServer.close()
  }
})

test('15. real MV3 companion extension bridges a no-CORS remote MCP server without gateway proxying', async () => {
  const extendedServer = await startMockMcpServer({
    cors: false, token: 'ext-secret-789', sseInitialize: true, sseToolsCall: true, sameOriginRedirect: true,
  })
  const crossOriginTarget = new URL(extendedServer.url).origin
  const crossRequests: string[] = []
  const crossRedirectServer = createServer((req, res) => {
    crossRequests.push(req.url ?? '/')
    req.resume()
    req.on('end', () => {
      res.writeHead(307, { location: `${crossOriginTarget}/mcp` })
      res.end()
    })
  })
  await new Promise<void>(resolvePromise => { crossRedirectServer.listen(0, '127.0.0.1', resolvePromise) })
  const crossAddress = crossRedirectServer.address()
  if (crossAddress === null || typeof crossAddress === 'string') throw new Error('cross-origin redirect server did not bind')
  const crossRedirectUrl = `http://127.0.0.1:${crossAddress.port}/mcp`
  const extensionPath = resolve(ROOT, 'extension')
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-web-extension-'))
  let extContext: BrowserContext | undefined
  try {
    extContext = await chromium.launchPersistentContext(userDataDir, {
      headless: true,
      ...(chromeExecutablePath() === undefined ? {} : { executablePath: chromeExecutablePath() as string }),
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--no-sandbox', '--enable-unsafe-extension-debugging'],
    })
    const extPage = await extContext.newPage()
    const errors: string[] = []
    extPage.on('pageerror', error => { errors.push(error.message) })
    const browserSession = await extContext.browser()?.newBrowserCDPSession()
    if (browserSession === undefined) throw new Error('persistent context did not expose a browser CDP session')
    const loaded = await browserSession.send('Extensions.loadUnpacked' as never, { path: extensionPath } as never) as { id?: string }
    expect(typeof loaded.id).toBe('string')

    await bootAutoWorkspace(extPage)
    // The page's startup ping/pong detects the content script before connecting the Host Worker.
    const pongVersion = await extPage.evaluate(() => new Promise<string | null>((resolvePromise) => {
      const id = `e2e-ping-${String(Date.now())}`
      const listener = (event: MessageEvent): void => {
        const data = event.data as Record<string, unknown> | null
        if (data?.channel === 'dsh-web-mcp-bridge' && data?.source === 'dsh-web-extension'
          && data?.type === 'pong' && data?.id === id) {
          window.removeEventListener('message', listener)
          resolvePromise(typeof data.version === 'string' ? data.version : null)
        }
      }
      window.addEventListener('message', listener)
      window.postMessage({ channel: 'dsh-web-mcp-bridge', source: 'dsh-web-page', type: 'ping', id }, window.location.origin)
      setTimeout(() => { window.removeEventListener('message', listener); resolvePromise(null) }, 2000)
    }))
    expect(pongVersion).toBe('0.1.2')

    // Extension service worker installed the scoped DNR session rule and supports regex filters.
    await expect.poll(() => extContext!.serviceWorkers().some(worker => worker.url().startsWith('chrome-extension://')), { timeout: 20_000 })
      .toBe(true)
    const extensionWorker = extContext.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://'))!
    const dnrState = await extensionWorker.evaluate(async () => {
      const api = (globalThis as unknown as { chrome?: { declarativeNetRequest?: {
        isRegexSupported?: (options: { regex: string; isCaseSensitive?: boolean }) => Promise<{ isSupported: boolean }>
        getSessionRules?: () => Promise<Array<{ id: number }>>
      } } }).chrome?.declarativeNetRequest
      if (api === undefined) return { hasApi: false, regexSupported: false, ruleIds: [] as number[] }
      const supported = api.isRegexSupported === undefined
        ? undefined
        : await api.isRegexSupported({ regex: '^https://example\\.com', isCaseSensitive: false })
      const rules = api.getSessionRules === undefined ? [] : await api.getSessionRules()
      return { hasApi: true, regexSupported: supported?.isSupported === true, ruleIds: rules.map(rule => rule.id) }
    })
    expect(dnrState.hasApi).toBe(true)
    expect(dnrState.regexSupported).toBe(true)
    expect(dnrState.ruleIds).toContain(1)

    await addMcpServerViaUi(extPage, 'extdemo', extendedServer.url, 'ext-secret-789')
    await expect.poll(() => extendedServer.requests.some(request => request.rpc === 'initialize'
      && request.auth === 'Bearer ext-secret-789'), { timeout: 30_000 }).toBe(true)
    expect(extendedServer.requests.some(request => request.path === '/mcp/'
      && request.rpc === 'initialize' && request.auth === 'Bearer ext-secret-789')).toBe(true)
    expect(extendedServer.requests.some(request =>
      typeof request.origin === 'string' && request.origin.startsWith('chrome-extension://'))).toBe(true)

    // Explicit probe over SSE initialize/tools-list (first event then EOF) must
    // cancel cleanly without leaking late dsh-web:* frames into the worker tunnel.
    await extPage.getByRole('button', { name: 'Settings for extdemo' }).click()
    const extDetail = extPage.locator('[data-custom-server-page="extdemo"]')
    await expect(extDetail).toBeVisible({ timeout: 20_000 })
    await extDetail.getByRole('button', { name: 'Test connection' }).click()
    await expect(extPage.getByText(/Connected,\s*1\s+tools?/i)).toBeVisible({ timeout: 60_000 })
    await expect(extPage.getByText(/Test failed:/)).toHaveCount(0)
    expect(await extPage.locator('body').innerText()).not.toContain('unknown frame type')
    await expect(extPage.locator('#dsh-web-banner[data-kind="mcp-cors"]')).toHaveCount(0)

    await extPage.getByRole('button', { name: 'New Session' }).first().click()
    await expect(extPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    await sendMessage(extPage, 'run mcp: echo extension-hello')
    await expect(extPage.getByText('MCP echo: extension-hello', { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    expect(extendedServer.requests.some(request => request.rpc === 'tools/call')).toBe(true)
    expect(extendedServer.requests.every(request => request.cookie === undefined)).toBe(true)

    // Strict same-origin only: a cross-origin 307 redirect is rejected without contacting its target.
    const requestsBeforeCrossOrigin = extendedServer.requests.length
    await addMcpServerViaUi(extPage, 'extcross', crossRedirectUrl, 'ext-secret-789')
    await extPage.getByRole('button', { name: 'Settings for extcross' }).click()
    const crossDetail = extPage.locator('[data-custom-server-page="extcross"]')
    await expect(crossDetail).toBeVisible({ timeout: 20_000 })
    await crossDetail.getByRole('button', { name: 'Test connection' }).click()
    const crossFailed = extPage.getByText(/Test failed:/)
    await expect(crossFailed).toBeVisible({ timeout: 60_000 })
    await expect(crossFailed).toContainText(/cross-origin redirect/i)
    expect(crossRequests[0]).toBe('/mcp')
    expect(extendedServer.requests.length).toBe(requestsBeforeCrossOrigin)
    expect(errors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await extContext?.close().catch(() => {})
    rmSync(userDataDir, { recursive: true, force: true })
    crossRedirectServer.closeAllConnections?.()
    await new Promise<void>(resolvePromise => { crossRedirectServer.close(() => resolvePromise()) })
    await extendedServer.close()
  }
})


test('16. Settings Data management exports and restores a local full backup while preserving vault keys and /dsh/local isolation', async ({ browser }) => {
  const backupContext = await browser.newContext({ acceptDownloads: true })
  const backupPage = await backupContext.newPage()
  const errors: string[] = []
  backupPage.on('pageerror', error => { errors.push(error.message) })
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-web-backup-e2e-'))
  const badPath = join(tempDir, 'not-a-backup.txt')
  writeFileSync(badPath, 'definitely not a gzip tar archive')
  try {
    await bootAutoWorkspace(backupPage)

    // Real session + workspace file, plus a BYOK key in the private vault.
    await sendMessage(backupPage, 'run bash: echo backup-payload-243 > backup-e2e.txt; echo BACKUP_WRITTEN')
    await expect(backupPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('BACKUP_WRITTEN', { timeout: 120_000 })
    await expect.poll(async () => {
      const files = await readOpfs(backupPage)
      return files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/backup-e2e.txt')?.text ?? ''
    }, { timeout: 20_000 }).toContain('backup-payload-243')

    await backupPage.getByRole('button', { name: 'More menu' }).click()
    await backupPage.getByRole('menuitem', { name: 'Settings' }).click()
    await expect(backupPage.getByRole('button', { name: 'Models', exact: true })).toBeVisible()
    await backupPage.getByRole('button', { name: 'Models', exact: true }).click()
    await backupPage.getByRole('button', { name: /Edit DeepSeek API/ }).click()
    await backupPage.locator('input[aria-label="API key"]').fill('test-key-backup-243')
    await backupPage.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(backupPage.getByText('Saved DeepSeek API', { exact: false })).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => (await readVault(backupPage)).byokApiKey, { timeout: 15_000 })
      .toBe('test-key-backup-243')

    await backupPage.getByRole('button', { name: 'General', exact: true }).click()
    await expect(backupPage.getByText('Data management', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(backupPage.getByText('Local backup', { exact: true })).toBeVisible()
    const exportButton = backupPage.getByRole('button', { name: 'Export backup', exact: true })
    const importButton = backupPage.getByRole('button', { name: 'Import backup', exact: true })
    await expect(exportButton).toBeVisible()
    await expect(importButton).toBeVisible()

    const [download] = await Promise.all([
      backupPage.waitForEvent('download', { timeout: 30_000 }),
      exportButton.click(),
    ])
    const filename = download.suggestedFilename()
    expect(filename).toMatch(/^miuagent-backup-\d{8}-\d{6}\.tar\.gz$/u)
    await expect(backupPage.locator('.miu-backup-note[role="status"]')).toContainText('Backup downloaded')
    const backupPath = await download.path()
    expect(backupPath).not.toBeNull()
    const tarEntries = parseBackupTarEntries(new Uint8Array(gunzipSync(readFileSync(backupPath as string))))
    const names = tarEntries.map(entry => entry.name)
    expect(names).toContain('workspace/deepseek-harness/default-workspace/backup-e2e.txt')
    expect(names.some(name => name.startsWith('home/sessions/') && name.endsWith('.jsonl'))).toBe(true)
    expect(names.some(name => name === 'home/.credentials.yaml' || name.startsWith('home/.credentials.yaml.'))).toBe(false)
    expect(names.some(name => name === 'home/cordis.patch.yml' || name.startsWith('home/cordis.patch.yml.'))).toBe(false)
    expect(names.some(name => name.includes('dsh/local'))).toBe(false)
    expect(names.every(name => name.startsWith('home/') || name.startsWith('workspace/'))).toBe(true)
    const exportedText = tarEntries
      .filter(entry => !entry.directory)
      .map(entry => new TextDecoder().decode(entry.bytes))
      .join('\n')
    expect(exportedText).not.toContain('test-key-backup-243')
    expect(exportedText).not.toContain('test-key-byok')

    // Invalid archive: confirm -> inline error, no reload, OPFS untouched.
    const fileInput = backupPage.locator('.miu-backup-row input[type="file"]')
    await backupPage.evaluate(() => {
      ;(window as unknown as { __dshBackupNoReload?: string }).__dshBackupNoReload = 'kept'
    })
    backupPage.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('overwrite all current sessions')
      void dialog.accept()
    })
    await fileInput.setInputFiles(badPath)
    const alert = backupPage.locator('.miu-backup-note[role="alert"]')
    await expect(alert).toBeVisible({ timeout: 20_000 })
    await expect(alert).toContainText(/not a valid \.tar\.gz archive/i)
    expect(await backupPage.evaluate(() =>
      (window as unknown as { __dshBackupNoReload?: string }).__dshBackupNoReload)).toBe('kept')
    expect((await readOpfs(backupPage))
      .find(file => file.path === 'workspace/deepseek-harness/default-workspace/backup-e2e.txt')?.text)
      .toContain('backup-payload-243')

    // Simulate remote/new-device state: mutate the OPFS workspace file, then
    // cancel the confirm once and verify nothing is restored or reloaded.
    await backupPage.evaluate(async () => {
      let directory = await navigator.storage.getDirectory()
      for (const segment of ['workspace', 'deepseek-harness', 'default-workspace']) {
        directory = await directory.getDirectoryHandle(segment)
      }
      const handle = await directory.getFileHandle('backup-e2e.txt')
      const writable = await handle.createWritable()
      await writable.write('modified-after-export')
      await writable.close()
    })
    backupPage.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('overwrite all current sessions')
      void dialog.dismiss()
    })
    await fileInput.setInputFiles(backupPath as string)
    await backupPage.waitForTimeout(700)
    expect(await backupPage.evaluate(() =>
      (window as unknown as { __dshBackupNoReload?: string }).__dshBackupNoReload)).toBe('kept')
    expect((await readOpfs(backupPage))
      .find(file => file.path === 'workspace/deepseek-harness/default-workspace/backup-e2e.txt')?.text)
      .toBe('modified-after-export')

    // Same file re-selected after value reset, confirm accepted -> restore + auto reload.
    const reloadPromise = backupPage.waitForEvent('load', { timeout: 60_000 })
    backupPage.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('overwrite all current sessions')
      void dialog.accept()
    })
    await fileInput.setInputFiles(backupPath as string)
    await reloadPromise
    await dismissPreviewIfPresent(backupPage, 5_000)
    await expect(backupPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })

    await expect.poll(async () => {
      const files = await readOpfs(backupPage)
      return files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/backup-e2e.txt')?.text ?? ''
    }, { timeout: 20_000 }).toContain('backup-payload-243')
    const restored = await readOpfs(backupPage)
    expect(restored.some(file => file.path.startsWith('home/sessions/')
      && file.path.endsWith('.jsonl')
      && file.text.includes('backup-payload-243'))).toBe(true)
    expect((await readVault(backupPage)).byokApiKey).toBe('test-key-backup-243')
    await expect(backupPage.getByText('BACKUP_WRITTEN', { exact: false }).first()).toBeVisible({ timeout: 30_000 })

    // The restored worker and default workspace accept a fresh turn.
    await sendMessage(backupPage, 'after backup restore ping')
    await expect(backupPage.getByText('Mock reply: after backup restore ping', { exact: false }))
      .toBeVisible({ timeout: 60_000 })
    expect(errors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await backupContext.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('17. Pyodide offline on-demand wheel loading verifies 59 packages, lazy CJK font loading, static/dynamic replay, zero false downloads, and fetch lock', async ({ browser }) => {
  test.setTimeout(420_000)
  const wheelContext = await browser.newContext()
  const wheelPage = await wheelContext.newPage()
  const errors: string[] = []
  const external: string[] = []
  const wheelRequests: Array<{ url: string; status?: number; cacheControl?: string | null }> = []
  const fontRequests: Array<{ url: string; status?: number; cacheControl?: string | null }> = []
  wheelPage.on('pageerror', error => { errors.push(error.message) })
  wheelPage.on('request', request => {
    const url = request.url()
    if (url.includes('/pyodide/wheels/')) wheelRequests.push({ url })
    if (url.includes('/pyodide/fonts/')) fontRequests.push({ url })
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) external.push(url)
  })
  wheelPage.on('response', response => {
    const url = response.url()
    const bucket = url.includes('/pyodide/wheels/') ? wheelRequests
      : url.includes('/pyodide/fonts/') ? fontRequests : undefined
    if (bucket === undefined) return
    const entry = bucket.find(item => item.url === url && item.status === undefined)
    if (entry !== undefined) {
      entry.status = response.status()
      entry.cacheControl = response.headers()['cache-control']
    }
  })
  const requestedWheel = (needle: string): boolean => wheelRequests.some(item => item.url.includes(needle))
  try {
    await bootAutoWorkspace(wheelPage)
    expect(wheelRequests).toHaveLength(0)
    expect(fontRequests).toHaveLength(0)

    const stdlibText = await runPythonSource(wheelPage, 'print(1+1)', /Bash result:\s*2\b/u)
    expect(stdlibText).not.toContain('Loading')
    expect(stdlibText).toMatch(/Bash result:\s*2\b/u)
    expect(wheelRequests).toHaveLength(0)

    await sendMessage(wheelPage, "run bash: mkdir -p filecheck && printf \"from pathlib import Path\\nprint('PYFILE_OK', __file__, Path(__file__).resolve().parent.name)\\n\" > filecheck/run.py && python3 filecheck/run.py")
    const pyFileReply = wheelPage.getByText('Bash result:', { exact: false }).last()
    await expect(pyFileReply).toContainText('PYFILE_OK', { timeout: 60_000 })
    const pyFileText = await pyFileReply.innerText()
    expect(pyFileText).toContain('PYFILE_OK /dsh/workspace/deepseek-harness/default-workspace/filecheck/run.py filecheck')
    expect(pyFileText).not.toContain('NameError')
    expect(wheelRequests).toHaveLength(0)

    // Cold-start dynamic probe: no static import of lzma/sqlite3; replay resets
    // stdout so the final result contains only the successful attempt.
    const dynamicText = await runPythonSource(wheelPage, [
      "for m in ['lzma', 'sqlite3']:",
      '    __import__(m)',
      "    print('OK ' + m)",
    ].join('\n'), 'OK sqlite3')
    expect(dynamicText).toContain('OK lzma')
    expect(dynamicText).toContain('OK sqlite3')
    expect(dynamicText).not.toContain('ModuleNotFoundError')
    expect(dynamicText).not.toContain('Traceback')
    expect(dynamicText.match(/OK lzma/g)).toHaveLength(1)
    await expect.poll(() => requestedWheel('lzma-1.0.0')).toBe(true)
    await expect.poll(() => requestedWheel('sqlite3-1.0.0')).toBe(true)

    const tzText = await runPythonSource(wheelPage, [
      'from zoneinfo import ZoneInfo',
      'from datetime import datetime',
      "print(datetime(2026, 1, 15, 12, tzinfo=ZoneInfo('America/New_York')).strftime('%Z'))",
    ].join('\n'), 'EST')
    expect(tzText).toContain('EST')
    await expect.poll(() => requestedWheel('tzdata-2025.3-py2.py3-none-any.whl')).toBe(true)

    // Unrun probe scripts in the workspace must not cause false-positive wheel downloads.
    await sendMessage(wheelPage, "run bash: printf \"import importlib\\nimportlib.import_module('pymupdf')\\n\" > unused_probe.py; echo UNUSED_PROBE_WRITTEN")
    await expect(wheelPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('UNUSED_PROBE_WRITTEN', { timeout: 60_000 })
    const cleanText = await runPythonSource(wheelPage, "print('CLEAN')", /Bash result:\s*CLEAN/u)
    expect(cleanText).toContain('CLEAN')
    expect(requestedWheel('pymupdf')).toBe(false)

    const sqliteBs4Text = await runPythonSource(wheelPage, [
      'import sqlite3',
      "c = sqlite3.connect(':memory:')",
      "c.execute('create table t(x)')",
      "c.execute('insert into t values (42)')",
      "print(c.execute('select x from t').fetchone()[0])",
      'from bs4 import BeautifulSoup',
      "print(BeautifulSoup('<p>OK</p>', 'html.parser').p.text)",
    ].join('\n'), 'OK')
    expect(sqliteBs4Text).toContain('42')
    expect(sqliteBs4Text).toContain('OK')
    const afterBs4 = wheelRequests.map(item => item.url)
    expect(afterBs4.some(url => url.includes('sqlite3-1.0.0'))).toBe(true)
    expect(afterBs4.some(url => url.includes('beautifulsoup4-4.13.3'))).toBe(true)
    expect(afterBs4.some(url => url.includes('soupsieve-2.6'))).toBe(true)
    expect(afterBs4.some(url => url.includes('typing_extensions-4.15.0'))).toBe(true)
    expect(afterBs4.some(url => url.includes('lxml-6.0.2'))).toBe(false)

    // Same resident Worker: the second bs4 run requests lxml, safely reloads
    // the pure-Python bs4 modules, and replays cleanly.
    const bs4Lxml = await runPythonSource(wheelPage, [
      'from bs4 import BeautifulSoup',
      "print(BeautifulSoup('<p>lxml-ok</p>', 'lxml').p.text)",
    ].join('\n'), 'lxml-ok')
    expect(bs4Lxml).toContain('lxml-ok')
    expect(bs4Lxml).not.toContain('Traceback')
    expect(bs4Lxml).not.toContain('FeatureNotFound')
    await expect.poll(() => requestedWheel('lxml-6.0.2')).toBe(true)

    // Zero false-positive heavy downloads from ordinary pandas scripts.
    const pandasPlain = await runPythonSource(wheelPage, [
      'import pandas as pd',
      "print(pd.DataFrame({'a': [1]}).shape)",
    ].join('\n'), '(1, 1)')
    expect(pandasPlain).toContain('(1, 1)')
    expect(requestedWheel('pyarrow')).toBe(false)
    await sendMessage(wheelPage, 'run bash: python3 -c "import pandas as pd; 1/0"')
    const zeroDivReply = wheelPage.getByText('Bash result:', { exact: false }).last()
    await expect(zeroDivReply).toContainText('ZeroDivisionError', { timeout: 120_000 })
    expect(requestedWheel('pyarrow')).toBe(false)

    const pandasText = await runPythonSource(wheelPage, [
      'import pandas as pd',
      "df = pd.DataFrame({'a': [1, 2]})",
      "path = 'e2e.xlsx'",
      'df.to_excel(path, index=False)',
      "print(pd.read_excel(path)['a'].sum())",
      "print(pd.Timestamp('2026-01-01', tz='America/New_York').tzinfo.zone)",
    ].join('\n'), 'America/New_York')
    expect(pandasText).toContain('3')
    expect(pandasText).toContain('America/New_York')

    // Implicit runtime import: pandas requests pyarrow on the first parquet use.
    const parquetText = await runPythonSource(wheelPage, [
      'import pandas as pd',
      "df = pd.DataFrame({'a': [1, 2], 'b': ['x', 'y']})",
      "df.to_parquet('/tmp/e2e-parquet.parquet')",
      "back = pd.read_parquet('/tmp/e2e-parquet.parquet')",
      "print('PARQUET_OK', int(back['a'].sum()), list(back['b']))",
    ].join('\n'), 'PARQUET_OK 3')
    expect(parquetText).toContain("['x', 'y']")
    expect(parquetText).not.toContain('ImportError')
    expect(parquetText).not.toContain('Traceback')
    await expect.poll(() => requestedWheel('pyarrow-22.0.0')).toBe(true)

    // Seaborn barplot does not pull scipy; kdeplot cumulative triggers scipy,
    // pure-Python seaborn reload, and a clean replay with a non-empty PNG.
    const seabornBar = await runPythonSource(wheelPage, [
      'import matplotlib',
      "matplotlib.use('Agg')",
      'import matplotlib.pyplot as plt',
      'import pandas as pd',
      'import seaborn as sns',
      "sns.barplot(data=pd.DataFrame({'x': ['a', 'b'], 'y': [1, 2]}), x='x', y='y')",
      "plt.savefig('seaborn-bar.png')",
      "print('SEABORN_BAR_OK')",
    ].join('\n'), 'SEABORN_BAR_OK')
    expect(seabornBar).toContain('SEABORN_BAR_OK')
    expect(requestedWheel('scipy-1.14.1')).toBe(false)

    const seabornKde = await runPythonSource(wheelPage, [
      'import matplotlib',
      "matplotlib.use('Agg')",
      'import matplotlib.pyplot as plt',
      'import numpy as np',
      'import seaborn as sns',
      'sns.kdeplot(data=np.linspace(0, 1, 20), cumulative=True)',
      "plt.savefig('seaborn-kde.png')",
      'import os',
      "print('SEABORN_KDE_BYTES', os.path.getsize('seaborn-kde.png') > 0)",
    ].join('\n'), 'SEABORN_KDE_BYTES True')
    expect(seabornKde).toContain('SEABORN_KDE_BYTES True')
    expect(seabornKde).not.toContain('RuntimeError')
    expect(seabornKde).not.toContain('Traceback')
    await expect.poll(() => requestedWheel('scipy-1.14.1')).toBe(true)

    const plotText = await runPythonSource(wheelPage, [
      'import matplotlib',
      "matplotlib.use('Agg')",
      'import matplotlib.pyplot as plt',
      'plt.plot([1, 2], [3, 4])',
      "plt.savefig('chart.png')",
      'import os',
      "dirty = [os.path.join(r, f) for r, _d, fs in os.walk('/dsh/tmp') for f in fs if 'matplotlib' in f or 'fontlist' in f]",
      "print('TMP_DIRTY', dirty)",
      "print('CHART_OK')",
    ].join('\n'), 'CHART_OK')
    expect(plotText).toContain('CHART_OK')
    expect(plotText).toContain('TMP_DIRTY []')
    expect(plotText).not.toContain('permission denied')
    expect(fontRequests).toHaveLength(0)

    const docsText = await runPythonSource(wheelPage, [
      'from docx import Document',
      "d = Document(); d.add_paragraph('DOCX_OK'); d.save('e2e.docx')",
      "print(Document('e2e.docx').paragraphs[0].text)",
      'from pptx import Presentation',
      'p = Presentation(); slide = p.slides.add_slide(p.slide_layouts[6])',
      "box = slide.shapes.add_textbox(0, 0, 1000000, 1000000); box.text_frame.text = 'PPTX_OK'",
      "p.save('e2e.pptx')",
      "print(Presentation('e2e.pptx').slides[0].shapes[0].text_frame.text)",
      'from pypdf import PdfWriter, PdfReader',
      'w = PdfWriter(); w.add_blank_page(width=200, height=200); w.write("e2e-pypdf.pdf")',
      "print(len(PdfReader('e2e-pypdf.pdf').pages))",
    ].join('\n'), 'PPTX_OK')
    expect(docsText).toContain('DOCX_OK')
    expect(docsText).toContain('PPTX_OK')
    expect(docsText).toContain('1')
    expect(docsText).not.toContain('permission denied')

    const miscText = await runPythonSource(wheelPage, [
      'import lzma',
      "print(lzma.decompress(lzma.compress(b'LZMA_OK')).decode())",
      'import yaml',
      "print(yaml.safe_load('a: 1')['a'])",
      'from jinja2 import Template',
      "print(Template('Hello {{ name }}').render(name='JINJA_OK'))",
      'import tabulate',
      "print(tabulate.tabulate([[1, 2]], headers=['a', 'b']).splitlines()[0])",
      'import markdown',
      "print(markdown.markdown('# MD_OK').replace('<', '[').replace('>', ']'))",
    ].join('\n'), 'MD_OK')
    expect(miscText).toContain('LZMA_OK')
    expect(miscText).toContain('JINJA_OK')
    expect(miscText).toContain('MD_OK')

    // Implicit stdlib dependency: tarfile uses xz without importing lzma in user code.
    const tarXz = await runPythonSource(wheelPage, [
      'import tarfile, io',
      "payload = b'TARXZ_OK'",
      "with tarfile.open('/tmp/e2e-tar.tar.xz', 'w:xz') as tf:",
      "    info = tarfile.TarInfo('a.txt')",
      '    info.size = len(payload)',
      '    tf.addfile(info, io.BytesIO(payload))',
      "with tarfile.open('/tmp/e2e-tar.tar.xz', 'r:xz') as tf:",
      "    print('TARXZ_OK', tf.extractfile('a.txt').read().decode())",
    ].join('\n'), 'TARXZ_OK TARXZ_OK')
    expect(tarXz).toContain('TARXZ_OK TARXZ_OK')
    expect(tarXz).not.toContain('Traceback')

    // Scientific stack: scipy, scikit-learn, statsmodels, sympy, networkx.
    const scienceText = await runPythonSource(wheelPage, [
      'import numpy as np',
      'from scipy import stats',
      "print('SCIPY_OK', bool(stats.ttest_ind([1, 2, 3], [2, 3, 4]).pvalue > 0))",
      'from sklearn.linear_model import LinearRegression',
      'lr = LinearRegression().fit(np.array([[0.0], [1.0], [2.0]]), np.array([0.0, 2.0, 4.0]))',
      "print('SKLEARN_OK', round(float(lr.predict([[3.0]])[0]), 3))",
      'import statsmodels.api as sm',
      "fit = sm.OLS(np.array([0.0, 2.0, 4.0]), sm.add_constant(np.array([0.0, 1.0, 2.0]))).fit()",
      "print('STATSMODELS_OK', round(float(fit.params[1]), 3))",
      'import sympy as sp',
      "x = sp.symbols('x')",
      "print('SYMPY_OK', sp.diff(x**3, x))",
      'import networkx as nx',
      "print('NETWORKX_OK', nx.shortest_path(nx.path_graph(4), 0, 3))",
    ].join('\n'), 'NETWORKX_OK [0, 1, 2, 3]')
    expect(scienceText).toContain('SCIPY_OK True')
    expect(scienceText).toContain('SKLEARN_OK 6.0')
    expect(scienceText).toContain('STATSMODELS_OK 2.0')
    expect(scienceText).toContain('SYMPY_OK 3*x**2')
    expect(scienceText).toContain('NETWORKX_OK [0, 1, 2, 3]')
    expect(scienceText).not.toContain('Traceback')

    // PDF generation/extraction: reportlab + PyMuPDF (fitz) and fpdf2.
    const pdfToolText = await runPythonSource(wheelPage, [
      'from reportlab.pdfgen import canvas',
      "c = canvas.Canvas('/tmp/e2e-rl.pdf')",
      "c.drawString(72, 720, 'RL_TEXT_MARKER')",
      'c.save()',
      'import fitz',
      "doc = fitz.open('/tmp/e2e-rl.pdf')",
      "print('PYMUPDF_OK', 'RL_TEXT_MARKER' in doc[0].get_text())",
      'doc.close()',
      'from fpdf import FPDF',
      'pdf = FPDF()',
      'pdf.add_page()',
      "pdf.set_font('Helvetica', size=12)",
      "pdf.cell(40, 10, 'FP_ONE')",
      "pdf.output('/tmp/e2e-fp.pdf')",
      'import os',
      "print('FPDF_OK', os.path.getsize('/tmp/e2e-fp.pdf') > 0)",
    ].join('\n'), 'FPDF_OK True')
    expect(pdfToolText).toContain('PYMUPDF_OK True')
    expect(pdfToolText).toContain('FPDF_OK True')
    expect(pdfToolText).not.toContain('Traceback')

    // Explicit CJK TTF font path: reportlab generates a real Chinese PDF with
    // curly quotes and bullets, requesting only NotoSerifSC-Regular.ttf.
    const cjkPdfText = await runPythonSource(wheelPage, [
      'from reportlab.pdfgen import canvas',
      'from reportlab.pdfbase import pdfmetrics',
      'from reportlab.pdfbase.ttfonts import TTFont',
      "font_path = '/usr/share/fonts/cjk/NotoSerifSC-Regular.ttf'",
      "pdfmetrics.registerFont(TTFont('NotoSerifSC', font_path))",
      "c = canvas.Canvas('/tmp/e2e-cjk-font.pdf')",
      "c.setFont('NotoSerifSC', 18)",
      "c.drawString(72, 720, '中文报告 ’ •')",
      'c.save()',
      'import fitz',
      "doc = fitz.open('/tmp/e2e-cjk-font.pdf')",
      "text = doc[0].get_text()",
      "print('CJK_PDF_OK', '中文' in text, '’' in text, '•' in text)",
      'doc.close()',
    ].join('\n'), 'CJK_PDF_OK True True True')
    expect(cjkPdfText).toContain('CJK_PDF_OK True True True')
    expect(cjkPdfText).not.toContain('Traceback')
    const cjkFontFile = PYODIDE_FONT_FILES['NotoSerifSC-Regular.ttf'] as string
    expect(cjkFontFile).toBeDefined()
    expect(fontRequests).toHaveLength(1)
    expect(fontRequests[0]?.url).toBe(`${BASE_URL}/pyodide/${cjkFontFile}`)
    for (const name of Object.keys(PYODIDE_FONT_FILES)) {
      if (name === 'NotoSerifSC-Regular.ttf') continue
      expect(fontRequests.some(item => item.url.includes(PYODIDE_FONT_FILES[name] as string)), name).toBe(false)
    }
    // Pydantic, orjson, msgpack, regex, tqdm, and python-calamine.
    const extraText = await runPythonSource(wheelPage, [
      'from pydantic import BaseModel',
      'class M(BaseModel):',
      '    a: int',
      "print('PYDANTIC_OK', M(a=7).model_dump_json())",
      'import orjson',
      "print('ORJSON_OK', orjson.loads(orjson.dumps({'ok': 1}))['ok'])",
      'import msgpack',
      "print('MSGPACK_OK', msgpack.unpackb(msgpack.packb({'x': 2}), raw=False)['x'])",
      'import regex',
      "print('REGEX_OK', bool(regex.match(r'\\p{L}+', 'abc')))",
      'import tqdm',
      "print('TQDM_OK', tqdm.__version__)",
      'import pandas as pd',
      "pd.DataFrame({'a': [1, 2], 'b': ['x', 'y']}).to_excel('/tmp/e2e-calamine.xlsx', index=False)",
      'from python_calamine import CalamineWorkbook',
      "wb = CalamineWorkbook.from_path('/tmp/e2e-calamine.xlsx')",
      'rows = wb.get_sheet_by_name(wb.sheet_names[0]).to_python()',
      "print('CALAMINE_OK', rows[0][:2])",
    ].join('\n'), 'CALAMINE_OK')
    expect(extraText).toContain('PYDANTIC_OK {"a":7}')
    expect(extraText).toContain('ORJSON_OK 1')
    expect(extraText).toContain('MSGPACK_OK 2')
    expect(extraText).toContain('REGEX_OK True')
    expect(extraText).toContain('TQDM_OK')
    expect(extraText).toContain('CALAMINE_OK')
    expect(extraText).not.toContain('Traceback')

    const fetchText = await runPythonSource(wheelPage, [
      'import js',
      'try:',
      "    js.fetch('https://example.com')",
      "    print('FETCH_OPEN')",
      'except BaseException:',
      "    print('FETCH_BLOCKED')",
    ].join('\n'), 'FETCH_BLOCKED')
    expect(fetchText).toContain('FETCH_BLOCKED')

    const expectedWheelFiles = Object.keys(PYODIDE_WHEELS_INTEGRITY)
    expect(expectedWheelFiles).toHaveLength(59)
    await expect.poll(() => wheelRequests.length, { timeout: 60_000 }).toBe(59)
    const expectedWheels = expectedWheelFiles.map(key => `${BASE_URL}/pyodide/${key}`)
    expect(new Set(wheelRequests.map(item => item.url))).toEqual(new Set(expectedWheels))
    for (const request of wheelRequests) {
      expect(request.status, request.url).toBe(200)
      expect(request.cacheControl, request.url).toBe('public, max-age=31536000, immutable')
    }
    expect(fontRequests).toHaveLength(1)
    for (const request of fontRequests) {
      expect(request.status, request.url).toBe(200)
      expect(request.cacheControl, request.url).toBe('public, max-age=31536000, immutable')
    }
    await expect.poll(async () => {
      const files = await readOpfs(wheelPage)
      const chart = files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/chart.png')
      return chart?.bytes.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10'
    }, { timeout: 20_000 }).toBe(true)
    const files = await readOpfs(wheelPage)
    const chart = files.find(file => file.path === 'workspace/deepseek-harness/default-workspace/chart.png')
    expect(chart?.bytes.slice(0, 8)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(files.some(file => file.path.includes('matplotlib') || file.path.includes('fontlist'))).toBe(false)
    // CJK font bytes stay in the sandbox outside /dsh and never enter OPFS.
    expect(files.some(file =>
      file.path.includes('/usr/share/fonts') || file.path.includes('NotoSerifSC') || /\.ttf$/iu.test(file.path))).toBe(false)
    expect(external).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await wheelContext.close()
  }
})

test('18. real PDF document_render resolves office skill, lazily loads same-origin PDF.js worker, composes pages, and reports broken PDFs', async ({ browser }) => {
  test.setTimeout(240_000)
  const pdfContext = await browser.newContext()
  const pdfPage = await pdfContext.newPage()
  const errors: string[] = []
  const external: string[] = []
  const pdfRequests: Array<{ url: string; status?: number; cacheControl?: string | null }> = []
  pdfPage.on('pageerror', error => { errors.push(error.message) })
  pdfPage.on('request', request => {
    const url = request.url()
    if (url.includes('/pdfjs/')) pdfRequests.push({ url })
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) external.push(url)
  })
  pdfPage.on('response', response => {
    if (!response.url().includes('/pdfjs/')) return
    const entry = pdfRequests.find(item => item.url === response.url() && item.status === undefined)
    if (entry !== undefined) {
      entry.status = response.status()
      entry.cacheControl = response.headers()['cache-control']
    }
  })
  try {
    await bootAutoWorkspace(pdfPage)
    expect(pdfRequests).toHaveLength(0)

    const goodB64 = Buffer.from(buildMinimalTwoPagePdf()).toString('base64')
    const brokenB64 = Buffer.from('not a pdf document').toString('base64')
    const written = await runPythonSource(pdfPage, [
      'import base64',
      `open('sample.pdf', 'wb').write(base64.b64decode('${goodB64}'))`,
      `open('broken.pdf', 'wb').write(base64.b64decode('${brokenB64}'))`,
      "print('PDF_WRITTEN')",
    ].join('\n'), 'PDF_WRITTEN')
    expect(written).toContain('PDF_WRITTEN')
    expect(written).not.toContain('permission denied')

    await sendMessage(pdfPage, 'load skill: office')
    await expect(pdfPage.getByText('Skill result:', { exact: false }).last())
      .toBeVisible({ timeout: 120_000 })

    // Simulate a background tab: rAF never fires until we restore it below.
    await pdfPage.evaluate(() => {
      const state = window as unknown as {
        __dshOriginalRaf?: typeof window.requestAnimationFrame
        __dshBlockedRafCalls?: number
        __dshBlockedPdfRafCalls?: number
      }
      state.__dshOriginalRaf = window.requestAnimationFrame
      state.__dshBlockedRafCalls = 0
      state.__dshBlockedPdfRafCalls = 0
      window.requestAnimationFrame = ((_callback: FrameRequestCallback): number => {
        state.__dshBlockedRafCalls = (state.__dshBlockedRafCalls ?? 0) + 1
        const stack = new Error().stack ?? ''
        if (stack.includes('/assets/pdf-') || stack.includes('pdf.mjs')) {
          state.__dshBlockedPdfRafCalls = (state.__dshBlockedPdfRafCalls ?? 0) + 1
        }
        return 0
      }) as typeof window.requestAnimationFrame
    })
    try {
      const startedAt = Date.now()
      await sendMessage(pdfPage, `render doc: ${DEFAULT_WORKSPACE}/sample.pdf pages=1,2 dpi=144`)
      const rendered = pdfPage.getByText('Document render result (images=2):', { exact: false }).last()
      await expect(rendered).toBeVisible({ timeout: 30_000 })
      expect(Date.now() - startedAt).toBeLessThan(30_000)
      const renderedText = await rendered.innerText()
      expect(renderedText).toContain(`Rendered 2 images of ${DEFAULT_WORKSPACE}/sample.pdf (2 in the document) at 144 DPI with poppler.`)
      const blockedRaf = await pdfPage.evaluate(() => {
        const state = window as unknown as {
          __dshBlockedRafCalls?: number
          __dshBlockedPdfRafCalls?: number
        }
        return { calls: state.__dshBlockedRafCalls ?? -1, pdfCalls: state.__dshBlockedPdfRafCalls ?? -1 }
      })
      expect(blockedRaf.pdfCalls).toBe(0)
    } finally {
      await pdfPage.evaluate(() => {
        const state = window as unknown as {
          __dshOriginalRaf?: typeof window.requestAnimationFrame
          __dshBlockedRafCalls?: number
          __dshBlockedPdfRafCalls?: number
        }
        if (state.__dshOriginalRaf !== undefined) window.requestAnimationFrame = state.__dshOriginalRaf
        delete state.__dshOriginalRaf
        delete state.__dshBlockedRafCalls
        delete state.__dshBlockedPdfRafCalls
      })
    }
    await expect.poll(() => pdfRequests.some(item => item.url === `${BASE_URL}/pdfjs/${PDFJS_INTEGRITY.workerFile}`)).toBe(true)
    const workerRequest = pdfRequests.find(item => item.url === `${BASE_URL}/pdfjs/${PDFJS_INTEGRITY.workerFile}`)
    expect(workerRequest?.status).toBe(200)
    expect(workerRequest?.cacheControl).toBe('public, max-age=31536000, immutable')
    const workerHead = await fetch(`${BASE_URL}/pdfjs/${PDFJS_INTEGRITY.workerFile}`, { method: 'HEAD' })
    expect(workerHead.headers.get('content-type')).toContain('javascript')
    expect(workerHead.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    await sendMessage(pdfPage, `render doc: ${DEFAULT_WORKSPACE}/broken.pdf`)
    const broken = pdfPage.getByText('Document render result (images=0):', { exact: false }).last()
    await expect(broken).toBeVisible({ timeout: 120_000 })
    const brokenText = await broken.innerText()
    expect(brokenText).toMatch(/Poppler could not open the PDF|cannot render|invalid-document|OFFICE_INVALID_DOCUMENT/i)
    expect(pdfRequests.some(item => item.url === `${BASE_URL}/pdfjs/${PDFJS_INTEGRITY.workerFile}`)).toBe(true)
    expect(external).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await pdfContext.close()
  }
})


test('19. just-bash full shell runs lazily with POSIX scripts, UTF-8 Python heredocs, UTF-8 gzip, executable scripts, Landlock denials, and Stop recovery', async ({ browser }) => {
  test.setTimeout(240_000)
  const shellContext = await browser.newContext()
  const shellPage = await shellContext.newPage()
  const errors: string[] = []
  const external: string[] = []
  const assetRequests: Array<{ url: string; status?: number }> = []
  shellPage.on('pageerror', error => { errors.push(error.message) })
  shellPage.on('request', request => {
    const url = request.url()
    if (/^https?:/u.test(url) && new URL(url).origin !== BASE_URL) external.push(url)
    if (/\/assets\/[^/]+\.js(?:\?.*)?$/u.test(url)) assetRequests.push({ url })
  })
  shellPage.on('response', response => {
    const url = response.url()
    if (!/\/assets\/[^/]+\.js(?:\?.*)?$/u.test(url)) return
    const entry = assetRequests.find(item => item.url === url && item.status === undefined)
    if (entry !== undefined) entry.status = response.status()
  })
  try {
    await bootAutoWorkspace(shellPage)
    const beforeShell = new Set(assetRequests.map(entry => entry.url))

    // First shell use lazily fetches the just-bash browser chunk.
    await sendMessage(shellPage, 'run bash: echo LAZY_SHELL_OK')
    await expect(shellPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('LAZY_SHELL_OK', { timeout: 60_000 })
    await expect.poll(() => assetRequests.filter(entry => !beforeShell.has(entry.url)).length, { timeout: 20_000 })
      .toBeGreaterThan(0)
    const lazyChunk = assetRequests.find(entry => !beforeShell.has(entry.url))
    expect(lazyChunk?.status).toBe(200)

    // Python heredoc preserves multi-line script indentation and Chinese UTF-8.
    const heredoc = [
      "run bash: python3 - <<'PY'",
      'def main():',
      '    print("你好，世界")',
      '    total = sum(n for n in range(4))',
      '    print(f"PY_HEREDOC_OK={total}")',
      'main()',
      'PY',
    ].join('\n')
    await sendMessage(shellPage, heredoc)
    const pyReply = shellPage.getByText('Bash result:', { exact: false }).last()
    await expect(pyReply).toContainText('你好，世界', { timeout: 120_000 })
    await expect(pyReply).toContainText('PY_HEREDOC_OK=6')

    // jq, awk, loops/conditionals, gzip round-trip checksum, and executable scripts.
    const script = [
      "cat <<'JSON' > data.json",
      '{"name":"miu","nums":[10,20,30]}',
      'JSON',
      "printf 'a 10\\nb 20\\n' > nums.txt",
      'echo "JQ=$(jq -r \'.name\' data.json)"',
      'echo "AWK=$(awk \'{s+=$2} END {print s}\' nums.txt)"',
      'sum=0; for n in 1 2 3 4; do sum=$((sum+n)); done',
      'if [ "$sum" -eq 10 ]; then echo "LOOP_IF=10"; else echo LOOP_IF=BAD; fi',
      'k=0; while [ "$k" -lt 3 ]; do k=$((k+1)); done; case "$k" in 3) echo CASE_OK;; *) echo CASE_BAD;; esac',
      "printf 'gz payload\\n' > gz.txt",
      'gzip -c gz.txt > gz.gz',
      'H1=$(sha256sum gz.txt | cut -d" " -f1)',
      'H2=$(gunzip -c gz.gz | sha256sum | cut -d" " -f1)',
      'if [ "$H1" = "$H2" ]; then echo GZIP_CHECKSUM_OK; else echo GZIP_CHECKSUM_BAD; fi',
      'zcat gz.gz',
      "printf '#!/bin/bash\\necho SCRIPT_OK\\n' > run.sh",
      'chmod +x run.sh',
      './run.sh',
      'test -x run.sh && echo EXEC_OK',
      'echo VIRT_LS_BEGIN; ls /usr/bin; echo VIRT_LS_END',
      'echo VIRT_WHICH_BEGIN; which -a jq; echo VIRT_WHICH_END',
      'echo VIRT_COMPGEN_BEGIN; compgen -A command | grep -E "^(jq|awk|python3|uname)$"; echo VIRT_COMPGEN_END',
      'echo VIRT_UNAME=$(/usr/bin/uname -sr)',
      'if echo x > /usr/bin/evil 2>/dev/null; then echo VIRT_WROTE; else echo VIRT_BLOCKED; fi',
    ].join('\n')
    await sendMessage(shellPage, `run bash: ${script}`)
    const toolReply = shellPage.getByText('Bash result:', { exact: false }).last()
    await expect(toolReply).toContainText('EXEC_OK', { timeout: 120_000 })
    const toolText = await toolReply.innerText()
    expect(toolText).toContain('JQ=miu')
    expect(toolText).toContain('AWK=30')
    expect(toolText).toContain('LOOP_IF=10')
    expect(toolText).toContain('CASE_OK')
    expect(toolText).toContain('GZIP_CHECKSUM_OK')
    expect(toolText).toContain('gz payload')
    expect(toolText).toContain('SCRIPT_OK')
    const virtualLs = /VIRT_LS_BEGIN([\s\S]*?)VIRT_LS_END/u.exec(toolText)?.[1] ?? ''
    expect(virtualLs).toContain('jq')
    expect(virtualLs).toContain('python3')
    const virtualWhich = /VIRT_WHICH_BEGIN([\s\S]*?)VIRT_WHICH_END/u.exec(toolText)?.[1] ?? ''
    expect(virtualWhich).toContain('/usr/bin/jq')
    expect(virtualWhich).toContain('/bin/jq')
    const virtualCompgen = /VIRT_COMPGEN_BEGIN([\s\S]*?)VIRT_COMPGEN_END/u.exec(toolText)?.[1] ?? ''
    for (const name of ['jq', 'awk', 'python3', 'uname']) expect(virtualCompgen).toContain(name)
    expect(toolText).toContain('VIRT_UNAME=Linux dsh-web-browser')
    expect(toolText).toContain('VIRT_BLOCKED')
    expect(toolText).not.toContain('VIRT_WROTE')
    expect(toolText).not.toContain('BAD')

    // Landlock keeps /dsh/home read-only even for shell redirections.
    await sendMessage(shellPage, 'run bash: if echo pwn > /dsh/home/escape.txt 2>/dev/null; then echo ESCAPE_WROTE; else echo ESCAPE_BLOCKED; fi')
    const landlockReply = shellPage.getByText('Bash result:', { exact: false }).last()
    await expect(landlockReply).toContainText('ESCAPE_BLOCKED', { timeout: 60_000 })
    expect(await landlockReply.innerText()).not.toContain('ESCAPE_WROTE')
    await expect.poll(async () => {
      const files = await readOpfs(shellPage)
      return files.some(file => file.path === 'home/escape.txt')
    }, { timeout: 10_000 }).toBe(false)

    // The UI Stop button aborts a running shell command and the next turn recovers.
    await sendMessage(shellPage, 'run bash: sleep 30; echo SHELL_NEVER')
    const stopButton = shellPage.getByRole('button', { name: 'Stop generating' })
    await expect(stopButton).toBeVisible({ timeout: 60_000 })
    await shellPage.waitForTimeout(400)
    await stopButton.click()
    await expect(stopButton).toHaveCount(0, { timeout: 30_000 })
    await shellPage.waitForTimeout(500)
    await expect(shellPage.getByText('Bash result:', { exact: false }).filter({ hasText: 'SHELL_NEVER' })).toHaveCount(0)
    await shellPage.getByRole('button', { name: 'New session' }).first().click()
    await expect(shellPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    await sendMessage(shellPage, 'run bash: echo SHELL_RECOVERED')
    await expect(shellPage.getByText('Bash result:', { exact: false }).last())
      .toContainText('SHELL_RECOVERED', { timeout: 60_000 })

    expect(external).toEqual([])
    expect(errors).toEqual([])
    expect(lazyChunk?.url).toContain('/assets/')
  } finally {
    await shellContext.close()
  }
})

test('20. right-sidebar browser terminal runs lazily with persistent shell, Python, credential guards, Ctrl+C recovery, and exit', async () => {
  test.setTimeout(240_000)
  const errorsBefore = pageErrors.length
  const terminalAssetRequests: Array<{ url: string; status?: number }> = []
  const isTerminalAsset = (url: string): boolean => /\/assets\/xterm-[^/]+\.js(?:\?.*)?$/u.test(url)
  const onRequest = (request: import('@playwright/test').Request): void => {
    if (isTerminalAsset(request.url())) terminalAssetRequests.push({ url: request.url() })
  }
  const onResponse = (response: import('@playwright/test').Response): void => {
    const url = response.url()
    if (!isTerminalAsset(url)) return
    const entry = terminalAssetRequests.find(item => item.url === url && item.status === undefined)
    if (entry !== undefined) entry.status = response.status()
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  try {
    // No terminal lazy chunk is fetched until the terminal tab is opened.
    expect(terminalAssetRequests).toHaveLength(0)
    const expand = page.locator('[data-sidebar-right-expand="true"]')
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await expect(page.getByRole('button', { name: /New terminal/i })).toBeVisible({ timeout: 20_000 })
    expect(terminalAssetRequests).toHaveLength(0)
    await page.getByRole('button', { name: /New terminal/i }).click()

    const terminal = page.locator('[data-sidebar-terminal]')
    const rows = terminal.locator('.xterm-rows')
    const textarea = terminal.locator('.xterm-helper-textarea')
    const screenText = async (): Promise<string> => await rows.innerText().catch(() => '')
    const typeLine = async (line: string): Promise<void> => {
      await textarea.focus()
      await page.keyboard.type(line)
      await page.keyboard.press('Enter')
    }

    await expect.poll(screenText, { timeout: 30_000 }).toContain('miuAgent browser terminal')
    await expect.poll(screenText, { timeout: 30_000 }).toContain('$ ')
    await expect.poll(() => terminalAssetRequests.length, { timeout: 10_000 }).toBe(1)
    expect(terminalAssetRequests[0]?.url).toMatch(/\/assets\/xterm-[^/]+\.js/u)
    expect(terminalAssetRequests[0]?.status).toBe(200)

    // Keyboard commands update cwd/env persistently across command invocations.
    await typeLine('cd /dsh/tmp && export TERM_PERSIST=yes')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('/dsh/tmp $')
    await typeLine('echo "$PWD:$TERM_PERSIST"')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('/dsh/tmp:yes')
    await typeLine('echo TERM_FILE > term.txt && cat term.txt')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('TERM_FILE')

    // python3 runs through the same double-sandboxed Pyodide bridge.
    await typeLine('python3 -c "print(6*7)"')
    await expect.poll(screenText, { timeout: 120_000 }).toMatch(/\n42\n/u)

    // Credentials expose only the sentinel; destructive writes stay denied.
    await typeLine('cat /dsh/home/.credentials.yaml')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('DSH_VAULT_MANAGED')
    expect(await screenText()).not.toContain('test-key-byok')
    await typeLine('rm /dsh/home/.credentials.yaml')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('EACCES')
    await typeLine('test -f /dsh/home/.credentials.yaml && echo CRED_STILL_HERE')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('CRED_STILL_HERE')

    // Honest TUI boundary notice.
    await typeLine('vim note.txt')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('interactive full-screen editors are not supported')

    // A running shell loop holds busy state and Ctrl+C interrupts it cleanly.
    await typeLine('while true; do sleep 1; done')
    await expect.poll(async () => await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }), { timeout: 20_000 }).toBe(true)
    await textarea.focus()
    await page.keyboard.press('Control+c')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('^C')
    await expect.poll(screenText, { timeout: 20_000 }).toContain('/dsh/tmp $')
    await expect.poll(async () => await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }), { timeout: 20_000 }).toBe(false)

    // exit reports the exited process state and the tab can be closed cleanly.
    await typeLine('exit')
    await expect(terminal.getByRole('status')).toContainText('Process exited (130)', { timeout: 20_000 })
    const terminalTab = page.locator('[data-rightbar-col] [role="tab"]').filter({ hasText: 'bash' }).first()
    await expect(terminalTab).toBeVisible()
    await terminalTab.locator('[data-dockkit-tab-close]').click()
    await expect(page.locator('[data-sidebar-terminal]')).toHaveCount(0)
    await expect(page.locator('[data-rightbar-col] [role="tab"]').filter({ hasText: 'bash' })).toHaveCount(0)

    expect(pageErrors.slice(errorsBefore)).toEqual([])
    expect(externalRequests).toEqual([])
  } finally {
    page.off('request', onRequest)
    page.off('response', onResponse)
  }
})

test('21. Browser Skill Runner loads GitHub SKILL.md directly, installs atomically, injects <skill_content> without reload, and handles conflicts/errors/ephemeral mode', async ({ browser }) => {
  test.setTimeout(480_000)
  const skillContext = await browser.newContext()
  const skillPage = await skillContext.newPage()
  const pageErrorsSkill: string[] = []
  const externalRequestsSkill: string[] = []
  const treeCalls: string[] = []
  const apiGithubRequests: string[] = []
  const rawCalls: string[] = []
  const unexpectedSkillRequests: string[] = []
  const anthropicRequests: string[] = []
  const quotaRequests: string[] = []
  const anthropicBodies: string[] = []

  const skillV1 = '---\nname: invoice-demo\ndescription: Demo invoice helper skill for E2E\n---\n# Invoice Demo\n\nSKILL_INVOICE_MARKER_V1\n'
  const skillV2 = '---\nname: invoice-demo\ndescription: Demo invoice helper skill v2\n---\n# Invoice Demo v2\n\nSKILL_INVOICE_MARKER_V2\n'
  const helperV1 = 'print("helper-v1")\n'
  const templateV1 = 'Hello {{ name }}\n'
  const largeV1 = 'L'.repeat(196 * 1024)
  const v2Script = 'print("v2")\n'
  let demoVersion: 1 | 2 = 1
  const corsHeaders = {
    'access-control-allow-origin': '*',
    'content-type': 'application/json; charset=utf-8',
  }
  const textHeaders = {
    'access-control-allow-origin': '*',
    'content-type': 'text/plain; charset=utf-8',
  }
  const jsonFulfill = (route: import('@playwright/test').Route, status: number, body: unknown) =>
    route.fulfill({ status, headers: corsHeaders, body: JSON.stringify(body) })

  const trackPage = (target: Page): void => {
    target.on('pageerror', error => { pageErrorsSkill.push(error.message) })
    target.on('request', request => {
      const url = request.url()
      if (url.includes('/anthropic/')) {
        anthropicRequests.push(url)
        if (request.method() === 'POST' && url.includes('/messages')) {
          const raw = request.postData()
          if (raw !== null) anthropicBodies.push(raw)
        }
      }
      if (url.includes('/_quota/')) quotaRequests.push(url)
      if (url.includes('/_skill/') && !url.includes('/_skill/tree')) unexpectedSkillRequests.push(url)
      if (url.includes('api.github.com')) apiGithubRequests.push(url)
      if (/^https?:/u.test(url)) {
        const origin = new URL(url).origin
        if (origin !== BASE_URL && origin !== 'https://raw.githubusercontent.com') {
          externalRequestsSkill.push(url)
        }
      }
    })
  }
  trackPage(skillPage)

  await skillContext.route(/\/_skill\/tree(?:\?|$)/u, async (route) => {
    const url = new URL(route.request().url())
    treeCalls.push(url.href)
    const owner = url.searchParams.get('owner') ?? ''
    const repo = url.searchParams.get('repo') ?? ''
    const treePath = url.searchParams.get('path') ?? ''
    const treeRef = url.searchParams.get('ref') ?? 'main'
    if (owner === 'demo' && repo === 'missing') {
      await jsonFulfill(route, 404, { error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } })
      return
    }
    if (owner === 'demo' && repo === 'offline') {
      await route.abort('failed')
      return
    }
    if (owner === 'demo' && repo === 'repo' && treePath === 'skills/invoice-demo') {
      await jsonFulfill(route, 200, demoVersion === 1
        ? {
          owner: 'demo', repo: 'repo', ref: treeRef, dirPath: treePath,
          files: ['SKILL.md', 'helper.py', 'templates/out.j2', 'large.txt'], skippedFiles: ['preview.png'],
        }
        : {
          owner: 'demo', repo: 'repo', ref: treeRef, dirPath: treePath,
          files: ['SKILL.md', 'v2.py'], skippedFiles: ['preview.png'],
        })
      return
    }
    if (owner === 'demo' && repo === 'repo' && treePath === 'skills/rate-limited') {
      await jsonFulfill(route, 429, { error: { type: 'rate_limit_error', message: 'Rate limited', code: 'rate_limit' } })
      return
    }
    await jsonFulfill(route, 404, { error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } })
  })

  await skillContext.route('https://raw.githubusercontent.com/**', async (route) => {
    const url = new URL(route.request().url())
    rawCalls.push(url.href)
    if (url.pathname === '/demo/repo/main/skills/rate-limited/SKILL.md') {
      await route.fulfill({
        status: 200,
        headers: textHeaders,
        body: '---\nname: rate-demo\ndescription: Rate limit fallback skill\n---\n# Rate Demo\n\nRATE_LIMITED_MARKER\n',
      })
      return
    }
    const suffix = url.pathname.replace('/demo/repo/main/skills/invoice-demo/', '')
    if (suffix === 'SKILL.md') {
      await route.fulfill({ status: 200, headers: textHeaders, body: demoVersion === 1 ? skillV1 : skillV2 })
      return
    }
    if (suffix === 'helper.py' && demoVersion === 1) {
      await route.fulfill({ status: 200, headers: textHeaders, body: helperV1 })
      return
    }
    if (suffix === 'templates/out.j2' && demoVersion === 1) {
      await route.fulfill({ status: 200, headers: textHeaders, body: templateV1 })
      return
    }
    if (suffix === 'large.txt' && demoVersion === 1) {
      await route.fulfill({ status: 200, headers: textHeaders, body: largeV1 })
      return
    }
    if (suffix === 'v2.py' && demoVersion === 2) {
      await route.fulfill({ status: 200, headers: textHeaders, body: v2Script })
      return
    }
    await route.fulfill({ status: 404, headers: textHeaders, body: 'not found' })
  })

  const ghUrl = `${APP_URL}?skill=demo/repo/main/skills/invoice-demo`
  const launchDialog = skillPage.locator('[data-miuagent-skill-launch="dialog"]')
  const installButton = skillPage.locator('[data-miuagent-skill-launch="install"]')
  const composer = skillPage.locator('[data-composer-input="true"]')
  const readSkillOpfs = async (target: Page): Promise<Array<{ path: string; text: string }>> => {
    const files = await readOpfs(target)
    return files.filter(file => file.path.startsWith('home/skills/invoice-demo/'))
  }

  try {
    // 1. Direct launch: the modal opens fast while the Worker boots in parallel;
    // WelcomeModal is suppressed and zero model/quota/skill-backend/write traffic occurs.
    const navStarted = Date.now()
    await skillPage.goto(ghUrl, { waitUntil: 'commit' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    expect(Date.now() - navStarted).toBeLessThan(5_000)
    await expect(skillPage.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    await expect(launchDialog.locator('[data-miuagent-skill-launch="title"]')).toHaveText('invoice-demo')
    await expect(launchDialog).toContainText('Demo invoice helper skill for E2E')
    const sourceRow = launchDialog.locator('[data-miuagent-skill-launch="source-row"]')
    await expect(sourceRow).toBeVisible()
    const copyBadgeButton = sourceRow.locator('[data-miuagent-skill-launch="copy-badge"]')
    await expect(copyBadgeButton).toBeVisible()
    await expect(copyBadgeButton).toHaveText('Copy README badge')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="actions"] button')).toHaveCount(2)
    await copyBadgeButton.click()
    await expect(launchDialog.locator('[data-miuagent-skill-launch="source-link"]'))
      .toHaveAttribute('href', 'https://github.com/demo/repo/tree/main/skills/invoice-demo')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="skipped-notice"]'))
      .toContainText('Skipped 1 unsupported or oversized file(s): preview.png')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="files-summary"]')).toContainText('4 files')
    await expect(launchDialog).toContainText('helper.py')
    await expect(launchDialog).toContainText('templates/out.j2')
    expect(treeCalls.length).toBeGreaterThanOrEqual(1)
    expect(treeCalls[0]).toContain('/_skill/tree?owner=demo&repo=repo&ref=main&path=skills%2Finvoice-demo')
    expect(apiGithubRequests).toEqual([])
    expect(rawCalls.some(url => url.endsWith('/skills/invoice-demo/SKILL.md'))).toBe(true)
    expect(rawCalls.some(url => url.includes('preview.png'))).toBe(false)
    expect(rawCalls.some(url => url.includes('download_url'))).toBe(false)
    await expect(composer).toBeVisible({ timeout: 60_000 })
    await expect(skillPage.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    expect(await readSkillOpfs(skillPage)).toEqual([])
    expect(anthropicRequests).toEqual([])
    expect(quotaRequests).toEqual([])
    expect(unexpectedSkillRequests).toEqual([])
    expect(apiGithubRequests).toEqual([])
    expect(externalRequestsSkill).toEqual([])

    // 2. Cancel clears ?skill= and performs zero writes.
    await launchDialog.locator('[data-miuagent-skill-launch="cancel"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)
    expect(await readSkillOpfs(skillPage)).toEqual([])
    expect(anthropicRequests).toEqual([])
    expect(quotaRequests).toEqual([])

    // 3. Reopen and install; the prefill is NOT auto-sent, then a real send
    // injects <skill_content> via the native VFS watcher without any reload.
    await skillPage.goto('about:blank')
    await skillPage.goto(ghUrl, { waitUntil: 'domcontentloaded' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(installButton).toBeEnabled({ timeout: 60_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="conflict"]')).toHaveCount(0)
    await installButton.click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)
    await expect(composer).toBeVisible({ timeout: 60_000 })
    await expect.poll(async () => (await composer.innerText()).trim(), { timeout: 30_000 })
      .toBe(buildSkillStarterPrompt('invoice-demo', true, 'en'))
    expect((await composer.innerText()).trim().startsWith('/invoice-demo ')).toBe(true)
    await skillPage.waitForTimeout(400)
    expect(anthropicRequests).toEqual([])
    expect(quotaRequests).toEqual([])

    await composer.click()
    await skillPage.keyboard.press('End')
    await skillPage.keyboard.type(' run')
    const sendButton = skillPage.getByRole('button', { name: 'Send message' })
    await expect(sendButton).toBeEnabled({ timeout: 15_000 })
    await sendButton.click()
    await expect.poll(() => anthropicBodies.length, { timeout: 30_000 }).toBeGreaterThan(0)
    expect(anthropicBodies.some(body => body.includes('<skill_content name=') && body.includes('invoice-demo'))).toBe(true)
    expect(anthropicBodies.some(body => body.includes('SKILL_INVOICE_MARKER_V1'))).toBe(true)
    await expect(skillPage.getByText('Mock reply:', { exact: false }).last()).toBeVisible({ timeout: 60_000 })

    // 4. Reload: OPFS retains all installed files, and the "/" skill completer
    // discovers invoice-demo after the native VFS watcher/catalog warm-up.
    await skillPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(composer).toBeVisible({ timeout: 60_000 })
    await expect(skillPage.locator('[data-miuagent-skill-launch="dialog"]')).toHaveCount(0)
    await expect.poll(async () => {
      const files = await readSkillOpfs(skillPage)
      return files.map(file => file.path.replace('home/skills/invoice-demo/', '')).sort()
    }, { timeout: 30_000 }).toEqual(['SKILL.md', 'helper.py', 'large.txt', 'templates/out.j2'])
    const persisted = await readSkillOpfs(skillPage)
    expect(persisted.find(file => file.path.endsWith('/SKILL.md'))?.text).toContain('SKILL_INVOICE_MARKER_V1')
    expect(persisted.find(file => file.path.endsWith('/helper.py'))?.text).toBe(helperV1)
    expect(persisted.find(file => file.path.endsWith('/large.txt'))?.text).toBe(largeV1)
    expect(persisted.find(file => file.path.endsWith('/templates/out.j2'))?.text).toBe(templateV1)

    await composer.fill('')
    await composer.click()
    await skillPage.keyboard.type('/invoice')
    const triggerMenu = skillPage.locator('[data-trigger-menu]')
    await expect(triggerMenu).toBeVisible({ timeout: 30_000 })
    await expect(triggerMenu.getByRole('option').filter({ hasText: 'invoice-demo' }).first())
      .toBeVisible({ timeout: 20_000 })
    await skillPage.keyboard.press('Escape')

    // 5. Reopen with a v2 bundle that removes helper.py and adds v2.py:
    // overwrite confirmation is required, and the old file tree is fully removed.
    demoVersion = 2
    await skillPage.goto('about:blank')
    await skillPage.goto(ghUrl, { waitUntil: 'domcontentloaded' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    const conflict = launchDialog.locator('[data-miuagent-skill-launch="conflict"]')
    await expect(conflict).toBeVisible({ timeout: 60_000 })
    await expect(conflict).toContainText('helper.py')
    await expect(conflict).toContainText('Overwrite will delete stale files from the previous version.')
    const conflictText = await conflict.innerText()
    expect(conflictText.match(/already exists/gu) ?? []).toHaveLength(1)
    expect(conflictText).not.toContain('A skill with this name already exists')
    await expect(installButton).toBeDisabled()
    const overwriteCheckbox = launchDialog.locator('[data-miuagent-skill-launch="overwrite-checkbox"]')
    await expect(overwriteCheckbox).not.toBeChecked()
    await overwriteCheckbox.check()
    await expect(installButton).toBeEnabled()
    await installButton.click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)
    await expect(composer).toBeVisible({ timeout: 60_000 })
    await expect.poll(async () => {
      const files = await readSkillOpfs(skillPage)
      return files.map(file => file.path.replace('home/skills/invoice-demo/', '')).sort()
    }, { timeout: 30_000 }).toEqual(['SKILL.md', 'v2.py'])
    const overwritten = await readSkillOpfs(skillPage)
    expect(overwritten.find(file => file.path.endsWith('/SKILL.md'))?.text).toContain('SKILL_INVOICE_MARKER_V2')
    expect(overwritten.find(file => file.path.endsWith('/v2.py'))?.text).toBe(v2Script)
    expect(overwritten.some(file => file.path.endsWith('/helper.py'))).toBe(false)
    expect(overwritten.some(file => file.path.endsWith('/large.txt'))).toBe(false)
    expect(overwritten.some(file => file.path.includes('/templates/'))).toBe(false)

    // 6. 404 and network failure render the bilingual-safe error card with a
    // plain-text drag-and-drop fallback and no file upload input.
    await skillPage.goto(`${APP_URL}?skill=demo/missing/main`, { waitUntil: 'commit' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="error"]')).toBeVisible({ timeout: 30_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="error"]')).toContainText('not found on GitHub')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="error-fallback"]'))
      .toContainText('drag them into the chat box')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="retry"]')).toBeVisible()
    await expect(launchDialog.locator('input[type="file"]')).toHaveCount(0)
    expect(await launchDialog.locator('input').count()).toBe(0)
    expect(new URL(skillPage.url()).searchParams.get('skill')).toBe('demo/missing/main')
    await launchDialog.locator('[data-miuagent-skill-launch="close"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)

    await skillPage.goto(`${APP_URL}?skill=demo/offline/main`, { waitUntil: 'commit' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="error"]')).toContainText('Could not reach GitHub', { timeout: 30_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="error-fallback"]'))
      .toContainText('drag them into the chat box')
    await expect(launchDialog.locator('input[type="file"]')).toHaveCount(0)
    await launchDialog.locator('[data-miuagent-skill-launch="close"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)

    // 6b. A 429 from /_skill/tree keeps the honest raw SKILL.md fallback card.
    await skillPage.goto(`${APP_URL}?skill=demo/repo/main/skills/rate-limited`, { waitUntil: 'commit' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="title"]')).toHaveText('rate-demo', { timeout: 30_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="partial-notice"]'))
      .toContainText('loaded only the main SKILL.md document')
    await expect(launchDialog.locator('[data-miuagent-skill-launch="files-summary"]')).toContainText('1 files')
    await expect(launchDialog).not.toContainText('helper.py')
    expect(rawCalls.some(url => url.endsWith('/skills/rate-limited/SKILL.md'))).toBe(true)
    expect(treeCalls.some(url => url.includes('owner=demo') && url.includes('path=skills%2Frate-limited'))).toBe(true)
    await launchDialog.locator('[data-miuagent-skill-launch="cancel"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)

    // 6c. Legacy ?gh= links stay compatible; ?skill= wins when both are present,
    // and closing either card clears both query parameters.
    await skillPage.goto(`${APP_URL}?skill=demo/repo/main/skills/invoice-demo&gh=demo/missing/main`, { waitUntil: 'domcontentloaded' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="title"]')).toHaveText('invoice-demo')
    await launchDialog.locator('[data-miuagent-skill-launch="cancel"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)
    expect(new URL(skillPage.url()).searchParams.has('gh')).toBe(false)

    await skillPage.goto(`${APP_URL}?gh=demo/repo/main/skills/invoice-demo`, { waitUntil: 'domcontentloaded' })
    await expect(launchDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchDialog.locator('[data-miuagent-skill-launch="title"]')).toHaveText('invoice-demo')
    await launchDialog.locator('[data-miuagent-skill-launch="cancel"]').click()
    await expect(launchDialog).toHaveCount(0)
    expect(new URL(skillPage.url()).searchParams.has('gh')).toBe(false)
    expect(new URL(skillPage.url()).searchParams.has('skill')).toBe(false)

    // 7. Ephemeral / no-OPFS fallback: the card shows a temporary-mode notice,
    // still installs into memory, and opens a prefilled working session.
    await skillPage.close()
    const oposOverride = `(() => { try { const s = navigator && navigator.storage; if (s) { Object.defineProperty(s, 'getDirectory', { configurable: true, value: function () { return Promise.reject(new DOMException('blocked in private mode', 'SecurityError')); } }); } } catch (e) {} })();`
    await skillContext.route('**/assets/*.js', async (route) => {
      const response = await route.fetch()
      const body = await response.text()
      await route.fulfill({ response, body: `${oposOverride}\n${body}` })
    })
    const ephemeralPage = await skillContext.newPage()
    trackPage(ephemeralPage)
    demoVersion = 1
    await ephemeralPage.goto(ghUrl, { waitUntil: 'domcontentloaded' })
    const ephemeralDialog = ephemeralPage.locator('[data-miuagent-skill-launch="dialog"]')
    await expect(ephemeralDialog).toBeVisible({ timeout: 15_000 })
    await expect(ephemeralDialog.locator('[data-miuagent-skill-launch="ephemeral-notice"]'))
      .toBeVisible({ timeout: 60_000 })
    await expect(ephemeralDialog.locator('[data-miuagent-skill-launch="ephemeral-notice"]'))
      .toContainText('Temporary mode')
    const ephemeralInstall = ephemeralDialog.locator('[data-miuagent-skill-launch="install"]')
    await expect(ephemeralInstall).toBeEnabled({ timeout: 60_000 })
    await ephemeralInstall.click()
    await expect(ephemeralDialog).toHaveCount(0)
    expect(new URL(ephemeralPage.url()).searchParams.has('skill')).toBe(false)
    const ephemeralComposer = ephemeralPage.locator('[data-composer-input="true"]')
    await expect(ephemeralComposer).toBeVisible({ timeout: 60_000 })
    await expect.poll(async () => (await ephemeralComposer.innerText()).trim(), { timeout: 30_000 })
      .toBe(buildSkillStarterPrompt('invoice-demo', true, 'en'))
    expect((await ephemeralComposer.innerText()).trim().startsWith('/invoice-demo ')).toBe(true)
    await expect(ephemeralPage.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    const ephemeralBanner = ephemeralPage.locator('#dsh-web-banner')
    await expect(ephemeralBanner).toContainText('temporary memory', { timeout: 30_000 })

    expect(unexpectedSkillRequests).toEqual([])
    expect(apiGithubRequests).toEqual([])
    expect(externalRequestsSkill).toEqual([])
    expect(pageErrorsSkill).toEqual([])
  } finally {
    await skillContext.close()
  }

  // 8. Humanizer draft bridge: JS-enabled prefills after install without auto-send; no-JS fails closed in URL.
  const humanizerContext = await browser.newContext()
  const humanizerPage = await humanizerContext.newPage()
  const humanizerErrors: string[] = []
  const humanizerAnthropic: string[] = []
  humanizerPage.on('pageerror', error => { humanizerErrors.push(error.message) })
  humanizerPage.on('request', request => {
    if (request.url().includes('/anthropic/')) humanizerAnthropic.push(request.url())
  })
  await humanizerContext.route(/\/_skill\/tree(?:\?|$)/u, async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('owner') === 'blader' && url.searchParams.get('repo') === 'humanizer'
      && url.searchParams.get('path') === 'skills/humanizer') {
      await jsonFulfill(route, 200, {
        owner: 'blader', repo: 'humanizer', ref: 'main', dirPath: 'skills/humanizer',
        files: ['SKILL.md'], skippedFiles: [],
      })
      return
    }
    await jsonFulfill(route, 404, { error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } })
  })
  await humanizerContext.route('https://raw.githubusercontent.com/blader/humanizer/**', async (route) => {
    await route.fulfill({
      status: 200,
      headers: textHeaders,
      body: '---\nname: humanizer\ndescription: Official Humanizer skill\n---\n# Humanizer\n',
    })
  })
  try {
    const marker = 'HUMANIZER_DRAFT_MARKER_1500'
    const longDraft = marker + ' '
      + 'The checkout pipeline became faster and cleaner after the queue change. '.repeat(25)
      + ' END_MARKER_1500'
    expect(longDraft.length).toBeGreaterThan(1_500)
    await humanizerPage.goto(`${BASE_URL}/skills/humanizer`, { waitUntil: 'domcontentloaded' })
    await humanizerPage.locator('#humanizer-draft').fill(longDraft)
    await humanizerPage.getByRole('button', { name: 'Humanize Locally in Browser →' }).click()
    await expect.poll(() => new URL(humanizerPage.url()).searchParams.get('skill'))
      .toBe('blader/humanizer/main/skills/humanizer')
    const humanizerUrl = humanizerPage.url()
    expect(new URL(humanizerUrl).searchParams.has('draft')).toBe(false)
    expect(humanizerUrl).not.toContain(marker)
    const humanizerDialog = humanizerPage.locator('[data-miuagent-skill-launch="dialog"]')
    await expect(humanizerDialog).toBeVisible({ timeout: 15_000 })
    await expect.poll(
      () => humanizerPage.evaluate(() => sessionStorage.getItem('miuagent:pending-skill-draft')),
      { timeout: 30_000 },
    ).toBeNull()
    const humanizerComposer = humanizerPage.locator('[data-composer-input="true"]')
    await expect(humanizerComposer).toBeVisible({ timeout: 60_000 })
    await expect(humanizerComposer).not.toContainText(marker)
    const humanizerInstall = humanizerDialog.locator('[data-miuagent-skill-launch="install"]')
    await expect(humanizerInstall).toBeEnabled({ timeout: 60_000 })
    await expect(humanizerComposer).not.toContainText(marker)
    await humanizerInstall.click()
    await expect(humanizerDialog).toHaveCount(0, { timeout: 30_000 })
    const expectedHumanizerPrompt = buildSkillDraftPrompt('humanizer', true, longDraft, 'en')
    const expectedHeader = expectedHumanizerPrompt.split('\n\n', 1)[0]!
    await expect.poll(async () => {
      const text = (await humanizerComposer.innerText()).replace(/\r\n/gu, '\n').trim()
      return text.startsWith(expectedHeader) && text.includes(longDraft)
    }, { timeout: 30_000 }).toBe(true)
    await humanizerPage.waitForTimeout(500)
    expect(humanizerAnthropic).toEqual([])
    expect(humanizerErrors).toEqual([])
  } finally {
    await humanizerContext.close()
  }

  const noJsContext = await browser.newContext({ javaScriptEnabled: false })
  await noJsContext.route(/\/_skill\/tree(?:\?|$)/u, route =>
    jsonFulfill(route, 404, { error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } }))
  const noJsPage = await noJsContext.newPage()
  try {
    await noJsPage.goto(`${BASE_URL}/skills/humanizer`, { waitUntil: 'domcontentloaded' })
    const noJsMarker = 'NO_JS_DRAFT_MARKER_777'
    await noJsPage.locator('#humanizer-draft').click()
    await noJsPage.keyboard.type(noJsMarker)
    await noJsPage.getByRole('button', { name: 'Humanize Locally in Browser →' }).click()
    await expect.poll(() => new URL(noJsPage.url()).pathname).toBe('/app')
    await expect.poll(() => new URL(noJsPage.url()).searchParams.get('skill'))
      .toBe('blader/humanizer/main/skills/humanizer')
    const noJsUrl = noJsPage.url()
    expect(noJsUrl).not.toContain(noJsMarker)
    expect(new URL(noJsUrl).searchParams.has('draft')).toBe(false)
  } finally {
    await noJsContext.close()
  }
})

test('22. browser-native OAuth 2.1 + PKCE MCP connects, refreshes after reload, signs out, isolates tokens, and reports desktop CLI boundary', async ({ browser }) => {
  test.setTimeout(300_000)
  const oauthServer = await startMockOAuthMcpPair()
  const oauthContext = await browser.newContext()
  await oauthContext.addInitScript(() => {
    const state = window as unknown as { __dshOAuthCloseAttempted?: boolean }
    state.__dshOAuthCloseAttempted = false
    window.close = () => { state.__dshOAuthCloseAttempted = true }
  })
  const oauthPage = await oauthContext.newPage()
  const errors: string[] = []
  const callbackNavigationUrls: string[] = []
  oauthPage.on('pageerror', error => { errors.push(error.message) })
  oauthContext.on('request', request => {
    if (request.url().includes('/mcp/oauth/callback/')) callbackNavigationUrls.push(request.url())
  })
  try {
    await bootAutoWorkspace(oauthPage)
    await addOAuthMcpServerViaUi(oauthPage, 'oauthdemo', oauthServer.resourceUrl)
    await oauthPage.getByRole('button', { name: 'Settings for oauthdemo' }).click()
    const detail = oauthPage.locator('[data-custom-server-page="oauthdemo"]')
    await expect(detail).toBeVisible({ timeout: 20_000 })
    const account = detail.locator('[data-connector-account-key="mcp:oauthdemo"]')
    await expect(account).toBeVisible({ timeout: 30_000 })
    const connectButton = account.getByRole('button', { name: 'Connect', exact: true })
    await expect(connectButton).toBeVisible({ timeout: 30_000 })

    const popupPromise = oauthContext.waitForEvent('page', { timeout: 60_000 })
    await connectButton.click()
    const popup = await popupPromise
    await popup.waitForURL(url => url.pathname.startsWith('/mcp/oauth/callback/'), { timeout: 60_000 })
    const expectedCallbackId = createHash('sha256').update('mcp-client/oauthdemo').digest('hex')
    const callbackPath = `/mcp/oauth/callback/${expectedCallbackId}`
    expect(new URL(popup.url()).pathname).toBe(callbackPath)
    await expect.poll(async () => await popup.evaluate(() => window.location.search), { timeout: 20_000 }).toBe('')
    await expect(popup.locator('#message')).toContainText('Authorization received', { timeout: 30_000 })
    await expect.poll(async () => await popup.evaluate(() =>
      (window as unknown as { __dshOAuthCloseAttempted?: boolean }).__dshOAuthCloseAttempted), { timeout: 10_000 }).toBe(true)
    expect(callbackNavigationUrls.some(url => {
      const parsed = new URL(url)
      return parsed.pathname === callbackPath
        && parsed.searchParams.get('code')?.startsWith('mock-auth-code-') === true
        && parsed.searchParams.has('state')
        && parsed.searchParams.get('iss') === oauthServer.authorizationServerOrigin
    })).toBe(true)
    expect(oauthServer.counts.register).toBeGreaterThanOrEqual(1)
    expect(oauthServer.counts.token).toBeGreaterThanOrEqual(1)
    await expect(account).toHaveAttribute('data-connector-account', 'connected', { timeout: 60_000 })

    // Execute the OAuth-authenticated MCP tool through the mock model loop.
    await oauthPage.getByRole('button', { name: 'New Session' }).first().click()
    await expect(oauthPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    await sendMessage(oauthPage, 'run mcp: echo oauth-hello')
    await expect(oauthPage.getByText('MCP echo: oauth-hello', { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    expect(oauthServer.resourceRequests.some(request => request.rpc === 'tools/call'
      && request.auth === `Bearer ${oauthServer.issuedAccessTokens[0]}`)).toBe(true)

    // S1 isolation: tokens live only in the IndexedDB vault, never the credentials file or OPFS.
    const vault = await readVault(oauthPage) as {
      credentialRecords?: Record<string, { kind?: string; payload?: { type?: string; tokens?: Record<string, string> } }>
    }
    const grantRecord = vault.credentialRecords?.['mcp-client/oauthdemo']
    expect(grantRecord?.kind).toBe('grant')
    expect(grantRecord?.payload?.type).toBe('mcp-oauth-grant')
    expect(grantRecord?.payload?.tokens?.access_token).toBe(oauthServer.issuedAccessTokens[0])
    const opfsFiles = await readOpfs(oauthPage)
    expect(opfsFiles.some(file => file.path === 'home/.credentials.yaml')).toBe(false)
    expect(opfsFiles.some(file => file.text.includes('mock-access-token-') || file.text.includes('mock-refresh-token-'))).toBe(false)
    await sendMessage(oauthPage, 'run bash: if [ -f /dsh/home/.credentials.yaml ]; then cat /dsh/home/.credentials.yaml; else echo NO_CREDENTIALS_FILE; fi')
    const credentialsReply = oauthPage.getByText('Bash result:', { exact: false }).last()
    await expect(credentialsReply).toBeVisible({ timeout: 60_000 })
    const credentialsText = await credentialsReply.innerText()
    expect(credentialsText).not.toContain('access_token')
    expect(credentialsText).not.toContain('refresh_token')
    expect(credentialsText).not.toContain('client_secret')
    for (const token of [...oauthServer.issuedAccessTokens, ...oauthServer.issuedRefreshTokens]) {
      expect(credentialsText).not.toContain(token)
      expect(opfsFiles.some(file => file.text.includes(token))).toBe(false)
    }

    // Reload: persisted grant reconnects; then expire the token and let the 401 trigger refresh rotation.
    const requestsBeforeReload = oauthServer.resourceRequests.length
    await bootAfterReload(oauthPage)
    await expect.poll(() => oauthServer.resourceRequests.slice(requestsBeforeReload).some(request =>
      request.rpc === 'initialize' && request.auth === `Bearer ${oauthServer.issuedAccessTokens[0]}`), { timeout: 60_000 }).toBe(true)
    await expect(oauthPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 30_000 })
    oauthServer.expireAccessToken()
    const refreshCountBefore = oauthServer.counts.refresh
    const issuedBefore = oauthServer.issuedAccessTokens.length
    await sendMessage(oauthPage, 'run mcp: echo oauth-after-refresh')
    await expect(oauthPage.getByText('MCP echo: oauth-after-refresh', { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => oauthServer.counts.refresh, { timeout: 30_000 }).toBeGreaterThan(refreshCountBefore)
    expect(oauthServer.issuedAccessTokens.length).toBeGreaterThan(issuedBefore)
    const refreshedAccess = oauthServer.issuedAccessTokens.at(-1) as string
    expect(oauthServer.resourceRequests.some(request => request.rpc === 'tools/call'
      && request.auth === `Bearer ${refreshedAccess}`)).toBe(true)
    await expect.poll(async () => {
      const current = await readVault(oauthPage) as {
        credentialRecords?: Record<string, { payload?: { tokens?: Record<string, string> } }>
      }
      return current.credentialRecords?.['mcp-client/oauthdemo']?.payload?.tokens?.access_token
    }, { timeout: 30_000 }).toBe(refreshedAccess)

    // Sign out deletes the grant from the private vault and requires authorization again.
    await openConnectorsTab(oauthPage)
    await oauthPage.getByRole('button', { name: 'Settings for oauthdemo' }).click()
    const detailAfterReload = oauthPage.locator('[data-custom-server-page="oauthdemo"]')
    await expect(detailAfterReload).toBeVisible({ timeout: 20_000 })
    const accountAfterReload = detailAfterReload.locator('[data-connector-account-key="mcp:oauthdemo"]')
    await expect(accountAfterReload).toHaveAttribute('data-connector-account', 'connected', { timeout: 30_000 })
    await accountAfterReload.getByRole('button', { name: 'Sign out', exact: true }).click()
    const signOutDialog = oauthPage.getByRole('dialog')
    await expect(signOutDialog).toBeVisible({ timeout: 10_000 })
    await signOutDialog.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect.poll(async () => {
      const current = await readVault(oauthPage) as { credentialRecords?: Record<string, unknown> }
      return current.credentialRecords?.['mcp-client/oauthdemo']
    }, { timeout: 30_000 }).toBeUndefined()
    await expect(accountAfterReload).toHaveAttribute('data-connector-account', 'disconnected', { timeout: 30_000 })
    await expect(accountAfterReload.getByRole('button', { name: 'Connect', exact: true })).toBeVisible({ timeout: 30_000 })

    // Official desktop-only connectors are hidden while custom MCP management remains visible.
    await bootAfterReload(oauthPage)
    await openConnectorsTab(oauthPage)
    await expect(oauthPage.locator('[data-connector="feishu"]')).toBeHidden({ timeout: 30_000 })
    await expect(oauthPage.locator('[data-connector="linear"]')).toBeHidden({ timeout: 30_000 })
    await expect(oauthPage.locator('[data-custom-servers]')).toBeVisible({ timeout: 30_000 })
    await expect(oauthPage.getByRole('button', { name: /Add MCP server/i })).toBeVisible({ timeout: 30_000 })

    // Installing a desktop-only npm/CLI plugin via Add plugin still surfaces an honest sandbox boundary error.
    await oauthPage.getByRole('tab', { name: /Installed/i }).first().click()
    const addPluginButton = oauthPage.getByRole('button', { name: 'Add plugin', exact: true })
    await expect(addPluginButton).toBeVisible({ timeout: 30_000 })
    await addPluginButton.click()
    const installDialog = oauthPage.getByRole('dialog')
    await expect(installDialog).toBeVisible({ timeout: 15_000 })
    const specInput = installDialog.locator('input[data-modal-autofocus]')
    await expect(specInput).toBeVisible({ timeout: 15_000 })
    await specInput.fill('@deepseek-ai/dsh-linear')
    await specInput.press('Enter')
    const confirmInstall = installDialog.getByRole('button', { name: 'Install', exact: true })
    if (await confirmInstall.isVisible().catch(() => false)) await confirmInstall.click()
    await expect.poll(async () => (await oauthPage.locator('body').innerText()).includes('Desktop-only plugin:'), {
      timeout: 30_000,
    }).toBe(true)
    const bodyText = await oauthPage.locator('body').innerText()
    expect(bodyText).toContain('Desktop-only plugin:')
    expect(bodyText).not.toContain('web-preview: execa.execa')

    expect(errors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await oauthContext.close()
    await oauthServer.close()
  }
})


test('23. ?mcp= Remote MCP launch card connects via API Key and OAuth, reuses existing servers, preserves CORS recovery, and yields to ?skill=', async ({ browser }) => {
  test.setTimeout(480_000)
  const demoServer = await startMockMcpServer({ cors: true, token: 'launch-secret-123' })
  let releaseAuthorize: (() => void) | undefined
  const authorizeGate = new Promise<void>(resolvePromise => { releaseAuthorize = resolvePromise })
  const oauthPair = await startMockOAuthMcpPair({
    publicResourceUrl: 'https://oauth-demo.example/mcp',
    publicAuthorizationServerOrigin: 'https://auth-demo.example',
    authorizeGate,
  })

  // Ordinary /app visits must not load the lazy mcp-runner chunk.
  const plainContext = await browser.newContext()
  const plainPage = await plainContext.newPage()
  const plainAssets: string[] = []
  plainPage.on('request', request => {
    if (request.url().includes('/assets/')) plainAssets.push(request.url())
  })
  try {
    await bootAutoWorkspace(plainPage)
    expect(plainAssets.some(url => url.includes('/assets/mcp-runner-'))).toBe(false)
    expect(plainAssets.some(url => url.includes('/assets/skill-runner-'))).toBe(false)
  } finally {
    await plainContext.close()
  }

  // 1/3/4: zero-click card, bare 401 -> API Key -> trusted starter prompt, then old-user revisit.
  const launchContext = await browser.newContext()
  await launchContext.route('https://mcp-demo.example/**', route => forwardRouteToLocal(route, demoServer.url))
  const launchPage = await launchContext.newPage()
  const launchErrors: string[] = []
  const launchAssets: string[] = []
  const launchAnthropicRequests: string[] = []
  launchPage.on('pageerror', error => { launchErrors.push(error.message) })
  launchPage.on('request', request => {
    const url = request.url()
    if (url.includes('/assets/')) launchAssets.push(url)
    if (url.includes('/anthropic/')) launchAnthropicRequests.push(url)
  })
  try {
    await launchPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://mcp-demo.example/mcp')}`, { waitUntil: 'commit' })
    const mcpDialog = launchPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(mcpDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchPage.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    expect(launchAssets.some(url => url.includes('/assets/mcp-runner-'))).toBe(true)
    await expect(launchPage.locator('[data-miuagent-mcp-launch="kicker"]')).toContainText('Third-party Remote MCP · mcp-demo.example')
    await expect(launchPage.locator('[data-miuagent-mcp-launch="source-url"]'))
      .toHaveText('https://mcp-demo.example/mcp')
    await expect(launchPage.locator('[data-miuagent-mcp-launch="tab-none"]')).toHaveAttribute('data-active', 'true')
    await expect(launchPage.locator('[data-miuagent-mcp-launch="tab-bearer"]')).toBeVisible()
    await expect(launchPage.locator('[data-miuagent-mcp-launch="tab-oauth"]')).toBeVisible()
    await expect(launchPage.locator('[data-miuagent-mcp-launch="copy-badge"]')).toBeVisible()
    await expect(launchPage.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
    expect(demoServer.requests).toEqual([])
    const initialOpfs = await readOpfs(launchPage)
    expect(initialOpfs.some(file => file.path === 'home/profiles/web/cordis.patch.yml'
      && file.text.includes('mcp-server-mcp-demo'))).toBe(false)

    // P0: typing must not replace inputs, blur focus, or lose characters while background pushes render.
    const nameInput = launchPage.locator('[data-miuagent-mcp-launch="name-input"]')
    await expect(nameInput).toBeVisible()
    await nameInput.fill('')
    await nameInput.focus()
    await launchPage.evaluate(() => {
      const element = document.querySelector('[data-miuagent-mcp-launch="name-input"]')
      ;(window as unknown as { __mcpNameInput?: Element | null }).__mcpNameInput = element
    })
    for (const character of 'mcp-demo') {
      await launchPage.keyboard.type(character)
      expect(await launchPage.evaluate(() =>
        document.activeElement === (window as unknown as { __mcpNameInput?: Element | null }).__mcpNameInput,
      )).toBe(true)
    }
    await expect(nameInput).toHaveValue('mcp-demo')

    // Default No Login hits 401 without an OAuth challenge -> automatically switch to API Key.
    await launchPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    await expect(launchPage.locator('[data-miuagent-mcp-launch="tab-bearer"]')).toHaveAttribute('data-active', 'true', { timeout: 30_000 })
    await expect(launchPage.locator('[data-miuagent-mcp-launch="error"]')).toContainText('needs an API key')
    const tokenInput = launchPage.locator('[data-miuagent-mcp-launch="token-input"]')
    await expect(tokenInput).toBeVisible()
    await tokenInput.fill('')
    await tokenInput.focus()
    await launchPage.evaluate(() => {
      const element = document.querySelector('[data-miuagent-mcp-launch="token-input"]')
      ;(window as unknown as { __mcpTokenInput?: Element | null }).__mcpTokenInput = element
    })
    for (const character of 'launch-secret-123') {
      await launchPage.keyboard.type(character)
      expect(await launchPage.evaluate(() =>
        document.activeElement === (window as unknown as { __mcpTokenInput?: Element | null }).__mcpTokenInput,
      )).toBe(true)
    }
    await expect(tokenInput).toHaveValue('launch-secret-123')
    await launchPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    await expect(launchPage.locator('[data-miuagent-mcp-launch="connected-notice"]'))
      .toContainText('✓ Connected · 1 tools ready', { timeout: 45_000 })
    await expect(mcpDialog).toHaveCount(0, { timeout: 20_000 })
    const composer = launchPage.locator('[data-composer-input="true"]')
    await expect(composer).toBeVisible({ timeout: 60_000 })
    const expectedPrompt = buildMcpStarterPrompt('mcp-demo', 1, 'en')
    await expect.poll(async () => (await composer.innerText()).trim(), { timeout: 30_000 }).toBe(expectedPrompt)
    expect(new URL(launchPage.url()).searchParams.has('mcp')).toBe(false)
    await launchPage.waitForTimeout(500)
    expect(launchAnthropicRequests).toEqual([])
    expect(demoServer.requests.some(request => request.rpc === 'initialize'
      && request.auth === 'Bearer launch-secret-123')).toBe(true)

    // S1 isolation: bearer key is only in the private IndexedDB vault, never OPFS/storage/URL.
    const vault = await readVault(launchPage)
    expect(JSON.stringify(vault)).toContain('launch-secret-123')
    const opfsAfter = await readOpfs(launchPage)
    expect(opfsAfter.some(file => file.path === 'home/.credentials.yaml')).toBe(false)
    expect(opfsAfter.some(file => file.text.includes('launch-secret-123'))).toBe(false)
    const profilePatch = opfsAfter.find(file => file.path === 'home/profiles/web/cordis.patch.yml')
    expect(profilePatch?.text).toContain('mcp-server-mcp-demo')
    expect(profilePatch?.text).toContain('${credential:')
    expect(profilePatch?.text).not.toContain('launch-secret-123')
    expect(await launchPage.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('launch-secret-123')
    expect(launchPage.url()).not.toContain('launch-secret-123')

    // 4. Old user revisiting the same normalized URL gets the gentle Already connected shortcut.
    await launchPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://mcp-demo.example/mcp/')}`, { waitUntil: 'domcontentloaded' })
    await expect(mcpDialog).toBeVisible({ timeout: 15_000 })
    await expect(launchPage.locator('[data-miuagent-mcp-launch="existing-message"]'))
      .toContainText('Already connected as mcp-demo (1 tools)', { timeout: 60_000 })
    await expect(launchPage.locator('[data-miuagent-mcp-launch="open-workspace"]')).toBeVisible()
    await launchPage.locator('[data-miuagent-mcp-launch="open-workspace"]').click()
    await expect(mcpDialog).toHaveCount(0, { timeout: 20_000 })
    await expect.poll(async () => (await composer.innerText()).trim(), { timeout: 30_000 }).toBe(expectedPrompt)
    expect(new URL(launchPage.url()).searchParams.has('mcp')).toBe(false)
    await launchPage.waitForTimeout(400)
    expect(launchAnthropicRequests).toEqual([])
    expect(launchErrors).toEqual([])
  } finally {
    await launchContext.close()
  }

  // 1b. No-extension 403 guidance links to the companion extension and offers copyable CORS/Origin text.
  const forbiddenContext = await browser.newContext()
  await forbiddenContext.route('https://mcp-403.example/**', async (route) => {
    const method = route.request().method()
    if (method === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name',
        },
      })
      return
    }
    await route.fulfill({
      status: 403,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'text/plain' },
      body: 'forbidden',
    })
  })
  const forbiddenPage = await forbiddenContext.newPage()
  const forbiddenErrors: string[] = []
  forbiddenPage.on('pageerror', error => { forbiddenErrors.push(error.message) })
  try {
    await forbiddenPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://mcp-403.example/mcp')}`, { waitUntil: 'domcontentloaded' })
    const forbiddenDialog = forbiddenPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(forbiddenDialog).toBeVisible({ timeout: 15_000 })
    await forbiddenPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    const forbiddenError = forbiddenPage.locator('[data-miuagent-mcp-launch="error"]')
    await expect(forbiddenError).toContainText('Some remote MCP servers reject browser Origins with 403', { timeout: 30_000 })
    const extensionLink = forbiddenPage.locator('[data-miuagent-mcp-launch="forbidden-extension-link"]')
    await expect(extensionLink).toHaveAttribute('href', '/#extension')
    await expect(extensionLink).toHaveAttribute('target', '_blank')
    await expect(extensionLink).toHaveAttribute('rel', 'noopener noreferrer')
    await expect(forbiddenPage.locator('[data-miuagent-mcp-launch="copy-cors"]')).toBeVisible()
    expect(new URL(forbiddenPage.url()).searchParams.get('mcp')).toBe('https://mcp-403.example/mcp')
    expect(forbiddenErrors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await forbiddenContext.close()
  }

  // 1c. Hidden WWW-Authenticate on bare 401 probes same-origin OAuth discovery and switches to OAuth.
  const oauthFallbackContext = await browser.newContext()
  await oauthFallbackContext.route('https://mcp-oauth-fallback.example/**', async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name',
        },
      })
      return
    }
    if (url.pathname.includes('/.well-known/oauth-protected-resource')
      || url.pathname.includes('/.well-known/oauth-authorization-server')) {
      await route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization_servers: ['https://oauth-fallback-as.example'] }),
      })
      return
    }
    await route.fulfill({
      status: 401,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'text/plain' },
      body: 'unauthorized',
    })
  })
  const oauthFallbackPage = await oauthFallbackContext.newPage()
  const oauthFallbackErrors: string[] = []
  oauthFallbackPage.on('pageerror', error => { oauthFallbackErrors.push(error.message) })
  try {
    await oauthFallbackPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://mcp-oauth-fallback.example/mcp')}`, { waitUntil: 'domcontentloaded' })
    const oauthFallbackDialog = oauthFallbackPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(oauthFallbackDialog).toBeVisible({ timeout: 15_000 })
    await oauthFallbackPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    await expect(oauthFallbackPage.locator('[data-miuagent-mcp-launch="tab-oauth"]'))
      .toHaveAttribute('data-active', 'true', { timeout: 30_000 })
    await expect(oauthFallbackPage.locator('[data-miuagent-mcp-launch="oauth-highlight"]'))
      .toContainText('requires OAuth sign-in')
    expect(oauthFallbackErrors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await oauthFallbackContext.close()
  }

  // 2. Unsafe public URL is rejected before any request and guides local development to Connectors.
  const invalidContext = await browser.newContext()
  const invalidPage = await invalidContext.newPage()
  const invalidRequests: string[] = []
  invalidPage.on('request', request => {
    if (request.url().includes('127.0.0.1:8080')) invalidRequests.push(request.url())
  })
  try {
    await invalidPage.goto(`${APP_URL}?mcp=${encodeURIComponent('http://127.0.0.1:8080/mcp')}`, { waitUntil: 'domcontentloaded' })
    const invalidDialog = invalidPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(invalidDialog).toBeVisible({ timeout: 15_000 })
    await expect(invalidPage.locator('[data-miuagent-mcp-launch="invalid-notice"]'))
      .toContainText('Plugins → Connectors')
    await expect(invalidPage.locator('[data-miuagent-mcp-launch="invalid-notice"]'))
      .toContainText('http://127.0.0.1')
    expect(invalidRequests).toEqual([])
    await invalidPage.locator('[data-miuagent-mcp-launch="close"]').click()
    await expect(invalidDialog).toHaveCount(0)
    expect(new URL(invalidPage.url()).searchParams.has('mcp')).toBe(false)
  } finally {
    await invalidContext.close()
  }

  // 5. CORS block rolls back a newly created row, keeps ?mcp=, and renders privacy-stanced recovery.
  const corsContext = await browser.newContext()
  await corsContext.addInitScript(() => {
    const state = window as unknown as { __copiedTexts?: string[] }
    state.__copiedTexts = []
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text: string) => { state.__copiedTexts!.push(text) } },
      })
    } catch { /* ignore */ }
  })
  await corsContext.route('https://mcp-cors.example/**', route => route.abort('failed'))
  const corsPage = await corsContext.newPage()
  const corsErrors: string[] = []
  corsPage.on('pageerror', error => { corsErrors.push(error.message) })
  try {
    await corsPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://mcp-cors.example/mcp')}`, { waitUntil: 'domcontentloaded' })
    const corsDialog = corsPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(corsDialog).toBeVisible({ timeout: 15_000 })
    await corsPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    const corsBox = corsPage.locator('[data-miuagent-mcp-launch="cors"]')
    await expect(corsBox).toBeVisible({ timeout: 45_000 })
    await expect(corsPage.locator('[data-miuagent-mcp-launch="cors-body"]')).toContainText('local-first')
    await expect(corsPage.locator('[data-miuagent-mcp-launch="cors-body"]')).toContainText('https://mcp-cors.example')
    await expect(corsPage.locator('[data-miuagent-mcp-launch="extension-link"]')).toBeVisible()
    await expect(corsPage.locator('[data-miuagent-mcp-launch="cors-trust"]')).toContainText('never reads other pages')
    await expect(corsPage.locator('[data-miuagent-mcp-launch="reload-retry"]')).toBeVisible()
    expect(new URL(corsPage.url()).searchParams.get('mcp')).toBe('https://mcp-cors.example/mcp')
    const copyCors = corsPage.locator('[data-miuagent-mcp-launch="copy-cors"]')
    await copyCors.click()
    await expect(copyCors).toContainText('Copied CORS request')
    const copied = await corsPage.evaluate(() => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [])
    expect(copied).toHaveLength(1)
    const clientOrigin = new URL(corsPage.url()).origin
    expect(copied[0]?.toLowerCase()).toContain('access-control-allow-origin')
    expect(copied[0]?.toLowerCase()).toContain('www-authenticate')
    expect(copied[0]?.toLowerCase()).toContain('mcp-session-id')
    expect(copied[0]?.toLowerCase()).toContain('mcp-protocol-version')
    expect(copied[0]?.toLowerCase()).toContain('mcp-method')
    expect(copied[0]?.toLowerCase()).toContain('mcp-name')
    expect(copied[0]).toContain(clientOrigin)
    expect(copied[0]).not.toContain('mcp-cors.example')
    await expect.poll(async () => {
      const corsFiles = await readOpfs(corsPage)
      const corsPatch = corsFiles.find(file => file.path === 'home/profiles/web/cordis.patch.yml')
      return (corsPatch?.text ?? '').includes('mcp-cors')
    }, { timeout: 20_000 }).toBe(false)
    expect(corsErrors).toEqual([])
  } finally {
    await corsContext.close()
  }

  // 6. OAuth 2.1 PKCE through ?mcp=...&auth=oauth with manual link and callback completion.
  const oauthContext = await browser.newContext()
  await oauthContext.route('https://oauth-demo.example/**', route => forwardRouteToLocal(route, oauthPair.localResourceUrl))
  await oauthContext.route('https://auth-demo.example/**', route => forwardRouteToLocal(route, oauthPair.localAuthorizationServerOrigin))
  const oauthPage = await oauthContext.newPage()
  const oauthErrors: string[] = []
  oauthPage.on('pageerror', error => { oauthErrors.push(error.message) })
  try {
    await oauthPage.goto(`${APP_URL}?mcp=${encodeURIComponent('https://oauth-demo.example/mcp')}&auth=oauth&name=oauth-demo`, {
      waitUntil: 'domcontentloaded',
    })
    const oauthDialog = oauthPage.locator('[data-miuagent-mcp-launch="dialog"]')
    await expect(oauthDialog).toBeVisible({ timeout: 15_000 })
    await expect(oauthPage.locator('[data-miuagent-mcp-launch="tab-oauth"]')).toHaveAttribute('data-active', 'true')
    const popupPromise = oauthContext.waitForEvent('page', { timeout: 60_000 })
    await oauthPage.locator('[data-miuagent-mcp-launch="connect"]').click()
    const authLink = oauthPage.locator('[data-miuagent-mcp-launch="auth-link"]')
    await expect(authLink).toBeVisible({ timeout: 30_000 })
    const authHref = await authLink.getAttribute('href')
    expect(authHref?.startsWith('https://auth-demo.example/authorize')).toBe(true)
    expect(await authLink.getAttribute('target')).toBe('_blank')
    expect(await authLink.getAttribute('rel')).toBe('noopener noreferrer')
    releaseAuthorize?.()
    const popup = await popupPromise
    await popup.waitForURL(url => url.pathname.startsWith('/mcp/oauth/callback/'), { timeout: 60_000 })
    const expectedCallbackId = createHash('sha256').update('mcp-client/oauth-demo').digest('hex')
    expect(new URL(popup.url()).pathname).toBe(`/mcp/oauth/callback/${expectedCallbackId}`)
    await expect(oauthDialog).toHaveCount(0, { timeout: 60_000 })
    const oauthComposer = oauthPage.locator('[data-composer-input="true"]')
    await expect(oauthComposer).toBeVisible({ timeout: 60_000 })
    const expectedOAuthPrompt = buildMcpStarterPrompt('oauth-demo', 1, 'en')
    await expect.poll(async () => (await oauthComposer.innerText()).trim(), { timeout: 30_000 }).toBe(expectedOAuthPrompt)
    expect(new URL(oauthPage.url()).searchParams.has('mcp')).toBe(false)
    expect(oauthPair.counts.token).toBeGreaterThanOrEqual(1)
    expect(oauthPair.counts.register).toBeGreaterThanOrEqual(1)
    const oauthVault = await readVault(oauthPage) as {
      credentialRecords?: Record<string, { kind?: string; payload?: { tokens?: Record<string, string> } }>
    }
    const grant = oauthVault.credentialRecords?.['mcp-client/oauth-demo']
    expect(grant?.kind).toBe('grant')
    expect(grant?.payload?.tokens?.access_token).toBe(oauthPair.issuedAccessTokens[0])
    const oauthOpfs = await readOpfs(oauthPage)
    for (const token of [...oauthPair.issuedAccessTokens, ...oauthPair.issuedRefreshTokens]) {
      expect(oauthOpfs.some(file => file.text.includes(token))).toBe(false)
    }
    expect(oauthErrors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await oauthContext.close()
  }

  // 7. ?skill= wins over ?mcp=: only the Skill runner card mounts and mcp-runner stays unloaded.
  const coexistContext = await browser.newContext()
  await coexistContext.route(/\/_skill\/tree(?:\?|$)/u, route => route.fulfill({
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } }),
  }))
  const coexistPage = await coexistContext.newPage()
  const coexistRequests: string[] = []
  coexistPage.on('request', request => {
    const url = request.url()
    if (url.includes('/assets/') || url.startsWith('https://mcp-demo.example')) coexistRequests.push(url)
  })
  try {
    await coexistPage.goto(
      `${APP_URL}?skill=${encodeURIComponent('demo/missing/main')}&mcp=${encodeURIComponent('https://mcp-demo.example/mcp')}`,
      { waitUntil: 'domcontentloaded' },
    )
    await expect(coexistPage.locator('[data-miuagent-skill-launch="dialog"]')).toBeVisible({ timeout: 15_000 })
    await expect(coexistPage.locator('[data-miuagent-mcp-launch="dialog"]')).toHaveCount(0)
    expect(coexistRequests.some(url => url.includes('/assets/mcp-runner-'))).toBe(false)
    expect(coexistRequests.some(url => url.startsWith('https://mcp-demo.example'))).toBe(false)
  } finally {
    await coexistContext.close()
    await demoServer.close()
    await oauthPair.close()
  }
})


test('24. GitHub Skill collection discovery reviews eligible skills, lazily expands previews, overwrites conflicts sequentially, persists to OPFS, and opens a collection starter prompt', async ({ browser }) => {
  test.setTimeout(480_000)
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors: string[] = []
  const externalRequests: string[] = []
  const apiGithubRequests: string[] = []
  const treeCalls: string[] = []
  const rawCalls: string[] = []
  const anthropicRequests: string[] = []
  const unexpectedSkillRequests: string[] = []
  let collectionPhase = false

  const corsHeaders = {
    'access-control-allow-origin': '*',
    'content-type': 'application/json; charset=utf-8',
  }
  const textHeaders = {
    'access-control-allow-origin': '*',
    'content-type': 'text/plain; charset=utf-8',
  }
  const jsonFulfill = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, headers: corsHeaders, body: JSON.stringify(body) })

  const invoiceV1 = '---\nname: invoice-demo\ndescription: Existing invoice helper\n---\n# Invoice v1\n\nINVOICE_V1_MARKER\n'
  const invoiceV2 = '---\nname: invoice-demo\ndescription: Updated batch invoice helper\n---\n# Invoice v2\n\nINVOICE_V2_MARKER\n'
  const staleFile = 'STALE_FILE_FROM_V1\n'
  const helperV2 = 'print("invoice-v2-helper")\n'
  const coverMd = '---\nname: cover-letter\ndescription: Build a concise cover letter\n---\n# Cover Letter\n\nCOVER_LETTER_MARKER\n'
  const cvMd = '---\nname: cv-builder\ndescription: Assemble a CV with an HTML template\n---\n# CV Builder\n\nCV_BUILDER_MARKER\n'
  const cvTemplate = '<article><h1>CV TEMPLATE MARKER</h1></article>\n'

  page.on('pageerror', error => { errors.push(error.message) })
  context.on('request', request => {
    const url = request.url()
    if (url.includes('/anthropic/')) anthropicRequests.push(url)
    if (url.includes('/_skill/') && !url.includes('/_skill/tree')) unexpectedSkillRequests.push(url)
    if (url.includes('api.github.com')) apiGithubRequests.push(url)
    if (/^https?:/u.test(url)) {
      const origin = new URL(url).origin
      if (origin !== BASE_URL && origin !== 'https://raw.githubusercontent.com') externalRequests.push(url)
    }
  })

  await context.route(/\/_skill\/tree(?:\?|$)/u, async (route) => {
    const url = new URL(route.request().url())
    treeCalls.push(url.href)
    const owner = url.searchParams.get('owner') ?? ''
    const repo = url.searchParams.get('repo') ?? ''
    const treePath = url.searchParams.get('path') ?? ''
    const treeRef = url.searchParams.get('ref') ?? 'main'
    if (owner === 'demo' && repo === 'repo' && treePath === 'skills/invoice-demo') {
      await jsonFulfill(route, 200, {
        owner: 'demo', repo: 'repo', ref: treeRef, dirPath: treePath,
        files: ['SKILL.md', 'stale.txt'], skippedFiles: [],
      })
      return
    }
    if (owner === 'demo' && repo === 'repo' && treePath === 'skills') {
      await jsonFulfill(route, 200, {
        kind: 'collection',
        owner: 'demo', repo: 'repo', ref: treeRef, dirPath: treePath,
        totalFound: 4,
        truncated: false,
        skills: [
          {
            relDir: 'cover-letter', eligible: true,
            files: ['SKILL.md'], skippedFiles: [], knownBytes: coverMd.length,
          },
          {
            relDir: 'cv-builder', eligible: true,
            files: ['SKILL.md', 'templates/cv.html'], skippedFiles: [], knownBytes: cvMd.length + cvTemplate.length,
          },
          {
            relDir: 'invoice-demo', eligible: true,
            files: ['SKILL.md', 'helper.py'], skippedFiles: [], knownBytes: invoiceV2.length + helperV2.length,
          },
          {
            relDir: 'huge-skill', eligible: false, reason: 'skill_md_too_large', fileCount: 0, knownBytes: 90_000,
          },
        ],
      })
      return
    }
    await jsonFulfill(route, 404, { error: { type: 'not_found_error', message: 'Not found', code: 'not_found' } })
  })

  await context.route('https://raw.githubusercontent.com/**', async (route) => {
    const url = new URL(route.request().url())
    rawCalls.push(url.href)
    const path = url.pathname
    if (path === '/demo/repo/main/skills/invoice-demo/SKILL.md') {
      await route.fulfill({ status: 200, headers: textHeaders, body: collectionPhase ? invoiceV2 : invoiceV1 })
      return
    }
    if (path === '/demo/repo/main/skills/invoice-demo/stale.txt' && !collectionPhase) {
      await route.fulfill({ status: 200, headers: textHeaders, body: staleFile })
      return
    }
    if (path === '/demo/repo/main/skills/invoice-demo/helper.py' && collectionPhase) {
      await route.fulfill({ status: 200, headers: textHeaders, body: helperV2 })
      return
    }
    if (path === '/demo/repo/main/skills/cover-letter/SKILL.md') {
      await route.fulfill({ status: 200, headers: textHeaders, body: coverMd })
      return
    }
    if (path === '/demo/repo/main/skills/cv-builder/SKILL.md') {
      await route.fulfill({ status: 200, headers: textHeaders, body: cvMd })
      return
    }
    if (path === '/demo/repo/main/skills/cv-builder/templates/cv.html') {
      await route.fulfill({ status: 200, headers: textHeaders, body: cvTemplate })
      return
    }
    await route.fulfill({ status: 404, headers: textHeaders, body: 'not found' })
  })

  const readSkillsOpfs = async (): Promise<Array<{ path: string; text: string }>> => {
    const files = await readOpfs(page)
    return files
      .filter(file => file.path.startsWith('home/skills/'))
      .map(file => ({ path: file.path.slice('home/skills/'.length), text: file.text }))
  }

  try {
    // 1. Preinstall invoice-demo through the unchanged single-skill path.
    await page.goto(`${APP_URL}?skill=demo/repo/main/skills/invoice-demo`, { waitUntil: 'commit' })
    const singleDialog = page.locator('[data-miuagent-skill-launch="dialog"]')
    await expect(singleDialog).toBeVisible({ timeout: 15_000 })
    const singleInstall = singleDialog.locator('[data-miuagent-skill-launch="install"]')
    await expect(singleInstall).toBeEnabled({ timeout: 60_000 })
    await singleInstall.click()
    await expect(singleDialog).toHaveCount(0, { timeout: 30_000 })
    expect(new URL(page.url()).searchParams.has('skill')).toBe(false)
    await expect(page.locator('[data-composer-input="true"]')).toBeVisible({ timeout: 60_000 })
    await expect.poll(async () => (await readSkillsOpfs()).map(file => file.path).sort(), { timeout: 30_000 })
      .toEqual(['invoice-demo/SKILL.md', 'invoice-demo/stale.txt'])
    collectionPhase = true
    const rawCallsBeforeCollection = rawCalls.length
    const treeCallsBeforeCollection = treeCalls.length

    // 2. Open the collection link; review card appears with eligible rows and an unavailable section.
    await page.goto('about:blank')
    await page.goto(`${APP_URL}?skill=demo/repo/main/skills`, { waitUntil: 'commit' })
    const dialog = page.locator('[data-miuagent-skill-launch="collection-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)
    await expect(dialog.locator('[data-miuagent-skill-collection="title"]')).toHaveText('repo Skill collection')
    await expect(dialog.locator('[data-miuagent-skill-collection="source-url"]'))
      .toHaveText('https://github.com/demo/repo/tree/main/skills')
    await expect(dialog.locator('[data-miuagent-skill-collection="row"]')).toHaveCount(4)
    const unavailable = dialog.locator('[data-miuagent-skill-collection="unavailable-list"]')
    await expect(unavailable).toContainText('huge-skill')
    await expect(unavailable).toContainText('SKILL.md exceeds 64 KiB')
    await expect(unavailable).not.toContainText('CV Builder')
    const collectionRawCalls = rawCalls.slice(rawCallsBeforeCollection)
    expect(collectionRawCalls.some(url => url.includes('templates/cv.html'))).toBe(false)
    expect(collectionRawCalls.some(url => url.includes('helper.py'))).toBe(false)
    expect(collectionRawCalls.some(url => url.includes('huge-skill'))).toBe(false)
    expect(collectionRawCalls.filter(url => url.endsWith('/SKILL.md'))).toHaveLength(3)

    // 3. Lazy file preview fetches companion files only after expanding a row.
    const cvRow = dialog.locator('[data-miuagent-skill-collection="row"][data-rel-dir="cv-builder"]')
    await expect(cvRow.locator('[data-miuagent-skill-collection="row-name"]')).toHaveText('cv-builder')
    await cvRow.locator('summary').click()
    await expect(cvRow.locator('[data-miuagent-skill-collection="row-files"]')).toContainText('CV TEMPLATE MARKER')
    expect(rawCalls.slice(rawCallsBeforeCollection).some(url => url.endsWith('/skills/cv-builder/templates/cv.html'))).toBe(true)
    await expect(cvRow.locator('[data-miuagent-skill-collection="row-details"]')).toHaveAttribute('open', '')

    // 4. Preinstalled invoice-demo blocks install until overwrite is explicitly acknowledged.
    const install = dialog.locator('[data-miuagent-skill-collection="install"]')
    await expect(dialog.locator('[data-miuagent-skill-collection="conflict-message"]'))
      .toContainText('invoice-demo', { timeout: 60_000 })
    await expect(install).toBeDisabled()
    const invoiceRow = dialog.locator('[data-miuagent-skill-collection="row"][data-rel-dir="invoice-demo"]')
    await expect(invoiceRow.locator('[data-miuagent-skill-collection="row-conflict-tag"]')).toBeVisible()
    await dialog.locator('[data-miuagent-skill-collection="overwrite-checkbox"]').check()
    await expect(install).toBeEnabled()
    const rawBeforeInstall = rawCalls.length
    await install.click()
    await expect(dialog).toHaveCount(0, { timeout: 60_000 })
    expect(new URL(page.url()).searchParams.has('skill')).toBe(false)
    expect(rawCalls.slice(rawBeforeInstall).some(url => url.includes('huge-skill'))).toBe(false)

    // 5. Starter prompt is local, prefilled, and not auto-sent.
    const composer = page.locator('[data-composer-input="true"]')
    await expect(composer).toBeVisible({ timeout: 60_000 })
    const expectedPrompt = buildSkillCollectionStarterPrompt(['cover-letter', 'cv-builder', 'invoice-demo'], 'en')
    await expect.poll(async () => (await composer.innerText()).trim(), { timeout: 30_000 }).toBe(expectedPrompt)
    await page.waitForTimeout(500)
    expect(anthropicRequests).toEqual([])
    await expect(page.locator('[data-miuagent-welcome="dialog"]')).toHaveCount(0)

    // 6. Installed files persist in OPFS, stale files removed on overwrite, and no unavailable skill exists.
    const installedFiles = await readSkillsOpfs()
    const byPath = new Map(installedFiles.map(file => [file.path, file.text]))
    expect(byPath.get('cover-letter/SKILL.md')).toContain('COVER_LETTER_MARKER')
    expect(byPath.get('cv-builder/SKILL.md')).toContain('CV_BUILDER_MARKER')
    expect(byPath.get('cv-builder/templates/cv.html')).toContain('CV TEMPLATE MARKER')
    expect(byPath.get('invoice-demo/SKILL.md')).toContain('INVOICE_V2_MARKER')
    expect(byPath.get('invoice-demo/helper.py')).toContain('invoice-v2-helper')
    expect(byPath.has('invoice-demo/stale.txt')).toBe(false)
    expect(installedFiles.some(file => file.path.startsWith('huge-skill/'))).toBe(false)

    expect(treeCalls.slice(treeCallsBeforeCollection).some(url => url.includes('/_skill/tree?owner=demo&repo=repo&ref=main&path=skills')))
      .toBe(true)
    expect(unexpectedSkillRequests).toEqual([])
    expect(apiGithubRequests).toEqual([])
    expect(externalRequests).toEqual([])
    expect(errors.filter(message => !message.includes('Failed to load resource'))).toEqual([])
  } finally {
    await context.close()
  }
})
