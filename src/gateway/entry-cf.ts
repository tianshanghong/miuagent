/** Cloudflare Workers entry: static assets binding + per-isolate gateway + SQLite-backed QuotaDurableObject. */
import { applySecurityHeaders, createGatewayApp, resolveGatewayConfig, type SkillTreeCache } from './app.ts'
import { CfQuotaStore, type DailyIpUsage, type DurableObjectStubLike } from './quota-store.ts'

interface AssetsBinding {
  fetch(request: Request): Promise<Response>
}

interface QuotaNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DurableObjectStubLike
}

export interface CfEnv {
  ASSETS: AssetsBinding
  QUOTA_DO: QuotaNamespace
  UPSTREAM_MODE?: string
  UPSTREAM_BASE_URL?: string
  DEEPSEEK_API_KEY?: string
  QUOTA_HMAC_SECRET?: string
  FREE_ALLOWED_MODELS?: string
  DAILY_FREE_BUDGET_USD?: string
  GITHUB_TOKEN?: string
  SKILL_TREE_RPM?: string
  SKILL_TREE_CACHE_TTL_SEC?: string
  SKILL_TREE_STALE_TTL_SEC?: string
  SKILL_TREE_TIMEOUT_MS?: string
  [key: string]: unknown
}

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

type SqlValue = string | number | null

interface SqlCursorLike {
  toArray<T = Record<string, unknown>>(): T[]
}

interface SqlStorageLike {
  exec(query: string, ...bindings: SqlValue[]): SqlCursorLike
}

interface DurableObjectStorageLike {
  sql: SqlStorageLike
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

const DAY_MS = 86_400_000
const CLAIM_RETENTION_MS = 24 * 60 * 60 * 1000
const KEEP_DAYS = 2

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function shiftDay(day: string, deltaDays: number): string {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + deltaDays)
  return date.toISOString().slice(0, 10)
}

/**
 * Strongly consistent SQLite-backed quota state. Every table is keyed by its
 * entity (no single monolithic snapshot value), read-only operations never
 * write storage, and mutating operations opportunistically evict expired
 * nonces/claims/leases plus daily buckets older than the recent two UTC days.
 */
export class QuotaDurableObject {
  private readonly sql: SqlStorageLike
  private readonly ready: Promise<void>
  private chain: Promise<unknown> = Promise.resolve()

  constructor(state: DurableObjectStateLike, _env: unknown) {
    this.sql = state.storage.sql
    this.ready = state.blockConcurrencyWhile(async () => {
      this.sql.exec('CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL)')
      this.sql.exec('CREATE TABLE IF NOT EXISTS claims (ip TEXT NOT NULL, ts INTEGER NOT NULL)')
      this.sql.exec('CREATE INDEX IF NOT EXISTS claims_ip_ts ON claims (ip, ts)')
      this.sql.exec(
        'CREATE TABLE IF NOT EXISTS daily_ip ('
        + 'day TEXT NOT NULL, ip TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, '
        + 'tokens INTEGER NOT NULL DEFAULT 0, tools INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, ip))',
      )
      this.sql.exec('CREATE TABLE IF NOT EXISTS global_usd (day TEXT PRIMARY KEY, micro_usd REAL NOT NULL)')
      this.sql.exec(
        'CREATE TABLE IF NOT EXISTS concurrency_leases ('
        + 'lease_id TEXT PRIMARY KEY, ip TEXT NOT NULL, until INTEGER NOT NULL)',
      )
      this.sql.exec('CREATE INDEX IF NOT EXISTS concurrency_leases_ip_until ON concurrency_leases (ip, until)')
    })
  }

  /** Evict expired entities and day buckets; called only from mutating operations. */
  private prune(timestamp: number, day?: string): void {
    this.sql.exec('DELETE FROM nonces WHERE exp <= ?', timestamp)
    this.sql.exec('DELETE FROM claims WHERE ts < ?', timestamp - CLAIM_RETENTION_MS)
    this.sql.exec('DELETE FROM concurrency_leases WHERE until <= ?', timestamp)
    const cutoff = day === undefined ? utcDay(timestamp - (KEEP_DAYS - 1) * DAY_MS) : shiftDay(day, -(KEEP_DAYS - 1))
    this.sql.exec('DELETE FROM daily_ip WHERE day < ?', cutoff)
    this.sql.exec('DELETE FROM global_usd WHERE day < ?', cutoff)
  }

