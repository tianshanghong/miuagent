import { Buffer } from 'node:buffer'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import { hostFileSystem } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { discoverShells } from '../node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/types/shells.js'
import type { SubprocessRuntime, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { VAULT_SENTINEL } from '../src/shared/protocol.ts'
import { isCredentialsPath, isPlatformConfigPath } from '../src/worker/opfs.ts'
import { isDshWebShellStartFrame, runDshWebShellProcess, type DshWebShellStartFrame } from '../src/worker/shell-child.ts'
import {
  serveFilesystemCall, type PythonExecRequest, type PythonExecResult, type WorkerLike,
} from '../src/worker/shell-supervisor.ts'
import {
  createXtermHostModuleLoader, installBrowserTerminal,
  type BrowserTerminalDeps,
} from '../src/worker/browser-terminal.ts'

const CWD = '/dsh/workspace'
let vfs: MemoryVfs

beforeEach(() => {
  vfs = new MemoryVfs()
  vfs.mkdirSync('/dsh/workspace', { recursive: true })
  vfs.mkdirSync('/dsh/home', { recursive: true })
  vfs.mkdirSync('/dsh/tmp', { recursive: true })
  vfs.seed(`${CWD}/lines.txt`, 'one\ntwo\n')
  vfs.seed('/dsh/home/.credentials.yaml', `version: 1\nrefs:\n  DEEPSEEK_API_KEY: "${VAULT_SENTINEL}"\n`)
  vfs.seed('/dsh/home/cordis.patch.yml', '- id: ui-brand-official\n  disabled: true\n')
  setActiveVfs(vfs)
})

class FakeShellWorker implements WorkerLike {
  private readonly messageListeners: Array<(event: unknown) => void> = []
  private childListener: ((event: { data: unknown }) => void) | undefined
  terminated = false

  postMessage(message: unknown): void {
    if (this.terminated) return
    const frame = message as { t?: unknown } | null
    if (frame !== null && typeof frame === 'object' && frame.t === 'dsh-web:shell-start' && isDshWebShellStartFrame(frame)) {
      const scope = {
        postMessage: (out: unknown): void => {
          queueMicrotask(() => {
            if (this.terminated) return
            for (const listener of [...this.messageListeners]) listener({ data: out })
          })
        },
        addEventListener: (_type: 'message', listener: (event: { data: unknown }) => void): void => {
          this.childListener = listener
        },
        close: (): void => {},
      }
      runDshWebShellProcess(frame as DshWebShellStartFrame, scope as never)
      return
    }
    if (this.childListener !== undefined) {
      const listener = this.childListener
      queueMicrotask(() => { if (!this.terminated) listener({ data: message }) })
    }
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (type === 'message') this.messageListeners.push(listener)
  }

  terminate(): void {
    if (this.terminated) return
    this.terminated = true
    const listener = this.childListener
    this.childListener = undefined
    if (listener !== undefined) queueMicrotask(() => { listener({ data: { t: 'shell-signal' } }) })
  }
}

function fakeRunPython(): ReturnType<typeof vi.fn> & ((request: PythonExecRequest) => Promise<PythonExecResult>) {
  const impl = vi.fn(async (request: PythonExecRequest): Promise<PythonExecResult> => {
    const codeIndex = request.argv.indexOf('-c')
    if (codeIndex >= 0) {
      const code = request.argv[codeIndex + 1] ?? ''
      const match = /^print\((.*)\)$/su.exec(code)
      if (match !== null) {
        const expression = match[1] as string
        if (/^[0-9\s+\-*/().]+$/u.test(expression)) {
          const value: unknown = Function(`"use strict"; return (${expression})`)()
          return { exitCode: 0, stdout: `${String(value)}\n`, stderr: '', changes: [], blockedPaths: [] }
        }
      }
      return { exitCode: 0, stdout: '', stderr: '', changes: [], blockedPaths: [] }
    }
    return { exitCode: 0, stdout: request.stdin, stderr: '', changes: [], blockedPaths: [] }
  })
  return impl as unknown as ReturnType<typeof vi.fn> & ((request: PythonExecRequest) => Promise<PythonExecResult>)
}

interface TerminalHarness {
  readonly subprocess: SubprocessRuntime
  readonly dispose: () => void
  readonly runPython: ReturnType<typeof vi.fn> & ((request: PythonExecRequest) => Promise<PythonExecResult>)
  readonly workers: FakeShellWorker[]
  readonly busy: () => number
  readonly output: () => string
  readonly handle: () => SubprocessTerminalHandle
}

async function createHarness(options: { cols?: number; rows?: number; cwd?: string; expectedPrompt?: string } = {}): Promise<TerminalHarness> {
  const workers: FakeShellWorker[] = []
  let busyCount = 0
  const runPython = fakeRunPython()
  const deps: BrowserTerminalDeps = {
    runPython,
    beginBusy: () => {
      busyCount += 1
      let released = false
      return () => {
        if (released) return
        released = true
        busyCount -= 1
      }
    },
    getVfs: () => vfs,
    createWorker: () => {
      const worker = new FakeShellWorker()
      workers.push(worker)
      return worker
    },
    ensureXtermLoaded: async () => {},
  }
  const original = {
    terminalEnvironment: async () => ({ platform: 'windows' as const, defaultShell: 'cmd.exe' }),
    resolveExecutable: async (command: string) => {
      const error = new Error(`missing ${command}`)
      error.name = 'SubprocessExecutableNotFoundError'
      throw error
    },
    spawnTerminal: async () => { throw new Error('original spawnTerminal must be overridden') },
  }
  const subprocess = {
    terminalEnvironment: original.terminalEnvironment,
    resolveExecutable: original.resolveExecutable,
    spawnTerminal: original.spawnTerminal,
  } as unknown as SubprocessRuntime
  const dispose = installBrowserTerminal(subprocess, deps)
  const handle = await subprocess.spawnTerminal({
    argv: ['/bin/bash', '-i'],
    cwd: options.cwd ?? CWD,
    env: { DSH_SESSION_ID: 'test' },
    rows: options.rows ?? 24,
    cols: options.cols ?? 80,
    terminalType: 'xterm-256color',
    shellActivity: true,
    graceMs: 1000,
  })
  let text = ''
  handle.output.on('data', (chunk: Buffer | string) => {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
  })
  await expect.poll(() => text).toContain(options.expectedPrompt ?? '~/workspace $ ')
  return {
    subprocess, dispose, runPython, workers,
    busy: () => busyCount,
    output: () => text,
    handle: () => handle,
  }
}

async function waitIdle(handle: SubprocessTerminalHandle): Promise<void> {
  await expect.poll(async () => (await handle.inspectActivity()).state, { timeout: 5000 }).toBe('idle')
}

describe('browser terminal shell discovery and xterm host loader', () => {
  it('resolves only the browser bash shell and restores subprocess methods on dispose', async () => {
    const originalEnvironment = vi.fn(async () => ({ platform: 'windows' as const, defaultShell: 'cmd.exe' }))
    const originalResolve = vi.fn(async (command: string) => {
      if (command === 'custom-shell') return '/custom/shell'
      const error = new Error(`executable not found: ${command}`)
      error.name = 'SubprocessExecutableNotFoundError'
      throw error
    })
    const originalSpawn = vi.fn(async () => { throw new Error('unused') })
    const subprocess = {
      terminalEnvironment: originalEnvironment,
      resolveExecutable: originalResolve,
      spawnTerminal: originalSpawn,
    } as unknown as SubprocessRuntime
    const dispose = installBrowserTerminal(subprocess, {
      runPython: fakeRunPython(),
      getVfs: () => vfs,
      createWorker: () => new FakeShellWorker(),
    })
    await expect(subprocess.terminalEnvironment()).resolves.toEqual({ platform: 'posix', defaultShell: '/bin/bash' })
    for (const name of ['bash', '/bin/bash', '/usr/bin/bash', 'sh', '/bin/sh']) {
      await expect(subprocess.resolveExecutable(name)).resolves.toBe('/bin/bash')
    }
    await expect(subprocess.resolveExecutable('custom-shell')).resolves.toBe('/custom/shell')
    await expect(subprocess.resolveExecutable('zsh')).rejects.toMatchObject({ name: 'SubprocessExecutableNotFoundError' })
    const shells = await discoverShells(subprocess, undefined, ['zsh', 'bash', 'fish', 'pwsh', 'powershell', 'cmd'], new AbortController().signal)
    expect(shells).toEqual([{ path: '/bin/bash', name: 'bash', args: ['-i'] }])
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(subprocess.terminalEnvironment(aborted.signal)).rejects.toThrow('cancelled')
    await expect(subprocess.resolveExecutable('bash', undefined, aborted.signal)).rejects.toThrow('cancelled')
    dispose()
    expect(subprocess.terminalEnvironment).toBe(originalEnvironment)
    expect(subprocess.resolveExecutable).toBe(originalResolve)
    expect(subprocess.spawnTerminal).toBe(originalSpawn)
  })

  it('lazy-loads @xterm/headless and @xterm/addon-serialize with normalized interop', async () => {
    const loader = createXtermHostModuleLoader()
    const first = loader.ensureLoaded()
    const second = loader.ensureLoaded()
    expect(first).toBe(second)
    await first
    const headless = loader.staticModules['@xterm/headless']?.() as {
      Terminal?: new (options: Record<string, unknown>) => { loadAddon(addon: unknown): void; write(data: string, cb?: () => void): void; dispose(): void }
      default?: { Terminal?: unknown }
      __esModule?: boolean
    }
    const serialize = loader.staticModules['@xterm/addon-serialize']?.() as {
      SerializeAddon?: new () => { serialize(): string }
      default?: { SerializeAddon?: unknown }
      __esModule?: boolean
    }
    expect(headless.__esModule).toBe(true)
    expect(typeof headless.Terminal).toBe('function')
    expect(headless.default?.Terminal).toBe(headless.Terminal)
    expect(serialize.__esModule).toBe(true)
    expect(typeof serialize.SerializeAddon).toBe('function')
    expect(serialize.default?.SerializeAddon).toBe(serialize.SerializeAddon)
    const Terminal = headless.Terminal as NonNullable<typeof headless.Terminal>
    const SerializeAddon = serialize.SerializeAddon as NonNullable<typeof serialize.SerializeAddon>
    const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
    const addon = new SerializeAddon()
    terminal.loadAddon(addon)
    await new Promise<void>((resolvePromise) => { terminal.write('hello', resolvePromise) })
    expect(addon.serialize()).toContain('hello')
    terminal.dispose()
  })
})

describe('browser terminal persistent session and editing', () => {
  it('persists cd/export/unset/cd- state across commands', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    const before = harness.output().length
    await handle.write('mkdir -p sub && cd sub && export FOO=bar\r')
    await expect.poll(() => harness.output().slice(before)).toContain('~/workspace/sub $ ')
    await waitIdle(handle)
    const afterCd = harness.output().length
    await handle.write('pwd && echo $FOO\r')
    await expect.poll(() => harness.output().slice(afterCd)).toContain('/dsh/workspace/sub')
    await expect.poll(() => harness.output().slice(afterCd)).toContain('bar')
    await waitIdle(handle)
    const afterEcho = harness.output().length
    await handle.write('unset FOO\r')
    await waitIdle(handle)
    await handle.write('echo "[$FOO]"\r')
    await expect.poll(() => harness.output().slice(afterEcho)).toContain('[]')
    await waitIdle(handle)
    const afterCdDash = harness.output().length
    await handle.write('cd -\r')
    await expect.poll(() => harness.output().slice(afterCdDash)).toContain('/dsh/workspace')
    await waitIdle(handle)
    expect(harness.busy()).toBe(0)
  })

  it('handles line editing, history drafts, bracketed paste, unknown CSI and tab completion', async () => {
    vfs.seed(`${CWD}/only.txt`, 'FILE_OK\n')
    vfs.mkdirSync(`${CWD}/zonedir`, { recursive: true })
    vfs.seed(`${CWD}/foo-a.txt`, 'A\n')
    vfs.seed(`${CWD}/foo-b.txt`, 'B\n')
    const harness = await createHarness()
    const handle = harness.handle()

    const runCase = async (input: string | string[], expected: string): Promise<void> => {
      const offset = harness.output().length
      for (const chunk of Array.isArray(input) ? input : [input]) await handle.write(chunk)
      await expect.poll(() => harness.output().slice(offset)).toContain(expected)
      await waitIdle(handle)
    }

    await runCase('echo helo\x7f\r', 'hel\r\n')
    await runCase(['echo ac', '\x1b[D', 'b\r'], 'abc\r\n')
    await runCase(['world', '\x1b[H', 'echo ', '\x1b[F', '!\r'], 'world!\r\n')
    await runCase(['tail', '\x01', 'echo ', '\x05', ' END\r'], 'tail END\r\n')
    await runCase(['garbage', '\x15', 'echo CLEAN\r'], 'CLEAN\r\n')
    await runCase(['echo KEEPdrop', '\x1b[D\x1b[D\x1b[D\x1b[D', '\x0b', '\r'], 'KEEP\r\n')
    await runCase(['echo one two', '\x17', '\r'], 'one\r\n')
    await runCase(['echo stay', '\x0c', '\x15', 'echo AFTER\r'], 'echo AFTER')

    const beforeUnknown = harness.output().length
    await handle.write('\x1b[I\x1b[O')
    await handle.write('echo CLEAN_CSI\r')
    await expect.poll(() => harness.output().slice(beforeUnknown)).toContain('CLEAN_CSI')
    await waitIdle(handle)

    await runCase('echo FIRST\r', 'FIRST\r\n')
    await runCase('echo SECOND\r', 'SECOND\r\n')
    const beforeDraft = harness.output().length
    await handle.write('echo DRAFT')
    await handle.write('\x1b[A')
    await handle.write('\x1b[B')
    await handle.write('\r')
    await expect.poll(() => harness.output().slice(beforeDraft)).toContain('DRAFT\r\n')
    await waitIdle(handle)

    const beforePaste = harness.output().length
    await handle.write('\x1b[200~echo P1\r\necho P2\x1b[201~')
    await expect.poll(() => harness.output().slice(beforePaste)).toContain('P1\r\n')
    await waitIdle(handle)
    expect(harness.output().slice(beforePaste)).not.toContain('P2\r\n')
    await handle.write('\r')
    await expect.poll(() => harness.output().slice(beforePaste)).toContain('P2\r\n')
    expect(harness.output().slice(beforePaste).indexOf('P1')).toBeLessThan(harness.output().slice(beforePaste).indexOf('P2'))
    await waitIdle(handle)

    await runCase(['ech\t', 'TAB_CMD\r'], 'TAB_CMD\r\n')
    await runCase(['cat onl\t', '\r'], 'FILE_OK\r\n')
    const beforeListing = harness.output().length
    await runCase('ls foo-\t\t', 'foo-a.txt')
    const listing = harness.output().slice(beforeListing)
    expect(listing).toContain('foo-a.txt')
    expect(listing).toContain('foo-b.txt')
    expect(listing.endsWith('ls foo-')).toBe(true)
    await handle.write('\x15')
    await runCase(['cd zo\t', '\r'], '~/workspace/zonedir $ ')
    expect(harness.busy()).toBe(0)
  })

  it('completes directory prefixes, multi-candidate command prefixes, and redraws after listing candidates', async () => {
    vfs.mkdirSync(`${CWD}/d`, { recursive: true })
    vfs.seed(`${CWD}/d/foobar1.txt`, 'DIR1\n')
    vfs.seed(`${CWD}/d/foobar2.txt`, 'DIR2\n')
    vfs.seed(`${CWD}/foo-a.txt`, 'A\n')
    vfs.seed(`${CWD}/foo-b.txt`, 'B\n')
    const harness = await createHarness()
    const handle = harness.handle()

    await handle.write('cat d/f\t')
    await expect.poll(() => harness.output()).toContain('cat d/foobar')
    expect(harness.output()).not.toContain('cat foobar')
    await handle.write('1.txt\r')
    await expect.poll(() => harness.output()).toContain('DIR1\r\n')
    await waitIdle(handle)

    const beforeCommandTab = harness.output().length
    await handle.write('py\t')
    await expect.poll(() => harness.output().slice(beforeCommandTab)).toContain('python')
    expect(harness.output().slice(beforeCommandTab).endsWith('python')).toBe(true)
    expect(harness.output().slice(beforeCommandTab)).not.toContain('cat')
    await handle.write('\x15')

    const beforeList = harness.output().length
    await handle.write('ls foo-\t\t')
    await expect.poll(() => harness.output().slice(beforeList)).toContain('foo-a.txt')
    const listOutput = harness.output().slice(beforeList)
    expect(listOutput).toContain('foo-b.txt')
    expect(listOutput.endsWith('ls foo-')).toBe(true)
    await handle.write('\x15')
    expect(harness.busy()).toBe(0)
  })

  it('applies single-line and multi-line bracketed paste at the cursor without dropping input', async () => {
    const harness = await createHarness()
    const handle = harness.handle()

    await handle.write('cat ')
    const beforeSingle = harness.output().length
    await handle.write('\x1b[200~lines.txt\x1b[201~')
    await expect.poll(() => harness.output().slice(beforeSingle)).toContain('lines.txt')
    expect(harness.output().slice(beforeSingle)).not.toContain('one\r\n')
    await handle.write('\r')
    await expect.poll(() => harness.output().slice(beforeSingle)).toContain('one\r\ntwo\r\n')
    await waitIdle(handle)

    await handle.write('cat ')
    const beforePrefix = harness.output().length
    await handle.write('\x1b[200~lines.txt\r\necho TAIL\x1b[201~')
    await expect.poll(() => harness.output().slice(beforePrefix)).toContain('one\r\ntwo\r\n')
    await waitIdle(handle)
    expect(harness.output().slice(beforePrefix)).not.toContain('TAIL\r\n')
    await handle.write('\r')
    await expect.poll(() => harness.output().slice(beforePrefix)).toContain('TAIL\r\n')
    await waitIdle(handle)

    const beforeAll = harness.output().length
    await handle.write('\x1b[200~echo A1\r\necho A2\r\n\x1b[201~')
    await expect.poll(() => harness.output().slice(beforeAll)).toContain('A1\r\n')
    await expect.poll(() => harness.output().slice(beforeAll)).toContain('A2\r\n')
    expect(harness.output().slice(beforeAll).indexOf('A1')).toBeLessThan(harness.output().slice(beforeAll).indexOf('A2'))
    await waitIdle(handle)
  })

  it('falls back to /dsh/workspace when the requested cwd is missing or not a directory', async () => {
    const missing = await createHarness({ cwd: '/dsh/workspace/missing' })
    await missing.handle().write('pwd\r')
    await expect.poll(() => missing.output()).toContain('/dsh/workspace')
    await waitIdle(missing.handle())

    const fileCwd = await createHarness({ cwd: `${CWD}/lines.txt` })
    expect(vfs.existsSync(`${CWD}/lines.txt`)).toBe(true)
    await fileCwd.handle().write('pwd\r')
    await expect.poll(() => fileCwd.output()).toContain('/dsh/workspace')
    await waitIdle(fileCwd.handle())

    vfs.mkdirSync('/dsh/local/demo', { recursive: true })
    const local = await createHarness({ cwd: '/dsh/local/demo', expectedPrompt: '/dsh/local/demo $ ' })
    await local.handle().write('pwd\r')
    await expect.poll(() => local.output()).toContain('/dsh/local/demo')
    await waitIdle(local.handle())
  })

  it('gives honest boundary hints and still executes python3 -c through Pyodide', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    const offset = harness.output().length
    await handle.write('vim note.txt\r')
    await expect.poll(() => harness.output().slice(offset)).toMatch(/not support|不支持/iu)
    await expect.poll(() => harness.output().slice(offset)).toContain('vim')
    await waitIdle(handle)
    const beforeNano = harness.output().length
    await handle.write('nano note.txt\r')
    await expect.poll(() => harness.output().slice(beforeNano)).toMatch(/not support|不支持/iu)
    await waitIdle(handle)
    const beforeLess = harness.output().length
    await handle.write('less note.txt\r')
    await expect.poll(() => harness.output().slice(beforeLess)).toMatch(/not support|不支持/iu)
    await waitIdle(handle)
    const beforePy = harness.output().length
    await handle.write('python3\r')
    await expect.poll(() => harness.output().slice(beforePy)).toMatch(/REPL/u)
    await waitIdle(handle)
    const beforePyC = harness.output().length
    await handle.write('python3 -c "print(1+1)"\r')
    await expect.poll(() => harness.output().slice(beforePyC)).toContain('2')
    await waitIdle(handle)
    expect(harness.runPython).toHaveBeenCalled()
  })
})

