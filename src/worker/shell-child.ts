import '../shared/runtime-polyfills.ts'
/**
 * Shell child worker half for dsh-web: lazily loads `just-bash/browser` only
 * when a shell command starts, adapts the eight binary Host RPC primitives to
 * just-bash's `IFileSystem`, and registers python/python3 (forwarded to the
 * Host's double-sandboxed Pyodide bridge) plus a fixed browser `uname`.
 */
import type { CommandName, CustomCommand, ExecOptions, ResolvedCommandContext } from 'just-bash/browser'
import { BROWSER_SHELL_EXCLUDED_COMMANDS } from './browser-shell-commands.ts'
import { createJustBashFilesystem, type FilesystemRpcOperation } from './just-bash-fs.ts'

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

export interface DshWebShellScope {
  postMessage(frame: unknown): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  close(): void
}

/** Whether a message starts the dsh-web shell child role. */
export function isDshWebShellStartFrame(data: unknown): data is DshWebShellStartFrame {
  return typeof data === 'object' && data !== null && (data as { t?: unknown }).t === 'dsh-web:shell-start'
}

/** Quote one argv word for just-bash's shell parser. */
export function quoteSingle(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

const DEFAULT_PATH = '/dsh/bin:/usr/bin:/bin'
const textDecoder = new TextDecoder()

function environmentWithPath(source: Record<string, string>): Record<string, string> {
  const env = { ...source }
  const current = env.PATH
  if (current === undefined || current === '') {
    env.PATH = DEFAULT_PATH
    return env
  }
  const parts = current.split(':').filter(part => part !== '')
  for (const dir of DEFAULT_PATH.split(':')) {
    if (!parts.includes(dir)) parts.push(dir)
  }
  env.PATH = parts.join(':')
  return env
}

/** Decode just-bash's opaque latin1-shaped ByteString stdin as UTF-8 text. */
export function decodeByteStringUtf8(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0xff) return value
  }
  const bytes = new Uint8Array(value.length)
  for (let index = 0; index < value.length; index += 1) bytes[index] = value.charCodeAt(index)
  return textDecoder.decode(bytes)
}

interface FailureFrame {
  readonly code?: string
  readonly message: string
}

function rpcError(failure: FailureFrame): Error & { code: string } {
  const error = new Error(failure.message) as Error & { code: string }
  error.code = failure.code ?? 'EIO'
  return error
}

const UNAME_FIELDS = {
  s: 'Linux',
  n: 'dsh-web-browser',
  r: 'dsh-web-browser',
  v: '#1 SMP dsh-web',
  m: 'wasm32',
  o: 'GNU/Linux',
} as const

type UnameKey = keyof typeof UNAME_FIELDS
const UNAME_ORDER: readonly UnameKey[] = ['s', 'n', 'r', 'v', 'm', 'o']

function unameCommand(): CustomCommand {
  return {
    name: 'uname',
    async execute(args: readonly string[]) {
      let all = false
      const selected = new Set<UnameKey>()
      for (const arg of args) {
        if (arg === '--all') { all = true; continue }
        if (arg === '--kernel-name') { selected.add('s'); continue }
        if (arg === '--nodename') { selected.add('n'); continue }
        if (arg === '--kernel-release') { selected.add('r'); continue }
        if (arg === '--kernel-version') { selected.add('v'); continue }
        if (arg === '--machine') { selected.add('m'); continue }
        if (arg === '--operating-system') { selected.add('o'); continue }
        if (arg.startsWith('-') && arg.length > 1) {
          for (const flag of arg.slice(1)) {
            if (flag === 'a') all = true
            else if (flag === 's') selected.add('s')
            else if (flag === 'n') selected.add('n')
            else if (flag === 'r') selected.add('r')
            else if (flag === 'v') selected.add('v')
            else if (flag === 'm') selected.add('m')
            else if (flag === 'o') selected.add('o')
            else return { stdout: '', stderr: `uname: invalid option -- '${flag}'\n`, exitCode: 1 }
          }
          continue
        }
        return { stdout: '', stderr: `uname: extra operand '${arg}'\n`, exitCode: 1 }
      }
      if (args.length === 0) selected.add('s')
      const keys = all ? UNAME_ORDER : UNAME_ORDER.filter(key => selected.has(key))
      return { stdout: `${keys.map(key => UNAME_FIELDS[key]).join(' ')}\n`, stderr: '', exitCode: 0 }
    },
  }
}


function whichCommand(): CustomCommand {
  return {
    name: 'which',
    async execute(args: readonly string[], ctx: ResolvedCommandContext) {
      const silent = args.includes('-s') || args.includes('--silent')
      const names = args.filter(arg => !arg.startsWith('-'))
      if (names.length === 0) return { stdout: '', stderr: '', exitCode: 1 }
      const registered = new Set(ctx.getRegisteredCommands?.() ?? [])
      const pathDirs = (ctx.env.get('PATH') ?? '/usr/bin:/bin').split(':').filter(dir => dir !== '')
      let stdout = ''
      let exitCode = 0
      for (const name of names) {
        let found: string | undefined
        if (registered.has(name)) {
          found = `/usr/bin/${name}`
        } else {
          for (const dir of pathDirs) {
            const candidate = ctx.fs.resolvePath(dir, name)
            if (await ctx.fs.exists(candidate)) { found = candidate; break }
          }
        }
        if (found === undefined) {
          exitCode = 1
          continue
        }
        if (!silent) stdout += `${found}\n`
      }
      return { stdout, stderr: '', exitCode }
    },
  }
}

