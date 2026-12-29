/**
 * Host Worker side of the double-sandboxed Pyodide Python runtime:
 * same-origin verified asset loader, Landlock-bounded VFS snapshot builder,
 * environment sanitizer, and authoritative writeback validator.
 */
import { PYODIDE_FONTS_INTEGRITY, PYODIDE_INTEGRITY, PYODIDE_WHEELS_INTEGRITY } from '../generated/vfs-integrity.ts'
import type { PyodideAssetBundle, PyodideFsChange, PyodideSnapshotFile } from '../shared/protocol.ts'
import { isCredentialsPath } from './opfs.ts'

export const PYODIDE_MAX_TOTAL_BYTES = 64 * 1024 * 1024
export const PYODIDE_MAX_FILE_BYTES = 25 * 1024 * 1024
export const PYODIDE_MAX_FILES = 2000
export const PYODIDE_MAX_CHANGES = 500
export const PYODIDE_DEFAULT_MAX_WHEEL_CACHE_BYTES = 48 * 1024 * 1024

export interface PyodideQuotaLimits {
  readonly maxFiles?: number
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
  readonly maxChanges?: number
}

export type PyodidePolicy =
  | {
    readonly mode: 'landlock'
    readonly cwd: string
    readonly readOnly: readonly string[]
    readonly readWrite: readonly string[]
  }
  | { readonly mode: 'danger-full-access'; readonly cwd: string }

export interface PyodideVfs {
  existsSync(path: string): boolean
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean; size: number }
  readdirSync(path: string, options: { withFileTypes: true }): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  readFileSync(path: string): string | Uint8Array
  writeFileSync(path: string, data: string | Uint8Array): void
  mkdirSync(path: string, options?: { recursive?: boolean }): unknown
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

const encoder = new TextEncoder()

