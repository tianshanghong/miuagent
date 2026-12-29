/**
 * Page-side owner of the double-sandboxed Pyodide runtime.
 *
 * The hidden `sandbox="allow-scripts"` iframe hosts a classic blob Worker that
 * runs CPython 3.13 in Pyodide. The page only ever exchanges structured
 * messages through a private MessageChannel after validating the iframe
 * handshake (`event.source` and the opaque `'null'` origin). Assets are
 * requested from the Host Worker once, cached, and copied into each iframe
 * generation, so killing an infinite loop can destroy and recreate the iframe
 * without another HTTP request.
 */
import type {
  PageToWorkerFrame, PyodideAssetBundle, PyodideFsChange, PyodideSnapshotFile, WorkerToPageFrame,
} from '../shared/protocol.ts'
import { buildPyodideWorkerSource, PYODIDE_WASM_UNAVAILABLE_MESSAGE } from './pyodide-worker-source.ts'

export const PYODIDE_SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "worker-src blob:",
  "connect-src blob:",
].join('; ')

function safeInlineJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</gu, '\\u003c')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029')
}

/** Build the srcdoc document placed inside the hidden sandboxed iframe. */
export function buildSandboxSrcdoc(): string {
  const workerSource = buildPyodideWorkerSource()
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${PYODIDE_SANDBOX_CSP}">`,
    '</head><body><script>',
    `'use strict';(() => {`,
    `const WORKER_SOURCE = ${safeInlineJson(workerSource)};`,
    `const workerUrl = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));`,
    `const worker = new Worker(workerUrl);`,
    `let workerUrlRevoked = false;`,
    `const revokeWorkerUrl = () => { if (workerUrlRevoked) return; workerUrlRevoked = true; URL.revokeObjectURL(workerUrl); };`,
    `const channel = new MessageChannel();`,
    `channel.port1.onmessage = (event) => {`,
    `  const message = event.data;`,
    `  if (message === null || typeof message !== 'object') return;`,
    `  if (message.t === 'dsh-web:pyodide-init') {`,
    `    const assets = message.assets || {};`,
    `    const transfer = [assets.pyodideJs, assets.pyodideAsmJs, assets.pyodideAsmWasm, assets.pythonStdlibZip, assets.pyodideLockJson]`,
    `      .filter((value) => value instanceof ArrayBuffer);`,
    `    worker.postMessage(message, transfer);`,
    `    return;`,
    `  }`,
    `  if (message.t === 'dsh-web:pyodide-run') {`,
    `    worker.postMessage(message);`,
    `    return;`,
    `  }`,
    `  if (message.t === 'dsh-web:pyodide-wheels') {`,
    `    const wheels = message.wheels || {};`,
    `    const transfer = Object.keys(wheels).map((key) => wheels[key]).filter((value) => value instanceof ArrayBuffer);`,
    `    worker.postMessage(message, transfer);`,
    `    return;`,
    `  }`,
    `  if (message.t === 'dsh-web:pyodide-wheels-error') {`,
    `    worker.postMessage(message);`,
    `    return;`,
    `  }`,
    `};`,
    `worker.onmessage = (event) => { revokeWorkerUrl(); channel.port1.postMessage(event.data); };`,
    `worker.onerror = (event) => {`,
    `  revokeWorkerUrl();`,
    `  channel.port1.postMessage({ t: 'dsh-web:pyodide-error', message: event.message || 'Pyodide worker error' });`,
    `};`,
    `window.parent.postMessage({ t: 'dsh-web:pyodide-hello' }, '*', [channel.port2]);`,
    `})();`,
    '</script></body></html>',
  ].join('')
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
}

/** Build the hidden iframe markup with strict sandbox attributes and srcdoc CSP. */
export function buildSandboxIframeHtml(): string {
  const srcdoc = escapeHtmlAttribute(buildSandboxSrcdoc())
  return `<iframe sandbox="allow-scripts" aria-hidden="true" style="display:none" srcdoc="${srcdoc}"></iframe>`
}

