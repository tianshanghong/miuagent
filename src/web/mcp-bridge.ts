/**
 * Page-side MCP transport bridge: performs the 80ms startup ping/pong handshake
 * with the optional companion MV3 extension before connectWorkerHost, then
 * relays Worker MCP fetch requests through that extension's no-CORS transport
 * with streaming and 204 handling. Direct transport stays in the Host Worker.
 */
import type { PageToWorkerFrame, WorkerToPageFrame } from '../shared/protocol.ts'

export const MCP_BRIDGE_READY_TIMEOUT_MS = 80
export const MCP_BRIDGE_MIN_ORIGIN_STRIP_VERSION = '0.1.2'
export const MCP_BRIDGE_CHANNEL = 'dsh-web-mcp-bridge'
export const MCP_BRIDGE_SOURCE_PAGE = 'dsh-web-page'
export const MCP_BRIDGE_SOURCE_EXTENSION = 'dsh-web-extension'

export const MCP_BRIDGE_PING = 'ping'
export const MCP_BRIDGE_PONG = 'pong'
export const MCP_BRIDGE_FETCH = 'fetch'
export const MCP_BRIDGE_ABORT = 'abort'
export const MCP_BRIDGE_HEAD = 'head'
export const MCP_BRIDGE_CHUNK = 'chunk'
export const MCP_BRIDGE_END = 'end'
export const MCP_BRIDGE_ERROR = 'error'

export type McpExtensionBridgeState = 'none' | 'outdated' | 'current'

/** Compare strict major.minor.patch versions without lexicographic pitfalls. */
export function isVersionAtLeast(actual: string | undefined, min: string): boolean {
  if (typeof actual !== 'string' || typeof min !== 'string') return false
  const parse = (value: string): [number, number, number] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(value.trim())
    if (match === null) return undefined
    const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
    if (parts.some(part => !Number.isSafeInteger(part))) return undefined
    return [parts[0] as number, parts[1] as number, parts[2] as number]
  }
  const left = parse(actual)
  const right = parse(min)
  if (left === undefined || right === undefined) return false
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return (left[index] as number) > (right[index] as number)
  }
  return true
}

export interface BridgeWindow {
  readonly location: { readonly origin: string }
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  postMessage(message: unknown, targetOrigin: string): void
}

export interface McpPageBridgeOptions {
  readonly window: BridgeWindow
  readonly postToWorker: (frame: PageToWorkerFrame) => void
  readonly readyTimeoutMs?: number
}

interface ActiveFetch {
  readonly method: string
  cleanup(): void
}

export class McpPageBridge {
  private readonly window: BridgeWindow
  private readonly postToWorker: (frame: PageToWorkerFrame) => void
  private readonly readyTimeoutMs: number
  private readonly active = new Map<number, ActiveFetch>()
  private extensionAvailable = false
  private detectedExtensionVersion: string | undefined
  private listenerAttached = false
  private disposed = false
  private nextPing = 0

  constructor(options: McpPageBridgeOptions) {
    this.window = options.window
    this.postToWorker = options.postToWorker
    this.readyTimeoutMs = options.readyTimeoutMs ?? MCP_BRIDGE_READY_TIMEOUT_MS
  }

  /** Whether the companion extension answered the startup ping/pong. */
  get hasExtension(): boolean {
    return this.extensionAvailable
  }

  /** Version reported by the companion extension pong, when present. */
  get extensionVersion(): string | undefined {
    return this.detectedExtensionVersion
  }

  /** Deterministic extension compatibility state for launch-card guidance. */
  get extensionState(): McpExtensionBridgeState {
    if (!this.extensionAvailable) return 'none'
    return isVersionAtLeast(this.detectedExtensionVersion, MCP_BRIDGE_MIN_ORIGIN_STRIP_VERSION) ? 'current' : 'outdated'
  }

  private attach(): void {
    if (this.listenerAttached) return
    this.listenerAttached = true
    this.window.addEventListener('message', this.onWindowMessage)
  }

  private detach(): void {
    if (!this.listenerAttached) return
    this.listenerAttached = false
    this.window.removeEventListener('message', this.onWindowMessage)
  }

  private postToExtension(message: Record<string, unknown>): void {
    this.window.postMessage({
      channel: MCP_BRIDGE_CHANNEL,
      source: MCP_BRIDGE_SOURCE_PAGE,
      ...message,
    }, this.window.location.origin)
  }

