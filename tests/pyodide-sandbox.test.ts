import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import {
  PYODIDE_FONT_FILES, PYODIDE_FONTS_INTEGRITY, PYODIDE_INTEGRITY, PYODIDE_WHEELS_INTEGRITY,
} from '../src/generated/vfs-integrity.ts'
import { expectedPyodideSha256, verifyPyodideResponse } from '../src/worker/fetch-guard.ts'
import { applySecurityHeaders, HTML_CSP } from '../src/gateway/app.ts'
import {
  PYODIDE_DEFAULT_MAX_WHEEL_CACHE_BYTES, PYODIDE_MAX_FILE_BYTES, PYODIDE_MAX_TOTAL_BYTES,
  applyPyodideWriteback, buildPyodideSnapshot, createPyodideAssetLoader, installTmpAlias, normalizeTmpVfsPath,
  sanitizePyodideEnv, type PyodidePolicy, type PyodideVfs,
} from '../src/worker/pyodide-host.ts'
import { BROWSER_SHELL_COMMANDS, createChildProcessModule, parseLandlockPolicy, type PythonExecRequest, type PythonExecResult } from '../src/worker/shell-supervisor.ts'
import { isDshWebShellStartFrame, runDshWebShellProcess } from '../src/worker/shell-child.ts'
import { buildSandboxIframeHtml, buildSandboxSrcdoc, PyodideSandbox } from '../src/web/pyodide-sandbox.ts'
import {
  buildPyodideWorkerSource, classifyPyodideReplay, collectMissingFontsFromError, collectNeededFonts,
  decidePyodideReplay, PYODIDE_FONT_LOGICAL_NAMES,
} from '../src/web/pyodide-worker-source.ts'
import { installFetchInterceptor } from '../src/worker/fetch-interceptor.ts'
import { dispatchWorkerControlFrame } from '../src/worker/control-router.ts'
import type { PageToWorkerFrame, PyodideAssetBundle } from '../src/shared/protocol.ts'

interface WheelManifestEntry {
  readonly name: string
  readonly version: string
  readonly file: string
  readonly sha256: string
  readonly package_type: string
  readonly imports: string[]
  readonly depends: string[]
  readonly url?: string
}

const WHEEL_MANIFEST = JSON.parse(readFileSync(resolve(process.cwd(), 'scripts', 'pyodide-packages.json'), 'utf8')) as WheelManifestEntry[]
interface FontManifestEntry {
  readonly name: string
  readonly url: string
  readonly sha256: string
  readonly license: string
  readonly role: string
}

