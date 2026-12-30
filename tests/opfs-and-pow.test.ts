import { gunzipSync, gzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryVfs, loadVfsOverlay } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { packTar, parseTar } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/tar.ts'
import { hasLeadingZeroBits, sha256, solvePow, verifyPow } from '../src/shared/pow.ts'
import {
  DEFAULT_BACKUP_LIMITS, OpfsPersistence, inflateGzipBounded, isCredentialsPath, isEphemeralCacheRelativePath,
  isOpfsExcludedRelativePath, isPlatformConfigRelativePath, openOpfs, opfsPathFor, parseAndValidateBackup, snapshotVfsToTarGz,
} from '../src/worker/opfs.ts'
import { LocalBackupClient } from '../src/web/local-backup.ts'
import {
  acquireWriterLock, WRITER_LOCK_CONFLICT_DELAY_MS, WRITER_LOCK_NAME, type WriterLockManager,
} from '../src/worker/writer-lock.ts'
import type { PageToWorkerFrame } from '../src/shared/protocol.ts'
import { getVaultSnapshot, sanitizeCredentialsText, scrubCredentialsText, setByokApiKey, type CredentialScrubState } from '../src/worker/vault.ts'
import { VFS_INTEGRITY, WASM_INTEGRITY } from '../src/generated/vfs-integrity.ts'
import {
  expectedVfsSha256, expectedWasmSha256, isByokOriginAllowed, parseByokAllowedOrigins, verifyVfsResponse, verifyWasmResponse,
} from '../src/worker/fetch-guard.ts'
import { createBusyTracker, installFetchInterceptor, shouldNotifyQuotaExhausted } from '../src/worker/fetch-interceptor.ts'
import { ANON_SENTINEL, VAULT_SENTINEL } from '../src/shared/protocol.ts'
import {
  BROWSER_DSH_AGENTS_HOME, BROWSER_DSH_HOME, BROWSER_HOME, createBrowserStaticModules,
} from '../src/worker/node-builtins.ts'
import {
  TUNNEL_API_PREFIX, installTunnelBridge, normalizeBridgePathname, tunnelApiTarget,
  type BridgeAnchor, type BridgeDocument, type BridgeWindow,
} from '../src/web/tunnel-bridge.ts'

describe('SHA-256 proof of work', () => {
  it('solves and verifies a low-difficulty challenge', async () => {
    const difficulty = 8
    const solution = await solvePow('nonce-abc', difficulty)
    expect(await verifyPow('nonce-abc', difficulty, solution)).toBe(true)
    expect(await verifyPow('nonce-other', difficulty, solution)).toBe(false)
    expect(await verifyPow('nonce-abc', difficulty, `${solution}x`)).toBe(false)
  })

  it('checks leading bits exactly', async () => {
    const digest = await sha256('some input')
    expect(hasLeadingZeroBits(digest, 0)).toBe(true)
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x40]), 17)).toBe(true)
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x40]), 18)).toBe(false)
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x3f]), 18)).toBe(true)
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x3f]), 19)).toBe(false)
    expect(hasLeadingZeroBits(new Uint8Array([0x0f, 0xff]), 4)).toBe(true)
    expect(hasLeadingZeroBits(new Uint8Array([0x1f, 0xff]), 4)).toBe(false)
    expect(hasLeadingZeroBits(new Uint8Array([0, 0]), 17)).toBe(false)
  })

  it('supports AbortSignal cancellation and rejects invalid difficulty', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(solvePow('nonce', 16, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(solvePow('nonce', -1)).rejects.toThrow(RangeError)
    expect(await verifyPow('nonce', 999, '1')).toBe(false)
    expect(await verifyPow('nonce', 4, '')).toBe(false)
  })
})

