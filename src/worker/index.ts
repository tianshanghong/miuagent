import '../shared/runtime-polyfills.ts'
/**
 * Dedicated Host Worker: single host role with Web Locks single-writer guard,
 * OPFS hydrate/persist, BYOK vault isolation, VFS integrity verification,
 * quota credential injection, and the dsh worker host. Shell commands run in
 * the separate shell-child-worker entry.
 */
import '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/buffer.ts'
import { createWorkerHost, type WorkerHost } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/worker-host.ts'
import { alsCausality, runAtAsyncContextRoot } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/async_hooks.ts'
import { installAsyncContextHooks } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/polyfill/async-context/async-context-hooks.ts'
import { whenRequestListener } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/http.ts'
import { installTimerGlobals } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/globals/timers.ts'
import { installCryptoGlobals } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/globals/crypto.ts'
import type { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { parseTar, packTar } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/tar.ts'
import { inflateImage } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/image-gzip.ts'
import { ANON_SENTINEL, VAULT_SENTINEL, vaultRefSentinel, type PageToWorkerFrame, type WorkerToPageFrame } from '../shared/protocol.ts'
import { parseByokAllowedOrigins } from './fetch-guard.ts'
import { createBusyTracker, handleMcpBridgeFrame, installFetchInterceptor, type FetchInterceptorHandle } from './fetch-interceptor.ts'
import { dispatchWorkerControlFrame, type WorkerControlHandlers } from './control-router.ts'
import { McpConfigRegistry, PROFILE_PATCH_VFS_PATH } from './mcp-config.ts'
import { installBase64UrlSupport } from './buffer-base64url.ts'
import {
  BROWSER_DSH_AGENTS_HOME, BROWSER_DSH_HOME, BROWSER_HOME, REPLACED_PREFIXES, createBrowserStaticModules,
} from './node-builtins.ts'
import { gzipBytes, isCredentialsPath, openOpfs, snapshotVfsToTarGz, type OpfsPersistence } from './opfs.ts'
import { LocalMountHost } from './local-mount-host.ts'
import { checkSkillExists, installSkillToVfs } from './skill-installer.ts'
import {
  applyPyodideWriteback, buildPyodideSnapshot, createPyodideAssetLoader, installTmpAlias, resolvePyodideGrants,
  sanitizePyodideEnv, type PyodideAssetLoader, type PyodidePolicy, type PyodideVfs,
} from './pyodide-host.ts'
import { QuotaClient } from './quota-client.ts'
import { createChildProcessModule, type PdfExecResult, type PythonExecResult, type RunPdf, type RunPython } from './shell-supervisor.ts'
import { createXtermHostModuleLoader, installBrowserTerminal, type TerminalVfs } from './browser-terminal.ts'
import { createSqliteModuleFactory } from './sqlite-shim.ts'
import {
  deleteCredentialRecord, getByokApiKey, getCredentialRecord, getNamedRefEntry, getNamedRefs,
  getPersistedOAuthOrigins, listCredentialRecords, primeVault, processCredentialWrite, removeNamedRefsNow,
  setByokApiKeyNow, setCredentialRecord, type CredentialScrubState, type NamedRefEntry,
} from './vault.ts'

const HOST_WORKER_BOOTED = Symbol.for('dsh-web.host-worker.booted')
const globalRecord = globalThis as Record<symbol, boolean | undefined>
const hostWorkerShouldBoot = !globalRecord[HOST_WORKER_BOOTED]

if (hostWorkerShouldBoot) {
  globalRecord[HOST_WORKER_BOOTED] = true
  installAsyncContextHooks()
  installTimerGlobals()
  installCryptoGlobals()
  installBase64UrlSupport()
}

const CREDENTIALS_PATH = '/dsh/home/.credentials.yaml'
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const extraByokOrigins = parseByokAllowedOrigins(
  (import.meta.env as Record<string, string | undefined> | undefined)?.VITE_BYOK_ALLOWED_ORIGINS,
)

let host: WorkerHost | undefined
let initStarted = false
let persistence: OpfsPersistence | undefined
let localMountHost: LocalMountHost | undefined
let pyodideLoader: PyodideAssetLoader | undefined
let pyodideRunSeq = 0
let pdfReqSeq = 0
let mcpBridgeReady = false
let mcpExtensionAvailable = false
let fetchInterceptor: FetchInterceptorHandle | undefined
let backupBusy = false
const mcpConfigRegistry = new McpConfigRegistry()
const pending: unknown[] = []

interface PendingPyodideRun {
  readonly resolve: (result: PythonExecResult) => void
  readonly reject: (error: unknown) => void
  readonly policy: PyodidePolicy
  readonly vfs: MemoryVfs
  readonly signal: AbortSignal
  readonly onAbort: () => void
}

const pendingPyodideRuns = new Map<number, PendingPyodideRun>()

interface PendingPdfRequest {
  readonly resolve: (result: PdfExecResult) => void
  readonly reject: (error: unknown) => void
  readonly signal: AbortSignal
  readonly onAbort: () => void
}

const pendingPdfRequests = new Map<number, PendingPdfRequest>()

function notify(frame: WorkerToPageFrame, transfer: Transferable[] = []): void {
  ;(self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void }).postMessage(frame, transfer)
}

