import { describe, expect, it } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { opfsPathFor } from '../src/worker/opfs.ts'
import {
  LOCAL_MOUNT_ROOT,
  LocalMountHost,
  isLocalMountPath,
  localMountRootOf,
  localRelativePath,
} from '../src/worker/local-mount-host.ts'
import {
  LOCAL_MOUNT_MAX_FILE_BYTES,
  LOCAL_MOUNT_MAX_FILES,
  LOCAL_MOUNT_MAX_TOTAL_BYTES,
  LocalMountManager,
  isIgnoredLocalName,
  sanitizeMountSlug,
  validateLocalRelativePath,
} from '../src/web/local-mount.ts'
import type { PageToWorkerFrame, WorkerToPageFrame } from '../src/shared/protocol.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

class FakeClock {
  value = 1000
  tick(): number {
    this.value += 10
    return this.value
  }
}

type FakeSnapshot = {
  readonly name: string
  readonly lastModified: number
  readonly size: number
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}

class FakeFileHandle {
  readonly kind = 'file' as const
  readonly name: string
  bytes: Uint8Array
  lastModified: number
  arrayBufferReads = 0
  private readonly clock: FakeClock

  constructor(name: string, bytes: Uint8Array | string, clock: FakeClock, lastModified?: number) {
    this.name = name
    this.bytes = typeof bytes === 'string' ? encoder.encode(bytes) : bytes.slice()
    this.clock = clock
    this.lastModified = lastModified ?? clock.tick()
  }

  getFile(): Promise<FakeSnapshot> {
    const snapshotBytes = this.bytes
    return Promise.resolve({
      name: this.name,
      lastModified: this.lastModified,
      size: snapshotBytes.byteLength,
      arrayBuffer: async () => {
        this.arrayBufferReads += 1
        return snapshotBytes.slice().buffer
      },
      text: async () => decoder.decode(snapshotBytes),
    })
  }

  createWritable(): Promise<{
    write(data: Uint8Array | string): Promise<void>
    close(): Promise<void>
    abort(): Promise<void>
  }> {
    let staged: Uint8Array | undefined
    return Promise.resolve({
      write: async (data: Uint8Array | string) => {
        staged = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data).slice()
      },
      close: async () => {
        if (staged !== undefined) {
          this.bytes = staged
          this.lastModified = this.clock.tick()
        }
      },
      abort: async () => {},
    })
  }

  externalWrite(bytes: Uint8Array | string): void {
    this.bytes = typeof bytes === 'string' ? encoder.encode(bytes) : bytes.slice()
    this.lastModified = this.clock.tick()
  }
}

type FakeHandle = FakeDirHandle | FakeFileHandle

function notFound(): Error {
  const error = new Error('not found')
  error.name = 'NotFoundError'
  return error
}

class FakeDirHandle {
  readonly kind = 'directory' as const
  readonly name: string
  readonly entriesMap = new Map<string, FakeHandle>()
  private readonly clock: FakeClock

  constructor(name: string, clock: FakeClock) {
    this.name = name
    this.clock = clock
  }

  isSameEntry(other: FakeHandle): Promise<boolean> {
    return Promise.resolve(other === this as unknown as FakeHandle)
  }