  private onWindowMessage = (event: MessageEvent): void => {
    if (this.disposed) return
    if (event.origin !== this.window.location.origin) return
    if (event.source !== undefined && event.source !== null && event.source !== (this.window as unknown)) return
    const data = event.data as Record<string, unknown> | null
    if (data === null || typeof data !== 'object') return
    if (data.channel !== MCP_BRIDGE_CHANNEL || data.source !== MCP_BRIDGE_SOURCE_EXTENSION) return
    const id = typeof data.id === 'number' ? data.id : -1
    const type = data.type
    if (type === MCP_BRIDGE_HEAD) {
      const active = this.active.get(id)
      if (active === undefined) return
      const status = typeof data.status === 'number' ? Math.trunc(data.status) : 500
      const statusText = typeof data.statusText === 'string' ? data.statusText : ''
      const rawHeaders = Array.isArray(data.headers) ? data.headers as unknown[] : []
      const headers: Array<[string, string]> = []
      for (const entry of rawHeaders) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          headers.push([entry[0], entry[1]])
        }
      }
      this.postToWorker({ t: 'dsh-web:mcp-fetch-head', id, status, statusText, headers })
      if (status === 204 || status === 205 || status === 304 || active.method === 'HEAD') {
        // HTTP 204/304 (and HEAD) responses cannot carry a body; finish now.
        this.active.delete(id)
        active.cleanup()
      }
      return
    }
    if (type === MCP_BRIDGE_CHUNK) {
      if (!this.active.has(id)) return
      if (typeof data.data === 'string') {
        this.postToWorker({ t: 'dsh-web:mcp-fetch-chunk', id, data: data.data })
      }
      return
    }
    if (type === MCP_BRIDGE_END) {
      const active = this.active.get(id)
      if (active === undefined) return
      this.active.delete(id)
      active.cleanup()
      this.postToWorker({ t: 'dsh-web:mcp-fetch-end', id })
      return
    }
    if (type === MCP_BRIDGE_ERROR) {
      const active = this.active.get(id)
      if (active === undefined) return
      this.active.delete(id)
      active.cleanup()
      const message = typeof data.message === 'string' ? data.message : 'MCP bridge request failed'
      this.postToWorker({ t: 'dsh-web:mcp-fetch-error', id, message })
    }
  }

  /**
   * Ping the extension content script and wait up to 80ms for a pong, then
   * inform the Host Worker that the bridge is ready. Must be awaited before
   * connectWorkerHost.
   */
  async initialize(): Promise<boolean> {
    this.attach()
    this.detectedExtensionVersion = undefined
    const pingId = `ping-${String(++this.nextPing)}`
    const pong = await new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.window.removeEventListener('message', onPong)
        resolve(value)
      }
      const onPong = (event: MessageEvent): void => {
        if (event.origin !== this.window.location.origin) return
        if (event.source !== undefined && event.source !== null && event.source !== (this.window as unknown)) return
        const data = event.data as Record<string, unknown> | null
        if (data === null || typeof data !== 'object') return
        if (data.channel !== MCP_BRIDGE_CHANNEL || data.source !== MCP_BRIDGE_SOURCE_EXTENSION) return
        if (data.type !== MCP_BRIDGE_PONG || data.id !== pingId) return
        this.detectedExtensionVersion = typeof data.version === 'string' ? data.version.trim() : undefined
        finish(true)
      }
      const timer = setTimeout(() => { finish(false) }, this.readyTimeoutMs)
      this.window.addEventListener('message', onPong)
      this.postToExtension({ type: MCP_BRIDGE_PING, id: pingId })
    })
    this.extensionAvailable = pong
    this.postToWorker({ t: 'dsh-web:mcp-bridge-ready', ready: true, extension: pong })
    return pong
  }

  handleWorkerFrame(frame: WorkerToPageFrame): void {
    if (this.disposed) return
    if (frame.t === 'dsh-web:mcp-fetch-start') {
      if (!this.extensionAvailable) return
      const active: ActiveFetch = {
        method: frame.method.toUpperCase(),
        cleanup: () => {},
      }
      this.active.set(frame.id, active)
      this.postToExtension({
        type: MCP_BRIDGE_FETCH,
        id: frame.id,
        url: frame.url,
        method: active.method,
        headers: frame.headers,
        body: frame.body,
        hasBody: frame.hasBody,
      })
      return
    }
    if (frame.t === 'dsh-web:mcp-fetch-abort') {
      const active = this.active.get(frame.id)
      if (active === undefined) return
      this.active.delete(frame.id)
      active.cleanup()
      if (this.extensionAvailable) this.postToExtension({ type: MCP_BRIDGE_ABORT, id: frame.id })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.detach()
    for (const [id, active] of this.active) {
      if (this.extensionAvailable) this.postToExtension({ type: MCP_BRIDGE_ABORT, id })
      active.cleanup()
    }
    this.active.clear()
  }
}
