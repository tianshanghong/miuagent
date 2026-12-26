import '../shared/runtime-polyfills.ts'
/**
 * Shell child worker half for dsh-web: the upstream shell process protocol
 * plus registered python/python3 programs that forward execution to the Host
 * Worker (`py-exec` / `py-reply`), which supervises the double-sandboxed
 * Pyodide runtime.
 */
import { runShellCommand, runShellProgram } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/interpret.ts'
import { filesystemError } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { standardPrograms } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/programs/index.ts'
import type { ShellDirent, ShellFileSystem, ShellProgram, ShellStats } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/types.ts'
import type { FilesystemOperation } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/process/protocol.ts'
import { registerExtendedShellPrograms } from './shell-programs.ts'

export interface DshWebShellStartFrame {
  readonly t: 'dsh-web:shell-start'
  readonly script?: string | undefined
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdin: string
}

export interface PyExecFrame {
  readonly t: 'py-exec'
  readonly id: number
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdin: string
}

export interface PyReplyFrame {
  readonly t: 'py-reply'
  readonly id: number
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface BinaryShellFileSystem extends ShellFileSystem {
  readBytes?(path: string): Promise<Uint8Array>
  writeBytes?(path: string, bytes: Uint8Array): Promise<void>
}

export interface DshWebShellScope {
  postMessage(frame: unknown): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  close(): void
}

/** Whether a message starts the dsh-web shell child role. */
export function isDshWebShellStartFrame(data: unknown): data is DshWebShellStartFrame {
  return typeof data === 'object' && data !== null && (data as { t?: unknown }).t === 'dsh-web:shell-start'
}

interface ActiveShellRuntime {
  readonly scope: DshWebShellScope
  readonly pendingPython: Map<number, (frame: PyReplyFrame) => void>
  nextPythonId: number
}

let activeRuntime: ActiveShellRuntime | undefined

const pythonShellProgram: ShellProgram = (argv, io, state) => {
  const runtime = activeRuntime
  if (runtime === undefined) throw new Error('python: shell child runtime is not active')
  if (state.signal?.aborted === true) return 130
  return new Promise<number>((resolvePromise) => {
    const id = ++runtime.nextPythonId
    let settled = false
    const finish = (exitCode: number, stdout: string, stderr: string): void => {
      if (settled) return
      settled = true
      state.signal?.removeEventListener('abort', onAbort)
      runtime.pendingPython.delete(id)
      if (state.signal?.aborted === true) {
        resolvePromise(130)
        return
      }
      if (stdout !== '') io.out(stdout)
      if (stderr !== '') io.err(stderr)
      resolvePromise(exitCode)
    }
    const onAbort = (): void => { finish(130, '', '') }
    state.signal?.addEventListener('abort', onAbort, { once: true })
    runtime.pendingPython.set(id, (frame) => { finish(frame.exitCode, frame.stdout, frame.stderr) })
    const frame: PyExecFrame = {
      t: 'py-exec',
      id,
      argv: [...argv],
      cwd: state.cwd,
      env: { ...state.environment },
      stdin: io.stdin,
    }
    runtime.scope.postMessage(frame)
  })
}

/** Register python/python3 in the shell command table of this worker realm. */
export function registerDshWebShellPrograms(): void {
  const programs = standardPrograms() as unknown as Map<string, ShellProgram>
  programs.set('python', pythonShellProgram)
  programs.set('python3', pythonShellProgram)
  registerExtendedShellPrograms(programs)
}

registerDshWebShellPrograms()

/** Run one dsh-web shell command in this child Worker, then close. */
export function runDshWebShellProcess(start: DshWebShellStartFrame, scope: DshWebShellScope): void {
  const pendingFs = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>()
  const pendingPython = new Map<number, (frame: PyReplyFrame) => void>()
  const stopping = new AbortController()
  let nextCall = 0
  activeRuntime = { scope, pendingPython, nextPythonId: 0 }

  scope.addEventListener('message', (event: MessageEvent) => {
    const frame = event.data as { t?: unknown; id?: unknown; value?: unknown; failure?: { code?: string; message: string } }
    if (frame === null || typeof frame !== 'object') return
    if (frame.t === 'shell-signal') {
      stopping.abort(new Error('killed by signal'))
      return
    }
    if (frame.t === 'py-reply') {
      const handler = pendingPython.get(frame.id as number)
      if (handler !== undefined) handler(frame as unknown as PyReplyFrame)
      return
    }
    if (frame.t !== 'fs-reply') return
    const waiting = pendingFs.get(frame.id as number)
    if (waiting === undefined) return
    pendingFs.delete(frame.id as number)
    if (frame.failure === undefined) waiting.resolve(frame.value)
    else waiting.reject(filesystemError(frame.failure.code ?? 'EIO', 'fs', frame.failure.message))
  })

  const call = async (op: FilesystemOperation | 'readBytes' | 'writeBytes', args: readonly unknown[]): Promise<unknown> => {
    nextCall += 1
    const id = nextCall
    const reply = new Promise<unknown>((resolvePromise, rejectPromise) => {
      pendingFs.set(id, { resolve: resolvePromise, reject: rejectPromise })
    })
    scope.postMessage({ t: 'fs-call', id, op, args })
    return await reply
  }

  const fs: BinaryShellFileSystem = {
    stat: async (path: string) => await call('stat', [path]) as ShellStats | undefined,
    list: async (path: string) => await call('list', [path]) as ShellDirent[],
    readText: async (path: string) => await call('readText', [path]) as string,
    writeText: async (path: string, text: string, append = false) => { await call('writeText', [path, text, append]) },
    mkdir: async (path: string, recursive: boolean) => { await call('mkdir', [path, recursive]) },
    remove: async (path: string, options: { recursive: boolean; force: boolean }) => { await call('remove', [path, options]) },
    rename: async (from: string, to: string) => { await call('rename', [from, to]) },
    readBytes: async (path: string) => await call('readBytes', [path]) as Uint8Array,
    writeBytes: async (path: string, bytes: Uint8Array) => { await call('writeBytes', [path, bytes]) },
  }

  const options = {
    cwd: start.cwd,
    env: start.env,
    stdin: start.stdin,
    signal: stopping.signal,
    fs,
    onOutput: (stream: 'stdout' | 'stderr', text: string) => { scope.postMessage({ t: 'shell-out', stream, text }) },
  }
  const run = start.script === undefined
    ? runShellProgram(start.argv, options)
    : runShellCommand(start.script, options)
  void run.then(
    (outcome) => {
      activeRuntime = undefined
      scope.postMessage({ t: 'shell-exit', code: outcome.exitCode })
      scope.close()
    },
    (error: unknown) => {
      activeRuntime = undefined
      scope.postMessage({ t: 'shell-out', stream: 'stderr', text: `bash: ${String(error)}\n` })
      scope.postMessage({ t: 'shell-exit', code: 1 })
      scope.close()
    },
  )
}