interface CachedAssets {
  readonly pyodideJs: Uint8Array
  readonly pyodideAsmJs: Uint8Array
  readonly pyodideAsmWasm: Uint8Array
  readonly pythonStdlibZip: Uint8Array
  readonly pyodideLockJson: Uint8Array
}

const ASSET_KEYS = ['pyodideJs', 'pyodideAsmJs', 'pyodideAsmWasm', 'pythonStdlibZip', 'pyodideLockJson'] as const

function copyBundle(bundle: PyodideAssetBundle): CachedAssets {
  const copy = (buffer: ArrayBuffer): Uint8Array => new Uint8Array(buffer).slice()
  return {
    pyodideJs: copy(bundle.pyodideJs),
    pyodideAsmJs: copy(bundle.pyodideAsmJs),
    pyodideAsmWasm: copy(bundle.pyodideAsmWasm),
    pythonStdlibZip: copy(bundle.pythonStdlibZip),
    pyodideLockJson: copy(bundle.pyodideLockJson),
  }
}

export interface PyodideSandboxOptions {
  readonly postToWorker: (frame: PageToWorkerFrame) => void
  readonly document?: Document
  readonly window?: Window
  /** Timeout for iframe handshake + worker bootstrap (default 180s). */
  readonly bootTimeoutMs?: number
  /** Bounded byte LRU cap for resident wheel/font bytes (default 48 MiB). */
  readonly maxWheelCacheBytes?: number
}

interface SandboxGeneration {
  readonly iframe: HTMLIFrameElement
  readonly port: MessagePort
  readonly ready: Promise<void>
  readonly onMessage: Set<(message: Record<string, unknown>) => void>
  alive: boolean
}

interface ActiveRun {
  readonly runId: number
  readonly frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-exec' }>
  readonly cancelled: () => boolean
  abortDispatch?: () => void
}

export class PyodideSandbox {
  private readonly postToWorker: (frame: PageToWorkerFrame) => void
  private readonly document: Document
  private readonly window: Window
  private readonly bootTimeoutMs: number
  private readonly maxWheelCacheBytes: number
  private assets: CachedAssets | undefined
  private assetWaiters: Array<{ resolve: (assets: CachedAssets) => void; reject: (error: Error) => void }> = []
  private generation: SandboxGeneration | undefined
  private bootingIframe: HTMLIFrameElement | undefined
  private abortBoot: ((error: Error) => void) | undefined
  private queue: Promise<void> = Promise.resolve()
  private active: ActiveRun | undefined
  private readonly cancelledRuns = new Set<number>()
  private readonly cachedWheels = new Map<string, Uint8Array>()
  private wheelCacheBytes = 0
  private hostWheelReqSeq = 0
  private readonly pendingHostWheelReqs = new Map<number, {
    readonly generation: SandboxGeneration
    readonly iframeReqId: number
    readonly files: readonly string[]
    /** Snapshot of cache hits taken when the mixed request was issued. */
    readonly cached: ReadonlyMap<string, Uint8Array>
  }>()

  constructor(options: PyodideSandboxOptions) {
    this.postToWorker = options.postToWorker
    this.document = options.document ?? document
    this.window = options.window ?? window
    this.bootTimeoutMs = options.bootTimeoutMs ?? 180_000
    this.maxWheelCacheBytes = options.maxWheelCacheBytes ?? 48 * 1024 * 1024
  }

  handleWorkerFrame(frame: WorkerToPageFrame): void {
    switch (frame.t) {
      case 'dsh-web:pyodide-exec':
        this.enqueueExec(frame)
        return
      case 'dsh-web:pyodide-assets':
        this.receiveAssets(frame.assets)
        return
      case 'dsh-web:pyodide-wheels':
        this.receiveWheels(frame)
        return
      case 'dsh-web:pyodide-wheels-error':
        this.receiveWheelsError(frame)
        return
      case 'dsh-web:pyodide-kill':
        this.kill(frame.runId)
        return
      case 'dsh-web:pyodide-error':
        this.failAssetWaiters(new Error(frame.message))
        return
      default:
        return
    }
  }