  async *entries(): AsyncIterableIterator<[string, FakeHandle]> {
    for (const pair of [...this.entriesMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      yield pair
    }
  }

  addDir(name: string): FakeDirHandle {
    const existing = this.entriesMap.get(name)
    if (existing instanceof FakeDirHandle) return existing
    const directory = new FakeDirHandle(name, this.clock)
    this.entriesMap.set(name, directory)
    return directory
  }

  addFile(name: string, content: Uint8Array | string): FakeFileHandle {
    const file = new FakeFileHandle(name, content, this.clock)
    this.entriesMap.set(name, file)
    return file
  }

  ensurePath(relPath: string): FakeDirHandle {
    const segments = relPath.split('/').filter(Boolean)
    let current: FakeDirHandle = this
    for (const segment of segments) current = current.addDir(segment)
    return current
  }

  ensureDir(relPath: string): FakeDirHandle {
    return this.ensurePath(relPath)
  }

  ensureFile(relPath: string, content: Uint8Array | string): FakeFileHandle {
    const segments = relPath.split('/').filter(Boolean)
    const name = segments.pop() as string
    return this.ensurePath(segments.join('/')).addFile(name, content)
  }

  getFileOrUndefined(relPath: string): FakeFileHandle | undefined {
    const segments = relPath.split('/').filter(Boolean)
    const name = segments.pop() as string
    let current: FakeDirHandle = this
    for (const segment of segments) {
      const next = current.entriesMap.get(segment)
      if (!(next instanceof FakeDirHandle)) return undefined
      current = next
    }
    const file = current.entriesMap.get(name)
    return file instanceof FakeFileHandle ? file : undefined
  }

  getDirOrUndefined(relPath: string): FakeDirHandle | undefined {
    let current: FakeDirHandle = this
    for (const segment of relPath.split('/').filter(Boolean)) {
      const next = current.entriesMap.get(segment)
      if (!(next instanceof FakeDirHandle)) return undefined
      current = next
    }
    return current
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirHandle> {
    const existing = this.entriesMap.get(name)
    if (existing instanceof FakeDirHandle) return existing
    if (existing !== undefined) throw new TypeError('not a directory')
    if (options?.create === true) return this.addDir(name)
    throw notFound()
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    const existing = this.entriesMap.get(name)
    if (existing instanceof FakeFileHandle) return existing
    if (existing !== undefined) throw new TypeError('not a file')
    if (options?.create === true) return this.addFile(name, new Uint8Array(0))
    throw notFound()
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    const existing = this.entriesMap.get(name)
    if (existing === undefined) throw notFound()
    if (existing instanceof FakeDirHandle && !options?.recursive && existing.entriesMap.size > 0) {
      throw new TypeError('directory not empty')
    }
    this.entriesMap.delete(name)
  }
}

interface PostedFrame {
  readonly frame: PageToWorkerFrame
  readonly transfer?: Transferable[]
}

function createHarness(options: {
  name?: string
  limits?: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number }
  pickDirectory?: () => Promise<FakeDirHandle>
  locale?: 'en' | 'zh'
} = {}) {
  const clock = new FakeClock()
  const root = new FakeDirHandle(options.name ?? 'proj', clock)
  const posts: PostedFrame[] = []
  const conflicts: string[] = []
  const warnings: string[] = []
  let manager!: LocalMountManager
  const postToWorker = (frame: PageToWorkerFrame, transfer?: Transferable[]): void => {
    posts.push({ frame, ...(transfer === undefined ? {} : { transfer }) })
    if (frame.t === 'dsh-web:local-mount-seed') {
      queueMicrotask(() => {
        void manager.handleWorkerFrame({ t: 'dsh-web:local-mount-ack', slug: frame.slug, ok: true })
      })
    }
  }
  manager = new LocalMountManager({
    postToWorker,
    pickDirectory: async () => (options.pickDirectory !== undefined
      ? options.pickDirectory() as unknown as Promise<FileSystemDirectoryHandle>
      : Promise.resolve(root as unknown as FileSystemDirectoryHandle)),
    onConflict: message => { conflicts.push(message) },
    onWarning: message => { warnings.push(message) },
    getLocale: () => options.locale ?? 'en',
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
  return { root, clock, posts, conflicts, warnings, manager }
}

describe('local mount slug, path guard, and OPFS isolation', () => {
  it('sanitizes slugs, rejects unsafe relative paths, and keeps local mounts out of OPFS', () => {
    expect(sanitizeMountSlug('My Project!!', new Set())).toBe('my-project')
    expect(sanitizeMountSlug('../..', new Set())).toBe('mount')
    expect(sanitizeMountSlug('中文 目录', new Set())).toBe('mount')
    expect(sanitizeMountSlug('__e2e_local_disk__', new Set())).toBe('__e2e_local_disk__')
    expect(sanitizeMountSlug('proj', new Set(['proj']))).toBe('proj-2')
    expect(sanitizeMountSlug('proj', new Set(['proj', 'proj-2']))).toBe('proj-3')

    expect(validateLocalRelativePath('a.txt')).toBe(true)
    expect(validateLocalRelativePath('dir/sub/file.bin')).toBe(true)
    for (const invalid of [
      '', '.', '..', '../escape.txt', '/abs.txt', 'a\\b.txt', 'a\0b.txt',
      '.git/config', 'node_modules/pkg/a.js', '.venv/x', 'venv/x', '__pycache__/x.pyc',
      '.DS_Store', 'Thumbs.db', 'a//b.txt', 'a/./b.txt', 'a/../b.txt', 'a/',
    ]) {
      expect(validateLocalRelativePath(invalid), invalid).toBe(false)
    }
    expect(isIgnoredLocalName('.git')).toBe(true)
    expect(isIgnoredLocalName('node_modules')).toBe(true)
    expect(isIgnoredLocalName('normal.txt')).toBe(false)

    expect(isLocalMountPath(LOCAL_MOUNT_ROOT)).toBe(true)
    expect(isLocalMountPath('/dsh/local/proj/a.txt')).toBe(true)
    expect(isLocalMountPath('/dsh/workspace/proj/a.txt')).toBe(false)
    expect(localMountRootOf('/dsh/local/proj/a.txt')).toBe('/dsh/local/proj')
    expect(localMountRootOf('/dsh/local')).toBeUndefined()
    expect(localRelativePath('/dsh/local/proj/dir/a.txt')).toBe('dir/a.txt')
    expect(localRelativePath('/dsh/local/proj/dir/a.txt', '/dsh/local/proj')).toBe('dir/a.txt')
    expect(localRelativePath('/dsh/local/proj')).toBe('')

    expect(() => opfsPathFor('/dsh/local/proj/a.txt')).toThrow()
  })
})

describe('local mount scanning, ignore list, and quotas', () => {
  it('uses the revised defaults and skips ignored names and quota-exceeding files', async () => {
    expect(LOCAL_MOUNT_MAX_FILES).toBe(5000)
    expect(LOCAL_MOUNT_MAX_FILE_BYTES).toBe(50 * 1024 * 1024)
    expect(LOCAL_MOUNT_MAX_TOTAL_BYTES).toBe(256 * 1024 * 1024)

    const harness = createHarness({
      name: 'limits',
      limits: { maxFiles: 2, maxFileBytes: 5, maxTotalBytes: 8 },
    })
    harness.root.ensureFile('keep-a.txt', 'AAAA')
    harness.root.ensureFile('keep-b.txt', 'BBBB')
    harness.root.ensureFile('big.bin', '123456')
    harness.root.ensureFile('extra.txt', 'CCCC')
    harness.root.ensureFile('.git/HEAD', 'ref')
    harness.root.ensureFile('node_modules/pkg/a.js', 'js')
    harness.root.ensureFile('__pycache__/x.pyc', 'pyc')
    harness.root.ensureFile('.venv/x', 'venv')
    harness.root.ensureFile('venv/x', 'venv')
    harness.root.ensureFile('.DS_Store', 'ds')
    harness.root.ensureFile('Thumbs.db', 'thumbs')

    const rootPath = await harness.manager.pickAndMount()
    expect(rootPath).toBe('/dsh/local/limits')
    const seed = harness.posts.find(item => item.frame.t === 'dsh-web:local-mount-seed')?.frame
    expect(seed?.t).toBe('dsh-web:local-mount-seed')
    if (seed?.t !== 'dsh-web:local-mount-seed') throw new Error('missing seed frame')
    expect(seed.files.map(file => file.path)).toEqual(['extra.txt', 'keep-a.txt'])
    expect(harness.warnings.length).toBeGreaterThan(0)
  })
})

describe('local mount picker cancel and same-entry reuse', () => {
  it('returns null on AbortError without posting, and reuses an existing mount with incremental refresh', async () => {
    const aborted = createHarness({
      pickDirectory: async () => {
        const error = new Error('cancelled')
        error.name = 'AbortError'
        throw error
      },
    })
    await expect(aborted.manager.pickAndMount()).resolves.toBeNull()
    expect(aborted.posts).toHaveLength(0)

    const harness = createHarness({ name: 'proj' })
    const readme = harness.root.ensureFile('readme.txt', 'v1')
    const first = await harness.manager.pickAndMount()
    expect(first).toBe('/dsh/local/proj')
    expect(harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-seed')).toHaveLength(1)

    readme.externalWrite('v2 from disk')
    const again = await harness.manager.pickAndMount()
    expect(again).toBe('/dsh/local/proj')
    expect(harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-seed')).toHaveLength(1)
    const sync = harness.posts.find(item => item.frame.t === 'dsh-web:local-mount-sync')?.frame
    expect(sync?.t).toBe('dsh-web:local-mount-sync')
    if (sync?.t !== 'dsh-web:local-mount-sync') throw new Error('missing sync frame')
    expect(sync.changes).toHaveLength(1)
    expect(sync.changes[0]?.kind).toBe('write')
    expect(sync.changes[0]?.path).toBe('readme.txt')
    expect(decoder.decode(sync.changes[0]?.bytes)).toBe('v2 from disk')
  })
})

describe('local mount host echo suppression and root protection', () => {
  it('suppresses seed/sync echoes, blocks mount root removal, and forwards valid mutations', () => {
    const vfs = new MemoryVfs()
    const frames: WorkerToPageFrame[] = []
    const host = new LocalMountHost({
      vfs,
      notify: frame => { frames.push(frame) },
    })
    vfs.subscribe(mutation => { host.onVfsMutation(mutation) })

    host.seedLocalMount('proj', [{
      path: 'a.txt', bytes: encoder.encode('A'), lastModified: 1, size: 1,
    }])
    expect(vfs.existsSync('/dsh/local/proj')).toBe(true)
    expect(decoder.decode(vfs.readFileSync('/dsh/local/proj/a.txt') as Uint8Array)).toBe('A')
    expect(frames).toHaveLength(0)

    host.applyLocalSync('proj', [
      { kind: 'write', path: 'b.txt', bytes: encoder.encode('B'), lastModified: 2, size: 1 },
      { kind: 'mkdir', path: 'sub' },
    ])
    expect(vfs.existsSync('/dsh/local/proj/b.txt')).toBe(true)
    expect(frames).toHaveLength(0)

    // Valid VFS write under the mount root forwards one mutate frame with a relative path.
    vfs.writeFileSync('/dsh/local/proj/c.txt', encoder.encode('C'))
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      t: 'dsh-web:local-mount-mutate', slug: 'proj', kind: 'write', path: 'c.txt',
    })

    // chmod is filtered and never forwarded.
    vfs.chmodSync('/dsh/local/proj/c.txt', 0o755)
    expect(frames).toHaveLength(1)

    // Removing the mount root itself is blocked and the empty root is restored.
    const beforeRemove = frames.length
    vfs.rmSync('/dsh/local/proj', { recursive: true })
    expect(frames).toHaveLength(beforeRemove)
    expect(vfs.existsSync('/dsh/local/proj')).toBe(true)
    expect(vfs.statSync('/dsh/local/proj').isDirectory()).toBe(true)

    // Removing /dsh/local itself is blocked and all active mount roots are restored.
    vfs.rmSync('/dsh/local', { recursive: true })
    expect(frames).toHaveLength(beforeRemove)
    expect(vfs.existsSync('/dsh/local/proj')).toBe(true)
  })
})

describe('local mount write-through and binary fidelity', () => {
  it('writes text/binary files, creates directories, removes files, and transfers seed buffers', async () => {
    const harness = createHarness({ name: 'disk' })
    harness.root.ensureFile('old.txt', 'old')
    const rootPath = await harness.manager.pickAndMount()
    expect(rootPath).toBe('/dsh/local/disk')

    const seedPost = harness.posts.find(item => item.frame.t === 'dsh-web:local-mount-seed')
    expect(seedPost?.transfer?.length).toBe(1)
    expect(seedPost?.transfer?.[0]).toBeInstanceOf(ArrayBuffer)

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk', kind: 'write', path: 'new.txt', bytes: encoder.encode('hello'),
    })
    expect(harness.root.getFileOrUndefined('new.txt')?.bytes).toEqual(encoder.encode('hello'))

    const binary = new Uint8Array([0, 1, 2, 254, 255])
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk', kind: 'write', path: 'nested/blob.bin', bytes: binary,
    })
    expect(harness.root.getFileOrUndefined('nested/blob.bin')?.bytes).toEqual(binary)

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk', kind: 'mkdir', path: 'empty/dir',
    })
    expect(harness.root.getDirOrUndefined('empty/dir')).toBeDefined()

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk', kind: 'remove', path: 'old.txt',
    })
    expect(harness.root.getFileOrUndefined('old.txt')).toBeUndefined()
  })
})

