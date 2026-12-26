import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import { standardPrograms } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/programs/index.ts'
import { PYODIDE_INTEGRITY } from '../src/generated/vfs-integrity.ts'
import { expectedPyodideSha256, verifyPyodideResponse } from '../src/worker/fetch-guard.ts'
import { applySecurityHeaders, HTML_CSP } from '../src/gateway/app.ts'
import {
  PYODIDE_MAX_FILE_BYTES, PYODIDE_MAX_TOTAL_BYTES,
  applyPyodideWriteback, buildPyodideSnapshot, createPyodideAssetLoader, installTmpAlias, normalizeTmpVfsPath,
  sanitizePyodideEnv, type PyodidePolicy, type PyodideVfs,
} from '../src/worker/pyodide-host.ts'
import { createChildProcessModule, parseLandlockPolicy, type PythonExecRequest, type PythonExecResult } from '../src/worker/shell-supervisor.ts'
import { isDshWebShellStartFrame, runDshWebShellProcess } from '../src/worker/shell-child.ts'
import { buildSandboxIframeHtml, buildSandboxSrcdoc } from '../src/web/pyodide-sandbox.ts'
import { buildPyodideWorkerSource } from '../src/web/pyodide-worker-source.ts'
import { installFetchInterceptor } from '../src/worker/fetch-interceptor.ts'

const ORIGIN = 'https://app.example'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function pyodideEntries(): Array<[string, { file: string; sha256: string }]> {
  return Object.entries(PYODIDE_INTEGRITY) as Array<[string, { file: string; sha256: string }]>
}

function pyodideBytes(file: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(resolve(process.cwd(), 'public', 'pyodide', file)))
}

function makeVfs(): { vfs: MemoryVfs; put: (path: string, data: string | Uint8Array) => void } {
  const vfs = new MemoryVfs()
  const put = (path: string, data: string | Uint8Array): void => {
    const parent = path.slice(0, path.lastIndexOf('/'))
    if (parent !== '') vfs.mkdirSync(parent, { recursive: true })
    vfs.writeFileSync(path, data)
  }
  return { vfs, put }
}

async function flush(): Promise<void> {
  await new Promise(resolvePromise => setTimeout(resolvePromise, 5))
}

