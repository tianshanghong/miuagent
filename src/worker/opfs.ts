/**
 * OPFS persistence for the host Worker: path-guarded mirror of /dsh/home and
 * /dsh/workspace mutations, startup hydrate overlay, graceful ephemeral
 * fallback, and plaintext-credential exclusion.
 */
import { packTar } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/tar.ts'
import type { VfsMutation } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/types.ts'
import type { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'

export const VFS_ROOT = '/dsh'
export const CREDENTIALS_VFS_PATH = '/dsh/home/.credentials.yaml'

export interface BackupLimits {
  readonly maxCompressedBytes: number
  readonly maxUncompressedBytes: number
  readonly maxEntries: number
}

export const DEFAULT_BACKUP_LIMITS: BackupLimits = {
  maxCompressedBytes: 128 * 1024 * 1024,
  maxUncompressedBytes: 256 * 1024 * 1024,
  maxEntries: 10_000,
}

export interface ValidatedBackup {
  readonly directories: ReadonlySet<string>
  readonly files: ReadonlyMap<string, Uint8Array>
}

export interface RestoreBackupResult {
  readonly fileCount: number
  readonly dirCount: number
}

interface SyncAccessHandleLike {
  truncate(length: number): void
  write(data: Uint8Array, options?: { at?: number }): number
  flush(): void
  close(): void
}

interface OpfsWritableLike {
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

interface OpfsFileHandleLike {
  createSyncAccessHandle?(): Promise<SyncAccessHandleLike>
  createWritable?(): Promise<OpfsWritableLike>
  getFile(): Promise<File>
}

interface OpfsEntryLike {
  readonly kind: 'file' | 'directory'
  readonly name: string
}

interface OpfsDirHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirHandleLike>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  values(): AsyncIterableIterator<OpfsEntryLike>
}

function directoryOf(handle: OpfsDirHandleLike, name: string): Promise<OpfsDirHandleLike> {
  return handle.getDirectoryHandle(name, { create: true })
}

/**
 * Normalize an absolute VFS path and map it to an OPFS-relative path under
 * home/ or workspace/. Throws on traversal (`..`), NULs, or paths outside the
 * two persistable roots.
 */
export function opfsPathFor(vfsPath: string, root = VFS_ROOT): string {
  if (typeof vfsPath !== 'string' || vfsPath.length === 0) throw new Error('OPFS path guard: empty path')
  if (vfsPath.includes('\0') || vfsPath.includes('\\')) throw new Error('OPFS path guard: illegal character')
  if (!vfsPath.startsWith('/')) throw new Error('OPFS path guard: path must be absolute')
  const rawSegments = vfsPath.split('/')
  if (rawSegments.some(segment => segment === '..')) throw new Error('OPFS path guard: traversal segment rejected')
  const segments: string[] = []
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue
    segments.push(segment)
  }
  const rootSegments = root.split('/').filter(Boolean)
  const rootPrefix = `/${rootSegments.join('/')}`
  const rest = segments.slice(0, rootSegments.length).join('/') === rootSegments.join('/')
    ? segments.slice(rootSegments.length)
    : undefined
  if (rest === undefined || rest.length === 0) throw new Error(`OPFS path guard: outside ${rootPrefix}`)
  if (rest.length < 2) throw new Error(`OPFS path guard: path must stay under ${rootPrefix}/home or ${rootPrefix}/workspace`)
  if (rest[0] !== 'home' && rest[0] !== 'workspace') {
    throw new Error(`OPFS path guard: path must stay under ${rootPrefix}/home or ${rootPrefix}/workspace`)
  }
  return rest.join('/')
}

/** Whether an OPFS-relative path is the credentials document or an atomic-write sibling (tmp/lock). */
export function isCredentialsRelativePath(relative: string): boolean {
  return relative === 'home/.credentials.yaml' || relative.startsWith('home/.credentials.yaml.')
}

/** Platform-owned home patch (regenerated with the VFS image) and its atomic temp/lock siblings. */
export function isPlatformConfigRelativePath(relative: string): boolean {
  return relative === 'home/cordis.patch.yml' || relative.startsWith('home/cordis.patch.yml.')
}

/** Ephemeral/regenerable upstream cache and atomic staging directories excluded from OPFS and backups. */
export function isEphemeralCacheRelativePath(relative: string): boolean {
  return relative === 'home/cache'
    || relative.startsWith('home/cache/')
    || relative === 'home/attachments/v1/tmp'
    || relative.startsWith('home/attachments/v1/tmp/')
}