describe('local mount stale-write optimistic guard', () => {
  it('never overwrites or deletes externally modified files and syncs disk bytes back to VFS', async () => {
    const harness = createHarness({ name: 'conflict' })
    const readme = harness.root.ensureFile('readme.txt', 'v1 from disk')
    const doomed = harness.root.ensureFile('doomed.txt', 'v1 doomed')
    await harness.manager.pickAndMount()

    readme.externalWrite('v3 external conflict')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'conflict', kind: 'write', path: 'readme.txt',
      bytes: encoder.encode('vfs overwrite'),
    })
    expect(decoder.decode(readme.bytes)).toBe('v3 external conflict')
    expect(harness.conflicts).toHaveLength(1)
    expect(harness.conflicts[0]).toContain('readme.txt')
    expect(harness.conflicts[0]).toContain('was modified externally')
    const syncFrames = harness.posts
      .filter(item => item.frame.t === 'dsh-web:local-mount-sync')
      .map(item => item.frame)
    expect(syncFrames).toHaveLength(1)
    if (syncFrames[0]?.t !== 'dsh-web:local-mount-sync') throw new Error('missing sync')
    expect(syncFrames[0].changes[0]?.path).toBe('readme.txt')
    expect(decoder.decode(syncFrames[0].changes[0]?.bytes)).toBe('v3 external conflict')

    // Baseline was refreshed: a later VFS write now succeeds.
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'conflict', kind: 'write', path: 'readme.txt',
      bytes: encoder.encode('v4 from vfs'),
    })
    expect(decoder.decode(readme.bytes)).toBe('v4 from vfs')
    expect(harness.conflicts).toHaveLength(1)

    // External modification also stops a VFS remove.
    doomed.externalWrite('external doomed')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'conflict', kind: 'remove', path: 'doomed.txt',
    })
    expect(harness.root.getFileOrUndefined('doomed.txt')?.bytes).toEqual(encoder.encode('external doomed'))
    expect(harness.conflicts).toHaveLength(2)

    // A file that appeared on disk without a baseline entry is also protected.
    harness.root.ensureFile('surprise.txt', 'external new')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'conflict', kind: 'write', path: 'surprise.txt',
      bytes: encoder.encode('overwrite'),
    })
    expect(decoder.decode(harness.root.getFileOrUndefined('surprise.txt')?.bytes as Uint8Array)).toBe('external new')
    expect(harness.conflicts).toHaveLength(3)
  })
})