describe('writer lock onboarding', () => {
  interface FakeLockEntry {
    readonly name: string
    readonly options: LockOptions
    readonly callback: (lock: Lock | null) => Promise<void> | void
    readonly resolve: (value: unknown) => void
    readonly reject: (error: unknown) => void
    aborted: boolean
    started: boolean
  }

  class FakeWriterLockManager implements WriterLockManager {
    active: FakeLockEntry | undefined
    readonly queue: FakeLockEntry[] = []
    readonly calls: Array<{ readonly name: string; readonly options: LockOptions }> = []

    request(
      name: string,
      options: LockOptions,
      callback: (lock: Lock | null) => Promise<void> | void,
    ): Promise<unknown> {
      this.calls.push({ name, options })
      return new Promise((resolve, reject) => {
        const entry: FakeLockEntry = { name, options, callback, resolve, reject, aborted: false, started: false }
        options.signal?.addEventListener('abort', () => {
          if (entry.started) return
          entry.aborted = true
          const index = this.queue.indexOf(entry)
          if (index >= 0) this.queue.splice(index, 1)
          if (this.active === entry) {
            this.active = undefined
            this.drain()
          }
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
        if (this.active === undefined) {
          this.active = entry
          this.schedule(entry)
        } else {
          this.queue.push(entry)
        }
      })
    }

    private schedule(entry: FakeLockEntry): void {
      queueMicrotask(() => {
        if (entry.aborted || this.active !== entry) return
        entry.started = true
        Promise.resolve().then(() => entry.callback({} as Lock)).then(
          value => {
            if (this.active === entry) this.active = undefined
            entry.resolve(value)
            this.drain()
          },
          error => {
            if (this.active === entry) this.active = undefined
            entry.reject(error)
            this.drain()
          },
        )
      })
    }

    private drain(): void {
      const next = this.queue.shift()
      if (next === undefined || next.aborted) {
        if (next !== undefined) this.drain()
        return
      }
      this.active = next
      this.schedule(next)
    }
  }

  const tick = (ms = 0): Promise<void> => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

  it('acquires immediately when idle and holds until release', async () => {
    const lockManager = new FakeWriterLockManager()
    const onAcquired = vi.fn()
    const onConflict = vi.fn()
    const onError = vi.fn()
    const handle = acquireWriterLock({ lockManager, onAcquired, onConflict, onError })
    await tick()
    expect(onAcquired).toHaveBeenCalledTimes(1)
    expect(lockManager.calls[0]?.name).toBe(WRITER_LOCK_NAME)
    expect(lockManager.calls[0]?.name).toBe('dsh-opfs-writer')
    expect(lockManager.calls[0]?.options.signal).toBeInstanceOf(AbortSignal)
    expect(lockManager.active).toBeDefined()
    await tick(WRITER_LOCK_CONFLICT_DELAY_MS + 20)
    expect(onConflict).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    handle.release()
    await tick()
    expect(lockManager.active).toBeUndefined()
    expect(onConflict).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('hands off within the conflict window without reporting a conflict', async () => {
    const lockManager = new FakeWriterLockManager()
    const firstAcquired = vi.fn()
    const first = acquireWriterLock({ lockManager, conflictDelayMs: 30, onAcquired: firstAcquired })
    await tick()
    expect(firstAcquired).toHaveBeenCalledTimes(1)
    const secondAcquired = vi.fn()
    const secondConflict = vi.fn()
    const secondError = vi.fn()
    const second = acquireWriterLock({
      lockManager, conflictDelayMs: 30,
      onAcquired: secondAcquired, onConflict: secondConflict, onError: secondError,
    })
    await tick(5)
    expect(secondAcquired).not.toHaveBeenCalled()
    expect(lockManager.queue).toHaveLength(1)
    first.release()
    await tick(5)
    expect(secondAcquired).toHaveBeenCalledTimes(1)
    expect(secondConflict).not.toHaveBeenCalled()
    await tick(40)
    expect(secondConflict).not.toHaveBeenCalled()
    expect(secondError).not.toHaveBeenCalled()
    second.release()
  })

  it('reports conflict after the delay while remaining queued and starts once the lock is released', async () => {
    const lockManager = new FakeWriterLockManager()
    const first = acquireWriterLock({ lockManager, conflictDelayMs: 30, onAcquired: () => {} })
    await tick()
    const secondAcquired = vi.fn()
    const secondConflict = vi.fn()
    const secondError = vi.fn()
    const second = acquireWriterLock({
      lockManager, conflictDelayMs: 15,
      onAcquired: secondAcquired, onConflict: secondConflict, onError: secondError,
    })
    await tick(25)
    expect(secondConflict).toHaveBeenCalledTimes(1)
    expect(secondAcquired).not.toHaveBeenCalled()
    first.release()
    await tick(5)
    expect(secondAcquired).toHaveBeenCalledTimes(1)
    expect(secondConflict).toHaveBeenCalledTimes(1)
    expect(secondError).not.toHaveBeenCalled()
    second.release()
  })

  it('releases a queued waiter without false conflict or errors', async () => {
    const lockManager = new FakeWriterLockManager()
    const first = acquireWriterLock({ lockManager, conflictDelayMs: 30, onAcquired: () => {} })
    await tick()
    const secondAcquired = vi.fn()
    const secondConflict = vi.fn()
    const secondError = vi.fn()
    const second = acquireWriterLock({
      lockManager, conflictDelayMs: 15,
      onAcquired: secondAcquired, onConflict: secondConflict, onError: secondError,
    })
    await tick()
    expect(lockManager.queue).toHaveLength(1)
    second.release()
    second.release()
    await tick(25)
    expect(secondAcquired).not.toHaveBeenCalled()
    expect(secondConflict).not.toHaveBeenCalled()
    expect(secondError).not.toHaveBeenCalled()
    expect(lockManager.calls[1]?.options.signal?.aborted).toBe(true)
    first.release()
  })

  it('releases the lock automatically when release happens during startup', async () => {
    const lockManager = new FakeWriterLockManager()
    let finishBoot: (() => void) | undefined
    const started = vi.fn(() => new Promise<void>(resolvePromise => { finishBoot = resolvePromise }))
    const onConflict = vi.fn()
    const onError = vi.fn()
    const handle = acquireWriterLock({
      lockManager, conflictDelayMs: 15,
      onAcquired: started, onConflict, onError,
    })
    await tick()
    expect(started).toHaveBeenCalledTimes(1)
    expect(lockManager.active).toBeDefined()
    handle.release()
    await tick(25)
    expect(onConflict).not.toHaveBeenCalled()
    expect(lockManager.active).toBeDefined()
    finishBoot?.()
    await tick()
    expect(lockManager.active).toBeUndefined()
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports boot errors and releases the lock when onAcquired throws', async () => {
    const lockManager = new FakeWriterLockManager()
    const failure = new Error('boot failed')
    const onError = vi.fn()
    const onConflict = vi.fn()
    const handle = acquireWriterLock({
      lockManager, conflictDelayMs: 15,
      onAcquired: () => { throw failure },
      onError, onConflict,
    })
    await tick()
    expect(onError).toHaveBeenCalledWith(failure)
    expect(lockManager.active).toBeUndefined()
    await tick(25)
    expect(onConflict).not.toHaveBeenCalled()
    handle.release()
  })
})

describe('OPFS path guard', () => {
  it('maps paths under /dsh/home and /dsh/workspace', () => {
    expect(opfsPathFor('/dsh/home/settings.json')).toBe('home/settings.json')
    expect(opfsPathFor('/dsh/workspace/hello.txt')).toBe('workspace/hello.txt')
    expect(opfsPathFor('/dsh/home//nested/./file.txt')).toBe('home/nested/file.txt')
    expect(opfsPathFor('/dsh/workspace/dir/')).toBe('workspace/dir')
  })

  it('rejects traversal and paths outside the two persistable roots', () => {
    expect(() => opfsPathFor('/dsh/home/../workspace/hello.txt')).toThrow()
    expect(() => opfsPathFor('/dsh/home/a/../../etc/passwd')).toThrow()
    expect(() => opfsPathFor('/dsh/home/..')).toThrow()
    expect(() => opfsPathFor('/etc/passwd')).toThrow()
    expect(() => opfsPathFor('/dsh/config/vfs-manifest.json')).toThrow()
    expect(() => opfsPathFor('/dsh/tmp/scratch')).toThrow()
    expect(() => opfsPathFor('/dsh/homex/file')).toThrow()
    expect(() => opfsPathFor('/dsh/home')).toThrow()
    expect(() => opfsPathFor('dsh/home/file')).toThrow()
    expect(() => opfsPathFor('/dsh/home/file\\name')).toThrow()
    expect(() => opfsPathFor('/dsh/home/a\0b')).toThrow()
  })

  it('never persists .credentials.yaml or any atomic-write temp/lock sibling', () => {
    expect(isCredentialsPath('/dsh/home/.credentials.yaml')).toBe(true)
    expect(isCredentialsPath('/dsh/home//.credentials.yaml')).toBe(true)
    expect(isCredentialsPath('/dsh/home/.credentials.yaml.a1b2c3d4e5f6.tmp')).toBe(true)
    expect(isCredentialsPath('/dsh/home/.credentials.yaml.lock')).toBe(true)
    expect(isCredentialsPath('/dsh/home//.credentials.yaml.deadbeef.tmp')).toBe(true)
    expect(isCredentialsPath('/dsh/workspace/.credentials.yaml')).toBe(false)
    expect(isCredentialsPath('/dsh/home/sub/.credentials.yaml')).toBe(false)
    expect(isCredentialsPath('/dsh/home/sub/.credentials.yaml.a1b2c3d4e5f6.tmp')).toBe(false)
  })
})

class FakeOpfsFileHandle {
  readonly kind = 'file' as const
  private bytes: Uint8Array
  constructor(readonly name: string, bytes: Uint8Array = new Uint8Array(0)) {
    this.bytes = bytes.slice()
  }
  getFile(): Promise<File> {
    const copy = this.bytes.slice()
    return Promise.resolve({
      arrayBuffer: async () => copy.slice().buffer,
    } as unknown as File)
  }
  setBytes(bytes: Uint8Array): void {
    this.bytes = bytes.slice()
  }
  createSyncAccessHandle(): Promise<{
    truncate(length: number): void
    write(data: Uint8Array, options?: { at?: number }): number
    flush(): void
    close(): void
  }> {
    const self = this
    return Promise.resolve({
      truncate(length: number) { self.bytes = new Uint8Array(length) },
      write(data: Uint8Array, options?: { at?: number }) {
        const at = options?.at ?? 0
        const next = new Uint8Array(Math.max(self.bytes.length, at + data.length))
        next.set(self.bytes)
        next.set(data, at)
        self.bytes = next
        return data.length
      },
      flush() {},
      close() {},
    })
  }
}

class FakeOpfsDirHandle {
  readonly kind = 'directory' as const
  readonly children = new Map<string, FakeOpfsDirHandle | FakeOpfsFileHandle>()
  constructor(readonly name: string) {}

  async *values(): AsyncIterableIterator<{ readonly kind: 'file' | 'directory'; readonly name: string }> {
    for (const child of this.children.values()) yield { kind: child.kind, name: child.name }
  }

  addDirectory(relativePath: string): FakeOpfsDirHandle {
    let current: FakeOpfsDirHandle = this
    for (const segment of relativePath.split('/').filter(Boolean)) {
      const existing = current.children.get(segment)
      if (existing instanceof FakeOpfsDirHandle) {
        current = existing
        continue
      }
      const child = new FakeOpfsDirHandle(segment)
      current.children.set(segment, child)
      current = child
    }
    return current
  }

  addFile(relativePath: string, bytes: Uint8Array = new Uint8Array(0)): FakeOpfsFileHandle {
    const segments = relativePath.split('/').filter(Boolean)
    const name = segments.pop() as string
    const directory = this.addDirectory(segments.join('/'))
    const file = new FakeOpfsFileHandle(name, bytes)
    directory.children.set(name, file)
    return file
  }

  getDirectory(relativePath: string): FakeOpfsDirHandle | undefined {
    let current: FakeOpfsDirHandle | undefined = this
    for (const segment of relativePath.split('/').filter(Boolean)) {
      const next: FakeOpfsDirHandle | FakeOpfsFileHandle | undefined = current?.children.get(segment)
      current = next instanceof FakeOpfsDirHandle ? next : undefined
    }
    return current
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeOpfsDirHandle> {
    const existing = this.children.get(name)
    if (existing instanceof FakeOpfsDirHandle) return existing
    if (options?.create === true) {
      const child = new FakeOpfsDirHandle(name)
      this.children.set(name, child)
      return child
    }
    const error = new DOMException('not found', 'NotFoundError')
    throw error
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeOpfsFileHandle> {
    const existing = this.children.get(name)
    if (existing instanceof FakeOpfsFileHandle) return existing
    if (options?.create === true) {
      const child = new FakeOpfsFileHandle(name)
      this.children.set(name, child)
      return child
    }
    throw new DOMException('not found', 'NotFoundError')
  }

  async removeEntry(name: string, _options?: { recursive?: boolean }): Promise<void> {
    if (!this.children.delete(name)) throw new DOMException('not found', 'NotFoundError')
  }
}

describe('OPFS persistence preserves empty directories', () => {
  it('hydrates empty workspace and home subdirectories through loadVfsOverlay', async () => {
    const root = new FakeOpfsDirHandle('root')
    root.addDirectory('workspace/deepseek-harness/default-workspace')
    root.addDirectory('home/skills')
    const persistence = new OpfsPersistence(root as unknown as never)
    const overlay = await persistence.hydrate()
    expect(overlay).toBeDefined()
    const tar = new Uint8Array(gunzipSync(overlay as Uint8Array))
    const vfs = loadVfsOverlay(tar, '/dsh', new MemoryVfs())
    expect(vfs.existsSync('/dsh/workspace/deepseek-harness/default-workspace')).toBe(true)
    expect(vfs.statSync('/dsh/workspace/deepseek-harness/default-workspace').isDirectory()).toBe(true)
    expect(vfs.existsSync('/dsh/home/skills')).toBe(true)
    expect(vfs.statSync('/dsh/home/skills').isDirectory()).toBe(true)
  })

  it('returns undefined for a completely empty OPFS and persists initial empty directories', async () => {
    const emptyRoot = new FakeOpfsDirHandle('root')
    const emptyPersistence = new OpfsPersistence(emptyRoot as unknown as never)
    await expect(emptyPersistence.hydrate()).resolves.toBeUndefined()

    const vfs = new MemoryVfs()
    vfs.seedDirectory('/dsh/home')
    vfs.seedDirectory('/dsh/home/skills')
    vfs.seedDirectory('/dsh/workspace')
    vfs.seedDirectory('/dsh/workspace/deepseek-harness')
    vfs.seedDirectory('/dsh/workspace/deepseek-harness/default-workspace')
    const root = new FakeOpfsDirHandle('root')
    await new OpfsPersistence(root as unknown as never).persistInitialHome(vfs)
    expect(root.getDirectory('home/skills')).toBeDefined()
    expect(root.getDirectory('workspace/deepseek-harness/default-workspace')).toBeDefined()
  })
})

describe('OPFS writable fallback and honest ephemeral detection', () => {
  const encoder = new TextEncoder()

  it('falls back to createWritable when createSyncAccessHandle is absent or unsupported', async () => {
    const root = new FakeOpfsDirHandle('root')
    const file = root.addFile('workspace/fallback.txt', encoder.encode('old'))
    Object.defineProperty(file, 'createSyncAccessHandle', { value: undefined, writable: true, configurable: true })
    let writes: Uint8Array[] = []
    let closes = 0
    let aborts = 0
    Object.defineProperty(file, 'createWritable', {
      writable: true,
      configurable: true,
      value: async () => {
        let staged: Uint8Array | undefined
        return {
          write: async (data: Uint8Array) => { staged = data.slice(); writes.push(data.slice()) },
          close: async () => {
            closes += 1
            if (staged !== undefined) file.setBytes(staged)
          },
          abort: async () => { aborts += 1 },
        }
      },
    })
    const persistence = new OpfsPersistence(root as unknown as never)
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/workspace/fallback.txt', bytes: encoder.encode('new'), mode: 0o644, entryChanged: true,
    })
    await persistence.flush()
    expect(await fakeFileText(root, 'workspace/fallback.txt')).toBe('new')
    expect(writes).toHaveLength(1)
    expect(closes).toBe(1)
    expect(aborts).toBe(0)

    // A TypeError / NotSupportedError from createSyncAccessHandle also degrades.
    const unsupported = new Error('sync handles not supported')
    unsupported.name = 'NotSupportedError'
    Object.defineProperty(file, 'createSyncAccessHandle', {
      writable: true, configurable: true, value: async () => { throw unsupported },
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/workspace/fallback.txt', bytes: encoder.encode('again'), mode: 0o644, entryChanged: true,
    })
    await persistence.flush()
    expect(await fakeFileText(root, 'workspace/fallback.txt')).toBe('again')
    expect(closes).toBe(2)
  })

  it('aborts the writable on failure and reports neither handle capability as ephemeral', async () => {
    const root = new FakeOpfsDirHandle('root')
    const file = root.addFile('workspace/fail.txt', encoder.encode('keep'))
    Object.defineProperty(file, 'createSyncAccessHandle', { value: undefined, writable: true, configurable: true })
    let aborts = 0
    Object.defineProperty(file, 'createWritable', {
      writable: true,
      configurable: true,
      value: async () => ({
        write: async () => { throw new Error('write failed') },
        close: async () => {},
        abort: async () => { aborts += 1 },
      }),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const persistence = new OpfsPersistence(root as unknown as never)
      await persistence.persistMutation({
        kind: 'write', path: '/dsh/workspace/fail.txt', bytes: encoder.encode('changed'), mode: 0o644, entryChanged: true,
      })
      await persistence.flush()
      expect(aborts).toBe(1)
      expect(await fakeFileText(root, 'workspace/fail.txt')).toBe('keep')
    } finally {
      warn.mockRestore()
    }

    const original = (globalThis as { FileSystemFileHandle?: unknown }).FileSystemFileHandle
    try {
      vi.stubGlobal('FileSystemFileHandle', class FileSystemFileHandle {})
      const storage = {
        getDirectory: async () => new FakeOpfsDirHandle('root'),
      } as unknown as StorageManager
      await expect(openOpfs(storage)).resolves.toEqual({ persistence: undefined, ephemeral: true })

      class WritableOnlyHandle { createWritable() {} }
      vi.stubGlobal('FileSystemFileHandle', WritableOnlyHandle)
      const supported = await openOpfs(storage)
      expect(supported.ephemeral).toBe(false)
      expect(supported.persistence).toBeDefined()
    } finally {
      vi.unstubAllGlobals()
      if (original !== undefined) vi.stubGlobal('FileSystemFileHandle', original)
    }
  })
})

describe('OPFS platform config exclusion and image runtime persona', () => {
  const encoder = new TextEncoder()

  it('skips stale home/cordis.patch.yml* during hydrate but restores user profiles and sessions', async () => {
    expect(isPlatformConfigRelativePath('home/cordis.patch.yml')).toBe(true)
    expect(isPlatformConfigRelativePath('home/cordis.patch.yml.tmp')).toBe(true)
    expect(isPlatformConfigRelativePath('home/profiles/web/cordis.patch.yml')).toBe(false)
    expect(isOpfsExcludedRelativePath('home/.credentials.yaml')).toBe(true)
    expect(isOpfsExcludedRelativePath('home/cordis.patch.yml')).toBe(true)

    const root = new FakeOpfsDirHandle('root')
    root.addFile('home/cordis.patch.yml', encoder.encode('- id: stale\n'))
    root.addFile('home/cordis.patch.yml.tmp', encoder.encode('- id: stale-tmp\n'))
    root.addFile('home/profiles/web/cordis.patch.yml', encoder.encode('- id: user-plugin-enabled\n'))
    root.addFile('home/sessions/s1/session.v4.jsonl', encoder.encode('{"type":"session"}\n'))
    const overlay = await new OpfsPersistence(root as unknown as never).hydrate()
    expect(overlay).toBeDefined()
    const vfs = loadVfsOverlay(new Uint8Array(gunzipSync(overlay as Uint8Array)), '/dsh', new MemoryVfs())
    expect(vfs.existsSync('/dsh/home/cordis.patch.yml')).toBe(false)
    expect(vfs.existsSync('/dsh/home/cordis.patch.yml.tmp')).toBe(false)
    expect(new TextDecoder().decode(vfs.readFileSync('/dsh/home/profiles/web/cordis.patch.yml') as Uint8Array))
      .toBe('- id: user-plugin-enabled\n')
    expect(vfs.existsSync('/dsh/home/sessions/s1/session.v4.jsonl')).toBe(true)
  })

  it('skips platform config in persistMutation and persistInitialHome while keeping user profiles', async () => {
    const root = new FakeOpfsDirHandle('root')
    const persistence = new OpfsPersistence(root as unknown as never)
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/cordis.patch.yml', bytes: encoder.encode('stale'), mode: 0o644, entryChanged: true,
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/cordis.patch.yml.tmp', bytes: encoder.encode('stale'), mode: 0o644, entryChanged: true,
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/profiles/web/cordis.patch.yml', bytes: encoder.encode('user'), mode: 0o644, entryChanged: true,
    })
    await persistence.flush()
    expect(root.getDirectory('home')?.children.has('cordis.patch.yml')).toBe(false)
    expect(root.getDirectory('home')?.children.has('cordis.patch.yml.tmp')).toBe(false)
    expect(root.getDirectory('home/profiles/web')?.children.has('cordis.patch.yml')).toBe(true)

    const vfs = new MemoryVfs()
    vfs.seed('/dsh/home/cordis.patch.yml', 'stale')
    vfs.seed('/dsh/home/cordis.patch.yml.tmp', 'stale')
    vfs.seed('/dsh/home/profiles/web/cordis.patch.yml', 'user')
    const root2 = new FakeOpfsDirHandle('root2')
    await new OpfsPersistence(root2 as unknown as never).persistInitialHome(vfs)
    expect(root2.getDirectory('home')?.children.has('cordis.patch.yml')).toBe(false)
    expect(root2.getDirectory('home')?.children.has('cordis.patch.yml.tmp')).toBe(false)
    expect(root2.getDirectory('home/profiles/web')?.children.has('cordis.patch.yml')).toBe(true)
  })

  it('excludes ephemeral upstream cache and attachment staging only on exact path boundaries', () => {
    for (const relative of [
      'home/cache',
      'home/cache/attachments/request-images/ab/cd',
      'home/attachments/v1/tmp',
      'home/attachments/v1/tmp/uuid-1',
    ]) {
      expect(isEphemeralCacheRelativePath(relative), relative).toBe(true)
      expect(isOpfsExcludedRelativePath(relative), relative).toBe(true)
    }
    for (const relative of [
      'home/cache-custom/x',
      'home/attachments/v1/tmp2/x',
      'home/attachments/v1/objects/ab/cd',
      'home/attachments/v1/files/ab/cd',
      'workspace/home/cache/x',
    ]) {
      expect(isEphemeralCacheRelativePath(relative), relative).toBe(false)
      expect(isOpfsExcludedRelativePath(relative), relative).toBe(false)
    }
  })

  it('skips ephemeral cache/tmp in OPFS mutations, hydrate, snapshots and legacy backups while preserving attachments', async () => {
    const root = new FakeOpfsDirHandle('root')
    const persistence = new OpfsPersistence(root as unknown as never)
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/cache/attachments/request-images/a/b', bytes: encoder.encode('cached'),
      mode: 0o644, entryChanged: true,
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/attachments/v1/tmp/stage-1', bytes: encoder.encode('staged'),
      mode: 0o644, entryChanged: true,
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/attachments/v1/objects/ab/cd', bytes: encoder.encode('object'),
      mode: 0o644, entryChanged: true,
    })
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/home/attachments/v1/files/ab/cd', bytes: encoder.encode('file'),
      mode: 0o644, entryChanged: true,
    })
    await persistence.flush()
    expect(root.getDirectory('home/cache')).toBeUndefined()
    expect(root.getDirectory('home/attachments')?.children.has('tmp')).toBe(false)
    expect(await fakeFileText(root, 'home/attachments/v1/objects/ab/cd')).toBe('object')
    expect(await fakeFileText(root, 'home/attachments/v1/files/ab/cd')).toBe('file')

    const hydrateRoot = new FakeOpfsDirHandle('hydrate-root')
    hydrateRoot.addFile('home/cache/attachments/request-images/ab/cd', encoder.encode('cached'))
    hydrateRoot.addFile('home/attachments/v1/tmp/uuid-1', encoder.encode('staged'))
    hydrateRoot.addFile('home/attachments/v1/objects/ab/cd', encoder.encode('keep-object'))
    hydrateRoot.addFile('workspace/keep.txt', encoder.encode('keep'))
    const overlay = await new OpfsPersistence(hydrateRoot as unknown as never).hydrate()
    expect(overlay).toBeDefined()
    const hydratedVfs = loadVfsOverlay(new Uint8Array(gunzipSync(overlay as Uint8Array)), '/dsh', new MemoryVfs())
    expect(hydratedVfs.existsSync('/dsh/home/cache')).toBe(false)
    expect(hydratedVfs.existsSync('/dsh/home/attachments/v1/tmp')).toBe(false)
    expect(hydratedVfs.existsSync('/dsh/home/attachments/v1/objects/ab/cd')).toBe(true)
    expect(hydratedVfs.existsSync('/dsh/workspace/keep.txt')).toBe(true)

    const vfs = new MemoryVfs()
    vfs.seed('/dsh/home/cache/attachments/request-images/ab/cd', 'cache')
    vfs.seed('/dsh/home/attachments/v1/tmp/stage-1', 'stage')
    vfs.seed('/dsh/home/attachments/v1/objects/ab/cd', 'object')
    vfs.seed('/dsh/home/settings.json', '{}')
    // MemoryVfs keeps serving these paths even though OPFS/backups exclude them.
    expect(new TextDecoder().decode(vfs.readFileSync('/dsh/home/cache/attachments/request-images/ab/cd') as Uint8Array)).toBe('cache')
    expect(new TextDecoder().decode(vfs.readFileSync('/dsh/home/attachments/v1/tmp/stage-1') as Uint8Array)).toBe('stage')
    const snapshot = await snapshotVfsToTarGz(vfs)
    const snapshotNames = parseTar(new Uint8Array(gunzipSync(snapshot))).map(entry => entry.name)
    expect(snapshotNames.some(name => name === 'home/cache' || name.startsWith('home/cache/'))).toBe(false)
    expect(snapshotNames.some(name => name === 'home/attachments/v1/tmp' || name.startsWith('home/attachments/v1/tmp/'))).toBe(false)
    expect(snapshotNames).toContain('home/attachments/v1/objects/ab/cd')
    expect(snapshotNames).toContain('home/settings.json')

    const legacy = makeTarGz([
      { name: 'home/cache/', typeflag: 0x35 },
      { name: 'home/cache/attachments/request-images/ab/cd', bytes: encoder.encode('legacy-cache') },
      { name: 'home/attachments/v1/tmp/', typeflag: 0x35 },
      { name: 'home/attachments/v1/tmp/stage-old', bytes: encoder.encode('legacy-stage') },
      { name: 'home/attachments/v1/objects/ab/cd', bytes: encoder.encode('legacy-object') },
      { name: 'home/settings.json', bytes: encoder.encode('{"legacy":true}') },
    ])
    const validated = await parseAndValidateBackup(legacy)
    expect([...validated.files.keys()].sort()).toEqual(['home/attachments/v1/objects/ab/cd', 'home/settings.json'])
    expect(validated.files.has('home/cache/attachments/request-images/ab/cd')).toBe(false)
    expect(validated.files.has('home/attachments/v1/tmp/stage-old')).toBe(false)
    expect([...validated.directories].some(directory =>
      directory === 'home/cache' || directory.startsWith('home/cache/')
      || directory === 'home/attachments/v1/tmp' || directory.startsWith('home/attachments/v1/tmp/'))).toBe(false)
  })

  it('disables desktop harness-dev-context and packs miuagent-branding runtime prompt without shadowing', async () => {
    const imageBytes = new Uint8Array(readFileSync(resolve(process.cwd(), 'public', 'vfs', VFS_INTEGRITY.imageFile)))
    const entries = parseTar(new Uint8Array(gunzipSync(imageBytes)))
    const patch = entries.find(entry => entry.name === 'home/cordis.patch.yml')
    expect(patch).toBeDefined()
    const text = new TextDecoder().decode(patch?.bytes)
    expect(text).toContain('harness-dev-context')
    expect(text).toMatch(/id:\s*harness-dev-context[\s\S]{0,80}disabled:\s*true/u)
    expect(text).toContain('ui-brand-miuagent')
    expect(text).not.toContain('personaSuffix')

    const bundledPlugin = entries.find(entry => entry.name === 'node_modules/miuagent-branding/lib/index.js')
    expect(bundledPlugin).toBeDefined()
    const bundledSource = new TextDecoder().decode(bundledPlugin?.bytes)
    expect(bundledSource).toContain('miuagent:runtime-environment')
    expect(bundledSource).toContain('DEPLOYMENT_PERSONA_SUFFIX')
    expect(bundledSource).toContain('BROWSER_RUNTIME_PROMPT')
    expect(bundledSource).toContain('/dsh/tmp')
    const localPluginPath = resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'index.js')

    const { pathToFileURL } = await import('node:url')
    const plugin = await import(pathToFileURL(localPluginPath).href) as {
      name: string
      inject: string[]
      BROWSER_RUNTIME_PROMPT: string
      apply: (ctx: {
        systemPrompt: {
          getSectionOrder: (key: string) => number
          section: (entry: { name: string; order: number; text: string }) => void
        }
        subprocess?: unknown
        effect?: (callback: () => unknown, name: string) => void
      }) => void
    }
    expect(plugin.name).toBe('miuagent-branding')
    expect(plugin.inject).toEqual(['systemPrompt', 'subprocess'])
    const registered: Array<{ name: string; order: number; text: string }> = []
    const bridgeSymbol = Symbol.for('dsh-web.terminal-bridge')
    delete (globalThis as Record<symbol, unknown>)[bridgeSymbol]
    plugin.apply({
      systemPrompt: {
        getSectionOrder: key => key === 'DEPLOYMENT_PERSONA_SUFFIX' ? 10200 : -1,
        section: entry => { registered.push(entry) },
      },
    })
    expect(registered).toHaveLength(1)
    const subprocess = { marker: true }
    const effectNames: string[] = []
    let disposed = false
    ;(globalThis as Record<symbol, unknown>)[bridgeSymbol] = {
      install: (target: unknown) => {
        expect(target).toBe(subprocess)
        return () => { disposed = true }
      },
    }
    try {
      plugin.apply({
        systemPrompt: {
          getSectionOrder: key => key === 'DEPLOYMENT_PERSONA_SUFFIX' ? 10200 : -1,
          section: entry => { registered.push(entry) },
        },
        subprocess,
        effect: (callback, name) => {
          effectNames.push(name)
          const cleanup = callback()
          expect(typeof cleanup).toBe('function')
          ;(cleanup as () => void)()
        },
      })
    } finally {
      delete (globalThis as Record<symbol, unknown>)[bridgeSymbol]
    }
    expect(effectNames).toEqual(['miuagent:browser-terminal'])
    expect(disposed).toBe(true)
    expect(registered[0]?.name).toBe('miuagent:runtime-environment')
    expect(registered[0]?.order).toBe(10201)
    const promptText = registered[0]?.text ?? ''
    expect(promptText).not.toContain('{{')
    for (const token of [
      'Runtime environment:', 'miuAgent', 'dsh-web', 'Pyodide', 'Add workspace',
      'binary-safe', 'cp', 'base64', 'sha256sum', 'if/then/fi', 'heredoc', 'conditionals', 'loops',
      'case', 'arrays', 'functions', 'awk', 'jq', 'sed', 'find', 'xargs', 'gzip', 'stat',
      'LibreOffice', 'document_render',
      'CJK', 'CropBox', 'numpy', 'pandas', 'matplotlib', 'pypdf', 'openpyxl', 'python-docx',
      '/dsh/home/attachments/v1/files', '/dsh/tmp',
      '59 core packages', 'scipy', 'scikit-learn', 'statsmodels', 'sympy', 'seaborn', 'pyarrow',
      'PyMuPDF', 'fitz', 'reportlab', 'fpdf2', 'python-calamine', 'pydantic', 'networkx', 'regex',
      'orjson', 'tqdm', 'msgpack',
      'Terminal:', 'Ctrl+`', 'right-sidebar terminal',
    ]) {
      expect(promptText, token).toContain(token)
    }
    expect(promptText).not.toContain('stdlib only')
    expect(promptText).not.toContain('no pip, third-party packages')
  })
})

function setTarOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  header.set(new TextEncoder().encode(value.toString(8).padStart(length - 1, '0')), offset)
}

interface RawTarEntry {
  readonly name: string
  readonly bytes?: Uint8Array
  readonly typeflag?: number
  readonly sizeOverride?: string
}

function makeRawTar(entries: readonly RawTarEntry[]): Uint8Array {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const entry of entries) {
    const bytes = entry.bytes ?? new Uint8Array(0)
    const typeflag = entry.typeflag ?? 0x30
    const isDir = typeflag === 0x35 || entry.name.endsWith('/')
    const size = isDir ? 0 : bytes.byteLength
    const header = new Uint8Array(512)
    header.set(encoder.encode(entry.name), 0)
    setTarOctal(header, 100, 8, isDir ? 0o755 : 0o644)
    setTarOctal(header, 108, 8, 0)
    setTarOctal(header, 116, 8, 0)
    if (entry.sizeOverride === undefined) setTarOctal(header, 124, 12, size)
    else header.set(encoder.encode(entry.sizeOverride), 124)
    setTarOctal(header, 136, 12, 0)
    header.fill(0x20, 148, 156)
    header[156] = typeflag
    header.set(encoder.encode('ustar'), 257)
    header.set(encoder.encode('00'), 263)
    let checksum = 0
    for (const byte of header) checksum += byte
    header.set(encoder.encode(checksum.toString(8).padStart(6, '0')), 148)
    header[154] = 0
    header[155] = 0x20
    chunks.push(header)
    if (size > 0) {
      chunks.push(bytes)
      const padding = size % 512
      if (padding !== 0) chunks.push(new Uint8Array(512 - padding))
    }
  }
  chunks.push(new Uint8Array(1024))
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const archive = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    archive.set(chunk, offset)
    offset += chunk.length
  }
  return archive
}