/** Whether an OPFS-relative path must never be hydrated or persisted (credentials + platform config + ephemeral cache). */
export function isOpfsExcludedRelativePath(relative: string): boolean {
  return isCredentialsRelativePath(relative)
    || isPlatformConfigRelativePath(relative)
    || isEphemeralCacheRelativePath(relative)
}

/** Whether a VFS path is the plaintext credentials document or its atomic-write temp/lock sibling. */
export function isCredentialsPath(vfsPath: string, root = VFS_ROOT): boolean {
  try {
    return isCredentialsRelativePath(opfsPathFor(vfsPath, root))
  } catch {
    const normalized = vfsPath.replace(/\\/g, '/').replace(/\/+/g, '/')
    const prefix = `${root.replace(/\/+$/, '')}/home/`
    if (!normalized.startsWith(prefix)) return false
    return isCredentialsRelativePath(`home/${normalized.slice(prefix.length)}`)
  }
}

/** Whether a VFS path is the platform home patch or an atomic-write temp/lock sibling. */
export function isPlatformConfigPath(vfsPath: string, root = VFS_ROOT): boolean {
  try {
    return isPlatformConfigRelativePath(opfsPathFor(vfsPath, root))
  } catch {
    const normalized = vfsPath.replace(/\\/g, '/').replace(/\/+/g, '/')
    const prefix = `${root.replace(/\/+$/, '')}/home/`
    if (!normalized.startsWith(prefix)) return false
    return isPlatformConfigRelativePath(`home/${normalized.slice(prefix.length)}`)
  }
}

/** Gzip bytes with the platform CompressionStream. */
export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Inflate a gzip stream with a hard ceiling, cancelling immediately when exceeded. */
export async function inflateGzipBounded(bytes: Uint8Array, maxUncompressedBytes: number): Promise<Uint8Array> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new Error('Backup file is not a valid .tar.gz archive')
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let exceedsLimit = false
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'))
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxUncompressedBytes) {
        exceedsLimit = true
        try {
          await reader.cancel()
        } catch {
          // The stream is already being torn down.
        }
        break
      }
      chunks.push(value)
    }
  } catch {
    throw new Error('Backup gzip stream is invalid or corrupted')
  }
  if (exceedsLimit) throw new Error('Backup exceeds maximum uncompressed size')
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function parseOctalField(bytes: Uint8Array, offset: number, length: number, allowEmpty: boolean): number | undefined {
  let start = offset
  let end = offset + length
  while (start < end && (bytes[start] === 0 || bytes[start] === 0x20)) start += 1
  while (end > start && (bytes[end - 1] === 0 || bytes[end - 1] === 0x20)) end -= 1
  let digits = ''
  for (let index = start; index < end; index += 1) {
    const byte = bytes[index] as number
    if (byte < 0x30 || byte > 0x37) return undefined
    digits += String.fromCharCode(byte)
  }
  if (digits === '') return allowEmpty ? 0 : undefined
  const value = Number.parseInt(digits, 8)
  return Number.isSafeInteger(value) ? value : undefined
}

function readTarField(bytes: Uint8Array, offset: number, length: number): string {
  let end = offset
  while (end < offset + length && bytes[end] !== 0) end += 1
  return new TextDecoder().decode(bytes.subarray(offset, end))
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false
  return true
}