describe('local mount deferred dropNextAppend cleanup', () => {
  it('clears deferred suppression after syncMount and after removeDiskPath', async () => {
    const harness = createHarness({ name: 'drop-next-cleanup' })
    const val = harness.root.ensureFile('val.txt', 'v1')
    const doomed = harness.root.ensureFile('doomed.txt', 'd1')
    await harness.manager.pickAndMount()

    val.externalWrite('v2')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'drop-next-cleanup', kind: 'write', path: 'val.txt',
      bytes: new Uint8Array(0),
    })
    expect(decoder.decode(val.bytes)).toBe('v2')
    await harness.manager.syncAll()
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'drop-next-cleanup', kind: 'write', path: 'val.txt',
      bytes: encoder.encode('v3'),
    })
    expect(decoder.decode(val.bytes)).toBe('v3')

    doomed.externalWrite('d2')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'drop-next-cleanup', kind: 'write', path: 'doomed.txt',
      bytes: new Uint8Array(0),
    })
    expect(decoder.decode(doomed.bytes)).toBe('d2')
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'drop-next-cleanup', kind: 'remove', path: 'doomed.txt',
    })
    expect(harness.root.getFileOrUndefined('doomed.txt')).toBeUndefined()
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'drop-next-cleanup', kind: 'write', path: 'doomed.txt',
      bytes: encoder.encode('d3'),
    })
    expect(decoder.decode(harness.root.getFileOrUndefined('doomed.txt')?.bytes as Uint8Array)).toBe('d3')
  })
})