describe('browser terminal lifecycle, interruption and CRLF', () => {
  it('normalizes newlines to CRLF', async () => {
    const harness = await createHarness()
    const offset = harness.output().length
    await harness.handle().write('echo ONE; echo TWO\r')
    await expect.poll(() => harness.output().slice(offset)).toContain('ONE\r\nTWO\r\n')
    await waitIdle(harness.handle())
  })

  it('releases busy when idle and Ctrl+C or signalForeground SIGINT kills a running command promptly', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    expect(harness.busy()).toBe(0)
    expect(await handle.inspectActivity()).toEqual({ state: 'idle', revision: 0 })
    expect(await handle.inspectForeground()).toEqual({ processGroupId: handle.pid, inputWaiting: true })

    await handle.write('sleep 30\r')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(1)
    await expect.poll(async () => (await handle.inspectActivity()).state).toBe('busy')
    expect(await handle.inspectForeground()).toEqual({ processGroupId: handle.pid, inputWaiting: false })
    const beforeCtrlC = harness.output().length
    await handle.write('\x03')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(0)
    await expect.poll(() => harness.output().slice(beforeCtrlC)).toContain('^C')
    await waitIdle(handle)
    expect(harness.workers.at(-1)?.terminated).toBe(true)

    const beforeRecover = harness.output().length
    await handle.write('echo RECOVER\r')
    await expect.poll(() => harness.output().slice(beforeRecover)).toContain('RECOVER')
    await waitIdle(handle)

    await handle.write('sleep 30\r')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(1)
    const beforeSignal = harness.output().length
    expect(await handle.signalForeground('SIGINT')).toBe(handle.pid)
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(0)
    await expect.poll(() => harness.output().slice(beforeSignal)).toContain('^C')
    await waitIdle(handle)

    const revBefore = (await handle.inspectActivity()).revision
    expect(revBefore).toBeGreaterThan(0)
    const idleC = harness.output().length
    await handle.write('\x03')
    await expect.poll(() => harness.output().slice(idleC)).toContain('^C')
    await waitIdle(handle)
  })

  it('ignores editing keys and Ctrl+D while a foreground command is running', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    await handle.write('sleep 30\r')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(1)
    const offset = harness.output().length
    const workerCount = harness.workers.length
    let settled = false
    void handle.done.then(() => { settled = true })

    await handle.write('\x04abc\x1b[D\x1b[C\x0c\t\x7f\r')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(harness.busy()).toBe(1)
    expect(harness.workers).toHaveLength(workerCount)
    expect(harness.workers.at(-1)?.terminated).toBe(false)
    expect(harness.output().slice(offset)).not.toContain('$ ')
    expect(harness.output().slice(offset)).not.toContain('exit')
    expect(settled).toBe(false)

    const beforeCtrlC = harness.output().length
    await handle.write('\x03')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(0)
    await expect.poll(() => harness.output().slice(beforeCtrlC)).toContain('^C')
    await waitIdle(handle)
  })

  it('preserves resized COLUMNS and LINES when a running command returns its environment', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    await handle.write('sleep 0.5\r')
    await expect.poll(() => harness.busy(), { timeout: 3000 }).toBe(1)
    await handle.resize(120, 40)
    await waitIdle(handle)
    await handle.write('echo "$COLUMNS:$LINES"\r')
    await expect.poll(() => harness.output(), { timeout: 5000 }).toContain('120:40')
    await waitIdle(handle)
  })

  it('supports exit codes, Ctrl+D, terminate idempotency and done/output settlement', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    const offset = harness.output().length
    await handle.write('false\r')
    await waitIdle(handle)
    await handle.write('exit\r')
    await expect(handle.done).resolves.toEqual({ exitCode: 1, signal: null })
    await expect.poll(() => harness.output().slice(offset)).toContain('exit\r\n')
    expect(harness.busy()).toBe(0)

    const harness2 = await createHarness()
    const handle2 = harness2.handle()
    await handle2.write('exit 3\r')
    await expect(handle2.done).resolves.toEqual({ exitCode: 3, signal: null })
    expect(harness2.busy()).toBe(0)

    const harness3 = await createHarness()
    const handle3 = harness3.handle()
    const beforeCtrlD = harness3.output().length
    await handle3.write('\x04')
    await expect(handle3.done).resolves.toEqual({ exitCode: 0, signal: null })
    await expect.poll(() => harness3.output().slice(beforeCtrlD)).toContain('exit\r\n')

    const harness4 = await createHarness()
    const handle4 = harness4.handle()
    await Promise.all([handle4.terminate(), handle4.terminate()])
    const outcome4 = await handle4.done
    expect(outcome4.exitCode === 0 || outcome4.signal === 'SIGTERM').toBe(true)
    expect(harness4.busy()).toBe(0)

    const harness5 = await createHarness()
    const handle5 = harness5.handle()
    await handle5.write('sleep 30\r')
    await expect.poll(() => harness5.busy(), { timeout: 3000 }).toBe(1)
    await handle5.terminate()
    const outcome5 = await handle5.done
    expect(outcome5.exitCode === 0 || outcome5.signal === 'SIGTERM').toBe(true)
    expect(harness5.busy()).toBe(0)
    expect(harness5.workers.at(-1)?.terminated).toBe(true)
  })
})