const busyTracker = createBusyTracker(busy => { notify({ t: 'dsh-web:busy-state', busy }) })
const xtermLoader = createXtermHostModuleLoader()

// ── Host-side Python execution bridge ───────────────────────────────────────

const runPython: RunPython = async (request) => {
  const vfs = host?.vfs
  if (vfs === undefined) throw new Error('dsh-web: VFS is not ready for Python')
  const snapshot = buildPyodideSnapshot(vfs as unknown as PyodideVfs, request.policy, request.cwd, request.argv)
  const grants = resolvePyodideGrants(request.policy)
  const env = sanitizePyodideEnv(request.env, grants.writable)
  const runId = ++pyodideRunSeq

  let resolveRun!: (result: PythonExecResult) => void
  let rejectRun!: (error: unknown) => void
  const resultPromise = new Promise<PythonExecResult>((resolve, reject) => {
    resolveRun = resolve
    rejectRun = reject
  })
  const onAbort = (): void => {
    const pendingRun = pendingPyodideRuns.get(runId)
    if (pendingRun === undefined) return
    pendingPyodideRuns.delete(runId)
    pendingRun.signal.removeEventListener('abort', pendingRun.onAbort)
    notify({ t: 'dsh-web:pyodide-kill', runId })
    pendingRun.resolve({ exitCode: 130, stdout: '', stderr: '', changes: [], blockedPaths: [] })
  }
  pendingPyodideRuns.set(runId, {
    resolve: resolveRun,
    reject: rejectRun,
    policy: request.policy,
    vfs,
    signal: request.signal,
    onAbort,
  })
  request.signal.addEventListener('abort', onAbort, { once: true })

  notify({
    t: 'dsh-web:pyodide-exec',
    runId,
    argv: request.argv,
    cwd: request.cwd,
    env,
    stdin: request.stdin,
    snapshot,
    writableRoots: grants.writable,
  })
  const result = await resultPromise
  request.signal.removeEventListener('abort', onAbort)
  return result
}

const OAUTH_HOST_BRIDGE = Symbol.for('dsh-web.oauth-host-bridge')
const TERMINAL_BRIDGE = Symbol.for('dsh-web.terminal-bridge')

const terminalBridge = {
  install: (subprocess: Parameters<typeof installBrowserTerminal>[0]) => installBrowserTerminal(subprocess, {
    runPython,
    beginBusy: () => busyTracker.begin(),
    getVfs: () => {
      const vfs = host?.vfs
      if (vfs === undefined) throw new Error('dsh-web: VFS is not ready for the browser terminal')
      return vfs as unknown as TerminalVfs
    },
    ensureXtermLoaded: xtermLoader.ensureLoaded,
  }),
}

;(globalThis as Record<symbol, unknown>)[TERMINAL_BRIDGE] = terminalBridge