describe('Pyodide static asset integrity and gateway headers', () => {
  it('verifies all five /pyodide files and fails closed on tamper, unknown, encoded, traversal and prototype paths', async () => {
    const entries = pyodideEntries()
    expect(entries).toHaveLength(5)
    for (const [, entry] of entries) {
      const bytes = pyodideBytes(entry.file)
      await expect(verifyPyodideResponse(`/pyodide/${entry.file}`, bytes)).resolves.toBeUndefined()
      expect(expectedPyodideSha256(`/pyodide/${entry.file}`)).toBe(entry.sha256)
      const tampered = bytes.slice()
      tampered[0] = (tampered[0] as number) ^ 0xff
      await expect(verifyPyodideResponse(`/pyodide/${entry.file}`, tampered)).rejects.toThrow('Pyodide integrity check failed')
    }
    const first = entries[0]![1]
    const badPaths = [
      '/pyodide/other.js',
      `/pyodide/${first.file.replace('.', '%2e')}`,
      `/pyodide/../pyodide/${first.file}`,
      `/pyodide//${first.file}`,
      `/pyodide/${first.file}\\x`,
      '/pyodide/toString',
      '/pyodide/constructor',
    ]
    for (const bad of badPaths) {
      expect(() => expectedPyodideSha256(bad)).toThrow('Pyodide integrity check failed')
    }
  })

  it('verifies /pyodide through the worker fetch interceptor', async () => {
    const originalFetch = globalThis.fetch
    try {
      const [key, entry] = pyodideEntries()[0]!
      expect(key).toBeDefined()
      const bytes = pyodideBytes(entry.file)
      const tampered = bytes.slice()
      tampered[0] = (tampered[0] as number) ^ 0xff
      const realFetch: typeof fetch = async (input) => {
        const url = String(input)
        return new Response(url.includes('tamper=1') ? tampered : bytes, { status: 200 })
      }
      installFetchInterceptor({
        origin: ORIGIN,
        realFetch,
        quotaClient: { getToken: async () => 'dsh_anon_test', invalidate: async () => {} },
        getByok: async () => undefined,
        notify: () => {},
      })
      const ok = await globalThis.fetch(`${ORIGIN}/pyodide/${entry.file}`)
      expect(ok.status).toBe(200)
      expect((await ok.arrayBuffer()).byteLength).toBe(bytes.byteLength)
      await expect(globalThis.fetch(`${ORIGIN}/pyodide/${entry.file}?tamper=1`)).rejects.toThrow('Pyodide integrity check failed')
      await expect(globalThis.fetch(`${ORIGIN}/pyodide/other.js`)).rejects.toThrow('Pyodide integrity check failed')
      await expect(globalThis.fetch(`${ORIGIN}/pyodide/${entry.file.replace('.', '%2e')}`)).rejects.toThrow('Pyodide integrity check failed')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('serves /pyodide immutably with nosniff and no CSP, while HTML_CSP allows blob frames', () => {
    const headers = new Headers({ 'content-type': 'application/javascript' })
    applySecurityHeaders(headers, '/pyodide/pyodide.test.js')
    expect(headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(headers.get('x-content-type-options')).toBe('nosniff')
    expect(headers.get('content-security-policy')).toBeNull()
    expect(HTML_CSP).toContain("frame-src 'self' blob:")
    const htmlHeaders = new Headers({ 'content-type': 'text/html' })
    applySecurityHeaders(htmlHeaders, '/')
    expect(htmlHeaders.get('content-security-policy')).toContain("frame-src 'self' blob:")
  })
})

describe('Pyodide snapshot, env sanitization and writeback guard', () => {
  const workspacePolicy: PyodidePolicy = {
    mode: 'landlock',
    cwd: '/dsh/workspace/proj',
    readOnly: ['/'],
    readWrite: ['/dev/null', '/tmp', '/dsh/workspace/proj'],
  }

  it('builds a quota-bounded snapshot inside Landlock readable roots and excludes credentials and runtime internals', () => {
    const { vfs, put } = makeVfs()
    put('/dsh/workspace/proj/script.py', 'print(1)\n')
    put('/dsh/workspace/proj/data.txt', 'DATA')
    put('/dsh/workspace/other/secret.txt', 'OTHER')
    put('/dsh/home/.credentials.yaml', 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-secret\n')
    put('/dsh/home/.credentials.yaml.a1b2c3d4e5f6.tmp', 'test-key-secret')
    put('/dsh/node_modules/@deepseek-ai/x/index.js', 'module.exports = 1')
    put('/dsh/manifest.json', '{}')
    put('/dsh/home/outside.txt', 'OUTSIDE')
    put('/dsh/home/skills/demo/SKILL.md', '# Skill')
    put('/dsh/tmp/cache.txt', 'CACHE')

    const snapshot = buildPyodideSnapshot(vfs as unknown as PyodideVfs, workspacePolicy, '/dsh/workspace/proj', ['python3', 'script.py'])
    const paths = snapshot.map(file => file.path).sort()
    expect(paths).toEqual([
      '/dsh/home/skills/demo/SKILL.md',
      '/dsh/tmp/cache.txt',
      '/dsh/workspace/proj/data.txt',
      '/dsh/workspace/proj/script.py',
    ])
    expect(decoder.decode(snapshot.find(file => file.path === '/dsh/workspace/proj/data.txt')?.bytes)).toBe('DATA')

    // Read-only style grant: only explicit/skills paths inside readable roots survive.
    const restricted: PyodidePolicy = {
      mode: 'landlock',
      cwd: '/dsh/workspace/proj',
      readOnly: ['/dsh/home/skills'],
      readWrite: ['/dev/null'],
    }
    const restrictedPaths = buildPyodideSnapshot(
      vfs as unknown as PyodideVfs, restricted, '/dsh/workspace/proj', ['python3', '/dsh/workspace/proj/script.py'],
    ).map(file => file.path)
    expect(restrictedPaths).toEqual(['/dsh/home/skills/demo/SKILL.md'])
  })

  it('snapshots uploaded attachment files under v1/files while excluding v1/file-objects duplicates', () => {
    const { vfs, put } = makeVfs()
    put('/dsh/home/attachments/v1/files/att-1/doc.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46]))
    put('/dsh/home/attachments/v1/file-objects/att-1', new Uint8Array([1, 2, 3]))
    const policy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace', readOnly: ['/'], readWrite: ['/dev/null'],
    }
    const snapshot = buildPyodideSnapshot(vfs as unknown as PyodideVfs, policy, '/dsh/workspace', ['python3'])
    const paths = snapshot.map(file => file.path)
    expect(paths).toContain('/dsh/home/attachments/v1/files/att-1/doc.pdf')
    expect(paths.some(path => path.includes('/attachments/v1/file-objects'))).toBe(false)
    expect(snapshot.find(file => file.path === '/dsh/home/attachments/v1/files/att-1/doc.pdf')?.bytes)
      .toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46]))

    const restricted: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace', readOnly: ['/dsh/workspace'], readWrite: ['/dev/null'],
    }
    expect(buildPyodideSnapshot(vfs as unknown as PyodideVfs, restricted, '/dsh/workspace', ['python3'])
      .some(file => file.path.includes('/attachments/'))).toBe(false)
  })

  it('enforces single-file, total-size and file-count limits with injectable test quotas', () => {
    expect(PYODIDE_MAX_FILE_BYTES).toBe(25 * 1024 * 1024)
    expect(PYODIDE_MAX_TOTAL_BYTES).toBe(64 * 1024 * 1024)

    const { vfs, put } = makeVfs()
    put('/dsh/workspace/q/too-big.bin', new Uint8Array(6))
    put('/dsh/workspace/q/a.bin', new Uint8Array(4))
    put('/dsh/workspace/q/b.bin', new Uint8Array(4))
    put('/dsh/workspace/q/c.bin', new Uint8Array(4))
    put('/dsh/workspace/q/d.bin', new Uint8Array(1))
    const policy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace/q',
      readOnly: ['/'], readWrite: ['/dev/null', '/dsh/workspace/q'],
    }
    const paths = buildPyodideSnapshot(
      vfs as unknown as PyodideVfs, policy, '/dsh/workspace/q', ['python3'],
      { maxFileBytes: 5, maxTotalBytes: 8 },
    ).map(file => file.path)
    expect(paths).not.toContain('/dsh/workspace/q/too-big.bin')
    expect(paths).toEqual([
      '/dsh/workspace/q/a.bin',
      '/dsh/workspace/q/b.bin',
    ])

    const many = makeVfs()
    for (let index = 0; index < 2005; index++) {
      many.put(`/dsh/workspace/many/f${String(index).padStart(4, '0')}.txt`, 'x')
    }
    const manyPolicy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace/many',
      readOnly: ['/'], readWrite: ['/dev/null', '/dsh/workspace/many'],
    }
    const manySnapshot = buildPyodideSnapshot(many.vfs as unknown as PyodideVfs, manyPolicy, '/dsh/workspace/many', ['python3'])
    expect(manySnapshot).toHaveLength(2000)
    expect(manySnapshot.some(file => file.path.endsWith('f2004.txt'))).toBe(false)
    const limitedSnapshot = buildPyodideSnapshot(
      many.vfs as unknown as PyodideVfs, manyPolicy, '/dsh/workspace/many', ['python3'], { maxFiles: 2 },
    )
    expect(limitedSnapshot).toHaveLength(2)
  })

  it('sanitizes secrets from env and sets TMPDIR only when /dsh/tmp is writable', () => {
    const env = {
      PATH: '/bin', HOME: '/dsh/workspace', DEEPSEEK_API_KEY: 'test-key-secret',
      OPENAI_API_KEY: 'test-key-other', MY_SECRET_VALUE: 'nope', GITHUB_TOKEN: 'test-github-token', TMPDIR: '/tmp',
    }
    const writable = sanitizePyodideEnv(env, ['/dsh/workspace', '/dsh/tmp'])
    expect(writable.PATH).toBe('/bin')
    expect(writable.HOME).toBe('/dsh/workspace')
    expect(writable.TMPDIR).toBe('/dsh/tmp')
    expect(writable.DEEPSEEK_API_KEY).toBeUndefined()
    expect(writable.OPENAI_API_KEY).toBeUndefined()
    expect(writable.MY_SECRET_VALUE).toBeUndefined()
    expect(writable.GITHUB_TOKEN).toBeUndefined()
    const readOnly = sanitizePyodideEnv(env, ['/dsh/workspace'])
    expect(readOnly.TMPDIR).toBeUndefined()
  })

  it('applies allowed text/binary/mkdir/remove changes and blocks read-only or out-of-grant writes', () => {
    const { vfs, put } = makeVfs()
    put('/dsh/workspace/work/old.txt', 'old')
    put('/dsh/workspace/work/keep.txt', 'keep')
    const policy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace/work',
      readOnly: ['/'], readWrite: ['/dev/null', '/tmp', '/dsh/workspace/work'],
    }
    const blocked = applyPyodideWriteback(vfs as unknown as PyodideVfs, policy, [
      { kind: 'write', path: '/dsh/workspace/work/a.json', bytes: encoder.encode('{"ok":true}') },
      { kind: 'write', path: '/dsh/workspace/work/b.bin', bytes: new Uint8Array([0, 1, 2, 255]) },
      { kind: 'mkdir', path: '/dsh/workspace/work/newdir' },
      { kind: 'write', path: '/dsh/tmp/cache.txt', bytes: encoder.encode('tmp') },
      { kind: 'remove', path: '/dsh/workspace/work/old.txt' },
    ], [])
    expect(blocked.blocked).toEqual([])
    expect(decoder.decode(vfs.readFileSync('/dsh/workspace/work/a.json') as Uint8Array)).toBe('{"ok":true}')
    expect(vfs.readFileSync('/dsh/workspace/work/b.bin')).toEqual(new Uint8Array([0, 1, 2, 255]))
    expect(vfs.statSync('/dsh/workspace/work/newdir').isDirectory()).toBe(true)
    expect(decoder.decode(vfs.readFileSync('/dsh/tmp/cache.txt') as Uint8Array)).toBe('tmp')
    expect(vfs.existsSync('/dsh/workspace/work/old.txt')).toBe(false)
    expect(vfs.existsSync('/dsh/workspace/work/keep.txt')).toBe(true)

    // read-only: readWrite only /dev/null -> every writeback is denied.
    const readOnly: PyodidePolicy = { mode: 'landlock', cwd: '/dsh/workspace/work', readOnly: ['/'], readWrite: ['/dev/null'] }
    const denied = applyPyodideWriteback(vfs as unknown as PyodideVfs, readOnly, [
      { kind: 'write', path: '/dsh/workspace/work/ro.txt', bytes: encoder.encode('no') },
    ], [])
    expect(denied.blocked).toEqual(['/dsh/workspace/work/ro.txt'])
    expect(vfs.existsSync('/dsh/workspace/work/ro.txt')).toBe(false)

    // workspace-write: /dsh/home/evil.txt is outside the grant.
    const outOfGrant = applyPyodideWriteback(vfs as unknown as PyodideVfs, policy, [
      { kind: 'write', path: '/dsh/home/evil.txt', bytes: encoder.encode('pwn') },
    ], [])
    expect(outOfGrant.blocked).toEqual(['/dsh/home/evil.txt'])
    expect(vfs.existsSync('/dsh/home/evil.txt')).toBe(false)
  })

  it('blocks credentials, runtime internals, traversal, NUL, /dev/null and quota violations even in danger-full-access', () => {
    const { vfs, put } = makeVfs()
    put('/dsh/workspace/work/blocked.txt', 'keep')
    const danger: PyodidePolicy = { mode: 'danger-full-access', cwd: '/dsh/workspace/work' }
    const blocked = applyPyodideWriteback(vfs as unknown as PyodideVfs, danger, [
      { kind: 'write', path: '/dsh/home/.credentials.yaml', bytes: encoder.encode('test-key-pwn') },
      { kind: 'write', path: '/dsh/home/.credentials.yaml.a1b2c3d4e5f6.tmp', bytes: encoder.encode('test-key-pwn') },
      { kind: 'write', path: '/dsh/node_modules/x.js', bytes: encoder.encode('x') },
      { kind: 'write', path: '/dsh/manifest.json', bytes: encoder.encode('{}') },
      { kind: 'write', path: '/dsh/workspace/work/../escape.txt', bytes: encoder.encode('x') },
      { kind: 'write', path: '/dsh/workspace/work/bad\0name.txt', bytes: encoder.encode('x') },
      { kind: 'write', path: 'relative.txt', bytes: encoder.encode('x') },
      { kind: 'write', path: '/dev/null', bytes: encoder.encode('x') },
      { kind: 'write', path: '/dsh/workspace/work/blocked.txt', bytes: encoder.encode('changed') },
      { kind: 'write', path: '/dsh/home/allowed.txt', bytes: encoder.encode('ok') },
    ], ['/dsh/workspace/work/blocked.txt'])
    expect(blocked.blocked).toEqual(expect.arrayContaining([
      '/dsh/home/.credentials.yaml',
      '/dsh/home/.credentials.yaml.a1b2c3d4e5f6.tmp',
      '/dsh/node_modules/x.js',
      '/dsh/manifest.json',
      '/dsh/workspace/work/../escape.txt',
      '/dsh/workspace/work/bad\0name.txt',
      'relative.txt',
      '/dev/null',
      '/dsh/workspace/work/blocked.txt',
    ]))
    expect(vfs.existsSync('/dsh/home/.credentials.yaml')).toBe(false)
    expect(vfs.existsSync('/dsh/workspace/work/escape.txt')).toBe(false)
    expect(decoder.decode(vfs.readFileSync('/dsh/workspace/work/blocked.txt') as Uint8Array)).toBe('keep')
    expect(decoder.decode(vfs.readFileSync('/dsh/home/allowed.txt') as Uint8Array)).toBe('ok')

    // Per-file, total-size and change-count limits (injected small quotas for fast tests).
    const quotaPolicy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace/work',
      readOnly: ['/'], readWrite: ['/dev/null', '/dsh/workspace/work'],
    }
    const quotaLimits = { maxFileBytes: 4, maxTotalBytes: 8, maxChanges: 2 }
    const big = applyPyodideWriteback(vfs as unknown as PyodideVfs, quotaPolicy, [
      { kind: 'write', path: '/dsh/workspace/work/too-big.bin', bytes: new Uint8Array(5) },
    ], [], quotaLimits)
    expect(big.blocked).toEqual(['/dsh/workspace/work/too-big.bin'])
    const total = applyPyodideWriteback(vfs as unknown as PyodideVfs, quotaPolicy, [
      { kind: 'write', path: '/dsh/workspace/work/t1.bin', bytes: new Uint8Array(4) },
      { kind: 'write', path: '/dsh/workspace/work/t2.bin', bytes: new Uint8Array(4) },
      { kind: 'write', path: '/dsh/workspace/work/t3.bin', bytes: new Uint8Array(1) },
    ], [], { maxFileBytes: 4, maxTotalBytes: 8, maxChanges: 10 })
    expect(total.blocked).toEqual(['/dsh/workspace/work/t3.bin'])
    expect(vfs.existsSync('/dsh/workspace/work/t3.bin')).toBe(false)

    const tooMany = applyPyodideWriteback(vfs as unknown as PyodideVfs, quotaPolicy, Array.from({ length: 3 }, (_, index) => ({
      kind: 'mkdir' as const,
      path: `/dsh/workspace/work/m${String(index)}`,
    })), [], quotaLimits)
    expect(tooMany.blocked).toEqual(['writeback limit exceeded'])
    expect(vfs.existsSync('/dsh/workspace/work/m0')).toBe(false)
  })

  it('refuses to remove writable root directories themselves', () => {
    const { vfs, put } = makeVfs()
    vfs.mkdirSync('/dsh/tmp', { recursive: true })
    vfs.mkdirSync('/dsh/workspace/work', { recursive: true })
    put('/dsh/workspace/work/keep.txt', 'keep')
    const policy: PyodidePolicy = {
      mode: 'landlock', cwd: '/dsh/workspace/work',
      readOnly: ['/'], readWrite: ['/dev/null', '/dsh/tmp', '/dsh/workspace/work'],
    }
    const result = applyPyodideWriteback(vfs as unknown as PyodideVfs, policy, [
      { kind: 'remove', path: '/dsh/tmp' },
      { kind: 'remove', path: '/dsh/workspace/work' },
    ], [])
    expect(result.blocked).toEqual(['/dsh/tmp', '/dsh/workspace/work'])
    expect(vfs.existsSync('/dsh/tmp')).toBe(true)
    expect(vfs.statSync('/dsh/workspace/work').isDirectory()).toBe(true)
    expect(vfs.existsSync('/dsh/workspace/work/keep.txt')).toBe(true)
  })
})