/** Strictly validate and parse a gzipped ustar backup into OPFS-relative paths. */
export async function parseAndValidateBackup(
  compressedBytes: Uint8Array,
  limits?: Partial<BackupLimits>,
): Promise<ValidatedBackup> {
  const resolved: BackupLimits = { ...DEFAULT_BACKUP_LIMITS, ...(limits ?? {}) }
  if (compressedBytes.byteLength === 0) throw new Error('Backup file is empty')
  if (compressedBytes.byteLength > resolved.maxCompressedBytes) {
    throw new Error('Backup exceeds maximum compressed size')
  }
  const tar = await inflateGzipBounded(compressedBytes, resolved.maxUncompressedBytes)
  if (tar.byteLength < 512 || tar.byteLength % 512 !== 0) {
    throw new Error('Backup archive is truncated or not a valid tar file')
  }

  const directories = new Set<string>()
  const files = new Map<string, Uint8Array>()
  let offset = 0
  let entryCount = 0
  while (offset < tar.byteLength) {
    const header = tar.subarray(offset, offset + 512)
    if (isZeroBlock(header)) break
    entryCount += 1
    if (entryCount > resolved.maxEntries) throw new Error('Backup archive contains too many entries')

    const storedChecksum = parseOctalField(header, 148, 8, false)
    let actualChecksum = 0
    for (let index = 0; index < 512; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : (header[index] as number)
    }
    if (storedChecksum === undefined || storedChecksum !== actualChecksum) {
      throw new Error('Backup tar header checksum mismatch')
    }

    const typeflag = header[156] as number
    if (typeflag !== 0x30 && typeflag !== 0x00 && typeflag !== 0x35) {
      throw new Error(`Backup archive contains unsupported entry type 0x${typeflag.toString(16)}`)
    }
    const size = parseOctalField(header, 124, 12, true)
    if (size === undefined) throw new Error('Backup tar header has an invalid size field')
    const dataStart = offset + 512
    const paddedSize = Math.ceil(size / 512) * 512
    if (!Number.isSafeInteger(paddedSize) || dataStart + paddedSize > tar.byteLength) {
      throw new Error('Backup archive is truncated')
    }

    const shortName = readTarField(header, 0, 100)
    const prefix = readTarField(header, 345, 155)
    let rawName = prefix === '' ? shortName : `${prefix}/${shortName}`
    if (rawName.length === 0 || rawName.includes('\0') || rawName.includes('\\') || rawName.startsWith('/')) {
      throw new Error('Backup archive contains an unsafe entry path')
    }
    if (rawName.startsWith('./')) rawName = rawName.slice(2)
    const isDir = typeflag === 0x35 || rawName.endsWith('/')
    if (isDir && size !== 0) throw new Error('Backup archive directory entry must have zero size')
    const trimmed = rawName.endsWith('/') ? rawName.slice(0, -1) : rawName

    offset = dataStart + paddedSize

    if (isDir && (trimmed === '' || trimmed === '.')) continue
    if (isDir && (trimmed === 'home' || trimmed === 'workspace')) continue

    let relative: string
    try {
      relative = opfsPathFor(`/dsh/${trimmed}`)
    } catch {
      throw new Error('Backup archive contains an entry outside home/ or workspace/')
    }
    if (isOpfsExcludedRelativePath(relative)) continue

    if (isDir) {
      if (files.has(relative)) throw new Error('Backup archive contains conflicting file and directory paths')
      let current = ''
      for (const segment of relative.split('/')) {
        current = current === '' ? segment : `${current}/${segment}`
        if (files.has(current)) throw new Error('Backup archive contains conflicting file and directory paths')
        directories.add(current)
      }
      continue
    }

    if (directories.has(relative) || files.has(relative)) {
      throw new Error('Backup archive contains conflicting or duplicate paths')
    }
    const segments = relative.split('/')
    let current = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = current === '' ? (segments[index] as string) : `${current}/${segments[index] as string}`
      if (files.has(current)) throw new Error('Backup archive contains conflicting file and directory paths')
      directories.add(current)
    }
    files.set(relative, tar.subarray(dataStart, dataStart + size))
  }

  if (files.size === 0 && directories.size === 0) {
    throw new Error('Backup archive contains no restorable files or directories')
  }
  return { directories, files }
}

