/**
 * Thin stateless Hono gateway: anonymous PoW quota issuance, native DeepSeek
 * reverse proxy (BYOK passthrough or server-funded anonymous pool), mock
 * upstream for keyless E2E, and strict security/header policy. No Node APIs
 * are imported here so the same module runs on Node.js and Cloudflare Workers.
 */
import { Hono, type Context } from 'hono'
import {
  ANON_SENTINEL, ANON_TOKEN_PREFIX, BYOK_MAX_BODY_BYTES,
  CHALLENGE_TTL_MS, DEFAULT_FREE_MODEL, FREE_ASR_MAX_BODY_BYTES, FREE_CONCURRENCY_TTL_MS, FREE_MAX_BODY_BYTES, FREE_MAX_TOKENS,
  HEADER_DAILY_BUDGET_EXHAUSTED, HEADER_PROXY_MODE, HEADER_QUOTA_REMAINING, QUOTA_CHALLENGE_PATH, QUOTA_CLAIM_PATH,
  TOKEN_TTL_MS, VAULT_SENTINEL, type ProxyMode, type QuotaChallenge, type QuotaClaimRequest, type QuotaClaimResponse,
} from '../shared/protocol.ts'
import { verifyPow } from '../shared/pow.ts'
import {
  GITHUB_REF_PATTERN,
  SKILL_BINARY_EXTS,
  SKILL_COLLECTION_MAX_TREE_BYTES,
  SKILL_IGNORED_DIRS,
  SKILL_MAX_DEPTH,
  SKILL_MAX_FILES,
  SKILL_MAX_TOTAL_BYTES,
  SKILL_MD_MAX_BYTES,
  SKILL_MAX_TREE_SUBREQUESTS,
  SKILL_TREE_PATH,
  encodeGitHubRepoPath,
  extractCollectionFromGitTree,
  validateGitHubTreeQuery,
  validateSkillRelativePath,
  type GitTreeEntryInput,
  type SkillCollectionTreeEntry,
} from '../shared/skill-validation.ts'
import { extractClientIp, maskIpPrefix } from './client-ip.ts'
import { MemoryQuotaStore, type QuotaStore } from './quota-store.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface SkillTreePayload {
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly dirPath: string
  readonly files: readonly string[]
  readonly skippedFiles: readonly string[]
}

export interface SkillCollectionTreePayload {
  readonly kind: 'collection'
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly dirPath: string
  readonly skills: readonly SkillCollectionTreeEntry[]
  readonly totalFound: number
  readonly truncated: boolean
}

export interface SkillTreeCache {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
}

interface SkillTreeCacheEnvelope {
  readonly freshUntil: number
  readonly rootEtag?: string
  readonly payload: SkillTreePayload | SkillCollectionTreePayload
}

export interface GatewayConfig {
  readonly upstreamMode: 'mock' | 'deepseek'
  readonly upstreamBaseUrl: string
  readonly deepseekApiKey: string | undefined
  readonly hmacSecret: string
  readonly freeAllowedModels: readonly string[]
  readonly freeMaxTokens: number
  readonly freeMaxBodyBytes: number
  readonly freeAsrMaxBodyBytes: number
  readonly freeAllowSpeech: boolean
  readonly freeSpeechMicroUsd: number
  readonly byokMaxBodyBytes: number
  readonly freeDailyIpRequests: number
  readonly freeDailyIpTokens: number
  readonly freeDailyIpTools: number
  readonly freeToolMicroUsd: number
  readonly freeMaxConcurrency: number
  readonly dailyFreeBudgetMicroUsd: number
  readonly freeConcurrencyTtlMs: number
  readonly challengeTtlMs: number
  readonly tokenTtlMs: number
  readonly powBaseDifficulty: number
  readonly powIncrementPerClaim: number
  readonly powMaxClaimsPerWindow: number
  readonly powClaimWindowMs: number
  readonly upstreamTimeoutMs: number
  readonly ipMode: 'node' | 'cf'
  readonly trustProxyHops: number
  readonly store: QuotaStore
  readonly now: () => number
  readonly fetchImpl: typeof fetch
  readonly byokWindow?: Map<string, number[]>
  readonly githubToken: string | undefined
  readonly skillTreeRpm: number
  readonly skillTreeCacheTtlSec: number
  readonly skillTreeStaleTtlSec: number
  readonly skillTreeTimeoutMs: number
  readonly skillTreeWindow?: Map<string, number[]>
  readonly skillTreeCache?: SkillTreeCache
}

export interface GatewayConfigOptions {
  readonly store?: QuotaStore
  readonly ipMode?: 'node' | 'cf'
  readonly now?: () => number
  readonly fetchImpl?: typeof fetch
  readonly byokWindow?: Map<string, number[]>
  readonly githubToken?: string
  readonly skillTreeRpm?: number
  readonly skillTreeCacheTtlSec?: number
  readonly skillTreeStaleTtlSec?: number
  readonly skillTreeTimeoutMs?: number
  readonly skillTreeWindow?: Map<string, number[]>
  readonly skillTreeCache?: SkillTreeCache
}

type Env = Record<string, string | undefined>

function intEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback
}

function numEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Build the gateway configuration from deployment environment variables. */
export function resolveGatewayConfig(env: Env, options: GatewayConfigOptions = {}): GatewayConfig {
  const mode = env.UPSTREAM_MODE === 'deepseek' ? 'deepseek' : 'mock'
  const base = (env.UPSTREAM_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, '')
  if (mode === 'deepseek' && (env.QUOTA_HMAC_SECRET === undefined || env.QUOTA_HMAC_SECRET.length < 32)) {
    throw new Error('QUOTA_HMAC_SECRET must be set to at least 32 characters when UPSTREAM_MODE=deepseek')
  }
  const now = options.now ?? (() => Date.now())
  return {
    upstreamMode: mode,
    upstreamBaseUrl: base,
    deepseekApiKey: env.DEEPSEEK_API_KEY || undefined,
    hmacSecret: mode === 'deepseek' ? env.QUOTA_HMAC_SECRET as string : (env.QUOTA_HMAC_SECRET || 'dsh-web-dev-secret-change-me'),
    freeAllowedModels: (env.FREE_ALLOWED_MODELS ?? DEFAULT_FREE_MODEL).split(',').map(v => v.trim()).filter(Boolean),
    freeMaxTokens: Math.max(1, intEnv(env, 'FREE_MAX_TOKENS', FREE_MAX_TOKENS)),
    freeMaxBodyBytes: intEnv(env, 'FREE_MAX_BODY_BYTES', FREE_MAX_BODY_BYTES),
    freeAsrMaxBodyBytes: intEnv(env, 'FREE_ASR_MAX_BODY_BYTES', FREE_ASR_MAX_BODY_BYTES),
    freeAllowSpeech: !['0', 'false'].includes((env.FREE_ALLOW_SPEECH ?? '').trim().toLowerCase()),
    freeSpeechMicroUsd: numEnv(env, 'FREE_SPEECH_MICRO_USD', 2000),
    freeMaxConcurrency: Math.max(1, intEnv(env, 'FREE_MAX_CONCURRENCY', 4)),
    byokMaxBodyBytes: intEnv(env, 'BYOK_MAX_BODY_BYTES', BYOK_MAX_BODY_BYTES),
    freeDailyIpRequests: intEnv(env, 'FREE_DAILY_IP_REQUESTS', 200),
    freeDailyIpTokens: intEnv(env, 'FREE_DAILY_IP_TOKENS', 2_000_000),
    freeDailyIpTools: intEnv(env, 'FREE_DAILY_IP_TOOL_REQUESTS', 30),
    freeToolMicroUsd: numEnv(env, 'FREE_TOOL_MICRO_USD', 2000),
    dailyFreeBudgetMicroUsd: numEnv(env, 'DAILY_FREE_BUDGET_USD', 1) * 1_000_000,
    freeConcurrencyTtlMs: intEnv(env, 'FREE_CONCURRENCY_TTL_MS', FREE_CONCURRENCY_TTL_MS),
    challengeTtlMs: intEnv(env, 'CHALLENGE_TTL_MS', CHALLENGE_TTL_MS),
    tokenTtlMs: intEnv(env, 'TOKEN_TTL_MS', TOKEN_TTL_MS),
    powBaseDifficulty: intEnv(env, 'POW_BASE_DIFFICULTY', 16),
    powIncrementPerClaim: intEnv(env, 'POW_INCREMENT_PER_CLAIM', 2),
    powMaxClaimsPerWindow: intEnv(env, 'POW_MAX_CLAIMS_PER_WINDOW', 8),
    powClaimWindowMs: intEnv(env, 'POW_CLAIM_WINDOW_MS', 10 * 60 * 1000),
    upstreamTimeoutMs: intEnv(env, 'UPSTREAM_TIMEOUT_MS', 300_000),
    ipMode: options.ipMode ?? 'node',
    trustProxyHops: intEnv(env, 'TRUST_PROXY_HOPS', 0),
    store: options.store ?? new MemoryQuotaStore(now),
    now,
    fetchImpl: options.fetchImpl ?? ((input, init) => fetch(input, init)),
    ...(options.byokWindow === undefined ? {} : { byokWindow: options.byokWindow }),
    githubToken: options.githubToken ?? ((env.GITHUB_TOKEN ?? '').trim() || undefined),
    skillTreeRpm: options.skillTreeRpm ?? intEnv(env, 'SKILL_TREE_RPM', 30),
    skillTreeCacheTtlSec: options.skillTreeCacheTtlSec ?? intEnv(env, 'SKILL_TREE_CACHE_TTL_SEC', 60),
    skillTreeStaleTtlSec: options.skillTreeStaleTtlSec ?? intEnv(env, 'SKILL_TREE_STALE_TTL_SEC', 3600),
    skillTreeTimeoutMs: options.skillTreeTimeoutMs ?? intEnv(env, 'SKILL_TREE_TIMEOUT_MS', 8_000),
    ...(options.skillTreeWindow === undefined ? {} : { skillTreeWindow: options.skillTreeWindow }),
    ...(options.skillTreeCache === undefined ? {} : { skillTreeCache: options.skillTreeCache }),
  }
}

// ── Shared helpers ──────────────────────────────────────────────────────────

function b64urlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return undefined
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return undefined
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

function errorResponse(status: number, type: string, message: string, headers: Record<string, string> = {}, code?: string): Response {
  return jsonResponse({ type: 'error', error: { type, message, ...code === undefined ? {} : { code } } }, status, headers)
}

