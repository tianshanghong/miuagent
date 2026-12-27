/**
 * Page-side single-session local directory mounts (Chrome/Edge File System
 * Access API). The manager owns the picked directory handles for this session
 * only, mirrors the tree into the Host Worker's MemoryVfs under
 * `/dsh/local/<slug>`, writes VFS edits back to disk with optimistic
 * lastModified+size stale-write protection, and incrementally syncs external
 * disk edits on window focus / visibility restore.
 */
import {
  LOCAL_MOUNT_ROOT, type LocalMountFile, type LocalMountSyncChange,
  type PageToWorkerFrame, type WorkerToPageFrame,
} from '../shared/protocol.ts'
import {
  detectBrowserLocale, formatLocalMountDiskFailure, formatLocalMountRootReadError,
  formatLocalMountStaleFile, formatLocalMountUnsafeDirDelete,
  type LocalMountDiskAction, type UiLocale,
} from './i18n.ts'

export const LOCAL_MOUNT_MAX_FILES = 5000
export const LOCAL_MOUNT_MAX_FILE_BYTES = 50 * 1024 * 1024
export const LOCAL_MOUNT_MAX_TOTAL_BYTES = 256 * 1024 * 1024

const IGNORED_NAMES = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.DS_Store', 'Thumbs.db',
])
const IGNORED_LOWER = new Set([...IGNORED_NAMES].map(name => name.toLowerCase()))

/** Default ignore list shared by seed traversal, incremental sync, and path guards. */
export function isIgnoredLocalName(name: string): boolean {
  return IGNORED_NAMES.has(name) || IGNORED_LOWER.has(name.toLowerCase())
}

/** Produce a safe single-segment slug, appending -2/-3 on collisions. */
export function sanitizeMountSlug(name: string, existingSlugs: ReadonlySet<string> = new Set()): string {
  let base = String(name ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  if (base.length > 64) base = base.slice(0, 64).replace(/-+$/gu, '')
  if (base === '' || base === '.' || base === '..') base = 'mount'
  let candidate = base
  let suffix = 2
  while (existingSlugs.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

/** Whether a patch relative path is safe to apply to a mounted disk directory. */
export function validateLocalRelativePath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath === '') return false
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) return false
  const segments = relPath.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || isIgnoredLocalName(segment)) return false
  }
  return true
}

export interface LocalMountLimits {
  readonly maxFiles?: number
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
}

export interface LocalMountManagerDeps {
  readonly postToWorker: (frame: PageToWorkerFrame, transfer?: Transferable[]) => void
  readonly pickDirectory?: () => Promise<FileSystemDirectoryHandle>
  readonly onConflict?: (message: string) => void
  readonly onWarning?: (message: string) => void
  readonly getLocale?: () => UiLocale
  readonly limits?: LocalMountLimits
}

interface BaselineEntry {
  readonly lastModified: number
  readonly size: number
}

interface MountedLocal {
  readonly slug: string
  readonly rootPath: string
  readonly handle: FileSystemDirectoryHandle
  readonly baseline: Map<string, BaselineEntry>
  readonly dropMutateThrough: Map<string, number>
  readonly dropNextAppend: Set<string>
  mutateSeq: number
  queue: Promise<void>
}

interface ResolvedLimits {
  readonly maxFiles: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
}

interface ScannedFile {
  readonly path: string
  readonly bytes: Uint8Array
  readonly lastModified: number
  readonly size: number
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'NotFoundError'
}

function isTypeMismatchError(error: unknown): boolean {
  return error instanceof TypeError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TypeMismatchError')
}

function defaultPickDirectory(): Promise<FileSystemDirectoryHandle> {
  const picker = (globalThis as {
    showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>
  }).showDirectoryPicker
  if (typeof picker !== 'function') {
    return Promise.reject(new Error('window.showDirectoryPicker is not available'))
  }
  return picker.call(globalThis, { mode: 'readwrite' })
}