class FakeWorker {
  readonly posted: Array<Record<string, unknown>> = []
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  terminated = false
  onPost: ((message: Record<string, unknown>) => void) | undefined

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  postMessage(message: Record<string, unknown>): void {
    this.posted.push(message)
    this.onPost?.(message)
  }

  terminate(): void {
    this.terminated = true
  }

  emit(message: Record<string, unknown>): void {
    for (const listener of this.listeners.get('message') ?? []) listener({ data: message })
  }
}

describe('Pyodide asset loader and shell supervisor', () => {
  it('single-flight lazy-loads the five pyodide assets, returns transferable copies, and retries after failure', async () => {
    const entries = pyodideEntries()
    const urls: string[] = []
    const makeFetch = (failFirst: boolean): typeof fetch => {
      let failed = false
      return vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        urls.push(url)
        if (failFirst && !failed) {
          failed = true
          throw new Error('offline')
        }
        const index = entries.findIndex(([, entry]) => url === `${ORIGIN}/pyodide/${entry.file}`)
        if (index === -1) return new Response('missing', { status: 404 })
        return new Response(new Uint8Array([index + 1, index + 2]), { status: 200 })
      }) as unknown as typeof fetch
    }
    const failingLoader = createPyodideAssetLoader({ origin: ORIGIN, fetchImpl: makeFetch(true) })
    expect(urls).toHaveLength(0)
    await expect(failingLoader.load()).rejects.toThrow(/offline/)
    // Retry clears in-flight state and fetches all five assets again.
    urls.length = 0
    const retried = await failingLoader.load()
    expect(urls).toHaveLength(5)
    expect(Object.keys(retried)).toHaveLength(5)

    const successUrls: string[] = []
    const successFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      successUrls.push(url)
      const index = entries.findIndex(([, entry]) => url === `${ORIGIN}/pyodide/${entry.file}`)
      return new Response(new Uint8Array([index + 1, index + 2]), { status: 200 })
    }) as unknown as typeof fetch
    const loader = createPyodideAssetLoader({ origin: ORIGIN, fetchImpl: successFetch })
    const [first, second] = await Promise.all([loader.load(), loader.load()])
    expect(successFetch).toHaveBeenCalledTimes(5)
    expect(successUrls).toHaveLength(5)
    expect(Object.keys(first)).toHaveLength(5)
    for (const value of Object.values(first)) expect(value).toBeInstanceOf(ArrayBuffer)
    const again = await loader.load()
    expect(successFetch).toHaveBeenCalledTimes(5)
    expect(again.pyodideJs).not.toBe(first.pyodideJs)
    expect(new Uint8Array(again.pyodideJs)[0]).toBe(1)
    expect(second.pyodideJs).toBeInstanceOf(ArrayBuffer)
  })

  it('parses landlock-run grants into the authoritative Pyodide policy', () => {
    expect(parseLandlockPolicy('landlock-run', [
      '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', '/dsh/workspace/proj', '--', 'bash', '-c', 'python3 -V',
    ], '/dsh/workspace/proj')).toEqual({
      mode: 'landlock',
      cwd: '/dsh/workspace/proj',
      readOnly: ['/'],
      readWrite: ['/dev/null', '/tmp', '/dsh/workspace/proj'],
    })
    expect(parseLandlockPolicy('/opt/bin/landlock-run', [
      '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', '/dsh/workspace', '--', 'bash', '-c', 'true',
    ], '/dsh/workspace')).toMatchObject({ mode: 'landlock' })
    expect(parseLandlockPolicy('python3', ['-c', 'print(1)'], '/dsh/workspace/proj')).toEqual({
      mode: 'danger-full-access', cwd: '/dsh/workspace/proj',
    })
    expect(parseLandlockPolicy('landlock-run', ['--ro', '/', '--bogus'], '/dsh/workspace/proj')).toEqual({
      mode: 'landlock', cwd: '/dsh/workspace/proj', readOnly: [], readWrite: [],
    })
  })

  it('routes shell-child py-exec through runPython with parsed grants and aborts immediately on SIGTERM/SIGKILL', async () => {
    const { vfs } = makeVfs()
    vfs.mkdirSync('/dsh/tmp', { recursive: true })
    vfs.mkdirSync('/dsh/workspace/proj', { recursive: true })
    setActiveVfs(vfs)

    const runs: PythonExecRequest[] = []
    const releases: Array<(result: PythonExecResult) => void> = []
    const workers: FakeWorker[] = []
    const module = createChildProcessModule({
      runPython: async (request) => {
        runs.push(request)
        return await new Promise<PythonExecResult>((resolvePromise) => { releases.push(resolvePromise) })
      },
      createWorker: () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      },
    })

    const child = module.spawn('landlock-run', [
      '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', '/dsh/workspace/proj',
      '--', 'bash', '-c', 'python3 -c "print(1)"',
    ], { cwd: '/dsh/workspace/proj', stdio: 'pipe' })
    await flush()
    const firstWorker = workers[0]!
    const startFrame = firstWorker.posted[0] as { t: string; script?: string }
    expect(startFrame.t).toBe('dsh-web:shell-start')
    expect(startFrame.script).toBe('python3 -c "print(1)"')
    firstWorker.emit({ t: 'py-exec', id: 1, argv: ['python3', '-c', 'print(1)'], cwd: '/dsh/workspace/proj', env: { PATH: '/bin' }, stdin: 'in' })
    await flush()
    expect(runs).toHaveLength(1)
    expect(runs[0]?.policy).toEqual({
      mode: 'landlock', cwd: '/dsh/workspace/proj', readOnly: ['/'], readWrite: ['/dev/null', '/tmp', '/dsh/workspace/proj'],
    })
    expect(runs[0]?.argv).toEqual(['python3', '-c', 'print(1)'])
    let termAborted = false
    runs[0]?.signal.addEventListener('abort', () => { termAborted = true })
    expect(child.kill('SIGTERM')).toBe(true)
    expect(termAborted).toBe(true)
    expect(firstWorker.posted.some(frame => frame.t === 'shell-signal')).toBe(true)
    firstWorker.emit({ t: 'shell-exit', code: 143 })
    await flush()

    const killChild = module.spawn('python3', ['-c', 'while True: pass'], { cwd: '/dsh/workspace/proj', stdio: 'pipe' })
    await flush()
    const secondWorker = workers[1]!
    expect((secondWorker.posted[0] as { argv: readonly string[] }).argv).toEqual(['python3', '-c', 'while True: pass'])
    secondWorker.emit({ t: 'py-exec', id: 1, argv: ['python3', '-c', 'while True: pass'], cwd: '/dsh/workspace/proj', env: {}, stdin: '' })
    await flush()
    expect(runs).toHaveLength(2)
    expect(runs[1]?.policy.mode).toBe('danger-full-access')
    let killAborted = false
    runs[1]?.signal.addEventListener('abort', () => { killAborted = true })
    expect(killChild.kill('SIGKILL')).toBe(true)
    expect(killAborted).toBe(true)
    expect(secondWorker.terminated).toBe(true)
    expect(standardPrograms().has('python')).toBe(true)
    expect(standardPrograms().has('python3')).toBe(true)
  })

  it('serves binary fs-call bytes with Landlock checks and allows /dsh/local under danger-full-access', async () => {
    const { vfs, put } = makeVfs()
    put('/dsh/workspace/proj/allowed.bin', new Uint8Array([1, 2, 3, 255]))
    put('/dsh/home/blocked.bin', new Uint8Array([9]))
    vfs.mkdirSync('/dsh/local/demo', { recursive: true })
    setActiveVfs(vfs)
    const workers: FakeWorker[] = []
    const module = createChildProcessModule({
      runPython: async () => ({ exitCode: 0, stdout: '', stderr: '', changes: [], blockedPaths: [] }),
      createWorker: () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      },
    })
    const child = module.spawn('landlock-run', [
      '--ro', '/dsh/workspace/proj', '--rw', '/dsh/workspace/proj', '--', 'bash', '-c', 'cp allowed.bin out.bin',
    ], { cwd: '/dsh/workspace/proj', stdio: 'pipe' })
    await flush()
    const worker = workers[0]!
    const nextReply = async (id: number, op: string, args: readonly unknown[]): Promise<Record<string, unknown>> => {
      const before = worker.posted.length
      worker.emit({ t: 'fs-call', id, op, args })
      await flush()
      const reply = worker.posted.slice(before).find(frame => frame.t === 'fs-reply' && frame.id === id)
      expect(reply).toBeDefined()
      return reply as Record<string, unknown>
    }
    const readOk = await nextReply(1, 'readBytes', ['/dsh/workspace/proj/allowed.bin'])
    expect([...readOk.value as Uint8Array]).toEqual([1, 2, 3, 255])
    expect((readOk.value as Uint8Array).byteLength).toBe(4)
    const readBlocked = await nextReply(2, 'readBytes', ['/dsh/home/blocked.bin'])
    expect((readBlocked.failure as { code?: string }).code).toBe('EACCES')
    const writeBlocked = await nextReply(3, 'writeBytes', ['/dsh/home/evil.bin', new Uint8Array([1])])
    expect((writeBlocked.failure as { code?: string }).code).toBe('EACCES')
    expect(vfs.existsSync('/dsh/home/evil.bin')).toBe(false)
    const writeOk = await nextReply(4, 'writeBytes', ['/dsh/workspace/proj/out.bin', new Uint8Array([7, 8])])
    expect(writeOk.failure).toBeUndefined()
    expect([...(vfs.readFileSync('/dsh/workspace/proj/out.bin') as Uint8Array)]).toEqual([7, 8])
    worker.emit({ t: 'shell-exit', code: 0 })
    await flush()

    // Python/danger-full-access can write into a mounted /dsh/local tree.
    module.spawn('python3', ['-c', 'write local'], { cwd: '/dsh/workspace/proj', stdio: 'pipe' })
    await flush()
    const pythonWorker = workers[1]!
    const before = pythonWorker.posted.length
    pythonWorker.emit({ t: 'fs-call', id: 1, op: 'writeBytes', args: ['/dsh/local/demo/out.bin', new Uint8Array([4, 5, 6])] })
    await flush()
    const reply = pythonWorker.posted.slice(before).find(frame => frame.t === 'fs-reply' && frame.id === 1) as Record<string, unknown>
    expect(reply.failure).toBeUndefined()
    expect([...(vfs.readFileSync('/dsh/local/demo/out.bin') as Uint8Array)]).toEqual([4, 5, 6])
    pythonWorker.emit({ t: 'shell-exit', code: 0 })
    await flush()
    expect(child.pid).toBeGreaterThan(0)
  })

  it('runs which python3 and pipeline/redirection through the shell child python programs', async () => {
    const files = new Map<string, string>()
    const pyExecs: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    let listener: ((event: { data: unknown }) => void) | undefined
    let resolveExit: ((code: number) => void) | undefined
    const exit = new Promise<number>(resolvePromise => { resolveExit = resolvePromise })
    const emit = (data: unknown): void => { listener?.({ data }) }
    const fsReply = (id: number, op: string, args: readonly unknown[], value?: unknown): void => {
      try {
        let result = value
        switch (op) {
          case 'writeText': {
            const [path, text, append] = args as [string, string, boolean?]
            files.set(path, append === true ? `${files.get(path) ?? ''}${text}` : text)
            break
          }
          case 'readText': result = files.get(args[0] as string); break
          case 'stat': result = files.has(args[0] as string) ? { directory: false, size: 1, mtimeMs: 0 } : undefined; break
          case 'list': result = []; break
          case 'mkdir': case 'remove': case 'rename': break
          default: throw new Error(`unexpected op ${op}`)
        }
        queueMicrotask(() => emit({ t: 'fs-reply', id, value: result }))
      } catch (error) {
        queueMicrotask(() => emit({ t: 'fs-reply', id, failure: { message: String(error) } }))
      }
    }
    const scope = {
      postMessage(frame: Record<string, unknown>): void {
        if (frame.t === 'py-exec') {
          pyExecs.push(frame)
          queueMicrotask(() => emit({ t: 'py-reply', id: frame.id, exitCode: 0, stdout: `PYS:${String(frame.stdin)}`, stderr: '' }))
          return
        }
        if (frame.t === 'fs-call') {
          fsReply(frame.id as number, frame.op as string, frame.args as readonly unknown[])
          return
        }
        events.push(frame)
        if (frame.t === 'shell-exit') resolveExit?.(frame.code as number)
      },
      addEventListener(_type: 'message', callback: (event: { data: unknown }) => void): void { listener = callback },
      close(): void {},
    }
    expect(isDshWebShellStartFrame({ t: 'dsh-web:shell-start', argv: [], cwd: '/dsh', env: {}, stdin: '' })).toBe(true)
    expect(isDshWebShellStartFrame({ t: 'shell-start', argv: [], cwd: '/dsh', env: {}, stdin: '' })).toBe(false)
    runDshWebShellProcess({
      t: 'dsh-web:shell-start',
      script: 'which python3 > which.txt; echo hi | python3 -c "print(1)" > out.txt',
      argv: [], cwd: '/dsh', env: {}, stdin: '',
    }, scope as never)
    expect(await exit).toBe(0)
    expect(files.get('/dsh/which.txt')).toContain('python3')
    expect(pyExecs).toHaveLength(1)
    expect(pyExecs[0]?.argv).toEqual(['python3', '-c', 'print(1)'])
    expect(pyExecs[0]?.stdin).toBe('hi\n')
    expect(files.get('/dsh/out.txt')).toBe('PYS:hi\n')
  })
})