function gzipTar(tar: Uint8Array): Uint8Array {
  return new Uint8Array(gzipSync(tar))
}

function makeTarGz(entries: readonly RawTarEntry[]): Uint8Array {
  return gzipTar(makeRawTar(entries))
}

async function fakeFileText(root: FakeOpfsDirHandle, relativePath: string): Promise<string | undefined> {
  const directoryPath = relativePath.includes('/') ? relativePath.slice(0, relativePath.lastIndexOf('/')) : ''
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  const directory = directoryPath === '' ? root : root.getDirectory(directoryPath)
  if (directory === undefined) return undefined
  const entry = directory.children.get(name)
  if (!(entry instanceof FakeOpfsFileHandle)) return undefined
  const file = await entry.getFile()
  return new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))
}

describe('OPFS local backup export, bounded parsing and restore', () => {
  const encoder = new TextEncoder()

  it('exports default backup limits and rejects a non-gzip header in bounded inflation', async () => {
    expect(DEFAULT_BACKUP_LIMITS).toEqual({
      maxCompressedBytes: 128 * 1024 * 1024,
      maxUncompressedBytes: 256 * 1024 * 1024,
      maxEntries: 10_000,
    })
    await expect(inflateGzipBounded(encoder.encode('nope'), 1024)).rejects.toThrow('Backup file is not a valid .tar.gz archive')
    await expect(inflateGzipBounded(new Uint8Array([0x1f, 0x8b, 0x00]), 1024)).rejects.toThrow()
  })

  it('round-trips hydrate -> destroy -> restore -> hydrate with exclusions and default workspace', async () => {
    const root = new FakeOpfsDirHandle('root')
    root.addFile('workspace/deepseek-harness/default-workspace/hello.txt', encoder.encode('hello backup'))
    root.addFile('home/settings.json', encoder.encode('{"theme":"paper"}'))
    root.addFile('home/sessions/s1/session.v4.jsonl', encoder.encode('{"type":"session"}\n'))
    root.addDirectory('workspace/empty-dir')
    root.addFile('home/.credentials.yaml', encoder.encode('DEEPSEEK_API_KEY: test-key-secret'))
    root.addFile('home/.credentials.yaml.tmp', encoder.encode('test-key-secret'))
    root.addFile('home/cordis.patch.yml', encoder.encode('- id: stale\n'))
    root.addFile('home/cordis.patch.yml.lock', encoder.encode('lock'))
    const persistence = new OpfsPersistence(root as unknown as never)

    const backup = await persistence.hydrate()
    expect(backup).toBeDefined()
    const exportedTar = new Uint8Array(gunzipSync(backup as Uint8Array))
    const exportedNames = parseTar(exportedTar).map(entry => entry.name)
    expect(exportedNames).toContain('workspace/deepseek-harness/default-workspace/hello.txt')
    expect(exportedNames).toContain('home/settings.json')
    expect(exportedNames).toContain('home/sessions/s1/session.v4.jsonl')
    expect(exportedNames).toContain('workspace/empty-dir/')
    expect(exportedNames.some(name => name.includes('.credentials.yaml'))).toBe(false)
    expect(exportedNames.some(name => name === 'home/cordis.patch.yml' || name.startsWith('home/cordis.patch.yml.'))).toBe(false)

    const validated = await parseAndValidateBackup(backup as Uint8Array)
    expect(new TextDecoder().decode(validated.files.get('workspace/deepseek-harness/default-workspace/hello.txt'))).toBe('hello backup')
    expect(new TextDecoder().decode(validated.files.get('home/settings.json'))).toBe('{"theme":"paper"}')
    expect(validated.directories.has('workspace/empty-dir')).toBe(true)

    root.children.clear()
    await expect(persistence.hydrate()).resolves.toBeUndefined()

    const result = await persistence.restoreFromTarGz(backup as Uint8Array)
    expect(result).toEqual({ fileCount: validated.files.size, dirCount: validated.directories.size })
    expect(await fakeFileText(root, 'workspace/deepseek-harness/default-workspace/hello.txt')).toBe('hello backup')
    expect(await fakeFileText(root, 'home/settings.json')).toBe('{"theme":"paper"}')
    expect(await fakeFileText(root, 'home/sessions/s1/session.v4.jsonl')).toBe('{"type":"session"}\n')
    expect(root.getDirectory('workspace/empty-dir')).toBeDefined()
    expect(root.getDirectory('workspace/deepseek-harness/default-workspace')).toBeDefined()
    expect(root.getDirectory('home')?.children.has('.credentials.yaml')).toBe(false)
    expect(root.getDirectory('home')?.children.has('cordis.patch.yml')).toBe(false)

    const restoredOverlay = await persistence.hydrate()
    expect(restoredOverlay).toBeDefined()
    const restoredVfs = loadVfsOverlay(new Uint8Array(gunzipSync(restoredOverlay as Uint8Array)), '/dsh', new MemoryVfs())
    expect(new TextDecoder().decode(restoredVfs.readFileSync('/dsh/workspace/deepseek-harness/default-workspace/hello.txt') as Uint8Array))
      .toBe('hello backup')
    expect(restoredVfs.statSync('/dsh/workspace/empty-dir').isDirectory()).toBe(true)
    expect(restoredVfs.existsSync('/dsh/home/.credentials.yaml')).toBe(false)
    expect(restoredVfs.existsSync('/dsh/home/cordis.patch.yml')).toBe(false)

    // Frozen after a successful restore: stale VFS mutations are discarded.
    await persistence.persistMutation({
      kind: 'write', path: '/dsh/workspace/polluted.txt', bytes: encoder.encode('polluted'), mode: 0o644, entryChanged: true,
    })
    await persistence.flush()
    expect(root.getDirectory('workspace')?.children.has('polluted.txt')).toBe(false)
    expect(await fakeFileText(root, 'workspace/deepseek-harness/default-workspace/hello.txt')).toBe('hello backup')
  })

  it('rejects invalid archives without modifying OPFS or freezing until validation succeeds', async () => {
    const validTar = packTar({ 'home/a.txt': new Uint8Array(1000).fill(65) })
    const validGz = gzipTar(validTar)
    const validChecksumTar = makeRawTar([{ name: 'home/a.txt', bytes: encoder.encode('a') }])
    validChecksumTar[0] = (validChecksumTar[0] as number) ^ 0x01
    const excludedOnly = makeTarGz([
      { name: 'home/.credentials.yaml', bytes: encoder.encode('secret') },
      { name: 'home/cordis.patch.yml', bytes: encoder.encode('stale') },
    ])
    const cases: Array<[string, Uint8Array, (Partial<typeof DEFAULT_BACKUP_LIMITS> | undefined)?]> = [
      ['non-gzip text', encoder.encode('plain text backup')],
      ['gzip non-tar text', new Uint8Array(gzipSync(Buffer.from('plain text not a tar archive')))],
      ['checksum mismatch', gzipTar(validChecksumTar)],
      ['truncated tar data', gzipTar(validTar.subarray(0, 1024))],
      ['truncated tar alignment', gzipTar(validTar.subarray(0, validTar.length - 100))],
      ['symlink typeflag', makeTarGz([
        { name: 'home/link', typeflag: 0x32 },
        { name: 'home/ok.txt', bytes: encoder.encode('ok') },
      ])],
      ['path traversal', makeTarGz([{ name: 'home/../etc/passwd', bytes: encoder.encode('x') }])],
      ['outside top root etc', makeTarGz([{ name: 'etc/passwd', bytes: encoder.encode('x') }])],
      ['outside top root foo.txt', makeTarGz([{ name: 'foo.txt', bytes: encoder.encode('x') }])],
      ['non-octal size', makeTarGz([{ name: 'home/a.txt', bytes: encoder.encode('a'), sizeOverride: '0000000000x1' }])],
      ['size with interior separator', makeTarGz([{ name: 'home/a.txt', bytes: encoder.encode('a'), sizeOverride: '00000 000001' }])],
      ['directory with nonzero size', makeTarGz([{ name: 'home/dir/', typeflag: 0x35, sizeOverride: '00000000001' }])],
      ['file/dir path conflict', makeTarGz([
        { name: 'home/conflict/', typeflag: 0x35 },
        { name: 'home/conflict', bytes: encoder.encode('x') },
      ])],
      ['empty tar', makeTarGz([])],
      ['only excluded entries', excludedOnly],
      ['compressed size limit', validGz, { maxCompressedBytes: validGz.byteLength - 1 }],
      ['uncompressed gzip bomb', new Uint8Array(gzipSync(Buffer.alloc(4096))), { maxUncompressedBytes: 1024 }],
      ['entry count limit', makeTarGz([
        { name: 'home/a.txt', bytes: encoder.encode('a') },
        { name: 'home/b.txt', bytes: encoder.encode('b') },
        { name: 'home/c.txt', bytes: encoder.encode('c') },
      ]), { maxEntries: 2 }],
    ]

    const root = new FakeOpfsDirHandle('root')
    root.addFile('workspace/keep.txt', encoder.encode('keep'))
    const persistence = new OpfsPersistence(root as unknown as never)
    for (const [label, bytes, limits] of cases) {
      await expect(parseAndValidateBackup(bytes, limits), label).rejects.toThrow()
      await expect(persistence.restoreFromTarGz(bytes, limits), label).rejects.toThrow()
      expect([...root.children.keys()], label).toEqual(['workspace'])
      const workspace = root.getDirectory('workspace')
      expect([...workspace?.children.keys() ?? []], label).toEqual(['keep.txt'])
      expect(await fakeFileText(root, 'workspace/keep.txt'), label).toBe('keep')
      // Not frozen: mutations still land after every rejected restore.
      await persistence.persistMutation({
        kind: 'write', path: '/dsh/workspace/probe.txt', bytes: encoder.encode('probe'), mode: 0o644, entryChanged: true,
      })
      await persistence.flush()
      expect(await fakeFileText(root, 'workspace/probe.txt'), label).toBe('probe')
      await persistence.persistMutation({ kind: 'remove', path: '/dsh/workspace/probe.txt' })
      await persistence.flush()
      expect(workspace?.children.has('probe.txt'), label).toBe(false)
    }
  })

  it('silently skips excluded entries inside an otherwise valid backup', async () => {
    const root = new FakeOpfsDirHandle('root')
    root.addFile('workspace/old.txt', encoder.encode('old'))
    const persistence = new OpfsPersistence(root as unknown as never)
    const tar = packTar({
      'home/.credentials.yaml': encoder.encode('secret'),
      'home/.credentials.yaml.tmp': encoder.encode('secret'),
      'home/cordis.patch.yml': encoder.encode('stale'),
      'home/cordis.patch.yml.lock': encoder.encode('lock'),
      'home/settings.json': encoder.encode('{"ok":true}'),
      'workspace/keep.txt': encoder.encode('keep'),
    })
    const result = await persistence.restoreFromTarGz(gzipTar(tar))
    expect(result.fileCount).toBe(2)
    expect(root.getDirectory('workspace')?.children.has('old.txt')).toBe(false)
    expect(await fakeFileText(root, 'home/settings.json')).toBe('{"ok":true}')
    expect(await fakeFileText(root, 'workspace/keep.txt')).toBe('keep')
    expect(root.getDirectory('home')?.children.has('.credentials.yaml')).toBe(false)
    expect(root.getDirectory('home')?.children.has('cordis.patch.yml')).toBe(false)
  })

  it('always recreates the default workspace directory after restore', async () => {
    const root = new FakeOpfsDirHandle('root')
    root.addFile('workspace/stale.txt', encoder.encode('stale'))
    const persistence = new OpfsPersistence(root as unknown as never)
    const backup = gzipTar(packTar({ 'home/settings.json': encoder.encode('{}') }))
    const result = await persistence.restoreFromTarGz(backup)
    expect(result.fileCount).toBe(1)
    expect(root.getDirectory('workspace/deepseek-harness/default-workspace')).toBeDefined()
    expect(root.getDirectory('workspace')?.children.has('stale.txt')).toBe(false)
    expect(await fakeFileText(root, 'home/settings.json')).toBe('{}')
  })

  it('validates ./ prefixes and top-level directory entries but rejects files outside home/workspace', async () => {
    const root = new FakeOpfsDirHandle('root')
    const persistence = new OpfsPersistence(root as unknown as never)
    const tar = makeRawTar([
      { name: './', typeflag: 0x35 },
      { name: './home/', typeflag: 0x35 },
      { name: './workspace/deepseek-harness/default-workspace/note.txt', bytes: encoder.encode('note') },
    ])
    await persistence.restoreFromTarGz(gzipTar(tar))
    expect(await fakeFileText(root, 'workspace/deepseek-harness/default-workspace/note.txt')).toBe('note')
    await expect(parseAndValidateBackup(makeTarGz([
      { name: '/home/settings.json', bytes: encoder.encode('{}') },
    ]))).rejects.toThrow()
    await expect(parseAndValidateBackup(makeTarGz([
      { name: 'home/bad\\name.txt', bytes: encoder.encode('x') },
    ]))).rejects.toThrow()
  })

  it('snapshots MemoryVfs home/workspace into a valid tar.gz excluding credentials and platform config', async () => {
    const vfs = new MemoryVfs()
    vfs.seedDirectory('/dsh/home/skills')
    vfs.seed('/dsh/home/settings.json', '{"x":1}')
    vfs.seed('/dsh/home/.credentials.yaml', 'DEEPSEEK_API_KEY: test-key-secret')
    vfs.seed('/dsh/home/.credentials.yaml.tmp', 'test-key-secret')
    vfs.seed('/dsh/home/cordis.patch.yml', '- id: stale')
    vfs.seedDirectory('/dsh/workspace/deepseek-harness/default-workspace')
    vfs.seed('/dsh/workspace/deepseek-harness/default-workspace/hello.txt', 'hello snapshot')
    const snapshot = await snapshotVfsToTarGz(vfs)
    const names = parseTar(new Uint8Array(gunzipSync(snapshot))).map(entry => entry.name)
    expect(names).toContain('home/settings.json')
    expect(names).toContain('home/skills/')
    expect(names).toContain('workspace/deepseek-harness/default-workspace/hello.txt')
    expect(names).toContain('workspace/deepseek-harness/default-workspace/')
    expect(names.some(name => name.includes('.credentials.yaml'))).toBe(false)
    expect(names.some(name => name === 'home/cordis.patch.yml' || name.startsWith('home/cordis.patch.yml.'))).toBe(false)
    expect(names.some(name => name.includes('/dsh/local'))).toBe(false)
    const validated = await parseAndValidateBackup(snapshot)
    expect(new TextDecoder().decode(validated.files.get('workspace/deepseek-harness/default-workspace/hello.txt'))).toBe('hello snapshot')
    expect(validated.directories.has('home/skills')).toBe(true)
  })
})