async function sameEntry(left: FileSystemDirectoryHandle, right: FileSystemDirectoryHandle): Promise<boolean> {
  const leftLike = left as unknown as { isSameEntry?: (other: unknown) => Promise<boolean> }
  if (typeof leftLike.isSameEntry === 'function') {
    try { return await leftLike.isSameEntry(right) } catch { /* fall through */ }
  }
  const rightLike = right as unknown as { isSameEntry?: (other: unknown) => Promise<boolean> }
  if (typeof rightLike.isSameEntry === 'function') {
    try { return await rightLike.isSameEntry(left) } catch { /* fall through */ }
  }
  return left === right
}

async function sortedEntries(directory: FileSystemDirectoryHandle): Promise<Array<[string, FileSystemHandle]>> {
  const entries: Array<[string, FileSystemHandle]> = []
  for await (const entry of directory.entries()) entries.push(entry)
  entries.sort(([left], [right]) => left.localeCompare(right))
  return entries
}

function normalizeBufferForTransfer(bytes: Uint8Array): Uint8Array {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes
  return new Uint8Array(bytes.slice().buffer)
}

function normalizeFileForTransfer(file: LocalMountFile): LocalMountFile {
  const bytes = normalizeBufferForTransfer(file.bytes)
  return bytes === file.bytes ? file : { ...file, bytes }
}

function normalizeChangeForTransfer(change: LocalMountSyncChange): LocalMountSyncChange {
  if (change.bytes === undefined) return change
  const bytes = normalizeBufferForTransfer(change.bytes)
  return bytes === change.bytes ? change : { ...change, bytes }
}

function transferListForFiles(files: readonly LocalMountFile[]): ArrayBuffer[] {
  return files.map(file => file.bytes.buffer as ArrayBuffer)
}

function transferListForChanges(changes: readonly LocalMountSyncChange[]): ArrayBuffer[] {
  return changes
    .filter((change): change is LocalMountSyncChange & { readonly bytes: Uint8Array } => change.bytes !== undefined)
    .map(change => change.bytes.buffer as ArrayBuffer)
}

function baseNameOf(relPath: string): { parentSegments: string[]; name: string } {
  const segments = relPath.split('/')
  const name = segments.pop() as string
  return { parentSegments: segments, name }
}

export class LocalMountManager {
  private readonly postToWorker: (frame: PageToWorkerFrame, transfer?: Transferable[]) => void
  private readonly pickDirectory: () => Promise<FileSystemDirectoryHandle>
  private readonly onConflict: ((message: string) => void) | undefined
  private readonly onWarning: ((message: string) => void) | undefined
  private readonly getLocale: () => UiLocale
  private readonly limits: ResolvedLimits
  private readonly mounts = new Map<string, MountedLocal>()
  private readonly pendingAcks = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()
  private syncPromise: Promise<void> | undefined

  constructor(deps: LocalMountManagerDeps) {
    this.postToWorker = deps.postToWorker
    this.pickDirectory = deps.pickDirectory ?? defaultPickDirectory
    this.onConflict = deps.onConflict
    this.onWarning = deps.onWarning
    this.getLocale = deps.getLocale ?? (() => detectBrowserLocale())
    this.limits = {
      maxFiles: deps.limits?.maxFiles ?? LOCAL_MOUNT_MAX_FILES,
      maxFileBytes: deps.limits?.maxFileBytes ?? LOCAL_MOUNT_MAX_FILE_BYTES,
      maxTotalBytes: deps.limits?.maxTotalBytes ?? LOCAL_MOUNT_MAX_TOTAL_BYTES,
    }
  }

  private warn(message: string): void {
    if (this.onWarning !== undefined) this.onWarning(message)
    else console.warn(`dsh-web local mount: ${message}`)
  }