/** Run one dsh-web shell command in this child Worker, then close. */
export function runDshWebShellProcess(start: DshWebShellStartFrame, scope: DshWebShellScope): void {
  const pendingFs = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>()
  const pendingPython = new Map<number, (frame: PyReplyFrame) => void>()
  const stopping = new AbortController()
  let nextCall = 0
  let nextPythonId = 0

  scope.addEventListener('message', (event: MessageEvent) => {
    const frame = event.data as {
      t?: unknown; id?: unknown; value?: unknown; failure?: FailureFrame
    } | null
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
    else waiting.reject(rpcError(frame.failure))
  })

  const call = async (op: FilesystemRpcOperation, args: readonly unknown[]): Promise<unknown> => {
    if (stopping.signal.aborted) throw new Error('shell process aborted')
    nextCall += 1
    const id = nextCall
    const reply = new Promise<unknown>((resolvePromise, rejectPromise) => {
      pendingFs.set(id, { resolve: resolvePromise, reject: rejectPromise })
    })
    scope.postMessage({ t: 'fs-call', id, op, args })
    return await reply
  }

  const fs = createJustBashFilesystem(call)
  const env = environmentWithPath(start.env)

  const pythonCommand = (name: 'python' | 'python3'): CustomCommand => ({
    name,
    async execute(args: readonly string[], ctx: ResolvedCommandContext) {
      if (stopping.signal.aborted) return { stdout: '', stderr: '', exitCode: 130 }
      const id = ++nextPythonId
      return await new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolvePromise) => {
        let settled = false
        const finish = (result: { stdout: string; stderr: string; exitCode: number }): void => {
          if (settled) return
          settled = true
          stopping.signal.removeEventListener('abort', onAbort)
          pendingPython.delete(id)
          resolvePromise(result)
        }
        const onAbort = (): void => {
          finish({ stdout: '', stderr: '', exitCode: 130 })
        }
        stopping.signal.addEventListener('abort', onAbort, { once: true })
        pendingPython.set(id, (frame) => {
          finish({ stdout: frame.stdout, stderr: frame.stderr, exitCode: frame.exitCode })
        })
        const exported = ctx.exportedEnv !== undefined
          ? { ...ctx.exportedEnv }
          : Object.fromEntries(ctx.env.entries())
        const frame: PyExecFrame = {
          t: 'py-exec',
          id,
          argv: [name, ...args],
          cwd: ctx.cwd,
          env: exported,
          stdin: decodeByteStringUtf8(ctx.stdin),
        }
        scope.postMessage(frame)
      })
    },
  })

  const run = async (): Promise<void> => {
    // Dynamic import keeps just-bash out of the Host Worker startup bundle and
    // loads it as a separate lazy chunk only for shell execution.
    const justBash = await import('just-bash/browser')
    const excluded = new Set<string>(BROWSER_SHELL_EXCLUDED_COMMANDS)
    const commands = justBash.getCommandNames()
      .filter(name => !excluded.has(name)) as CommandName[]
    const customCommands: CustomCommand[] = [
      pythonCommand('python3'),
      pythonCommand('python'),
      unameCommand(),
      whichCommand(),
    ]
    const bash = new justBash.Bash({
      fs,
      commands,
      customCommands,
      defenseInDepth: false,
      executionLimits: { maxLoopIterations: 10_000 },
    })

    let commandLine: string
    let argsOption: string[] | undefined
    if (start.script !== undefined) {
      commandLine = start.script
    } else {
      const [program = '', ...rest] = start.argv
      commandLine = quoteSingle(program)
      argsOption = rest
    }
    const options: ExecOptions = {
      cwd: start.cwd,
      env,
      replaceEnv: true,
      rawScript: true,
      stdin: start.stdin,
      signal: stopping.signal,
      ...(argsOption === undefined ? {} : { args: argsOption }),
    }
    const result = await bash.exec(commandLine, options)
    if (result.stdout !== '') scope.postMessage({ t: 'shell-out', stream: 'stdout', text: result.stdout })
    if (result.stderr !== '') scope.postMessage({ t: 'shell-out', stream: 'stderr', text: result.stderr })
    const code = stopping.signal.aborted && result.exitCode === 0 ? 130 : result.exitCode
    scope.postMessage({ t: 'shell-exit', code })
    scope.close()
  }

  void run().catch((error: unknown) => {
    scope.postMessage({
      t: 'shell-out',
      stream: 'stderr',
      text: `bash: ${error instanceof Error ? error.message : String(error)}\n`,
    })
    scope.postMessage({ t: 'shell-exit', code: 1 })
    scope.close()
  })
}