const FONT_MANIFEST = JSON.parse(readFileSync(resolve(process.cwd(), 'scripts', 'pyodide-fonts.json'), 'utf8')) as FontManifestEntry[]
const UPSTREAM_PYODIDE_LOCK = JSON.parse(readFileSync(resolve(process.cwd(), 'node_modules', 'pyodide', 'pyodide-lock.json'), 'utf8')) as {
  packages: Record<string, { file_name: string; sha256: string; version: string; package_type: string; imports: string[] }>
}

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

  it('verifies all 59 /pyodide/wheels files and fails closed on unknown, encoded, traversal, prototype or tampered bytes', async () => {
    const wheels = Object.entries(PYODIDE_WHEELS_INTEGRITY)
    expect(WHEEL_MANIFEST).toHaveLength(59)
    expect(wheels).toHaveLength(WHEEL_MANIFEST.length)
    for (const [relative, expected] of wheels) {
      const pathname = `/pyodide/${relative}`
      const bytes = pyodideBytes(relative)
      expect(expectedPyodideSha256(pathname), relative).toBe(expected)
      await expect(verifyPyodideResponse(pathname, bytes), relative).resolves.toBeUndefined()
      const tampered = bytes.slice()
      tampered[0] = (tampered[0] as number) ^ 0xff
      await expect(verifyPyodideResponse(pathname, tampered), relative).rejects.toThrow('Pyodide integrity check failed')
    }
    for (const bad of [
      '/pyodide/wheels/not-registered.whl',
      '/pyodide/wheels/../x.whl',
      '/pyodide/wheels/%2e%2e/x.whl',
      '/pyodide/wheels//x.whl',
      '/pyodide/wheels/x.whl\\x',
      '/pyodide/wheels/constructor',
      '/pyodide/wheels/__proto__',
    ]) {
      expect(() => expectedPyodideSha256(bad), bad).toThrow('Pyodide integrity check failed')
    }
  })

  it('ships 7 static SIL OFL 1.1 CJK TTF fonts with pinned SHA-256, TrueType magic, <25 MiB size and fail-closed fetch guards', async () => {
    expect(FONT_MANIFEST).toHaveLength(7)
    expect(FONT_MANIFEST.map(entry => entry.name)).toEqual([...PYODIDE_FONT_LOGICAL_NAMES])
    expect(Object.keys(PYODIDE_FONT_FILES).sort()).toEqual([...PYODIDE_FONT_LOGICAL_NAMES].sort())
    expect(Object.keys(PYODIDE_FONTS_INTEGRITY)).toHaveLength(7)
    const names = new Set<string>()
    const urls = new Set<string>()
    for (const entry of FONT_MANIFEST) {
      expect(entry.name).toMatch(/^[A-Za-z0-9_-]+\.ttf$/u)
      expect(entry.license).toBe('OFL-1.1')
      expect(entry.role.length).toBeGreaterThan(0)
      expect(entry.url).toMatch(/^https:/u)
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u)
      expect(names.has(entry.name)).toBe(false)
      expect(urls.has(entry.url)).toBe(false)
      names.add(entry.name)
      urls.add(entry.url)
      const relative = PYODIDE_FONT_FILES[entry.name]
      expect(relative).toBeDefined()
      const stem = entry.name.slice(0, -'.ttf'.length)
      expect(relative).toBe(`fonts/${stem}.${entry.sha256.slice(0, 12)}.ttf`)
      expect(PYODIDE_FONTS_INTEGRITY[relative as string]).toBe(entry.sha256)
      const filePath = resolve(process.cwd(), 'public', 'pyodide', relative as string)
      expect(existsSync(filePath), entry.name).toBe(true)
      const bytes = readFileSync(filePath)
      expect(bytes.byteLength).toBeLessThan(25 * 1024 * 1024)
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256)
      const magic = bytes.subarray(0, 4).toString('hex')
      expect(['00010000', '74727565'], entry.name).toContain(magic)
      const pathname = `/pyodide/${relative as string}`
      expect(expectedPyodideSha256(pathname)).toBe(entry.sha256)
      await expect(verifyPyodideResponse(pathname, new Uint8Array(bytes))).resolves.toBeUndefined()
      const tampered = new Uint8Array(bytes)
      tampered[0] = (tampered[0] as number) ^ 0xff
      await expect(verifyPyodideResponse(pathname, tampered)).rejects.toThrow('Pyodide integrity check failed')
    }
    for (const bad of [
      '/pyodide/fonts/not-registered.ttf',
      '/pyodide/fonts/OFL-1.1.txt',
      '/pyodide/fonts/../wheels/x.whl',
      '/pyodide/fonts/%2e%2e/x.ttf',
      '/pyodide/fonts//NotoSansSC-Regular.ttf',
      '/pyodide/fonts/x.ttf\\x',
      '/pyodide/fonts/constructor',
      '/pyodide/fonts/__proto__',
    ]) {
      expect(() => expectedPyodideSha256(bad), bad).toThrow('Pyodide integrity check failed')
    }
    const license = readFileSync(resolve(process.cwd(), 'public', 'pyodide', 'fonts', 'OFL-1.1.txt'), 'utf8')
    expect(license).toContain('Google Noto fonts:')
    expect(license).toContain('LXGW WenKai Lite:')
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007')
    expect(license).toContain('PERMISSION & CONDITIONS')
    expect(license).toContain('DISCLAIMER')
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
    expect(writable.MPLBACKEND).toBe('Agg')
    expect(writable.MPLCONFIGDIR).toBe('/home/pyodide/.config/matplotlib')
    expect(readOnly.MPLBACKEND).toBe('Agg')
    expect(readOnly.MPLCONFIGDIR).toBe('/home/pyodide/.config/matplotlib')
    const explicit = sanitizePyodideEnv({ ...env, MPLBACKEND: 'inline', MPLCONFIGDIR: '/custom/mpl' }, ['/dsh/tmp'])
    expect(explicit.MPLBACKEND).toBe('inline')
    expect(explicit.MPLCONFIGDIR).toBe('/custom/mpl')
  })

  it('ships exactly 5 core Pyodide assets, 59 wheel files and a trimmed lockfile with closure invariants', () => {
    expect(Object.keys(PYODIDE_INTEGRITY).sort()).toEqual([
      'pyodideAsmJs', 'pyodideAsmWasm', 'pyodideJs', 'pyodideLockJson', 'pythonStdlibZip',
    ])
    expect(WHEEL_MANIFEST).toHaveLength(59)
    const wheelKeys = Object.keys(PYODIDE_WHEELS_INTEGRITY)
    expect(wheelKeys).toHaveLength(59)
    const names = WHEEL_MANIFEST.map(entry => entry.name)
    const files = WHEEL_MANIFEST.map(entry => entry.file)
    expect(new Set(names).size).toBe(59)
    expect(new Set(files).size).toBe(59)
    const manifestByName = new Map(WHEEL_MANIFEST.map(entry => [entry.name, entry]))
    for (const entry of WHEEL_MANIFEST) {
      expect(entry.sha256, entry.name).toMatch(/^[0-9a-f]{64}$/u)
      expect(existsSync(resolve(process.cwd(), 'public', 'pyodide', 'wheels', entry.file)), entry.name).toBe(true)
      expect(PYODIDE_WHEELS_INTEGRITY[`wheels/${entry.file}`], entry.name).toBe(entry.sha256)
      for (const dependency of entry.depends) {
        expect(manifestByName.has(dependency), `${entry.name} -> ${dependency}`).toBe(true)
      }
      if (entry.url === undefined) {
        const upstream = UPSTREAM_PYODIDE_LOCK.packages[entry.name]
        expect(upstream, entry.name).toBeDefined()
        expect(upstream?.file_name, entry.name).toBe(entry.file)
        expect(upstream?.sha256, entry.name).toBe(entry.sha256)
      }
    }
    expect(new Set(wheelKeys)).toEqual(new Set(WHEEL_MANIFEST.map(entry => `wheels/${entry.file}`)))
    for (const key of wheelKeys) {
      expect(existsSync(resolve(process.cwd(), 'public', 'pyodide', key)), key).toBe(true)
    }
    const lockEntry = PYODIDE_INTEGRITY.pyodideLockJson
    const lock = JSON.parse(readFileSync(resolve(process.cwd(), 'public', 'pyodide', lockEntry.file), 'utf8')) as {
      info?: Record<string, unknown>
      packages: Record<string, {
        name: string; version: string; file_name: string; sha256: string; package_type: string
        imports: string[]; depends: string[]; install_dir: string
      }>
    }
    expect(lock.info).toBeDefined()
    expect(Object.keys(lock.packages)).toHaveLength(59)
    for (const entry of WHEEL_MANIFEST) {
      const pkg = lock.packages[entry.name]
      expect(pkg, entry.name).toBeDefined()
      expect(pkg?.name, entry.name).toBe(entry.name)
      expect(pkg?.version, entry.name).toBe(entry.version)
      expect(pkg?.file_name, entry.name).toBe(`wheels/${entry.file}`)
      expect(pkg?.sha256, entry.name).toBe(entry.sha256)
      expect(pkg?.package_type, entry.name).toBe(entry.package_type)
      expect(pkg?.imports, entry.name).toEqual(entry.imports)
      expect(pkg?.depends, entry.name).toEqual(entry.depends)
      expect(pkg?.install_dir, entry.name).toBe('site')
      expect(PYODIDE_WHEELS_INTEGRITY[pkg?.file_name ?? ''], entry.name).toBe(entry.sha256)
      expect(existsSync(resolve(process.cwd(), 'public', 'pyodide', pkg?.file_name ?? '')), entry.name).toBe(true)
    }
    expect(lock.packages.tzdata?.imports).toContain('zoneinfo')
    expect(lock.packages.pandas?.depends).toEqual(expect.arrayContaining(['tzdata', 'openpyxl', 'xlrd']))
    expect(lock.packages.beautifulsoup4?.depends).not.toContain('lxml')
    expect(lock.packages['python-docx']?.depends).toEqual(expect.arrayContaining(['lxml', 'typing-extensions']))
    expect(lock.packages.pydantic?.depends).toEqual(['typing-extensions', 'pydantic-core', 'annotated-types', 'typing-inspection'])
    expect(lock.packages.pydantic?.depends).not.toContain('pydantic_core')
    expect(lock.packages.reportlab?.version).toBe('4.5.1')
  })

  it('consumes pyodide wheel control frames explicitly and never leaks them to other handlers', () => {
    const seen: unknown[] = []
    const handled = dispatchWorkerControlFrame({
      t: 'dsh-web:pyodide-request-wheels', reqId: 3, files: ['wheels/x.whl'],
    }, {
      onPyodideRequestWheels: frame => { seen.push(frame) },
      onFlush: () => { throw new Error('wrong handler') },
    })
    expect(handled).toBe(true)
    expect(seen).toEqual([{ t: 'dsh-web:pyodide-request-wheels', reqId: 3, files: ['wheels/x.whl'] }])
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:pyodide-request-wheels', reqId: 4, files: [] }, {})).toBe(true)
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

describe('Pyodide missing-wheel replay decision and source guards', () => {
  it('covers all replay decision branches', () => {
    // Rule 1: a swallowed user dynamic probe replays even at exitCode 0.
    expect(classifyPyodideReplay({ exitCode: 0, userMissed: ['lzma'], libMissed: [] })).toEqual({
      targets: ['lzma'], rule: 'user',
    })
    expect(decidePyodideReplay({ exitCode: 0, userMissed: ['lzma', 'sqlite3'] })).toEqual(['lzma', 'sqlite3'])

    // Rule 3: normal exit with no user dynamic misses never downloads optional probes.
    expect(decidePyodideReplay({ exitCode: 0, userMissed: [], libMissed: ['pyarrow'], persistedOptional: ['scipy'] })).toEqual([])

    // Non-dependency exceptions never replay even when libMissed was recorded.
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'ZeroDivisionError', excMsg: 'division by zero', libMissed: ['pyarrow'], persistedOptional: [],
    })).toEqual([])

    // Explicitly named candidate wins over other libMissed candidates.
    expect(decidePyodideReplay({
      exitCode: 1,
      excType: 'ImportError',
      excMsg: "Missing optional dependency 'pyarrow'. Use pip or conda to install pyarrow.",
      libMissed: ['pyarrow', 'lxml'],
      persistedOptional: [],
    })).toEqual(['pyarrow'])

    // FeatureNotFound naming lxml with persisted optional probe triggers lxml only.
    expect(classifyPyodideReplay({
      exitCode: 1,
      excType: 'FeatureNotFound',
      excMsg: "Couldn't find a tree builder with the features you requested: lxml.",
      libMissed: [],
      persistedOptional: ['lxml'],
    })).toEqual({ targets: ['lxml'], rule: 'library' })

    // RuntimeError naming scipy with persisted optional probe triggers scipy + seaborn reload path.
    expect(classifyPyodideReplay({
      exitCode: 1,
      excType: 'RuntimeError',
      excMsg: 'Cumulative KDE evaluation requires scipy',
      libMissed: [],
      persistedOptional: ['scipy'],
    })).toEqual({ targets: ['scipy'], rule: 'library' })

    // Missing-dependency exception fallback uses this run's libMissed.
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'ModuleNotFoundError', excMsg: '', libMissed: ['lzma'], persistedOptional: [],
    })).toEqual(['lzma'])
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'CompressionError', excMsg: 'lzma module is not available', libMissed: ['lzma'],
    })).toEqual(['lzma'])

    // Word boundaries and package aliases.
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'RuntimeError', excMsg: 'noscipy', persistedOptional: ['scipy'],
    })).toEqual([])
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'RuntimeError', excMsg: 'engine calamine unavailable', persistedOptional: ['python_calamine'],
    })).toEqual(['python_calamine'])
    expect(decidePyodideReplay({
      exitCode: 1, excType: 'RuntimeError', excMsg: 'fitz failed', persistedOptional: ['fitz'],
      packageByImport: { fitz: 'pymupdf' },
    })).toEqual(['fitz'])
  })

  it('removes the bs4 regex heuristic and embeds probe, stack classification, pure reload and replay limits', () => {
    const source = buildPyodideWorkerSource()
    expect(source).not.toContain("imports.indexOf('bs4')")
    expect(source).not.toContain("/['\"](?:lxml|xml)['\"]/u")
    for (const token of [
      '__DshMissingWheelProbe', 'sys._getframe(1)', "'<frozen importlib'", "'/importlib/'",
      "endswith('/importlib.py')", "co_name.startswith('__dsh_')", "filename == '<string>'",
      "filename == '<stdin>'", "filename.startswith('/dsh/')", '__dsh_user_missed',
      '__dsh_lib_missed', '__dsh_run_lib_callers', '__dsh_optional_probes', '__dsh_known_imports',
      '__dsh_loaded_imports', '__dsh_exc_type', '__dsh_exc_msg', 'str(exc)[:512]',
      '__dsh_collect_probe_report', '__dsh_evict_pure_python_callers', 'sys.builtin_module_names',
      '.so', '__dsh_optional_probes[caller_pkg] =', 'importlib.invalidate_caches()',
      'MAX_REPLAYS = 2', 'resetWorkspace(task)', 'persistedOptional', '__dsh_scan_imports',
      '__dsh_optional_probe_modules', '__dsh_reload_mixed_callers', 'importlib.reload', 'HTTPSHandler',
      'HTTPSConnection',
    ]) {
      expect(source, token).toContain(token)
    }
    expect(source).toContain('__dsh_exc_type = type(exc).__name__')
    expect(source).toContain("__dsh_exc_type = ''")
    expect(source).toContain('const MAX_REPLAYS = 2;')
  })
})