/** Snapshot the persistable MemoryVfs home/workspace tree as a gzipped ustar archive. */
export async function snapshotVfsToTarGz(vfs: MemoryVfs, vfsRoot = VFS_ROOT): Promise<Uint8Array> {
  const entries: Record<string, Uint8Array> = {}
  const walk = (directory: string): void => {
    let items: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      items = vfs.readdirSync(directory, { withFileTypes: true }) as unknown as Array<{
        name: string; isDirectory(): boolean; isFile(): boolean
      }>
    } catch {
      return
    }
    for (const item of items) {
      const full = `${directory}/${item.name}`
      let relative: string
      try {
        relative = opfsPathFor(full, vfsRoot)
      } catch {
        continue
      }
      if (isOpfsExcludedRelativePath(relative)) continue
      if (item.isDirectory()) {
        entries[`${relative}/`] = new Uint8Array(0)
        walk(full)
      } else if (item.isFile()) {
        try {
          const data = vfs.readFileSync(full)
          entries[relative] = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
        } catch (error) {
          console.warn('dsh-web opfs: skipping VFS backup file', full, error)
        }
      }
    }
  }
  for (const top of ['home', 'workspace']) {
    const root = `${vfsRoot}/${top}`
    try {
      if (!vfs.existsSync(root) || !vfs.statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    entries[`${top}/`] = new Uint8Array(0)
    walk(root)
  }
  return gzipBytes(packTar(entries))
}

/** Durable OPFS mirror over a dedicated Worker's sync access handles. */
export class OpfsPersistence {
  private queue: Promise<void> = Promise.resolve()
  private frozen = false

  constructor(private readonly root: OpfsDirHandleLike, private readonly vfsRoot = VFS_ROOT) {}

  /** Enqueue a serialized OPFS task; failures are logged and never break later writes. */
  private push(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task).catch((error: unknown) => {
      console.warn('dsh-web opfs: mutation failed', error)
    })
    this.queue = next
    return next
  }

  private async ensureDir(relativeDir: string): Promise<OpfsDirHandleLike> {
    let current = this.root
    if (relativeDir === '') return current
    for (const segment of relativeDir.split('/')) {
      current = await directoryOf(current, segment)
    }
    return current
  }

  private split(relativePath: string): { parent: string; name: string } {
    const index = relativePath.lastIndexOf('/')
    if (index === -1) return { parent: '', name: relativePath }
    return { parent: relativePath.slice(0, index), name: relativePath.slice(index + 1) }
  }

  private async writeRaw(relativePath: string, bytes: Uint8Array): Promise<void> {
    const { parent, name } = this.split(relativePath)
    const directory = await this.ensureDir(parent)
    const handle = await directory.getFileHandle(name, { create: true })
    let syncError: unknown
    if (typeof handle.createSyncAccessHandle === 'function') {
      try {
        const access = await handle.createSyncAccessHandle()
        try {
          access.truncate(0)
          access.write(bytes, { at: 0 })
          access.flush()
        } finally {
          access.close()
        }
        return
      } catch (error) {
        const nameOfError = error instanceof Error ? error.name : undefined
        const fallbackable = error instanceof TypeError || nameOfError === 'TypeError' || nameOfError === 'NotSupportedError'
        if (!fallbackable || typeof handle.createWritable !== 'function') throw error
        syncError = error
      }
    }
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable()
      try {
        await writable.write(bytes)
        await writable.close()
      } catch (error) {
        try { await writable.abort?.() } catch { /* already closed or aborted */ }
        throw error
      }
      return
    }
    if (syncError !== undefined) throw syncError
    throw new Error('OPFS file handle supports neither createSyncAccessHandle nor createWritable')
  }

  private async mkdirRaw(relativePath: string): Promise<void> {
    await this.ensureDir(relativePath)
  }

  private async removeRaw(relativePath: string): Promise<void> {
    const { parent, name } = this.split(relativePath)
    if (name === '') return
    try {
      const directory = await this.ensureDir(parent)
      await directory.removeEntry(name, { recursive: true })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return
      throw error
    }
  }

  /** Walk OPFS home/ and workspace/ into one gzipped overlay tar, skipping bad files and credentials. */
  async hydrate(): Promise<Uint8Array | undefined> {
    const files: Record<string, Uint8Array> = {}
    const walk = async (directory: OpfsDirHandleLike, prefix: string): Promise<void> => {
      try {
        for await (const entry of directory.values()) {
          const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
          if (isOpfsExcludedRelativePath(relative)) continue
          if (entry.kind === 'directory') {
            try {
              const child = await directory.getDirectoryHandle(entry.name)
              files[`${relative}/`] = new Uint8Array(0)
              await walk(child, relative)
            } catch (error) {
              console.warn('dsh-web opfs: skipping unreadable directory', relative, error)
            }
            continue
          }
          try {
            const handle = await directory.getFileHandle(entry.name)
            const file = await handle.getFile()
            files[relative] = new Uint8Array(await file.arrayBuffer())
          } catch (error) {
            console.warn('dsh-web opfs: skipping unreadable file', relative, error)
          }
        }
      } catch (error) {
        console.warn('dsh-web opfs: skipping unreadable root', prefix || '/', error)
      }
    }
    for (const top of ['home', 'workspace']) {
      try {
        const handle = await this.root.getDirectoryHandle(top)
        await walk(handle, top)
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
          console.warn('dsh-web opfs: failed to open', top, error)
        }
      }
    }
    if (Object.keys(files).length === 0) return undefined
    return gzipBytes(packTar(files))
  }

  /** Mirror one committed VFS mutation; paths outside home/workspace and credentials are skipped. */
  persistMutation(mutation: VfsMutation): Promise<void> {
    if (this.frozen) return Promise.resolve()
    let relative: string
    try {
      relative = opfsPathFor(mutation.path, this.vfsRoot)
    } catch {
      return Promise.resolve()
    }
    if (isOpfsExcludedRelativePath(relative)) return Promise.resolve()
    if (mutation.kind === 'chmod') return Promise.resolve()
    if (mutation.kind === 'write') {
      const bytes = mutation.bytes
      return this.push(() => this.writeRaw(relative, bytes))
    }
    if (mutation.kind === 'mkdir') return this.push(() => this.mkdirRaw(relative))
    return this.push(() => this.removeRaw(relative))
  }

  /** Validate fully, then atomically replace OPFS home/workspace with the backup contents. */
  async restoreFromTarGz(
    compressedBytes: Uint8Array,
    limits?: Partial<BackupLimits>,
  ): Promise<RestoreBackupResult> {
    const validated = await parseAndValidateBackup(compressedBytes, limits)
    this.frozen = true
    await this.queue
    for (const top of ['home', 'workspace']) {
      try {
        await this.root.removeEntry(top, { recursive: true })
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
      }
    }
    await this.mkdirRaw('workspace/deepseek-harness/default-workspace')
    const directories = [...validated.directories].sort((left, right) => (
      left.length - right.length || left.localeCompare(right)
    ))
    for (const directory of directories) await this.mkdirRaw(directory)
    for (const [relative, bytes] of validated.files) await this.writeRaw(relative, bytes)
    return { fileCount: validated.files.size, dirCount: validated.directories.size }
  }

  /** Seed an empty OPFS with the initial VFS home/workspace tree (files and empty directories). */
  persistInitialHome(vfs: MemoryVfs): Promise<void> {
    const roots = [`${this.vfsRoot}/home`, `${this.vfsRoot}/workspace`]
    const files: Array<{ relative: string; bytes: Uint8Array }> = []
    const emptyDirectories = new Set<string>()
    const walk = (directory: string, root: string): void => {
      let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
      try {
        entries = vfs.readdirSync(directory, { withFileTypes: true }) as unknown as Array<{
          name: string; isDirectory(): boolean; isFile(): boolean
        }>
      } catch {
        return
      }
      if (directory !== root && entries.length === 0) {
        try {
          emptyDirectories.add(opfsPathFor(directory, this.vfsRoot))
        } catch {
          // Directories outside the persistable roots are ignored.
        }
      }
      for (const entry of entries) {
        const full = `${directory}/${entry.name}`
        let relative: string
        try {
          relative = opfsPathFor(full, this.vfsRoot)
        } catch {
          continue
        }
        if (isOpfsExcludedRelativePath(relative)) continue
        if (entry.isDirectory()) {
          walk(full, root)
        } else if (entry.isFile()) {
          try {
            const data = vfs.readFileSync(full)
            files.push({ relative, bytes: typeof data === 'string' ? new TextEncoder().encode(data) : data })
          } catch (error) {
            console.warn('dsh-web opfs: skipping VFS home file', full, error)
          }
        }
      }
    }
    for (const root of roots) walk(root, root)
    return this.push(async () => {
      for (const directory of emptyDirectories) await this.mkdirRaw(directory)
      for (const file of files) await this.writeRaw(file.relative, file.bytes)
    })
  }

  /** Resolve once every queued OPFS write has flushed to its sync access handle. */
  flush(): Promise<void> {
    return this.queue
  }
}