  private execute(op: string, args: unknown[]): unknown {
    switch (op) {
      case 'consumeChallengeNonce': {
        const [nonce, exp, now] = args as [string, number, number]
        this.prune(now)
        const existing = this.sql.exec('SELECT exp FROM nonces WHERE nonce = ?', nonce).toArray<{ exp: number }>()[0]
        if (existing !== undefined && existing.exp > now) return false
        this.sql.exec(
          'INSERT INTO nonces (nonce, exp) VALUES (?, ?) ON CONFLICT(nonce) DO UPDATE SET exp = excluded.exp',
          nonce, exp,
        )
        return true
      }
      case 'getIpClaimCount': {
        const [ip, windowStart] = args as [string, number]
        const row = this.sql.exec(
          'SELECT COUNT(*) AS n FROM claims WHERE ip = ? AND ts >= ?', ip, windowStart,
        ).toArray<{ n: number }>()[0]
        return Number(row?.n ?? 0)
      }
      case 'incrementIpClaimCount': {
        const [ip, timestamp] = args as [string, number]
        this.prune(Date.now())
        this.sql.exec('INSERT INTO claims (ip, ts) VALUES (?, ?)', ip, timestamp)
        return undefined
      }
      case 'getDailyIpUsage': {
        const [ip, day] = args as [string, string]
        const row = this.sql.exec(
          'SELECT requests, tokens, tools FROM daily_ip WHERE day = ? AND ip = ?', day, ip,
        ).toArray<DailyIpUsage>()[0]
        return row === undefined
          ? { requests: 0, tokens: 0, tools: 0 }
          : { requests: Number(row.requests), tokens: Number(row.tokens), tools: Number(row.tools) }
      }
      case 'addDailyIpUsage': {
        const [ip, day, delta] = args as [string, string, Partial<DailyIpUsage>]
        this.prune(Date.now(), day)
        this.sql.exec(
          'INSERT INTO daily_ip (day, ip, requests, tokens, tools) VALUES (?, ?, ?, ?, ?) '
          + 'ON CONFLICT(day, ip) DO UPDATE SET requests = requests + excluded.requests, '
          + 'tokens = tokens + excluded.tokens, tools = tools + excluded.tools',
          day, ip, delta.requests ?? 0, delta.tokens ?? 0, delta.tools ?? 0,
        )
        return undefined
      }
      case 'getDailyGlobalMicroUsd': {
        const [day] = args as [string]
        const row = this.sql.exec('SELECT micro_usd FROM global_usd WHERE day = ?', day)
          .toArray<{ micro_usd: number }>()[0]
        return Number(row?.micro_usd ?? 0)
      }
      case 'addDailyGlobalMicroUsd': {
        const [day, microUsd] = args as [string, number]
        this.prune(Date.now(), day)
        this.sql.exec(
          'INSERT INTO global_usd (day, micro_usd) VALUES (?, ?) '
          + 'ON CONFLICT(day) DO UPDATE SET micro_usd = micro_usd + excluded.micro_usd',
          day, microUsd,
        )
        return undefined
      }
      case 'tryAcquireConcurrency': {
        const [ip, ttlMs, maxConcurrency = 1] = args as [string, number, number?]
        const now = Date.now()
        this.prune(now)
        const limit = Math.max(1, Math.trunc(maxConcurrency))
        const row = this.sql.exec(
          'SELECT COUNT(*) AS n FROM concurrency_leases WHERE ip = ? AND until > ?', ip, now,
        ).toArray<{ n: number }>()[0]
        if (Number(row?.n ?? 0) >= limit) return null
        const leaseId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `lease-${String(now)}-${Math.random().toString(36).slice(2, 12)}`
        this.sql.exec(
          'INSERT INTO concurrency_leases (lease_id, ip, until) VALUES (?, ?, ?)',
          leaseId, ip, now + ttlMs,
        )
        return leaseId
      }
      case 'releaseConcurrency': {
        const [ip, leaseId] = args as [string, string]
        this.sql.exec('DELETE FROM concurrency_leases WHERE lease_id = ? AND ip = ?', leaseId, ip)
        return undefined
      }
      default:
        throw new Error(`unknown quota operation ${JSON.stringify(op)}`)
    }
  }

  async fetch(request: Request): Promise<Response> {
    let payload: { op?: unknown; args?: unknown }
    try {
      payload = await request.json() as { op?: unknown; args?: unknown }
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 })
    }
    if (typeof payload.op !== 'string' || !Array.isArray(payload.args)) {
      return Response.json({ error: 'invalid_operation' }, { status: 400 })
    }
    const op = payload.op
    const args = payload.args
    const run = this.chain.then(async () => {
      await this.ready
      try {
        const result = this.execute(op, args)
        return Response.json({ result })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'quota_error' }, { status: 400 })
      }
    })
    this.chain = run.catch(() => undefined)
    return run
  }
}