describe('LocalBackupClient page bridge', () => {
  it('exports via a hidden anchor download and revokes the blob URL after 60s', async () => {
    let posted: Extract<PageToWorkerFrame, { t: 'dsh-web:backup-export' }> | undefined
    let blobType = ''
    let blobSize = 0
    const anchor = fakeAnchor()
    let clicks = 0
    anchor.click = () => { clicks += 1 }
    const appended: BridgeAnchor[] = []
    const revoked: string[] = []
    let scheduled: (() => void) | undefined
    let scheduledDelay = 0
    let client: LocalBackupClient
    client = new LocalBackupClient({
      postToWorker: frame => {
        if (frame.t === 'dsh-web:backup-export') posted = frame
      },
      document: {
        createElement: () => anchor,
        body: { appendChild: node => { appended.push(node) } },
      },
      urlApi: {
        createObjectURL: blob => {
          blobType = blob.type
          blobSize = blob.size
          return 'blob:backup-url'
        },
        revokeObjectURL: url => { revoked.push(url) },
      },
      schedule: (callback, delayMs) => {
        scheduled = callback
        scheduledDelay = delayMs
        return 0
      },
      now: () => new Date(2026, 0, 2, 3, 4, 5),
    })

    const pending = client.exportBackup()
    expect(posted?.t).toBe('dsh-web:backup-export')
    const bytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00])
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    expect(client.handleWorkerFrame({
      t: 'dsh-web:backup-export-result',
      reqId: posted!.reqId,
      ok: true,
      bytes: buffer,
    })).toBe(true)
    await expect(pending).resolves.toEqual({
      filename: 'miuagent-backup-20260102-030405.tar.gz',
      byteLength: 4,
    })
    expect(blobType).toBe('application/gzip')
    expect(blobSize).toBe(4)
    expect(anchor.href).toBe('blob:backup-url')
    expect(anchor.getAttribute('download')).toBe('miuagent-backup-20260102-030405.tar.gz')
    expect(anchor.style.display).toBe('none')
    expect(appended).toEqual([anchor])
    expect(clicks).toBe(1)
    expect(scheduledDelay).toBe(60_000)
    scheduled?.()
    expect(revoked).toEqual(['blob:backup-url'])
    expect(client.handleWorkerFrame({
      t: 'dsh-web:backup-import-result', reqId: 999, ok: false, error: 'none',
    })).toBe(false)
  })

  it('pre-blocks empty and oversized imports before reading or messaging the worker', async () => {
    const posted: PageToWorkerFrame[] = []
    const client = new LocalBackupClient({
      postToWorker: frame => { posted.push(frame) },
      downloadBlob: () => {},
      reload: () => {},
      maxCompressedBytes: 8,
    })
    await expect(client.importBackup(new File([], 'empty.tar.gz'))).rejects.toThrow(/empty/i)
    await expect(client.importBackup(new File([new Uint8Array(9)], 'big.tar.gz'))).rejects.toThrow(/maximum compressed/i)
    expect(posted).toEqual([])
  })

  it('sends a transferable import buffer, never reloads on failure and reloads once on success', async () => {
    const files = new Map<number, Extract<PageToWorkerFrame, { t: 'dsh-web:backup-import' }>>()
    const transfers: Array<Transferable[] | undefined> = []
    let reloads = 0
    const client = new LocalBackupClient({
      postToWorker: (frame, transfer) => {
        if (frame.t === 'dsh-web:backup-import') files.set(frame.reqId, frame)
        transfers.push(transfer)
      },
      downloadBlob: () => {},
      reload: () => { reloads += 1 },
      maxCompressedBytes: 1024,
    })

    const failing = client.importBackup(new File([new Uint8Array([1, 2, 3])], 'bad.tar.gz'))
    await new Promise(resolve => setTimeout(resolve, 5))
    const badFrame = [...files.values()][0]
    expect(badFrame).toBeDefined()
    expect(badFrame?.bytes).toBeInstanceOf(ArrayBuffer)
    expect(transfers[0]).toEqual([badFrame?.bytes])
    expect(client.handleWorkerFrame({
      t: 'dsh-web:backup-import-result', reqId: badFrame!.reqId, ok: false, error: 'Backup tar header checksum mismatch',
    })).toBe(true)
    await expect(failing).rejects.toThrow('Backup tar header checksum mismatch')
    expect(reloads).toBe(0)

    const succeeding = client.importBackup(new File([new Uint8Array([4, 5])], 'good.tar.gz'))
    await new Promise(resolve => setTimeout(resolve, 5))
    const goodFrame = [...files.values()][1]
    expect(goodFrame).toBeDefined()
    client.handleWorkerFrame({
      t: 'dsh-web:backup-import-result', reqId: goodFrame!.reqId, ok: true, fileCount: 3, dirCount: 2,
    })
    await expect(succeeding).resolves.toEqual({ fileCount: 3, dirCount: 2 })
    expect(reloads).toBe(1)
  })

  it('blocks restore in ephemeral mode while still allowing export', async () => {
    const encoder = new TextEncoder()
    const anchors: BridgeAnchor[] = []
    let client: LocalBackupClient
    client = new LocalBackupClient({
      postToWorker: frame => {
        if (frame.t === 'dsh-web:backup-export') {
          const bytes = new Uint8Array([0x1f, 0x8b, 7])
          const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
          queueMicrotask(() => {
            client.handleWorkerFrame({ t: 'dsh-web:backup-export-result', reqId: frame.reqId, ok: true, bytes: buffer })
          })
        }
      },
      downloadBlob: (_blob, filename) => {
        const anchor = fakeAnchor()
        anchor.setAttribute('download', filename)
        anchors.push(anchor)
      },
      reload: () => {},
      now: () => new Date(2026, 0, 2, 3, 4, 5),
    })
    client.markEphemeral()
    expect(client.isEphemeral()).toBe(true)
    await expect(client.importBackup(new File([encoder.encode('x')], 'x.tar.gz'))).rejects.toThrow(/ephemeral/i)
    await expect(client.exportBackup()).resolves.toMatchObject({ filename: 'miuagent-backup-20260102-030405.tar.gz' })
    expect(anchors).toHaveLength(1)
  })

  it('rejects re-entrant backup operations while one is in flight', async () => {
    let posted = 0
    let client: LocalBackupClient
    client = new LocalBackupClient({
      postToWorker: frame => {
        if (frame.t === 'dsh-web:backup-export') posted += 1
      },
      downloadBlob: () => {},
      reload: () => {},
    })
    const first = client.exportBackup()
    await expect(client.exportBackup()).rejects.toThrow(/already in progress/i)
    await expect(client.importBackup(new File([new Uint8Array([1])], 'x.tar.gz'))).rejects.toThrow(/already in progress/i)
    expect(posted).toBe(1)
    const frameReqId = 1
    const bytes = new Uint8Array([0x1f, 0x8b])
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    client.handleWorkerFrame({ t: 'dsh-web:backup-export-result', reqId: frameReqId, ok: true, bytes: buffer })
    await expect(first).resolves.toMatchObject({ byteLength: 2 })
  })
})

