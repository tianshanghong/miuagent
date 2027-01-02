/**
 * Host Worker `globalThis.fetch` interceptor:
 *  - Branch A: fail-closed SHA-256 verification of /vfs/* image and lazy archives.
 *  - Branch B: sentinel credential replacement (BYOK vault or anonymous PoW token).
 *  - Branch C: configured remote MCP origins, origin-bound per-ref substitution,
 *    direct fetch with explicit CORS diagnostics, or page/extension bridge.
 */
import {
  ANON_SENTINEL, HEADER_DAILY_BUDGET_EXHAUSTED, VAULT_SENTINEL,
  extractVaultRefSentinels, substituteVaultRefSentinels,
  type PageToWorkerFrame, type WorkerToPageFrame,
} from '../shared/protocol.ts'
import { base64ToBytes, bytesToBase64 } from '../shared/base64.ts'
import {
  isByokOriginAllowed, isPyodideRequestPath, isVfsRequestPath, isWasmRequestPath,
  verifyPyodideResponse, verifyVfsResponse, verifyWasmResponse,
} from './fetch-guard.ts'

export interface QuotaTokenSource {
  getToken(forceFresh?: boolean): Promise<string>
  invalidate(): Promise<void>
}

export interface FetchInterceptorHandle {
  pruneCorsBlockedOrigins(activeOrigins: readonly string[]): void
}

export interface McpConfigView {
  readonly origins: readonly string[]
  readonly refsByOrigin: Readonly<Record<string, readonly string[]>>
  readonly oauthOrigins?: readonly string[]
}

export interface NamedRefView {
  readonly value: string
  readonly origins: readonly string[]
}

export const MCP_CREDENTIAL_ORIGIN_ERROR = 'MCP credential injection is not allowed for this origin; re-enter the token in Connectors to authorize the new server URL.'
export const CROSS_ORIGIN_BLOCKED_ERROR = 'Cross-origin fetch blocked: origin is not a configured MCP server'

export interface FetchInterceptorDeps {
  readonly origin: string
  readonly realFetch: typeof fetch
  readonly quotaClient: QuotaTokenSource
  readonly getByok: () => Promise<string | undefined>
  readonly notify: (frame: WorkerToPageFrame) => void
  readonly extraByokOrigins?: readonly string[]
  /** Current parsed profile MCP config; absent means remote MCP is disabled. */
  readonly getMcpConfig?: () => McpConfigView
  /** Persisted OAuth grant origins for configured OAuth MCP server origins. */
  readonly getPersistedOAuthOrigins?: (allowedServerOrigins: ReadonlySet<string>) => ReadonlyMap<string, readonly string[]>
  /** Private vault named references (with pinned origins) used to resolve per-ref sentinels. */
  readonly getNamedRefEntry?: (name: string) => Promise<NamedRefView | undefined>
  /** Legacy value-only accessor; denied by Branch C when no pinned-origin entry is available. */
  readonly getNamedRef?: (name: string) => Promise<string | undefined>
  /** True once the page bridge acknowledged readiness before connectWorkerHost. */
  readonly isMcpBridgeAvailable?: () => boolean
  /** Optional override of the bridge message sender (tests). */
  readonly postToPage?: (frame: WorkerToPageFrame) => void
  /** Acquire/release an active network task guard around Branch B POST requests. */
  readonly beginBusy?: () => () => void
}

type McpResponseFrame = Extract<PageToWorkerFrame,
  { t: 'dsh-web:mcp-fetch-head' | 'dsh-web:mcp-fetch-chunk' | 'dsh-web:mcp-fetch-end' | 'dsh-web:mcp-fetch-error' }>

interface PendingBridge {
  onFrame(frame: McpResponseFrame): void
}

let activeBridgeDispatch: ((frame: McpResponseFrame) => boolean) | undefined

const MCP_BRIDGE_FRAME_TYPES: ReadonlySet<string> = new Set([
  'dsh-web:mcp-fetch-head', 'dsh-web:mcp-fetch-chunk', 'dsh-web:mcp-fetch-end', 'dsh-web:mcp-fetch-error',
])