  private failAssetWaiters(error: Error): void {
    if (this.assetWaiters.length === 0) return
    const waiters = this.assetWaiters
    this.assetWaiters = []
    for (const waiter of waiters) waiter.reject(error)
  }

  private receiveAssets(bundle: PyodideAssetBundle): void {
    if (this.assets === undefined) this.assets = copyBundle(bundle)
    if (this.assetWaiters.length === 0) return
    const assets = this.assets
    const waiters = this.assetWaiters
    this.assetWaiters = []
    for (const waiter of waiters) waiter.resolve(assets)
  }

  private getCachedWheel(file: string): Uint8Array | undefined {
    const hit = this.cachedWheels.get(file)
    if (hit === undefined) return undefined
    this.cachedWheels.delete(file)
    this.cachedWheels.set(file, hit)
    return hit
  }

  private cacheWheel(file: string, bytes: Uint8Array): void {
    const existing = this.cachedWheels.get(file)
    if (existing !== undefined) {
      this.cachedWheels.delete(file)
      this.wheelCacheBytes -= existing.byteLength
    }
    if (bytes.byteLength > this.maxWheelCacheBytes) return
    this.cachedWheels.set(file, bytes)
    this.wheelCacheBytes += bytes.byteLength
    while (this.wheelCacheBytes > this.maxWheelCacheBytes) {
      const oldest = this.cachedWheels.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = this.cachedWheels.get(oldest)
      this.cachedWheels.delete(oldest)
      this.wheelCacheBytes -= evicted?.byteLength ?? 0
    }
  }

  private postWheelBundle(
    generation: SandboxGeneration,
    reqId: number,
    files: readonly string[],
    supplied?: ReadonlyMap<string, Uint8Array>,
  ): void {
    if (!generation.alive) return
    const wheels: Record<string, ArrayBuffer> = {}
    for (const file of files) {
      const bytes = supplied?.get(file) ?? this.getCachedWheel(file)
      if (bytes === undefined) {
        generation.port.postMessage({
          t: 'dsh-web:pyodide-wheels-error',
          reqId,
          message: `Missing cached Pyodide wheel ${file}`,
        })
        return
      }
      wheels[file] = bytes.slice().buffer
    }
    const transfer = Object.values(wheels)
    generation.port.postMessage({ t: 'dsh-web:pyodide-wheels', reqId, wheels }, transfer)
  }

  private handleIframeWheelRequest(generation: SandboxGeneration, message: Record<string, unknown>): void {
    const reqId = typeof message.reqId === 'number' ? message.reqId : -1
    if (reqId < 0 || !Array.isArray(message.files) || message.files.some(file => typeof file !== 'string')) {
      generation.port.postMessage({
        t: 'dsh-web:pyodide-wheels-error',
        reqId,
        message: 'Invalid Pyodide wheel request',
      })
      return
    }
    const files = [...new Set(message.files as string[])]
    const cached = new Map<string, Uint8Array>()
    const missing: string[] = []
    for (const file of files) {
      const hit = this.getCachedWheel(file)
      if (hit !== undefined) cached.set(file, hit)
      else missing.push(file)
    }
    if (missing.length === 0) {
      this.postWheelBundle(generation, reqId, files, cached)
      return
    }
    this.hostWheelReqSeq += 1
    const hostReqId = this.hostWheelReqSeq
    // Snapshot already-cached hits so a late response from an older generation
    // that triggers LRU eviction while this request is in flight cannot make
    // the batch miss an item that was present when the request started.
    this.pendingHostWheelReqs.set(hostReqId, { generation, iframeReqId: reqId, files, cached })
    this.postToWorker({ t: 'dsh-web:pyodide-request-wheels', reqId: hostReqId, files: missing })
  }