describe('.credentials.yaml sanitizer', () => {
  const plaintext = 'test-key-secret-value-123'

  it('extracts a plaintext key and replaces it with the vault sentinel', () => {
    const text = `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${plaintext}\n  OTHER: value\n`
    const first = sanitizeCredentialsText(text)
    expect(first.changed).toBe(true)
    expect(first.key).toBe(plaintext)
    expect(first.text).toContain(`DEEPSEEK_API_KEY: "${VAULT_SENTINEL}"`)
    expect(first.text).toContain('OTHER: "__DSH_VAULT_REF__OTHER__"')
    expect(first.text).not.toContain('OTHER: value')
    expect(first.text).not.toContain(plaintext)
  })

  it('handles quoted values, flat layout, and comments without re-triggering', () => {
    for (const text of [
      `version: 1\nrefs:\n  DEEPSEEK_API_KEY: "${plaintext}" # comment\n`,
      `version: 1\nrefs:\n  DEEPSEEK_API_KEY: '${plaintext}'\n`,
      `DEEPSEEK_API_KEY: ${plaintext}\n`,
    ]) {
      const first = sanitizeCredentialsText(text)
      expect(first.changed).toBe(true)
      expect(first.key).toBe(plaintext)
      expect(first.text).not.toContain(plaintext)
      const second = sanitizeCredentialsText(first.text)
      expect(second.changed).toBe(false)
      expect(second.key).toBeUndefined()
      expect(second.text).toBe(first.text)
      // Fixed point: repeated subscribe-driven checks never loop.
      expect(sanitizeCredentialsText(second.text).text).toBe(first.text)
    }
  })

  it('sanitizes every plaintext entry under refs, not only DEEPSEEK_API_KEY', () => {
    const text = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-deep\n  OTHER_TOKEN: test-key-other\nrefsExtra: keep\n'
    const result = sanitizeCredentialsText(text)
    expect(result.changed).toBe(true)
    expect(result.key).toBe('test-key-deep')
    expect(result.text).toContain(`DEEPSEEK_API_KEY: "${VAULT_SENTINEL}"`)
    expect(result.text).toContain('OTHER_TOKEN: "__DSH_VAULT_REF__OTHER_TOKEN__"')
    expect(result.text).not.toContain('test-key-other')
    expect(result.text).toContain('refsExtra: keep')
  })

  it('clears the vault when DEEPSEEK_API_KEY is removed or emptied, while preserving it on unrelated boot writes', async () => {
    await setByokApiKey(undefined)
    expect((await getVaultSnapshot()).byokApiKey).toBeUndefined()

    // A fresh-boot records-only write (no DEEPSEEK line seen yet) must not erase a persisted vault key.
    await setByokApiKey('test-key-persisted')
    const state: CredentialScrubState = { sawDeepSeek: false, scrubbing: false }
    const bootWrite = scrubCredentialsText('version: 1\nrecords:\n  client-connection/a:\n    kind: grant\nrefs:\n', state)
    expect(bootWrite.clearVault).toBe(false)
    expect((await getVaultSnapshot()).byokApiKey).toBe('test-key-persisted')

    // Applying a plaintext key extracts it and marks the live document as key-bearing.
    const applied = scrubCredentialsText('version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-live\n', state)
    expect(applied.changed).toBe(true)
    expect(applied.key).toBe('test-key-live')
    expect(state.sawDeepSeek).toBe(true)
    await setByokApiKey(applied.key)
    expect((await getVaultSnapshot()).byokApiKey).toBe('test-key-live')

    // The sanitized sentinel rewrite is idempotent and never clears the vault.
    const rewritten = scrubCredentialsText(applied.text, state)
    expect(rewritten.changed).toBe(false)
    expect(rewritten.clearVault).toBe(false)
    expect((await getVaultSnapshot()).byokApiKey).toBe('test-key-live')

    // Removing the key entry clears the vault.
    const removed = scrubCredentialsText('version: 1\nrefs:\n', state)
    expect(removed.clearVault).toBe(true)
    await setByokApiKey(undefined)
    expect((await getVaultSnapshot()).byokApiKey).toBeUndefined()

    // Emptying the key value also clears the vault.
    state.sawDeepSeek = false
    const appliedAgain = scrubCredentialsText('version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-again\n', state)
    await setByokApiKey(appliedAgain.key)
    expect((await getVaultSnapshot()).byokApiKey).toBe('test-key-again')
    const emptied = scrubCredentialsText('version: 1\nrefs:\n  DEEPSEEK_API_KEY: ""\n', state)
    expect(emptied.clearVault).toBe(true)
    await setByokApiKey(undefined)
    expect((await getVaultSnapshot()).byokApiKey).toBeUndefined()
  })
})

