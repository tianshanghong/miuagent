/** Minimal quota store seam, in-memory reference (dev/single Node instance), and CF Durable Object client. */

export interface DailyIpUsage {
  readonly requests: number
  readonly tokens: number
  readonly tools: number
}

export interface QuotaStore {
  /** Atomically record a challenge nonce; false when it was already consumed or expired. */
  consumeChallengeNonce(nonce: string, exp: number, now: number): Promise<boolean>
  getIpClaimCount(ipPrefix: string, windowStart: number): Promise<number>
  incrementIpClaimCount(ipPrefix: string, timestamp: number): Promise<void>
  getDailyIpUsage(ipPrefix: string, day: string): Promise<DailyIpUsage>
  addDailyIpUsage(ipPrefix: string, day: string, delta: Partial<DailyIpUsage>): Promise<void>
  getDailyGlobalMicroUsd(day: string): Promise<number>
  addDailyGlobalMicroUsd(day: string, microUsd: number): Promise<void>
  /** Acquire one per-prefix concurrency lease; null while maxConcurrency unexpired leases are held. */
  tryAcquireConcurrency(ipPrefix: string, ttlMs: number, maxConcurrency?: number): Promise<string | null>
  /** Release one held lease by id; unknown ids are ignored. */
  releaseConcurrency(ipPrefix: string, leaseId: string): Promise<void>
}

const DAY_MS = 86_400_000
const CLAIM_RETENTION_MS = 24 * 60 * 60 * 1000
const KEEP_DAYS = 2

function dayKeyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Process-local store for local development and single-instance Node hosting.
 * Multi-instance deployments MUST replace it with an atomic external store
 * (the Cloudflare Durable Object adapter below satisfies the same interface).
 * Expired nonces, claims, locks, and daily buckets older than two UTC days are
 * pruned opportunistically so a long-running process does not grow unbounded.
 */
export class MemoryQuotaStore implements QuotaStore {
  private readonly nonces = new Map<string, number>()
  private readonly claims = new Map<string, number[]>()
  private readonly dailyIp = new Map<string, DailyIpUsage>()
  private readonly globalUsd = new Map<string, number>()
  private readonly locks = new Map<string, Map<string, number>>()
  private lastPrune = 0
  private leaseSeq = 0

  constructor(private readonly now: () => number = Date.now) {}

  private prune(timestamp: number): void {
    if (timestamp - this.lastPrune < 60_000) return
    this.lastPrune = timestamp
    for (const [key, expiry] of [...this.nonces]) {
      if (expiry <= timestamp) this.nonces.delete(key)
    }
    const claimCutoff = timestamp - CLAIM_RETENTION_MS
    for (const [key, entries] of [...this.claims]) {
      const recent = entries.filter(entry => entry >= claimCutoff)
      if (recent.length === 0) this.claims.delete(key)
      else this.claims.set(key, recent)
    }
    for (const [prefix, leases] of [...this.locks]) {
      for (const [leaseId, until] of [...leases]) {
        if (until <= timestamp) leases.delete(leaseId)
      }
      if (leases.size === 0) this.locks.delete(prefix)
    }
    const dayCutoff = dayKeyOf(timestamp - (KEEP_DAYS - 1) * DAY_MS)
    for (const key of [...this.dailyIp.keys()]) {
      const day = key.slice(0, 10)
      if (day < dayCutoff) this.dailyIp.delete(key)
    }
    for (const day of [...this.globalUsd.keys()]) {
      if (day < dayCutoff) this.globalUsd.delete(day)
    }
  }

  async consumeChallengeNonce(nonce: string, exp: number, now: number): Promise<boolean> {
    this.prune(this.now())
    const existing = this.nonces.get(nonce)
    if (existing !== undefined && existing > now) return false
    for (const [key, expiry] of [...this.nonces]) {
      if (expiry <= now) this.nonces.delete(key)
    }
    this.nonces.set(nonce, exp)
    return true
  }

  async getIpClaimCount(ipPrefix: string, windowStart: number): Promise<number> {
    const entries = this.claims.get(ipPrefix) ?? []
    const recent = entries.filter(timestamp => timestamp >= windowStart)
    if (recent.length === 0) this.claims.delete(ipPrefix)
    else this.claims.set(ipPrefix, recent)
    return recent.length
  }

  async incrementIpClaimCount(ipPrefix: string, timestamp: number): Promise<void> {
    this.prune(this.now())
    const entries = this.claims.get(ipPrefix) ?? []
    entries.push(timestamp)
    this.claims.set(ipPrefix, entries)
  }

