/** Pure VFS integrity and BYOK-origin guards used by the Host Worker fetch interceptor. */
import { PYODIDE_FONTS_INTEGRITY, PYODIDE_INTEGRITY, PYODIDE_WHEELS_INTEGRITY, VFS_INTEGRITY, WASM_INTEGRITY } from '../generated/vfs-integrity.ts'
import { sha256Hex } from '../shared/pow.ts'

export const VFS_INTEGRITY_ERROR = 'VFS integrity check failed'
export const WASM_INTEGRITY_ERROR = 'WASM integrity check failed'
export const PYODIDE_INTEGRITY_ERROR = 'Pyodide integrity check failed'
export const OFFICIAL_DEEPSEEK_ORIGIN = 'https://api.deepseek.com'

/** Any path that could name the VFS asset namespace (including percent-encoded variants). */
export function isVfsRequestPath(pathname: string): boolean {
  return pathname.toLowerCase().startsWith('/vfs')
}

/** Any path that could name the WASM asset namespace (including percent-encoded variants). */
export function isWasmRequestPath(pathname: string): boolean {
  return pathname.toLowerCase().startsWith('/wasm')
}

const WASM_FILES: Readonly<Record<string, string>> = Object.freeze({
  [WASM_INTEGRITY.sqliteFile]: WASM_INTEGRITY.sqliteSha256,
})

/**
 * Strictly resolve the expected SHA-256 for a `/wasm/...` request. Unknown
 * files, encoded paths, duplicate/trailing slashes, dot segments, backslashes,
 * and prototype keys fail closed.
 */
export function expectedWasmSha256(pathname: string): string {
  if (!pathname.startsWith('/wasm/')) throw new Error(WASM_INTEGRITY_ERROR)
  const relative = pathname.slice('/wasm/'.length)
  if (relative === '' || relative.includes('%') || relative.includes('\\') || relative.includes('//')) {
    throw new Error(WASM_INTEGRITY_ERROR)
  }
  if (relative.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(WASM_INTEGRITY_ERROR)
  }
  if (!Object.hasOwn(WASM_FILES, relative)) throw new Error(WASM_INTEGRITY_ERROR)
  return WASM_FILES[relative] as string
}

/** Verify fetched WASM bytes against the generated whitelist digest. */
export async function verifyWasmResponse(pathname: string, bytes: Uint8Array): Promise<void> {
  const expected = expectedWasmSha256(pathname)
  const actual = await sha256Hex(bytes)
  if (actual !== expected) throw new Error(WASM_INTEGRITY_ERROR)
}

/** Any path that could name the Pyodide asset namespace (including percent-encoded variants). */
export function isPyodideRequestPath(pathname: string): boolean {
  return pathname.toLowerCase().startsWith('/pyodide')
}

const PYODIDE_FILES: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(Object.values(PYODIDE_INTEGRITY).map(entry => [entry.file, entry.sha256])),
  ...PYODIDE_WHEELS_INTEGRITY,
  ...PYODIDE_FONTS_INTEGRITY,
})

/** Strictly resolve the expected SHA-256 for a `/pyodide/...` request. */
export function expectedPyodideSha256(pathname: string): string {
  if (!pathname.startsWith('/pyodide/')) throw new Error(PYODIDE_INTEGRITY_ERROR)
  const relative = pathname.slice('/pyodide/'.length)
  if (relative === '' || relative.includes('%') || relative.includes('\\') || relative.includes('//')) {
    throw new Error(PYODIDE_INTEGRITY_ERROR)
  }
  if (relative.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(PYODIDE_INTEGRITY_ERROR)
  }
  if (!Object.hasOwn(PYODIDE_FILES, relative)) throw new Error(PYODIDE_INTEGRITY_ERROR)
  return PYODIDE_FILES[relative] as string
}

/** Verify fetched Pyodide asset bytes against the generated whitelist digest. */
export async function verifyPyodideResponse(pathname: string, bytes: Uint8Array): Promise<void> {
  const expected = expectedPyodideSha256(pathname)
  const actual = await sha256Hex(bytes)
  if (actual !== expected) throw new Error(PYODIDE_INTEGRITY_ERROR)
}

/**
 * Strictly resolve the expected SHA-256 for a `/vfs/...` request. Anything not
 * exactly present in the generated whitelist — unknown files, encoded paths,
 * duplicate/trailing slashes, dot segments, or backslashes — fails closed.
 */
export function expectedVfsSha256(pathname: string): string {
  if (!pathname.startsWith('/vfs/')) throw new Error(VFS_INTEGRITY_ERROR)
  const relative = pathname.slice('/vfs/'.length)
  if (relative === '' || relative.includes('%') || relative.includes('\\') || relative.includes('//')) {
    throw new Error(VFS_INTEGRITY_ERROR)
  }
  if (relative.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(VFS_INTEGRITY_ERROR)
  }
  if (relative === VFS_INTEGRITY.imageFile) return VFS_INTEGRITY.imageSha256
  const lazyTable = VFS_INTEGRITY.lazySha256ByName as Record<string, string>
  if (!Object.hasOwn(lazyTable, relative)) throw new Error(VFS_INTEGRITY_ERROR)
  return lazyTable[relative] as string
}

/** Verify fetched VFS image/lazy bytes against the generated whitelist digest. */
export async function verifyVfsResponse(pathname: string, bytes: Uint8Array): Promise<void> {
  const expected = expectedVfsSha256(pathname)
  const actual = await sha256Hex(bytes)
  if (actual !== expected) throw new Error(VFS_INTEGRITY_ERROR)
}

/** Parse a comma-separated build-time allowlist of explicit BYOK base URL origins. */
export function parseByokAllowedOrigins(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === '') return []
  const origins = new Set<string>()
  for (const item of value.split(',')) {
    const trimmed = item.trim()
    if (trimmed === '') continue
    try {
      const url = new URL(trimmed)
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin)
    } catch {
      // Ignore malformed allowlist entries; they grant nothing.
    }
  }
  return [...origins]
}

/**
 * BYOK keys may only be injected into the app's own origin, the official
 * DeepSeek API origin, or origins explicitly configured in the allowlist.
 */
export function isByokOriginAllowed(
  target: string | URL,
  selfOrigin: string,
  extraOrigins: readonly string[] = [],
): boolean {
  let url: URL
  try {
    url = typeof target === 'string' ? new URL(target) : target
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (url.origin === selfOrigin) return true
  if (url.origin === OFFICIAL_DEEPSEEK_ORIGIN) return true
  return extraOrigins.includes(url.origin)
}
