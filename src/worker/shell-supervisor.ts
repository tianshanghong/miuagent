/**
 * Host Worker `node:child_process` implementation for dsh-web: runs each
 * command in a dedicated shell-child Worker (`dsh-web:shell-start`) that has
 * python/python3 registered, parses landlock-run grants into the authoritative
 * Pyodide policy, and routes child `py-exec` frames to the Host `runPython`
 * bridge. SIGTERM/SIGKILL abort the active Python task synchronously (the Host
 * bridge turns that abort into `dsh-web:pyodide-kill`).
 */
import { Buffer } from 'buffer'
import { EventEmitter } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/events.ts'
import { notImplementedFail } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/notImplementedFail.ts'
import { registerProcess, releaseProcess, signalProcess } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/process-table.ts'
import { filesystemError, hostFileSystem } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { parseLandlockArguments } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/process/landlock.ts'
import { virtualExecutable, type VirtualExecutableExit } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/process/virtual-executables.ts'
import type { ShellFileSystem } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/types.ts'
import { DSH_ROOT } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/paths.ts'
import { requireActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import type { PyodideFsChange } from '../shared/protocol.ts'
import {
  isReadablePath, isWritablePath, normalizeTmpVfsPath, resolvePyodideGrants, resolvePosixPath, type PyodidePolicy,
} from './pyodide-host.ts'
import type { DshWebShellStartFrame, PyExecFrame, PyReplyFrame } from './shell-child.ts'
import { runVirtualRipgrep, type VirtualRgVfs } from './virtual-rg.ts'
import { isCredentialsPath, isPlatformConfigPath } from './opfs.ts'
import { BROWSER_SHELL_COMMANDS } from './browser-shell-commands.ts'
export { BROWSER_SHELL_COMMANDS } from './browser-shell-commands.ts'
import type { FilesystemRpcOperation } from './just-bash-fs.ts'

const MODULE = 'node:child_process'

export interface PythonExecRequest {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdin: string
  readonly policy: PyodidePolicy
  readonly signal: AbortSignal
}

export interface PythonExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly changes: readonly PyodideFsChange[]
  readonly blockedPaths: readonly string[]
}

export type RunPython = (request: PythonExecRequest) => Promise<PythonExecResult>

export interface PdfExecRequest {
  readonly op: 'info' | 'render'
  readonly pdf: Uint8Array
  readonly dpi?: number
  readonly firstPage?: number
  readonly lastPage?: number
  readonly useCropBox?: boolean
  readonly signal: AbortSignal
}

export interface PdfExecResult {
  readonly ok: boolean
  readonly pageCount?: number
  readonly pngs?: readonly Uint8Array[]
  readonly invalidDocument?: boolean
  readonly error?: string
}

export type RunPdf = (request: PdfExecRequest) => Promise<PdfExecResult>

export interface WorkerLike {
  postMessage(message: unknown): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  terminate(): void
}

export interface ChildProcessModuleOptions {
  readonly runPython: RunPython
  readonly runPdf?: RunPdf
  /** Test seam: supply a fake Worker implementation instead of spawning this bundle. */
  readonly createWorker?: (url: string, options: { type: 'module' }) => WorkerLike
  /** Acquire/release an active shell-child Worker guard for each spawned command. */
  readonly beginBusy?: () => () => void
}

type StdioSetting = 'pipe' | 'ignore' | 'inherit'
type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void

export interface WorkerSpawnOptions {
  cwd?: string | undefined
  env?: Record<string, string | undefined> | undefined
  stdio?: StdioSetting | readonly StdioSetting[] | undefined
  detached?: boolean | undefined
}

function baseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

/** Parse a spawn invocation into the authoritative Pyodide policy. */
export function parseLandlockPolicy(program: string, args: readonly string[], cwd: string): PyodidePolicy {
  if (baseName(program) !== 'landlock-run') return { mode: 'danger-full-access', cwd }
  try {
    const invocation = parseLandlockArguments(args)
    if (invocation.kind === 'run') {
      return { mode: 'landlock', cwd, readOnly: [...invocation.readOnly], readWrite: [...invocation.readWrite] }
    }
  } catch {
    // Parsing failure is fail-closed: no readable or writable grants survive.
    return { mode: 'landlock', cwd, readOnly: [], readWrite: [] }
  }
  return { mode: 'landlock', cwd, readOnly: [], readWrite: [] }
}

type PendingReadableItem = { readonly text: string } | { readonly bytes: Uint8Array }

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'The operation was aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