describe('browser terminal credentials and platform-config write guards', () => {
  it('reads only the credentials sentinel and rejects credential/platform-config mutations', async () => {
    const harness = await createHarness()
    const handle = harness.handle()
    const offset = harness.output().length
    await handle.write('cat /dsh/home/.credentials.yaml\r')
    await expect.poll(() => harness.output().slice(offset)).toContain(VAULT_SENTINEL)
    await waitIdle(handle)
    expect(vfs.readFileSync('/dsh/home/.credentials.yaml', 'utf8')).toContain(VAULT_SENTINEL)

    const commandOffset = harness.output().length
    await handle.write('echo hacked > /dsh/home/.credentials.yaml\r')
    await expect.poll(async () => (await handle.inspectActivity()).state).toBe('idle')
    expect(vfs.readFileSync('/dsh/home/.credentials.yaml', 'utf8')).toContain(VAULT_SENTINEL)
    expect(vfs.readFileSync('/dsh/home/.credentials.yaml', 'utf8')).not.toContain('hacked')
    await handle.write('rm /dsh/home/.credentials.yaml\r')
    await waitIdle(handle)
    expect(vfs.existsSync('/dsh/home/.credentials.yaml')).toBe(true)
    await handle.write('mv /dsh/home/.credentials.yaml /dsh/workspace/stolen.yaml\r')
    await waitIdle(handle)
    expect(vfs.existsSync('/dsh/home/.credentials.yaml')).toBe(true)
    expect(vfs.existsSync('/dsh/workspace/stolen.yaml')).toBe(false)

    const platformOffset = harness.output().length
    await handle.write('echo hacked > /dsh/home/cordis.patch.yml\r')
    await expect.poll(async () => (await handle.inspectActivity()).state).toBe('idle')
    expect(vfs.readFileSync('/dsh/home/cordis.patch.yml', 'utf8')).toContain('ui-brand-official')
    expect(harness.output().slice(commandOffset)).not.toContain('hacked\r\n')
    expect(platformOffset).toBeGreaterThan(commandOffset)
  })

  it('blocks all credential and platform-config sibling writes under danger-full-access', async () => {
    expect(isCredentialsPath('/dsh/home/.credentials.yaml')).toBe(true)
    for (const path of ['/dsh/home/.credentials.yaml', '/dsh/home/.credentials.yaml.tmp', '/dsh/home/.credentials.yaml.lock', '/dsh/home/cordis.patch.yml', '/dsh/home/cordis.patch.yml.tmp', '/dsh/home/cordis.patch.yml.lock']) {
      expect(isCredentialsPath(path) || isPlatformConfigPath(path), path).toBe(true)
    }
    const fs = hostFileSystem()
    const policy = { mode: 'danger-full-access' as const, cwd: CWD }
    for (const path of ['/dsh/home/.credentials.yaml', '/dsh/home/.credentials.yaml.tmp', '/dsh/home/cordis.patch.yml', '/dsh/home/cordis.patch.yml.lock']) {
      await expect(serveFilesystemCall(fs, policy, 'writeBytes', [path, new Uint8Array([1])]))
        .rejects.toMatchObject({ code: 'EACCES' })
      await expect(serveFilesystemCall(fs, policy, 'remove', [path, { recursive: true, force: true }]))
        .rejects.toMatchObject({ code: 'EACCES' })
      await expect(serveFilesystemCall(fs, policy, 'rename', [path, '/dsh/workspace/out']))
        .rejects.toMatchObject({ code: 'EACCES' })
    }
    // Reads remain allowed and expose the sentinel only.
    const read = await serveFilesystemCall(fs, policy, 'readBytes', ['/dsh/home/.credentials.yaml']) as Uint8Array
    expect(new TextDecoder().decode(read)).toContain(VAULT_SENTINEL)
  })

  it('keeps xterm packages out of the host worker entry in built assets when present', () => {
    const dir = resolve(process.cwd(), 'dist', 'public', 'assets')
    if (!existsSync(dir)) return
    const files = readdirSync(dir).filter(name => name.startsWith('index-') && name.endsWith('.js'))
    const host = files.find(name => readFileSync(resolve(dir, name), 'utf8').includes('dsh-opfs-writer'))
    if (host === undefined) return
    const source = readFileSync(resolve(dir, host), 'utf8')
    expect(source).not.toMatch(/class\s+[A-Za-z_$][\w$]*\s*\{[^}]*CoreTerminal/u)
    expect(source).not.toContain('xterm-headless.js')
    const lazy = readdirSync(dir).filter(name => /^xterm-.*\.js$/u.test(name))
    expect(lazy.length).toBeGreaterThan(0)
  })
})