export interface OpfsOpenResult {
  readonly persistence: OpfsPersistence | undefined
  readonly ephemeral: boolean
}

/** Open OPFS for the Host Worker, degrading to ephemeral memory when unavailable (private mode). */
export async function openOpfs(storage?: StorageManager): Promise<OpfsOpenResult> {
  const manager = storage ?? (typeof navigator !== 'undefined' ? navigator.storage : undefined)
  try {
    if (manager === undefined || typeof manager.getDirectory !== 'function') {
      return { persistence: undefined, ephemeral: true }
    }
    const root = await manager.getDirectory() as unknown as OpfsDirHandleLike
    const FileHandleCtor = (globalThis as unknown as { FileSystemFileHandle?: { prototype?: Record<string, unknown> } }).FileSystemFileHandle
    if (FileHandleCtor?.prototype !== undefined) {
      const proto = FileHandleCtor.prototype
      if (typeof proto.createSyncAccessHandle !== 'function' && typeof proto.createWritable !== 'function') {
        return { persistence: undefined, ephemeral: true }
      }
    }
    return { persistence: new OpfsPersistence(root), ephemeral: false }
  } catch (error) {
    console.warn('dsh-web opfs: unavailable, running ephemeral', error)
    return { persistence: undefined, ephemeral: true }
  }
}