describe('local mount focus incremental sync', () => {
  it('single-flight syncs only added/changed/deleted files without reading unchanged bytes', async () => {
    const harness = createHarness({ name: 'sync' })
    const changed = harness.root.ensureFile('changed.txt', 'old')
    harness.root.ensureFile('unchanged.txt', 'same')
    const deleted = harness.root.ensureFile('deleted.txt', 'gone')
    await harness.manager.pickAndMount()

    const unchangedFile = harness.root.getFileOrUndefined('unchanged.txt') as FakeFileHandle
    unchangedFile.arrayBufferReads = 0
    changed.arrayBufferReads = 0
    deleted.arrayBufferReads = 0

    changed.externalWrite('new value')
    harness.root.ensureFile('added.txt', 'added')
    harness.root.ensureDir('ignored')
    harness.root.ensurePath('.git').addFile('HEAD', 'ignored')
    // Delete deleted.txt directly from the fake disk.
    harness.root.entriesMap.delete('deleted.txt')

    const first = harness.manager.syncAll()
    const second = harness.manager.syncAll()
    expect(second).toBe(first)
    await Promise.all([first, second])

    const syncPosts = harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-sync')
    expect(syncPosts).toHaveLength(1)
    const sync = syncPosts[0]?.frame
    if (sync?.t !== 'dsh-web:local-mount-sync') throw new Error('missing sync')
    const byPath = new Map(sync.changes.map(change => [change.path, change]))
    expect(byPath.get('changed.txt')?.kind).toBe('write')
    expect(decoder.decode(byPath.get('changed.txt')?.bytes)).toBe('new value')
    expect(byPath.get('added.txt')?.kind).toBe('write')
    expect(decoder.decode(byPath.get('added.txt')?.bytes)).toBe('added')
    expect(byPath.get('deleted.txt')?.kind).toBe('remove')
    expect(byPath.has('unchanged.txt')).toBe(false)
    expect(byPath.has('.git/HEAD')).toBe(false)
    expect(unchangedFile.arrayBufferReads).toBe(0)
    expect(syncPosts[0]?.transfer?.length).toBeGreaterThanOrEqual(2)
    expect(syncPosts[0]?.transfer?.every(item => item instanceof ArrayBuffer)).toBe(true)

    // A second sync with no disk changes emits no further sync frame.
    await harness.manager.syncAll()
    expect(harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-sync')).toHaveLength(1)
    expect(unchangedFile.arrayBufferReads).toBe(0)
  })
})

describe('local mount recursive directory removal guard', () => {
  it('refuses to delete a directory tree containing an externally modified file and restores the tree to VFS', async () => {
    const harness = createHarness({ name: 'rmdir-stale' })
    harness.root.ensureFile('sub/a.txt', 'v1 managed')
    harness.root.ensureFile('sub/b.txt', 'v1 unchanged')
    await harness.manager.pickAndMount()
    const a = harness.root.getFileOrUndefined('sub/a.txt') as FakeFileHandle
    a.externalWrite('v2 external edit')

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-stale', kind: 'remove', path: 'sub',
    })

    expect(harness.root.getDirOrUndefined('sub')).toBeDefined()
    expect(harness.root.getFileOrUndefined('sub/a.txt')?.bytes).toEqual(encoder.encode('v2 external edit'))
    expect(harness.root.getFileOrUndefined('sub/b.txt')?.bytes).toEqual(encoder.encode('v1 unchanged'))
    expect(harness.conflicts).toHaveLength(1)
    expect(harness.conflicts[0]).toContain('sub')
    expect(harness.conflicts[0]).toContain('contains externally modified or unmounted files')
    const sync = harness.posts
      .filter(item => item.frame.t === 'dsh-web:local-mount-sync')
      .map(item => item.frame)
      .at(-1)
    expect(sync?.t).toBe('dsh-web:local-mount-sync')
    if (sync?.t !== 'dsh-web:local-mount-sync') throw new Error('missing restoring sync')
    const paths = sync.changes.map(change => change.path)
    expect(paths).toContain('sub/a.txt')
    expect(paths).toContain('sub/b.txt')
    expect(decoder.decode(sync.changes.find(change => change.path === 'sub/a.txt')?.bytes)).toBe('v2 external edit')
  })

  it('refuses to delete a directory tree with ignored, externally added, or quota-skipped entries', async () => {
    const harness = createHarness({ name: 'rmdir-untracked', limits: { maxFileBytes: 5 } })
    harness.root.ensureFile('sub/node_modules/pkg/a.js', 'ignored')
    harness.root.ensureFile('sub/keep.txt', 'keep')
    harness.root.ensureFile('subNew/keep.txt', 'keep')
    harness.root.ensureFile('subBig/keep.txt', 'keep')
    harness.root.ensureFile('subBig/huge.bin', '123456')
    await harness.manager.pickAndMount()

    harness.root.ensureFile('subNew/new.txt', 'external new')

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-untracked', kind: 'remove', path: 'sub',
    })
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-untracked', kind: 'remove', path: 'subNew',
    })
    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-untracked', kind: 'remove', path: 'subBig',
    })

    expect(harness.root.getDirOrUndefined('sub')).toBeDefined()
    expect(harness.root.getFileOrUndefined('sub/keep.txt')?.bytes).toEqual(encoder.encode('keep'))
    expect(harness.root.getDirOrUndefined('subNew')).toBeDefined()
    expect(harness.root.getFileOrUndefined('subNew/new.txt')?.bytes).toEqual(encoder.encode('external new'))
    expect(harness.root.getDirOrUndefined('subBig')).toBeDefined()
    expect(harness.root.getFileOrUndefined('subBig/huge.bin')?.bytes).toEqual(encoder.encode('123456'))
    expect(harness.conflicts).toHaveLength(3)
  })

  it('deletes a directory tree whose files are all tracked and unchanged, and clears their baseline', async () => {
    const harness = createHarness({ name: 'rmdir-clean' })
    harness.root.ensureFile('sub/a.txt', 'a')
    harness.root.ensureFile('sub/dir/b.txt', 'b')
    await harness.manager.pickAndMount()
    const syncsBefore = harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-sync').length

    await harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-clean', kind: 'remove', path: 'sub',
    })

    expect(harness.root.getDirOrUndefined('sub')).toBeUndefined()
    expect(harness.conflicts).toHaveLength(0)
    await harness.manager.syncAll()
    const syncsAfter = harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-sync').length
    expect(syncsAfter).toBe(syncsBefore)
  })

  it('swallows disk mutation errors as warnings instead of rejecting the worker frame', async () => {
    const harness = createHarness({ name: 'rmdir-error' })
    harness.root.ensureFile('sub/a.txt', 'a')
    await harness.manager.pickAndMount()
    const denied = new Error('permission revoked')
    denied.name = 'NotAllowedError'
    harness.root.getFileHandle = async (name, options) => {
      if (options?.create === true) throw denied
      const existing = harness.root.entriesMap.get(name)
      if (existing instanceof FakeFileHandle) return existing
      throw notFound()
    }
    await expect(harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'rmdir-error', kind: 'write', path: 'new.txt',
      bytes: encoder.encode('x'),
    })).resolves.toBeUndefined()
    expect(harness.warnings.some(message => message.includes('NotAllowedError') || message.includes('permission revoked'))).toBe(true)
  })
})