describe('Pyodide worker /tmp bridge', () => {
  it('links the Emscripten MEMFS /tmp to /dsh/tmp across runs', () => {
    const source = buildPyodideWorkerSource()
    expect(source).toContain("FS.symlink('/dsh/tmp', '/tmp')")
    expect(source).toContain("FS.lstat('/tmp')")
    expect(source).toContain("FS.readlink('/tmp') === '/dsh/tmp'")
  })

  it('aliases /tmp to /dsh/tmp at the host MemoryVfs boundary idempotently', async () => {
    expect(normalizeTmpVfsPath('/tmp')).toBe('/dsh/tmp')
    expect(normalizeTmpVfsPath('/tmp/sub/file.py')).toBe('/dsh/tmp/sub/file.py')
    expect(normalizeTmpVfsPath('/tmp/')).toBe('/dsh/tmp/')
    expect(normalizeTmpVfsPath('/tmp2/file.py')).toBe('/tmp2/file.py')
    expect(normalizeTmpVfsPath('tmp/file.py')).toBe('tmp/file.py')

    const { vfs } = makeVfs()
    installTmpAlias(vfs)
    const wrappedWrite = vfs.writeFileSync
    installTmpAlias(vfs)
    expect(vfs.writeFileSync).toBe(wrappedWrite)
    expect(vfs.existsSync('/dsh/tmp')).toBe(true)

    vfs.mkdirSync('/tmp/sub', { recursive: true })
    vfs.writeFileSync('/tmp/sub/script.py', 'print(1)\n')
    expect(vfs.existsSync('/dsh/tmp/sub/script.py')).toBe(true)
    expect(await vfs.promises.readFile('/tmp/sub/script.py', 'utf8')).toBe('print(1)\n')
    expect(await vfs.promises.readFile('/dsh/tmp/sub/script.py', 'utf8')).toBe('print(1)\n')

    vfs.renameSync('/tmp/sub/script.py', '/tmp/sub/moved.py')
    expect(vfs.existsSync('/dsh/tmp/sub/script.py')).toBe(false)
    expect(vfs.existsSync('/dsh/tmp/sub/moved.py')).toBe(true)

    vfs.mkdirSync('/tmp2', { recursive: true })
    vfs.writeFileSync('/tmp2/keep.txt', 'stay')
    expect(vfs.existsSync('/tmp2/keep.txt')).toBe(true)
    expect(vfs.existsSync('/dsh/tmp2/keep.txt')).toBe(false)
  })
})