class BodyTooLargeError extends Error {}

/** Read a request body while counting bytes: abort and 413 as soon as the cap is crossed. */
async function readBodyLimited(source: Pick<Request, 'body'>, limit: number): Promise<Uint8Array> {
  if (source.body === null) return new Uint8Array(0)
  const reader = source.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        throw new BodyTooLargeError(`request body exceeds ${String(limit)} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

interface Credential {
  readonly value: string
  readonly header: 'x-api-key' | 'authorization'
  readonly scheme: string | undefined
}

function extractCredential(headers: Headers): Credential | undefined {
  const apiKey = headers.get('x-api-key')
  if (apiKey !== null && apiKey.trim() !== '') return { value: apiKey.trim(), header: 'x-api-key', scheme: undefined }
  const authorization = headers.get('authorization')
  if (authorization !== null && authorization.trim() !== '') {
    const raw = authorization.trim()
    const match = /^(\S+)\s+(.+)$/.exec(raw)
    if (match !== null) return { value: (match[2] as string).trim(), header: 'authorization', scheme: match[1] }
    return { value: raw, header: 'authorization', scheme: undefined }
  }
  return undefined
}

// Only these request headers cross to the upstream. Cookies, Host, Forwarded,
// and hop-by-hop headers are stripped by construction.
const UPSTREAM_REQUEST_HEADERS = ['content-type', 'anthropic-version', 'anthropic-beta', 'accept', 'x-request-id'] as const

// Only these response headers come back to the browser.
const UPSTREAM_RESPONSE_HEADERS = ['content-type', 'cache-control', 'retry-after', 'x-request-id', 'request-id'] as const

function buildUpstreamHeaders(incoming: Headers, credential: Credential, replacement: string): Headers {
  const headers = new Headers()
  for (const name of UPSTREAM_REQUEST_HEADERS) {
    const value = incoming.get(name)
    if (value !== null) headers.set(name, value)
  }
  // Preserve the credential header shape used by the client (Anthropic x-api-key
  // vs Search/Fetch/OpenAI-style Authorization: Bearer), replacing only the value.
  if (credential.header === 'authorization') {
    headers.set('authorization', credential.scheme === undefined ? replacement : `${credential.scheme} ${replacement}`)
  } else {
    headers.set('x-api-key', replacement)
  }
  return headers
}

type ProxyTargetKind = 'models' | 'messages' | 'files' | 'file' | 'tools-search' | 'tools-fetch' | 'tools-asr' | 'tools-tts'

interface ProxyTarget {
  readonly ok: true
  readonly kind: ProxyTargetKind
  readonly path: string
}

/** Strict allowlist of upstream proxy paths; rejects duplicate/trailing slashes, dot segments and encodings. */
export function classifyProxyPath(pathname: string): ProxyTarget | { readonly ok: false } {
  if (pathname.includes('%') || pathname.includes('\\') || pathname.includes('//')) return { ok: false }
  if (pathname.length > 1 && pathname.endsWith('/')) return { ok: false }
  if (pathname.split('/').some(segment => segment === '.' || segment === '..')) return { ok: false }
  if (pathname === '/models') return { ok: true, kind: 'models', path: pathname }
  if (pathname === '/anthropic/messages' || pathname === '/anthropic/v1/messages') {
    return { ok: true, kind: 'messages', path: pathname }
  }
  if (
    pathname === '/anthropic/files'
    || pathname === '/anthropic/v1/files'
    || /^\/anthropic\/(?:v1\/)?files\/[A-Za-z0-9_-]+$/.test(pathname)
  ) {
    return {
      ok: true,
      kind: pathname === '/anthropic/files' || pathname === '/anthropic/v1/files' ? 'files' : 'file',
      path: pathname,
    }
  }
  if (pathname === '/v1/tools/search') return { ok: true, kind: 'tools-search', path: pathname }
  if (pathname === '/v1/tools/fetch') return { ok: true, kind: 'tools-fetch', path: pathname }
  if (pathname === '/v1/tools/asr') return { ok: true, kind: 'tools-asr', path: pathname }
  if (pathname === '/v1/tools/tts') return { ok: true, kind: 'tools-tts', path: pathname }
  return { ok: false }
}

function buildResponseHeaders(upstream: Headers, mode: ProxyMode, extra: Record<string, string> = {}): Headers {
  const headers = new Headers()
  for (const name of UPSTREAM_RESPONSE_HEADERS) {
    const value = upstream.get(name)
    if (value !== null) headers.set(name, value)
  }
  headers.set(HEADER_PROXY_MODE, mode)
  for (const [name, value] of Object.entries(extra)) headers.set(name, value)
  return headers
}

const ALLOWED_SSE_USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const

interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

function applyUsage(target: UsageTotals, raw: unknown): void {
  if (typeof raw !== 'object' || raw === null) return
  const fields = raw as Record<string, unknown>
  for (const key of ALLOWED_SSE_USAGE_KEYS) {
    const value = fields[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    if (key === 'input_tokens') target.inputTokens = Math.max(target.inputTokens, value)
    else if (key === 'output_tokens') target.outputTokens = Math.max(target.outputTokens, value)
    else if (key === 'cache_read_input_tokens') target.cacheReadTokens = Math.max(target.cacheReadTokens, value)
    else target.cacheWriteTokens = Math.max(target.cacheWriteTokens, value)
  }
}

/** Non-blocking SSE side parser: observes bytes as they pass and extracts cumulative usage. */
function createSseUsageProbe(): { push(chunk: Uint8Array): void; end(): void; usage: UsageTotals } {
  const text = new TextDecoder()
  const usage: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let buffer = ''
  const handleLine = (line: string): void => {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') return
    try {
      const event = JSON.parse(payload) as Record<string, unknown>
      if (event.type === 'message_start' && typeof event.message === 'object' && event.message !== null) {
        applyUsage(usage, (event.message as Record<string, unknown>).usage)
      } else if (event.type === 'message_delta') {
        applyUsage(usage, event.usage)
      }
    } catch {
      // Partial or non-JSON SSE data is ignored by the probe; the real consumer validates it.
    }
  }
  return {
    push(chunk: Uint8Array): void {
      buffer += text.decode(chunk, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    },
    end(): void {
      buffer += text.decode()
      if (buffer.length > 0) handleLine(buffer)
      buffer = ''
    },
    usage,
  }
}

// Cost expressed in micro-USD per token (USD per 1M tokens numerically equals micro-USD per token).
const INPUT_MICRO_USD_PER_TOKEN = 0.28
const CACHE_READ_MICRO_USD_PER_TOKEN = 0.028
const OUTPUT_MICRO_USD_PER_TOKEN = 0.42

function usageToMicroUsd(usage: UsageTotals): number {
  return usage.inputTokens * INPUT_MICRO_USD_PER_TOKEN
    + usage.cacheReadTokens * CACHE_READ_MICRO_USD_PER_TOKEN
    + usage.cacheWriteTokens * INPUT_MICRO_USD_PER_TOKEN
    + usage.outputTokens * OUTPUT_MICRO_USD_PER_TOKEN
}

function dayKeyOf(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function combineAbortSignals(signal: AbortSignal, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs))
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
}

function freeExhaustedHeaders(): Record<string, string> {
  return {
    [HEADER_PROXY_MODE]: 'anon-free',
    [HEADER_DAILY_BUDGET_EXHAUSTED]: '1',
    'retry-after': '3600',
  }
}

const QUOTA_EXHAUSTED_MESSAGE = '免费额度已用完，请在 Settings → Models 中填入你自己的 DeepSeek API Key 继续使用。'
  + ' Free daily quota exhausted; open Settings → Models and enter your own DeepSeek API Key to continue.'

// ── Mock upstream (Anthropic Messages SSE + tool_use) ───────────────────────

function sseFrame(event: Record<string, unknown>): Uint8Array {
  return encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
}

interface MockPlan {
  readonly text?: string
  readonly toolUse?: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> }
}

function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: unknown; content?: unknown }
    if (message?.role !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    const texts = content
      .filter((block): block is { type: string; text: string } => typeof block === 'object' && block !== null
        && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string')
      .map(block => block.text)
    return texts.join('\n')
  }
  return ''
}

function lastUserMessage(messages: unknown): { role?: unknown; content?: unknown } | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: unknown; content?: unknown } | undefined
    if (message?.role === 'user') return message
  }
  return undefined
}

function hasToolResult(messages: unknown): boolean {
  const last = lastUserMessage(messages)
  if (last === undefined || !Array.isArray(last.content)) return false
  return last.content.some(block => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result')
}

function lastToolResultText(messages: unknown): string {
  const last = lastUserMessage(messages)
  const content = Array.isArray(last?.content) ? last.content : []
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const entry = block as { type?: unknown; content?: unknown }
    if (entry.type !== 'tool_result') continue
    if (typeof entry.content === 'string') parts.push(entry.content)
    else if (Array.isArray(entry.content)) {
      for (const inner of entry.content) {
        if (typeof inner === 'object' && inner !== null && typeof (inner as { text?: unknown }).text === 'string') {
          parts.push((inner as { text: string }).text)
        }
      }
    }
  }
  return parts.join('\n')
}

function lastToolResultImageCount(messages: unknown): number {
  const last = lastUserMessage(messages)
  if (last === undefined || !Array.isArray(last.content)) return 0
  let count = 0
  for (const block of last.content) {
    if (typeof block !== 'object' || block === null) continue
    const entry = block as { type?: unknown; content?: unknown }
    if (entry.type !== 'tool_result' || !Array.isArray(entry.content)) continue
    for (const inner of entry.content) {
      if (typeof inner === 'object' && inner !== null && (inner as { type?: unknown }).type === 'image') count += 1
    }
  }
  return count
}

function lastAssistantToolName(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: unknown; content?: unknown }
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_use') {
        const name = (block as { name?: unknown }).name
        return typeof name === 'string' ? name : undefined
      }
    }
  }
  return undefined
}

const MOCK_WRITE_PATH = '/dsh/workspace/deepseek-harness/default-workspace/hello.txt'

function planMock(body: unknown): MockPlan {
  const request = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
  const messages = request.messages
  const tools = Array.isArray(request.tools) ? request.tools as Array<{ name?: unknown }> : []
  const hasWriteTool = tools.some(tool => tool?.name === 'write')
  const hasReadTool = tools.some(tool => tool?.name === 'read')
  const promptText = lastUserText(messages)
  if (!hasToolResult(messages) && tools.some(tool => tool?.name === 'skill')) {
    const loadSkill = /load\s+skill:[ \t]*([A-Za-z0-9._-]+)/i.exec(promptText)
    if (loadSkill !== null) {
      return {
        toolUse: {
          id: 'toolu_mock_skill_1',
          name: 'skill',
          input: { name: loadSkill[1] as string },
        },
      }
    }
  }
  if (!hasToolResult(messages) && tools.some(tool => tool?.name === 'document_render')) {
    const renderDoc = /render\s+doc:[ \t]*(\S+)([^\r\n]*)/i.exec(promptText)
    if (renderDoc !== null) {
      const input: Record<string, unknown> = { input: renderDoc[1] as string }
      for (const token of (renderDoc[2] as string).trim().split(/\s+/u)) {
        if (token.startsWith('pages=')) {
          const pages = token.slice('pages='.length).split(',').map(value => Number(value))
            .filter(value => Number.isInteger(value) && value > 0)
          if (pages.length > 0) input.pages = pages
        } else if (token.startsWith('dpi=')) {
          const dpi = Number(token.slice('dpi='.length))
          if (Number.isFinite(dpi) && dpi > 0) input.dpi = Math.trunc(dpi)
        }
      }
      return {
        toolUse: {
          id: 'toolu_mock_document_render_1',
          name: 'document_render',
          input,
        },
      }
    }
  }
  if (hasToolResult(messages)) {
    const toolName = lastAssistantToolName(messages)
    if (toolName === 'skill') {
      return { text: `Skill result:\n${lastToolResultText(messages).slice(0, 4000)}` }
    }
    if (toolName === 'document_render') {
      return {
        text: `Document render result (images=${String(lastToolResultImageCount(messages))}):\n${lastToolResultText(messages).slice(0, 4000)}`,
      }
    }
    if (toolName === 'read') {
      return { text: `Read result:\n${lastToolResultText(messages).slice(0, 2000)}` }
    }
    if (toolName === 'read_image') {
      return { text: `Read image result:\n${lastToolResultText(messages).slice(0, 1200)}` }
    }
    if (toolName?.startsWith('mcp__')) {
      return { text: `MCP result:\n${lastToolResultText(messages).slice(0, 4000)}` }
    }
    if (toolName === 'session_search') {
      return { text: `Search result:\n${lastToolResultText(messages).slice(0, 4000)}` }
    }
    if (toolName === 'bash') {
      return { text: `Bash result:\n${lastToolResultText(messages).slice(0, 6000)}` }
    }
    if (toolName === 'glob') {
      return { text: `Glob result:\n${lastToolResultText(messages).slice(0, 4000)}` }
    }
    if (toolName === 'grep') {
      return { text: `Grep result:\n${lastToolResultText(messages).slice(0, 6000)}` }
    }
    if (toolName === 'write' && !lastToolResultText(messages).includes(MOCK_WRITE_PATH)) {
      return { text: `Write result:\n${lastToolResultText(messages).slice(0, 1200)}` }
    }
    return { text: `Done. I wrote \`${MOCK_WRITE_PATH}\` using the write tool.` }
  }
  if (tools.some(tool => tool?.name === 'glob')) {
    const glob = /run\s+glob:[ \t]*([^\r\n]+)/i.exec(promptText)
    if (glob !== null) {
      const raw = (glob[1] as string).trim()
      const marker = raw.lastIndexOf(' in ')
      const pattern = marker >= 0 ? raw.slice(0, marker).trim() : raw
      const path = marker >= 0 ? raw.slice(marker + 4).trim() : undefined
      return {
        toolUse: {
          id: 'toolu_mock_glob_1',
          name: 'glob',
          input: { pattern, ...(path === undefined || path === '' ? {} : { path }) },
        },
      }
    }
  }
  if (tools.some(tool => tool?.name === 'grep')) {
    const grep = /run\s+grep:[ \t]*([^\r\n]+)/i.exec(promptText)
    if (grep !== null) {
      const raw = (grep[1] as string).trim()
      const marker = raw.lastIndexOf(' in ')
      const pattern = marker >= 0 ? raw.slice(0, marker).trim() : raw
      const path = marker >= 0 ? raw.slice(marker + 4).trim() : undefined
      return {
        toolUse: {
          id: 'toolu_mock_grep_1',
          name: 'grep',
          input: { pattern, ...(path === undefined || path === '' ? {} : { path }) },
        },
      }
    }
  }
  if (tools.some(tool => tool?.name === 'bash')) {
    const bash = /run\s+bash:[ \t]*([\s\S]+?)(?:\r?\n<system-reminder>|$)/i.exec(promptText)
    if (bash !== null) {
      return {
        toolUse: {
          id: 'toolu_mock_bash_1',
          name: 'bash',
          input: { command: (bash[1] as string).trim(), description: 'mock bash command' },
        },
      }
    }
  }
  if (hasWriteTool) {
    const writeFile = /write\s+file:[ \t]*(\S+)[ \t]+([\s\S]+)/i.exec(promptText)
    if (writeFile !== null) {
      return {
        toolUse: {
          id: 'toolu_mock_write_file_1',
          name: 'write',
          input: { file_path: writeFile[1] as string, content: `${writeFile[2] as string}\n` },
        },
      }
    }
  }
  if (hasWriteTool && /write\s+hello\.txt/i.test(promptText)) {
    return {
      toolUse: {
        id: 'toolu_mock_write_1',
        name: 'write',
        input: { file_path: MOCK_WRITE_PATH, content: 'Hello from dsh-web mock!\n' },
      },
    }
  }
  if (tools.some(tool => tool?.name === 'session_search')) {
    const search = /search\s+(?:sessions?\s+)?(?:history\s+)?for\s+([A-Za-z0-9._-]+)/i.exec(promptText)
    if (search !== null) {
      return {
        toolUse: {
          id: 'toolu_mock_session_search_1',
          name: 'session_search',
          input: { query: search[1] as string },
        },
      }
    }
  }
  const mcpTools = tools.map(tool => tool?.name).filter((name): name is string => typeof name === 'string' && name.startsWith('mcp__'))
  if (mcpTools.length > 0) {
    const mcp = /run\s+mcp:[ \t]*([^\r\n]+)/i.exec(promptText)
    if (mcp !== null) {
      const raw = (mcp[1] as string).trim()
      const space = raw.indexOf(' ')
      const requested = space === -1 ? raw : raw.slice(0, space)
      const rest = space === -1 ? '' : raw.slice(space + 1).trim()
      let toolName: string | undefined = mcpTools.includes(requested) ? requested : undefined
      if (toolName === undefined) {
        toolName = mcpTools.find(name => name.endsWith(`__${requested}`)) ?? mcpTools[0]
      }
      const selectedTool = toolName as string
      let input: Record<string, unknown>
      if (rest.startsWith('{')) {
        try { input = JSON.parse(rest) as Record<string, unknown> } catch { input = { message: rest } }
      } else {
        input = { message: rest, query: rest, text: rest }
      }
      return { toolUse: { id: 'toolu_mock_mcp_1', name: selectedTool, input } }
    }
  }
  if (tools.some(tool => tool?.name === 'read_image')) {
    const readImage = /read\s+image:[ \t]*([^\r\n]+)/i.exec(promptText)
    if (readImage !== null) {
      const rawPath = (readImage[1] as string).trim().replace(/^["']|["']$/g, '')
      return {
        toolUse: {
          id: 'toolu_mock_read_image_1',
          name: 'read_image',
          input: { file_path: rawPath },
        },
      }
    }
  }
  if (hasReadTool && /credentials\.yaml/i.test(promptText)) {
    return {
      toolUse: {
        id: 'toolu_mock_read_1',
        name: 'read',
        input: { file_path: '/dsh/home/.credentials.yaml' },
      },
    }
  }
  const trimmed = promptText.trim()
  if (trimmed.length === 0) return { text: 'Mock reply from dsh-web.' }
  if (tools.length === 0) {
    // Session-title requests and other tool-less utility calls.
    return { text: trimmed.replace(/\s+/g, ' ').slice(0, 40) }
  }
  return { text: `Mock reply: ${trimmed.slice(0, 200)}` }
}

function createMockMessagesResponse(requestBody: unknown): Response {
  const request = typeof requestBody === 'object' && requestBody !== null ? requestBody as Record<string, unknown> : {}
  const model = typeof request.model === 'string' ? request.model : DEFAULT_FREE_MODEL
  const plan = planMock(requestBody)
  const inputTokens = Math.max(1, Math.ceil(JSON.stringify(requestBody ?? {}).length / 4))
  const outputText = plan.text ?? JSON.stringify(plan.toolUse?.input ?? {})
  const outputTokens = Math.max(1, Math.ceil(outputText.length / 4))
  const events: Uint8Array[] = []
  events.push(sseFrame({
    type: 'message_start',
    message: {
      id: 'msg_mock_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0, cache_read_input_tokens: 0 },
    },
  }))
  if (plan.toolUse !== undefined) {
    events.push(sseFrame({
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: plan.toolUse.id, name: plan.toolUse.name, input: {} },
    }))
    events.push(sseFrame({
      type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(plan.toolUse.input) },
    }))
    events.push(sseFrame({ type: 'content_block_stop', index: 0 }))
    events.push(sseFrame({
      type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: outputTokens },
    }))
  } else {
    const text = plan.text ?? ''
    events.push(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    events.push(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }))
    events.push(sseFrame({ type: 'content_block_stop', index: 0 }))
    events.push(sseFrame({
      type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens },
    }))
  }
  events.push(sseFrame({ type: 'message_stop' }))
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(event)
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