  private receiveWheels(frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-wheels' }>): void {
    const incoming = new Map<string, Uint8Array>()
    if (typeof frame.wheels === 'object' && frame.wheels !== null) {
      for (const [file, buffer] of Object.entries(frame.wheels)) {
        if (buffer instanceof ArrayBuffer) incoming.set(file, new Uint8Array(buffer.slice(0)))
      }
    }
    const pending = this.pendingHostWheelReqs.get(frame.reqId)
    if (pending === undefined) {
      for (const [file, bytes] of incoming) this.cacheWheel(file, bytes)
      return
    }
    this.pendingHostWheelReqs.delete(frame.reqId)
    if (!pending.generation.alive) {
      for (const [file, bytes] of incoming) this.cacheWheel(file, bytes)
      return
    }
    // Deliver from the snapshot of cache hits plus this response's complete
    // bytes before LRU insertion/eviction, so neither an oversized batch nor a
    // late response from an older generation can evict a member of this batch.
    const supplied = new Map(pending.cached)
    for (const [file, bytes] of incoming) supplied.set(file, bytes)
    this.postWheelBundle(pending.generation, pending.iframeReqId, pending.files, supplied)
    for (const [file, bytes] of incoming) this.cacheWheel(file, bytes)
  }

  private receiveWheelsError(frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-wheels-error' }>): void {
    const pending = this.pendingHostWheelReqs.get(frame.reqId)
    if (pending === undefined) return
    this.pendingHostWheelReqs.delete(frame.reqId)
    if (!pending.generation.alive) return
    pending.generation.port.postMessage({
      t: 'dsh-web:pyodide-wheels-error',
      reqId: pending.iframeReqId,
      message: typeof frame.message === 'string' ? frame.message : 'Pyodide wheel request failed',
    })
  }

  private ensureAssets(): Promise<CachedAssets> {
    if (this.assets !== undefined) return Promise.resolve(this.assets)
    return new Promise<CachedAssets>((resolve, reject) => {
      this.assetWaiters.push({ resolve, reject })
      if (this.assetWaiters.length === 1) {
        this.postToWorker({ t: 'dsh-web:pyodide-request-assets' })
      }
    })
  }

  private destroyGeneration(): void {
    const generation = this.generation
    this.generation = undefined
    if (generation !== undefined) {
      generation.alive = false
      try { generation.port.close() } catch { /* already closed */ }
      generation.iframe.remove()
    }
    if (this.bootingIframe !== undefined) {
      this.bootingIframe.remove()
      this.bootingIframe = undefined
    }
    const abortBoot = this.abortBoot
    this.abortBoot = undefined
    abortBoot?.(new Error('Pyodide sandbox was killed'))
    const abortDispatch = this.active?.abortDispatch
    if (abortDispatch !== undefined) {
      this.active!.abortDispatch = undefined
      abortDispatch()
    }
  }

