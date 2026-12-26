/**
 * Host Worker side of single-session local directory mounts (`/dsh/local/<slug>`).
 *
 * The page owns the File System Access handles; this controller mirrors the
 * mounted tree into the MemoryVfs, suppresses disk→VFS→disk echo loops while
 * hydrating, protects mount roots from deletion, and forwards ordinary VFS
 * mutations back to the page as relative disk operations.
 */
import type { VfsMutation } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/types.ts'
import {
  LOCAL_MOUNT_ROOT,
  type LocalMountFile, type LocalMountSyncChange, type WorkerToPageFrame,
} from '../shared/protocol.ts'
import { formatLocalMountUnmountedWarning } from '../web/i18n.ts'

export { LOCAL_MOUNT_ROOT }

export function isLocalMountPath(path: string): boolean {
  return typeof path === 'string' && (path === LOCAL_MOUNT_ROOT || path.startsWith(`${LOCAL_MOUNT_ROOT}/`))
}

export function localMountRootOf(path: string): string | undefined {
  if (!isLocalMountPath(path) || path === LOCAL_MOUNT_ROOT) return undefined
  const rest = path.slice(LOCAL_MOUNT_ROOT.length + 1)
  const slash = rest.indexOf('/')
  const slug = slash === -1 ? rest : rest.slice(0, slash)
  if (slug === '') return undefined
  return `${LOCAL_MOUNT_ROOT}/${slug}`
}

export function localRelativePath(path: string, root = localMountRootOf(path)): string | undefined {
  if (root === undefined || !isLocalMountPath(path) || !isLocalMountPath(root)) return undefined
  if (path === root) return ''
  if (!path.startsWith(`${root}/`)) return undefined
  return path.slice(root.length + 1)
}

export interface LocalMountHostVfs {
  existsSync(path: string): boolean
  statSync(path: string): { isDirectory(): boolean }
  mkdirSync(path: string, options?: { recursive?: boolean }): unknown
  writeFileSync(path: string, data: Uint8Array): void
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): unknown
}

export type LocalMountNotify = (frame: WorkerToPageFrame, transfer?: Transferable[]) => void

export interface LocalMountHostOptions {
  readonly vfs: LocalMountHostVfs
  readonly notify: LocalMountNotify
}

function safeRelativePath(path: string): string | undefined {
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return undefined
  }
  const segments = path.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return segments.join('/')
}

function bytesOf(value: Uint8Array | ArrayBuffer | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return new Uint8Array(0)
}

export class LocalMountHost {
  readonly activeMounts = new Set<string>()
  readonly activeLocalMounts = this.activeMounts
  readonly hydratingMounts = new Set<string>()
  readonly hydratingLocalMounts = this.hydratingMounts
  private readonly warnedUnmounted = new Set<string>()
  private readonly vfs: LocalMountHostVfs
  private readonly notify: LocalMountNotify

  constructor(optionsOrVfs: LocalMountHostOptions | LocalMountHostVfs, notifyArg?: LocalMountNotify) {
    if (typeof notifyArg === 'function') {
      this.vfs = optionsOrVfs as LocalMountHostVfs
      this.notify = notifyArg
    } else {
      const options = optionsOrVfs as LocalMountHostOptions
      this.vfs = options.vfs
      this.notify = options.notify
    }
  }

  private rootOf(mountOrSlug: string): string {
    if (mountOrSlug === LOCAL_MOUNT_ROOT) return LOCAL_MOUNT_ROOT
    if (mountOrSlug.startsWith(`${LOCAL_MOUNT_ROOT}/`)) {
      return mountOrSlug.length > 1 && mountOrSlug.endsWith('/')
        ? mountOrSlug.replace(/\/+$/u, '')
        : mountOrSlug
    }
    return `${LOCAL_MOUNT_ROOT}/${mountOrSlug.replace(/^\/+|\/+$/gu, '')}`
  }

  private slugOf(root: string): string {
    return root.slice(LOCAL_MOUNT_ROOT.length + 1)
  }

  private ensureDirectory(path: string): void {
    if (!this.vfs.existsSync(path)) this.vfs.mkdirSync(path, { recursive: true })
  }

  private ensureMountRoot(root: string): void {
    if (root === LOCAL_MOUNT_ROOT) {
      this.ensureDirectory(LOCAL_MOUNT_ROOT)
      return
    }
    const wasHydrating = this.hydratingMounts.has(root)
    this.hydratingMounts.add(root)
    try {
      this.vfs.mkdirSync(LOCAL_MOUNT_ROOT, { recursive: true })
      if (!this.vfs.existsSync(root) || !this.vfs.statSync(root).isDirectory()) {
        this.vfs.mkdirSync(root, { recursive: true })
      }
    } finally {
      if (!wasHydrating) this.hydratingMounts.delete(root)
    }
  }