export class WorkerReadable extends EventEmitter {
  private isDestroyed = false
  private isEnded = false
  private encoding: string | undefined
  private readonly pending: PendingReadableItem[] = []
  private readonly waiters: Array<(result: IteratorResult<string | Buffer>) => void> = []

  get readableEnded(): boolean { return this.isEnded }
  get destroyed(): boolean { return this.isDestroyed }

  setEncoding(encoding?: string): this {
    this.encoding = typeof encoding === 'string' ? encoding.toLowerCase() : undefined
    return this
  }

  pause(): this { return this }
  resume(): this { return this }

  private textEncoding(): boolean {
    return this.encoding === 'utf8' || this.encoding === 'utf-8'
  }

  private formatItem(item: PendingReadableItem): string | Buffer {
    if ('bytes' in item) {
      return this.textEncoding() ? Buffer.from(item.bytes).toString('utf8') : Buffer.from(item.bytes)
    }
    return this.textEncoding() ? item.text : Buffer.from(item.text, 'utf8')
  }

  private deliverWaiters(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift() as (result: IteratorResult<string | Buffer>) => void
      if (this.pending.length > 0) {
        waiter({ value: this.formatItem(this.pending.shift() as PendingReadableItem), done: false })
        continue
      }
      if (this.isDestroyed || this.isEnded) {
        waiter({ value: undefined, done: true })
        continue
      }
      this.waiters.unshift(waiter)
      break
    }
  }

  private enqueue(item: PendingReadableItem): void {
    if (this.isDestroyed || this.isEnded) return
    if (this.listenerCount('data') > 0 && this.waiters.length === 0) {
      this.emit('data', this.formatItem(item))
      return
    }
    this.pending.push(item)
    if (this.listenerCount('data') > 0) this.emit('data', this.formatItem(item))
    this.deliverWaiters()
  }

  push(text: string): void {
    if (text === '') return
    this.enqueue({ text })
  }

  pushBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return
    this.enqueue({ bytes: bytes.slice() })
  }

  finish(): void {
    if (this.isDestroyed || this.isEnded) return
    this.isEnded = true
    this.deliverWaiters()
    this.emit('end')
  }

  destroy(): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.isEnded = true
    this.pending.length = 0
    this.deliverWaiters()
    this.emit('close')
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<string | Buffer> {
    const self = this
    return {
      next(): Promise<IteratorResult<string | Buffer>> {
        if (self.pending.length > 0) {
          return Promise.resolve({ value: self.formatItem(self.pending.shift() as PendingReadableItem), done: false })
        }
        if (self.isDestroyed || self.isEnded) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => { self.waiters.push(resolve) })
      },
      return(): Promise<IteratorResult<string | Buffer>> {
        self.destroy()
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator](): AsyncIterableIterator<string | Buffer> {
        return this
      },
    }
  }
}

export class WorkerWritable extends EventEmitter {
  private readonly chunks: Uint8Array[] = []
  private ended = false
  private destroyed = false

  write(chunk: string | Uint8Array): boolean {
    if (this.destroyed) return false
    const bytes = typeof chunk === 'string'
      ? new TextEncoder().encode(chunk)
      : chunk.slice()
    this.chunks.push(bytes)
    return true
  }

  end(chunk?: string | Uint8Array): void {
    if (chunk !== undefined) this.write(chunk)
    if (this.ended) return
    this.ended = true
    this.emit('finish')
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }

  private merged(): Uint8Array {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }

  contents(): string {
    return new TextDecoder().decode(this.merged())
  }