function handlePyodideResult(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-result' }>): void {
  const pendingRun = pendingPyodideRuns.get(frame.runId)
  if (pendingRun === undefined) return
  pendingPyodideRuns.delete(frame.runId)
  pendingRun.signal.removeEventListener('abort', pendingRun.onAbort)

  const changes = Array.isArray(frame.changes) ? frame.changes : []
  const blockedPaths = Array.isArray(frame.blockedPaths) ? frame.blockedPaths : []
  const writeback = applyPyodideWriteback(pendingRun.vfs as unknown as PyodideVfs, pendingRun.policy, changes, blockedPaths)
  let stderr = typeof frame.stderr === 'string' ? frame.stderr : ''
  for (const path of writeback.blocked) stderr += `python3: permission denied: ${path}\n`
  let exitCode = typeof frame.exitCode === 'number' && Number.isFinite(frame.exitCode) ? Math.trunc(frame.exitCode) : 1
  if (writeback.blocked.length > 0 && exitCode === 0) exitCode = 1
  pendingRun.resolve({
    exitCode,
    stdout: typeof frame.stdout === 'string' ? frame.stdout : '',
    stderr,
    changes,
    blockedPaths,
  })
}

function handlePyodideAssetsRequest(): void {
  const loader = pyodideLoader
  if (loader === undefined) {
    notify({ t: 'dsh-web:pyodide-error', message: 'Pyodide assets are not configured' })
    return
  }
  void loader.load().then((assets) => {
    notify(
      { t: 'dsh-web:pyodide-assets', assets },
      [assets.pyodideJs, assets.pyodideAsmJs, assets.pyodideAsmWasm, assets.pythonStdlibZip, assets.pyodideLockJson],
    )
  }, (error: unknown) => {
    notify({ t: 'dsh-web:pyodide-error', message: error instanceof Error ? error.message : String(error) })
  })
}

function handlePyodideRequestWheels(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:pyodide-request-wheels' }>): void {
  const reqId = frame.reqId
  const loader = pyodideLoader
  if (loader === undefined) {
    notify({ t: 'dsh-web:pyodide-wheels-error', reqId, message: 'Pyodide assets are not configured' })
    return
  }
  if (!Array.isArray(frame.files) || frame.files.some(file => typeof file !== 'string')) {
    notify({ t: 'dsh-web:pyodide-wheels-error', reqId, message: 'Invalid Pyodide wheel request' })
    return
  }
  void loader.loadWheels(frame.files).then((wheels) => {
    const transfer = Object.values(wheels)
    notify({ t: 'dsh-web:pyodide-wheels', reqId, wheels }, transfer)
  }, (error: unknown) => {
    notify({
      t: 'dsh-web:pyodide-wheels-error',
      reqId,
      message: error instanceof Error ? error.message : String(error),
    })
  })
}

// ── Host-side PDF rendering bridge ──────────────────────────────────────────

const runPdf: RunPdf = async (request) => {
  if (request.signal.aborted) {
    throw request.signal.reason instanceof Error ? request.signal.reason : new Error('PDF rendering aborted')
  }
  const reqId = ++pdfReqSeq
  // copy is an exact-length view: transferring its buffer cannot leak bytes
  // outside a subarray slice of the original PDF.
  const copy = request.pdf.slice()
  const buffer = copy.buffer as ArrayBuffer
  return await new Promise<PdfExecResult>((resolve, reject) => {
    const onAbort = (): void => {
      const pending = pendingPdfRequests.get(reqId)
      if (pending === undefined) return
      pendingPdfRequests.delete(reqId)
      notify({ t: 'dsh-web:pdf-cancel', reqId })
      reject(request.signal.reason instanceof Error ? request.signal.reason : new Error('PDF rendering aborted'))
    }
    pendingPdfRequests.set(reqId, { resolve, reject, signal: request.signal, onAbort })
    request.signal.addEventListener('abort', onAbort, { once: true })
    notify({
      t: 'dsh-web:pdf-request',
      reqId,
      op: request.op,
      pdf: buffer,
      ...(request.dpi === undefined ? {} : { dpi: request.dpi }),
      ...(request.firstPage === undefined ? {} : { firstPage: request.firstPage }),
      ...(request.lastPage === undefined ? {} : { lastPage: request.lastPage }),
      ...(request.useCropBox === undefined ? {} : { useCropBox: request.useCropBox }),
    }, [buffer])
  })
}

