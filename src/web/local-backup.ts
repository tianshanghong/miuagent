/**
 * Main-thread client for local full backup export/restore: routes reqId-tagged
 * Worker control frames, triggers a blob download, and reloads only after a
 * successful restore.
 */
import type { PageToWorkerFrame, WorkerToPageFrame } from '../shared/protocol.ts'
import type { BridgeAnchor, BridgeDocument, ObjectUrlApi } from './tunnel-bridge.ts'

export interface LocalBackupBridge {
  exportBackup(): Promise<{ readonly filename: string; readonly byteLength: number }>
  importBackup(file: File): Promise<{ readonly fileCount: number; readonly dirCount: number }>
  isEphemeral(): boolean
}

export interface LocalBackupClientDeps {
  readonly postToWorker: (frame: PageToWorkerFrame, transfer?: Transferable[]) => void
  readonly downloadBlob?: (blob: Blob, filename: string) => void
  readonly reload?: () => void
  readonly now?: () => Date
  readonly maxCompressedBytes?: number
  readonly urlApi?: ObjectUrlApi
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  readonly document?: BridgeDocument
}

interface PendingRequest {
  readonly kind: 'export' | 'import'
  readonly resolve: (frame: WorkerToPageFrame) => void
  readonly reject: (error: Error) => void
}

const DEFAULT_MAX_COMPRESSED_BYTES = 128 * 1024 * 1024

function timestampFor(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return [
    String(date.getFullYear()),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class LocalBackupClient implements LocalBackupBridge {
  private readonly postToWorker: LocalBackupClientDeps['postToWorker']
  private readonly download: LocalBackupClientDeps['downloadBlob']
  private readonly reloadPage: () => void
  private readonly now: () => Date
  private readonly maxCompressedBytes: number
  private readonly urlApi: ObjectUrlApi
  private readonly schedule: (callback: () => void, delayMs: number) => unknown
  private readonly documentApi: BridgeDocument | undefined
  private readonly pending = new Map<number, PendingRequest>()
  private reqSeq = 0
  private inFlight = false
  private ephemeral = false

  constructor(deps: LocalBackupClientDeps) {
    this.postToWorker = deps.postToWorker
    this.download = deps.downloadBlob
    this.reloadPage = deps.reload ?? (() => { window.location.reload() })
    this.now = deps.now ?? (() => new Date())
    this.maxCompressedBytes = deps.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES
    this.urlApi = deps.urlApi ?? {
      createObjectURL: blob => URL.createObjectURL(blob),
      revokeObjectURL: url => { URL.revokeObjectURL(url) },
    }
    this.schedule = deps.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.documentApi = deps.document ?? (typeof document !== 'undefined' ? document as unknown as BridgeDocument : undefined)
  }

  markEphemeral(): void {
    this.ephemeral = true
  }

  isEphemeral(): boolean {
    return this.ephemeral
  }

  handleWorkerFrame(frame: WorkerToPageFrame): boolean {
    if (frame.t !== 'dsh-web:backup-export-result' && frame.t !== 'dsh-web:backup-import-result') return false
    const kind = frame.t === 'dsh-web:backup-export-result' ? 'export' : 'import'
    const pending = this.pending.get(frame.reqId)
    if (pending === undefined || pending.kind !== kind) return false
    this.pending.delete(frame.reqId)
    pending.resolve(frame)
    return true
  }

  private startRequest(
    kind: 'export' | 'import',
    send: (reqId: number, resolve: (frame: WorkerToPageFrame) => void, reject: (error: Error) => void) => void,
  ): Promise<WorkerToPageFrame> {
    if (this.inFlight) return Promise.reject(new Error('Another backup operation is already in progress'))
    this.inFlight = true
    const reqId = ++this.reqSeq
    const promise = new Promise<WorkerToPageFrame>((resolve, reject) => {
      this.pending.set(reqId, { kind, resolve, reject })
      try {
        send(reqId, resolve, reject)
      } catch (error) {
        this.pending.delete(reqId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    return promise.finally(() => {
      this.pending.delete(reqId)
      this.inFlight = false
    })
  }

  async exportBackup(): Promise<{ readonly filename: string; readonly byteLength: number }> {
    const frame = await this.startRequest('export', (reqId) => {
      this.postToWorker({ t: 'dsh-web:backup-export', reqId })
    })
    if (frame.t !== 'dsh-web:backup-export-result') throw new Error('Unexpected backup export response')
    if (!frame.ok || !(frame.bytes instanceof ArrayBuffer)) {
      throw new Error(frame.error ?? 'Backup export failed')
    }
    const blob = new Blob([frame.bytes], { type: 'application/gzip' })
    const filename = `miuagent-backup-${timestampFor(this.now())}.tar.gz`
    this.triggerDownload(blob, filename)
    return { filename, byteLength: frame.bytes.byteLength }
  }

  async importBackup(file: File): Promise<{ readonly fileCount: number; readonly dirCount: number }> {
    if (this.inFlight) throw new Error('Another backup operation is already in progress')
    if (this.ephemeral) throw new Error('Restore is unavailable in private/ephemeral mode.')
    if (file.size === 0) throw new Error('Backup file is empty')
    if (file.size > this.maxCompressedBytes) throw new Error('Backup exceeds maximum compressed size')
    // Reserve the single-flight slot before awaiting arrayBuffer().
    this.inFlight = true
    let buffer: ArrayBuffer
    try {
      buffer = await file.arrayBuffer()
    } catch (error) {
      this.inFlight = false
      throw new Error(`Failed to read backup file: ${errorMessage(error)}`)
    }
    const reqId = ++this.reqSeq
    const promise = new Promise<WorkerToPageFrame>((resolve, reject) => {
      this.pending.set(reqId, { kind: 'import', resolve, reject })
      try {
        this.postToWorker({ t: 'dsh-web:backup-import', reqId, bytes: buffer }, [buffer])
      } catch (error) {
        this.pending.delete(reqId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    let frame: WorkerToPageFrame
    try {
      frame = await promise
    } finally {
      this.pending.delete(reqId)
      this.inFlight = false
    }
    if (frame.t !== 'dsh-web:backup-import-result') throw new Error('Unexpected backup import response')
    if (!frame.ok) throw new Error(frame.error ?? 'Backup import failed')
    this.reloadPage()
    return { fileCount: frame.fileCount ?? 0, dirCount: frame.dirCount ?? 0 }
  }

  private triggerDownload(blob: Blob, filename: string): void {
    if (this.download !== undefined) {
      this.download(blob, filename)
      return
    }
    const url = this.urlApi.createObjectURL(blob)
    const anchor = this.documentApi?.createElement('a')
    if (anchor === undefined || this.documentApi === undefined) {
      this.urlApi.revokeObjectURL(url)
      throw new Error('Browser download is unavailable')
    }
    const temp: BridgeAnchor = anchor
    temp.href = url
    temp.setAttribute('download', filename)
    temp.style.display = 'none'
    this.documentApi.body?.appendChild(temp)
    try {
      temp.click()
    } finally {
      temp.remove()
    }
    this.schedule(() => { this.urlApi.revokeObjectURL(url) }, 60_000)
  }
}