  readBytes(signal?: AbortSignal): Promise<Uint8Array> {
    if (this.ended || this.destroyed) return Promise.resolve(this.merged())
    if (signal?.aborted === true) return Promise.reject(abortReason(signal))
    return new Promise<Uint8Array>((resolvePromise, rejectPromise) => {
      const cleanup = (): void => {
        this.off('finish', onDone)
        this.off('close', onDone)
        signal?.removeEventListener('abort', onAbort)
      }
      const onDone = (): void => {
        cleanup()
        resolvePromise(this.merged())
      }
      const onAbort = (): void => {
        cleanup()
        rejectPromise(abortReason(signal as AbortSignal))
      }
      this.once('finish', onDone)
      this.once('close', onDone)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

export class WorkerChildProcess extends EventEmitter {
  readonly pid: number
  readonly stdin: WorkerWritable | null
  readonly stdout: WorkerReadable | null
  readonly stderr: WorkerReadable | null
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  constructor(pid: number, stdio: readonly StdioSetting[]) {
    super()
    this.pid = pid
    this.stdin = stdio[0] === 'pipe' ? new WorkerWritable() : null
    this.stdout = stdio[1] === 'pipe' ? new WorkerReadable() : null
    this.stderr = stdio[2] === 'pipe' ? new WorkerReadable() : null
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    return signalProcess(this.pid, signal)
  }
}

function stdioOf(option: WorkerSpawnOptions['stdio']): StdioSetting[] {
  if (typeof option === 'string') return [option, option, option]
  if (option === undefined) return ['pipe', 'pipe', 'pipe']
  return [option[0] ?? 'pipe', option[1] ?? 'pipe', option[2] ?? 'pipe']
}

function environmentOf(option: WorkerSpawnOptions['env']): Record<string, string> {
  const inherited = (globalThis as { process?: { env?: Record<string, string> } }).process?.env ?? {}
  const source = option ?? inherited
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined) as [string, string][])
}

function spawnEnoent(program: string): NodeJS.ErrnoException {
  const error = new Error(`spawn ${program} ENOENT`) as NodeJS.ErrnoException
  error.code = 'ENOENT'
  error.errno = -2
  error.path = program
  error.syscall = `spawn ${program}`
  return error
}

/** Take the direct-script fast path only for an exact `bash/sh -c SCRIPT` argv. */
export function shellScriptOf(argv: readonly string[]): string | undefined {
  if (argv.length !== 3) return undefined
  const [program, flag, script] = argv
  if (program === undefined || script === undefined) return undefined
  const name = baseName(program)
  if ((name !== 'bash' && name !== 'sh') || flag !== '-c') return undefined
  return script
}

function isKnownBrowserShellCommand(command: string): boolean {
  return BROWSER_SHELL_COMMANDS.has(command) || command === 'python' || command === 'python3' || command === 'uname'
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

function parsePdfInfoArgs(args: readonly string[]): { ok: true } | { ok: false; error: string } {
  if (args.length !== 1 || args[0] !== '-') return { ok: false, error: 'invalid arguments' }
  return { ok: true }
}

interface PdfToPpmOptions {
  readonly dpi?: number
  readonly firstPage?: number
  readonly lastPage?: number
  readonly useCropBox?: boolean
}

function parsePdfToPpmArgs(args: readonly string[]): { ok: true; options: PdfToPpmOptions } | { ok: false; error: string } {
  let hasPng = false
  let hasDash = false
  let useCropBox = false
  let dpi: number | undefined
  let firstPage: number | undefined
  let lastPage: number | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string
    if (arg === '-png') { hasPng = true; continue }
    if (arg === '-cropbox') { useCropBox = true; continue }
    if (arg === '-r' || arg === '-f' || arg === '-l') {
      const value = positiveInt(args[++index])
      if (value === undefined) return { ok: false, error: `invalid value for ${arg}` }
      if (arg === '-r') dpi = value
      else if (arg === '-f') firstPage = value
      else lastPage = value
      continue
    }
    if (arg === '-') {
      if (hasDash || index !== args.length - 1) return { ok: false, error: 'unexpected input argument' }
      hasDash = true
      continue
    }
    return { ok: false, error: `unknown option ${arg}` }
  }
  if (!hasPng || !hasDash) return { ok: false, error: 'requires -png and -' }
  if (firstPage !== undefined && lastPage !== undefined && firstPage > lastPage) {
    return { ok: false, error: 'first page exceeds last page' }
  }
  return {
    ok: true,
    options: {
      ...(dpi === undefined ? {} : { dpi }),
      ...(firstPage === undefined ? {} : { firstPage }),
      ...(lastPage === undefined ? {} : { lastPage }),
      ...(useCropBox ? { useCropBox: true } : {}),
    },
  }
}

type RawShellFs = ReturnType<typeof requireActiveVfs> & {
  whenReadable?(path: string): Promise<void> | undefined
  appendFileSync?(path: string, data: Uint8Array | string): void
}

const encoder = new TextEncoder()

function normalizeRawPath(rawPath: string): string {
  return normalizeTmpVfsPath(resolvePosixPath(rawPath, '/'))
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value.slice()
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
  }
  return new Uint8Array(0)
}

function assertRawPolicy(policy: PyodidePolicy, path: string, mode: 'read' | 'write'): void {
  if (mode === 'write' && (isCredentialsPath(path) || isPlatformConfigPath(path))) {
    throw filesystemError('EACCES', 'write', path)
  }
  if (path === '/dev/null') return
  if (policy.mode !== 'landlock') return
  const grants = resolvePyodideGrants(policy)
  const allowed = mode === 'read'
    ? isReadablePath(path, grants.readable)
    : isWritablePath(path, grants.writable)
  if (!allowed) throw filesystemError('EACCES', mode, path)
}

function assertNotDevNull(path: string, syscall: string, rawPath: string): void {
  if (path === '/dev/null') throw filesystemError('EACCES', syscall, rawPath)
}

async function readRawBytes(policy: PyodidePolicy, rawPath: string): Promise<Uint8Array> {
  const path = normalizeRawPath(rawPath)
  if (path === '/dev/null') return new Uint8Array(0)
  assertRawPolicy(policy, path, 'read')
  const vfs = requireActiveVfs() as unknown as RawShellFs
  if (!vfs.existsSync(path)) throw filesystemError('ENOENT', 'read', path)
  if (vfs.statSync(path).isDirectory()) throw filesystemError('EISDIR', 'read', path)
  await vfs.whenReadable?.(path)
  const data = vfs.readFileSync(path)
  const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)
  return bytes.slice()
}

