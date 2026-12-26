/**
 * Anonymous quota client for the Host Worker: fetches a PoW challenge, solves
 * it, claims a short-lived anonymous token, and caches it in the private vault
 * with single-flight de-duplication across concurrent requests.
 */
import { ANON_TOKEN_PREFIX, HEADER_DAILY_BUDGET_EXHAUSTED, QUOTA_CHALLENGE_PATH, QUOTA_CLAIM_PATH, type QuotaChallenge, type QuotaClaimResponse } from '../shared/protocol.ts'
import { solvePow } from '../shared/pow.ts'
import { getAnonToken, setAnonToken } from './vault.ts'

export class QuotaClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly exhausted = false,
  ) {
    super(message)
    this.name = 'QuotaClientError'
  }
}

/** Read the unverified payload expiry of our own anonymous token (for cache refresh only). */
export function anonymousTokenExpiresAt(token: string): number | undefined {
  if (!token.startsWith(ANON_TOKEN_PREFIX)) return undefined
  const rest = token.slice(ANON_TOKEN_PREFIX.length)
  const dot = rest.lastIndexOf('.')
  if (dot <= 0) return undefined
  const payloadB64 = rest.slice(0, dot)
  try {
    const padded = payloadB64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (payloadB64.length % 4)) % 4)
    const json = JSON.parse(atob(padded)) as { exp?: unknown }
    return typeof json.exp === 'number' ? json.exp : undefined
  } catch {
    return undefined
  }
}

export interface QuotaClientOptions {
  /** Gateway origin (the page/Worker origin). */
  readonly baseUrl: string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

export class QuotaClient {
  private inflight: Promise<string> | undefined
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  constructor(private readonly options: QuotaClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? (() => Date.now())
  }

  /** Return a cached token when valid, otherwise claim one (single-flight). */
  getToken(forceFresh = false): Promise<string> {
    if (!forceFresh) {
      return (async () => {
        const cached = await getAnonToken()
        if (cached !== undefined) {
          const expiresAt = anonymousTokenExpiresAt(cached)
          if (expiresAt === undefined || expiresAt - 60_000 > this.now()) return cached
        }
        return await this.obtain()
      })()
    }
    return this.obtain()
  }

  private obtain(): Promise<string> {
    if (this.inflight !== undefined) return this.inflight
    this.inflight = this.claim().finally(() => { this.inflight = undefined })
    return this.inflight
  }

  private async claim(): Promise<string> {
    const base = this.options.baseUrl.replace(/\/+$/, '')
    const challengeResponse = await this.fetchImpl(`${base}${QUOTA_CHALLENGE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    if (!challengeResponse.ok) {
      let code: string | undefined
      let message = `Challenge request failed (HTTP ${String(challengeResponse.status)})`
      try {
        const payload = await challengeResponse.json() as { error?: { code?: string; message?: string } }
        code = payload.error?.code
        if (typeof payload.error?.message === 'string') message = payload.error.message
      } catch { /* non-JSON error */ }
      throw new QuotaClientError(
        message,
        challengeResponse.status,
        code,
        challengeResponse.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED) === '1',
      )
    }
    const challenge = await challengeResponse.json() as QuotaChallenge
    if (typeof challenge.nonce !== 'string' || typeof challenge.difficulty !== 'number') {
      throw new QuotaClientError('Malformed quota challenge')
    }
    const solution = await solvePow(challenge.nonce, challenge.difficulty)
    const claimResponse = await this.fetchImpl(`${base}${QUOTA_CLAIM_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, solution }),
    })
    if (!claimResponse.ok) {
      let code: string | undefined
      let message = `Quota claim failed (HTTP ${String(claimResponse.status)})`
      try {
        const payload = await claimResponse.json() as { error?: { code?: string; message?: string } }
        code = payload.error?.code
        if (typeof payload.error?.message === 'string') message = payload.error.message
      } catch { /* non-JSON error */ }
      throw new QuotaClientError(
        message,
        claimResponse.status,
        code,
        claimResponse.headers.get(HEADER_DAILY_BUDGET_EXHAUSTED) === '1',
      )
    }
    const claimed = await claimResponse.json() as QuotaClaimResponse
    if (typeof claimed.token !== 'string' || !claimed.token.startsWith(ANON_TOKEN_PREFIX)) {
      throw new QuotaClientError('Malformed anonymous token response')
    }
    await setAnonToken(claimed.token)
    return claimed.token
  }

  /** Drop the cached token, e.g. after a 401 from the gateway. */
  async invalidate(): Promise<void> {
    await setAnonToken(undefined)
  }
}