describe('browser terminal spawn xterm loading', () => {
  it('awaits ensureXtermLoaded before allocating and rejects aborted spawns', async () => {
    const subprocess = {
      terminalEnvironment: async () => ({ platform: 'posix' as const }),
      resolveExecutable: async () => '/bin/bash',
      spawnTerminal: async () => { throw new Error('unused') },
    } as unknown as SubprocessRuntime
    let release!: () => void
    const gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const ensureXtermLoaded = vi.fn(async () => { await gate })
    const dispose = installBrowserTerminal(subprocess, {
      runPython: fakeRunPython(),
      getVfs: () => vfs,
      createWorker: () => new FakeShellWorker(),
      ensureXtermLoaded,
    })
    const spec: SubprocessTerminalSpawnSpec = {
      argv: ['/bin/bash', '-i'], cwd: CWD, env: {}, rows: 24, cols: 80,
      terminalType: 'xterm-256color', graceMs: 1000,
    }
    const pending = subprocess.spawnTerminal(spec)
    expect(ensureXtermLoaded).toHaveBeenCalledTimes(1)
    release()
    const handle = await pending
    await handle.terminate()
    dispose()
    const aborted = new AbortController()
    aborted.abort(new Error('aborted'))
    const dispose2 = installBrowserTerminal(subprocess, {
      runPython: fakeRunPython(),
      getVfs: () => vfs,
      ensureXtermLoaded: async () => {},
    })
    await expect(subprocess.spawnTerminal({ ...spec, signal: aborted.signal })).rejects.toThrow('aborted')
    dispose2()
  })
})