async function writeRawBytes(policy: PyodidePolicy, rawPath: string, value: unknown, append = false): Promise<void> {
  const path = normalizeRawPath(rawPath)
  if (path === '/dev/null') return
  assertRawPolicy(policy, path, 'write')
  const vfs = requireActiveVfs() as unknown as RawShellFs
  if (vfs.existsSync(path) && vfs.statSync(path).isDirectory()) throw filesystemError('EISDIR', 'write', path)
  const parent = path.lastIndexOf('/') <= 0 ? '/' : path.slice(0, path.lastIndexOf('/'))
  if (parent !== '/' && !vfs.existsSync(parent)) throw filesystemError('ENOENT', 'write', path)
  const bytes = toUint8Array(value)
  if (append) {
    if (typeof vfs.appendFileSync === 'function') vfs.appendFileSync(path, bytes)
    else {
      const existing = vfs.existsSync(path) ? vfs.readFileSync(path) : undefined
      const previous = existing === undefined
        ? new Uint8Array(0)
        : typeof existing === 'string' ? encoder.encode(existing) : new Uint8Array(existing)
      const merged = new Uint8Array(previous.length + bytes.length)
      merged.set(previous, 0)
      merged.set(bytes, previous.length)
      vfs.writeFileSync(path, merged)
    }
  } else {
    vfs.writeFileSync(path, bytes)
  }
}

/**
 * Serve one of the eight binary shell filesystem RPC primitives with
 * authoritative Landlock checks and virtual `/dev/null` handling.
 */
export async function serveFilesystemCall(
  fs: ShellFileSystem,
  policy: PyodidePolicy,
  op: FilesystemRpcOperation | string,
  args: readonly unknown[],
): Promise<unknown> {
  switch (op) {
    case 'stat': {
      const rawPath = String(args[0] ?? '')
      const path = normalizeRawPath(rawPath)
      if (path === '/dev/null') return { directory: false, size: 0, mtimeMs: 0, mode: 0o666 }
      assertRawPolicy(policy, path, 'read')
      const stats = await fs.stat(path)
      if (stats === undefined) throw filesystemError('ENOENT', 'stat', rawPath)
      let mode: number | undefined
      try {
        const vfs = requireActiveVfs()
        if (vfs.existsSync(path)) {
          const vfsStats = vfs.statSync(path) as unknown as { mode?: number }
          if (typeof vfsStats.mode === 'number') mode = vfsStats.mode & 0o777
        }
      } catch {
        mode = undefined
      }
      return { ...stats, mode: mode ?? (stats.directory ? 0o755 : 0o644) }
    }
    case 'list': {
      const rawPath = String(args[0] ?? '')
      const path = normalizeRawPath(rawPath)
      assertNotDevNull(path, 'scandir', rawPath)
      assertRawPolicy(policy, path, 'read')
      return await fs.list(path)
    }
    case 'readBytes':
      return await readRawBytes(policy, String(args[0] ?? ''))
    case 'writeBytes':
      await writeRawBytes(policy, String(args[0] ?? ''), args[1], args[2] === true)
      return undefined
    case 'mkdir': {
      const rawPath = String(args[0] ?? '')
      const path = normalizeRawPath(rawPath)
      if (path === '/dev/null') throw filesystemError('EEXIST', 'mkdir', rawPath)
      assertRawPolicy(policy, path, 'write')
      await fs.mkdir(path, args[1] === true)
      return undefined
    }
    case 'remove': {
      const rawPath = String(args[0] ?? '')
      const path = normalizeRawPath(rawPath)
      assertNotDevNull(path, 'rm', rawPath)
      assertRawPolicy(policy, path, 'write')
      const options = (args[1] ?? {}) as { recursive?: boolean; force?: boolean }
      await fs.remove(path, { recursive: options.recursive === true, force: options.force === true })
      return undefined
    }
    case 'rename': {
      const rawFrom = String(args[0] ?? '')
      const rawTo = String(args[1] ?? '')
      const from = normalizeRawPath(rawFrom)
      const to = normalizeRawPath(rawTo)
      assertNotDevNull(from, 'rename', rawFrom)
      assertNotDevNull(to, 'rename', rawTo)
      assertRawPolicy(policy, from, 'write')
      assertRawPolicy(policy, to, 'write')
      await fs.rename(from, to)
      return undefined
    }
    case 'chmod': {
      const rawPath = String(args[0] ?? '')
      const path = normalizeRawPath(rawPath)
      if (path === '/dev/null') return undefined
      assertRawPolicy(policy, path, 'write')
      const vfs = requireActiveVfs() as unknown as RawShellFs
      if (!vfs.existsSync(path)) throw filesystemError('ENOENT', 'chmod', rawPath)
      vfs.chmodSync(path, Number(args[1]) & 0o777)
      return undefined
    }
    default:
      throw new Error(`dsh-web shell: unknown filesystem op ${String(op)}`)
  }
}