function handlePdfResult(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:pdf-result' }>): void {
  const pending = pendingPdfRequests.get(frame.reqId)
  if (pending === undefined) return
  pendingPdfRequests.delete(frame.reqId)
  pending.signal.removeEventListener('abort', pending.onAbort)
  pending.resolve({
    ok: frame.ok === true,
    ...(frame.pageCount === undefined ? {} : { pageCount: frame.pageCount }),
    ...(Array.isArray(frame.pngs) ? { pngs: frame.pngs.map(png => new Uint8Array(png)) } : {}),
    ...(frame.invalidDocument === true ? { invalidDocument: true } : {}),
    ...(typeof frame.error === 'string' ? { error: frame.error } : {}),
  })
}

// ── Local full backup export/restore ────────────────────────────────────────

function backupErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function handleBackupExport(reqId: number): void {
  if (backupBusy || host?.vfs === undefined) {
    notify({
      t: 'dsh-web:backup-export-result',
      reqId,
      ok: false,
      error: backupBusy ? 'Another backup operation is already in progress' : 'Host storage is not ready yet',
    })
    return
  }
  backupBusy = true
  const vfs = host.vfs
  void (async () => {
    try {
      let bytes: Uint8Array
      if (persistence !== undefined) {
        await persistence.flush()
        const hydrated = await persistence.hydrate()
        bytes = hydrated ?? await snapshotVfsToTarGz(vfs)
      } else {
        bytes = await snapshotVfsToTarGz(vfs)
      }
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      notify({ t: 'dsh-web:backup-export-result', reqId, ok: true, bytes: buffer }, [buffer])
    } catch (error) {
      notify({ t: 'dsh-web:backup-export-result', reqId, ok: false, error: backupErrorText(error) })
    } finally {
      backupBusy = false
    }
  })()
}

function handleBackupImport(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:backup-import' }>): void {
  const reqId = typeof frame.reqId === 'number' ? frame.reqId : -1
  if (backupBusy) {
    notify({
      t: 'dsh-web:backup-import-result',
      reqId,
      ok: false,
      error: 'Another backup operation is already in progress',
    })
    return
  }
  if (persistence === undefined) {
    notify({
      t: 'dsh-web:backup-import-result',
      reqId,
      ok: false,
      error: 'Browser storage (OPFS) is unavailable in this window (e.g. private browsing or Lockdown Mode); backup restore requires persistent storage.',
    })
    return
  }
  if (!(frame.bytes instanceof ArrayBuffer)) {
    notify({ t: 'dsh-web:backup-import-result', reqId, ok: false, error: 'Backup payload is invalid' })
    return
  }
  backupBusy = true
  const target = persistence
  void (async () => {
    try {
      const result = await target.restoreFromTarGz(new Uint8Array(frame.bytes))
      notify({
        t: 'dsh-web:backup-import-result',
        reqId,
        ok: true,
        fileCount: result.fileCount,
        dirCount: result.dirCount,
      })
    } catch (error) {
      notify({ t: 'dsh-web:backup-import-result', reqId, ok: false, error: backupErrorText(error) })
    } finally {
      backupBusy = false
    }
  })()
}

