/** Shared protocol constants and message shapes for gateway, worker host, and page shell. */

export const ANON_SENTINEL = '__DSH_BROWSER_ANON__'
export const VAULT_SENTINEL = '__DSH_VAULT_MANAGED__'
export const VAULT_REF_PREFIX = '__DSH_VAULT_REF__'
export const VAULT_REF_SUFFIX = '__'
export const ANON_TOKEN_PREFIX = 'dsh_anon_'

/** Shared predicate separating dsh-web control frames from upstream tunnel frames. */
export function isDshWebControlFrame(value: unknown): value is { readonly t: `dsh-web:${string}` } {
  if (value === null || typeof value !== 'object') return false
  const type = (value as { t?: unknown }).t
  return typeof type === 'string' && type.startsWith('dsh-web:')
}

const VAULT_REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const VAULT_REF_SENTINEL_PATTERN = /__DSH_VAULT_REF__([A-Za-z_][A-Za-z0-9_]*)__/g

/** Build the per-reference vault sentinel used for named credentials (e.g. MCP headers). */
export function vaultRefSentinel(name: string): string {
  if (!VAULT_REF_NAME.test(name)) throw new TypeError(`Invalid vault reference name: ${name}`)
  return `${VAULT_REF_PREFIX}${name}${VAULT_REF_SUFFIX}`
}

/** Parse a complete per-reference vault sentinel into its reference name. */
export function parseVaultRefSentinel(value: string): string | undefined {
  if (!value.startsWith(VAULT_REF_PREFIX) || !value.endsWith(VAULT_REF_SUFFIX)) return undefined
  const name = value.slice(VAULT_REF_PREFIX.length, value.length - VAULT_REF_SUFFIX.length)
  return VAULT_REF_NAME.test(name) ? name : undefined
}

