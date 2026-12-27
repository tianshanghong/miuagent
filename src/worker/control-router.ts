/**
 * Absolute isolation for page->Host Worker `dsh-web:*` control frames. Once a
 * frame is recognized as a dsh-web control frame it is always consumed here and
 * can never fall through into the upstream Worker tunnel's `handleMessage` or
 * the pre-host pending queue.
 */
import { isDshWebControlFrame, type PageToWorkerFrame } from '../shared/protocol.ts'
import { isMcpBridgeFrame } from './fetch-interceptor.ts'

export type LocalMountSeedFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:local-mount-seed' }>
export type LocalMountSyncFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:local-mount-sync' }>
export type PyodideResultFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-result' }>
export type PyodideRequestWheelsFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>
export type PdfResultFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:pdf-result' }>
export type BackupImportFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:backup-import' }>
export type SkillExistsFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:skill-exists' }>
export type SkillInstallFrame = Extract<PageToWorkerFrame, { t: 'dsh-web:skill-install' }>

export interface WorkerControlHandlers {
  onFlush?: () => void
  onMcpBridgeReady?: (ready: boolean, extension: boolean) => void
  onMcpBridgeFrame?: (frame: unknown) => boolean | void
  onLocalMountSeed?: (frame: LocalMountSeedFrame) => void
  onLocalMountSync?: (frame: LocalMountSyncFrame) => void
  onPyodideRequestAssets?: () => void
  onPyodideRequestWheels?: (frame: PyodideRequestWheelsFrame) => void
  onPyodideResult?: (frame: PyodideResultFrame) => void
  onPdfResult?: (frame: PdfResultFrame) => void
  onBackupExport?: (reqId: number) => void
  onBackupImport?: (frame: BackupImportFrame) => void
  onSkillExists?: (frame: SkillExistsFrame) => void
  onSkillInstall?: (frame: SkillInstallFrame) => void
}

/** Consume one dsh-web control frame; return false only for non-dsh-web frames. */
export function dispatchWorkerControlFrame(data: unknown, handlers: WorkerControlHandlers): boolean {
  if (!isDshWebControlFrame(data)) return false
  const frame = data as Record<string, unknown> & { t: string }
  switch (frame.t) {
    case 'dsh-web:flush':
      handlers.onFlush?.()
      return true
    case 'dsh-web:mcp-bridge-ready':
      handlers.onMcpBridgeReady?.(frame.ready !== false, frame.extension === true)
      return true
    case 'dsh-web:local-mount-seed':
      handlers.onLocalMountSeed?.(frame as unknown as LocalMountSeedFrame)
      return true
    case 'dsh-web:local-mount-sync':
      handlers.onLocalMountSync?.(frame as unknown as LocalMountSyncFrame)
      return true
    case 'dsh-web:pyodide-request-assets':
      handlers.onPyodideRequestAssets?.()
      return true
    case 'dsh-web:pyodide-request-wheels':
      handlers.onPyodideRequestWheels?.(frame as unknown as PyodideRequestWheelsFrame)
      return true
    case 'dsh-web:pyodide-result':
      handlers.onPyodideResult?.(frame as unknown as PyodideResultFrame)
      return true
    case 'dsh-web:pdf-result':
      handlers.onPdfResult?.(frame as unknown as PdfResultFrame)
      return true
    case 'dsh-web:backup-export':
      handlers.onBackupExport?.(typeof frame.reqId === 'number' ? frame.reqId : -1)
      return true
    case 'dsh-web:backup-import':
      handlers.onBackupImport?.(frame as unknown as BackupImportFrame)
      return true
    case 'dsh-web:skill-exists':
      handlers.onSkillExists?.(frame as unknown as SkillExistsFrame)
      return true
    case 'dsh-web:skill-install':
      handlers.onSkillInstall?.(frame as unknown as SkillInstallFrame)
      return true
    default:
      if (isMcpBridgeFrame(data)) {
        handlers.onMcpBridgeFrame?.(data)
        return true
      }
      // Unknown/future dsh-web controls are swallowed silently.
      return true
  }
}
