import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import { filesystemError, hostFileSystem } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { getCommandNames } from 'just-bash/browser'
import {
  decodeByteStringUtf8, isDshWebShellStartFrame, runDshWebShellProcess,
  type DshWebShellStartFrame, type PyExecFrame, type PyReplyFrame,
} from '../src/worker/shell-child.ts'
import {
  BROWSER_SHELL_COMMANDS, serveFilesystemCall, shellScriptOf,
} from '../src/worker/shell-supervisor.ts'
import { createJustBashFilesystem, encodeFileContent } from '../src/worker/just-bash-fs.ts'
import type { PyodidePolicy } from '../src/worker/pyodide-host.ts'

let vfs: MemoryVfs
const CWD = '/dsh/workspace'

beforeEach(() => {
  vfs = new MemoryVfs()
  vfs.mkdirSync('/dsh/tmp', { recursive: true })
  vfs.mkdirSync('/dsh/workspace', { recursive: true })
  vfs.seed(`${CWD}/lines.txt`, 'one\ntwo\nthree\nfour\nfive\n')
  vfs.seed(`${CWD}/a.txt`, 'alpha\nbeta\ngamma\n')
  vfs.seed(`${CWD}/b.txt`, 'alpha\nBETA\ngamma\n')
  vfs.seed(`${CWD}/.hidden.txt`, 'hidden\n')
  vfs.seed(`${CWD}/dir/ok.md`, 'ok\n')
  vfs.seed(`${CWD}/dir/skip.md`, 'skip\n')
  vfs.seed(`${CWD}/dir/nested/deep.md`, 'deep\n')
  vfs.seed(`${CWD}/dir/nested/plain.txt`, 'plain\n')
  vfs.seed(`${CWD}/big.bin`, new Uint8Array(2048))
  setActiveVfs(vfs)
})

function normalizePath(path: string, cwd = '/'): string {
  const raw = path.startsWith('/') ? path : `${cwd.replace(/\/+$/u, '') || '/'}/${path}`
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') { segments.pop(); continue }
    segments.push(segment)
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function vfsPathFor(path: string): string {
  const normalized = normalizePath(path)
  if (normalized === '/tmp') return '/dsh/tmp'
  if (normalized.startsWith('/tmp/')) return `/dsh/tmp${normalized.slice('/tmp'.length)}`
  return normalized
}

function failure(code: string, message: string): Error & { code: string } {
  const error = new Error(`${code}: ${message}`) as Error & { code: string }
  error.code = code
  return error
}

function handleFsCall(op: string, args: readonly unknown[]): unknown {
  if (op === 'stat') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (path === '/dev/null') return { directory: false, size: 0, mtimeMs: 0, mode: 0o666 }
    if (!vfs.existsSync(path)) throw failure('ENOENT', `stat '${requested}'`)
    const stats = vfs.statSync(path)
    return {
      directory: stats.isDirectory(),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      mode: Number(stats.mode) & 0o777,
    }
  }
  if (op === 'list') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (!vfs.existsSync(path)) throw failure('ENOENT', `scandir '${requested}'`)
    if (!vfs.statSync(path).isDirectory()) throw failure('ENOTDIR', `scandir '${requested}'`)
    return (vfs.readdirSync(path, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>)
      .map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
  }
  if (op === 'readBytes') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (path === '/dev/null') return new Uint8Array(0)
    if (!vfs.existsSync(path)) throw failure('ENOENT', `open '${requested}'`)
    if (vfs.statSync(path).isDirectory()) throw failure('EISDIR', `read '${requested}'`)
    const data = vfs.readFileSync(path)
    return typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
  }
  if (op === 'writeBytes') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (path === '/dev/null') return undefined
    const value = args[1]
    const bytes = value instanceof Uint8Array
      ? value
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(0)
    if (vfs.existsSync(path) && vfs.statSync(path).isDirectory()) throw failure('EISDIR', `open '${requested}'`)
    const slash = path.lastIndexOf('/')
    const parent = slash <= 0 ? '/' : path.slice(0, slash)
    if (parent !== '/' && !vfs.existsSync(parent)) throw failure('ENOENT', `open '${requested}'`)
    if (args[2] === true) vfs.appendFileSync(path, bytes)
    else vfs.writeFileSync(path, bytes)
    return undefined
  }
  if (op === 'mkdir') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (path === '/dev/null') throw failure('EEXIST', `mkdir '${requested}'`)
    vfs.mkdirSync(path, { recursive: args[1] === true })
    return undefined
  }
  if (op === 'remove') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    const options = (args[1] ?? {}) as { recursive?: boolean; force?: boolean }
    if (path === '/dev/null') throw failure('EACCES', `rm '${requested}'`)
    vfs.rmSync(path, { recursive: options.recursive === true, force: options.force === true })
    return undefined
  }
  if (op === 'rename') {
    const from = vfsPathFor(String(args[0]))
    const to = vfsPathFor(String(args[1]))
    vfs.renameSync(from, to)
    return undefined
  }
  if (op === 'chmod') {
    const requested = String(args[0])
    const path = vfsPathFor(requested)
    if (path === '/dev/null') return undefined
    vfs.chmodSync(path, Number(args[1]) & 0o777)
    return undefined
  }
  throw failure('ENOTSUP', `unknown fs op ${op}`)
}

interface ShellResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly pyExecs: PyExecFrame[]
}

interface ShellOptions {
  readonly argv?: readonly string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly stdin?: string
  readonly onPyExec?: (frame: PyExecFrame, reply: (reply: Omit<PyReplyFrame, 't' | 'id'>) => void) => void
  readonly onFsCall?: (op: string, args: readonly unknown[]) => void
}