  private reportDiskFailure(relPath: string, action: LocalMountDiskAction, error: unknown): void {
    const name = error instanceof Error ? error.name : 'Error'
    const message = error instanceof Error ? error.message : String(error)
    this.warn(`local disk ${action} failed for ${relPath}: ${name}: ${message}`)
    this.onConflict?.(formatLocalMountDiskFailure(this.getLocale(), relPath, action, name, message))
  }

  private postSeed(slug: string, files: readonly LocalMountFile[]): void {
    const normalized = files.map(normalizeFileForTransfer)
    this.postToWorker(
      { t: 'dsh-web:local-mount-seed', slug, files: normalized },
      transferListForFiles(normalized),
    )
  }

  private postSync(slug: string, changes: readonly LocalMountSyncChange[]): void {
    if (changes.length === 0) return
    const normalized = changes.map(normalizeChangeForTransfer)
    this.postToWorker(
      { t: 'dsh-web:local-mount-sync', slug, changes: normalized },
      transferListForChanges(normalized),
    )
  }

  private enqueue<T>(mount: MountedLocal, task: () => Promise<T>): Promise<T> {
    const run = mount.queue.then(task, task)
    mount.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private async scanSeed(handle: FileSystemDirectoryHandle): Promise<ScannedFile[]> {
    const files: ScannedFile[] = []
    let fileCount = 0
    let totalBytes = 0
    let skipped = 0
    const walk = async (directory: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      let entries: Array<[string, FileSystemHandle]>
      try {
        entries = await sortedEntries(directory)
      } catch (error) {
        if (prefix === '') {
          const name = error instanceof Error ? error.name : 'Error'
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`failed to read selected local directory: ${name}: ${message}`)
          this.onConflict?.(formatLocalMountRootReadError(this.getLocale(), name, message))
          throw error
        }
        skipped += 1
        this.warn(`skipped unreadable directory ${prefix || '.'}: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      for (const [name, entry] of entries) {
        if (isIgnoredLocalName(name)) continue
        const relPath = prefix === '' ? name : `${prefix}/${name}`
        if (entry.kind === 'directory') {
          await walk(entry as FileSystemDirectoryHandle, relPath)
          continue
        }
        let file: File
        try {
          file = await (entry as FileSystemFileHandle).getFile()
        } catch (error) {
          skipped += 1
          this.warn(`skipped unreadable file ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const size = typeof file.size === 'number' ? file.size : 0
        if (size > this.limits.maxFileBytes) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds single-file limit`)
          continue
        }
        if (fileCount >= this.limits.maxFiles) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds file-count limit`)
          continue
        }
        if (totalBytes + size > this.limits.maxTotalBytes) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds total-size limit`)
          continue
        }
        let bytes: Uint8Array
        try {
          bytes = new Uint8Array(await file.arrayBuffer())
        } catch (error) {
          skipped += 1
          this.warn(`skipped unreadable file ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (bytes.byteLength > this.limits.maxFileBytes || totalBytes + bytes.byteLength > this.limits.maxTotalBytes) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds size limit`)
          continue
        }
        fileCount += 1
        totalBytes += bytes.byteLength
        files.push({
          path: relPath,
          bytes,
          lastModified: typeof file.lastModified === 'number' ? file.lastModified : 0,
          size,
        })
      }
    }
    await walk(handle, '')
    if (skipped > 0) this.warn(`mount scan skipped ${String(skipped)} entries`)
    return files
  }

  private async ensureDiskDirectory(mount: MountedLocal, segments: readonly string[]): Promise<FileSystemDirectoryHandle> {
    let current = mount.handle
    for (const segment of segments) {
      current = await current.getDirectoryHandle(segment, { create: true })
    }
    return current
  }

  private async getDiskFile(
    parent: FileSystemDirectoryHandle,
    name: string,
  ): Promise<FileSystemFileHandle | undefined> {
    try {
      return await parent.getFileHandle(name)
    } catch (error) {
      if (isNotFoundError(error) || isTypeMismatchError(error)) return undefined
      throw error
    }
  }

  private async getDiskDirectory(
    parent: FileSystemDirectoryHandle,
    name: string,
  ): Promise<FileSystemDirectoryHandle | undefined> {
    try {
      return await parent.getDirectoryHandle(name)
    } catch (error) {
      if (isNotFoundError(error)) return undefined
      throw error
    }
  }

  /**
   * Inspect the real disk subtree before a recursive delete: any ignored name,
   * untracked file (external or quota-skipped), unreadable entry, or file whose
   * live metadata differs from baseline blocks the whole deletion.
   */
  private async directoryHasUnsafeEntries(
    mount: MountedLocal,
    directory: FileSystemDirectoryHandle,
    prefix: string,
  ): Promise<boolean> {
    let entries: Array<[string, FileSystemHandle]>
    try {
      entries = await sortedEntries(directory)
    } catch {
      return true
    }
    for (const [childName, entry] of entries) {
      if (isIgnoredLocalName(childName)) return true
      const relPath = prefix === '' ? childName : `${prefix}/${childName}`
      if (entry.kind === 'directory') {
        if (await this.directoryHasUnsafeEntries(mount, entry as FileSystemDirectoryHandle, relPath)) return true
        continue
      }
      if (entry.kind !== 'file') return true
      const expected = mount.baseline.get(relPath)
      if (expected === undefined) return true
      let file: File
      try {
        file = await (entry as FileSystemFileHandle).getFile()
      } catch {
        return true
      }
      if (file.lastModified !== expected.lastModified || file.size !== expected.size) return true
    }
    return false
  }

  private clearBaselineTree(mount: MountedLocal, relPath: string): void {
    mount.baseline.delete(relPath)
    const prefix = `${relPath}/`
    for (const key of [...mount.baseline.keys()]) {
      if (key.startsWith(prefix)) mount.baseline.delete(key)
    }
  }

  private async syncLatestFromDisk(
    mount: MountedLocal,
    relPath: string,
    fileHandle: FileSystemFileHandle,
  ): Promise<void> {
    const latest = await fileHandle.getFile()
    const bytes = new Uint8Array(await latest.arrayBuffer())
    const entry = { lastModified: latest.lastModified, size: latest.size }
    mount.baseline.set(relPath, entry)
    // Any mutate frames already received for this path belong to the same
    // stale VFS operation and must be discarded after the corrective sync.
    mount.dropMutateThrough.set(relPath, mount.mutateSeq)
    this.postSync(mount.slug, [{
      kind: 'write',
      path: relPath,
      bytes,
      lastModified: entry.lastModified,
      size: entry.size,
    }])
    this.onConflict?.(formatLocalMountStaleFile(this.getLocale(), relPath))
  }

  private async resyncLatestToVfs(mount: MountedLocal, relPath: string): Promise<void> {
    const { parentSegments, name } = baseNameOf(relPath)
    let parent: FileSystemDirectoryHandle
    try {
      parent = await this.ensureExistingDiskDirectory(mount, parentSegments)
    } catch {
      return
    }
    let existing: FileSystemFileHandle | undefined
    try {
      existing = await this.getDiskFile(parent, name)
    } catch {
      return
    }
    if (existing === undefined) {
      if (!mount.baseline.has(relPath)) return
      mount.baseline.delete(relPath)
      this.postSync(mount.slug, [{ kind: 'remove', path: relPath }])
      return
    }
    const latest = await existing.getFile()
    const bytes = new Uint8Array(await latest.arrayBuffer())
    const entry = { lastModified: latest.lastModified, size: latest.size }
    mount.baseline.set(relPath, entry)
    this.postSync(mount.slug, [{
      kind: 'write',
      path: relPath,
      bytes,
      lastModified: entry.lastModified,
      size: entry.size,
    }])
  }

  private async writeDiskFile(mount: MountedLocal, relPath: string, bytes: Uint8Array): Promise<boolean> {
    const { parentSegments, name } = baseNameOf(relPath)
    let parent: FileSystemDirectoryHandle
    try {
      parent = await this.ensureDiskDirectory(mount, parentSegments)
    } catch (error) {
      this.reportDiskFailure(relPath, 'create-parent', error)
      return false
    }
    let existing: FileSystemFileHandle | undefined
    try {
      existing = await this.getDiskFile(parent, name)
    } catch (error) {
      this.reportDiskFailure(relPath, 'stat-file', error)
      return false
    }
    const diskMeta = existing === undefined ? undefined : await existing.getFile()
    const expected = mount.baseline.get(relPath)
    const stale = diskMeta !== undefined && (
      expected === undefined
      || diskMeta.lastModified !== expected.lastModified
      || diskMeta.size !== expected.size
    )
    if (stale && existing !== undefined) {
      await this.syncLatestFromDisk(mount, relPath, existing)
      return true
    }
    const fileHandle = existing ?? await parent.getFileHandle(name, { create: true })
    const writable = await fileHandle.createWritable()
    try {
      await writable.write(bytes as unknown as FileSystemWriteChunkType)
      await writable.close()
    } catch (error) {
      try { await writable.abort() } catch { /* already closed/aborted */ }
      throw error
    }
    const refreshed = await fileHandle.getFile()
    mount.baseline.set(relPath, { lastModified: refreshed.lastModified, size: refreshed.size })
    return false
  }

  private clearDeferredDropNextAppend(mount: MountedLocal, relPath: string): void {
    mount.dropNextAppend.delete(relPath)
    const prefix = `${relPath}/`
    for (const path of [...mount.dropNextAppend]) {
      if (path.startsWith(prefix)) mount.dropNextAppend.delete(path)
    }
  }

  private async removeDiskPath(mount: MountedLocal, relPath: string): Promise<void> {
    const { parentSegments, name } = baseNameOf(relPath)
    let parent: FileSystemDirectoryHandle
    try {
      parent = await this.ensureExistingDiskDirectory(mount, parentSegments)
    } catch (error) {
      if (isNotFoundError(error)) {
        mount.baseline.delete(relPath)
        this.clearDeferredDropNextAppend(mount, relPath)
        return
      }
      this.reportDiskFailure(relPath, 'stat-parent', error)
      return
    }
    let existing: FileSystemFileHandle | undefined
    try {
      existing = await this.getDiskFile(parent, name)
    } catch (error) {
      this.reportDiskFailure(relPath, 'stat-file', error)
      return
    }
    if (existing !== undefined) {
      const diskMeta = await existing.getFile()
      const expected = mount.baseline.get(relPath)
      const stale = expected === undefined
        || diskMeta.lastModified !== expected.lastModified
        || diskMeta.size !== expected.size
      if (stale) {
        await this.syncLatestFromDisk(mount, relPath, existing)
        return
      }
      await parent.removeEntry(name)
      mount.baseline.delete(relPath)
      this.clearDeferredDropNextAppend(mount, relPath)
      return
    }
    let directory: FileSystemDirectoryHandle | undefined
    try {
      directory = await this.getDiskDirectory(parent, name)
    } catch (error) {
      this.reportDiskFailure(relPath, 'stat-dir', error)
      return
    }
    if (directory === undefined) {
      mount.baseline.delete(relPath)
      this.clearDeferredDropNextAppend(mount, relPath)
      return
    }
    if (await this.directoryHasUnsafeEntries(mount, directory, relPath)) {
      this.onConflict?.(formatLocalMountUnsafeDirDelete(this.getLocale(), relPath))
      this.clearBaselineTree(mount, relPath)
      await this.syncMount(mount)
      return
    }
    await parent.removeEntry(name, { recursive: true })
    this.clearBaselineTree(mount, relPath)
    this.clearDeferredDropNextAppend(mount, relPath)
  }

  private async ensureExistingDiskDirectory(
    mount: MountedLocal,
    segments: readonly string[],
  ): Promise<FileSystemDirectoryHandle> {
    let current = mount.handle
    for (const segment of segments) current = await current.getDirectoryHandle(segment)
    return current
  }

  private async applyMutation(
    mount: MountedLocal,
    frame: Extract<WorkerToPageFrame, { t: 'dsh-web:local-mount-mutate' }>,
    seq: number,
  ): Promise<void> {
    const relPath = frame.path
    if (!validateLocalRelativePath(relPath)) return
    if (frame.kind === 'write' && mount.dropNextAppend.has(relPath)) {
      // A stale stateless truncate was rejected and disk bytes were synced
      // back; drop the follow-up write from that same VFS operation too.
      mount.dropNextAppend.delete(relPath)
      await this.resyncLatestToVfs(mount, relPath)
      return
    }
    const dropThrough = mount.dropMutateThrough.get(relPath) ?? 0
    if (seq <= dropThrough) {
      if (frame.kind === 'write' && frame.appendedFrom !== undefined) mount.dropNextAppend.delete(relPath)
      if (frame.kind === 'write' || frame.kind === 'remove') await this.resyncLatestToVfs(mount, relPath)
      return
    }
    if (frame.kind === 'write') {
      const raw = frame.bytes as unknown
      const bytes = raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(0)
      const conflicted = await this.writeDiskFile(mount, relPath, bytes)
      if (conflicted && bytes.byteLength === 0) mount.dropNextAppend.add(relPath)
      return
    }
    if (frame.kind === 'mkdir') {
      await this.ensureDiskDirectory(mount, relPath.split('/'))
      return
    }
    if (frame.kind === 'remove') {
      await this.removeDiskPath(mount, relPath)
    }
  }

  private async syncMount(mount: MountedLocal): Promise<void> {
    const seen = new Set<string>()
    const changes: LocalMountSyncChange[] = []
    const baselineUpdates: Array<[string, BaselineEntry]> = []
    let fileCount = 0
    let totalBytes = 0
    let skipped = 0
    const walk = async (directory: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      let entries: Array<[string, FileSystemHandle]>
      try {
        entries = await sortedEntries(directory)
      } catch (error) {
        skipped += 1
        this.warn(`skipped unreadable directory ${prefix || '.'}: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      for (const [name, entry] of entries) {
        if (isIgnoredLocalName(name)) continue
        const relPath = prefix === '' ? name : `${prefix}/${name}`
        if (entry.kind === 'directory') {
          await walk(entry as FileSystemDirectoryHandle, relPath)
          continue
        }
        let file: File
        try {
          file = await (entry as FileSystemFileHandle).getFile()
        } catch (error) {
          skipped += 1
          this.warn(`skipped unreadable file ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        seen.add(relPath)
        const size = typeof file.size === 'number' ? file.size : 0
        if (size > this.limits.maxFileBytes) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds single-file limit`)
          continue
        }
        if (fileCount >= this.limits.maxFiles) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds file-count limit`)
          continue
        }
        if (totalBytes + size > this.limits.maxTotalBytes) {
          skipped += 1
          this.warn(`skipped ${relPath}: exceeds total-size limit`)
          continue
        }
        fileCount += 1
        totalBytes += size
        const expected = mount.baseline.get(relPath)
        if (expected !== undefined && expected.lastModified === file.lastModified && expected.size === file.size) {
          continue
        }
        let bytes: Uint8Array
        try {
          bytes = new Uint8Array(await file.arrayBuffer())
        } catch (error) {
          skipped += 1
          this.warn(`skipped unreadable file ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const meta = { lastModified: file.lastModified, size: file.size }
        changes.push({
          kind: 'write',
          path: relPath,
          bytes,
          lastModified: meta.lastModified,
          size: meta.size,
        })
        baselineUpdates.push([relPath, meta])
      }
    }
    await walk(mount.handle, '')
    const removed: string[] = []
    for (const path of mount.baseline.keys()) {
      if (seen.has(path)) continue
      changes.push({ kind: 'remove', path })
      removed.push(path)
    }
    if (skipped > 0) this.warn(`sync scan skipped ${String(skipped)} entries`)
    if (changes.length > 0) {
      this.postSync(mount.slug, changes)
      for (const [path, meta] of baselineUpdates) mount.baseline.set(path, meta)
      for (const path of removed) mount.baseline.delete(path)
    }
    mount.dropNextAppend.clear()
  }