function createMockUpstreamResponse(upstreamUrl: URL, bodyBytes: Uint8Array): Response {
  const path = upstreamUrl.pathname
  if (path === '/models') {
    return new Response(JSON.stringify({
      object: 'list',
      data: [
        { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
        { id: 'deepseek-v4-pro', object: 'model', owned_by: 'deepseek' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } })
  }
  if (path === '/v1/tools/search') {
    return new Response(JSON.stringify({ results: [] }), {
      status: 200, headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }
  if (path === '/v1/tools/fetch') {
    return new Response(JSON.stringify({ content: '' }), {
      status: 200, headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }
  if (path === '/v1/tools/asr') {
    return new Response(JSON.stringify({ text: 'mock transcript', duration_ms: 1000 }), {
      status: 200, headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }
  if (path === '/v1/tools/tts') {
    return new Response(new Uint8Array([0, 0, 0, 0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]), {
      status: 200, headers: { 'content-type': 'application/octet-stream' },
    })
  }
  if (path.endsWith('/messages')) {
    let parsed: unknown = {}
    try { parsed = JSON.parse(decoder.decode(bodyBytes)) } catch { parsed = {} }
    return createMockMessagesResponse(parsed)
  }
  return new Response(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'mock route not found' } }), {
    status: 404, headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export const OAUTH_CALLBACK_PREFIX = '/mcp/oauth/callback/'
export const OAUTH_CALLBACK_CHANNEL = 'miuagent:mcp-oauth-callback'
export const OAUTH_CALLBACK_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const OAUTH_CALLBACK_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>miuAgent MCP authorization</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;max-width:34em;margin:20vh auto;padding:0 1em;color:#1c1917;background:#faf8f4}
p{margin:0}
</style>
</head>
<body>
<p id="message">Processing authorization callback…</p>
<script>
(function () {
  'use strict';
  const path = location.pathname;
  const search = location.search;
  const hasError = new URLSearchParams(search).has('error');
  try { history.replaceState(null, '', path); } catch {}
  function show(text) {
    const node = document.getElementById('message');
    if (node) node.textContent = text;
  }
  if (typeof BroadcastChannel !== 'function') {
    show('BroadcastChannel is unavailable in this browser. Return to miuAgent and try again.');
    return;
  }
  const channel = new BroadcastChannel('miuagent:mcp-oauth-callback');
  const id = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : 'cb-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  let settled = false;
  const timer = setTimeout(function () {
    if (settled) return;
    settled = true;
    try { channel.close(); } catch {}
    show('No active miuAgent tab found. Open miuAgent and retry authorization.');
  }, 10000);
  channel.onmessage = function (event) {
    const data = event && event.data;
    if (!data || data.type !== 'callback-response' || data.id !== id) return;
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { channel.close(); } catch {}
    if (data.status === 200 && !hasError) {
      show('Authorization received — you can close this window and return to miuAgent.');
      setTimeout(function () { try { window.close(); } catch {} }, 150);
    } else if (data.status === 200 && hasError) {
      show('Authorization was not completed — return to miuAgent for details.');
    } else if (data.status === 410) {
      show('This authorization callback has expired or was already used.');
    } else {
      show('Authorization failed. Return to miuAgent for details and try again.');
    }
  };
  channel.postMessage({ type: 'callback-request', id, path, search });
})();
</script>
</body>
</html>
`

export const WORKER_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "connect-src 'self' https: http://127.0.0.1:* http://localhost:* blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
].join('; ')

export const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline' blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' https://api.deepseek.com https://raw.githubusercontent.com blob:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ')

/**
 * Apply deployment security and cache headers; shared by API responses and
 * static asset serving. HTML documents receive HTML_CSP; `/assets/*.js` Worker
 * bundles receive WORKER_CSP so the Host Worker can reach configured remote
 * MCP origins while the page document remain strictly same-origin.
 */
export function applySecurityHeaders(headers: Headers, pathname: string, status = 200): void {
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Frame-Options', 'DENY')
  const cacheableStatus = (status >= 200 && status < 300) || status === 304
  const contentType = (headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/html')) {
    if (!contentType.includes('charset=')) headers.set('Content-Type', 'text/html; charset=utf-8')
    if (!headers.has('content-security-policy')) headers.set('Content-Security-Policy', HTML_CSP)
    if (!headers.has('cache-control')) headers.set('cache-control', 'no-cache')
  } else if (cacheableStatus && pathname.startsWith('/assets/') && contentType.includes('javascript')) {
    headers.set('Content-Security-Policy', WORKER_CSP)
  }
  if (
    pathname.startsWith('/assets/')
    || pathname.startsWith('/vfs/')
    || pathname.startsWith('/wasm/')
    || pathname.startsWith('/pyodide/')
    || pathname.startsWith('/pdfjs/')
    || pathname.startsWith('/fonts/')
  ) {
    if (cacheableStatus) headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    else headers.set('Cache-Control', 'no-store')
  }
}

// ── Skill discovery plane (GET /_skill/tree) ────────────────────────────────

class SkillTreeLimitExceededError extends Error {}
class SkillTreeUpstreamNetworkError extends Error {}

interface GitHubSkillTreeEntry {
  readonly name?: unknown
  readonly type?: unknown
  readonly size?: unknown
  readonly url?: unknown
}

function skillTreeCacheKey(
  origin: string,
  owner: string,
  repo: string,
  ref: string | undefined,
  dirPath: string,
): string {
  const params = new URLSearchParams()
  params.set('owner', owner)
  params.set('repo', repo)
  if (ref !== undefined) params.set('ref', ref)
  if (dirPath !== '') params.set('path', dirPath)
  return `${origin}/__cache/skill-tree/v3?${params.toString()}`
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseCollectionCacheSkill(raw: unknown): SkillCollectionTreeEntry | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  if (typeof entry.relDir !== 'string' || validateSkillRelativePath(entry.relDir) !== entry.relDir) return undefined
  if (entry.eligible === true) {
    if (!isStringArray(entry.files) || !isStringArray(entry.skippedFiles)) return undefined
    if (!isNonNegativeFiniteNumber(entry.knownBytes)) return undefined
    if (entry.files.some(path => validateSkillRelativePath(path) !== path)) return undefined
    return {
      relDir: entry.relDir,
      eligible: true,
      files: entry.files,
      skippedFiles: entry.skippedFiles,
      knownBytes: entry.knownBytes,
    }
  }
  if (entry.eligible !== false) return undefined
  const reason = entry.reason
  if (reason !== 'skill_md_too_large' && reason !== 'too_many_files' && reason !== 'too_large') return undefined
  if (!isNonNegativeFiniteNumber(entry.fileCount) || !isNonNegativeFiniteNumber(entry.knownBytes)) return undefined
  return {
    relDir: entry.relDir,
    eligible: false,
    reason,
    fileCount: entry.fileCount,
    knownBytes: entry.knownBytes,
  }
}

function parseSkillTreeCacheEnvelope(raw: unknown): SkillTreeCacheEnvelope | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const envelope = raw as Record<string, unknown>
  if (typeof envelope.freshUntil !== 'number' || !Number.isFinite(envelope.freshUntil)) return undefined
  if (envelope.rootEtag !== undefined && typeof envelope.rootEtag !== 'string') return undefined
  const payload = envelope.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const p = payload as Record<string, unknown>
  if (typeof p.owner !== 'string' || typeof p.repo !== 'string' || typeof p.ref !== 'string' || typeof p.dirPath !== 'string') {
    return undefined
  }
  const base = {
    freshUntil: envelope.freshUntil,
    ...(envelope.rootEtag === undefined ? {} : { rootEtag: envelope.rootEtag }),
  }
  if (p.kind === 'collection') {
    if (!Array.isArray(p.skills) || !isNonNegativeFiniteNumber(p.totalFound) || typeof p.truncated !== 'boolean') {
      return undefined
    }
    const skills: SkillCollectionTreeEntry[] = []
    for (const rawSkill of p.skills) {
      const parsedSkill = parseCollectionCacheSkill(rawSkill)
      if (parsedSkill === undefined) return undefined
      skills.push(parsedSkill)
    }
    return {
      ...base,
      payload: {
        kind: 'collection',
        owner: p.owner,
        repo: p.repo,
        ref: p.ref,
        dirPath: p.dirPath,
        skills,
        totalFound: p.totalFound,
        truncated: p.truncated,
      },
    }
  }
  if (p.kind !== undefined) return undefined
  if (!isStringArray(p.files) || !isStringArray(p.skippedFiles)) return undefined
  return {
    ...base,
    payload: {
      owner: p.owner,
      repo: p.repo,
      ref: p.ref,
      dirPath: p.dirPath,
      files: p.files,
      skippedFiles: p.skippedFiles,
    },
  }
}

function createMemorySkillTreeCache(now: () => number, maxAgeMs: number): SkillTreeCache {
  const entries = new Map<string, { readonly expiresAt: number; readonly response: Response }>()
  const maxEntries = 500
  return {
    async match(key: string): Promise<Response | undefined> {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (now() >= entry.expiresAt) {
        entries.delete(key)
        return undefined
      }
      entries.delete(key)
      entries.set(key, entry)
      return entry.response.clone()
    },
    async put(key: string, response: Response): Promise<void> {
      const clone = response.clone()
      entries.delete(key)
      entries.set(key, { expiresAt: now() + Math.max(0, maxAgeMs), response: clone })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value as string | undefined
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    },
  }
}

function extractGitHubTreeRef(entries: readonly unknown[]): string | undefined {
  const first = entries[0]
  if (first === null || typeof first !== 'object') return undefined
  const url = (first as { url?: unknown }).url
  if (typeof url !== 'string') return undefined
  try {
    const ref = new URL(url).searchParams.get('ref')
    if (ref === null || ref.length === 0 || ref.length > 128) return undefined
    return GITHUB_REF_PATTERN.test(ref) ? ref : undefined
  } catch {
    return undefined
  }
}

function inspectGitHubTreeListing(
  entries: readonly unknown[],
  relDir: string,
  files: string[],
  skipped: Set<string>,
  budget: { knownBytes: number },
): string[] {
  const dirs: string[] = []
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object') continue
    const entry = raw as GitHubSkillTreeEntry
    const name = entry.name
    const type = entry.type
    if (typeof name !== 'string' || name.length === 0) continue
    if (name.startsWith('.') || name.includes('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/u.test(name)) continue
    if (SKILL_IGNORED_DIRS.has(name)) continue
    if (type !== 'file' && type !== 'dir') continue
    const relPath = relDir === '' ? name : `${relDir}/${name}`
    if (type === 'dir') {
      if (relPath.split('/').length > SKILL_MAX_DEPTH) continue
      if (validateSkillRelativePath(relPath) === null) continue
      dirs.push(relPath)
      continue
    }
    if (validateSkillRelativePath(relPath) === null) continue
    const lower = name.toLowerCase()
    let binary = false
    for (const ext of SKILL_BINARY_EXTS) {
      if (lower.endsWith(ext)) { binary = true; break }
    }
    const size = typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : undefined
    const isSkillMd = relPath === 'SKILL.md'
    if (isSkillMd && size !== undefined && size > SKILL_MD_MAX_BYTES) {
      throw new SkillTreeLimitExceededError(`SKILL.md exceeds ${String(SKILL_MD_MAX_BYTES)} bytes`)
    }
    if (binary && !isSkillMd) {
      skipped.add(relPath)
      continue
    }
    if (size !== undefined && size > SKILL_MAX_TOTAL_BYTES) {
      skipped.add(relPath)
      continue
    }
    if (size !== undefined) budget.knownBytes += size
    files.push(relPath)
  }
  return dirs
}

// ── App factory ─────────────────────────────────────────────────────────────

export function createGatewayApp(config: GatewayConfig): Hono {
  const app = new Hono()
  const now = config.now

  let hmacKeyPromise: Promise<CryptoKey> | undefined
  const hmacKey = (): Promise<CryptoKey> => {
    hmacKeyPromise ??= crypto.subtle.importKey('raw', encoder.encode(config.hmacSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    return hmacKeyPromise
  }
  const sign = async (data: string): Promise<string> => {
    const signature = await crypto.subtle.sign('HMAC', await hmacKey(), encoder.encode(data))
    return b64urlEncode(new Uint8Array(signature))
  }
  const verify = async (data: string, signature: string): Promise<boolean> => {
    const bytes = b64urlDecode(signature)
    if (bytes === undefined) return false
    try {
      return await crypto.subtle.verify('HMAC', await hmacKey(), bytes as BufferSource, encoder.encode(data))
    } catch {
      return false
    }
  }

  const challengeCanonical = (challenge: Pick<QuotaChallenge, 'nonce' | 'ipPrefix' | 'difficulty' | 'exp'>): string =>
    `v1.${challenge.nonce}.${challenge.ipPrefix}.${String(challenge.difficulty)}.${String(challenge.exp)}`

  interface TokenPayload { readonly p: string; readonly exp: number }

  const issueToken = async (ipPrefix: string, timestamp: number): Promise<QuotaClaimResponse> => {
    const expiresAt = timestamp + config.tokenTtlMs
    const payload: TokenPayload = { p: ipPrefix, exp: expiresAt }
    const payloadB64 = b64urlEncode(encoder.encode(JSON.stringify(payload)))
    const signature = await sign(`${ANON_TOKEN_PREFIX}${payloadB64}`)
    return { token: `${ANON_TOKEN_PREFIX}${payloadB64}.${signature}`, expiresAt }
  }

  const verifyToken = async (token: string, ipPrefix: string, timestamp: number): Promise<boolean> => {
    if (!token.startsWith(ANON_TOKEN_PREFIX)) return false
    const rest = token.slice(ANON_TOKEN_PREFIX.length)
    const dot = rest.lastIndexOf('.')
    if (dot <= 0) return false
    const payloadB64 = rest.slice(0, dot)
    const signature = rest.slice(dot + 1)
    if (!(await verify(`${ANON_TOKEN_PREFIX}${payloadB64}`, signature))) return false
    const payloadBytes = b64urlDecode(payloadB64)
    if (payloadBytes === undefined) return false
    try {
      const payload = JSON.parse(decoder.decode(payloadBytes)) as Partial<TokenPayload>
      return typeof payload.p === 'string' && typeof payload.exp === 'number'
        && payload.p === ipPrefix && payload.exp > timestamp
    } catch {
      return false
    }
  }

  const clientPrefixOf = (c: Context): string => {
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; remoteAddress?: string } | undefined
    const remoteAddress = env?.incoming?.socket?.remoteAddress ?? env?.remoteAddress
    const ip = extractClientIp(c.req.raw.headers, {
      mode: config.ipMode,
      remoteAddress,
      trustProxyHops: config.trustProxyHops,
    })
    return ip === undefined ? 'unknown/0' : maskIpPrefix(ip)
  }

  // Loose per-prefix BYOK DDoS throttle (in-process; not a billing control).
  const byokWindow = config.byokWindow ?? new Map<string, number[]>()
  const allowByok = (prefix: string, timestamp: number): boolean => {
    const recent = (byokWindow.get(prefix) ?? []).filter(t => t > timestamp - 60_000)
    if (recent.length >= 600) {
      byokWindow.set(prefix, recent)
      return false
    }
    recent.push(timestamp)
    byokWindow.set(prefix, recent)
    if (byokWindow.size > 10_000) {
      for (const [key, entries] of byokWindow) {
        if (entries.every(t => t <= timestamp - 60_000)) byokWindow.delete(key)
      }
    }
    return true
  }

  const skillTreeWindow = config.skillTreeWindow ?? new Map<string, number[]>()
  const skillTreeCache = config.skillTreeCache ?? (
    config.ipMode === 'node' && config.upstreamMode === 'deepseek' && config.skillTreeCacheTtlSec > 0
      ? createMemorySkillTreeCache(now, config.skillTreeStaleTtlSec * 1000)
      : undefined
  )
  const allowSkillTree = (prefix: string, timestamp: number): boolean => {
    const limit = Math.max(0, config.skillTreeRpm)
    const recent = (skillTreeWindow.get(prefix) ?? []).filter(t => t > timestamp - 60_000)
    if (recent.length >= limit) {
      skillTreeWindow.set(prefix, recent)
      return false
    }
    recent.push(timestamp)
    skillTreeWindow.set(prefix, recent)
    if (skillTreeWindow.size > 10_000) {
      for (const [key, entries] of skillTreeWindow) {
        if (entries.every(t => t <= timestamp - 60_000)) skillTreeWindow.delete(key)
      }
    }
    return true
  }

  // Security headers for every response; CSP only on HTML documents.
  app.use('*', async (c, next) => {
    await next()
    applySecurityHeaders(c.res.headers, new URL(c.req.url).pathname, c.res.status)
  })

  app.onError((_error, _c) => errorResponse(500, 'api_error', 'Internal gateway error'))
  app.notFound(() => errorResponse(404, 'not_found_error', 'Not found'))

  // ── Stateless OAuth browser callback page ─────────────────────────────────
  app.all(`${OAUTH_CALLBACK_PREFIX}*`, (c) => {
    const pathname = new URL(c.req.url).pathname
    if (c.req.method.toUpperCase() !== 'GET') {
      return errorResponse(405, 'invalid_request_error', 'Method not allowed', { allow: 'GET' }, 'method_not_allowed')
    }
    const id = pathname.startsWith(OAUTH_CALLBACK_PREFIX) ? pathname.slice(OAUTH_CALLBACK_PREFIX.length) : ''
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) {
      return errorResponse(404, 'not_found_error', 'Unknown OAuth callback', {}, 'invalid_path')
    }
    return new Response(OAUTH_CALLBACK_HTML, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        pragma: 'no-cache',
        'content-security-policy': OAUTH_CALLBACK_CSP,
      },
    })
  })

  // ── Quota endpoints ───────────────────────────────────────────────────────
  app.post(QUOTA_CHALLENGE_PATH, async (c) => {
    const ipPrefix = clientPrefixOf(c)
    const timestamp = now()
    const windowStart = timestamp - config.powClaimWindowMs
    const claims = await config.store.getIpClaimCount(ipPrefix, windowStart)
    if (claims >= config.powMaxClaimsPerWindow) {
      return errorResponse(429, 'rate_limit_error', 'Too many proof-of-work challenges for this network; try again later.', { 'retry-after': '600' }, 'pow_claim_limit')
    }
    const difficulty = config.powBaseDifficulty + claims * config.powIncrementPerClaim
    const nonceBytes = crypto.getRandomValues(new Uint8Array(16))
    const nonce = Array.from(nonceBytes, byte => byte.toString(16).padStart(2, '0')).join('')
    const exp = timestamp + config.challengeTtlMs
    const challenge: QuotaChallenge = { nonce, ipPrefix, difficulty, exp, sig: '' }
    const sig = await sign(challengeCanonical(challenge))
    return jsonResponse({ ...challenge, sig })
  })

  app.post(QUOTA_CLAIM_PATH, async (c) => {
    const ipPrefix = clientPrefixOf(c)
    const timestamp = now()
    let raw: Uint8Array
    try {
      raw = await readBodyLimited(c.req.raw, 16 * 1024)
    } catch {
      return errorResponse(413, 'invalid_request_error', 'Claim body too large')
    }
    let request: Partial<QuotaClaimRequest>
    try {
      request = JSON.parse(decoder.decode(raw)) as Partial<QuotaClaimRequest>
    } catch {
      return errorResponse(400, 'invalid_request_error', 'Invalid JSON body')
    }
    const challenge = request.challenge
    if (challenge === null || typeof challenge !== 'object'
      || typeof challenge.nonce !== 'string' || typeof challenge.ipPrefix !== 'string'
      || typeof challenge.difficulty !== 'number' || typeof challenge.exp !== 'number'
      || typeof challenge.sig !== 'string' || typeof request.solution !== 'string') {
      return errorResponse(400, 'invalid_request_error', 'Malformed challenge or solution')
    }
    if (challenge.ipPrefix !== ipPrefix) {
      return errorResponse(403, 'permission_error', 'Challenge network prefix mismatch', {}, 'ip_prefix_mismatch')
    }
    if (challenge.exp <= timestamp) {
      return errorResponse(400, 'invalid_request_error', 'Challenge expired', {}, 'challenge_expired')
    }
    if (!Number.isInteger(challenge.difficulty) || challenge.difficulty < 1 || challenge.difficulty > 64) {
      return errorResponse(400, 'invalid_request_error', 'Invalid difficulty')
    }
    if (!(await verify(challengeCanonical(challenge), challenge.sig))) {
      return errorResponse(403, 'permission_error', 'Invalid challenge signature', {}, 'invalid_signature')
    }
    if (!(await verifyPow(challenge.nonce, challenge.difficulty, request.solution))) {
      return errorResponse(400, 'invalid_request_error', 'Proof of work verification failed', {}, 'invalid_pow')
    }
    const claimsInWindow = await config.store.getIpClaimCount(ipPrefix, timestamp - config.powClaimWindowMs)
    if (claimsInWindow >= config.powMaxClaimsPerWindow) {
      return errorResponse(429, 'rate_limit_error', 'Too many proof-of-work claims for this network; try again later.', { 'retry-after': '600' }, 'pow_claim_limit')
    }
    const consumed = await config.store.consumeChallengeNonce(challenge.nonce, challenge.exp, timestamp)
    if (!consumed) {
      return errorResponse(409, 'invalid_request_error', 'Challenge nonce already used', {}, 'nonce_replayed')
    }
    const usage = await config.store.getDailyIpUsage(ipPrefix, dayKeyOf(timestamp))
    if (usage.requests >= config.freeDailyIpRequests || usage.tokens >= config.freeDailyIpTokens) {
      return errorResponse(429, 'rate_limit_error', QUOTA_EXHAUSTED_MESSAGE, freeExhaustedHeaders(), 'ip_daily_limit')
    }
    await config.store.incrementIpClaimCount(ipPrefix, timestamp)
    return jsonResponse(await issueToken(ipPrefix, timestamp))
  })

  // ── Skill discovery plane (metadata only; file bodies stay browser-direct) ──
  const handleSkillTree = async (c: Context): Promise<Response> => {
    const validation = validateGitHubTreeQuery({
      owner: c.req.query('owner'),
      repo: c.req.query('repo'),
      ref: c.req.query('ref'),
      path: c.req.query('path'),
    })
    if (!validation.ok) {
      return errorResponse(400, 'invalid_request_error', validation.message, {}, 'invalid_url')
    }
    const { owner, repo, ref, dirPath } = validation
    const requestOrigin = new URL(c.req.url).origin
    const cacheKey = skillTreeCacheKey(requestOrigin, owner, repo, ref, dirPath)
    const freshTtlMs = Math.max(0, config.skillTreeCacheTtlSec * 1000)

    let cachedEnvelope: SkillTreeCacheEnvelope | undefined
    if (skillTreeCache !== undefined) {
      try {
        const cached = await skillTreeCache.match(cacheKey)
        if (cached !== undefined) {
          let raw: unknown
          try {
            raw = JSON.parse(await cached.text()) as unknown
          } catch {
            raw = undefined
          }
          cachedEnvelope = parseSkillTreeCacheEnvelope(raw)
        }
      } catch {
        cachedEnvelope = undefined
      }
    }

    const currentTime = now()
    if (cachedEnvelope !== undefined && currentTime < cachedEnvelope.freshUntil) {
      return jsonResponse(cachedEnvelope.payload, 200, {
        'cache-control': `public, max-age=${String(config.skillTreeCacheTtlSec)}`,
      })
    }

    const ipPrefix = clientPrefixOf(c)
    if (!allowSkillTree(ipPrefix, currentTime)) {
      return errorResponse(429, 'rate_limit_error', 'Too many skill tree requests', { 'retry-after': '60' }, 'rate_limit')
    }

    const staleEnvelope = cachedEnvelope !== undefined && cachedEnvelope.rootEtag !== undefined
      ? cachedEnvelope
      : undefined
    const githubToken = typeof config.githubToken === 'string' && config.githubToken.length > 0
      ? config.githubToken
      : undefined
    let useToken = githubToken !== undefined
    let subrequests = 0

    const storeSkillTreeEnvelope = async (key: string, envelope: SkillTreeCacheEnvelope): Promise<void> => {
      if (skillTreeCache === undefined) return
      try {
        const cacheResponse = new Response(JSON.stringify(envelope), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': `public, max-age=${String(config.skillTreeStaleTtlSec)}`,
          },
        })
        await skillTreeCache.put(key, cacheResponse)
      } catch {
        // Cache writes are best effort and never affect normal discovery responses.
      }
    }

    const directoryUrl = (repoDir: string, refValue: string | undefined): string =>
      `https://api.github.com/repos/${owner}/${repo}/contents/${encodeGitHubRepoPath(repoDir)}${refValue !== undefined ? `?ref=${encodeURIComponent(refValue)}` : ''}`

    const fetchDirectory = async (
      repoDir: string,
      refValue: string | undefined,
      ifNoneMatch: string | undefined,
    ): Promise<{ readonly response: Response; readonly conditional: boolean }> => {
      if (subrequests >= SKILL_MAX_TREE_SUBREQUESTS) {
        throw new SkillTreeLimitExceededError('Skill tree exceeds directory request budget')
      }
      subrequests += 1
      let conditionalEtag = ifNoneMatch
      let conditionalSent = conditionalEtag !== undefined
      const doFetch = async (): Promise<Response> => {
        const headers = new Headers()
        headers.set('Accept', 'application/vnd.github+json')
        headers.set('User-Agent', 'miuagent-skill-tree/1')
        headers.set('X-GitHub-Api-Version', '2022-11-28')
        if (useToken && githubToken !== undefined) {
          headers.set('Authorization', `Bearer ${githubToken}`)
        }
        if (conditionalEtag !== undefined) headers.set('If-None-Match', conditionalEtag)
        try {
          return await config.fetchImpl(directoryUrl(repoDir, refValue), {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: combineAbortSignals(c.req.raw.signal, config.skillTreeTimeoutMs),
          })
        } catch (error) {
          throw new SkillTreeUpstreamNetworkError(error instanceof Error ? error.message : String(error))
        }
      }
      let response = await doFetch()
      if (response.status === 401 && useToken) {
        console.warn('dsh-web skill tree: GitHub token rejected (401); retrying anonymously')
        if (subrequests >= SKILL_MAX_TREE_SUBREQUESTS) {
          throw new SkillTreeLimitExceededError('Skill tree exceeds directory request budget')
        }
        subrequests += 1
        useToken = false
        conditionalEtag = undefined
        conditionalSent = false
        response = await doFetch()
      }
      return { response, conditional: conditionalSent }
    }

    const mapUpstreamStatus = (response: Response): Response | undefined => {
      const status = response.status
      if (status === 404) {
        return errorResponse(404, 'not_found_error', 'GitHub skill folder was not found', {}, 'not_found')
      }
      if (status === 429 || (status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        return errorResponse(429, 'rate_limit_error', 'GitHub rate limit exceeded', { 'retry-after': '60' }, 'rate_limit')
      }
      if (status === 422) {
        return errorResponse(422, 'invalid_request_error', 'GitHub repository contents are invalid', {}, 'invalid_skill')
      }
      if (status >= 300 && status < 400) {
        return errorResponse(502, 'api_error', 'GitHub redirects are not allowed', {}, 'http_error')
      }
      if (status !== 200) {
        return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
      }
      return undefined
    }

    let rootResponse: Response
    try {
      if (staleEnvelope !== undefined) {
        const fetched = await fetchDirectory(dirPath, ref, staleEnvelope.rootEtag)
        if (fetched.response.status === 304 && fetched.conditional) {
          const writeTime = now()
          const updatedEtag = fetched.response.headers.get('etag') ?? staleEnvelope.rootEtag
          await storeSkillTreeEnvelope(cacheKey, {
            freshUntil: writeTime + freshTtlMs,
            rootEtag: updatedEtag,
            payload: staleEnvelope.payload,
          })
          return jsonResponse(staleEnvelope.payload, 200, {
            'cache-control': `public, max-age=${String(config.skillTreeCacheTtlSec)}`,
          })
        }
        rootResponse = fetched.response
      } else {
        const fetched = await fetchDirectory(dirPath, ref, undefined)
        rootResponse = fetched.response
      }
    } catch (error) {
      if (error instanceof SkillTreeLimitExceededError) {
        return errorResponse(422, 'invalid_request_error', 'Skill tree exceeds the request limit', {}, 'limit_exceeded')
      }
      return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
    }

    const rootMapped = mapUpstreamStatus(rootResponse)
    if (rootMapped !== undefined) return rootMapped

    let rootEntries: unknown[]
    try {
      const parsed = await rootResponse.json() as unknown
      if (!Array.isArray(parsed)) {
        return errorResponse(422, 'invalid_request_error', 'GitHub contents response is not a directory listing', {}, 'invalid_skill')
      }
      rootEntries = parsed
    } catch {
      return errorResponse(422, 'invalid_request_error', 'GitHub contents response is not valid JSON', {}, 'invalid_skill')
    }
    let hasRootSkill = false
    let rootSkillSize: unknown
    for (const raw of rootEntries) {
      if (raw === null || typeof raw !== 'object') continue
      const entry = raw as { type?: unknown; name?: unknown; size?: unknown }
      if (entry.type === 'file' && entry.name === 'SKILL.md') {
        hasRootSkill = true
        rootSkillSize = entry.size
        break
      }
    }
    const resolvedRef = ref ?? extractGitHubTreeRef(rootEntries) ?? 'HEAD'
    const rootEtag = rootResponse.headers.get('etag') ?? undefined

    if (hasRootSkill) {
      if (typeof rootSkillSize === 'number' && Number.isFinite(rootSkillSize) && rootSkillSize > SKILL_MD_MAX_BYTES) {
        return errorResponse(422, 'invalid_request_error', `SKILL.md exceeds ${String(SKILL_MD_MAX_BYTES)} bytes`, {}, 'limit_exceeded')
      }

      const skippedSet = new Set<string>()
      const files: string[] = []
      const budget = { knownBytes: 0 }
      let rootDirs: string[]
      try {
        rootDirs = inspectGitHubTreeListing(rootEntries, '', files, skippedSet, budget)
      } catch (error) {
        if (error instanceof SkillTreeLimitExceededError) {
          return errorResponse(422, 'invalid_request_error', error.message, {}, 'limit_exceeded')
        }
        return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
      }
      if (files.length > SKILL_MAX_FILES) {
        return errorResponse(422, 'invalid_request_error', 'Skill exceeds the file limit', {}, 'limit_exceeded')
      }
      if (budget.knownBytes > SKILL_MAX_TOTAL_BYTES) {
        return errorResponse(422, 'invalid_request_error', 'Skill exceeds the total byte limit', {}, 'limit_exceeded')
      }
      const queue = [...rootDirs]
      let cursor = 0
      while (cursor < queue.length) {
        const relDir = queue[cursor] as string
        cursor += 1
        const repoDir = dirPath === '' ? relDir : `${dirPath}/${relDir}`
        let listingResponse: Response
        try {
          listingResponse = (await fetchDirectory(repoDir, resolvedRef, undefined)).response
        } catch (error) {
          if (error instanceof SkillTreeLimitExceededError) {
            return errorResponse(422, 'invalid_request_error', 'Skill tree exceeds the request limit', {}, 'limit_exceeded')
          }
          return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
        }
        const mapped = mapUpstreamStatus(listingResponse)
        if (mapped !== undefined) return mapped
        let listing: unknown
        try {
          listing = await listingResponse.json() as unknown
        } catch {
          return errorResponse(422, 'invalid_request_error', 'GitHub contents response is not valid JSON', {}, 'invalid_skill')
        }
        if (!Array.isArray(listing)) {
          return errorResponse(422, 'invalid_request_error', 'GitHub contents response is not a directory listing', {}, 'invalid_skill')
        }
        let childDirs: string[]
        try {
          childDirs = inspectGitHubTreeListing(listing, relDir, files, skippedSet, budget)
        } catch (error) {
          if (error instanceof SkillTreeLimitExceededError) {
            return errorResponse(422, 'invalid_request_error', error.message, {}, 'limit_exceeded')
          }
          return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
        }
        if (files.length > SKILL_MAX_FILES) {
          return errorResponse(422, 'invalid_request_error', 'Skill exceeds the file limit', {}, 'limit_exceeded')
        }
        if (budget.knownBytes > SKILL_MAX_TOTAL_BYTES) {
          return errorResponse(422, 'invalid_request_error', 'Skill exceeds the total byte limit', {}, 'limit_exceeded')
        }
        queue.push(...childDirs)
      }
      if (!files.includes('SKILL.md')) {
        return errorResponse(422, 'invalid_request_error', 'The skill root is missing SKILL.md', {}, 'invalid_skill')
      }
      const skillIndex = files.indexOf('SKILL.md')
      if (skillIndex > 0) {
        const [skillMd] = files.splice(skillIndex, 1)
        files.unshift(skillMd as string)
      }
      const payload: SkillTreePayload = {
        owner,
        repo,
        ref: resolvedRef,
        dirPath,
        files,
        skippedFiles: [...skippedSet],
      }
      await storeSkillTreeEnvelope(cacheKey, {
        freshUntil: now() + freshTtlMs,
        ...(rootEtag === undefined ? {} : { rootEtag }),
        payload,
      })
      return jsonResponse(payload, 200, {
        'cache-control': `public, max-age=${String(config.skillTreeCacheTtlSec)}`,
      })
    }

    const hasVisibleDirectory = rootEntries.some(raw => {
      if (raw === null || typeof raw !== 'object') return false
      const entry = raw as { type?: unknown; name?: unknown }
      if (entry.type !== 'dir' || typeof entry.name !== 'string' || entry.name.length === 0) return false
      return validateSkillRelativePath(entry.name) === entry.name
    })
    if (!hasVisibleDirectory) {
      return errorResponse(422, 'invalid_request_error', 'No SKILL.md was found in this GitHub directory', {}, 'missing_skill_md')
    }

    const fetchGitTree = async (): Promise<Response> => {
      if (subrequests >= SKILL_MAX_TREE_SUBREQUESTS) {
        throw new SkillTreeLimitExceededError('Skill tree exceeds directory request budget')
      }
      subrequests += 1
      const treeSha = dirPath === '' ? resolvedRef : `${resolvedRef}:${dirPath}`
      const headers = new Headers()
      headers.set('Accept', 'application/vnd.github+json')
      headers.set('User-Agent', 'miuagent-skill-tree/1')
      headers.set('X-GitHub-Api-Version', '2022-11-28')
      const doFetch = async (): Promise<Response> => {
        if (useToken && githubToken !== undefined) headers.set('Authorization', `Bearer ${githubToken}`)
        else headers.delete('Authorization')
        try {
          return await config.fetchImpl(
            `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
            {
              method: 'GET',
              headers,
              redirect: 'manual',
              signal: combineAbortSignals(c.req.raw.signal, config.skillTreeTimeoutMs),
            },
          )
        } catch (error) {
          throw new SkillTreeUpstreamNetworkError(error instanceof Error ? error.message : String(error))
        }
      }
      let response = await doFetch()
      if (response.status === 401 && useToken) {
        console.warn('dsh-web skill tree: GitHub token rejected (401); retrying anonymously')
        if (subrequests >= SKILL_MAX_TREE_SUBREQUESTS) {
          throw new SkillTreeLimitExceededError('Skill tree exceeds directory request budget')
        }
        subrequests += 1
        useToken = false
        response = await doFetch()
      }
      return response
    }

    let treeResponse: Response
    try {
      treeResponse = await fetchGitTree()
    } catch (error) {
      if (error instanceof SkillTreeLimitExceededError) {
        return errorResponse(422, 'invalid_request_error', 'Skill tree exceeds the request limit', {}, 'limit_exceeded')
      }
      return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
    }
    const treeMapped = mapUpstreamStatus(treeResponse)
    if (treeMapped !== undefined) return treeMapped

    let treeBytes: Uint8Array
    try {
      treeBytes = await readBodyLimited(treeResponse, SKILL_COLLECTION_MAX_TREE_BYTES)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return errorResponse(422, 'invalid_request_error', 'Skill collection tree exceeds the 4 MiB limit', {}, 'limit_exceeded')
      }
      return errorResponse(502, 'api_error', 'GitHub skill tree request failed', {}, 'http_error')
    }
    let treeJson: unknown
    try {
      treeJson = JSON.parse(decoder.decode(treeBytes)) as unknown
    } catch {
      return errorResponse(422, 'invalid_request_error', 'GitHub git tree response is not valid JSON', {}, 'invalid_skill')
    }
    if (treeJson === null || typeof treeJson !== 'object' || Array.isArray(treeJson)
      || !Array.isArray((treeJson as { tree?: unknown }).tree)) {
      return errorResponse(422, 'invalid_request_error', 'GitHub git tree response is not a tree listing', {}, 'invalid_skill')
    }
    const treeTruncated = (treeJson as { truncated?: unknown }).truncated === true
    const extracted = extractCollectionFromGitTree(
      (treeJson as { tree: readonly unknown[] }).tree as readonly GitTreeEntryInput[],
    )
    if (extracted.skills.length === 0) {
      if (treeTruncated) {
        return errorResponse(422, 'invalid_request_error', 'Skill collection tree is truncated; link a skill subdirectory directly', {}, 'limit_exceeded')
      }
      return errorResponse(422, 'invalid_request_error', 'No SKILL.md was found in this GitHub directory', {}, 'missing_skill_md')
    }
    const collectionPayload: SkillCollectionTreePayload = {
      kind: 'collection',
      owner,
      repo,
      ref: resolvedRef,
      dirPath,
      skills: extracted.skills,
      totalFound: extracted.totalFound,
      truncated: extracted.truncated || treeTruncated,
    }
    await storeSkillTreeEnvelope(cacheKey, {
      freshUntil: now() + freshTtlMs,
      ...(rootEtag === undefined ? {} : { rootEtag }),
      payload: collectionPayload,
    })
    return jsonResponse(collectionPayload, 200, {
      'cache-control': `public, max-age=${String(config.skillTreeCacheTtlSec)}`,
    })
  }

  app.get(SKILL_TREE_PATH, handleSkillTree)

  // ── Reverse proxy ─────────────────────────────────────────────────────────
  const proxy = async (c: Context, targetPath: string): Promise<Response> => {
    const timestamp = now()
    const day = dayKeyOf(timestamp)
    const requestUrl = new URL(c.req.url)
    const target = classifyProxyPath(targetPath)
    if (!target.ok || requestUrl.pathname !== target.path) {
      return errorResponse(404, 'not_found_error', 'Unknown API path', {}, 'invalid_path')
    }
    const method = c.req.method.toUpperCase()
    const methodAllowed =
      target.kind === 'models' ? method === 'GET'
        : target.kind === 'messages' ? method === 'POST'
          : target.kind === 'files' ? (method === 'GET' || method === 'POST')
            : target.kind === 'file' ? (method === 'GET' || method === 'DELETE')
              : method === 'POST'
    if (!methodAllowed) {
      return errorResponse(405, 'invalid_request_error', 'Method not allowed', {}, 'method_not_allowed')
    }

    const ipPrefix = clientPrefixOf(c)
    const incoming = c.req.raw.headers
    const credential = extractCredential(incoming)
    if (credential === undefined || credential.value === ANON_SENTINEL || credential.value === VAULT_SENTINEL) {
      return errorResponse(401, 'authentication_error', 'Missing API key', {}, 'missing_api_key')
    }
    const isAnon = credential.value.startsWith(ANON_TOKEN_PREFIX)
    const upstreamPath = target.path
    const upstreamUrl = new URL(`${config.upstreamBaseUrl}${upstreamPath}${requestUrl.search}`)
    const upstreamSignal = combineAbortSignals(c.req.raw.signal, config.upstreamTimeoutMs)
    const isFreeTool = target.kind === 'tools-search' || target.kind === 'tools-fetch'
    const isFreeFile = target.kind === 'files' || target.kind === 'file'
    const isSpeech = target.kind === 'tools-asr' || target.kind === 'tools-tts'
    const emptyUsage: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

    if (!isAnon) {
      // BYOK passthrough: user's key goes straight upstream; no free-pool quota applies.
      if (!allowByok(ipPrefix, timestamp)) {
        return errorResponse(429, 'rate_limit_error', 'Too many requests', { 'retry-after': '1' }, 'byok_rate_limit')
      }
      let bodyBytes: Uint8Array
      try {
        bodyBytes = await readBodyLimited(c.req.raw, config.byokMaxBodyBytes)
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return errorResponse(413, 'invalid_request_error', 'Request body too large (exceeds BYOK proxy limit); start a new session or remove large image attachments.', {}, 'body_too_large')
        }
        throw error
      }
      const headers = buildUpstreamHeaders(incoming, credential, credential.value)
      let upstream: Response
      try {
        upstream = config.upstreamMode === 'mock'
          ? createMockUpstreamResponse(upstreamUrl, bodyBytes)
          : await config.fetchImpl(upstreamUrl.href, {
            method,
            headers,
            signal: upstreamSignal,
            ...(method === 'GET' || method === 'HEAD' || (method === 'DELETE' && bodyBytes.byteLength === 0)
              ? {}
              : { body: bodyBytes as BodyInit }),
          })
      } catch {
        return errorResponse(502, 'api_error', 'Upstream request failed')
      }
      return await relayUpstream(upstream, 'byok-passthrough')
    }

    // Anonymous free pool.
    if (!(await verifyToken(credential.value, ipPrefix, timestamp))) {
      return errorResponse(401, 'authentication_error', 'Invalid or expired anonymous token', {
        [HEADER_PROXY_MODE]: 'anon-free',
      }, 'invalid_anon_token')
    }
    if (isSpeech && !config.freeAllowSpeech) {
      return errorResponse(402, 'permission_error', 'Speech endpoints are disabled on the free pool; add your own DeepSeek API Key in Settings → Models.', {
        [HEADER_PROXY_MODE]: 'anon-free',
        [HEADER_DAILY_BUDGET_EXHAUSTED]: '1',
      }, 'speech_not_allowed_on_free_pool')
    }
    if (isFreeFile) {
      return errorResponse(403, 'permission_error', 'Files API is not available on the free pool; add your own DeepSeek API Key in Settings → Models.', {
        [HEADER_PROXY_MODE]: 'anon-free',
      }, 'files_not_allowed_on_free_pool')
    }
    const beforeUsage = await config.store.getDailyIpUsage(ipPrefix, day)
    if (beforeUsage.requests >= config.freeDailyIpRequests || beforeUsage.tokens >= config.freeDailyIpTokens) {
      return errorResponse(429, 'rate_limit_error', QUOTA_EXHAUSTED_MESSAGE, freeExhaustedHeaders(), 'ip_daily_limit')
    }
    if ((isFreeTool || isSpeech) && beforeUsage.tools >= config.freeDailyIpTools) {
      return errorResponse(429, 'rate_limit_error', QUOTA_EXHAUSTED_MESSAGE, freeExhaustedHeaders(), 'ip_daily_tool_limit')
    }
    const globalMicroUsd = await config.store.getDailyGlobalMicroUsd(day)
    if (globalMicroUsd >= config.dailyFreeBudgetMicroUsd) {
      return errorResponse(429, 'rate_limit_error', QUOTA_EXHAUSTED_MESSAGE, freeExhaustedHeaders(), 'daily_budget_exhausted')
    }
    if (config.upstreamMode === 'deepseek' && (config.deepseekApiKey === undefined || config.deepseekApiKey === '')) {
      return errorResponse(503, 'api_error', 'Free pool is not configured on this deployment', {}, 'free_pool_unconfigured')
    }
    let bodyBytes: Uint8Array
    const freeBodyLimit = target.kind === 'tools-asr' ? config.freeAsrMaxBodyBytes : config.freeMaxBodyBytes
    try {
      bodyBytes = await readBodyLimited(c.req.raw, freeBodyLimit)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return errorResponse(413, 'invalid_request_error', 'Free tier request body limit exceeded; start a new session or add your own DeepSeek API key in Settings → Models.', {
          [HEADER_PROXY_MODE]: 'anon-free',
        }, 'body_too_large')
      }
      throw error
    }
    if (target.kind === 'messages') {
      let parsed: unknown
      try {
        parsed = JSON.parse(decoder.decode(bodyBytes))
      } catch {
        return errorResponse(400, 'invalid_request_error', 'Invalid JSON body', { [HEADER_PROXY_MODE]: 'anon-free' })
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return errorResponse(400, 'invalid_request_error', 'Invalid JSON body', { [HEADER_PROXY_MODE]: 'anon-free' })
      }
      const body = parsed as Record<string, unknown>
      const model = body.model
      if (typeof model !== 'string' || !config.freeAllowedModels.includes(model)) {
        return errorResponse(403, 'permission_error', `Model ${JSON.stringify(model)} is not allowed on the free pool`, {
          [HEADER_PROXY_MODE]: 'anon-free',
        }, 'model_not_allowed')
      }
      const requestedMax = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : config.freeMaxTokens
      body.max_tokens = Math.max(1, Math.min(Math.trunc(requestedMax), config.freeMaxTokens))
      bodyBytes = encoder.encode(JSON.stringify(body))
    }

    let leaseId: string | null = null
    try {
      leaseId = await config.store.tryAcquireConcurrency(ipPrefix, config.freeConcurrencyTtlMs, config.freeMaxConcurrency)
    } catch {
      return errorResponse(503, 'api_error', 'Quota service unavailable')
    }
    if (leaseId === null) {
      return errorResponse(429, 'rate_limit_error', 'Too many concurrent free requests for this network; retry shortly.', {
        [HEADER_PROXY_MODE]: 'anon-free',
        'retry-after': '1',
      }, 'concurrency_limit')
    }

    let released = false
    const toolCharge: 'none' | 'tool' | 'speech' = isSpeech ? 'speech' : isFreeTool ? 'tool' : 'none'
    const release = async (usage: UsageTotals, charge: 'none' | 'tool' | 'speech' = toolCharge): Promise<void> => {
      if (released) return
      released = true
      try {
        const totalTokens = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
        const delta: { tokens?: number; tools?: number } = {}
        if (totalTokens > 0) delta.tokens = totalTokens
        if (charge !== 'none') delta.tools = 1
        if (Object.keys(delta).length > 0) await config.store.addDailyIpUsage(ipPrefix, day, delta)
        const chargeMicroUsd = charge === 'speech'
          ? config.freeSpeechMicroUsd
          : charge === 'tool' ? config.freeToolMicroUsd : 0
        const microUsd = usageToMicroUsd(usage) + chargeMicroUsd
        if (microUsd > 0) await config.store.addDailyGlobalMicroUsd(day, microUsd)
      } catch {
        // Accounting failures must never leak the concurrency lease.
      } finally {
        if (leaseId !== null) await config.store.releaseConcurrency(ipPrefix, leaseId).catch(() => {})
      }
    }

    const headers = buildUpstreamHeaders(incoming, credential, config.deepseekApiKey ?? '')
    let upstream: Response
    try {
      await config.store.addDailyIpUsage(ipPrefix, day, { requests: 1 })
      upstream = config.upstreamMode === 'mock'
        ? createMockUpstreamResponse(upstreamUrl, bodyBytes)
        : await config.fetchImpl(upstreamUrl.href, {
          method,
          headers,
          signal: upstreamSignal,
          ...(method === 'GET' || method === 'HEAD' ? {} : { body: bodyBytes as BodyInit }),
        })
    } catch {
      await release(emptyUsage, 'none')
      return errorResponse(502, 'api_error', 'Upstream request failed', { [HEADER_PROXY_MODE]: 'anon-free' })
    }

    const remaining = Math.max(0, config.freeDailyIpRequests - (beforeUsage.requests + 1))
    const extra = { [HEADER_QUOTA_REMAINING]: String(remaining) }
    if (!upstream.ok) {
      if (upstream.status >= 500) {
        await upstream.body?.cancel().catch(() => {})
        await release(emptyUsage, toolCharge)
        return errorResponse(502, 'api_error', 'Upstream service unavailable', {
          [HEADER_PROXY_MODE]: 'anon-free',
          ...extra,
        })
      }
      const text = await upstream.text().catch(() => '')
      await release(emptyUsage, toolCharge)
      const responseHeaders = buildResponseHeaders(upstream.headers, 'anon-free', extra)
      if (!responseHeaders.has('content-type')) responseHeaders.set('content-type', 'application/json; charset=utf-8')
      return new Response(text, { status: upstream.status, headers: responseHeaders })
    }
    if (upstream.body === null) {
      await release(emptyUsage, toolCharge)
      return await relayUpstream(upstream, 'anon-free', extra)
    }

    const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase()
    // Raw streaming TTS PCM passes through chunk-by-chunk without buffering.
    if (target.kind === 'tools-tts' && !contentType.includes('json') && !contentType.includes('text/event-stream')) {
      const reader = upstream.body.getReader()
      let settled = false
      const finish = async (): Promise<void> => {
        if (settled) return
        settled = true
        await release(emptyUsage, toolCharge)
      }
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              await finish()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (error) {
            await finish()
            controller.error(error)
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason) } catch { /* reader already closed */ }
          await finish()
        },
      })
      return new Response(stream, {
        status: upstream.status,
        headers: buildResponseHeaders(upstream.headers, 'anon-free', extra),
      })
    }
    if (!contentType.includes('text/event-stream')) {
      let bytes: Uint8Array
      try {
        bytes = new Uint8Array(await upstream.arrayBuffer())
      } catch {
        await release(emptyUsage, toolCharge)
        return errorResponse(502, 'api_error', 'Upstream response failed', { [HEADER_PROXY_MODE]: 'anon-free', ...extra })
      }
      const usage: UsageTotals = { ...emptyUsage }
      if (target.kind === 'messages' && (contentType === '' || contentType.includes('json'))) {
        try {
          const parsed = JSON.parse(decoder.decode(bytes)) as { usage?: unknown } | null
          if (parsed !== null && typeof parsed === 'object') applyUsage(usage, parsed.usage)
        } catch {
          // Malformed or non-JSON bodies carry no countable usage.
        }
      }
      await release(usage, toolCharge)
      return new Response(bytes as BodyInit, {
        status: upstream.status,
        headers: buildResponseHeaders(upstream.headers, 'anon-free', extra),
      })
    }

    const probe = createSseUsageProbe()
    const reader = upstream.body.getReader()
    let settled = false
    const finish = async (): Promise<void> => {
      if (settled) return
      settled = true
      probe.end()
      await release(probe.usage, toolCharge)
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            await finish()
            controller.close()
            return
          }
          probe.push(value)
          controller.enqueue(value)
        } catch (error) {
          await finish()
          controller.error(error)
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason) } catch { /* reader already closed */ }
        await finish()
      },
    })
    const responseHeaders = buildResponseHeaders(upstream.headers, 'anon-free', extra)
    return new Response(stream, { status: upstream.status, headers: responseHeaders })
  }

  const relayUpstream = async (upstream: Response, mode: ProxyMode, extra: Record<string, string> = {}): Promise<Response> => {
    const headers = buildResponseHeaders(upstream.headers, mode, extra)
    if (!upstream.ok) {
      if (upstream.status >= 500) {
        await upstream.body?.cancel().catch(() => {})
        return errorResponse(502, 'api_error', 'Upstream service unavailable', {
          [HEADER_PROXY_MODE]: mode,
          ...extra,
        })
      }
      // 4xx errors are passed through as JSON without upstream infrastructure headers.
      return new Response(upstream.body, { status: upstream.status, headers })
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  }

  app.get('/models', (c) => proxy(c, '/models'))
  app.all('/anthropic/*', (c) => proxy(c, new URL(c.req.url).pathname))
  app.post('/v1/tools/search', (c) => proxy(c, '/v1/tools/search'))
  app.post('/v1/tools/fetch', (c) => proxy(c, '/v1/tools/fetch'))
  app.post('/v1/tools/asr', (c) => proxy(c, '/v1/tools/asr'))
  app.post('/v1/tools/tts', (c) => proxy(c, '/v1/tools/tts'))

  return app
}