export interface ShellWorkerOutcome {
  readonly exitCode: number
  readonly env?: Record<string, string>
}

export interface ShellWorkerExecution {
  readonly done: Promise<ShellWorkerOutcome>
  interrupt(): void
  destroy(): void
}

export interface ExecuteShellWorkerOptions {
  readonly argv: readonly string[]
  readonly script?: string | undefined
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdin: string
  readonly policy: PyodidePolicy
  readonly runPython: RunPython
  readonly filesystem?: ShellFileSystem
  readonly beginBusy?: () => () => void
  readonly createWorker?: (url: string, options: { type: 'module' }) => WorkerLike
  readonly returnEnv?: boolean
  readonly onOutput?: (stream: 'stdout' | 'stderr', text: string) => void
}

function normalizeOutcomeEnv(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const env: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '?' || typeof entry !== 'string') continue
    env[key] = entry
  }
  return env
}

/** Execute one command in a dedicated shell-child Worker, sharing the Host RPC bridges. */
export function executeShellWorker(options: ExecuteShellWorkerOptions): ShellWorkerExecution {
  let resolveDone!: (outcome: ShellWorkerOutcome) => void
  const done = new Promise<ShellWorkerOutcome>((resolvePromise) => { resolveDone = resolvePromise })
  let settled = false
  let releaseSpawnBusy: (() => void) | undefined
  const releaseBusy = (): void => {
    const release = releaseSpawnBusy
    releaseSpawnBusy = undefined
    release?.()
  }

  const worker = options.createWorker !== undefined
    ? options.createWorker((globalThis as { location?: { href?: string } }).location?.href ?? '', { type: 'module' })
    : new Worker(new URL('./shell-child-worker.ts', import.meta.url), { type: 'module' })
  releaseSpawnBusy = options.beginBusy?.()
  const stop = new AbortController()
  const fs = options.filesystem ?? hostFileSystem()

  const finish = (outcome: ShellWorkerOutcome): void => {
    if (settled) return
    settled = true
    releaseBusy()
    try { worker.terminate() } catch { /* already terminated */ }
    resolveDone(outcome)
  }

  worker.addEventListener('message', (event: unknown) => {
    const frame = (event as { data?: Record<string, unknown> }).data
    if (frame === null || typeof frame !== 'object') return
    if (frame.t === 'shell-out') {
      const stream = frame.stream === 'stderr' ? 'stderr' : 'stdout'
      options.onOutput?.(stream, typeof frame.text === 'string' ? frame.text : String(frame.text ?? ''))
      return
    }
    if (frame.t === 'shell-exit') {
      const env = normalizeOutcomeEnv(frame.env)
      finish({ exitCode: Number(frame.code) || 0, ...(env === undefined ? {} : { env }) })
      return
    }
    if (frame.t === 'py-exec') {
      const pyFrame = frame as unknown as PyExecFrame
      void options.runPython({
        argv: pyFrame.argv,
        cwd: pyFrame.cwd,
        env: pyFrame.env,
        stdin: pyFrame.stdin,
        policy: options.policy,
        signal: stop.signal,
      }).then((result) => {
        if (settled || stop.signal.aborted) return
        const reply: PyReplyFrame = {
          t: 'py-reply', id: pyFrame.id, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr,
        }
        worker.postMessage(reply)
      }, (error: unknown) => {
        if (settled || stop.signal.aborted) return
        const reply: PyReplyFrame = {
          t: 'py-reply', id: pyFrame.id, exitCode: 1, stdout: '',
          stderr: `python3: ${error instanceof Error ? error.message : String(error)}\n`,
        }
        worker.postMessage(reply)
      })
      return
    }
    if (frame.t === 'fs-call') {
      void serveFilesystemCall(fs, options.policy, String(frame.op), frame.args as readonly unknown[]).then(
        (value) => { worker.postMessage({ t: 'fs-reply', id: frame.id, value }) },
        (error: unknown) => {
          const failure = {
            code: (error as { code?: string }).code,
            message: error instanceof Error ? error.message : String(error),
          }
          worker.postMessage({ t: 'fs-reply', id: frame.id, failure })
        },
      )
    }
  })
  worker.addEventListener('error', (event: unknown) => {
    const message = (event as { message?: string }).message ?? 'unknown error'
    options.onOutput?.('stderr', `bash: process worker failed: ${message}\n`)
    finish({ exitCode: 1 })
  })

  const start: DshWebShellStartFrame = {
    t: 'dsh-web:shell-start',
    ...(options.script === undefined ? {} : { script: options.script }),
    argv: options.argv,
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin,
    ...(options.returnEnv === true ? { returnEnv: true } : {}),
  }
  worker.postMessage(start)
  return {
    done,
    interrupt: () => {
      if (settled) return
      releaseBusy()
      worker.postMessage({ t: 'shell-signal' })
      stop.abort(new Error('SIGTERM'))
    },
    destroy: () => {
      if (settled) return
      releaseBusy()
      stop.abort(new Error('SIGKILL'))
      finish({ exitCode: 130 })
    },
  }
}