  /** Open the native directory picker, seed a new mount, or refresh an existing one. */
  async pickAndMount(): Promise<string | null> {
    let handle: FileSystemDirectoryHandle
    try {
      handle = await this.pickDirectory()
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError') return null
      throw error
    }
    if (handle === null || typeof handle !== 'object') return null

    for (const existing of this.mounts.values()) {
      if (await sameEntry(existing.handle, handle)) {
        await this.enqueue(existing, () => this.syncMount(existing))
        return existing.rootPath
      }
    }

    const existingSlugs = new Set(this.mounts.keys())
    const slug = sanitizeMountSlug(handle.name, existingSlugs)
    const rootPath = `${LOCAL_MOUNT_ROOT}/${slug}`
    const scanned = await this.scanSeed(handle)
    const baseline = new Map<string, BaselineEntry>()
    const files: LocalMountFile[] = scanned.map((file) => {
      baseline.set(file.path, { lastModified: file.lastModified, size: file.size })
      return {
        path: file.path,
        bytes: file.bytes,
        lastModified: file.lastModified,
        size: file.size,
      }
    })

    const ack = new Promise<void>((resolve, reject) => {
      this.pendingAcks.set(slug, { resolve, reject })
    })
    this.postSeed(slug, files)
    try {
      await ack
    } catch (error) {
      this.pendingAcks.delete(slug)
      throw error
    }
    const mount: MountedLocal = {
      slug,
      rootPath,
      handle,
      baseline,
      dropMutateThrough: new Map(),
      dropNextAppend: new Set(),
      mutateSeq: 0,
      queue: Promise.resolve(),
    }
    this.mounts.set(slug, mount)
    return rootPath
  }