function handleSkillExists(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:skill-exists' }>): void {
  const reqId = typeof frame.reqId === 'number' ? frame.reqId : -1
  const name = typeof frame.name === 'string' ? frame.name : ''
  const vfs = host?.vfs
  if (vfs === undefined) {
    notify({
      t: 'dsh-web:skill-exists-result', reqId, exists: false, existingFiles: [],
      error: 'Host storage is not ready yet',
    })
    return
  }
  try {
    const result = checkSkillExists(vfs, name)
    notify({
      t: 'dsh-web:skill-exists-result',
      reqId,
      exists: result.exists,
      existingFiles: result.existingFiles,
    })
  } catch (error) {
    notify({
      t: 'dsh-web:skill-exists-result', reqId, exists: false, existingFiles: [],
      error: backupErrorText(error),
    })
  }
}

function handleSkillInstall(frame: Extract<PageToWorkerFrame, { t: 'dsh-web:skill-install' }>): void {
  const reqId = typeof frame.reqId === 'number' ? frame.reqId : -1
  const vfs = host?.vfs
  if (vfs === undefined) {
    notify({
      t: 'dsh-web:skill-install-result', reqId, ok: false,
      code: 'VFS_ERROR', error: 'Host storage is not ready yet',
    })
    return
  }
  const result = installSkillToVfs(vfs, {
    name: typeof frame.name === 'string' ? frame.name : '',
    files: Array.isArray(frame.files) ? frame.files : [],
    overwrite: frame.overwrite === true,
  })
  if (!result.ok) {
    notify({
      t: 'dsh-web:skill-install-result',
      reqId,
      ok: false,
      code: result.code,
      error: result.error,
    })
    return
  }
  void (async () => {
    try {
      await persistence?.flush()
      notify({
        t: 'dsh-web:skill-install-result',
        reqId,
        ok: true,
        installedFiles: result.installedFiles,
      })
    } catch (error) {
      notify({
        t: 'dsh-web:skill-install-result',
        reqId,
        ok: false,
        code: 'VFS_ERROR',
        error: backupErrorText(error),
      })
    }
  })()
}

// ── Credentials & persistence wiring ────────────────────────────────────────

function isProfilePatchPath(path: string): boolean {
  return path === PROFILE_PATCH_VFS_PATH || /^\/dsh\/home\/profiles\/[^/]+\/cordis\.patch\.yml$/u.test(path)
}