/** Whether a frame is any MCP bridge response frame, active or late. */
export function isMcpBridgeFrame(frame: unknown): boolean {
  if (frame === null || typeof frame !== 'object') return false
  const type = (frame as { t?: unknown }).t
  return typeof type === 'string' && MCP_BRIDGE_FRAME_TYPES.has(type)
}

/** Route one page->worker MCP bridge response frame; returns true only when an active request consumes it. */
export function handleMcpBridgeFrame(frame: unknown): boolean {
  if (!isMcpBridgeFrame(frame)) return false
  return activeBridgeDispatch?.(frame as McpResponseFrame) ?? false
}

/** Only the explicit daily-budget exhaustion header triggers the quota banner. */
export function shouldNotifyQuotaExhausted(headers: Headers): boolean {
  return headers.get(HEADER_DAILY_BUDGET_EXHAUSTED) === '1'
}

/** Minimal nested active-task counter with idempotent release handles. */
export function createBusyTracker(onChange: (busy: boolean) => void): { begin(): () => void; isBusy(): boolean } {
  let active = 0
  return {
    begin(): () => void {
      active += 1
      if (active === 1) onChange(true)
      let done = false
      return () => {
        if (done) return
        done = true
        active -= 1
        if (active === 0) onChange(false)
      }
    },
    isBusy(): boolean {
      return active > 0
    },
  }
}

function wrapBusyBody(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let released = false
  const finish = (): void => {
    if (released) return
    released = true
    release()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    async cancel(reason) {
      finish()
      try { await reader.cancel(reason) } catch { /* source already closed or errored */ }
    },
  })
}

function findSentinel(headers: Headers): { name: 'x-api-key' | 'authorization'; value: string } | undefined {
  for (const name of ['x-api-key', 'authorization'] as const) {
    const value = headers.get(name)
    if (value !== null && (value.includes(ANON_SENTINEL) || value.includes(VAULT_SENTINEL))) {
      return { name, value }
    }
  }
  return undefined
}

function injectCredential(
  headers: Headers,
  headerName: 'x-api-key' | 'authorization',
  originalValue: string,
  replacement: string,
): void {
  if (headerName === 'x-api-key') {
    headers.set('x-api-key', replacement)
    return
  }
  const match = /^(\S+)\s+/.exec(originalValue)
  headers.set('authorization', match === null ? replacement : `${match[1]} ${replacement}`)
}

function isGatewayRoute(url: URL, origin: string): boolean {
  return url.origin === origin
    && (url.pathname.startsWith('/anthropic/') || url.pathname === '/models' || url.pathname.startsWith('/v1/tools/'))
}

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  }
  return headers
}

async function bodyToBase64(body: BodyInit | null | undefined): Promise<string | null> {
  if (body === undefined || body === null) return null
  if (typeof body === 'string') return bytesToBase64(new TextEncoder().encode(body))
  if (body instanceof Uint8Array) return bytesToBase64(body)
  if (body instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  if (body instanceof URLSearchParams) return bytesToBase64(new TextEncoder().encode(body.toString()))
  if (typeof Blob !== 'undefined' && body instanceof Blob) return bytesToBase64(new Uint8Array(await body.arrayBuffer()))
  throw new Error('Unsupported MCP request body type for the browser bridge')
}

function corsErrorMessage(origin: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return `MCP server request to ${origin} failed (${detail}). The server may be blocking browser requests with CORS; `
    + 'enable CORS on the MCP server or install/load the miuAgent Companion extension to use its no-CORS bridge.'
}

function toAllowedOAuthOrigin(rawUrl: string): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl === '') return undefined
  let url: URL
  try { url = new URL(rawUrl) } catch { return undefined }
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
    return url.origin
  }
  return undefined
}