  private resolveRelative(root: string, rawPath: string): string | undefined {
    if (typeof rawPath === 'string' && rawPath.startsWith(`${root}/`)) {
      return safeRelativePath(rawPath.slice(root.length + 1))
    }
    return safeRelativePath(rawPath)
  }

  /** Seed a newly mounted tree into the VFS without echoing mutations to the page. */
  seedLocalMount(mountOrSlug: string, files: readonly LocalMountFile[]): void {
    const root = this.rootOf(mountOrSlug)
    if (root === LOCAL_MOUNT_ROOT) return
    this.activeMounts.add(root)
    const wasHydrating = this.hydratingMounts.has(root)
    this.hydratingMounts.add(root)
    try {
      this.vfs.mkdirSync(LOCAL_MOUNT_ROOT, { recursive: true })
      this.vfs.mkdirSync(root, { recursive: true })
      for (const file of files) {
        const relative = this.resolveRelative(root, file.path)
        if (relative === undefined || relative === '') continue
        const absolute = `${root}/${relative}`
        const parentIndex = absolute.lastIndexOf('/')
        const parent = parentIndex <= 0 ? '/' : absolute.slice(0, parentIndex)
        if (parent !== '/') this.vfs.mkdirSync(parent, { recursive: true })
        this.vfs.writeFileSync(absolute, bytesOf(file.bytes))
      }
    } finally {
      if (!wasHydrating) this.hydratingMounts.delete(root)
    }
    this.warnedUnmounted.delete(root)
  }

  /** Apply disk-originated incremental changes to the VFS without echoing them. */
  applyLocalSync(mountOrSlug: string, changes: readonly LocalMountSyncChange[]): void {
    const root = this.rootOf(mountOrSlug)
    if (root === LOCAL_MOUNT_ROOT) return
    if (!this.activeMounts.has(root)) this.activeMounts.add(root)
    const wasHydrating = this.hydratingMounts.has(root)
    this.hydratingMounts.add(root)
    try {
      this.vfs.mkdirSync(LOCAL_MOUNT_ROOT, { recursive: true })
      this.vfs.mkdirSync(root, { recursive: true })
      for (const change of changes) {
        if (change === null || typeof change !== 'object') continue
        const relative = this.resolveRelative(root, change.path)
        if (relative === undefined || relative === '') continue
        const absolute = `${root}/${relative}`
        if (change.kind === 'remove') {
          if (absolute === root || absolute === LOCAL_MOUNT_ROOT) continue
          if (this.vfs.existsSync(absolute)) this.vfs.rmSync(absolute, { recursive: true, force: true })
          continue
        }
        if (change.kind === 'mkdir') {
          this.vfs.mkdirSync(absolute, { recursive: true })
          continue
        }
        if (change.kind === 'write') {
          const parentIndex = absolute.lastIndexOf('/')
          const parent = parentIndex <= 0 ? '/' : absolute.slice(0, parentIndex)
          if (parent !== '/') this.vfs.mkdirSync(parent, { recursive: true })
          this.vfs.writeFileSync(absolute, bytesOf(change.bytes))
        }
      }
    } finally {
      if (!wasHydrating) this.hydratingMounts.delete(root)
    }
  }

  /** React to authoritative VFS mutations: suppress hydration, protect roots, forward the rest. */
  onVfsMutation(mutation: VfsMutation): void {
    const path = mutation.path
    if (!isLocalMountPath(path)) return
    if (path === LOCAL_MOUNT_ROOT) {
      if (mutation.kind === 'remove') {
        this.ensureMountRoot(LOCAL_MOUNT_ROOT)
        for (const root of this.activeMounts) this.ensureMountRoot(root)
      }
      return
    }
    const root = localMountRootOf(path)
    if (root === undefined) return
    if (!this.activeMounts.has(root)) {
      if (!this.hydratingMounts.has(root) && mutation.kind !== 'chmod' && !this.warnedUnmounted.has(root)) {
        this.warnedUnmounted.add(root)
        this.notify({
          t: 'dsh-web:local-mount-warning',
          root,
          message: formatLocalMountUnmountedWarning('en', root),
        })
      }
      return
    }
    if (this.hydratingMounts.has(root)) return
    if (mutation.kind === 'chmod') return
    if (mutation.kind === 'remove' && path === root) {
      this.ensureMountRoot(root)
      return
    }
    const relative = localRelativePath(path, root)
    if (relative === undefined || relative === '') return
    const slug = this.slugOf(root)
    if (mutation.kind === 'write') {
      this.notify({
        t: 'dsh-web:local-mount-mutate',
        slug,
        kind: 'write',
        path: relative,
        bytes: mutation.bytes.slice(),
        ...(mutation.appendedFrom === undefined ? {} : { appendedFrom: mutation.appendedFrom }),
      })
      return
    }
    this.notify({
      t: 'dsh-web:local-mount-mutate',
      slug,
      kind: mutation.kind,
      path: relative,
    })
  }
}