describe('worker fetch interceptor guards', () => {
  const origin = 'https://app.example'
  const realGlobalFetch = globalThis.fetch
  const imagePath = `/vfs/${VFS_INTEGRITY.imageFile}`
  const imageBytes = new Uint8Array(readFileSync(resolve(process.cwd(), 'public', 'vfs', VFS_INTEGRITY.imageFile)))
  const noQuota = { getToken: async () => 'dsh_anon_test', invalidate: async () => {} }

  afterEach(() => {
    globalThis.fetch = realGlobalFetch
  })

  it('fails closed on tampered VFS bytes, unknown files, and percent-encoded paths', async () => {
    const tampered = imageBytes.slice()
    tampered[0] = (tampered[0] as number) ^ 0xff
    const realFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('tamper=1')) return new Response(tampered, { status: 200 })
      return new Response(imageBytes, { status: 200 })
    }
    installFetchInterceptor({
      origin, realFetch, quotaClient: noQuota, getByok: async () => undefined, notify: () => {},
    })

    const valid = await globalThis.fetch(`${origin}${imagePath}`)
    expect(valid.status).toBe(200)
    expect((await valid.arrayBuffer()).byteLength).toBe(imageBytes.byteLength)

    await expect(globalThis.fetch(`${origin}${imagePath}?tamper=1`)).rejects.toThrow('VFS integrity check failed')
    await expect(globalThis.fetch(`${origin}/vfs/other.tar.gz`)).rejects.toThrow('VFS integrity check failed')
    await expect(globalThis.fetch(`${origin}/vfs/lazy%2Fabc.tar.gz`)).rejects.toThrow('VFS integrity check failed')
    await expect(verifyVfsResponse('/vfs/../secret', new Uint8Array([1]))).rejects.toThrow('VFS integrity check failed')
    expect(() => expectedVfsSha256('/vfs/toString')).toThrow('VFS integrity check failed')
    expect(() => expectedVfsSha256('/vfs/constructor')).toThrow('VFS integrity check failed')
  })

  it('verifies /wasm strictly fail-closed through the interceptor and guards', async () => {
    const wasmPath = `/wasm/${WASM_INTEGRITY.sqliteFile}`
    const validBytes = new Uint8Array(readFileSync(resolve(process.cwd(), 'public', 'wasm', WASM_INTEGRITY.sqliteFile)))
    const tampered = validBytes.slice()
    tampered[0] = (tampered[0] as number) ^ 0xff
    const realFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('tamper=1')) return new Response(tampered, { status: 200 })
      return new Response(validBytes, { status: 200 })
    }
    installFetchInterceptor({
      origin, realFetch, quotaClient: noQuota, getByok: async () => undefined, notify: () => {},
    })

    await expect(verifyWasmResponse(wasmPath, validBytes)).resolves.toBeUndefined()
    const valid = await globalThis.fetch(`${origin}${wasmPath}`)
    expect(valid.status).toBe(200)
    expect((await valid.arrayBuffer()).byteLength).toBe(validBytes.byteLength)

    await expect(globalThis.fetch(`${origin}${wasmPath}?tamper=1`)).rejects.toThrow('WASM integrity check failed')
    await expect(globalThis.fetch(`${origin}/wasm/other.wasm`)).rejects.toThrow('WASM integrity check failed')
    await expect(globalThis.fetch(`${origin}/wasm/sqlite3%2ewasm`)).rejects.toThrow('WASM integrity check failed')
    await expect(verifyWasmResponse('/wasm/sqlite3%2ewasm', validBytes)).rejects.toThrow('WASM integrity check failed')
    await expect(verifyWasmResponse(wasmPath, tampered)).rejects.toThrow('WASM integrity check failed')

    for (const badPath of [
      '/wasm/other.wasm',
      '/wasm/sqlite3%2ewasm',
      `/wasm/../wasm/${WASM_INTEGRITY.sqliteFile}`,
      `/wasm//${WASM_INTEGRITY.sqliteFile}`,
      '/wasm/toString',
      '/wasm/constructor',
    ]) {
      expect(() => expectedWasmSha256(badPath)).toThrow('WASM integrity check failed')
    }
  })

  it('refuses to inject a BYOK key into unauthorized external origins', async () => {
    const calls: Array<{ url: string; headers: Headers }> = []
    const realFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) })
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const extra = parseByokAllowedOrigins('https://custom.deepseek.example')
    installFetchInterceptor({
      origin, realFetch, quotaClient: noQuota, getByok: async () => 'test-key-vault-secret', notify: () => {}, extraByokOrigins: extra,
    })

    await expect(globalThis.fetch('https://evil.example/anthropic/messages', {
      method: 'POST', headers: { 'x-api-key': VAULT_SENTINEL }, body: '{}',
    })).rejects.toThrow(/not allowed/i)
    expect(calls).toHaveLength(0)

    await globalThis.fetch('https://api.deepseek.com/anthropic/messages', {
      method: 'POST', headers: { authorization: `Bearer ${VAULT_SENTINEL}` }, body: '{}',
    })
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer test-key-vault-secret')

    await globalThis.fetch('https://custom.deepseek.example/anthropic/messages', {
      method: 'POST', headers: { 'x-api-key': VAULT_SENTINEL }, body: '{}',
    })
    expect(calls[1]?.headers.get('x-api-key')).toBe('test-key-vault-secret')

    await globalThis.fetch(`${origin}/anthropic/messages`, {
      method: 'POST', headers: { 'x-api-key': VAULT_SENTINEL }, body: '{}',
    })
    expect(calls[2]?.headers.get('x-api-key')).toBe('test-key-vault-secret')
    expect(isByokOriginAllowed('https://evil.example', origin)).toBe(false)
    expect(isByokOriginAllowed('https://api.deepseek.com', origin)).toBe(true)
  })

  it('tracks nested busy scopes with idempotent done releases', () => {
    const changes: boolean[] = []
    const tracker = createBusyTracker(busy => { changes.push(busy) })
    expect(tracker.isBusy()).toBe(false)
    const first = tracker.begin()
    expect(tracker.isBusy()).toBe(true)
    expect(changes).toEqual([true])
    const second = tracker.begin()
    expect(changes).toEqual([true])
    first()
    expect(tracker.isBusy()).toBe(true)
    expect(changes).toEqual([true])
    first()
    expect(tracker.isBusy()).toBe(true)
    second()
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([true, false])
    second()
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([true, false])
  })

  it('keeps busy through the full SSE response body and only releases on end or cancel, never for GET /models or /vfs', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const realFetch: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname
      if (path === '/anthropic/messages') {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { streamController = controller },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (path === '/models') {
        return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not-a-valid-vfs', { status: 200 })
    }
    const changes: boolean[] = []
    const tracker = createBusyTracker(busy => { changes.push(busy) })
    installFetchInterceptor({
      origin,
      realFetch,
      quotaClient: noQuota,
      getByok: async () => 'test-key-busy',
      notify: () => {},
      beginBusy: () => tracker.begin(),
    })

    // GET /models in Branch B never begins a busy scope.
    const models = await globalThis.fetch(`${origin}/models`, {
      method: 'GET', headers: { 'x-api-key': VAULT_SENTINEL },
    })
    expect(models.status).toBe(200)
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([])

    // Static VFS integrity path never begins a busy scope.
    await expect(globalThis.fetch(`${origin}/vfs/not-real.tar.gz`)).rejects.toThrow(/VFS integrity/)
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([])

    const response = await globalThis.fetch(`${origin}/anthropic/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': VAULT_SENTINEL },
      body: '{}',
    })
    expect(response.status).toBe(200)
    expect(tracker.isBusy()).toBe(true)
    expect(changes).toEqual([true])
    expect(streamController).toBeDefined()
    streamController!.enqueue(new TextEncoder().encode('data: one\n\n'))
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('one')
    expect(tracker.isBusy()).toBe(true)
    streamController!.enqueue(new TextEncoder().encode('data: two\n\n'))
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('two')
    expect(tracker.isBusy()).toBe(true)
    streamController!.close()
    expect((await reader.read()).done).toBe(true)
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([true, false])

    // Cancel also releases immediately.
    const cancelled = await globalThis.fetch(`${origin}/anthropic/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': VAULT_SENTINEL },
      body: '{}',
    })
    expect(tracker.isBusy()).toBe(true)
    await (cancelled.body as ReadableStream<Uint8Array>).cancel()
    expect(tracker.isBusy()).toBe(false)
    expect(changes).toEqual([true, false, true, false])
  })

  it('does not raise the quota banner for concurrency 429s without the daily-budget header, and restores on success', async () => {
    let mode: 'concurrency' | 'budget' | 'ok' = 'concurrency'
    const realFetch: typeof fetch = async () => {
      if (mode === 'concurrency') {
        return new Response(JSON.stringify({ type: 'error', error: { code: 'concurrency_limit', message: 'busy' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'X-DSH-Proxy-Mode': 'anon-free', 'retry-after': '1' },
        })
      }
      if (mode === 'budget') {
        return new Response(JSON.stringify({ type: 'error', error: { code: 'daily_budget_exhausted', message: 'no budget' } }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'X-DSH-Proxy-Mode': 'anon-free',
            'X-DSH-Daily-Budget-Exhausted': '1',
          },
        })
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const frames: unknown[] = []
    installFetchInterceptor({
      origin, realFetch, quotaClient: noQuota, getByok: async () => undefined, notify: frame => { frames.push(frame) },
    })
    const request = () => globalThis.fetch(`${origin}/anthropic/messages`, {
      method: 'POST', headers: { 'x-api-key': ANON_SENTINEL }, body: '{}',
    })

    await request()
    expect(frames).toEqual([])
    expect(shouldNotifyQuotaExhausted(new Headers({ 'X-DSH-Proxy-Mode': 'anon-free' }))).toBe(false)

    mode = 'budget'
    await request()
    expect(frames).toEqual([{ t: 'dsh-web:quota-exhausted', message: 'no budget' }])

    mode = 'ok'
    await request()
    expect(frames).toEqual([
      { t: 'dsh-web:quota-exhausted', message: 'no budget' },
      { t: 'dsh-web:quota-restored' },
    ])
  })
})

describe('worker os.homedir override', () => {
  it('returns /dsh/workspace for named and default homedir while preserving the rest of node:os', () => {
    expect(BROWSER_HOME).toBe('/dsh/workspace')
    expect(BROWSER_DSH_HOME).toBe('/dsh/home')
    expect(BROWSER_DSH_AGENTS_HOME).toBe('/dsh/home/.agents')
    const table = createBrowserStaticModules()
    for (const key of ['os', 'node:os']) {
      const factory = table[key]
      expect(factory).toBeTypeOf('function')
      const os = factory?.() as Record<string, unknown> & { default: Record<string, unknown> }
      expect((os.homedir as () => string)()).toBe('/dsh/workspace')
      expect((os.default.homedir as () => string)()).toBe('/dsh/workspace')
      expect(os.__esModule).toBe(true)
      expect(os.constants).toBeDefined()
      expect(os.default.constants).toBeDefined()
      expect(typeof os.platform).toBe('function')
      expect(typeof os.tmpdir).toBe('function')
    }
  })
})

function fakeAnchor(): BridgeAnchor {
  const attributes = new Map<string, string>()
  return {
    href: '',
    style: {},
    hasAttribute: name => attributes.has(name),
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => { attributes.set(name, value) },
    click() {},
    remove() {},
  }
}