  private async createGeneration(assets: CachedAssets): Promise<SandboxGeneration> {
    const iframe = this.document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.style.display = 'none'
    iframe.srcdoc = buildSandboxSrcdoc()
    this.bootingIframe = iframe
    let rejectBoot!: (error: Error) => void
    const bootAborted = new Promise<never>((_resolve, reject) => { rejectBoot = reject })
    this.abortBoot = rejectBoot

    let cleanupHello: () => void = () => {}
    const hello = new Promise<MessagePort>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let listener: ((event: MessageEvent) => void) | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        if (listener !== undefined) this.window.removeEventListener('message', listener)
      }
      listener = (event: MessageEvent): void => {
        if (event.source !== iframe.contentWindow || event.origin !== 'null') return
        const data = event.data as { t?: unknown } | null
        if (data === null || typeof data !== 'object' || data.t !== 'dsh-web:pyodide-hello') return
        const port = event.ports[0]
        if (!(port instanceof MessagePort)) {
          cleanup()
          reject(new Error('Pyodide sandbox handshake omitted its private port'))
          return
        }
        cleanup()
        resolve(port)
      }
      timer = setTimeout(() => {
        cleanup()
        reject(new Error('Pyodide sandbox handshake timed out'))
      }, this.bootTimeoutMs)
      cleanupHello = cleanup
      this.window.addEventListener('message', listener)
    })

    ;(this.document.body ?? this.document.documentElement).appendChild(iframe)

    let port: MessagePort
    try {
      port = await Promise.race([hello, bootAborted])
    } catch (error) {
      iframe.remove()
      if (this.bootingIframe === iframe) this.bootingIframe = undefined
      if (this.abortBoot === rejectBoot) this.abortBoot = undefined
      throw error
    } finally {
      cleanupHello()
    }

    const listeners = new Set<(message: Record<string, unknown>) => void>()
    let cleanupReady: () => void = () => {}
    const ready = new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onReady: ((message: Record<string, unknown>) => void) | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        if (onReady !== undefined) listeners.delete(onReady)
      }
      onReady = (message: Record<string, unknown>): void => {
        if (message.t === 'dsh-web:pyodide-ready') {
          cleanup()
          resolve()
        } else if (message.t === 'dsh-web:pyodide-init-error' || message.t === 'dsh-web:pyodide-error') {
          cleanup()
          reject(new Error(typeof message.message === 'string' ? message.message : 'Pyodide initialization failed'))
        }
      }
      timer = setTimeout(() => {
        cleanup()
        reject(new Error('Pyodide sandbox initialization timed out'))
      }, this.bootTimeoutMs)
      cleanupReady = cleanup
      listeners.add(onReady)
    })
    const generation: SandboxGeneration = { iframe, port, ready, onMessage: listeners, alive: true }
    port.onmessage = (event: MessageEvent) => {
      const message = event.data as Record<string, unknown> | null
      if (message === null || typeof message !== 'object') return
      if (message.t === 'dsh-web:pyodide-request-wheels') {
        this.handleIframeWheelRequest(generation, message)
        return
      }
      for (const listener of [...listeners]) listener(message)
    }

    const clone = (key: typeof ASSET_KEYS[number]): ArrayBuffer => assets[key].slice().buffer
    const bundle: PyodideAssetBundle = {
      pyodideJs: clone('pyodideJs'),
      pyodideAsmJs: clone('pyodideAsmJs'),
      pyodideAsmWasm: clone('pyodideAsmWasm'),
      pythonStdlibZip: clone('pythonStdlibZip'),
      pyodideLockJson: clone('pyodideLockJson'),
    }
    const transfer = ASSET_KEYS.map(key => bundle[key])
    port.postMessage({ t: 'dsh-web:pyodide-init', assets: bundle }, transfer)

    try {
      await Promise.race([ready, bootAborted])
    } catch (error) {
      if (this.bootingIframe === iframe) this.bootingIframe = undefined
      if (this.abortBoot === rejectBoot) this.abortBoot = undefined
      if (generation.alive) {
        generation.alive = false
        try { port.close() } catch { /* already closed */ }
        iframe.remove()
      }
      throw error
    } finally {
      cleanupReady()
    }
    if (this.abortBoot === rejectBoot) this.abortBoot = undefined
    if (this.bootingIframe === iframe) this.bootingIframe = undefined
    if (!generation.alive) throw new Error('Pyodide sandbox was destroyed during initialization')
    this.generation = generation
    return generation
  }

  private async ensureGeneration(assets: CachedAssets): Promise<SandboxGeneration> {
    if (this.generation !== undefined && this.generation.alive) {
      await this.generation.ready
      return this.generation
    }
    const generation = await this.createGeneration(assets)
    this.generation = generation
    return generation
  }

  private enqueueExec(frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-exec' }>): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelledRuns.has(frame.runId)) {
        this.cancelledRuns.delete(frame.runId)
        return
      }
      try {
        await this.runExec(frame)
      } catch (error) {
        if (this.cancelledRuns.has(frame.runId)) {
          this.cancelledRuns.delete(frame.runId)
          return
        }
        this.postToWorker({
          t: 'dsh-web:pyodide-result',
          runId: frame.runId,
          exitCode: 1,
          stdout: '',
          stderr: `python3: ${error instanceof Error ? error.message : String(error)}\n`,
          changes: [],
          blockedPaths: [],
        })
      }
    })
  }

  private async runExec(frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-exec' }>): Promise<void> {
    const cancelled = (): boolean => this.cancelledRuns.has(frame.runId)
    this.active = { runId: frame.runId, frame, cancelled }
    try {
      if (typeof WebAssembly === 'undefined') throw new Error(PYODIDE_WASM_UNAVAILABLE_MESSAGE)
      const assets = await this.ensureAssets()
      if (cancelled()) return
      const generation = await this.ensureGeneration(assets)
      if (cancelled()) return
      const result = await this.dispatchRun(generation, frame, cancelled)
      if (result === undefined || cancelled()) return
      this.postToWorker({
        t: 'dsh-web:pyodide-result',
        runId: frame.runId,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        changes: result.changes,
        blockedPaths: result.blockedPaths,
      })
    } finally {
      if (this.active?.runId === frame.runId) this.active = undefined
      if (this.cancelledRuns.has(frame.runId)) this.cancelledRuns.delete(frame.runId)
    }
  }

  private dispatchRun(
    generation: SandboxGeneration,
    frame: Extract<WorkerToPageFrame, { t: 'dsh-web:pyodide-exec' }>,
    cancelled: () => boolean,
  ): Promise<{
    exitCode: number
    stdout: string
    stderr: string
    changes: PyodideFsChange[]
    blockedPaths: string[]
  } | undefined> {
    return new Promise((resolve, reject) => {
      if (cancelled() || !generation.alive) {
        resolve(undefined)
        return
      }
      const onDone = (message: Record<string, unknown>): void => {
        if (message.t === 'dsh-web:pyodide-error') {
          generation.onMessage.delete(onDone)
          reject(new Error(typeof message.message === 'string' ? message.message : 'Pyodide execution failed'))
          return
        }
        if (message.t !== 'dsh-web:pyodide-done' || message.id !== frame.runId) return
        generation.onMessage.delete(onDone)
        resolve({
          exitCode: typeof message.exitCode === 'number' ? message.exitCode : 1,
          stdout: typeof message.stdout === 'string' ? message.stdout : '',
          stderr: typeof message.stderr === 'string' ? message.stderr : '',
          changes: Array.isArray(message.changes) ? message.changes as PyodideFsChange[] : [],
          blockedPaths: Array.isArray(message.blockedPaths) ? message.blockedPaths as string[] : [],
        })
      }
      generation.onMessage.add(onDone)
      this.active!.abortDispatch = () => {
        generation.onMessage.delete(onDone)
        resolve(undefined)
      }
      const snapshot: readonly PyodideSnapshotFile[] = frame.snapshot
      generation.port.postMessage({
        t: 'dsh-web:pyodide-run',
        id: frame.runId,
        argv: frame.argv,
        cwd: frame.cwd,
        env: frame.env,
        stdin: frame.stdin,
        snapshot,
        writableRoots: frame.writableRoots,
      })
    })
  }

  private kill(runId: number): void {
    this.cancelledRuns.add(runId)
    if (this.active?.runId === runId) {
      // Destroying the iframe terminates the nested worker immediately, even
      // when Python is stuck in a synchronous infinite loop.
      this.destroyGeneration()
    }
  }
}