  async getDailyIpUsage(ipPrefix: string, day: string): Promise<DailyIpUsage> {
    this.prune(this.now())
    return this.dailyIp.get(`${day}|${ipPrefix}`) ?? { requests: 0, tokens: 0, tools: 0 }
  }

  async addDailyIpUsage(ipPrefix: string, day: string, delta: Partial<DailyIpUsage>): Promise<void> {
    this.prune(this.now())
    const key = `${day}|${ipPrefix}`
    const current = this.dailyIp.get(key) ?? { requests: 0, tokens: 0, tools: 0 }
    this.dailyIp.set(key, {
      requests: current.requests + (delta.requests ?? 0),
      tokens: current.tokens + (delta.tokens ?? 0),
      tools: current.tools + (delta.tools ?? 0),
    })
  }

  async getDailyGlobalMicroUsd(day: string): Promise<number> {
    this.prune(this.now())
    return this.globalUsd.get(day) ?? 0
  }

  async addDailyGlobalMicroUsd(day: string, microUsd: number): Promise<void> {
    this.prune(this.now())
    this.globalUsd.set(day, (this.globalUsd.get(day) ?? 0) + microUsd)
  }

  async tryAcquireConcurrency(ipPrefix: string, ttlMs: number, maxConcurrency = 1): Promise<string | null> {
    const timestamp = this.now()
    this.prune(timestamp)
    const limit = Math.max(1, Math.trunc(maxConcurrency))
    let leases = this.locks.get(ipPrefix)
    if (leases === undefined) {
      leases = new Map<string, number>()
      this.locks.set(ipPrefix, leases)
    }
    for (const [leaseId, until] of [...leases]) {
      if (until <= timestamp) leases.delete(leaseId)
    }
    if (leases.size >= limit) {
      if (leases.size === 0) this.locks.delete(ipPrefix)
      return null
    }
    this.leaseSeq += 1
    const leaseId = `lease-${String(this.leaseSeq)}-${Math.random().toString(36).slice(2, 10)}`
    leases.set(leaseId, timestamp + ttlMs)
    return leaseId
  }

  async releaseConcurrency(ipPrefix: string, leaseId: string): Promise<void> {
    const leases = this.locks.get(ipPrefix)
    if (leases === undefined) return
    leases.delete(leaseId)
    if (leases.size === 0) this.locks.delete(ipPrefix)
  }
}

/** Minimal Durable Object stub face (no Cloudflare type dependency in shared code). */
export interface DurableObjectStubLike {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>
}

/** QuotaStore over one Durable Object that serializes every operation atomically. */
export class CfQuotaStore implements QuotaStore {
  constructor(private readonly stub: DurableObjectStubLike) {}

  private async call<T>(op: string, args: unknown[]): Promise<T> {
    const response = await this.stub.fetch('https://quota.internal/op', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, args }),
    })
    if (!response.ok) throw new Error(`quota durable object failed: HTTP ${response.status}`)
    const payload = await response.json() as { result: T }
    return payload.result
  }

  consumeChallengeNonce(nonce: string, exp: number, now: number): Promise<boolean> {
    return this.call('consumeChallengeNonce', [nonce, exp, now])
  }
  getIpClaimCount(ipPrefix: string, windowStart: number): Promise<number> {
    return this.call('getIpClaimCount', [ipPrefix, windowStart])
  }
  incrementIpClaimCount(ipPrefix: string, timestamp: number): Promise<void> {
    return this.call('incrementIpClaimCount', [ipPrefix, timestamp])
  }
  getDailyIpUsage(ipPrefix: string, day: string): Promise<DailyIpUsage> {
    return this.call('getDailyIpUsage', [ipPrefix, day])
  }
  addDailyIpUsage(ipPrefix: string, day: string, delta: Partial<DailyIpUsage>): Promise<void> {
    return this.call('addDailyIpUsage', [ipPrefix, day, delta])
  }
  getDailyGlobalMicroUsd(day: string): Promise<number> {
    return this.call('getDailyGlobalMicroUsd', [day])
  }
  addDailyGlobalMicroUsd(day: string, microUsd: number): Promise<void> {
    return this.call('addDailyGlobalMicroUsd', [day, microUsd])
  }
  tryAcquireConcurrency(ipPrefix: string, ttlMs: number, maxConcurrency?: number): Promise<string | null> {
    return this.call('tryAcquireConcurrency', [ipPrefix, ttlMs, maxConcurrency ?? 1])
  }
  releaseConcurrency(ipPrefix: string, leaseId: string): Promise<void> {
    return this.call('releaseConcurrency', [ipPrefix, leaseId])
  }
}