export interface ChildProcessModule {
  readonly spawn: (program: string, args?: readonly string[], options?: WorkerSpawnOptions) => WorkerChildProcess
  readonly spawnSync: (program: string, args?: readonly string[]) => WorkerSpawnSyncResult
  readonly exec: (command: string, options?: WorkerSpawnOptions | ExecCallback, callback?: ExecCallback) => WorkerChildProcess
  readonly execFile: (
    program: string, args?: readonly string[] | WorkerSpawnOptions | ExecCallback,
    options?: WorkerSpawnOptions | ExecCallback, callback?: ExecCallback,
  ) => WorkerChildProcess
  readonly execSync: typeof import('node:child_process').execSync
  readonly execFileSync: typeof import('node:child_process').execFileSync
  readonly fork: typeof import('node:child_process').fork
  readonly __esModule: true
  readonly default: Record<string, unknown>
}

export interface WorkerSpawnSyncResult {
  pid: number
  status: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
  output: (Buffer | null)[]
  error?: NodeJS.ErrnoException
}

/** Build a `node:child_process`-compatible module backed by python-aware shell workers. */
export function createChildProcessModule(options: ChildProcessModuleOptions): ChildProcessModule {
  const spawn = (program: string, args: readonly string[] = [], spawnOptions: WorkerSpawnOptions = {}): WorkerChildProcess => {
    if (typeof program !== 'string' || program === '') {
      const invalid = new TypeError(`The "file" argument must be a non-empty string. Received ${program as string}`) as NodeJS.ErrnoException
      invalid.code = 'ERR_INVALID_ARG_TYPE'
      throw invalid
    }
    const argv = [program, ...args]
    const stdio = stdioOf(spawnOptions.stdio)
    const entry = registerProcess()
    const child = new WorkerChildProcess(entry.pid, stdio)

    const emit = (stream: 'stdout' | 'stderr', text: string): void => {
      if (text === '') return
      const pipe = stream === 'stdout' ? child.stdout : child.stderr
      if (pipe !== null) {
        pipe.push(text)
        return
      }
      if (stdio[stream === 'stdout' ? 1 : 2] === 'inherit') {
        (stream === 'stdout' ? console.log : console.error)(text.replace(/\n$/, ''))
      }
    }

    let settled = false
    let releaseSpawnBusy: (() => void) | undefined
    const releaseBusy = (): void => {
      const release = releaseSpawnBusy
      releaseSpawnBusy = undefined
      release?.()
    }
    const settle = (exitCode: number): void => {
      if (settled) return
      settled = true
      releaseBusy()
      releaseProcess(entry.pid)
      const signal = entry.signal ?? null
      child.exitCode = signal === null ? exitCode : null
      child.signalCode = signal
      child.stdout?.finish()
      child.stderr?.finish()
      child.emit('exit', child.exitCode, signal)
      child.emit('close', child.exitCode, signal)
    }
    const failSpawn = (error: Error): void => {
      if (settled) return
      settled = true
      releaseBusy()
      releaseProcess(entry.pid)
      child.emit('error', error)
    }

    queueMicrotask(() => {
      void (async () => {
        const cwd = spawnOptions.cwd ?? DSH_ROOT
        if (baseName(program) === 'rg') {
          if (entry.signal !== undefined) {
            settle(130)
            return
          }
          try {
            const result = runVirtualRipgrep(args, {
              cwd,
              vfs: requireActiveVfs() as unknown as VirtualRgVfs,
            })
            emit('stdout', result.stdout)
            emit('stderr', result.stderr)
            settle(result.exitCode)
          } catch (error) {
            emit('stderr', `rg: ${error instanceof Error ? error.message : String(error)}\n`)
            settle(2)
          }
          return
        }
        const pdfProgram = baseName(program)
        if (pdfProgram === 'pdfinfo' || pdfProgram === 'pdftoppm') {
          const parsed = pdfProgram === 'pdfinfo' ? parsePdfInfoArgs(args) : parsePdfToPpmArgs(args)
          if (!parsed.ok) {
            emit('stderr', `${pdfProgram}: ${parsed.error}\n`)
            settle(2)
            return
          }
          const runPdf = options.runPdf
          if (runPdf === undefined) {
            emit('stderr', `${pdfProgram}: PDF renderer is not configured\n`)
            settle(2)
            return
          }
          releaseSpawnBusy = options.beginBusy?.()
          const stop = new AbortController()
          let pdfSettled = false
          const settlePdf = (code: number): void => {
            if (pdfSettled) return
            pdfSettled = true
            releaseBusy()
            settle(code)
          }
          entry.process = {
            interrupt: () => {
              if (pdfSettled) return
              stop.abort(new Error('SIGTERM'))
              settlePdf(130)
            },
            destroy: () => {
              if (pdfSettled) return
              stop.abort(new Error('SIGKILL'))
              settlePdf(130)
            },
          }
          if (entry.signal !== undefined) {
            if (entry.signal === 'SIGKILL') entry.process.destroy()
            else entry.process.interrupt()
            return
          }
          try {
            if (child.stdin === null) throw new Error('stdin pipe is required')
            const pdf = await child.stdin.readBytes(stop.signal)
            if (pdfSettled || stop.signal.aborted) return
            const runOptions: PdfToPpmOptions = pdfProgram === 'pdfinfo'
              ? {}
              : (parsed as { ok: true; options: PdfToPpmOptions }).options
            const result = await runPdf({
              op: pdfProgram === 'pdfinfo' ? 'info' : 'render',
              pdf,
              ...runOptions,
              signal: stop.signal,
            })
            if (pdfSettled || stop.signal.aborted) return
            if (!result.ok) {
              const message = result.error ?? `${pdfProgram} failed`
              emit('stderr', message.endsWith('\n') ? message : `${message}\n`)
              settlePdf(result.invalidDocument === true ? 1 : 2)
              return
            }
            if (pdfProgram === 'pdfinfo') {
              emit('stdout', `Pages: ${String(result.pageCount)}\n`)
            } else {
              for (const png of result.pngs ?? []) child.stdout?.pushBytes(png)
            }
            settlePdf(0)
          } catch (error) {
            if (pdfSettled) return
            if (stop.signal.aborted) {
              settlePdf(130)
              return
            }
            emit('stderr', `${pdfProgram}: ${error instanceof Error ? error.message : String(error)}\n`)
            settlePdf(2)
          }
          return
        }
        let commandArgv: readonly string[] = argv
        let filesystem: ShellFileSystem | undefined
        let missingExecutable: VirtualExecutableExit | undefined
        let policy = parseLandlockPolicy(program, args, cwd)
        const executable = virtualExecutable(program)
        if (executable !== undefined) {
          const prepared = await executable.prepare(args, { cwd, filesystem: hostFileSystem() })
          if (prepared.kind === 'exit') {
            emit('stdout', prepared.stdout)
            emit('stderr', prepared.stderr)
            settle(prepared.exitCode)
            return
          }
          commandArgv = prepared.argv
          filesystem = prepared.filesystem
          missingExecutable = prepared.missingExecutable
        }
        const command = commandArgv[0] as string
        const script = shellScriptOf(commandArgv)
        const known = script !== undefined || isKnownBrowserShellCommand(command)
        if (!known) {
          if (missingExecutable !== undefined) {
            emit('stdout', missingExecutable.stdout)
            emit('stderr', missingExecutable.stderr)
            settle(missingExecutable.exitCode)
          } else {
            failSpawn(spawnEnoent(program))
          }
          return
        }

        const execution = executeShellWorker({
          argv: commandArgv,
          script,
          cwd,
          env: environmentOf(spawnOptions.env),
          stdin: child.stdin?.contents() ?? '',
          policy,
          runPython: options.runPython,
          filesystem: filesystem ?? hostFileSystem(),
          ...(options.beginBusy === undefined ? {} : { beginBusy: options.beginBusy }),
          ...(options.createWorker === undefined ? {} : { createWorker: options.createWorker }),
          onOutput: emit,
        })
        entry.process = {
          interrupt: () => {
            if (settled) return
            execution.interrupt()
          },
          destroy: () => {
            if (settled) return
            execution.destroy()
          },
        }
        void execution.done.then(
          (outcome) => { if (!settled) settle(outcome.exitCode) },
          (error: unknown) => { if (!settled) failSpawn(error instanceof Error ? error : new Error(String(error))) },
        )
        if (entry.signal !== undefined) {
          if (entry.signal === 'SIGKILL') entry.process.destroy()
          else entry.process.interrupt()
        }
      })().catch((error: unknown) => {
        failSpawn(error instanceof Error ? error : new Error(String(error)))
      })
    })

    return child
  }

  const spawnSync = (program: string, args: readonly string[] = []): WorkerSpawnSyncResult => {
    const empty = Buffer.alloc(0)
    const executable = virtualExecutable(program)
    if (executable !== undefined) {
      const result = executable.runSync(args)
      if (result.kind === 'asynchronous') {
        const error = new Error(`${MODULE}.spawnSync cannot run ${program} in the worker host: commands run asynchronously`)
        return { pid: -1, status: null, signal: null, stdout: empty, stderr: empty, output: [null, empty, empty], error }
      }
      const stdout = Buffer.from(result.stdout)
      const stderr = Buffer.from(result.stderr)
      return { pid: -1, status: result.exitCode, signal: null, stdout, stderr, output: [null, stdout, stderr] }
    }
    const error = isKnownBrowserShellCommand(program)
      ? new Error(`${MODULE}.spawnSync cannot run ${program} in the worker host: commands run asynchronously`)
      : spawnEnoent(program)
    return { pid: -1, status: null, signal: null, stdout: empty, stderr: empty, output: [null, empty, empty], error }
  }

  const execArguments = (
    execOptions: WorkerSpawnOptions | ExecCallback | undefined,
    callback: ExecCallback | undefined,
  ): { options: WorkerSpawnOptions; callback: ExecCallback | undefined } => {
    if (typeof execOptions === 'function') return { options: {}, callback: execOptions }
    return { options: execOptions ?? {}, callback }
  }
  const execute = (argv: readonly string[], execOptions: WorkerSpawnOptions, callback: ExecCallback | undefined): WorkerChildProcess => {
    const child = spawn(argv[0] as string, argv.slice(1), { ...execOptions, stdio: 'pipe' })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: unknown) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk: unknown) => { stderr += String(chunk) })
    child.on('error', (error: unknown) => { callback?.(error instanceof Error ? error : new Error(String(error)), stdout, stderr) })
    child.on('close', (code: unknown) => {
      const status = typeof code === 'number' ? code : 1
      callback?.(status === 0 ? null : new Error(`Command failed: ${argv.join(' ')}`), stdout, stderr)
    })
    return child
  }
  const exec = (command: string, execOptions?: WorkerSpawnOptions | ExecCallback, callback?: ExecCallback): WorkerChildProcess => {
    const settled = execArguments(execOptions, callback)
    return execute(['bash', '-c', command], settled.options, settled.callback)
  }
  const execFile = (
    program: string,
    fileArgs?: readonly string[] | WorkerSpawnOptions | ExecCallback,
    fileOptions?: WorkerSpawnOptions | ExecCallback,
    callback?: ExecCallback,
  ): WorkerChildProcess => {
    const argv = Array.isArray(fileArgs) ? [program, ...fileArgs as string[]] : [program]
    const shifted = Array.isArray(fileArgs) ? fileOptions : fileArgs as WorkerSpawnOptions | ExecCallback | undefined
    const settled = execArguments(shifted, typeof fileOptions === 'function' ? fileOptions : callback)
    return execute(argv, settled.options, settled.callback)
  }

  const execSync = notImplementedFail(MODULE, 'execSync') as unknown as typeof import('node:child_process').execSync
  const execFileSync = notImplementedFail(MODULE, 'execFileSync') as unknown as typeof import('node:child_process').execFileSync
  const fork = notImplementedFail(MODULE, 'fork') as unknown as typeof import('node:child_process').fork
  const defaultExport = { spawn, spawnSync, exec, execFile, execSync, execFileSync, fork }
  return { spawn, spawnSync, exec, execFile, execSync, execFileSync, fork, __esModule: true, default: defaultExport }
}