describe('Pyodide CJK font selection, lazy loading and replay', () => {
  const fontPath = (name: string): string => `/usr/share/fonts/cjk/${name}`

  it('selects explicitly named fonts from sources and skips already-materialized fonts', () => {
    expect(collectNeededFonts([
      `from reportlab.pdfbase.ttfonts import TTFont`,
      `font = TTFont('SC', '${fontPath('NotoSerifSC-Regular.ttf')}')`,
    ], ['reportlab'], [])).toEqual(['NotoSerifSC-Regular.ttf'])
    expect(collectNeededFonts([
      `a = '${fontPath('LXGWWenKaiLite-Regular.ttf')}'`,
      `b = '${fontPath('NotoSansJP-Regular.ttf')}'`,
      `c = '${fontPath('NotoSansSC-Bold.ttf')}'`,
    ], ['fpdf'], [])).toEqual(['NotoSansSC-Bold.ttf', 'LXGWWenKaiLite-Regular.ttf', 'NotoSansJP-Regular.ttf'])
    expect(collectNeededFonts([
      `path = '${fontPath('NotoSansSC-Regular.ttf')}'`,
    ], ['matplotlib'], ['NotoSansSC-Regular.ttf'])).toEqual([])
    // Any explicit filename suppresses the matplotlib implicit fallback.
    expect(collectNeededFonts([
      `import matplotlib.pyplot as plt`,
      `plt.title('中文图表')`,
      `path = '${fontPath('NotoSerifSC-Bold.ttf')}'`,
    ], ['matplotlib'], [])).toEqual(['NotoSerifSC-Bold.ttf'])
  })

  it('falls back to one matplotlib CJK font by script and never guesses for reportlab/fpdf/Pillow', () => {
    expect(collectNeededFonts(['import matplotlib.pyplot as plt\nplt.title("中文图表")'], ['matplotlib'], []))
      .toEqual(['NotoSansSC-Regular.ttf'])
    expect(collectNeededFonts(['import matplotlib.pyplot as plt\nplt.title("日本語グラフ")'], ['matplotlib'], []))
      .toEqual(['NotoSansJP-Regular.ttf'])
    expect(collectNeededFonts(['import matplotlib.pyplot as plt\nplt.title("한국어 차트")'], ['matplotlib'], []))
      .toEqual(['NotoSansKR-Regular.ttf'])
    // Korean fallback requires no Han/kana; Han+kana pick JP, Han-only picks SC.
    expect(collectNeededFonts(['import matplotlib\nplt.title("한국어 中文")'], ['matplotlib'], []))
      .toEqual(['NotoSansSC-Regular.ttf'])
    expect(collectNeededFonts(['import matplotlib\nplt.title("中文 グラフ")'], ['matplotlib'], []))
      .toEqual(['NotoSansJP-Regular.ttf'])
    expect(collectNeededFonts(['import matplotlib.pyplot as plt\nplt.title("plain ascii")'], ['matplotlib'], []))
      .toEqual([])
    expect(collectNeededFonts(['from reportlab.pdfgen import canvas\nc.drawString(1, 1, "中文")'], ['reportlab'], []))
      .toEqual([])
    expect(collectNeededFonts(['from fpdf import FPDF\npdf.cell(1, 1, "中文")'], ['fpdf'], []))
      .toEqual([])
    expect(collectNeededFonts(['from PIL import ImageDraw\ndraw.text((0, 0), "中文")'], ['PIL'], []))
      .toEqual([])
    expect(collectNeededFonts(['import matplotlib\nplt.title("中文")'], ['matplotlib'], ['NotoSansSC-Regular.ttf']))
      .toEqual([])
    expect(collectNeededFonts(['print("中文")'], ['numpy'], [])).toEqual([])
  })

  it('detects dynamically named font paths from FileNotFoundError and reportlab TTFError for one bounded replay', () => {
    expect(collectMissingFontsFromError(
      "FileNotFoundError: [Errno 44] No such file or directory: '/usr/share/fonts/cjk/NotoSerifSC-Regular.ttf'",
      [],
    )).toEqual(['NotoSerifSC-Regular.ttf'])
    expect(collectMissingFontsFromError(
      'TTFError: Cannot extract font file: /usr/share/fonts/cjk/LXGWWenKaiLite-Regular.ttf',
      [],
    )).toEqual(['LXGWWenKaiLite-Regular.ttf'])
    expect(collectMissingFontsFromError(
      "ValueError: '/usr/share/fonts/cjk/NotoSansKR-Regular.ttf' is not a font",
      [],
    )).toEqual(['NotoSansKR-Regular.ttf'])
    expect(collectMissingFontsFromError(
      "FileNotFoundError: '/usr/share/fonts/cjk/NotoSerifSC-Regular.ttf'",
      ['NotoSerifSC-Regular.ttf'],
    )).toEqual([])
    expect(collectMissingFontsFromError('FileNotFoundError: /tmp/missing.ttf', [])).toEqual([])
    expect(collectMissingFontsFromError('', [])).toEqual([])
  })

  it('embeds the single-source font classifier, font README, matplotlib registration and dynamic-path replay in the worker', () => {
    const source = buildPyodideWorkerSource()
    for (const name of PYODIDE_FONT_LOGICAL_NAMES) expect(source, name).toContain(name)
    for (const token of [
      "const FONT_DIR = '/usr/share/fonts/cjk';",
      'README.txt',
      "pyodide.FS.mkdirTree(FONT_DIR)",
      'PYODIDE_FONT_FILES',
      'function collectNeededFonts',
      'function collectMissingFontsFromError',
      'matplotlib.font_manager.fontManager.addfont(',
      "matplotlib.rcParams['font.sans-serif']",
      "matplotlib.rcParams['axes.unicode_minus'] = False",
      'const MAX_REPLAYS = 2;',
      "collectMissingFontsFromError(report.excMsg, Array.from(loadedFonts))",
      'await loadFonts(missingFonts, isMatplotlibLoaded())',
      'loadedFonts.add(name)',
      "const FONT_DIR = '/usr/share/fonts/cjk';",
    ]) {
      expect(source, token).toContain(token)
    }
    expect(source).toContain('collectNeededFonts(collected.sources, imports, [])')
    expect(source).not.toContain('else if (matplotlibExpected && loadedFonts.size > 0)')
    expect(source).not.toContain("FONT_DIR = '/dsh")
    expect(source).toContain("walk('/dsh')")
    expect(source).toContain("shutil.rmtree('/dsh', ignore_errors=True)")
    expect(source).not.toContain('dsh-web:pyodide-fonts')
  })
})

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

  it('loadWheels single-flights per file, enforces the whitelist, caches bytes and returns independent ArrayBuffers', async () => {
    const [firstFile] = Object.keys(PYODIDE_WHEELS_INTEGRITY).sort()
    expect(firstFile).toBeDefined()
    const payload = new Uint8Array([1, 2, 3, 4, 255])
    const urls: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolvePromise => { release = resolvePromise })
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      await gate
      return new Response(payload, { status: 200 })
    }) as unknown as typeof fetch
    const loader = createPyodideAssetLoader({ origin: ORIGIN, fetchImpl })
    const first = loader.loadWheels([firstFile as string])
    const second = loader.loadWheels([firstFile as string])
    release()
    const [one, two] = await Promise.all([first, second])
    expect(urls).toEqual([`${ORIGIN}/pyodide/${firstFile as string}`])
    expect(one[firstFile as string]).toBeInstanceOf(ArrayBuffer)
    expect(new Uint8Array(one[firstFile as string])).toEqual(payload)
    expect(one[firstFile as string]).not.toBe(two[firstFile as string])
    const cached = await loader.loadWheels([firstFile as string])
    expect(urls).toHaveLength(1)
    expect(cached[firstFile as string]).not.toBe(one[firstFile as string])
    expect(new Uint8Array(cached[firstFile as string])).toEqual(payload)
    await expect(loader.loadWheels(['wheels/not-listed.whl'])).rejects.toThrow(/not allowed/)
    await expect(loader.loadWheels(['../x.whl'])).rejects.toThrow(/not allowed/)
    await expect(loader.loadWheels([firstFile as string, 'wheels/constructor'])).rejects.toThrow(/not allowed/)
    await expect(loader.loadWheels(['fonts/constructor.ttf'])).rejects.toThrow(/not allowed/)

    // Fonts share the same allowlisted, single-flight lazy asset channel.
    const [fontFile] = Object.keys(PYODIDE_FONTS_INTEGRITY).sort()
    expect(fontFile).toBeDefined()
    const fontUrls: string[] = []
    const fontLoader = createPyodideAssetLoader({
      origin: ORIGIN,
      fetchImpl: (async (input: RequestInfo | URL) => {
        fontUrls.push(String(input))
        return new Response(payload, { status: 200 })
      }) as unknown as typeof fetch,
    })
    const fontReply = await fontLoader.loadWheels([fontFile as string])
    expect(fontUrls).toEqual([`${ORIGIN}/pyodide/${fontFile as string}`])
    expect(new Uint8Array(fontReply[fontFile as string] as ArrayBuffer)).toEqual(payload)
    expect(fontUrls).toHaveLength(1)
    await fontLoader.loadWheels([fontFile as string])
    expect(fontUrls).toHaveLength(1)
  })

  it('uses a 48 MiB default resident cache for wheels and CJK fonts', () => {
    expect(PYODIDE_DEFAULT_MAX_WHEEL_CACHE_BYTES).toBe(48 * 1024 * 1024)
  })

  it('bounds the host wheel cache by bytes in LRU order and keeps oversized batches intact', async () => {
    const files = Object.keys(PYODIDE_WHEELS_INTEGRITY).sort().slice(0, 3)
    expect(files).toHaveLength(3)
    const payloads = new Map(files.map((file, index) => [file, new Uint8Array([index + 1, index + 1, index + 1, index + 1])]))
    const urls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      const file = files.find(candidate => url.endsWith(`/${candidate}`))
      if (file === undefined) return new Response('missing', { status: 404 })
      return new Response(payloads.get(file)!.slice(), { status: 200 })
    }) as unknown as typeof fetch
    const loader = createPyodideAssetLoader({ origin: ORIGIN, fetchImpl, maxWheelCacheBytes: 8 })
    const [a, b, c] = files as [string, string, string]
    await loader.loadWheels([a])
    await loader.loadWheels([b])
    expect(urls).toHaveLength(2)
    // Touch A so B becomes the LRU victim.
    await loader.loadWheels([a])
    expect(urls).toHaveLength(2)
    await loader.loadWheels([c])
    expect(urls).toHaveLength(3)
    await loader.loadWheels([a])
    expect(urls).toHaveLength(3)
    await loader.loadWheels([b])
    expect(urls).toHaveLength(4)
    expect(new Uint8Array((await loader.loadWheels([a]))[a] as ArrayBuffer)).toEqual(payloads.get(a))
    expect(new Uint8Array((await loader.loadWheels([c]))[c] as ArrayBuffer)).toEqual(payloads.get(c))

    // Single wheel larger than the cap is served but never retained.
    const singleUrls: string[] = []
    const singleLoader = createPyodideAssetLoader({
      origin: ORIGIN,
      maxWheelCacheBytes: 3,
      fetchImpl: (async (input: RequestInfo | URL) => {
        singleUrls.push(String(input))
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await singleLoader.loadWheels([a])
    await singleLoader.loadWheels([a])
    expect(singleUrls).toHaveLength(2)

    // Oversized batch returns every byte from that batch before LRU eviction.
    const batchUrls: string[] = []
    const batchLoader = createPyodideAssetLoader({
      origin: ORIGIN,
      maxWheelCacheBytes: 5,
      fetchImpl: (async (input: RequestInfo | URL) => {
        batchUrls.push(String(input))
        const file = files.find(candidate => String(input).endsWith(`/${candidate}`))!
        return new Response(payloads.get(file)!.slice(), { status: 200 })
      }) as unknown as typeof fetch,
    })
    const batch = await batchLoader.loadWheels([a, b, c])
    expect(batchUrls).toHaveLength(3)
    for (const file of [a, b, c]) {
      expect(new Uint8Array(batch[file] as ArrayBuffer)).toEqual(payloads.get(file))
    }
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
    expect(BROWSER_SHELL_COMMANDS.has('bash')).toBe(true)
    expect(BROWSER_SHELL_COMMANDS.has('python')).toBe(false)
    expect(BROWSER_SHELL_COMMANDS.has('python3')).toBe(false)
    expect(BROWSER_SHELL_COMMANDS.has('uname')).toBe(false)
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
    const vfs = new MemoryVfs()
    vfs.mkdirSync('/dsh', { recursive: true })
    const pyExecs: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let listener: ((event: { data: unknown }) => void) | undefined
    let resolveExit: ((code: number) => void) | undefined
    const exit = new Promise<number>(resolvePromise => { resolveExit = resolvePromise })
    const emit = (data: unknown): void => { listener?.({ data }) }
    const failure = (code: string, message: string): Error & { code: string } => {
      const error = new Error(message) as Error & { code: string }
      error.code = code
      return error
    }
    const bytesOf = (value: unknown): Uint8Array => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      return new Uint8Array(0)
    }
    const fsReply = (id: number, op: string, args: readonly unknown[]): void => {
      try {
        let result: unknown
        switch (op) {
          case 'stat': {
            const path = String(args[0])
            if (path === '/dev/null') { result = { directory: false, size: 0, mtimeMs: 0, mode: 0o666 }; break }
            if (!vfs.existsSync(path)) throw failure('ENOENT', `stat '${path}'`)
            const stats = vfs.statSync(path)
            result = { directory: stats.isDirectory(), size: stats.size, mtimeMs: stats.mtimeMs, mode: Number(stats.mode) & 0o777 }
            break
          }
          case 'list': {
            const path = String(args[0])
            if (!vfs.existsSync(path)) throw failure('ENOENT', `list '${path}'`)
            result = (vfs.readdirSync(path, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>)
              .map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
            break
          }
          case 'readBytes': {
            const path = String(args[0])
            if (path === '/dev/null') { result = new Uint8Array(0); break }
            if (!vfs.existsSync(path)) throw failure('ENOENT', `read '${path}'`)
            const data = vfs.readFileSync(path)
            result = typeof data === 'string' ? encoder.encode(data) : data
            break
          }
          case 'writeBytes': {
            const path = String(args[0])
            const bytes = bytesOf(args[1])
            if (path === '/dev/null') { result = undefined; break }
            if (args[2] === true) vfs.appendFileSync(path, bytes)
            else vfs.writeFileSync(path, bytes)
            break
          }
          case 'mkdir': vfs.mkdirSync(String(args[0]), { recursive: args[1] === true }); break
          case 'remove': {
            const options = (args[1] ?? {}) as { recursive?: boolean; force?: boolean }
            vfs.rmSync(String(args[0]), { recursive: options.recursive === true, force: options.force === true })
            break
          }
          case 'rename': vfs.renameSync(String(args[0]), String(args[1])); break
          case 'chmod': vfs.chmodSync(String(args[0]), Number(args[1])); break
          default: throw new Error(`unexpected op ${op}`)
        }
        queueMicrotask(() => emit({ t: 'fs-reply', id, value: result }))
      } catch (error) {
        const failureFrame = {
          code: (error as { code?: string }).code ?? 'EIO',
          message: error instanceof Error ? error.message : String(error),
        }
        queueMicrotask(() => emit({ t: 'fs-reply', id, failure: failureFrame }))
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
    expect(decoder.decode(vfs.readFileSync('/dsh/which.txt') as Uint8Array)).toContain('python3')
    expect(pyExecs).toHaveLength(1)
    expect(pyExecs[0]?.argv).toEqual(['python3', '-c', 'print(1)'])
    expect(pyExecs[0]?.stdin).toBe('hi\n')
    expect(decoder.decode(vfs.readFileSync('/dsh/out.txt') as Uint8Array)).toBe('PYS:hi\n')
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
    for (const token of [
      'let wheelFetchAllowed = false;',
      'const pendingWheelBytes = new Map();',
      'function lockedSandboxFetch(input)',
      'wheelFetchAllowed && pendingWheelBytes.has(url)',
      "lockGlobal('fetch', lockedSandboxFetch);",
      '__dsh_scan_imports',
      'checkIntegrity: false',
      'messageCallback: function () {}',
      'matplotlib.pyplot',
      "FS.mkdirTree('/home/pyodide/.config/matplotlib')",
    ]) {
      expect(source, token).toContain(token)
    }
    expect(source).not.toContain('pyodide._api')
    expect(source).not.toContain('pyodide.API')
    expect(srcdoc).toContain('dsh-web:pyodide-wheels')
    expect(srcdoc).toContain('dsh-web:pyodide-wheels-error')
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

interface FakeSandboxFrame {
  style: { display: string }
  attrs: Map<string, string>
  srcdoc: string
  contentWindow: object
  removed: boolean
  workerPort?: MessagePort
  pagePort?: MessagePort
  workerMessages: Record<string, unknown>[]
  setAttribute(name: string, value: string): void
  remove(): void
}


async function createSandboxHarness(options: { maxWheelCacheBytes?: number } = {}): Promise<{
  sandbox: PyodideSandbox
  posted: PageToWorkerFrame[]
  frame: FakeSandboxFrame
}> {
  const listeners = new Set<(event: MessageEvent) => void>()
  const frames: FakeSandboxFrame[] = []
  let onWorkerMessage: ((frame: FakeSandboxFrame, message: Record<string, unknown>) => void) | undefined
  const windowStub = {
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') listeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') listeners.delete(listener)
    },
  }
  const documentStub = {
    createElement() {
      const frame: FakeSandboxFrame = {
        style: { display: '' },
        attrs: new Map(),
        srcdoc: '',
        contentWindow: {},
        removed: false,
        workerMessages: [],
        setAttribute(name: string, value: string) { frame.attrs.set(name, value) },
        remove() { frame.removed = true },
      }
      frames.push(frame)
      return frame
    },
    body: {
      appendChild(frame: FakeSandboxFrame) {
        const channel = new MessageChannel()
        const workerPort = channel.port1
        const pagePort = channel.port2
        frame.workerPort = workerPort
        frame.pagePort = pagePort
        workerPort.onmessage = (event: MessageEvent) => {
          const message = event.data as Record<string, unknown>
          frame.workerMessages.push(message)
          onWorkerMessage?.(frame, message)
        }
        queueMicrotask(() => {
          for (const listener of [...listeners]) {
            listener({
              source: frame.contentWindow,
              origin: 'null',
              data: { t: 'dsh-web:pyodide-hello' },
              ports: [pagePort],
            } as unknown as MessageEvent)
          }
        })
      },
    },
  }
  onWorkerMessage = (frame, message) => {
    if (message.t === 'dsh-web:pyodide-init') frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-ready' })
  }
  const posted: PageToWorkerFrame[] = []
  const sandbox = new PyodideSandbox({
    postToWorker: frame => { posted.push(frame) },
    document: documentStub as unknown as Document,
    window: windowStub as unknown as Window,
    bootTimeoutMs: 2000,
    ...(options.maxWheelCacheBytes === undefined ? {} : { maxWheelCacheBytes: options.maxWheelCacheBytes }),
  })
  const assets: PyodideAssetBundle = {
    pyodideJs: new ArrayBuffer(1),
    pyodideAsmJs: new ArrayBuffer(1),
    pyodideAsmWasm: new ArrayBuffer(1),
    pythonStdlibZip: new ArrayBuffer(1),
    pyodideLockJson: new ArrayBuffer(1),
  }
  sandbox.handleWorkerFrame({ t: 'dsh-web:pyodide-assets', assets })
  sandbox.handleWorkerFrame({
    t: 'dsh-web:pyodide-exec', runId: 1, argv: ['python3', '-c', 'print(1)'],
    cwd: '/dsh', env: {}, stdin: '', snapshot: [], writableRoots: [],
  })
  await expect.poll(() => frames.length).toBe(1)
  const frame = frames[0] as FakeSandboxFrame
  await expect.poll(() => frame.workerMessages.some(message => message.t === 'dsh-web:pyodide-run')).toBe(true)
  return { sandbox, posted, frame }
}

describe('Pyodide WebAssembly availability guard', () => {
  it('fails fast with zero asset requests and a clear message when WebAssembly is unavailable', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly')
    Object.defineProperty(globalThis, 'WebAssembly', { value: undefined, configurable: true, writable: true })
    const posted: PageToWorkerFrame[] = []
    let createdIframes = 0
    const documentStub = {
      createElement() {
        createdIframes += 1
        throw new Error('iframe creation must not happen without WebAssembly')
      },
    }
    try {
      const sandbox = new PyodideSandbox({
        postToWorker: frame => { posted.push(frame) },
        document: documentStub as unknown as Document,
        window: {} as Window,
      })
      sandbox.handleWorkerFrame({
        t: 'dsh-web:pyodide-exec',
        runId: 7,
        argv: ['python3', '-c', 'print(1)'],
        cwd: '/dsh',
        env: {},
        stdin: '',
        snapshot: [],
        writableRoots: [],
      })
      await expect.poll(() => posted.some(frame => frame.t === 'dsh-web:pyodide-result'), { timeout: 1000 }).toBe(true)
      const result = posted.find(frame => frame.t === 'dsh-web:pyodide-result') as Extract<
        PageToWorkerFrame, { t: 'dsh-web:pyodide-result' }>
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('WebAssembly')
      expect(result.stderr).toContain('Lockdown Mode')
      expect(result.stderr).toContain('Safari')
      expect(posted.some(frame => frame.t === 'dsh-web:pyodide-request-assets')).toBe(false)
      expect(posted.some(frame => frame.t === 'dsh-web:pyodide-request-wheels')).toBe(false)
      expect(createdIframes).toBe(0)
    } finally {
      if (original === undefined) delete (globalThis as { WebAssembly?: unknown }).WebAssembly
      else Object.defineProperty(globalThis, 'WebAssembly', original)
    }
  })

  it('adds a worker-side WebAssembly availability fallback to the generated worker source', () => {
    const source = buildPyodideWorkerSource()
    expect(source).toMatch(/typeof WebAssembly === 'undefined'/)
    expect(source).toContain('Lockdown Mode')
    expect(source).toContain('Safari')
  })

  it('defines __file__ to the absolute script path only for script invocations', () => {
    const source = buildPyodideWorkerSource()
    const scriptBlockStart = source.indexOf("if kind == 'script':")
    const moduleBlockStart = source.indexOf("if kind == 'module':", scriptBlockStart)
    expect(scriptBlockStart).toBeGreaterThan(-1)
    expect(moduleBlockStart).toBeGreaterThan(scriptBlockStart)
    const scriptBlock = source.slice(scriptBlockStart, moduleBlockStart)
    const assignIndex = scriptBlock.indexOf("main_mod.__dict__['__file__'] = script_abs")
    const execIndex = scriptBlock.indexOf("exec(compile(source, script_abs, 'exec'), main_mod.__dict__)")
    expect(assignIndex).toBeGreaterThan(-1)
    expect(execIndex).toBeGreaterThan(assignIndex)
    expect(source.match(/main_mod\.__dict__\['__file__'\]/gu)).toHaveLength(1)
  })
})

describe('PyodideSandbox wheel cache and generation isolation', () => {
  it('caches a late host wheel response without delivering it to the dead generation, then serves a new generation from cache', async () => {
    const listeners = new Set<(event: MessageEvent) => void>()
    const frames: FakeSandboxFrame[] = []
    let onWorkerMessage: ((frame: FakeSandboxFrame, message: Record<string, unknown>) => void) | undefined
    const windowStub = {
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') listeners.add(listener)
      },
      removeEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') listeners.delete(listener)
      },
    }
    const documentStub = {
      createElement() {
        const frame: FakeSandboxFrame = {
          style: { display: '' },
          attrs: new Map(),
          srcdoc: '',
          contentWindow: {},
          removed: false,
          workerMessages: [],
          setAttribute(name: string, value: string) { frame.attrs.set(name, value) },
          remove() { frame.removed = true },
        }
        frames.push(frame)
        return frame
      },
      body: {
        appendChild(frame: FakeSandboxFrame) {
          const channel = new MessageChannel()
          const workerPort = channel.port1
          const pagePort = channel.port2
          frame.workerPort = workerPort
          frame.pagePort = pagePort
          workerPort.onmessage = (event: MessageEvent) => {
            const message = event.data as Record<string, unknown>
            frame.workerMessages.push(message)
            onWorkerMessage?.(frame, message)
          }
          queueMicrotask(() => {
            for (const listener of [...listeners]) {
              listener({
                source: frame.contentWindow,
                origin: 'null',
                data: { t: 'dsh-web:pyodide-hello' },
                ports: [pagePort],
              } as unknown as MessageEvent)
            }
          })
        },
      },
    }
    onWorkerMessage = (frame, message) => {
      if (message.t === 'dsh-web:pyodide-init') {
        frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-ready' })
      }
    }
    const posted: PageToWorkerFrame[] = []
    const sandbox = new PyodideSandbox({
      postToWorker: frame => { posted.push(frame) },
      document: documentStub as unknown as Document,
      window: windowStub as unknown as Window,
      bootTimeoutMs: 2000,
    })
    const assets: PyodideAssetBundle = {
      pyodideJs: new ArrayBuffer(1),
      pyodideAsmJs: new ArrayBuffer(1),
      pyodideAsmWasm: new ArrayBuffer(1),
      pythonStdlibZip: new ArrayBuffer(1),
      pyodideLockJson: new ArrayBuffer(1),
    }
    sandbox.handleWorkerFrame({ t: 'dsh-web:pyodide-assets', assets })
    const execFrame = (runId: number) => ({
      t: 'dsh-web:pyodide-exec' as const,
      runId,
      argv: ['python3', '-c', 'print(1)'],
      cwd: '/dsh',
      env: {},
      stdin: '',
      snapshot: [],
      writableRoots: [],
    })
    sandbox.handleWorkerFrame(execFrame(1))
    await expect.poll(() => frames.length).toBe(1)
    const first = frames[0] as FakeSandboxFrame
    await expect.poll(() => first.workerMessages.some(message => message.t === 'dsh-web:pyodide-run')).toBe(true)
    const firstPagePost = vi.spyOn(first.pagePort as MessagePort, 'postMessage')
    first.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId: 5, files: ['wheels/demo.whl'] })
    await expect.poll(() => posted.find(frame => frame.t === 'dsh-web:pyodide-request-wheels')).toBeDefined()
    const hostReq = posted.find(frame => frame.t === 'dsh-web:pyodide-request-wheels') as Extract<
      PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>
    expect(hostReq.files).toEqual(['wheels/demo.whl'])

    sandbox.handleWorkerFrame({ t: 'dsh-web:pyodide-kill', runId: 1 })
    await expect.poll(() => first.removed).toBe(true)
    const lateBytes = new Uint8Array([9, 8, 7, 6])
    sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels',
      reqId: hostReq.reqId,
      wheels: { 'wheels/demo.whl': lateBytes.slice().buffer },
    })
    expect(firstPagePost.mock.calls.some(call => (call[0] as { t?: unknown } | undefined)?.t === 'dsh-web:pyodide-wheels')).toBe(false)

    sandbox.handleWorkerFrame(execFrame(2))
    await expect.poll(() => frames.length).toBe(2)
    const second = frames[1] as FakeSandboxFrame
    await expect.poll(() => second.workerMessages.some(message => message.t === 'dsh-web:pyodide-run')).toBe(true)
    second.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId: 9, files: ['wheels/demo.whl'] })
    await expect.poll(() => second.workerMessages.some(message =>
      message.t === 'dsh-web:pyodide-wheels' && message.reqId === 9)).toBe(true)
    const reply = second.workerMessages.find(message =>
      message.t === 'dsh-web:pyodide-wheels' && message.reqId === 9) as { wheels: Record<string, ArrayBuffer> }
    expect(new Uint8Array(reply.wheels['wheels/demo.whl'] as ArrayBuffer)).toEqual(lateBytes)
    expect(posted.filter(frame => frame.t === 'dsh-web:pyodide-request-wheels')).toHaveLength(1)
  })

  it('enforces bounded byte LRU in the page sandbox and delivers oversized batches intact', async () => {
    const makePayloads = (files: readonly string[]): Record<string, Uint8Array> => {
      const out: Record<string, Uint8Array> = {}
      files.forEach((file, index) => { out[file] = new Uint8Array([index + 1, index + 1, index + 1, index + 1]) })
      return out
    }
    const [a, b, c] = ['wheels/a.whl', 'wheels/b.whl', 'wheels/c.whl'] as const
    const payloads = makePayloads([a, b, c])
    const defaultHarness = await createSandboxHarness()
    expect((defaultHarness.sandbox as unknown as { maxWheelCacheBytes: number }).maxWheelCacheBytes).toBe(48 * 1024 * 1024)
    const harness = await createSandboxHarness({ maxWheelCacheBytes: 8 })
    const ask = async (reqId: number, files: readonly string[]): Promise<{
      hostReq: Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }> | undefined
      reply: Record<string, unknown>
    }> => {
      const postedBefore = harness.posted.length
      harness.frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId, files })
      await new Promise(resolve => setTimeout(resolve, 20))
      const hostReq = harness.posted.slice(postedBefore).find(frame =>
        frame.t === 'dsh-web:pyodide-request-wheels') as Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }> | undefined
      if (hostReq !== undefined) {
        const wheels: Record<string, ArrayBuffer> = {}
        for (const file of hostReq.files) wheels[file] = payloads[file]!.slice().buffer
        harness.sandbox.handleWorkerFrame({ t: 'dsh-web:pyodide-wheels', reqId: hostReq.reqId, wheels })
      }
      await expect.poll(() => harness.frame.workerMessages.some(message =>
        (message.t === 'dsh-web:pyodide-wheels' || message.t === 'dsh-web:pyodide-wheels-error')
        && message.reqId === reqId), { timeout: 1000 }).toBe(true)
      const reply = harness.frame.workerMessages.find(message =>
        (message.t === 'dsh-web:pyodide-wheels' || message.t === 'dsh-web:pyodide-wheels-error')
        && message.reqId === reqId) as Record<string, unknown>
      return { hostReq, reply }
    }

    expect((await ask(1, [a])).hostReq?.files).toEqual([a])
    expect((await ask(2, [b])).hostReq?.files).toEqual([b])
    expect((await ask(3, [a])).hostReq).toBeUndefined()
    expect((await ask(4, [c])).hostReq?.files).toEqual([c])
    expect((await ask(5, [a])).hostReq).toBeUndefined()
    const evicted = await ask(6, [b])
    expect(evicted.hostReq?.files).toEqual([b])
    expect(evicted.reply.t).toBe('dsh-web:pyodide-wheels')
    const evictedWheels = evicted.reply.wheels as Record<string, ArrayBuffer>
    expect(new Uint8Array(evictedWheels[b] as ArrayBuffer)).toEqual(payloads[b])

    // A batch exceeding the cache cap is still delivered intact (no eviction miss).
    const batchHarness = await createSandboxHarness({ maxWheelCacheBytes: 5 })
    batchHarness.frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId: 11, files: [a, b, c] })
    await expect.poll(() => batchHarness.posted.find(frame =>
      frame.t === 'dsh-web:pyodide-request-wheels')).toBeDefined()
    const batchHostReq = batchHarness.posted.find(frame =>
      frame.t === 'dsh-web:pyodide-request-wheels') as Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>
    const batchWheels: Record<string, ArrayBuffer> = {}
    for (const file of [a, b, c]) batchWheels[file] = payloads[file]!.slice().buffer
    batchHarness.sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels', reqId: batchHostReq.reqId, wheels: batchWheels,
    })
    await expect.poll(() => batchHarness.frame.workerMessages.some(message => message.t === 'dsh-web:pyodide-wheels')).toBe(true)
    const batchReply = batchHarness.frame.workerMessages.find(message => message.t === 'dsh-web:pyodide-wheels') as {
      wheels: Record<string, ArrayBuffer>
    }
    for (const file of [a, b, c]) {
      expect(new Uint8Array(batchReply.wheels[file] as ArrayBuffer)).toEqual(payloads[file])
    }
    expect(batchHarness.frame.workerMessages.some(message => message.t === 'dsh-web:pyodide-wheels-error')).toBe(false)
  })

  it('snapshots partial cache hits so a late response from an older generation cannot evict them mid-request', async () => {
    const [a, b, c, d] = ['wheels/a.whl', 'wheels/b.whl', 'wheels/c.whl', 'wheels/d.whl'] as const
    const bytes = (value: number): Uint8Array => new Uint8Array([value, value, value, value])
    const payloads: Record<string, Uint8Array> = { [a]: bytes(1), [b]: bytes(2), [c]: bytes(3), [d]: bytes(4) }
    const harness = await createSandboxHarness({ maxWheelCacheBytes: 8 })

    // Prime the page cache with A (4 bytes).
    harness.frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId: 1, files: [a] })
    await expect.poll(() => harness.posted.find(frame => frame.t === 'dsh-web:pyodide-request-wheels')).toBeDefined()
    const firstReq = harness.posted.find(frame => frame.t === 'dsh-web:pyodide-request-wheels') as Extract<
      PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>
    harness.sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels', reqId: firstReq.reqId, wheels: { [a]: payloads[a]!.slice().buffer },
    })
    await expect.poll(() => harness.frame.workerMessages.some(message =>
      message.t === 'dsh-web:pyodide-wheels' && message.reqId === 1)).toBe(true)

    // Mixed request hits A and asks the Host only for B; A is snapshotted now.
    harness.frame.workerPort?.postMessage({ t: 'dsh-web:pyodide-request-wheels', reqId: 2, files: [a, b] })
    await expect.poll(() => harness.posted.filter(frame => frame.t === 'dsh-web:pyodide-request-wheels')).toHaveLength(2)
    const secondReq = harness.posted.filter(frame =>
      frame.t === 'dsh-web:pyodide-request-wheels')[1] as Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>
    expect(secondReq.files).toEqual([b])

    // Late/unknown wheel responses from older work evict A from the 8-byte LRU.
    harness.sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels', reqId: 901, wheels: { [c]: payloads[c]!.slice().buffer },
    })
    harness.sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels', reqId: 902, wheels: { [d]: payloads[d]!.slice().buffer },
    })

    // The mixed response delivers B plus the snapshotted A with no cache miss.
    harness.sandbox.handleWorkerFrame({
      t: 'dsh-web:pyodide-wheels', reqId: secondReq.reqId, wheels: { [b]: payloads[b]!.slice().buffer },
    })
    await expect.poll(() => harness.frame.workerMessages.some(message =>
      message.t === 'dsh-web:pyodide-wheels' && message.reqId === 2)).toBe(true)
    expect(harness.frame.workerMessages.some(message => message.t === 'dsh-web:pyodide-wheels-error')).toBe(false)
    const reply = harness.frame.workerMessages.find(message =>
      message.t === 'dsh-web:pyodide-wheels' && message.reqId === 2) as { wheels: Record<string, ArrayBuffer> }
    expect(new Uint8Array(reply.wheels[a] as ArrayBuffer)).toEqual(payloads[a])
    expect(new Uint8Array(reply.wheels[b] as ArrayBuffer)).toEqual(payloads[b])
  })

})
