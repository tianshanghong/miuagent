/* Shared validation and base64 helpers for the dsh-web companion MV3 bridge. */
(function initDshMcpBridgeCore(global) {
  'use strict'

  const CHANNEL = 'dsh-web-mcp-bridge'
  const PAGE_SOURCE = 'dsh-web-page'
  const EXTENSION_SOURCE = 'dsh-web-extension'
  const ALLOWED_METHODS = Object.freeze(['GET', 'POST', 'DELETE', 'HEAD'])
  const ALLOWED_PROTOCOLS = Object.freeze(['http:', 'https:'])
  // Built-in application origin allowlist. Local development uses loopback
  // origins on any port; before publishing, replace/add ONLY the single
  // production origin, e.g. 'https://dsh.example.com'.
  const ALLOWED_APP_ORIGINS = Object.freeze(['http://127.0.0.1:*', 'http://localhost:*'])
  const ORIGIN_STRIP_RULE_ID = 1
  const PUBLIC_HTTPS_FQDN_REGEX = '^https://([a-z0-9-]+\\.)+([a-z]{2,}|xn--[a-z0-9-]{2,})(:[0-9]+)?(/|\\?|$)'
  const EXCLUDED_INTERNAL_DOMAINS = Object.freeze([
    'localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'arpa', 'test', 'invalid', 'example',
  ])
  const MAX_SAME_ORIGIN_REDIRECTS = 2

  function originMatchesAllowlist(origin, allowedOrigins) {
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return false
    return allowedOrigins.some((allowed) => {
      if (typeof allowed !== 'string' || allowed.length === 0) return false
      if (allowed === origin) return true
      if (!allowed.endsWith(':*')) return false
      const prefix = allowed.slice(0, -1)
      if (!origin.startsWith(prefix)) return false
      const port = origin.slice(prefix.length)
      return /^[0-9]+$/.test(port) && Number(port) > 0 && Number(port) <= 65535
    })
  }

  function isAllowedOrigin(urlString, allowedOrigins) {
    let url
    try {
      url = new URL(urlString)
    } catch {
      return false
    }
    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) return false
    return originMatchesAllowlist(url.origin, allowedOrigins)
  }

  function isAllowedAppSender(sender, runtimeId, allowedAppOrigins) {
    if (sender === null || typeof sender !== 'object') return false
    if (typeof runtimeId !== 'string' || runtimeId.length === 0) return false
    if (sender.id !== runtimeId) return false
    if (typeof sender.url !== 'string') return false
    let url
    try { url = new URL(sender.url) } catch { return false }
    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) return false
    return originMatchesAllowlist(url.origin, allowedAppOrigins)
  }

  function normalizeMethod(method) {
    if (typeof method !== 'string') return 'GET'
    return method.toUpperCase()
  }

  function validateRequest(request) {
    if (request === null || typeof request !== 'object') return { ok: false, error: 'invalid request' }
    const method = normalizeMethod(request.method)
    if (!ALLOWED_METHODS.includes(method)) return { ok: false, error: 'method not allowed: ' + String(request.method) }
    if (typeof request.url !== 'string') return { ok: false, error: 'invalid url' }
    let url
    try { url = new URL(request.url) } catch { return { ok: false, error: 'invalid url' } }
    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) return { ok: false, error: 'only http/https urls are allowed' }
    const headers = Array.isArray(request.headers) ? request.headers : []
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
        return { ok: false, error: 'invalid headers' }
      }
    }
    if (request.bodyBase64 !== undefined && request.bodyBase64 !== null && typeof request.bodyBase64 !== 'string') {
      return { ok: false, error: 'invalid body encoding' }
    }
    return { ok: true, method, url: url.href, headers, bodyBase64: request.bodyBase64 ?? null }
  }

  function bytesToBase64(bytes) {
    let binary = ''
    const chunkSize = 0x8000
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    for (let offset = 0; offset < view.length; offset += chunkSize) {
      const chunk = view.subarray(offset, Math.min(view.length, offset + chunkSize))
      binary += String.fromCharCode.apply(null, chunk)
    }
    return btoa(binary)
  }

  function base64ToBytes(value) {
    if (typeof value !== 'string' || value === '') return new Uint8Array(0)
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  function buildOriginStripRule(extensionId) {
    return {
      id: ORIGIN_STRIP_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Sec-Fetch-Site', operation: 'remove' },
        ],
      },
      condition: {
        regexFilter: PUBLIC_HTTPS_FQDN_REGEX,
        isUrlFilterCaseSensitive: false,
        initiatorDomains: [extensionId],
        excludedRequestDomains: [...EXCLUDED_INTERNAL_DOMAINS],
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    }
  }

  function resolveSafeSameOriginRedirect(currentUrl, status, locationHeader) {
    if (status !== 307 && status !== 308) {
      return { ok: false, error: 'Refusing redirect status ' + String(status) + ': only same-origin 307/308 redirects are allowed' }
    }
    if (typeof locationHeader !== 'string' || locationHeader.trim() === '') {
      return { ok: false, error: 'Refusing redirect without a Location header' }
    }
    let current
    let next
    try {
      current = new URL(currentUrl)
      next = new URL(locationHeader.trim(), current)
    } catch {
      return { ok: false, error: 'Refusing redirect with an invalid URL' }
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      return { ok: false, error: 'Refusing non-http(s) redirect to ' + next.protocol }
    }
    if (next.origin !== current.origin) {
      return { ok: false, error: 'Refusing cross-origin redirect from ' + current.origin + ' to ' + next.origin }
    }
    return { ok: true, url: next.href }
  }

  global.DshMcpBridgeCore = Object.freeze({
    CHANNEL,
    PAGE_SOURCE,
    EXTENSION_SOURCE,
    ALLOWED_METHODS,
    ALLOWED_PROTOCOLS,
    ALLOWED_APP_ORIGINS,
    ORIGIN_STRIP_RULE_ID,
    PUBLIC_HTTPS_FQDN_REGEX,
    EXCLUDED_INTERNAL_DOMAINS,
    MAX_SAME_ORIGIN_REDIRECTS,
    buildOriginStripRule,
    resolveSafeSameOriginRedirect,
    isAllowedOrigin,
    isAllowedAppSender,
    validateRequest,
    bytesToBase64,
    base64ToBytes,
  })
})(typeof globalThis !== 'undefined' ? globalThis : self)
