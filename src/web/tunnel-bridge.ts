/**
 * Main-thread bridge for dsh client code that bypasses the Worker tunnel and
 * uses raw `window.fetch` / `<a download>` for session export routes.
 */
export interface TunnelLike {
  fetch(input: URL | string, init?: RequestInit): Promise<Response>
}

export interface BridgeWindow {
  readonly location: { readonly href: string; readonly origin: string }
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface BridgeAnchor {
  href: string
  style: { display?: string }
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  click(): void
  remove(): void
}

export interface BridgeDocument {
  createElement(tagName: 'a'): BridgeAnchor
  body: { appendChild(node: BridgeAnchor): void } | null
}

export interface ObjectUrlApi {
  createObjectURL(blob: Blob): string
  revokeObjectURL(url: string): void
}

export interface TunnelBridgeEnv {
  readonly window: BridgeWindow
  readonly document: BridgeDocument
  readonly anchorPrototype: BridgeAnchor
  readonly urlApi?: ObjectUrlApi
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
}

export const TUNNEL_BRIDGED_PATHS: ReadonlySet<string> = new Set([
  '/api/session.export',
  '/api/session.markdown',
  '/api/present.host',
  '/api/present.open',
  '/api/changes.summary',
  '/api/changes.diff',
  '/api/changes.open',
])

/** Strip a trailing-slash `/app/` prefix from bridged API and desktop-probe paths. */
export function normalizeBridgePathname(pathname: string): string {
  if (pathname.startsWith('/app/api/') || pathname.startsWith('/app/open-in-app/')) {
    return pathname.slice(4)
  }
  return pathname
}

function resolveBridgeUrl(input: RequestInfo | URL, baseHref: string): URL | undefined {
  let raw: string
  if (typeof input === 'string') raw = input
  else if (input instanceof URL) raw = input.href
  else if (typeof Request !== 'undefined' && input instanceof Request) raw = input.url
  else raw = String(input)
  try {
    return new URL(raw, baseHref)
  } catch {
    return undefined
  }
}

/** Resolve an intercepted API URL; undefined means pass through to native fetch. */
export function tunnelApiTarget(
  input: RequestInfo | URL,
  baseHref: string,
  origin: string,
): URL | undefined {
  const url = resolveBridgeUrl(input, baseHref)
  if (url === undefined || url.origin !== origin) return undefined
  const normalized = normalizeBridgePathname(url.pathname)
  if (!TUNNEL_BRIDGED_PATHS.has(normalized)) return undefined
  return new URL(`${normalized}${url.search}`, origin)
}

/** Install the `window.fetch` and `<a download>` bridges for session export routes. */
export function installTunnelBridge(tunnel: TunnelLike, env: TunnelBridgeEnv): void {
  const { window: win, document: doc, anchorPrototype } = env
  const nativeFetch = win.fetch.bind(win)
  const urlApi = env.urlApi ?? {
    createObjectURL: (blob: Blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url: string) => { URL.revokeObjectURL(url) },
  }
  const schedule = env.schedule ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))

  win.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const resolved = resolveBridgeUrl(input, win.location.href)
    if (resolved !== undefined && resolved.origin === win.location.origin
      && normalizeBridgePathname(resolved.pathname) === '/open-in-app/apps') {
      const method = (init?.method ?? (
        typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET'
      )).toUpperCase()
      if (method === 'GET') {
        return new Response(JSON.stringify({ apps: [] }), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      }
    }
    const target = tunnelApiTarget(input, win.location.href, win.location.origin)
    if (target === undefined) return await nativeFetch(input, init)
    let initLike: RequestInit | undefined = init
    if (typeof Request !== 'undefined' && input instanceof Request) {
      initLike = { method: input.method, headers: input.headers, signal: input.signal, ...(init ?? {}) }
    }
    return await tunnel.fetch(target.href, initLike)
  }) as BridgeWindow['fetch']

  const nativeClick = anchorPrototype.click
  anchorPrototype.click = function click(this: BridgeAnchor): void {
    if (this.hasAttribute('download')) {
      const rawHref = this.getAttribute('href') ?? this.href
      let url: URL | undefined
      try {
        url = new URL(rawHref, win.location.href)
      } catch {
        url = undefined
      }
      if (url !== undefined && url.origin === win.location.origin
        && normalizeBridgePathname(url.pathname) === '/api/session.export') {
        const href = `${url.origin}/api/session.export${url.search}`
        const downloadName = this.getAttribute('download') ?? ''
        void (async () => {
          try {
            const response = await tunnel.fetch(href, { method: 'GET' })
            if (!response.ok) {
              console.error(`dsh-web: session export failed with HTTP ${response.status}`)
              return
            }
            const blob = await response.blob()
            const objectUrl = urlApi.createObjectURL(blob)
            const temp = doc.createElement('a')
            temp.href = objectUrl
            temp.setAttribute('download', downloadName)
            temp.style.display = 'none'
            doc.body?.appendChild(temp)
            try {
              nativeClick.call(temp)
            } finally {
              temp.remove()
            }
            schedule(() => { urlApi.revokeObjectURL(objectUrl) }, 60_000)
          } catch (error) {
            console.error('dsh-web: session export failed', error)
          }
        })()
        return
      }
    }
    nativeClick.call(this)
  }
}
