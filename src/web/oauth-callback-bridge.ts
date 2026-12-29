/**
 * Main-thread BroadcastChannel relay for the stateless OAuth callback page.
 * The callback page scrubs its one-time query string and forwards only the
 * path + scrubbed query to an active app tab; this bridge asks the Worker
 * tunnel to handle the callback and replies with status only (no tokens or HTML).
 */
export const OAUTH_CALLBACK_CHANNEL = 'miuagent:mcp-oauth-callback'

export interface OAuthCallbackBridgeChannel {
  postMessage(message: unknown): void
  close?(): void
  addEventListener?(type: 'message', listener: (event: { readonly data?: unknown }) => void): void
  removeEventListener?(type: 'message', listener: (event: { readonly data?: unknown }) => void): void
  onmessage?: ((event: { readonly data?: unknown }) => void) | null
}

export interface OAuthCallbackBridgeTunnel {
  fetch(input: URL | string, init?: RequestInit): Promise<Response>
}

export interface OAuthCallbackBridgeEnv {
  readonly origin: string
  readonly createChannel?: (name: string) => OAuthCallbackBridgeChannel | undefined
}

export function isValidOAuthCallbackPath(path: string): boolean {
  return /^\/mcp\/oauth\/callback\/[A-Za-z0-9_-]{1,128}$/u.test(path)
}

export function installOAuthCallbackBridge(
  tunnel: OAuthCallbackBridgeTunnel,
  env: OAuthCallbackBridgeEnv,
): () => void {
  const createChannel = env.createChannel ?? ((name: string): OAuthCallbackBridgeChannel | undefined => {
    if (typeof BroadcastChannel !== 'function') return undefined
    return new BroadcastChannel(name) as unknown as OAuthCallbackBridgeChannel
  })
  const channel = createChannel(OAUTH_CALLBACK_CHANNEL)
  if (channel === undefined) return () => {}
  const origin = env.origin.replace(/\/+$/u, '')
  let disposed = false

  const onMessage = (event: { readonly data?: unknown }): void => {
    void (async () => {
      if (disposed) return
      const data = event.data
      if (data === null || typeof data !== 'object') return
      const frame = data as Record<string, unknown>
      if (frame.type !== 'callback-request') return
      const id = frame.id
      const path = frame.path
      const search = frame.search
      if (typeof id !== 'string' || id.length === 0 || id.length > 128) return
      if (typeof path !== 'string' || !isValidOAuthCallbackPath(path)) return
      if (typeof search !== 'string' || (search !== '' && !search.startsWith('?')) || search.length > 8192) return
      let response: Response | undefined
      try {
        response = await tunnel.fetch(`${origin}${path}${search}`, { method: 'GET', cache: 'no-store' })
      } catch {
        response = undefined
      }
      if (disposed) return
      const status = response === undefined ? 500 : response.status
      const ok = response !== undefined && response.ok
      try {
        channel.postMessage({ type: 'callback-response', id, ok, status })
      } catch {
        // Channel may have been closed while the tunnel fetch was in flight.
      }
    })()
  }

  if (typeof channel.addEventListener === 'function') {
    channel.addEventListener('message', onMessage)
  } else {
    channel.onmessage = onMessage
  }

  return () => {
    if (disposed) return
    disposed = true
    if (typeof channel.removeEventListener === 'function') {
      channel.removeEventListener('message', onMessage)
    } else if (channel.onmessage === onMessage) {
      channel.onmessage = null
    }
    try { channel.close?.() } catch { /* already closed */ }
  }
}