describe('tunnel bridge', () => {
  const origin = 'https://app.example'

  it('routes every same-origin /api/* fetch through tunnel.fetch and leaves gateway, boundary, and cross-origin paths native', async () => {
    expect(TUNNEL_API_PREFIX).toBe('/api/')
    const tunnelCalls: Array<{ url: string; init: RequestInit | undefined }> = []
    const tunnel = {
      fetch: async (input: URL | string, init?: RequestInit) => {
        tunnelCalls.push({ url: String(input), init })
        return new Response('tunnel-ok')
      },
    }
    const nativeCalls: string[] = []
    const win: BridgeWindow = {
      location: { href: `${origin}/session`, origin },
      fetch: async (input) => {
        nativeCalls.push(String(input))
        return new Response('native-ok')
      },
    }
    const proto = fakeAnchor()
    const doc: BridgeDocument = { createElement: () => proto, body: null }
    installTunnelBridge(tunnel, {
      window: win, document: doc, anchorPrototype: proto,
      urlApi: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
      schedule: () => 0,
    })

    await win.fetch('api/session.export?sessionId=s1&includeDescendants=true', { method: 'HEAD' })
    await win.fetch(new URL('/api/session.markdown?sessionId=s1', origin), { headers: { accept: 'text/markdown' } })
    const request = new Request(`${origin}/api/session.export?sessionId=req`, { method: 'HEAD', headers: { 'x-test': '1' } })
    await win.fetch(request)

    const futureController = new AbortController()
    await win.fetch('/api/future.action?x=1', {
      method: 'POST', headers: { 'x-test': 'future' }, body: '{"a":1}', signal: futureController.signal,
    })
    await win.fetch('api/future.action?x=2', {
      method: 'PUT', headers: { accept: 'application/json' }, body: '{"b":2}',
    })
    await win.fetch('/app/api/future.action?x=3', {
      method: 'PATCH', headers: { 'x-app': '3' }, body: '{"c":3}',
    })
    await win.fetch('/api/session.export.more', { method: 'GET' })

    expect(tunnelCalls.map(call => call.url)).toEqual([
      `${origin}/api/session.export?sessionId=s1&includeDescendants=true`,
      `${origin}/api/session.markdown?sessionId=s1`,
      `${origin}/api/session.export?sessionId=req`,
      `${origin}/api/future.action?x=1`,
      `${origin}/api/future.action?x=2`,
      `${origin}/api/future.action?x=3`,
      `${origin}/api/session.export.more`,
    ])
    expect(tunnelCalls[0]?.init?.method).toBe('HEAD')
    expect(tunnelCalls[2]?.init?.method).toBe('HEAD')
    expect(new Headers(tunnelCalls[2]?.init?.headers).get('x-test')).toBe('1')
    expect(tunnelCalls[2]?.init?.signal).toBe(request.signal)
    expect(tunnelCalls[3]?.init?.method).toBe('POST')
    expect(new Headers(tunnelCalls[3]?.init?.headers).get('x-test')).toBe('future')
    expect(tunnelCalls[3]?.init?.body).toBe('{"a":1}')
    expect(tunnelCalls[3]?.init?.signal).toBe(futureController.signal)
    expect(tunnelCalls[4]?.init?.method).toBe('PUT')
    expect(new Headers(tunnelCalls[4]?.init?.headers).get('accept')).toBe('application/json')
    expect(tunnelCalls[4]?.init?.body).toBe('{"b":2}')
    expect(tunnelCalls[5]?.init?.method).toBe('PATCH')
    expect(new Headers(tunnelCalls[5]?.init?.headers).get('x-app')).toBe('3')
    expect(tunnelCalls[5]?.init?.body).toBe('{"c":3}')
    expect(tunnelCalls[6]?.init?.method).toBe('GET')
    expect(nativeCalls).toEqual([])

    const passthrough = [
      'https://evil.example/api/session.export?sessionId=s1',
      'https://evil.example/api/future.action',
      '/_quota/challenge',
      '/models',
      '/anthropic/messages',
      '/v1/tools/search',
      '/_skill/tree?owner=octo&repo=repo',
      '/mcp/oauth/callback/id',
      '/api',
      '/api/',
      '/app/api/',
      '/api-other/foo',
    ]
    for (const input of passthrough) await win.fetch(input)
    expect(tunnelCalls).toHaveLength(7)
    expect(nativeCalls).toEqual(passthrough)
    expect(tunnelApiTarget('https://evil.example/api/session.export', `${origin}/`, origin)).toBeUndefined()
    expect(tunnelApiTarget('https://evil.example/api/future.action', `${origin}/`, origin)).toBeUndefined()
    expect(tunnelApiTarget('/api/', `${origin}/`, origin)).toBeUndefined()
    expect(tunnelApiTarget('/app/api/', `${origin}/app/`, origin)).toBeUndefined()
    expect(tunnelApiTarget('/api-other/foo', `${origin}/`, origin)).toBeUndefined()
    expect(tunnelApiTarget('/api/future.action?ok=1', `${origin}/app/`, origin)?.href)
      .toBe(`${origin}/api/future.action?ok=1`)
  })

  it('turns <a download href="api/session.export..."> clicks into a blob download and logs failures', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    let failNext = false
    const tunnelCalls: Array<{ url: string; init: RequestInit | undefined }> = []
    const tunnel = {
      fetch: async (input: URL | string, init?: RequestInit) => {
        tunnelCalls.push({ url: String(input), init })
        if (failNext) return new Response('nope', { status: 500 })
        return new Response(new Blob([zipBytes]), { status: 200, headers: { 'content-type': 'application/zip' } })
      },
    }
    const nativeClicks: BridgeAnchor[] = []
    const created: BridgeAnchor[] = []
    const proto = fakeAnchor()
    proto.click = function nativeClick(this: BridgeAnchor) { nativeClicks.push(this) }
    const doc: BridgeDocument = {
      createElement: () => {
        const anchor = fakeAnchor()
        created.push(anchor)
        return anchor
      },
      body: { appendChild: () => {} },
    }
    const win: BridgeWindow = {
      location: { href: `${origin}/`, origin },
      fetch: async () => new Response('native'),
    }
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let scheduled: (() => void) | undefined
    let scheduledDelay = 0
    installTunnelBridge(tunnel, {
      window: win, document: doc, anchorPrototype: proto,
      urlApi: {
        createObjectURL: () => { createdUrls.push('blob:session-export'); return 'blob:session-export' },
        revokeObjectURL: url => { revokedUrls.push(url) },
      },
      schedule: (callback, delayMs) => { scheduled = callback; scheduledDelay = delayMs; return 0 },
    })
    const wrappedClick = proto.click

    const downloadAnchor = fakeAnchor()
    downloadAnchor.href = 'api/session.export?sessionId=s1&includeDescendants=true'
    downloadAnchor.setAttribute('download', 'dsh-session-s1.zip')
    wrappedClick.call(downloadAnchor)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(tunnelCalls).toHaveLength(1)
    expect(tunnelCalls[0]?.url).toBe(`${origin}/api/session.export?sessionId=s1&includeDescendants=true`)
    expect(tunnelCalls[0]?.init?.method).toBe('GET')
    expect(createdUrls).toEqual(['blob:session-export'])
    expect(created).toHaveLength(1)
    expect(nativeClicks).toHaveLength(1)
    const temp = nativeClicks[0] as BridgeAnchor
    expect(temp).not.toBe(downloadAnchor)
    expect(temp.href).toBe('blob:session-export')
    expect(temp.getAttribute('download')).toBe('dsh-session-s1.zip')
    expect(scheduledDelay).toBe(60_000)
    scheduled?.()
    expect(revokedUrls).toEqual(['blob:session-export'])

    // Non-export and cross-origin download anchors fall through to the native click.
    const other = fakeAnchor()
    other.href = '/foo'
    other.setAttribute('download', 'x.zip')
    wrappedClick.call(other)
    const cross = fakeAnchor()
    cross.href = 'https://evil.example/api/session.export?sessionId=s1'
    cross.setAttribute('download', 'x.zip')
    wrappedClick.call(cross)
    expect(nativeClicks.slice(1)).toEqual([other, cross])
    expect(tunnelCalls).toHaveLength(1)

    // Failure path is reported via console.error and produces no download.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    failNext = true
    wrappedClick.call(downloadAnchor)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('session export failed'))
    expect(nativeClicks).toHaveLength(3)
    errorSpy.mockRestore()
  })

  it('routes presentation and changes API paths through tunnel.fetch with request init preserved', async () => {
    const tunnelCalls: Array<{ url: string; init: RequestInit | undefined }> = []
    const tunnel = {
      fetch: async (input: URL | string, init?: RequestInit) => {
        tunnelCalls.push({ url: String(input), init })
        return new Response('tunnel-ok')
      },
    }
    const nativeCalls: string[] = []
    const win: BridgeWindow = {
      location: { href: `${origin}/app`, origin },
      fetch: async (input) => {
        nativeCalls.push(String(input))
        return new Response('native-ok')
      },
    }
    const proto = fakeAnchor()
    const doc: BridgeDocument = { createElement: () => proto, body: null }
    installTunnelBridge(tunnel, {
      window: win, document: doc, anchorPrototype: proto,
      urlApi: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
      schedule: () => 0,
    })
    expect(TUNNEL_API_PREFIX).toBe('/api/')

    const controller = new AbortController()
    await win.fetch('/api/present.host', { headers: { 'x-test': '1' }, signal: controller.signal })
    await win.fetch('/api/present.open?sessionId=s1', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sessionId":"s1"}',
    })
    await win.fetch('/api/changes.summary?sessionId=s1', {
      method: 'POST', headers: { accept: 'application/json' }, body: '{}',
    })
    await win.fetch('/api/changes.diff?sessionId=s1', { method: 'GET' })
    await win.fetch('/api/changes.open?sessionId=s1', { method: 'POST', body: '{}' })
    const request = new Request(`${origin}/api/changes.diff?sessionId=req`, {
      method: 'POST', headers: { 'x-req': 'yes' },
    })
    await win.fetch(request)

    expect(tunnelCalls.map(call => call.url)).toEqual([
      `${origin}/api/present.host`,
      `${origin}/api/present.open?sessionId=s1`,
      `${origin}/api/changes.summary?sessionId=s1`,
      `${origin}/api/changes.diff?sessionId=s1`,
      `${origin}/api/changes.open?sessionId=s1`,
      `${origin}/api/changes.diff?sessionId=req`,
    ])
    expect(tunnelCalls[0]?.init?.signal).toBe(controller.signal)
    expect(new Headers(tunnelCalls[0]?.init?.headers).get('x-test')).toBe('1')
    expect(tunnelCalls[1]?.init?.method).toBe('POST')
    expect(tunnelCalls[1]?.init?.body).toBe('{"sessionId":"s1"}')
    expect(tunnelCalls[2]?.init?.method).toBe('POST')
    expect(tunnelCalls[3]?.init?.method).toBe('GET')
    expect(tunnelCalls[4]?.init?.method).toBe('POST')
    expect(tunnelCalls[5]?.init?.method).toBe('POST')
    expect(new Headers(tunnelCalls[5]?.init?.headers).get('x-req')).toBe('yes')
    expect(tunnelCalls[5]?.init?.signal).toBe(request.signal)
    expect(nativeCalls).toEqual([])
  })

  it('normalizes /app/ trailing-slash paths for fetch, download anchors, and the local desktop probe', async () => {
    expect(normalizeBridgePathname('/app/api/present.host')).toBe('/api/present.host')
    expect(normalizeBridgePathname('/app/open-in-app/apps')).toBe('/open-in-app/apps')
    expect(normalizeBridgePathname('/api/present.host')).toBe('/api/present.host')
    expect(normalizeBridgePathname('/app/other')).toBe('/app/other')
    expect(tunnelApiTarget('api/present.host', `${origin}/app/`, origin)?.href).toBe(`${origin}/api/present.host`)

    const tunnelCalls: Array<{ url: string; init: RequestInit | undefined }> = []
    const tunnel = {
      fetch: async (input: URL | string, init?: RequestInit) => {
        tunnelCalls.push({ url: String(input), init })
        return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 })
      },
    }
    const nativeCalls: string[] = []
    const nativeClicks: BridgeAnchor[] = []
    const proto = fakeAnchor()
    proto.click = function nativeClick(this: BridgeAnchor) { nativeClicks.push(this) }
    const created: BridgeAnchor[] = []
    const doc: BridgeDocument = {
      createElement: () => {
        const anchor = fakeAnchor()
        created.push(anchor)
        return anchor
      },
      body: { appendChild: () => {} },
    }
    const win: BridgeWindow = {
      location: { href: `${origin}/app/`, origin },
      fetch: async (input) => {
        nativeCalls.push(String(input))
        return new Response('native-ok')
      },
    }
    installTunnelBridge(tunnel, {
      window: win, document: doc, anchorPrototype: proto,
      urlApi: { createObjectURL: () => 'blob:download', revokeObjectURL: () => {} },
      schedule: () => 0,
    })
    const wrappedClick = proto.click

    const apps = await win.fetch('open-in-app/apps')
    expect(apps.status).toBe(200)
    expect(apps.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(apps.headers.get('cache-control')).toBe('no-store')
    expect(await apps.json()).toEqual({ apps: [] })
    expect(tunnelCalls).toHaveLength(0)
    expect(nativeCalls).toEqual([])

    await win.fetch('api/present.host')
    await win.fetch('api/session.export?sessionId=s1')
    expect(tunnelCalls.map(call => call.url)).toEqual([
      `${origin}/api/present.host`,
      `${origin}/api/session.export?sessionId=s1`,
    ])
    expect(nativeCalls).toEqual([])

    const downloadAnchor = fakeAnchor()
    downloadAnchor.href = 'api/session.export?sessionId=anchor&x=1'
    downloadAnchor.setAttribute('download', 'session.zip')
    wrappedClick.call(downloadAnchor)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(tunnelCalls).toHaveLength(3)
    expect(tunnelCalls[2]?.url).toBe(`${origin}/api/session.export?sessionId=anchor&x=1`)
    expect(tunnelCalls[2]?.init?.method).toBe('GET')
    expect(created).toHaveLength(1)
    expect(nativeClicks).toHaveLength(1)
    expect(nativeClicks[0]).not.toBe(downloadAnchor)
  })

  it('serves local empty apps only for same-origin GET and passes other probes or cross-origin APIs through', async () => {
    const tunnelCalls: string[] = []
    const tunnel = {
      fetch: async (input: URL | string) => {
        tunnelCalls.push(String(input))
        return new Response('tunnel-ok')
      },
    }
    const nativeCalls: Array<{ url: string; method: string }> = []
    const win: BridgeWindow = {
      location: { href: `${origin}/app/`, origin },
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const method = (init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase()
        nativeCalls.push({ url, method })
        return new Response('native-ok')
      },
    }
    const proto = fakeAnchor()
    const doc: BridgeDocument = { createElement: () => proto, body: null }
    installTunnelBridge(tunnel, {
      window: win, document: doc, anchorPrototype: proto,
      urlApi: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
      schedule: () => 0,
    })

    for (const result of [
      await win.fetch('/open-in-app/apps'),
      await win.fetch('/app/open-in-app/apps', { method: 'get' }),
      await win.fetch(new Request(`${origin}/open-in-app/apps`)),
    ]) {
      expect(result.status).toBe(200)
      expect(result.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(await result.json()).toEqual({ apps: [] })
    }
    expect(tunnelCalls).toEqual([])
    expect(nativeCalls).toEqual([])

    await win.fetch('/open-in-app/apps', { method: 'POST', body: '{}' })
    await win.fetch(new Request(`${origin}/open-in-app/apps`, { method: 'POST' }))
    await win.fetch('https://evil.example/open-in-app/apps')
    await win.fetch('/open-in-app/apps-extra')
    await win.fetch('https://evil.example/api/present.host')
    expect(tunnelCalls).toEqual([])
    expect(nativeCalls).toEqual([
      { url: '/open-in-app/apps', method: 'POST' },
      { url: `${origin}/open-in-app/apps`, method: 'POST' },
      { url: 'https://evil.example/open-in-app/apps', method: 'GET' },
      { url: '/open-in-app/apps-extra', method: 'GET' },
      { url: 'https://evil.example/api/present.host', method: 'GET' },
    ])

    expect(await (await win.fetch('/api/present.host')).text()).toBe('tunnel-ok')
    expect(tunnelCalls).toEqual([`${origin}/api/present.host`])
  })
})