function readVfsText(vfs: MemoryVfs, path: string): string | undefined {
  try {
    if (!vfs.existsSync(path)) return undefined
    const bytes = vfs.readFileSync(path)
    return typeof bytes === 'string' ? bytes : decoder.decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * Keep the VFS credentials document as a sentinel-only overlay for vault named
 * references. `.credentials.yaml` is excluded from OPFS, so persisted MCP
 * references would otherwise look unconfigured after reload and the upstream
 * credentials provider would never emit them for template resolution.
 */
function buildSentinelCredentialsText(
  namedRefs: Readonly<Record<string, unknown>>,
  hasByok = false,
): string {
  const lines = ['version: 1', 'refs:']
  if (hasByok) lines.push(`  DEEPSEEK_API_KEY: "${VAULT_SENTINEL}"`)
  for (const name of Object.keys(namedRefs).sort()) {
    if (hasByok && name === 'DEEPSEEK_API_KEY') continue
    lines.push(`  ${name}: "${vaultRefSentinel(name)}"`)
  }
  return `${lines.join('\n')}\n`
}

/** Pack one overlay file and set its tar header mode (credentials must be owner-only 0600). */
function packOverlayFile(name: string, bytes: Uint8Array, mode: number): Uint8Array {
  const tar = packTar({ [name]: bytes })
  tar.set(encoder.encode((mode & 0o777).toString(8).padStart(7, '0')), 100)
  tar.fill(0x20, 148, 156)
  let checksum = 0
  for (let index = 0; index < 512; index += 1) checksum += tar[index] as number
  tar.set(encoder.encode(checksum.toString(8).padStart(6, '0')), 148)
  tar[154] = 0
  tar[155] = 0x20
  return tar
}

async function readOverlayFile(overlay: Uint8Array, targetName: string): Promise<Uint8Array | undefined> {
  try {
    const tar = await inflateImage(overlay, 'opfs overlay')
    for (const entry of parseTar(tar)) {
      if (!entry.directory && entry.name === targetName) return entry.bytes
    }
  } catch (error) {
    console.warn('dsh-web opfs: failed to inspect overlay for early MCP boot state', error)
  }
  return undefined
}

async function wireVfs(vfs: MemoryVfs, opfs: OpfsPersistence | undefined): Promise<void> {
  installTmpAlias(vfs)
  // Virtual Poppler entry points: zero-byte executable placeholders recognized
  // by which/subprocess-local resolution and intercepted by the Host spawn
  // bridge. Seeded before subscribing so they stay in memory and never reach OPFS.
  vfs.mkdirSync('/dsh/bin', { recursive: true })
  for (const name of ['pdfinfo', 'pdftoppm']) {
    const target = `/dsh/bin/${name}`
    vfs.writeFileSync(target, new Uint8Array(), { mode: 0o755 })
    vfs.chmodSync(target, 0o755)
  }
  const persistedNamedRefs = await getNamedRefs().catch(() => ({} as Record<string, NamedRefEntry>))
  const hasByok = Boolean(await getByokApiKey().catch(() => undefined))
  const scrubState: CredentialScrubState = {
    sawDeepSeek: hasByok,
    sawNamedRefs: new Set(Object.keys(persistedNamedRefs)),
    scrubbing: false,
  }
  const localMounts = new LocalMountHost({ vfs, notify })
  localMountHost = localMounts

  const syncProfileConfig = (): void => {
    const text = readVfsText(vfs, PROFILE_PATCH_VFS_PATH)
    mcpConfigRegistry.updateFromPatch(text ?? '')
    fetchInterceptor?.pruneCorsBlockedOrigins(mcpConfigRegistry.config.origins)
  }

  const scrubCredentialWrite = (path: string, bytes: Uint8Array): void => {
    processCredentialWrite({
      path,
      bytes,
      scrubState,
      originsFor: name => mcpConfigRegistry.originOfRef(name),
      writeSanitized: (target, text) => {
        scrubState.scrubbing = true
        try {
          // Synchronous rewrite closes the window where plaintext could be read
          // or mirrored; the re-entrant mutation is ignored by the flag above.
          vfs.writeFileSync(target, text, { mode: 0o600 })
          // MemoryVfs only applies `mode` when creating an entry and keeps an
          // existing file's bits on rewrite, so enforce owner-only explicitly
          // when the credentials file was first created with the default 0644.
          vfs.chmodSync(target, 0o600)
        } catch (error) {
          console.warn('dsh-web vault: failed to sanitize credentials file', error)
        } finally {
          scrubState.scrubbing = false
        }
      },
    })
  }

  // Seed MCP config before subscribing so existing profile rows resolve cleanly.
  syncProfileConfig()

  vfs.subscribe((mutation) => {
    if (mutation.kind === 'write' && isCredentialsPath(mutation.path)) {
      scrubCredentialWrite(mutation.path, mutation.bytes)
    } else if (mutation.kind === 'remove' && mutation.path === CREDENTIALS_PATH) {
      if (scrubState.sawDeepSeek) {
        scrubState.sawDeepSeek = false
        setByokApiKeyNow(undefined)
      }
      if (scrubState.sawNamedRefs !== undefined && scrubState.sawNamedRefs.size > 0) {
        removeNamedRefsNow([...scrubState.sawNamedRefs])
        scrubState.sawNamedRefs = new Set()
      }
    }
    if ((mutation.kind === 'write' || mutation.kind === 'remove') && isProfilePatchPath(mutation.path)) {
      syncProfileConfig()
    }
    localMounts.onVfsMutation(mutation)
    if (opfs !== undefined) void opfs.persistMutation(mutation)
  })
}

async function bootHost(data: { image: string }, origin: string, realFetch: typeof fetch): Promise<void> {
  const { persistence: opfs, ephemeral } = await openOpfs()
  persistence = opfs
  if (ephemeral) notify({ t: 'dsh-web:ephemeral-mode' })

  let overlay: Uint8Array | undefined
  if (opfs !== undefined) {
    try {
      overlay = await opfs.hydrate()
    } catch (error) {
      console.warn('dsh-web opfs: hydrate failed, starting from base image only', error)
    }
  }

  // Load the private vault cache before any credential mutation can arrive so
  // synchronous scrubs update (or clear) it without an async window.
  await primeVault().catch(() => {})
  const namedRefs = await getNamedRefs().catch(() => ({} as Record<string, NamedRefEntry>))
  const hasByok = Boolean(await getByokApiKey().catch(() => undefined))

  // Seed MCP config from the OPFS overlay profile patch and inject a
  // sentinel-only credentials overlay before createWorkerHost so reloads have
  // no startup race where MCP rows try to resolve refs before wireVfs runs.
  if (overlay !== undefined) {
    const profileBytes = await readOverlayFile(overlay, `home/profiles/web/cordis.patch.yml`)
    if (profileBytes !== undefined) mcpConfigRegistry.updateFromPatch(decoder.decode(profileBytes))
  }
  const hostOverlays: Uint8Array[] = []
  if (overlay !== undefined) hostOverlays.push(overlay)
  if (Object.keys(namedRefs).length > 0 || hasByok) {
    const credentialsBytes = encoder.encode(buildSentinelCredentialsText(namedRefs, hasByok))
    hostOverlays.push(await gzipBytes(packOverlayFile('home/.credentials.yaml', credentialsBytes, 0o600)))
  }

  const quotaClient = new QuotaClient({ baseUrl: origin, fetchImpl: realFetch })
  fetchInterceptor = installFetchInterceptor({
    origin,
    realFetch,
    quotaClient,
    getByok: getByokApiKey,
    notify,
    extraByokOrigins,
    getMcpConfig: () => mcpConfigRegistry.config,
    getNamedRefEntry,
    getPersistedOAuthOrigins,
    isMcpBridgeAvailable: () => mcpBridgeReady && mcpExtensionAvailable,
    beginBusy: () => busyTracker.begin(),
  })
  pyodideLoader = createPyodideAssetLoader({ origin })

  ;(globalThis as Record<symbol, unknown>)[OAUTH_HOST_BRIDGE] = {
    origin,
    readRecord: getCredentialRecord,
    listRecords: listCredentialRecords,
    setRecord: setCredentialRecord,
    deleteRecord: deleteCredentialRecord,
  }

  const callbackHost = new URL(origin).host
  const requestListener = async () => {
    const listener = await whenRequestListener()
    return (req: unknown, res: unknown): void => {
      if (req !== null && typeof req === 'object') {
        const record = req as { url?: unknown; headers?: Record<string, unknown> }
        if (typeof record.url === 'string' && record.url.startsWith('/mcp/oauth/callback/')) {
          if (record.headers !== null && typeof record.headers === 'object') {
            record.headers.host = callbackHost
            if ('Host' in record.headers) record.headers.Host = callbackHost
          }
        }
      }
      listener(req, res)
    }
  }

  const created = createWorkerHost({
    staticModules: createBrowserStaticModules({
      sqliteFactory: createSqliteModuleFactory({ origin }) as () => unknown,
      childProcessFactory: () => createChildProcessModule({
        runPython,
        runPdf,
        beginBusy: () => busyTracker.begin(),
      }) as unknown,
      extraModules: xtermLoader.staticModules,
    }),
    staticModulePrefixes: REPLACED_PREFIXES,
    requestListener,
    alsCausality,
    image: data.image, // must stay a URL string for lazy archive resolution (P2)
    overlays: hostOverlays,
    env: {
      DSH_HOME: BROWSER_DSH_HOME,
      DSH_AGENTS_HOME: BROWSER_DSH_AGENTS_HOME,
      HOME: BROWSER_HOME,
      PATH: '/dsh/bin:/usr/bin:/bin',
      DEEPSEEK_BASE_URL: `${origin}/anthropic`,
      DEEPSEEK_API_KEY: ANON_SENTINEL,
    },
  })
  host = created
  for (const queued of pending) {
    runAtAsyncContextRoot(() => { created.handleMessage(queued) })
  }
  pending.length = 0

  await created.start()
  const vfs = created.vfs
  if (vfs === undefined) throw new Error('dsh-web worker: host started without a VFS')
  await wireVfs(vfs, opfs)
  if (opfs !== undefined && overlay === undefined) {
    void opfs.persistInitialHome(vfs)
  }
}

async function handleInit(data: { image: string }): Promise<void> {
  const origin = self.location.origin
  const realFetch = globalThis.fetch.bind(globalThis)

  const lockManager = (navigator as Navigator & { locks?: LockManager }).locks
  if (lockManager === undefined || typeof lockManager.request !== 'function') {
    await bootHost(data, origin, realFetch)
    return
  }
  void lockManager.request('dsh-opfs-writer', { ifAvailable: true }, async (lock) => {
    if (lock === null) {
      notify({ t: 'dsh-web:lock-conflict' })
      return
    }
    try {
      await bootHost(data, origin, realFetch)
    } catch (error) {
      console.error('dsh-web worker: host boot failed', error)
      return
    }
    // Hold the writer lock for the Worker's lifetime.
    await new Promise<void>(() => {})
  }).catch((error: unknown) => {
    console.error('dsh-web worker: lock request failed', error)
  })
}

const controlHandlers: WorkerControlHandlers = {
  onFlush: () => { void (persistence?.flush() ?? Promise.resolve()) },
  onMcpBridgeReady: (ready, extension) => {
    mcpBridgeReady = ready
    mcpExtensionAvailable = extension
  },
  onMcpBridgeFrame: (frame) => { handleMcpBridgeFrame(frame) },
  onLocalMountSeed: (frame) => {
    const slug = typeof frame.slug === 'string' ? frame.slug : ''
    if (localMountHost === undefined || slug === '') {
      notify({ t: 'dsh-web:local-mount-ack', slug, ok: false, error: 'local mount host is not ready' })
      return
    }
    try {
      localMountHost.seedLocalMount(slug, Array.isArray(frame.files) ? frame.files : [])
      notify({ t: 'dsh-web:local-mount-ack', slug, ok: true })
    } catch (error) {
      notify({
        t: 'dsh-web:local-mount-ack', slug, ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },
  onLocalMountSync: (frame) => {
    if (localMountHost !== undefined && typeof frame.slug === 'string') {
      localMountHost.applyLocalSync(frame.slug, Array.isArray(frame.changes) ? frame.changes : [])
    }
  },
  onPyodideRequestAssets: () => { handlePyodideAssetsRequest() },
  onPyodideRequestWheels: (frame) => { handlePyodideRequestWheels(frame) },
  onPyodideResult: (frame) => { handlePyodideResult(frame) },
  onPdfResult: (frame) => { handlePdfResult(frame) },
  onBackupExport: (reqId) => { handleBackupExport(reqId) },
  onBackupImport: (frame) => { handleBackupImport(frame) },
  onSkillExists: (frame) => { handleSkillExists(frame) },
  onSkillInstall: (frame) => { handleSkillInstall(frame) },
}

if (hostWorkerShouldBoot) {
  self.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as (Record<string, unknown> & { t?: unknown }) | null

    // Absolutely isolate every dsh-web:* control frame from the upstream tunnel
    // and from the pre-host pending queue (including late/unknown controls).
    if (dispatchWorkerControlFrame(data, controlHandlers)) return

    if (host === undefined && data !== null && typeof data === 'object' && data.t === 'init') {
      if (initStarted) return
      initStarted = true
      if (typeof data.image !== 'string') {
        throw new Error('dsh-web worker: init frame needs a string image url')
      }
      void handleInit({ image: data.image }).catch((error: unknown) => {
        console.error('dsh-web worker: init failed', error)
      })
      return
    }

    if (host === undefined) {
      pending.push(event.data)
      return
    }
    const ready = host
    runAtAsyncContextRoot(() => { ready.handleMessage(event.data) })
  })
}

export type { PageToWorkerFrame }