  /** Handle Host Worker frames: seed acknowledgements and serialized VFS→disk mutations. */
  async handleWorkerFrame(frame: WorkerToPageFrame): Promise<void> {
    if (frame.t === 'dsh-web:local-mount-ack') {
      let key = typeof frame.slug === 'string' ? frame.slug : undefined
      if (key === undefined || !this.pendingAcks.has(key)) {
        if (this.pendingAcks.size === 1) key = this.pendingAcks.keys().next().value as string
        else return
      }
      const pending = this.pendingAcks.get(key)
      if (pending === undefined) return
      this.pendingAcks.delete(key)
      if (frame.ok === false) pending.reject(new Error(frame.error ?? `local mount ${key} seed failed`))
      else pending.resolve()
      return
    }
    if (frame.t !== 'dsh-web:local-mount-mutate') return
    const mount = this.mounts.get(frame.slug)
    if (mount === undefined) return
    const seq = ++mount.mutateSeq
    try {
      await this.enqueue(mount, () => this.applyMutation(mount, frame, seq))
    } catch (error) {
      this.reportDiskFailure(frame.path, 'sync-disk', error)
    }
  }

  /** Whether any local folder is currently mounted under `/dsh/local`. */
  hasMountedFolders(): boolean {
    return this.mounts.size > 0
  }

  /** Single-flight incremental disk scan for all active mounts. */
  syncAll(): Promise<void> {
    if (this.syncPromise !== undefined) return this.syncPromise
    const run = (async () => {
      for (const mount of [...this.mounts.values()]) {
        await this.enqueue(mount, () => this.syncMount(mount))
      }
    })()
    let tracked: Promise<void>
    tracked = run.finally(() => {
      if (this.syncPromise === tracked) this.syncPromise = undefined
    })
    this.syncPromise = tracked
    return tracked
  }
}