function extractResourceMetadataUrl(header: string | null): string | undefined {
  if (header === null || header === '') return undefined
  const match = /(?:^|[,\s])resource_metadata\s*=\s*(?:"([^"]*)"|([^\s,]+))/iu.exec(header)
  const raw = match?.[1] ?? match?.[2]
  if (raw === undefined || raw === '') return undefined
  return toAllowedOAuthOrigin(raw) === undefined ? undefined : raw
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null) {
    const length = Number(contentLength)
    if (Number.isFinite(length) && length > 65_536) return undefined
  }
  let cloned: Response
  try { cloned = response.clone() } catch { return undefined }
  if (cloned.body === null) return undefined
  const reader = cloned.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > 65_536) {
        try { await reader.cancel() } catch { /* already closed */ }
        return undefined
      }
      chunks.push(value)
    }
  } catch {
    try { await reader.cancel() } catch { /* already closed */ }
    return undefined
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown } catch { return undefined }
}

/** Paths used for OAuth/OIDC discovery probes; their responses must not overwrite MCP endpoint status. */
export function isOAuthDiscoveryPath(pathname: string): boolean {
  return pathname.includes('/.well-known/oauth-') || pathname.includes('/.well-known/openid-configuration')
}

/** Install the Host Worker fetch interceptor (call once, before createWorkerHost). */
export function installFetchInterceptor(deps: FetchInterceptorDeps): FetchInterceptorHandle {
  const { origin } = deps
  const target = globalThis as { fetch: typeof fetch }
  let quotaNotified = false
  const corsBlockedOrigins = new Set<string>()
  const derivedOAuthOrigins = new Map<string, Set<string>>()
  const harvestedResourceMetadataUrls = new Map<string, Set<string>>()
  const oauthDiscoveryFallbackCache = new Map<string, boolean>()
  const MAX_DERIVED_OAUTH_ORIGINS = 8
  const MAX_OAUTH_DISCOVERY_FALLBACK_CACHE = 32
  const OAUTH_DISCOVERY_FALLBACK_TIMEOUT_MS = 2_500
  const pendingBridge = new Map<number, PendingBridge>()
  let bridgeSeq = 0
  const postToPage = deps.postToPage ?? deps.notify

  const addDerivedOAuthOrigin = (owner: string, origin: string): void => {
    let origins = derivedOAuthOrigins.get(owner)
    if (origins === undefined) {
      origins = new Set<string>()
      derivedOAuthOrigins.set(owner, origins)
    }
    if (origins.has(origin)) return
    if (origins.size >= MAX_DERIVED_OAUTH_ORIGINS) return
    origins.add(origin)
  }

  const addHarvestedMetadataUrl = (owner: string, metadataUrl: string): void => {
    let urls = harvestedResourceMetadataUrls.get(owner)
    if (urls === undefined) {
      urls = new Set<string>()
      harvestedResourceMetadataUrls.set(owner, urls)
    }
    if (urls.has(metadataUrl)) return
    if (urls.size >= MAX_DERIVED_OAUTH_ORIGINS) return
    urls.add(metadataUrl)
  }

  const cacheOAuthDiscoveryFallback = (origin: string, value: boolean): void => {
    if (!oauthDiscoveryFallbackCache.has(origin) && oauthDiscoveryFallbackCache.size >= MAX_OAUTH_DISCOVERY_FALLBACK_CACHE) {
      const oldest = oauthDiscoveryFallbackCache.keys().next().value
      if (oldest !== undefined) oauthDiscoveryFallbackCache.delete(oldest)
    }
    oauthDiscoveryFallbackCache.set(origin, value)
  }

  const probeOAuthDiscoveryFallback = async (
    nextUrl: URL,
    viaBridge: boolean,
    signal: AbortSignal | null | undefined,
  ): Promise<boolean> => {
    const cached = oauthDiscoveryFallbackCache.get(nextUrl.origin)
    if (cached !== undefined) return cached
    const pathSuffix = nextUrl.pathname.startsWith('/') ? nextUrl.pathname : `/${nextUrl.pathname}`
    const urls: string[] = []
    if (nextUrl.pathname !== '/') {
      urls.push(`${nextUrl.origin}/.well-known/oauth-protected-resource${pathSuffix}`)
    }
    urls.push(`${nextUrl.origin}/.well-known/oauth-protected-resource`)
    urls.push(`${nextUrl.origin}/.well-known/oauth-authorization-server`)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, OAUTH_DISCOVERY_FALLBACK_TIMEOUT_MS)
    const onOuterAbort = (): void => { controller.abort() }
    signal?.addEventListener('abort', onOuterAbort, { once: true })
    let found = false
    try {
      for (const url of urls) {
        if (controller.signal.aborted) break
        let response: Response
        try {
          if (viaBridge) {
            response = await fetchViaBridge(url, 'GET', new Headers({ accept: 'application/json' }), null, controller.signal)
          } else {
            response = await originalFetch(url, {
              method: 'GET',
              headers: { accept: 'application/json' },
              credentials: 'omit',
              redirect: 'error',
              signal: controller.signal,
            })
          }
        } catch {
          if (controller.signal.aborted) break
          continue
        }
        if (!response.ok) {
          try { await response.body?.cancel() } catch { /* already closed */ }
          continue
        }
        const payload = await readBoundedJson(response)
        try { await response.body?.cancel() } catch { /* already closed */ }
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue
        const fields = payload as Record<string, unknown>
        const hasAuthorizationServer = Array.isArray(fields.authorization_servers)
          && fields.authorization_servers.some(value =>
            typeof value === 'string' && toAllowedOAuthOrigin(value) !== undefined)
        const hasAuthorizationEndpoint = typeof fields.authorization_endpoint === 'string'
          && toAllowedOAuthOrigin(fields.authorization_endpoint) !== undefined
        if (hasAuthorizationServer || hasAuthorizationEndpoint) {
          found = true
          break
        }
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onOuterAbort)
      if (!signal?.aborted && (found || !timedOut)) cacheOAuthDiscoveryFallback(nextUrl.origin, found)
    }
    return found
  }

  const harvestOAuthResponse = async (
    response: Response,
    requestUrl: URL,
    requestMethod: string,
    activeOAuthOwners: readonly string[],
  ): Promise<void> => {
    if (activeOAuthOwners.length === 0) return
    try {
      if (response.status === 401) {
        const metadataUrl = extractResourceMetadataUrl(response.headers.get('www-authenticate'))
        if (metadataUrl !== undefined) {
          const metadataOrigin = toAllowedOAuthOrigin(metadataUrl)
          if (metadataOrigin !== undefined) {
            for (const owner of activeOAuthOwners) {
              addHarvestedMetadataUrl(owner, metadataUrl)
              addDerivedOAuthOrigin(owner, metadataOrigin)
            }
          }
        }
        return
      }
      if (requestMethod !== 'GET' || !response.ok) return
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      if (!contentType.includes('application/json')) return
      const wellKnown = isOAuthDiscoveryPath(requestUrl.pathname)
      let harvestedHit = false
      if (!wellKnown) {
        for (const owner of activeOAuthOwners) {
          if (harvestedResourceMetadataUrls.get(owner)?.has(requestUrl.href) === true) {
            harvestedHit = true
            break
          }
        }
      }
      if (!wellKnown && !harvestedHit) return
      const payload = await readBoundedJson(response)
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return
      const fields = payload as Record<string, unknown>
      const candidates: unknown[] = []
      if (Array.isArray(fields.authorization_servers)) {
        for (const issuer of fields.authorization_servers) candidates.push(issuer)
      }
      candidates.push(fields.token_endpoint, fields.registration_endpoint, fields.revocation_endpoint)
      for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue
        const origin = toAllowedOAuthOrigin(candidate)
        if (origin === undefined) continue
        for (const owner of activeOAuthOwners) addDerivedOAuthOrigin(owner, origin)
      }
    } catch {
      // Metadata harvesting is best-effort and never alters the MCP response.
    }
  }

  activeBridgeDispatch = (frame) => {
    const pending = pendingBridge.get(frame.id)
    if (pending === undefined) return false
    pending.onFrame(frame)
    return true
  }

  const originalFetch: typeof fetch = (input, init) => deps.realFetch(input, init)

  const fetchViaBridge = (
    url: string,
    method: string,
    headers: Headers,
    body: string | null,
    signal: AbortSignal | null | undefined,
  ): Promise<Response> => new Promise<Response>((resolve, reject) => {
    const id = ++bridgeSeq
    let headResolved = false
    let ended = false
    let settled = false
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const queued: Uint8Array[] = []
    const abortError = (): Error => (typeof DOMException !== 'undefined'
      ? new DOMException('The operation was aborted.', 'AbortError')
      : new Error('The operation was aborted.'))

    const cleanup = (): void => {
      if (settled) return
      settled = true
      pendingBridge.delete(id)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (message: string): void => {
      const error = new Error(message)
      if (!headResolved) {
        cleanup()
        reject(error)
        return
      }
      if (!ended) {
        ended = true
        try { controller?.error(error) } catch { /* stream already closed */ }
      }
      cleanup()
    }
    const onAbort = (): void => {
      postToPage({ t: 'dsh-web:mcp-fetch-abort', id })
      const error = abortError()
      if (!headResolved) {
        cleanup()
        reject(error)
      } else {
        ended = true
        try { controller?.error(error) } catch { /* stream already closed */ }
        cleanup()
      }
    }
    if (signal?.aborted === true) {
      reject(abortError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    pendingBridge.set(id, {
      onFrame(frame) {
        if (frame.t === 'dsh-web:mcp-fetch-head') {
          if (headResolved) return
          headResolved = true
          const responseHeaders = new Headers()
          for (const [name, value] of frame.headers) responseHeaders.append(name, value)
          const status = Math.max(100, Math.min(599, Math.trunc(frame.status)))
          if (status === 204 || status === 205 || status === 304 || method.toUpperCase() === 'HEAD') {
            ended = true
            cleanup()
            resolve(new Response(null, { status, statusText: frame.statusText, headers: responseHeaders }))
            return
          }
          const stream = new ReadableStream<Uint8Array>({
            start(streamController) {
              controller = streamController
              for (const chunk of queued) streamController.enqueue(chunk)
              queued.length = 0
              if (ended) {
                try { streamController.close() } catch { /* already closed */ }
              }
            },
            cancel() {
              if (!ended) {
                ended = true
                postToPage({ t: 'dsh-web:mcp-fetch-abort', id })
              }
              cleanup()
            },
          })
          resolve(new Response(stream, { status, statusText: frame.statusText, headers: responseHeaders }))
          if (ended) cleanup()
          return
        }
        if (frame.t === 'dsh-web:mcp-fetch-chunk') {
          if (ended) return
          let bytes: Uint8Array
          try { bytes = base64ToBytes(frame.data) } catch {
            fail('Invalid base64 chunk from MCP response bridge')
            return
          }
          if (controller !== undefined) controller.enqueue(bytes)
          else queued.push(bytes)
          return
        }
        if (frame.t === 'dsh-web:mcp-fetch-end') {
          ended = true
          if (controller !== undefined) {
            try { controller.close() } catch { /* already closed */ }
            if (headResolved) cleanup()
          }
          return
        }
        fail(frame.message)
      },
    })

    postToPage({
      t: 'dsh-web:mcp-fetch-start',
      id,
      url,
      origin,
      method,
      headers: [...headers.entries()],
      body,
      hasBody: body !== null,
    })
  })

  target.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input instanceof Request
          ? input.url
          : String(input)
    const url = new URL(rawUrl, `${origin}/`)

    // Branch A: VFS image/lazy, WASM and Pyodide asset integrity verification (fail-closed).
    if (url.origin === origin && (isVfsRequestPath(url.pathname) || isWasmRequestPath(url.pathname) || isPyodideRequestPath(url.pathname))) {
      const response = await originalFetch(input, init)
      if (!response.ok) return response
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (isPyodideRequestPath(url.pathname)) await verifyPyodideResponse(url.pathname, bytes)
      else if (isWasmRequestPath(url.pathname)) await verifyWasmResponse(url.pathname, bytes)
      else await verifyVfsResponse(url.pathname, bytes)
      const headers = new Headers(response.headers)
      headers.delete('content-length')
      headers.delete('content-encoding')
      return new Response(bytes as BodyInit, { status: response.status, statusText: response.statusText, headers })
    }

    const headers = requestHeaders(input, init)
    const requestMethod = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

    // Branch B: sentinel-bearing DeepSeek/BYOK requests (before the cross-origin gate).
    const sentinel = findSentinel(headers)
    if (sentinel !== undefined) {
      const trackBusy = requestMethod === 'POST'
        && (url.pathname.startsWith('/anthropic/') || url.pathname.startsWith('/v1/tools/'))
      let releaseBusy: (() => void) | undefined
      const finishBusy = (): void => {
        const release = releaseBusy
        releaseBusy = undefined
        release?.()
      }
      const gatewayTarget = isGatewayRoute(url, origin)
      const byok = await deps.getByok()
      let replacement: string
      let usedAnon = false
      if (byok !== undefined && byok.length > 0) {
        if (!isByokOriginAllowed(url, origin, deps.extraByokOrigins)) {
          throw new Error('BYOK credential injection is not allowed for this origin')
        }
        replacement = byok
      } else if (gatewayTarget) {
        try {
          replacement = await deps.quotaClient.getToken()
        } catch (error) {
          const exhausted = (error as { exhausted?: unknown } | null)?.exhausted === true
          if (exhausted) {
            quotaNotified = true
            deps.notify({
              t: 'dsh-web:quota-exhausted',
              ...(error instanceof Error ? { message: error.message } : {}),
            })
          }
          throw error
        }
        usedAnon = true
      } else {
        throw new Error('Refusing to send anonymous credentials to a third-party endpoint')
      }

      injectCredential(headers, sentinel.name, sentinel.value, replacement)
      const buildInit = (): RequestInit => ({ ...init, headers })
      const retryable = !(input instanceof Request)
        && (init?.body === undefined || typeof init.body === 'string' || init.body instanceof Uint8Array
          || init.body instanceof ArrayBuffer || init.body instanceof Blob || init.body instanceof URLSearchParams)
      if (trackBusy) releaseBusy = deps.beginBusy?.()
      try {
        let response = await originalFetch(input, buildInit())

        if (response.status === 401 && usedAnon && retryable) {
          await deps.quotaClient.invalidate()
          try {
            const fresh = await deps.quotaClient.getToken(true)
            injectCredential(headers, sentinel.name, sentinel.value, fresh)
            response = await originalFetch(input, buildInit())
          } catch (error) {
            if ((error as { exhausted?: unknown } | null)?.exhausted === true) {
              quotaNotified = true
              deps.notify({
                t: 'dsh-web:quota-exhausted',
                ...(error instanceof Error ? { message: error.message } : {}),
              })
            }
          }
        }

        if (shouldNotifyQuotaExhausted(response.headers)) {
          if (!quotaNotified) {
            quotaNotified = true
            let message: string | undefined
            try {
              const clone = response.clone()
              const payload = await clone.json() as { error?: { message?: string } }
              if (typeof payload.error?.message === 'string') message = payload.error.message
            } catch { /* non-JSON error body */ }
            deps.notify({ t: 'dsh-web:quota-exhausted', ...(message === undefined ? {} : { message }) })
          }
        } else if (response.ok && quotaNotified) {
          quotaNotified = false
          deps.notify({ t: 'dsh-web:quota-restored' })
        }
        if (trackBusy) {
          if (response.body === null) {
            finishBusy()
          } else {
            response = new Response(wrapBusyBody(response.body, finishBusy), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            })
          }
        }
        return response
      } catch (error) {
        finishBusy()
        throw error
      }
    }

    // Branch C: every remaining cross-origin request fails closed unless it is
    // an explicitly configured remote MCP origin, a derived OAuth endpoint of
    // an OAuth-configured MCP server, or a persisted grant endpoint.
    if (url.origin !== origin) {
      const mcpConfig = deps.getMcpConfig?.()
      if (mcpConfig === undefined) throw new Error(CROSS_ORIGIN_BLOCKED_ERROR)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(CROSS_ORIGIN_BLOCKED_ERROR)
      }
      const oauthOwners = mcpConfig.oauthOrigins ?? []
      const persistedOrigins = deps.getPersistedOAuthOrigins?.(new Set(oauthOwners))
        ?? new Map<string, readonly string[]>()
      const isDirectMcpOrigin = mcpConfig.origins.includes(url.origin)
      const activeOAuthOwners = oauthOwners.filter(owner => owner === url.origin
        || derivedOAuthOrigins.get(owner)?.has(url.origin) === true
        || persistedOrigins.get(owner)?.includes(url.origin) === true)
      if (!isDirectMcpOrigin && activeOAuthOwners.length === 0) {
        throw new Error(CROSS_ORIGIN_BLOCKED_ERROR)
      }
      const hasGenericSentinel = rawUrl.includes(ANON_SENTINEL) || rawUrl.includes(VAULT_SENTINEL)
        || [...headers.values()].some(value => value.includes(ANON_SENTINEL) || value.includes(VAULT_SENTINEL))
      if (hasGenericSentinel) {
        throw new Error('Refusing to send a managed credential sentinel to a cross-origin endpoint')
      }
      if (!isDirectMcpOrigin) {
        const hasRefSentinel = extractVaultRefSentinels(rawUrl).length > 0
          || [...headers.values()].some(value => extractVaultRefSentinels(value).length > 0)
        if (hasRefSentinel) {
          throw new Error('Refusing to send a managed credential sentinel to a cross-origin endpoint')
        }
      }
      const allowedRefs = isDirectMcpOrigin ? new Set(mcpConfig.refsByOrigin[url.origin] ?? []) : new Set<string>()
      const values = new Map<string, string>()
      const resolveNames = async (text: string): Promise<string> => {
        const names = extractVaultRefSentinels(text)
        if (names.length === 0) return text
        for (const name of names) {
          if (!allowedRefs.has(name)) throw new Error(MCP_CREDENTIAL_ORIGIN_ERROR)
          if (values.has(name)) continue
          const entry = deps.getNamedRefEntry === undefined ? undefined : await deps.getNamedRefEntry(name)
          if (entry === undefined || entry.value === '') {
            throw new Error(`MCP credential "${name}" is missing from browser vault; please re-save it in Plugins → Connectors.`)
          }
          if (!entry.origins.includes(url.origin)) throw new Error(MCP_CREDENTIAL_ORIGIN_ERROR)
          values.set(name, entry.value)
        }
        return substituteVaultRefSentinels(text, name => values.get(name))
      }
      const nextRawUrl = await resolveNames(rawUrl)
      const nextHeaders = new Headers()
      for (const [name, value] of headers.entries()) {
        nextHeaders.set(name, await resolveNames(value))
      }
      let nextUrl: URL
      try { nextUrl = new URL(nextRawUrl, `${origin}/`) } catch { throw new Error('Invalid MCP server URL after credential substitution') }
      if (nextUrl.origin !== url.origin) {
        throw new Error(`Credential substitution changed the MCP origin; refusing ${nextUrl.origin}`)
      }
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      let bodyInit: BodyInit | null | undefined = init?.body
      if (bodyInit === undefined && input instanceof Request && input.body !== null) {
        bodyInit = await input.clone().arrayBuffer()
      }
      if (bodyInit instanceof URLSearchParams && !nextHeaders.has('content-type')) {
        nextHeaders.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8')
      }
      const notifyMcpHttpStatus = async (response: Response, viaBridge: boolean): Promise<void> => {
        if (!isDirectMcpOrigin || isOAuthDiscoveryPath(nextUrl.pathname)) return
        if (response.status !== 401 && response.status !== 403 && response.status !== 404) return
        const wwwAuth = response.headers.get('www-authenticate') ?? ''
        let oauthChallenge = response.status === 401 && extractResourceMetadataUrl(wwwAuth) !== undefined
        if (response.status === 401 && !oauthChallenge
          && !nextHeaders.has('authorization') && !nextHeaders.has('x-api-key')
          && !oauthOwners.includes(nextUrl.origin)) {
          oauthChallenge = await probeOAuthDiscoveryFallback(nextUrl, viaBridge, signal)
        }
        deps.notify({ t: 'dsh-web:mcp-http-status', origin: nextUrl.origin, status: response.status, oauthChallenge })
      }
      if (deps.isMcpBridgeAvailable?.() === true) {
        const body = await bodyToBase64(bodyInit)
        const response = await fetchViaBridge(nextUrl.href, method, nextHeaders, body, signal)
        await harvestOAuthResponse(response, nextUrl, method, activeOAuthOwners)
        await notifyMcpHttpStatus(response, true)
        return response
      }
      // Direct transport from the Host Worker: never send ambient cookies and
      // never follow redirects to an unconfigured origin.
      try {
        const response = await originalFetch(nextUrl.href, {
          ...init,
          method,
          headers: nextHeaders,
          ...(bodyInit === undefined ? {} : { body: bodyInit }),
          ...(signal === undefined ? {} : { signal }),
          credentials: 'omit',
          redirect: 'error',
        })
        await harvestOAuthResponse(response, nextUrl, method, activeOAuthOwners)
        await notifyMcpHttpStatus(response, false)
        if (corsBlockedOrigins.delete(nextUrl.origin)) {
          deps.notify({ t: 'dsh-web:mcp-cors-cleared', origin: nextUrl.origin })
        }
        return response
      } catch (error) {
        if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) throw error
        if (error instanceof TypeError) {
          corsBlockedOrigins.add(nextUrl.origin)
          deps.notify({ t: 'dsh-web:mcp-cors-blocked', origin: nextUrl.origin })
          throw new TypeError(corsErrorMessage(nextUrl.origin, error))
        }
        throw error
      }
    }

    return await originalFetch(input, init)
  }) as typeof fetch

  return {
    pruneCorsBlockedOrigins(activeOrigins: readonly string[]): void {
      const oauthOwners = new Set(deps.getMcpConfig?.().oauthOrigins ?? [])
      for (const owner of [...derivedOAuthOrigins.keys()]) {
        if (!oauthOwners.has(owner)) derivedOAuthOrigins.delete(owner)
      }
      for (const owner of [...harvestedResourceMetadataUrls.keys()]) {
        if (!oauthOwners.has(owner)) harvestedResourceMetadataUrls.delete(owner)
      }
      const persistedOrigins = deps.getPersistedOAuthOrigins?.(oauthOwners)
        ?? new Map<string, readonly string[]>()
      const active = new Set(activeOrigins)
      for (const origins of derivedOAuthOrigins.values()) {
        for (const origin of origins) active.add(origin)
      }
      for (const [owner, origins] of persistedOrigins) {
        if (!oauthOwners.has(owner)) continue
        for (const origin of origins) active.add(origin)
      }
      for (const origin of [...corsBlockedOrigins]) {
        if (active.has(origin)) continue
        corsBlockedOrigins.delete(origin)
        deps.notify({ t: 'dsh-web:mcp-cors-cleared', origin })
      }
      for (const origin of [...oauthDiscoveryFallbackCache.keys()]) {
        if (!active.has(origin)) oauthDiscoveryFallbackCache.delete(origin)
      }
    },
  }
}