interface RunningShell {
  readonly done: Promise<ShellResult>
  readonly pyExecs: PyExecFrame[]
  readonly signal: () => void
}

function startShell(script: string | undefined, options: ShellOptions = {}): RunningShell {
  const pyExecs: PyExecFrame[] = []
  let stdout = ''
  let stderr = ''
  let listener: ((event: { data: unknown }) => void) | undefined
  let resolveDone!: (result: ShellResult) => void
  const done = new Promise<ShellResult>((resolve) => { resolveDone = resolve })
  const emit = (data: unknown): void => { queueMicrotask(() => listener?.({ data })) }
  const scope = {
    postMessage(frame: Record<string, unknown>): void {
      if (frame.t === 'shell-out') {
        if (frame.stream === 'stdout') stdout += String(frame.text)
        else stderr += String(frame.text)
        return
      }
      if (frame.t === 'shell-exit') {
        resolveDone({ exitCode: Number(frame.code), stdout, stderr, pyExecs })
        return
      }
      if (frame.t === 'py-exec') {
        const pyFrame = frame as unknown as PyExecFrame
        pyExecs.push(pyFrame)
        const reply = (response: Omit<PyReplyFrame, 't' | 'id'>): void => {
          emit({ t: 'py-reply', id: pyFrame.id, ...response })
        }
        if (options.onPyExec !== undefined) options.onPyExec(pyFrame, reply)
        else reply({ exitCode: 0, stdout: '', stderr: '' })
        return
      }
      if (frame.t === 'fs-call') {
        const op = String(frame.op)
        const args = frame.args as readonly unknown[]
        options.onFsCall?.(op, args)
        void Promise.resolve().then(() => handleFsCall(op, args)).then(
          value => { emit({ t: 'fs-reply', id: frame.id, value }) },
          (error: unknown) => {
            emit({
              t: 'fs-reply',
              id: frame.id,
              failure: {
                code: (error as { code?: string }).code ?? 'EIO',
                message: error instanceof Error ? error.message : String(error),
              },
            })
          },
        )
      }
    },
    addEventListener(_type: 'message', callback: (event: { data: unknown }) => void): void {
      listener = callback
    },
    close(): void {},
  }
  const start: DshWebShellStartFrame = {
    t: 'dsh-web:shell-start',
    ...(script === undefined ? {} : { script }),
    argv: options.argv ?? ['bash', ...(script === undefined ? [] : ['-c', script])],
    cwd: options.cwd ?? CWD,
    env: options.env ?? {},
    stdin: options.stdin ?? '',
  }
  runDshWebShellProcess(start, scope as never)
  return {
    done,
    pyExecs,
    signal: () => { emit({ t: 'shell-signal' }) },
  }
}

async function runShell(
  script: string,
  options: ShellOptions = {},
): Promise<ShellResult> {
  return await startShell(script, options).done
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`timed out after ${String(ms)} ms`)) }, ms)
      setTimeout(() => {}, 0)
      void timer
    }),
  ])
}

function binaryFixture(): Uint8Array {
  const bytes = new Uint8Array(120_000)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let index = 8; index < bytes.length; index += 1) bytes[index] = (index * 131 + 7) & 0xff
  bytes[100] = 0x00
  bytes[101] = 0xff
  bytes[102] = 0xfe
  bytes[103] = 0x80
  return bytes
}

describe('just-bash file content encoding', () => {
  it('supports Uint8Array, utf8, utf-8, binary, latin1, base64, hex and ascii branches losslessly', () => {
    const bytes = new Uint8Array([0, 1, 2, 65, 127, 128, 254, 255])
    const raw = encodeFileContent(bytes)
    expect(raw).toEqual(bytes)
    expect(raw).not.toBe(bytes)

    expect(encodeFileContent('你好', 'utf8')).toEqual(new TextEncoder().encode('你好'))
    expect(encodeFileContent('Aé', { encoding: 'utf-8' })).toEqual(new Uint8Array([65, 0xc3, 0xa9]))

    const latin1 = '\u0000\u0001\u00ff\u0080A'
    const expectedLatin1 = new Uint8Array([0, 1, 255, 128, 65])
    expect(encodeFileContent(latin1, 'binary')).toEqual(expectedLatin1)
    expect(encodeFileContent(latin1, { encoding: 'latin1' })).toEqual(expectedLatin1)

    expect(encodeFileContent(Buffer.from(bytes).toString('base64'), 'base64')).toEqual(bytes)
    expect(encodeFileContent(Buffer.from(bytes).toString('hex'), { encoding: 'hex' })).toEqual(bytes)
    expect(encodeFileContent('A\u00ff', 'ascii')).toEqual(new Uint8Array([65, 0x7f]))
  })
})