/** Resolve a POSIX path against cwd, clamping `..` at root and stripping trailing slashes. */
export function resolvePosixPath(path: string, cwd = '/'): string {
  const input = path.startsWith('/') ? path : `${cwd.replace(/\/+$/u, '') || '/'}/${path}`
  const segments: string[] = []
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function dirnamePosix(path: string): string {
  const index = path.lastIndexOf('/')
  if (index <= 0) return '/'
  return path.slice(0, index)
}

function containsPath(root: string, path: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`)
}

const TMP_ALIAS_INSTALLED = new WeakSet<object>()
const SINGLE_PATH_VFS_METHODS = [
  'readFileSync', 'existsSync', 'statSync', 'readdirSync', 'realpathSync', 'mkdirSync',
  'writeFileSync', 'openFileSync', 'appendFileSync', 'truncateSync', 'chmodSync',
  'unlinkSync', 'rmSync', 'mkdtempSync', 'whenReadable', 'open', 'opendir',
] as const
const TWO_PATH_VFS_METHODS = ['renameSync', 'linkSync'] as const

/** Map absolute `/tmp` and `/tmp/...` paths onto `/dsh/tmp` so all tools share one temp namespace. */
export function normalizeTmpVfsPath(path: string): string {
  if (!path.startsWith('/')) return path
  const hasTrailingSlash = path.length > 1 && path.endsWith('/')
  const resolved = resolvePosixPath(path, '/')
  let mapped: string | undefined
  if (resolved === '/tmp') mapped = '/dsh/tmp'
  else if (resolved.startsWith('/tmp/')) mapped = `/dsh/tmp${resolved.slice('/tmp'.length)}`
  if (mapped === undefined) return path
  return hasTrailingSlash ? `${mapped}/` : mapped
}

/** Idempotently alias `/tmp` -> `/dsh/tmp` on the host MemoryVfs instance and ensure `/dsh/tmp` exists. */
export function installTmpAlias(vfs: object): void {
  if (TMP_ALIAS_INSTALLED.has(vfs)) return
  TMP_ALIAS_INSTALLED.add(vfs)
  const record = vfs as Record<string, unknown>
  for (const method of SINGLE_PATH_VFS_METHODS) {
    const original = record[method]
    if (typeof original !== 'function') continue
    record[method] = function wrappedSinglePath(...args: unknown[]): unknown {
      if (typeof args[0] === 'string') args[0] = normalizeTmpVfsPath(args[0])
      return (original as (...inner: unknown[]) => unknown).apply(this, args)
    }
  }
  for (const method of TWO_PATH_VFS_METHODS) {
    const original = record[method]
    if (typeof original !== 'function') continue
    record[method] = function wrappedTwoPath(...args: unknown[]): unknown {
      if (typeof args[0] === 'string') args[0] = normalizeTmpVfsPath(args[0])
      if (typeof args[1] === 'string') args[1] = normalizeTmpVfsPath(args[1])
      return (original as (...inner: unknown[]) => unknown).apply(this, args)
    }
  }
  const existsSync = record.existsSync
  const mkdirSync = record.mkdirSync
  if (typeof existsSync === 'function' && typeof mkdirSync === 'function') {
    if (!existsSync.call(vfs, '/dsh/tmp')) mkdirSync.call(vfs, '/dsh/tmp', { recursive: true })
  }
}

/** Map a Landlock launcher path onto the Worker VFS (/tmp -> /dsh/tmp, drop /dev/null). */
function mapLandlockPath(raw: string, cwd: string): string | undefined {
  const absolute = resolvePosixPath(raw, cwd)
  if (absolute === '/dev/null' || absolute.startsWith('/dev/null/')) return undefined
  if (absolute === '/tmp') return '/dsh/tmp'
  if (absolute.startsWith('/tmp/')) return `/dsh/tmp${absolute.slice('/tmp'.length)}`
  return absolute
}

function uniquePaths(paths: readonly (string | undefined)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    if (path === undefined || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

/** Resolve a policy into readable and writable VFS roots. */
export function resolvePyodideGrants(policy: PyodidePolicy): { readable: string[]; writable: string[] } {
  if (policy.mode === 'danger-full-access') {
    return { readable: ['/'], writable: ['/dsh/workspace', '/dsh/tmp', '/dsh/home'] }
  }
  const readOnly = policy.readOnly.map(path => mapLandlockPath(path, policy.cwd))
  const readWrite = policy.readWrite.map(path => mapLandlockPath(path, policy.cwd))
  return {
    readable: uniquePaths([...readOnly, ...readWrite]),
    // Only VFS paths under /dsh can ever be targets of Host writeback.
    writable: uniquePaths(readWrite.filter((path): path is string => path !== undefined && containsPath('/dsh', path))),
  }
}

function isForbiddenPyodidePath(path: string): boolean {
  if (isCredentialsPath(path)) return true
  if (path === '/dsh/node_modules' || path.startsWith('/dsh/node_modules/')) return true
  if (path === '/dsh/manifest.json') return true
  return false
}

export function isReadablePath(path: string, readableRoots: readonly string[]): boolean {
  return readableRoots.some(root => containsPath(root, path))
}

export function isWritablePath(path: string, writableRoots: readonly string[]): boolean {
  return writableRoots.some(root => containsPath(root, path))
}

function entryOf(vfs: PyodideVfs, path: string): { directory: boolean; size: number } | undefined {
  try {
    if (!vfs.existsSync(path)) return undefined
    const stats = vfs.statSync(path)
    return { directory: stats.isDirectory(), size: stats.size }
  } catch {
    return undefined
  }
}

function readBytes(vfs: PyodideVfs, path: string): Uint8Array | undefined {
  try {
    const data = vfs.readFileSync(path)
    if (typeof data === 'string') return encoder.encode(data)
    if (data instanceof Uint8Array) return data.slice()
    return new Uint8Array(data as ArrayBuffer)
  } catch {
    return undefined
  }
}

/**
 * Build a quota-bounded read-only snapshot for the sandbox. Candidate roots
 * are visited in priority order (explicit argv paths, cwd, readWrite roots,
 * /dsh/tmp, /dsh/home/skills) after Landlock readable-root filtering and
 * unconditional credential/internal exclusions.
 */
export function buildPyodideSnapshot(
  vfs: PyodideVfs,
  policy: PyodidePolicy,
  cwd: string,
  argv: readonly string[],
  limits: PyodideQuotaLimits = {},
): PyodideSnapshotFile[] {
  const maxFiles = limits.maxFiles ?? PYODIDE_MAX_FILES
  const maxFileBytes = limits.maxFileBytes ?? PYODIDE_MAX_FILE_BYTES
  const maxTotalBytes = limits.maxTotalBytes ?? PYODIDE_MAX_TOTAL_BYTES
  const grants = resolvePyodideGrants(policy)
  const files = new Map<string, Uint8Array>()
  const visitedDirectories = new Set<string>()
  let totalBytes = 0

  const addFile = (rawPath: string): void => {
    const path = resolvePosixPath(rawPath, cwd)
    if (files.has(path) || files.size >= maxFiles) return
    if (!isReadablePath(path, grants.readable) || isForbiddenPyodidePath(path)) return
    const entry = entryOf(vfs, path)
    if (entry === undefined || entry.directory) return
    if (entry.size > maxFileBytes || totalBytes + entry.size > maxTotalBytes) return
    const bytes = readBytes(vfs, path)
    if (bytes === undefined || bytes.byteLength > maxFileBytes) return
    if (totalBytes + bytes.byteLength > maxTotalBytes) return
    files.set(path, bytes)
    totalBytes += bytes.byteLength
  }

  const addTree = (rawRoot: string): void => {
    const root = resolvePosixPath(rawRoot, cwd)
    if (visitedDirectories.has(root)) return
    const entry = entryOf(vfs, root)
    if (entry === undefined) return
    if (!entry.directory) {
      addFile(root)
      return
    }
    visitedDirectories.add(root)
    if (isForbiddenPyodidePath(root)) return
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = vfs.readdirSync(root, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const child of entries) {
      const childPath = root === '/' ? `/${child.name}` : `${root}/${child.name}`
      if (child.isDirectory()) addTree(childPath)
      else if (child.isFile()) addFile(childPath)
    }
  }

  // 1. Explicit argv paths first (script.py, data files, ...).
  for (const token of argv.slice(1)) {
    if (token === '' || token.startsWith('-') || token.includes('\0')) continue
    const candidate = resolvePosixPath(token, cwd)
    if (entryOf(vfs, candidate) !== undefined) addTree(candidate)
  }
  // 2-5. Working directory, writable grants, temp, and skills.
  addTree(cwd)
  for (const root of grants.writable) addTree(root)
  addTree('/dsh/tmp')
  addTree('/dsh/home/skills')
  addTree('/dsh/home/attachments/v1/files')

  return [...files.entries()].map(([path, bytes]) => ({ path, bytes }))
}

const SENSITIVE_ENV = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)(?:_|$)/i

/** Scrub secrets from the sandbox environment; point TMPDIR at /dsh/tmp only when writable. */
export function sanitizePyodideEnv(
  env: Readonly<Record<string, string | undefined>>,
  writableRoots: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.toUpperCase() === 'DEEPSEEK_API_KEY' || SENSITIVE_ENV.test(key)) continue
    if (key === 'TMPDIR' || key === 'TMP' || key === 'TEMP') continue
    out[key] = value
  }
  if (writableRoots.some(root => containsPath(root, '/dsh/tmp'))) out.TMPDIR = '/dsh/tmp'
  if (out.MPLBACKEND === undefined) out.MPLBACKEND = 'Agg'
  if (out.MPLCONFIGDIR === undefined) out.MPLCONFIGDIR = '/home/pyodide/.config/matplotlib'
  return out
}

export interface PyodideWritebackResult {
  readonly blocked: string[]
}

/**
 * Authoritatively validate and apply sandbox writeback. Every path is
 * independently checked against Landlock grants, forbidden credentials and
 * runtime internals, and change/byte quotas; rejected paths are never applied.
 */
export function applyPyodideWriteback(
  vfs: PyodideVfs,
  policy: PyodidePolicy,
  changes: readonly PyodideFsChange[],
  blockedPaths: readonly string[],
  limits: PyodideQuotaLimits = {},
): PyodideWritebackResult {
  const maxFileBytes = limits.maxFileBytes ?? PYODIDE_MAX_FILE_BYTES
  const maxTotalBytes = limits.maxTotalBytes ?? PYODIDE_MAX_TOTAL_BYTES
  const maxChanges = limits.maxChanges ?? PYODIDE_MAX_CHANGES
  const writableRoots = resolvePyodideGrants(policy).writable
  const blocked: string[] = []
  const blockedSet = new Set<string>()
  const block = (path: string): void => {
    if (blockedSet.has(path)) return
    blockedSet.add(path)
    blocked.push(path)
  }
  for (const path of blockedPaths) {
    if (typeof path === 'string') block(path)
  }

  if (changes.length > maxChanges) {
    block('writeback limit exceeded')
    return { blocked }
  }

  const validatePath = (raw: string): string | undefined => {
    if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || !raw.startsWith('/')) return undefined
    if (raw.split('/').includes('..')) return undefined
    const normalized = resolvePosixPath(raw, '/')
    if (normalized === '/dev/null' || normalized.startsWith('/dev/null/')) return undefined
    if (isForbiddenPyodidePath(normalized)) return undefined
    if (!writableRoots.some(root => containsPath(root, normalized))) return undefined
    if (blockedSet.has(raw) || blockedSet.has(normalized)) return undefined
    return normalized
  }

  let totalBytes = 0
  for (const change of changes) {
    if (change === null || typeof change !== 'object') continue
    const normalized = validatePath(change.path)
    if (normalized === undefined) {
      block(change.path)
      continue
    }
    try {
      if (change.kind === 'mkdir') {
        vfs.mkdirSync(normalized, { recursive: true })
      } else if (change.kind === 'remove') {
        if (writableRoots.includes(normalized)) {
          block(change.path)
          continue
        }
        if (!vfs.existsSync(normalized)) continue
        // Only remove files or already-empty directories: every removed file
        // is an explicit change, so unseen VFS entries can never be swept away.
        vfs.rmSync(normalized, { recursive: false, force: true })
      } else if (change.kind === 'write') {
        const bytes = change.bytes
        if (!(bytes instanceof Uint8Array)) {
          block(change.path)
          continue
        }
        if (bytes.byteLength > maxFileBytes || totalBytes + bytes.byteLength > maxTotalBytes) {
          block(change.path)
          continue
        }
        const parent = dirnamePosix(normalized)
        if (parent !== '/' && !vfs.existsSync(parent)) vfs.mkdirSync(parent, { recursive: true })
        vfs.writeFileSync(normalized, bytes)
        totalBytes += bytes.byteLength
      } else {
        block(change.path)
      }
    } catch {
      block(change.path)
    }
  }
  return { blocked }
}

export interface PyodideAssetLoaderOptions {
  readonly origin: string
  readonly fetchImpl?: typeof fetch
  readonly maxWheelCacheBytes?: number
}

export interface PyodideAssetLoader {
  load(): Promise<PyodideAssetBundle>
  loadWheels(files: readonly string[]): Promise<Record<string, ArrayBuffer>>
}

/**
 * Lazy single-flight loader for the five same-origin /pyodide assets. The
 * injected/global fetch passes through the Worker interceptor, so every byte
 * is SHA-256 verified before it enters the cache.
 */
export function createPyodideAssetLoader(options: PyodideAssetLoaderOptions): PyodideAssetLoader {
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const base = options.origin.replace(/\/+$/u, '')
  const maxWheelCacheBytes = options.maxWheelCacheBytes ?? PYODIDE_DEFAULT_MAX_WHEEL_CACHE_BYTES
  let cached: Record<string, Uint8Array> | undefined
  let inflight: Promise<Record<string, Uint8Array>> | undefined
  const wheelCache = new Map<string, Uint8Array>()
  let wheelCacheBytes = 0
  const wheelInflight = new Map<string, Promise<Uint8Array>>()

  const getCachedWheel = (file: string): Uint8Array | undefined => {
    const hit = wheelCache.get(file)
    if (hit === undefined) return undefined
    wheelCache.delete(file)
    wheelCache.set(file, hit)
    return hit
  }

  const putCachedWheel = (file: string, bytes: Uint8Array): void => {
    const existing = wheelCache.get(file)
    if (existing !== undefined) {
      wheelCache.delete(file)
      wheelCacheBytes -= existing.byteLength
    }
    if (bytes.byteLength > maxWheelCacheBytes) return
    wheelCache.set(file, bytes)
    wheelCacheBytes += bytes.byteLength
    while (wheelCacheBytes > maxWheelCacheBytes) {
      const oldest = wheelCache.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = wheelCache.get(oldest)
      wheelCache.delete(oldest)
      wheelCacheBytes -= evicted?.byteLength ?? 0
    }
  }

  const fetchWheel = (file: string): Promise<Uint8Array> => {
    const cachedWheel = getCachedWheel(file)
    if (cachedWheel !== undefined) return Promise.resolve(cachedWheel)
    const existing = wheelInflight.get(file)
    if (existing !== undefined) return existing
    const request = (async (): Promise<Uint8Array> => {
      const response = await fetchImpl(`${base}/pyodide/${file}`, { method: 'GET', credentials: 'same-origin' })
      if (!response.ok) {
        throw new Error(`pyodide wheel ${file} failed to load (HTTP ${String(response.status)})`)
      }
      return new Uint8Array(await response.arrayBuffer())
    })()
    const tracked = request.then(
      (bytes) => {
        wheelInflight.delete(file)
        return bytes
      },
      (error: unknown) => {
        wheelInflight.delete(file)
        throw error
      },
    )
    wheelInflight.set(file, tracked)
    return tracked
  }

  const fetchAll = async (): Promise<Record<string, Uint8Array>> => {
    const keys = Object.keys(PYODIDE_INTEGRITY) as Array<keyof typeof PYODIDE_INTEGRITY>
    const buffers = await Promise.all(keys.map(async (key) => {
      const entry = PYODIDE_INTEGRITY[key]
      const response = await fetchImpl(`${base}/pyodide/${entry.file}`, { method: 'GET', credentials: 'same-origin' })
      if (!response.ok) {
        throw new Error(`pyodide asset ${entry.file} failed to load (HTTP ${String(response.status)})`)
      }
      return [key, new Uint8Array(await response.arrayBuffer())] as const
    }))
    const result: Record<string, Uint8Array> = {}
    for (const [key, bytes] of buffers) result[key] = bytes
    return result
  }

  const ensure = (): Promise<Record<string, Uint8Array>> => {
    if (cached !== undefined) return Promise.resolve(cached)
    if (inflight === undefined) {
      inflight = fetchAll().then((bytes) => {
        cached = bytes
        inflight = undefined
        return bytes
      }, (error: unknown) => {
        inflight = undefined
        throw error
      })
    }
    return inflight
  }

  return {
    async load(): Promise<PyodideAssetBundle> {
      const bytes = await ensure()
      const copy = (key: keyof typeof PYODIDE_INTEGRITY): ArrayBuffer => {
        const source = bytes[key] as Uint8Array
        return source.slice().buffer
      }
      return {
        pyodideJs: copy('pyodideJs'),
        pyodideAsmJs: copy('pyodideAsmJs'),
        pyodideAsmWasm: copy('pyodideAsmWasm'),
        pythonStdlibZip: copy('pythonStdlibZip'),
        pyodideLockJson: copy('pyodideLockJson'),
      }
    },
    async loadWheels(files: readonly string[]): Promise<Record<string, ArrayBuffer>> {
      const unique = [...new Set(files)]
      for (const file of unique) {
        if (!Object.hasOwn(PYODIDE_WHEELS_INTEGRITY, file) && !Object.hasOwn(PYODIDE_FONTS_INTEGRITY, file)) {
          throw new Error(`pyodide asset is not allowed: ${file}`)
        }
      }
      const bytesByFile = await Promise.all(unique.map(async file => [file, await fetchWheel(file)] as const))
      // Build the complete batch result before LRU insertion/eviction so a
      // batch larger than the cache cap can never fail with a missing wheel.
      const result: Record<string, ArrayBuffer> = {}
      for (const [file, bytes] of bytesByFile) result[file] = bytes.slice().buffer
      for (const [file, bytes] of bytesByFile) putCachedWheel(file, bytes)
      return result
    },
  }
}
