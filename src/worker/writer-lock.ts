/** Minimal FIFO Web Lock onboarding for the single OPFS writer Worker. */

export const WRITER_LOCK_NAME = 'dsh-opfs-writer'
export const WRITER_LOCK_CONFLICT_DELAY_MS = 1_200

export interface WriterLockManager {
  request(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<void> | void,
  ): Promise<unknown>
}

export interface AcquireWriterLockOptions {
  readonly lockManager?: WriterLockManager | null
  readonly lockName?: string
  readonly conflictDelayMs?: number
  readonly onAcquired: () => void | Promise<void>
  readonly onConflict?: () => void
  readonly onError?: (error: unknown) => void
}

export function acquireWriterLock(options: AcquireWriterLockOptions): { release(): void } {
  const {
    lockManager,
    lockName = WRITER_LOCK_NAME,
    conflictDelayMs = WRITER_LOCK_CONFLICT_DELAY_MS,
    onAcquired,
    onConflict,
    onError,
  } = options
  if (lockManager === undefined || lockManager === null || typeof lockManager.request !== 'function') {
    try {
      const result = onAcquired()
      if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch((error: unknown) => { onError?.(error) })
      }
    } catch (error) {
      onError?.(error)
    }
    return { release(): void {} }
  }
  let released = false
  let acquired = false
  let releaseHold: (() => void) | undefined
  const waitAbort = new AbortController()
  const timer = setTimeout(() => {
    if (!released && !acquired) onConflict?.()
  }, conflictDelayMs)
  const request = lockManager.request(lockName, { signal: waitAbort.signal }, async () => {
    if (released) return
    acquired = true
    clearTimeout(timer)
    try {
      await onAcquired()
    } catch (error) {
      onError?.(error)
      return
    }
    if (released) return
    await new Promise<void>((resolvePromise) => { releaseHold = resolvePromise })
  })
  void Promise.resolve(request).catch((error: unknown) => {
    clearTimeout(timer)
    if (released) return
    onError?.(error)
  })
  return {
    release(): void {
      if (released) return
      released = true
      clearTimeout(timer)
      if (!acquired) waitAbort.abort()
      releaseHold?.()
      releaseHold = undefined
    },
  }
}