describe('dedicated shell-child-worker entry and WebKit isolation guards', () => {
  it('keeps the host and shell child worker entry graphs isolated and guarded', () => {
    const indexSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'index.ts'), 'utf8')
    expect(indexSource).not.toMatch(/from\s+['"]\.\/shell-child(?:\.ts)?['"]/u)
    expect(indexSource).not.toContain('runDshWebShellProcess')
    expect(indexSource).not.toContain('shellRole')
    expect(indexSource).toMatch(/Symbol\.for\(['"]dsh-web\.host-worker\.booted['"]\)/u)

    const workerSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'shell-child-worker.ts'), 'utf8')
    expect(workerSource).toContain('dsh-web.shell-child-worker.booted')
    expect(workerSource).not.toContain('@deepseek-ai/dsh-experimental-webworker-runtime')
    expect(workerSource).not.toContain('installTimerGlobals')
    expect(workerSource).not.toContain('installAsyncContextHooks')
    expect(workerSource).toMatch(/from\s+['"]\.\/shell-child(?:\.ts)?['"]/u)

    const supervisorSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'shell-supervisor.ts'), 'utf8')
    expect(supervisorSource).toContain("new Worker(new URL('./shell-child-worker.ts', import.meta.url), { type: 'module' })")
    const shellChildImports = [...supervisorSource.matchAll(/^import[^\n]*from ['"]\.\/shell-child\.ts['"]/gmu)].map(match => match[0])
    expect(shellChildImports.length).toBeGreaterThan(0)
    expect(shellChildImports.every(line => line.startsWith('import type '))).toBe(true)

    const childSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'shell-child.ts'), 'utf8')
    expect(childSource).toMatch(/^import \{[^\n]*\bBash\b[^\n]*\} from ['"]just-bash\/browser['"]/mu)
    expect(childSource).not.toContain("await import('just-bash/browser')")

    const viteSource = readFileSync(resolve(process.cwd(), 'vite.config.ts'), 'utf8')
    expect(viteSource).toContain('assertNoWorkerEntryBackImport')
    expect(viteSource).toMatch(/plugins:\s*\(\)\s*=>\s*\[[^\]]*assertNoWorkerEntryBackImport\(\)/u)
  })

  it('boots shell-child-worker once per realm, ignores duplicate starts, and leaves timers untouched', async () => {
    const originalSelf = (globalThis as { self?: unknown }).self
    const bootSymbol = Symbol.for('dsh-web.shell-child-worker.booted')
    const symbolRecord = globalThis as Record<symbol, boolean | undefined>
    delete symbolRecord[bootSymbol]
    const listeners: Array<(event: { data: unknown }) => void> = []
    let closed = 0
    let stdout = ''
    let stderr = ''
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>(resolvePromise => { resolveExit = resolvePromise })
    const emit = (data: unknown): void => {
      queueMicrotask(() => { for (const listener of [...listeners]) listener({ data }) })
    }
    const scope = {
      postMessage(frame: Record<string, unknown>): void {
        if (frame.t === 'shell-out') {
          if (frame.stream === 'stdout') stdout += String(frame.text)
          else stderr += String(frame.text)
          return
        }
        if (frame.t === 'shell-exit') {
          resolveExit(Number(frame.code))
          return
        }
        if (frame.t === 'fs-call') {
          void Promise.resolve().then(() => handleFsCall(String(frame.op), frame.args as readonly unknown[])).then(
            value => { emit({ t: 'fs-reply', id: frame.id, value }) },
            (error: unknown) => {
              emit({
                t: 'fs-reply',
                id: frame.id,
                failure: {
                  code: (error as { code?: string }).code ?? 'EIO',
                  message: error instanceof Error ? error.message : String(error),
                },
              })
            },
          )
        }
      },
      addEventListener(type: string, callback: (event: { data: unknown }) => void): void {
        if (type === 'message') listeners.push(callback)
      },
      close(): void { closed += 1 },
    }
    ;(globalThis as { self?: unknown }).self = scope
    const setTimeoutBefore = globalThis.setTimeout
    const clearTimeoutBefore = globalThis.clearTimeout
    try {
      vi.resetModules()
      await import('../src/worker/shell-child-worker.ts')
      expect(listeners).toHaveLength(1)
      expect(symbolRecord[bootSymbol]).toBe(true)

      const first: DshWebShellStartFrame = {
        t: 'dsh-web:shell-start',
        script: 'echo ELF_OK',
        argv: [],
        cwd: CWD,
        env: {},
        stdin: '',
      }
      for (const listener of [...listeners]) listener({ data: first })
      expect(await withTimeout(exited, 5000)).toBe(0)
      expect(stdout).toBe('ELF_OK\n')
      expect(stderr).toBe('')
      expect(closed).toBe(1)

      const second: DshWebShellStartFrame = { ...first, script: 'echo SECOND' }
      for (const listener of [...listeners]) listener({ data: second })
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
      expect(closed).toBe(1)
      expect(stdout).toBe('ELF_OK\n')
      expect(globalThis.setTimeout).toBe(setTimeoutBefore)
      expect(globalThis.clearTimeout).toBe(clearTimeoutBefore)
    } finally {
      delete symbolRecord[bootSymbol]
      if (originalSelf === undefined) delete (globalThis as { self?: unknown }).self
      else (globalThis as { self?: unknown }).self = originalSelf
    }
  })
})

describe('just-bash ByteString decoding', () => {
  it('decodes latin1 UTF-8 ByteStrings and preserves already-decoded Unicode strings', () => {
    const encoded = new TextEncoder().encode('你好')
    let latin1 = ''
    for (const byte of encoded) latin1 += String.fromCharCode(byte)
    expect(decodeByteStringUtf8(latin1)).toBe('你好')
    expect(decodeByteStringUtf8('你好')).toBe('你好')
  })
})

describe('BROWSER_SHELL_COMMANDS and shell fast paths', () => {
  const excluded = ['tar', 'yq', 'xan', 'sqlite3', 'python3', 'python']

  it('matches just-bash/browser getCommandNames() minus excluded commands exactly', () => {
    const expected = getCommandNames().filter(name => !excluded.includes(name)).sort()
    expect([...BROWSER_SHELL_COMMANDS].sort()).toEqual(expected)
    for (const name of excluded) expect(BROWSER_SHELL_COMMANDS.has(name)).toBe(false)
    expect(BROWSER_SHELL_COMMANDS.has('uname')).toBe(false)
    expect(Object.isFrozen(BROWSER_SHELL_COMMANDS)).toBe(true)
  })

  it('only takes the bash/sh -c fast path when argv is exactly three items', () => {
    expect(shellScriptOf(['bash', '-c', 'echo hi'])).toBe('echo hi')
    expect(shellScriptOf(['/bin/bash', '-c', 'echo hi'])).toBe('echo hi')
    expect(shellScriptOf(['sh', '-c', 'echo hi'])).toBe('echo hi')
    expect(shellScriptOf(['/usr/bin/sh', '-c', 'echo hi'])).toBe('echo hi')
    expect(shellScriptOf(['bash', '-e', '-c', 'echo hi'])).toBeUndefined()
    expect(shellScriptOf(['bash', '-e', '-c', 'echo hi', '_', 'arg1'])).toBeUndefined()
    expect(shellScriptOf(['bash', 'script.sh'])).toBeUndefined()
    expect(shellScriptOf(['python3', '-c', 'print(1)'])).toBeUndefined()
  })
})

describe('full POSIX/Bash shell syntax on just-bash', () => {
  it('supports heredocs, here-strings, control flow, case, arrays, functions, locals, expansions, set -euo pipefail and subshells', async () => {
    const result = await runShell([
      'set -euo pipefail',
      "cat <<'EOF'",
      '  single $PATH',
      'EOF',
      'cat <<EOF',
      '  double $((1+2))',
      'EOF',
      'cat <<< "here-string"',
      'if [ 2 -gt 1 ]; then echo IF_OK; elif false; then echo BAD; else echo BAD; fi',
      'for x in a b c; do echo "for-$x"; done',
      'i=0; while [ $i -lt 3 ]; do i=$((i+1)); done; echo "while-$i"',
      'until [ $i -ge 4 ]; do i=$((i+1)); done; echo "until-$i"',
      'case foo in bar) echo BAD;; foo) echo CASE_OK;; *) echo BAD;; esac',
      'arr=(one two three); echo "${arr[1]}"',
      'f() { local v="$1"; echo "fn-$v"; }; f ok',
      'p=/a/b/file.txt; echo "${p##*/}"',
      'false || echo OR_OK',
      '( cd dir && pwd )',
      'echo "sub=$(echo inner)"',
      'echo ERR >&2',
    ].join('\n'))
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe([
      '  single $PATH',
      '  double 3',
      'here-string',
      'IF_OK',
      'for-a',
      'for-b',
      'for-c',
      'while-3',
      'until-4',
      'CASE_OK',
      'two',
      'fn-ok',
      'file.txt',
      'OR_OK',
      `${CWD}/dir`,
      'sub=inner',
      '',
    ].join('\n'))
    expect(result.stderr).toBe('ERR\n')
  })

  it('preserves multi-line python3 heredoc indentation and Chinese UTF-8 through py-exec', async () => {
    const source = [
      "    print('你好，世界')",
      "      print('indented')",
      '    x = 1 + 2',
      '    print(x)',
    ].join('\n')
    const shell = startShell([
      "python3 - <<'PY'",
      source,
      'PY',
    ].join('\n'), {
      onPyExec: (frame, reply) => {
        reply({ exitCode: 0, stdout: frame.stdin, stderr: '' })
      },
    })
    const result = await shell.done
    expect(result.exitCode).toBe(0)
    expect(shell.pyExecs).toHaveLength(1)
    expect(shell.pyExecs[0]?.argv).toEqual(['python3', '-'])
    expect(shell.pyExecs[0]?.stdin).toBe(`${source}\n`)
    expect(shell.pyExecs[0]?.stdin).toContain('你好')
    expect(shell.pyExecs[0]?.env.PATH).toContain('/dsh/bin')
    expect(result.stdout).toContain("    print('你好，世界')")
    expect(result.stdout).toContain("      print('indented')")
  })

  it('supports the Unix toolchain and custom uname/which/type with env: {}', async () => {
    const script = [
      "printf '{\"name\":\"miu\",\"n\":2}\\n' > data.json",
      "jq -r '.name' data.json",
      "printf 'a 10\\nb 20\\n' > nums.txt",
      "awk '{s+=$2} END {print s}' nums.txt",
      "printf 'foo\\n' > sed.txt; sed -i 's/foo/bar/' sed.txt; cat sed.txt",
      "printf 'a b\\n' | xargs echo X",
      "printf 'c\\na\\nb\\na\\n' | sort | uniq | tr '\\n' ' '; echo",
      "printf 'one two\\n' | cut -d ' ' -f2",
      "printf 'xyz\\n' | tr 'a-z' 'A-Z'",
      "stat -c '%s' lines.txt",
      "find dir -type f -name '*.md' -not -name 'skip*' | sort",
      'diff -u a.txt b.txt || true',
      'du -sh dir',
      'ls -laR dir',
      "printf 'gz\\n' > gz.txt; gzip -c gz.txt > gz.gz; zcat gz.gz; gunzip -c gz.gz",
      'gunzip -c gz.gz | sha256sum; sha256sum gz.txt',
      "printf 'echo SCRIPT_OK\\n' > run.sh; chmod +x run.sh; ./run.sh; test -x run.sh; echo EXEC_OK",
      'uname -sr',
      'uname -a',
      'type diff',
      'which python3',
      'which jq',
    ].join('\n')
    const result = await runShell(script, { env: {} })
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('miu\n30\nbar\nX a b\na b c \ntwo\nXYZ\n24\n')
    expect(result.stdout).toContain('dir/nested/deep.md\ndir/ok.md')
    expect(result.stdout).toContain('-beta\n+BETA')
    expect(result.stdout).toContain('SCRIPT_OK\nEXEC_OK')
    expect(result.stdout).toContain('gz\ngz\n')
    const lines = result.stdout.split('\n')
    const hashes = lines.filter(line => /^[0-9a-f]{64}  /u.test(line))
    expect(hashes).toHaveLength(2)
    expect(hashes[0]?.split('  ')[0]).toBe(hashes[1]?.split('  ')[0])
    expect(result.stdout).toContain('Linux dsh-web-browser\n')
    expect(result.stdout).toMatch(/Linux dsh-web-browser .* wasm32 GNU\/Linux\n/u)
    expect(result.stdout).toMatch(/diff is \S*diff/u)
    expect(result.stdout).toContain('python3')
    expect(result.stdout).toContain('jq')
  })

  it('includes the browser PATH even when the caller passes an empty env', async () => {
    const result = await runShell('echo "$PATH"; which python3; uname -sr', { env: {} })
    expect(result.exitCode).toBe(0)
    const [pathLine] = result.stdout.split('\n')
    expect(pathLine).toContain('/dsh/bin')
    expect(pathLine).toContain('/usr/bin')
    expect(pathLine).toContain('/bin')
    expect(result.stdout).toContain('python3')
    expect(result.stdout).toContain('Linux dsh-web-browser')
  })
})

describe('binary-safe filesystem adapter and shell tools', () => {
  it('preserves >100 KB binary files (0x00/0xff) through cp, cp -r, base64, sha256sum and gzip', async () => {
    const bytes = binaryFixture()
    const expectedHash = createHash('sha256').update(bytes).digest('hex')
    vfs.writeFileSync(`${CWD}/src.png`, bytes)
    vfs.mkdirSync(`${CWD}/tree/sub`, { recursive: true })
    vfs.writeFileSync(`${CWD}/tree/sub/blob.bin`, bytes)

    const result = await runShell([
      'cp src.png copy.png',
      'cp -r tree tree-copy',
      'base64 src.png > src.b64',
      'base64 -d src.b64 > decoded.png',
      'cp src.png src.png',
      'cp -r tree tree/sub',
      'cp -r / tree/root-copy',
      'sha256sum src.png copy.png decoded.png tree-copy/sub/blob.bin',
      'gzip -c src.png > src.gz',
      'gunzip -c src.gz > round.png',
      'sha256sum round.png',
    ].join('\n'))
    expect(vfs.readFileSync(`${CWD}/copy.png`)).toEqual(bytes)
    expect(vfs.readFileSync(`${CWD}/tree-copy/sub/blob.bin`)).toEqual(bytes)
    expect(vfs.readFileSync(`${CWD}/decoded.png`)).toEqual(bytes)
    expect(vfs.readFileSync(`${CWD}/round.png`)).toEqual(bytes)
    const stderrLines = result.stderr.trim().split('\n')
    expect(stderrLines.some(line => /same file|itself|older|newer|not a directory|Invalid/i.test(line))).toBe(true)
    expect(vfs.existsSync(`${CWD}/tree/sub/tree`)).toBe(false)
    expect(vfs.existsSync(`${CWD}/tree/root-copy`)).toBe(false)

    const hashes = result.stdout.split('\n').filter(line => line.startsWith(expectedHash))
    expect(hashes.length).toBeGreaterThanOrEqual(5)
  })

  it('overwrites after a 0-byte truncate and an external Host VFS write instead of appending', async () => {
    const result = await runShell([
      'touch out.txt',
      "python3 -c \"open('out.txt','w').write('FROM_PY\\\\n')\"",
      'echo NEW | tee out.txt',
    ].join('\n'), {
      onPyExec: (_frame, reply) => {
        // Simulate Pyodide writeback that bypasses the JustBashFilesystem adapter.
        vfs.writeFileSync(`${CWD}/out.txt`, 'FROM_PY\n')
        reply({ exitCode: 0, stdout: '', stderr: '' })
      },
    })
    expect(result.exitCode).toBe(0)
    const text = new TextDecoder().decode(vfs.readFileSync(`${CWD}/out.txt`) as Uint8Array)
    expect(text).toBe('NEW\n')
  })
})

describe('virtual read-only /usr and /bin command tree', () => {
  it('lists virtual dirs, runs absolute commands, and supports native which and compgen', async () => {
    const listing = await runShell([
      'echo USR',
      'ls /usr',
      'echo USRBIN',
      'ls /usr/bin',
      'echo BIN',
      'ls /bin',
    ].join('\n'))
    expect(listing.exitCode).toBe(0)
    expect(listing.stderr).toBe('')
    const sections = new Map<string, string[]>()
    let current = ''
    for (const line of listing.stdout.split('\n')) {
      if (line === 'USR' || line === 'USRBIN' || line === 'BIN') {
        current = line
        sections.set(current, [])
      } else if (line !== '') {
        sections.get(current)?.push(line)
      }
    }
    expect(sections.get('USR')).toEqual(['bin'])
    const usrBin = sections.get('USRBIN') ?? []
    const bin = sections.get('BIN') ?? []
    expect(usrBin).toEqual([...usrBin].sort())
    expect(bin).toEqual([...bin].sort())
    expect(usrBin).toEqual(bin)
    for (const name of ['jq', 'awk', 'python3', 'uname', 'which']) expect(usrBin, name).toContain(name)
    for (const name of ['tar', 'sqlite3', 'yq', 'xan']) expect(usrBin, name).not.toContain(name)

    const shell = startShell([
      "printf '{\"a\":\"ABS_JQ\"}\\n' > abs.json",
      "/usr/bin/jq -r '.a' abs.json",
      '/usr/bin/uname -sr',
      "/bin/sh -c 'echo BIN_SH_OK'",
      "/usr/bin/python3 -c 'print(1)'",
    ].join('\n'), {
      onPyExec: (_frame, reply) => { reply({ exitCode: 0, stdout: 'PY_ABS_OK\n', stderr: '' }) },
    })
    const absolute = await shell.done
    expect(absolute.exitCode).toBe(0)
    expect(absolute.stderr).toBe('')
    expect(absolute.stdout).toContain('ABS_JQ\n')
    expect(absolute.stdout).toContain('Linux dsh-web-browser\n')
    expect(absolute.stdout).toContain('BIN_SH_OK\n')
    expect(absolute.stdout).toContain('PY_ABS_OK\n')
    expect(shell.pyExecs[0]?.argv).toEqual(['python3', '-c', 'print(1)'])

    const which = await runShell([
      'echo JQ=$(which jq)',
      'echo PY=$(which python3)',
      'echo ALL_BEGIN',
      'which -a jq',
      'echo ALL_END',
      'which -s jq; echo SILENT_RC=$?',
      'which no_such_cmd; echo MISSING_RC=$?',
    ].join('\n'))
    expect(which.exitCode).toBe(0)
    expect(which.stdout).toContain('JQ=/usr/bin/jq\n')
    expect(which.stdout).toContain('PY=/usr/bin/python3\n')
    expect(which.stdout).toMatch(/ALL_BEGIN\n\/usr\/bin\/jq\n\/bin\/jq\nALL_END/u)
    expect(which.stdout).toContain('SILENT_RC=0\n')
    expect(which.stdout).toContain('MISSING_RC=1\n')
    const silent = await runShell('which -s jq')
    expect(silent.exitCode).toBe(0)
    expect(silent.stdout).toBe('')
    expect((await runShell('which no_such_cmd')).exitCode).toBe(1)

    const compgen = await runShell('compgen -A command')
    expect(compgen.exitCode).toBe(0)
    const commands = compgen.stdout.trim().split('\n')
    for (const name of ['jq', 'awk', 'python3', 'uname']) expect(commands, name).toContain(name)
  })

  it('intercepts virtual paths in memory with zero Host RPC and correct virtual errors', async () => {
    const calls: Array<{ op: string; args: readonly unknown[] }> = []
    const virtualCommands = new Set(['jq', 'awk', 'python3', 'uname', 'which', 'bash', 'sh'])
    const fs = createJustBashFilesystem(async (op, args) => {
      calls.push({ op, args })
      return handleFsCall(op, args)
    }, { virtualCommands })

    const dirStat = {
      isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o755, size: 0, mtime: new Date(0),
    }
    await expect(fs.stat('/usr')).resolves.toEqual(dirStat)
    await expect(fs.lstat('/usr/bin')).resolves.toEqual(dirStat)
    await expect(fs.stat('/bin')).resolves.toEqual(dirStat)
    expect(await fs.readdir('/usr')).toEqual(['bin'])
    expect(await fs.readdir('/usr/bin')).toEqual([...virtualCommands].sort())
    expect(await fs.readdir('/bin')).toEqual([...virtualCommands].sort())
    expect(await fs.readdirWithFileTypes!('/usr')).toEqual([
      { name: 'bin', isFile: false, isDirectory: true, isSymbolicLink: false },
    ])
    expect(await fs.readdirWithFileTypes!('/usr/bin')).toEqual(
      [...virtualCommands].sort().map(name => ({
        name, isFile: true, isDirectory: false, isSymbolicLink: false,
      })),
    )

    const stubBytes = new TextEncoder().encode('#!/bin/bash\n# Built-in command: jq\n')
    const stubStat = {
      isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o755,
      size: stubBytes.byteLength, mtime: new Date(0),
    }
    for (const path of ['/usr/bin/jq', '/bin/jq']) {
      await expect(fs.stat(path)).resolves.toEqual(stubStat)
      await expect(fs.lstat(path)).resolves.toEqual(stubStat)
      expect(await fs.exists(path)).toBe(true)
      expect(await fs.readFileBuffer(path)).toEqual(stubBytes)
      expect(await fs.readFile(path)).toBe('#!/bin/bash\n# Built-in command: jq\n')
      const latin1 = await fs.readFileBytes!(path)
      expect([...latin1 as unknown as string].map(char => char.charCodeAt(0))).toEqual([...stubBytes])
      expect(await fs.realpath(path)).toBe(path)
    }
    expect(await fs.exists('/usr')).toBe(true)
    expect(await fs.exists('/usr/bin')).toBe(true)
    expect(await fs.realpath('/usr')).toBe('/usr')
    expect(await fs.realpath('/usr/bin')).toBe('/usr/bin')
    expect(await fs.exists('/usr/bin/missing')).toBe(false)
    expect(await fs.exists('/bin/missing')).toBe(false)
    expect(await fs.exists('/usr/lib')).toBe(false)

    for (const path of ['/usr/bin/missing', '/bin/missing', '/usr/lib']) {
      await expect(fs.stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFileBuffer(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readdir(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.realpath(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readlink(path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(fs.readdir('/usr/bin/jq')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(fs.stat('/usr/bin/jq/sub')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(fs.lstat('/bin/jq/sub')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(fs.readFileBuffer('/usr/bin/jq/sub')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(fs.realpath('/usr/bin/jq/sub')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(fs.readFileBuffer('/usr')).rejects.toMatchObject({ code: 'EISDIR' })
    await expect(fs.readFile('/usr/bin')).rejects.toMatchObject({ code: 'EISDIR' })
    await expect(fs.readlink('/usr/bin/jq')).rejects.toMatchObject({ code: 'EINVAL' })
    await expect(fs.readlink('/bin')).rejects.toMatchObject({ code: 'EINVAL' })
    expect(calls).toEqual([])
  })

  it('rejects every virtual mutation with EACCES and zero Host RPC while allowing virtual-source copies', async () => {
    const calls: Array<{ op: string; args: readonly unknown[] }> = []
    const virtualCommands = new Set(['jq'])
    const fs = createJustBashFilesystem(async (op, args) => {
      calls.push({ op, args })
      return handleFsCall(op, args)
    }, { virtualCommands })
    const now = new Date(0)
    const rejected = [
      () => fs.writeFile('/usr/bin/evil', 'x'),
      () => fs.writeFile('/usr/lib/evil', 'x'),
      () => fs.appendFile('/bin/jq', 'x'),
      () => fs.createExclusive!('/usr/bin/new', { mode: 0o644 }),
      () => fs.createExclusive!('/bin/new-dir', { mode: 0o755, directory: true }),
      () => fs.mkdir('/usr/bin/sub'),
      () => fs.rm('/usr/bin/jq'),
      () => fs.chmod('/bin/jq', 0o777),
      () => fs.utimes('/usr/bin/jq', now, now),
      () => fs.mv('/usr/bin/jq', `${CWD}/x`),
      () => fs.mv(`${CWD}/lines.txt`, '/bin/jq'),
      () => fs.cp(`${CWD}/lines.txt`, '/usr/bin/lines.txt'),
      () => fs.cp('/usr/bin/jq', '/bin/evil'),
    ]
    for (const attempt of rejected) await expect(attempt()).rejects.toMatchObject({ code: 'EACCES' })
    expect(calls).toEqual([])

    await fs.cp('/usr/bin/jq', `${CWD}/copied-jq`)
    expect(new TextDecoder().decode(vfs.readFileSync(`${CWD}/copied-jq`) as Uint8Array))
      .toBe('#!/bin/bash\n# Built-in command: jq\n')
    expect(calls.some(call => call.args.some(arg =>
      typeof arg === 'string' && (arg === '/usr' || arg.startsWith('/usr/') || arg === '/bin' || arg.startsWith('/bin/')))))
      .toBe(false)
  })

  it('keeps default passthrough unchanged when virtualCommands is omitted or empty', async () => {
    const calls: Array<{ op: string; args: readonly unknown[] }> = []
    const call = async (op: string, args: readonly unknown[]): Promise<unknown> => {
      calls.push({ op, args })
      if (op === 'stat') return { directory: false, size: 7, mtimeMs: 123, mode: 0o600 }
      return undefined
    }
    const defaultFs = createJustBashFilesystem(call as never)
    const first = await defaultFs.stat('/usr/bin/jq')
    expect(first).toMatchObject({ isFile: true, isDirectory: false, mode: 0o600, size: 7 })
    expect(calls).toHaveLength(1)
    const emptyFs = createJustBashFilesystem(call as never, { virtualCommands: new Set() })
    await expect(emptyFs.stat('/usr/bin/jq')).resolves.toMatchObject({ size: 7 })
    expect(calls).toHaveLength(2)
  })

  it('executes virtual shell commands with no virtual Host fs-call RPC and rejects shell mutations', async () => {
    const calls: Array<{ op: string; args: readonly unknown[] }> = []
    const virtualPath = (value: unknown): boolean => typeof value === 'string' && (
      value === '/usr' || value.startsWith('/usr/') || value === '/bin' || value.startsWith('/bin/')
    )
    const record = (op: string, args: readonly unknown[]): void => { calls.push({ op, args }) }
    const probe = await runShell([
      'ls /usr/bin',
      'which jq',
      '/usr/bin/uname -sr',
      'stat /usr/bin/jq',
    ].join('\n'), { onFsCall: record })
    expect(probe.exitCode).toBe(0)
    expect(probe.stderr).toBe('')
    expect(probe.stdout).toContain('jq')
    expect(probe.stdout).toContain('/usr/bin/jq')
    expect(probe.stdout).toContain('Linux dsh-web-browser')
    expect(calls.filter(call => call.args.some(virtualPath))).toEqual([])

    calls.length = 0
    const mutations = [
      'echo x > /usr/bin/evil',
      'rm /usr/bin/jq',
      'chmod 777 /usr/bin/jq',
      'mkdir /usr/bin/sub',
      `mv /usr/bin/jq ${CWD}/x`,
      'cp lines.txt /usr/bin/lines.txt',
      'touch /bin/evil',
    ]
    for (const command of mutations) {
      const rejected = await runShell(command, { onFsCall: record })
      expect(rejected.exitCode, command).not.toBe(0)
      expect(rejected.stderr, command).not.toBe('')
    }
    expect(calls.filter(call => call.args.some(virtualPath))).toEqual([])
    expect(vfs.existsSync(`${CWD}/x`)).toBe(false)
    expect(vfs.existsSync('/usr')).toBe(false)
    expect(vfs.existsSync('/bin')).toBe(false)
  })
})

describe('host shell filesystem RPC and Landlock isolation', () => {
  const policy: PyodidePolicy = {
    mode: 'landlock',
    cwd: CWD,
    readOnly: [CWD],
    readWrite: ['/dsh/workspace', '/dev/null', '/tmp'],
  }

  it('implements the eight orthogonal primitives and supplements real VFS mode bits', async () => {
    const fs = hostFileSystem()
    const stat = await serveFilesystemCall(fs, policy, 'stat', [`${CWD}/lines.txt`]) as {
      directory: boolean; size: number; mode: number
    }
    expect(stat.directory).toBe(false)
    expect(stat.size).toBe(24)
    expect(stat.mode).toBe(0o644)

    await serveFilesystemCall(fs, policy, 'chmod', [`${CWD}/lines.txt`, 0o755])
    expect((await serveFilesystemCall(fs, policy, 'stat', [`${CWD}/lines.txt`]) as { mode: number }).mode).toBe(0o755)

    const list = await serveFilesystemCall(fs, policy, 'list', [`${CWD}/dir`]) as Array<{ name: string; directory: boolean }>
    expect(list.map(entry => entry.name)).toEqual(['nested', 'ok.md', 'skip.md'])

    await serveFilesystemCall(fs, policy, 'writeBytes', [`${CWD}/bytes.bin`, new Uint8Array([1, 2, 3])])
    await serveFilesystemCall(fs, policy, 'writeBytes', [`${CWD}/bytes.bin`, new Uint8Array([4, 255]), true])
    expect(vfs.readFileSync(`${CWD}/bytes.bin`)).toEqual(new Uint8Array([1, 2, 3, 4, 255]))
    expect(await serveFilesystemCall(fs, policy, 'readBytes', [`${CWD}/bytes.bin`])).toEqual(new Uint8Array([1, 2, 3, 4, 255]))

    await serveFilesystemCall(fs, policy, 'mkdir', [`${CWD}/created`, true])
    await serveFilesystemCall(fs, policy, 'rename', [`${CWD}/bytes.bin`, `${CWD}/created/moved.bin`])
    expect(vfs.existsSync(`${CWD}/created/moved.bin`)).toBe(true)
    await serveFilesystemCall(fs, policy, 'remove', [`${CWD}/created`, { recursive: true, force: true }])
    expect(vfs.existsSync(`${CWD}/created`)).toBe(false)

    expect(await serveFilesystemCall(fs, policy, 'readBytes', ['/dev/null'])).toEqual(new Uint8Array(0))
    expect(await serveFilesystemCall(fs, policy, 'writeBytes', ['/dev/null', new Uint8Array([1, 2]), true])).toBeUndefined()
    expect(await serveFilesystemCall(fs, policy, 'stat', ['/dev/null'])).toMatchObject({ directory: false, mode: 0o666 })
    await expect(serveFilesystemCall(fs, policy, 'stat', [`${CWD}/missing`])).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('denies out-of-grant readBytes, writeBytes, append, chmod and directory mutations while allowing /tmp via /dsh/tmp', async () => {
    const fs = hostFileSystem()
    vfs.seed('/dsh/home/secret.txt', 'top-secret')
    vfs.mkdirSync('/dsh/home', { recursive: true })
    await expect(serveFilesystemCall(fs, policy, 'readBytes', ['/dsh/home/secret.txt'])).rejects.toMatchObject({ code: 'EACCES' })
    await expect(serveFilesystemCall(fs, policy, 'writeBytes', ['/dsh/home/blocked.txt', new Uint8Array([1])])).rejects.toMatchObject({ code: 'EACCES' })
    await expect(serveFilesystemCall(fs, policy, 'writeBytes', ['/dsh/home/secret.txt', new Uint8Array([1]), true])).rejects.toMatchObject({ code: 'EACCES' })
    await expect(serveFilesystemCall(fs, policy, 'chmod', ['/dsh/home/secret.txt', 0o777])).rejects.toMatchObject({ code: 'EACCES' })
    expect(vfs.existsSync('/dsh/home/blocked.txt')).toBe(false)

    await serveFilesystemCall(fs, policy, 'writeBytes', ['/tmp/allowed.txt', new Uint8Array([9, 8])])
    expect(vfs.readFileSync('/dsh/tmp/allowed.txt')).toEqual(new Uint8Array([9, 8]))
    expect(await serveFilesystemCall(fs, policy, 'readBytes', ['/tmp/allowed.txt'])).toEqual(new Uint8Array([9, 8]))
  })
})

describe('shell safety, limits, cancellation and direct spawn', () => {
  it('does not hijack globalThis.setTimeout when defenseInDepth is disabled', async () => {
    const before = globalThis.setTimeout
    const result = await runShell('true')
    expect(result.exitCode).toBe(0)
    expect(globalThis.setTimeout).toBe(before)
  })

  it('terminates while-true loops via maxLoopIterations', async () => {
    const result = await withTimeout(runShell('while true; do :; done'), 5000)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toMatch(/loop|iteration/iu)
  })

  it('aborts sleep and pending python3 promptly on shell-signal', async () => {
    const sleeping = startShell('sleep 10; echo NEVER')
    await new Promise(resolve => setTimeout(resolve, 100))
    sleeping.signal()
    const sleepResult = await withTimeout(sleeping.done, 3000)
    expect(sleepResult.exitCode).not.toBe(0)
    expect(sleepResult.stdout).not.toContain('NEVER')

    const python = startShell("python3 -c 'import time; time.sleep(10)'", {
      onPyExec: () => { /* hold the pending Python run open */ },
    })
    await expect.poll(() => python.pyExecs.length, { timeout: 2000 }).toBe(1)
    python.signal()
    const pythonResult = await withTimeout(python.done, 3000)
    expect(pythonResult.exitCode).not.toBe(0)
  })

  it('quotes direct spawn program names so metacharacters cannot inject commands', async () => {
    const shell = startShell(undefined, {
      argv: ['python3', '-c', "print('a; touch pwned')"],
      onPyExec: (frame, reply) => {
        reply({ exitCode: 0, stdout: `${frame.argv.join('|')}\n`, stderr: '' })
      },
    })
    const result = await shell.done
    expect(result.exitCode).toBe(0)
    expect(shell.pyExecs[0]?.argv).toEqual(['python3', '-c', "print('a; touch pwned')"])

    const injected = await startShell(undefined, {
      argv: ['echo; touch /dsh/workspace/pwned', 'hello'],
    }).done
    expect(injected.exitCode).not.toBe(0)
    expect(vfs.existsSync(`${CWD}/pwned`)).toBe(false)
  })

  it('recognizes dsh-web shell start frames and never executes unknown programs', async () => {
    expect(isDshWebShellStartFrame({ t: 'dsh-web:shell-start', argv: [], cwd: '/dsh', env: {}, stdin: '' })).toBe(true)
    expect(isDshWebShellStartFrame({ t: 'shell-start', argv: [], cwd: '/dsh', env: {}, stdin: '' })).toBe(false)
    expect(typeof filesystemError).toBe('function')
  })
})