/** Extract every per-reference sentinel name embedded in a string, in first-seen order. */
export function extractVaultRefSentinels(value: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const match of value.matchAll(VAULT_REF_SENTINEL_PATTERN)) {
    const name = match[1] as string
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/** Replace every embedded per-reference sentinel using a resolver (throws on unresolved names). */
export function substituteVaultRefSentinels(value: string, resolve: (name: string) => string | undefined): string {
  return value.replace(VAULT_REF_SENTINEL_PATTERN, (_match, name: string) => {
    const replacement = resolve(name)
    if (replacement === undefined) throw new Error(`Credential reference "${name}" is not configured`)
    return replacement
  })
}

export const HEADER_PROXY_MODE = 'X-DSH-Proxy-Mode'
export const HEADER_QUOTA_REMAINING = 'X-DSH-Quota-Remaining'
export const HEADER_DAILY_BUDGET_EXHAUSTED = 'X-DSH-Daily-Budget-Exhausted'

export type ProxyMode = 'anon-free' | 'byok-passthrough'

export const QUOTA_CHALLENGE_PATH = '/_quota/challenge'
export const QUOTA_CLAIM_PATH = '/_quota/claim'

/** Root path where single-session local directory mounts are exposed in the VFS. */
export const LOCAL_MOUNT_ROOT = '/dsh/local'

export interface PyodideAssetBundle {
  readonly pyodideJs: ArrayBuffer
  readonly pyodideAsmJs: ArrayBuffer
  readonly pyodideAsmWasm: ArrayBuffer
  readonly pythonStdlibZip: ArrayBuffer
  readonly pyodideLockJson: ArrayBuffer
}

export interface PyodideSnapshotFile {
  /** Absolute VFS path under /dsh. */
  readonly path: string
  readonly bytes: Uint8Array
}

export interface PyodideFsChange {
  readonly kind: 'write' | 'mkdir' | 'remove'
  readonly path: string
  readonly bytes?: Uint8Array
}

export interface LocalMountFile {
  /** Path relative to the mounted directory root. */
  readonly path: string
  readonly bytes: Uint8Array
  readonly lastModified: number
  readonly size: number
}

export interface LocalMountSyncChange {
  readonly kind: 'write' | 'mkdir' | 'remove'
  /** Path relative to the mounted directory root. */
  readonly path: string
  readonly bytes?: Uint8Array
  readonly lastModified?: number
  readonly size?: number
}

/** Page -> Host Worker control frames. */
export type PageToWorkerFrame =
  | { readonly t: 'dsh-web:flush' }
  | { readonly t: 'dsh-web:mcp-bridge-ready'; readonly ready: boolean; readonly extension?: boolean }
  | {
    readonly t: 'dsh-web:mcp-fetch-head'
    readonly id: number
    readonly status: number
    readonly statusText: string
    readonly headers: readonly (readonly [string, string])[]
  }
  | { readonly t: 'dsh-web:mcp-fetch-chunk'; readonly id: number; readonly data: string }
  | { readonly t: 'dsh-web:mcp-fetch-end'; readonly id: number }
  | { readonly t: 'dsh-web:mcp-fetch-error'; readonly id: number; readonly message: string }
  | { readonly t: 'dsh-web:local-mount-seed'; readonly slug: string; readonly files: readonly LocalMountFile[] }
  | { readonly t: 'dsh-web:local-mount-sync'; readonly slug: string; readonly changes: readonly LocalMountSyncChange[] }
  | { readonly t: 'dsh-web:pyodide-request-assets' }
  | { readonly t: 'dsh-web:pyodide-request-wheels'; readonly reqId: number; readonly files: readonly string[] }
  | {
    readonly t: 'dsh-web:pdf-result'
    readonly reqId: number
    readonly ok: boolean
    readonly pageCount?: number
    readonly pngs?: readonly ArrayBuffer[]
    readonly invalidDocument?: boolean
    readonly error?: string
  }
  | { readonly t: 'dsh-web:backup-export'; readonly reqId: number }
  | { readonly t: 'dsh-web:backup-import'; readonly reqId: number; readonly bytes: ArrayBuffer }
  | { readonly t: 'dsh-web:skill-exists'; readonly reqId: number; readonly name: string }
  | {
    readonly t: 'dsh-web:skill-install'
    readonly reqId: number
    readonly name: string
    readonly files: readonly { readonly path: string; readonly content: string }[]
    readonly overwrite?: boolean
  }
  | {
    readonly t: 'dsh-web:pyodide-result'
    readonly runId: number
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly changes: readonly PyodideFsChange[]
    readonly blockedPaths: readonly string[]
  }

/** Host Worker -> Page notification frames (the shell renders a banner for each). */
export type WorkerToPageFrame =
  | { readonly t: 'dsh-web:lock-conflict' }
  | { readonly t: 'dsh-web:busy-state'; readonly busy: boolean }
  | {
    readonly t: 'dsh-web:pdf-request'
    readonly reqId: number
    readonly op: 'info' | 'render'
    readonly pdf: ArrayBuffer
    readonly dpi?: number
    readonly firstPage?: number
    readonly lastPage?: number
    readonly useCropBox?: boolean
  }
  | { readonly t: 'dsh-web:pdf-cancel'; readonly reqId: number }
  | {
    readonly t: 'dsh-web:backup-export-result'
    readonly reqId: number
    readonly ok: boolean
    readonly bytes?: ArrayBuffer
    readonly error?: string
  }
  | {
    readonly t: 'dsh-web:backup-import-result'
    readonly reqId: number
    readonly ok: boolean
    readonly fileCount?: number
    readonly dirCount?: number
    readonly error?: string
  }
  | {
    readonly t: 'dsh-web:skill-exists-result'
    readonly reqId: number
    readonly exists: boolean
    readonly existingFiles: readonly string[]
    readonly error?: string
  }
  | {
    readonly t: 'dsh-web:skill-install-result'
    readonly reqId: number
    readonly ok: boolean
    readonly code?: string
    readonly error?: string
    readonly installedFiles?: readonly string[]
  }
  | {
    readonly t: 'dsh-web:mcp-fetch-start'
    readonly id: number
    readonly url: string
    readonly origin: string
    readonly method: string
    readonly headers: readonly (readonly [string, string])[]
    readonly body: string | null
    readonly hasBody: boolean
  }
  | { readonly t: 'dsh-web:mcp-fetch-abort'; readonly id: number }
  | {
    readonly t: 'dsh-web:mcp-http-status'
    readonly origin: string
    readonly status: 401 | 403 | 404
    readonly oauthChallenge: boolean
  }
  | { readonly t: 'dsh-web:mcp-cors-blocked'; readonly origin: string }
  | { readonly t: 'dsh-web:mcp-cors-cleared'; readonly origin?: string }
  | { readonly t: 'dsh-web:ephemeral-mode' }
  | { readonly t: 'dsh-web:quota-exhausted'; readonly message?: string }
  | { readonly t: 'dsh-web:quota-restored' }
  | { readonly t: 'dsh-web:local-mount-ack'; readonly slug: string; readonly ok?: boolean; readonly error?: string }
  | { readonly t: 'dsh-web:local-mount-warning'; readonly root?: string; readonly message: string }
  | {
    readonly t: 'dsh-web:local-mount-mutate'
    readonly slug: string
    readonly kind: 'write' | 'mkdir' | 'remove'
    readonly path: string
    readonly bytes?: Uint8Array
    readonly appendedFrom?: number
  }
  | { readonly t: 'dsh-web:pyodide-assets'; readonly assets: PyodideAssetBundle }
  | {
    readonly t: 'dsh-web:pyodide-wheels'
    readonly reqId: number
    readonly wheels: Readonly<Record<string, ArrayBuffer>>
  }
  | { readonly t: 'dsh-web:pyodide-wheels-error'; readonly reqId: number; readonly message: string }
  | { readonly t: 'dsh-web:pyodide-error'; readonly runId?: number; readonly message: string }
  | {
    readonly t: 'dsh-web:pyodide-exec'
    readonly runId: number
    readonly argv: readonly string[]
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly stdin: string
    readonly snapshot: readonly PyodideSnapshotFile[]
    readonly writableRoots: readonly string[]
  }
  | { readonly t: 'dsh-web:pyodide-kill'; readonly runId: number }

export interface QuotaChallenge {
  readonly nonce: string
  readonly ipPrefix: string
  readonly difficulty: number
  readonly exp: number
  readonly sig: string
}

export interface QuotaClaimRequest {
  readonly challenge: QuotaChallenge
  readonly solution: string
}

export interface QuotaClaimResponse {
  readonly token: string
  readonly expiresAt: number
}

export const DEFAULT_FREE_MODEL = 'deepseek-flash'
export const FREE_MAX_TOKENS = 16384
export const FREE_MAX_BODY_BYTES = 1024 * 1024
export const FREE_ASR_MAX_BODY_BYTES = 6 * 1024 * 1024
export const BYOK_MAX_BODY_BYTES = 24 * 1024 * 1024
export const FREE_CONCURRENCY_TTL_MS = 5 * 60 * 1000
export const CHALLENGE_TTL_MS = 60 * 1000
export const TOKEN_TTL_MS = 2 * 60 * 60 * 1000