describe('local mount fail-loud and unmounted warnings', () => {
  it('rejects pickAndMount when the mount root cannot be read, reports a conflict, and sends no seed', async () => {
    const harness = createHarness({ name: 'denied-root' })
    const denied = new Error('permission denied at root')
    denied.name = 'NotAllowedError'
    ;(harness.root as unknown as { entries: () => AsyncIterableIterator<[string, FakeHandle]> }).entries = async function* () {
      throw denied
    }
    await expect(harness.manager.pickAndMount()).rejects.toThrow(/permission denied/)
    expect(harness.posts.filter(item => item.frame.t === 'dsh-web:local-mount-seed')).toHaveLength(0)
    expect(harness.conflicts).toHaveLength(1)
    expect(harness.conflicts[0]).toContain('Could not read the selected local folder')
    expect(harness.conflicts[0]).toContain('NotAllowedError')
    expect(harness.conflicts[0]).toContain('Add workspace')
  })

  it('reports conflicts on disk write/remove failures and still resolves worker frames', async () => {
    const harness = createHarness({ name: 'disk-fail' })
    harness.root.ensureFile('sub/a.txt', 'a')
    await harness.manager.pickAndMount()
    const denied = new Error('permission revoked')
    denied.name = 'NotAllowedError'

    const existing = harness.root.getFileOrUndefined('sub/a.txt') as FakeFileHandle
    existing.createWritable = async () => { throw denied }
    await expect(harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk-fail', kind: 'write', path: 'sub/a.txt',
      bytes: encoder.encode('updated'),
    })).resolves.toBeUndefined()
    expect(harness.conflicts.at(-1)).toContain('sub/a.txt')
    expect(harness.conflicts.at(-1)).toContain('Failed to sync to disk local file')
    expect(harness.conflicts.at(-1)).toContain('NotAllowedError')
    expect(harness.conflicts.at(-1)).toContain('Add workspace')

    harness.root.getFileHandle = async () => { throw denied }
    await expect(harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk-fail', kind: 'write', path: 'probe.txt',
      bytes: encoder.encode('x'),
    })).resolves.toBeUndefined()
    expect(harness.conflicts.at(-1)).toContain('probe.txt')
    expect(harness.conflicts.at(-1)).toContain('Failed to inspect local file')
    expect(harness.conflicts.at(-1)).toContain('NotAllowedError')
    expect(harness.conflicts.at(-1)).toContain('Add workspace')

    await expect(harness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'disk-fail', kind: 'remove', path: 'missing.txt',
    })).resolves.toBeUndefined()
    expect(harness.conflicts.at(-1)).toContain('missing.txt')
    expect(harness.conflicts.at(-1)).toContain('Failed to')
    expect(harness.conflicts.at(-1)).toContain('NotAllowedError')
    expect(harness.conflicts.at(-1)).toContain('Add workspace')
  })

  it('renders conflict notices in Chinese when getLocale returns zh', async () => {
    const rootHarness = createHarness({ name: 'zh-root', locale: 'zh' })
    const denied = new Error('permission denied at root')
    denied.name = 'NotAllowedError'
    ;(rootHarness.root as unknown as { entries: () => AsyncIterableIterator<[string, FakeHandle]> }).entries = async function* () {
      throw denied
    }
    await expect(rootHarness.manager.pickAndMount()).rejects.toThrow(/permission denied/)
    expect(rootHarness.conflicts[0]).toContain('无法读取所选本地目录')
    expect(rootHarness.conflicts[0]).toContain('Add workspace')

    const staleHarness = createHarness({ name: 'zh-stale', locale: 'zh' })
    const readme = staleHarness.root.ensureFile('readme.txt', 'v1')
    await staleHarness.manager.pickAndMount()
    readme.externalWrite('v2 external')
    await staleHarness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'zh-stale', kind: 'write', path: 'readme.txt',
      bytes: encoder.encode('overwrite'),
    })
    expect(staleHarness.conflicts.at(-1)).toContain('本地文件 readme.txt 已被外部修改，已跳过覆盖并同步磁盘最新版本。')

    const unsafeHarness = createHarness({ name: 'zh-rmdir', locale: 'zh' })
    unsafeHarness.root.ensureFile('sub/a.txt', 'v1')
    await unsafeHarness.manager.pickAndMount()
    const file = unsafeHarness.root.getFileOrUndefined('sub/a.txt') as FakeFileHandle
    file.externalWrite('v2 external')
    await unsafeHarness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'zh-rmdir', kind: 'remove', path: 'sub',
    })
    expect(unsafeHarness.conflicts.at(-1)).toContain('本地目录 sub 包含外部修改或未挂载文件，已跳过删除并同步磁盘最新状态。')

    const diskHarness = createHarness({ name: 'zh-disk', locale: 'zh' })
    diskHarness.root.ensureFile('sub/a.txt', 'a')
    await diskHarness.manager.pickAndMount()
    const diskDenied = new Error('permission revoked')
    diskDenied.name = 'NotAllowedError'
    const target = diskHarness.root.getFileOrUndefined('sub/a.txt') as FakeFileHandle
    target.createWritable = async () => { throw diskDenied }
    await diskHarness.manager.handleWorkerFrame({
      t: 'dsh-web:local-mount-mutate', slug: 'zh-disk', kind: 'write', path: 'sub/a.txt',
      bytes: encoder.encode('updated'),
    })
    expect(diskHarness.conflicts.at(-1)).toContain('本地文件 sub/a.txt 同步到磁盘失败（NotAllowedError: permission revoked）')
    expect(diskHarness.conflicts.at(-1)).toContain('Add workspace')
  })

  it('warns once when writing to an unmounted /dsh/local root and resumes forwarding after seeding', () => {
    const vfs = new MemoryVfs()
    vfs.mkdirSync('/dsh/local/ghost', { recursive: true })
    const frames: WorkerToPageFrame[] = []
    const host = new LocalMountHost({ vfs, notify: frame => { frames.push(frame) } })
    vfs.subscribe(mutation => { host.onVfsMutation(mutation) })

    vfs.writeFileSync('/dsh/local/ghost/a.txt', encoder.encode('a'))
    vfs.writeFileSync('/dsh/local/ghost/b.txt', encoder.encode('b'))
    const warnings = frames.filter(frame => frame.t === 'dsh-web:local-mount-warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ t: 'dsh-web:local-mount-warning', root: '/dsh/local/ghost' })
    if (warnings[0]?.t === 'dsh-web:local-mount-warning') {
      expect(warnings[0].root).toBe('/dsh/local/ghost')
      expect(warnings[0].message).toContain('Directory /dsh/local/ghost is not bound to your local disk')
      expect(warnings[0].message).toContain('Add workspace')
    }

    host.seedLocalMount('ghost', [])
    vfs.writeFileSync('/dsh/local/ghost/c.txt', encoder.encode('c'))
    expect(frames.filter(frame => frame.t === 'dsh-web:local-mount-warning')).toHaveLength(1)
    expect(frames.find(frame => frame.t === 'dsh-web:local-mount-mutate')).toMatchObject({
      t: 'dsh-web:local-mount-mutate', slug: 'ghost', kind: 'write', path: 'c.txt',
    })
  })
})