function isGatewayPath(pathname: string): boolean {
  return pathname.startsWith('/_quota/')
    || pathname === '/models'
    || pathname.startsWith('/anthropic/')
    || pathname.startsWith('/v1/tools/')
    || pathname === '/_skill/tree'
    || pathname.startsWith('/mcp/oauth/callback/')
}

/** In-memory per-isolate BYOK throttle shared across per-request gateway instances. */
const cfByokWindow = new Map<string, number[]>()
const cfSkillTreeWindow = new Map<string, number[]>()

/** Cloudflare edge cache adapter for the skill discovery envelope (best effort). */
function createCfSkillTreeCache(ctx?: CfExecutionContext): SkillTreeCache | undefined {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default
  if (cache === undefined) return undefined
  return {
    async match(key: string): Promise<Response | undefined> {
      try {
        return await cache.match(new Request(key))
      } catch {
        return undefined
      }
    },
    async put(key: string, response: Response): Promise<void> {
      try {
        const cloned = response.clone()
        const write = cache.put(new Request(key), cloned).catch(() => {})
        if (ctx !== undefined) {
          ctx.waitUntil(write)
          return
        }
        await write
      } catch {
        // Edge cache writes never break normal skill discovery responses.
      }
    },
  }
}

function createGatewayAppFor(env: CfEnv, ctx?: CfExecutionContext): ReturnType<typeof createGatewayApp> {
  const stub = env.QUOTA_DO.get(env.QUOTA_DO.idFromName('global'))
  const skillTreeCache = createCfSkillTreeCache(ctx)
  return createGatewayApp(resolveGatewayConfig(env as Record<string, string | undefined>, {
    ipMode: 'cf',
    store: new CfQuotaStore(stub),
    byokWindow: cfByokWindow,
    skillTreeWindow: cfSkillTreeWindow,
    ...(skillTreeCache === undefined ? {} : { skillTreeCache }),
  }))
}

/** Handle one Cloudflare Worker request with per-request gateway/DO stub construction. */
export async function handleCloudflareRequest(
  request: Request,
  env: CfEnv,
  ctx?: CfExecutionContext,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.hostname.toLowerCase() === 'www.miuagent.com') {
    return Response.redirect(`https://miuagent.com${url.pathname}${url.search}`, 301)
  }
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD'
  if (isGetOrHead) {
    if (url.pathname === '/' && url.searchParams.get('lang')?.toLowerCase() === 'zh') {
      const params = new URLSearchParams(url.searchParams)
      params.delete('lang')
      const query = params.toString()
      return Response.redirect(`${url.origin}/zh${query === '' ? '' : `?${query}`}`, 301)
    }
    if (url.pathname === '/about' || url.pathname === '/about/') {
      return Response.redirect(`${url.origin}/${url.search}`, 301)
    }
    if (url.pathname === '/about/zh' || url.pathname === '/about/zh/') {
      return Response.redirect(`${url.origin}/zh${url.search}`, 301)
    }
    if (url.pathname === '/zh/') {
      return Response.redirect(`${url.origin}/zh${url.search}`, 301)
    }
    if (url.pathname === '/skills/pstack/') {
      return Response.redirect(`${url.origin}/skills/pstack${url.search}`, 301)
    }
    if (url.pathname === '/skills/humanizer/') {
      return Response.redirect(`${url.origin}/skills/humanizer${url.search}`, 301)
    }
  }
  if (isGatewayPath(url.pathname)) {
    return await createGatewayAppFor(env, ctx).fetch(request, env as unknown as Record<string, unknown>)
  }
  const needsTrailingSlash = isGetOrHead && (url.pathname === '/app' || url.pathname === '/zh' || url.pathname === '/skills/pstack' || url.pathname === '/skills/humanizer')
  const assetRequest = needsTrailingSlash
    ? new Request(new URL(`${url.pathname}/${url.search}`, url.origin).href, request)
    : request
  const response = await env.ASSETS.fetch(assetRequest)
  const headers = new Headers(response.headers)
  applySecurityHeaders(headers, url.pathname, response.status)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export default {
  async fetch(request: Request, env: CfEnv, ctx?: CfExecutionContext): Promise<Response> {
    return await handleCloudflareRequest(request, env, ctx)
  },
}