describe('Pyodide WebKit opaque-origin bootstrap', () => {
  it('boots purely from in-memory buffers without blob URLs, nativeFetch, or importScripts', () => {
    const source = buildPyodideWorkerSource()
    expect(source).not.toContain('makeBlobUrl')
    expect(source).not.toContain('nativeFetch')
    expect(source).not.toContain('importScripts(asmJsUrl)')
    expect(source).not.toContain('importScripts(pyodideJsUrl)')
    expect(source).toContain('application/wasm')
    expect(source).toContain('application/zip')
    expect(source).toContain('new Response(')
    expect(source).toContain('WebAssembly.instantiateStreaming')
    expect(source).toContain('WebAssembly.instantiate(await response.arrayBuffer()')
    expect(source).toContain('(0, eval)(asmJsSource)')
    expect(source).toContain('(0, eval)(pyodideJsSource)')

    const srcdoc = buildSandboxSrcdoc()
    const workerDecl = srcdoc.indexOf('const worker = new Worker(workerUrl);')
    const revokeDef = srcdoc.indexOf('const revokeWorkerUrl =')
    expect(workerDecl).toBeGreaterThan(-1)
    expect(revokeDef).toBeGreaterThan(workerDecl)
    expect(srcdoc).not.toContain('const worker = new Worker(workerUrl);URL.revokeObjectURL(workerUrl);')
    expect(srcdoc).toContain('worker.onmessage = (event) => { revokeWorkerUrl();')
    expect(srcdoc).toContain('worker.onerror = (event) => {  revokeWorkerUrl();')
  })
})

describe('Pyodide double-sandbox HTML', () => {
  it('uses sandbox="allow-scripts" only and declares strict CSP before any script', () => {
    const html = buildSandboxIframeHtml()
    const tag = html.slice(0, html.indexOf('>') + 1)
    expect(tag).toContain('<iframe')
    expect(tag).toContain('sandbox="allow-scripts"')
    expect(tag).not.toContain('allow-same-origin')
    expect(tag).not.toContain('allow-top-navigation')
    expect(tag).not.toContain('allow-popups')
    expect(tag).not.toContain('allow-forms')
    expect(tag).not.toContain('allow-modals')
    expect(html).toContain('http-equiv=&quot;Content-Security-Policy&quot;')
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'))
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:")
    expect(html).toContain('worker-src blob:')
    expect(html).toContain('connect-src blob:')
    const csp = /Content-Security-Policy&quot; content=&quot;([^&]*)&quot;/.exec(html)?.[1] ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toMatch(/https?:/)
    expect(html).toContain('aria-hidden="true"')
  })
})
