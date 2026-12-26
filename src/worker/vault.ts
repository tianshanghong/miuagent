import { ANON_SENTINEL, VAULT_SENTINEL, vaultRefSentinel } from '../shared/protocol.ts'

/**
 * Host Worker private credential vault: a dedicated IndexedDB database,
 * physically separate from the VFS/OPFS so Agent file tools and shell commands
 * can never read the user's DeepSeek API key.
 */
const DB_NAME = 'dsh-browser-vault'
const DB_VERSION = 1
const STORE_NAME = 'kv'
const KEY_BYOK = 'byokApiKey'
const KEY_ANON_TOKEN = 'anonToken'
const KEY_NAMED_REFS = 'namedRefs'
const REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** One named credential reference, pinned to the origins authorized when it was captured. */
export interface NamedRefEntry {
  readonly value: string
  readonly origins: readonly string[]
}

interface VaultSnapshot {
  byokApiKey?: string
  anonToken?: string
  namedRefs: Record<string, NamedRefEntry>
}

function normalizeOrigins(origins: readonly unknown[] | undefined): string[] {
  const out = new Set<string>()
  for (const origin of origins ?? []) {
    if (typeof origin !== 'string' || origin.trim() === '') continue
    try {
      const url = new URL(origin)
      if (url.protocol === 'http:' || url.protocol === 'https:') out.add(url.origin)
    } catch {
      // Malformed origin entries grant nothing.
    }
  }
  return [...out]
}

function sameOrigins(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((origin, index) => origin === right[index])
}

let dbPromise: Promise<IDBDatabase | undefined> | undefined
let snapshot: VaultSnapshot | undefined
let snapshotPromise: Promise<VaultSnapshot> | undefined

function openDatabase(): Promise<IDBDatabase | undefined> {
  dbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(undefined)
        return
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(undefined)
      request.onblocked = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
  return dbPromise
}

function idbGet(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

function idbPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).put(value, key)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => resolve()
      transaction.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function loadSnapshot(): Promise<VaultSnapshot> {
  if (snapshot !== undefined) return snapshot
  if (snapshotPromise === undefined) {
    snapshotPromise = (async () => {
      const db = await openDatabase()
      if (db === undefined) return { namedRefs: {} }
      const [byok, anon, named] = await Promise.all([
        idbGet(db, KEY_BYOK), idbGet(db, KEY_ANON_TOKEN), idbGet(db, KEY_NAMED_REFS),
      ])
      const namedRefs: Record<string, NamedRefEntry> = {}
      if (typeof named === 'object' && named !== null && !Array.isArray(named)) {
        for (const [name, raw] of Object.entries(named as Record<string, unknown>)) {
          if (!REF_NAME_PATTERN.test(name)) continue
          if (typeof raw === 'string' && raw.length > 0) {
            // Legacy unbound entries fail closed until the token is re-entered.
            namedRefs[name] = { value: raw, origins: [] }
            continue
          }
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
          const fields = raw as { value?: unknown; origins?: unknown }
          if (typeof fields.value !== 'string' || fields.value.length === 0) continue
          namedRefs[name] = {
            value: fields.value,
            origins: normalizeOrigins(Array.isArray(fields.origins) ? fields.origins : []),
          }
        }
      }
      return {
        ...(typeof byok === 'string' && byok.length > 0 ? { byokApiKey: byok } : {}),
        ...(typeof anon === 'string' && anon.length > 0 ? { anonToken: anon } : {}),
        namedRefs,
      }
    })()
  }
  snapshot = await snapshotPromise
  return snapshot
}

function persistKey(key: string, value: unknown): Promise<void> {
  return openDatabase().then(async (db) => {
    if (db !== undefined) await idbPut(db, key, value)
  }).catch(() => {})
}

function applyToSnapshot(target: VaultSnapshot, key: string, value: string | undefined): void {
  if (key === KEY_BYOK) {
    if (value === undefined) delete target.byokApiKey
    else target.byokApiKey = value
  } else if (key === KEY_ANON_TOKEN) {
    if (value === undefined) delete target.anonToken
    else target.anonToken = value
  }
}

function persistNamedRefsNow(target: VaultSnapshot): void {
  void persistKey(KEY_NAMED_REFS, { ...target.namedRefs })
}

async function update(key: string, value: string | undefined): Promise<void> {
  const target = await loadSnapshot()
  applyToSnapshot(target, key, value)
  await persistKey(key, value)
}

export async function getByokApiKey(): Promise<string | undefined> {
  return (await loadSnapshot()).byokApiKey
}

/** Prime the in-memory vault cache so synchronous scrub handlers can update it immediately. */
export async function primeVault(): Promise<void> {
  await loadSnapshot()
}

export async function setByokApiKey(value: string | undefined): Promise<void> {
  await update(KEY_BYOK, value)
}

/**
 * Synchronously update the primed in-memory BYOK key and persist asynchronously.
 * Used by the VFS subscription so clearing a removed key leaves no window where
 * the old value can still be injected.
 */
export function setByokApiKeyNow(value: string | undefined): void {
  if (snapshot !== undefined) applyToSnapshot(snapshot, KEY_BYOK, value)
  void persistKey(KEY_BYOK, value)
}

export async function getAnonToken(): Promise<string | undefined> {
  return (await loadSnapshot()).anonToken
}

export async function setAnonToken(value: string | undefined): Promise<void> {
  await update(KEY_ANON_TOKEN, value)
}

/** Test/diagnostic helper: read the whole private vault snapshot. */
export async function getVaultSnapshot(): Promise<VaultSnapshot> {
  const current = await loadSnapshot()
  return {
    ...current,
    namedRefs: Object.fromEntries(Object.entries(current.namedRefs).map(([name, entry]) => [
      name, { value: entry.value, origins: [...entry.origins] },
    ])),
  }
}

/** Read one named credential reference value (MCP header/env secret) from the private vault. */
export async function getNamedRef(name: string): Promise<string | undefined> {
  return (await loadSnapshot()).namedRefs[name]?.value
}

/** Read one named credential reference with its pinned origin allowlist. */
export async function getNamedRefEntry(name: string): Promise<NamedRefEntry | undefined> {
  const entry = (await loadSnapshot()).namedRefs[name]
  return entry === undefined ? undefined : { value: entry.value, origins: [...entry.origins] }
}

/** Read a copy of all named credential references from the private vault. */
export async function getNamedRefs(): Promise<Record<string, NamedRefEntry>> {
  const refs = (await loadSnapshot()).namedRefs
  return Object.fromEntries(Object.entries(refs).map(([name, entry]) => [
    name, { value: entry.value, origins: [...entry.origins] },
  ]))
}

/** Persist one named credential reference pinned to origins; undefined removes it. */
export async function setNamedRef(name: string, value: string | undefined, origins: readonly string[] = []): Promise<void> {
  if (!REF_NAME_PATTERN.test(name)) throw new TypeError(`Invalid vault reference name: ${name}`)
  const target = await loadSnapshot()
  if (value === undefined || value.length === 0) delete target.namedRefs[name]
  else target.namedRefs[name] = { value, origins: normalizeOrigins(origins) }
  await persistKey(KEY_NAMED_REFS, { ...target.namedRefs })
}

/**
 * Synchronously apply plaintext named references captured from the credentials
 * document, pinning each entry to the provided configured MCP origins.
 */
export function applyNamedRefsNow(
  updates: Readonly<Record<string, string | undefined>>,
  originsFor?: (name: string) => readonly string[],
): void {
  if (snapshot === undefined) return
  let changed = false
  for (const [name, value] of Object.entries(updates)) {
    if (!REF_NAME_PATTERN.test(name)) continue
    if (value === undefined || value.length === 0) {
      if (name in snapshot.namedRefs) { delete snapshot.namedRefs[name]; changed = true }
      continue
    }
    const existing = snapshot.namedRefs[name]
    const origins = normalizeOrigins(originsFor === undefined ? existing?.origins : originsFor(name))
    if (existing === undefined || existing.value !== value || !sameOrigins(existing.origins, origins)) {
      snapshot.namedRefs[name] = { value, origins }
      changed = true
    }
  }
  if (changed) persistNamedRefsNow(snapshot)
}

/** Remove named references seen previously but no longer present in the credentials document. */
export function removeNamedRefsNow(names: readonly string[]): void {
  if (snapshot === undefined || names.length === 0) return
  let changed = false
  for (const name of names) {
    if (name in snapshot.namedRefs) { delete snapshot.namedRefs[name]; changed = true }
  }
  if (changed) persistNamedRefsNow(snapshot)
}

export interface SanitizedCredentials {
  /** Whether the text carried a plaintext credential and was rewritten. */
  readonly changed: boolean
  /** The extracted plaintext DEEPSEEK_API_KEY, present only when the key was plaintext. */
  readonly key?: string
  /** Whether the document currently configures a non-empty DEEPSEEK_API_KEY (plaintext or sentinel). */
  readonly hasDeepSeek: boolean
  /** Plaintext named references extracted from `refs:` (excluding DEEPSEEK_API_KEY). */
  readonly refs: Readonly<Record<string, string>>
  /** Named reference keys currently present with any non-empty value (plaintext or sentinel). */
  readonly presentRefs: readonly string[]
  /** The credentials document with every plaintext refs entry replaced by its vault sentinel. */
  readonly text: string
}

export interface CredentialScrubState {
  /** Whether the live VFS credentials document previously held a DEEPSEEK_API_KEY entry. */
  sawDeepSeek: boolean
  /** Named references present at the previous scrub pass (undefined until the first pass). */
  sawNamedRefs?: Set<string>
  /** Re-entrancy guard for synchronous VFS rewrites triggered from the mutation listener. */
  scrubbing: boolean
}

export interface CredentialScrubResult extends SanitizedCredentials {
  /** True when a previously present DEEPSEEK_API_KEY was removed/emptied and the vault must be cleared. */
  readonly clearVault: boolean
  /** Named references removed/emptied since the previous pass, which the vault must clear. */
  readonly clearRefs: readonly string[]
}

function parseScalar(rest: string): { value: string; end: number } {
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0] as string
    let index = 1
    while (index < rest.length) {
      if (rest[index] === '\\' && quote === '"') {
        index += 2
        continue
      }
      if (rest[index] === quote) {
        return { value: rest.slice(1, index), end: index + 1 }
      }
      index++
    }
    return { value: rest.slice(1), end: rest.length }
  }
  const match = /^[^\s#]+/.exec(rest)
  if (match === null) return { value: '', end: 0 }
  return { value: match[0], end: match[0].length }
}

/**
 * Scan a `.credentials.yaml` document and replace every plaintext reference
 * (including all entries under `refs:` and the legacy flat DEEPSEEK_API_KEY
 * line) with the vault sentinel. Values already equal to a sentinel are left
 * untouched, making the function idempotent.
 */
export function sanitizeCredentialsText(text: string): SanitizedCredentials {
  const lines = text.split('\n')
  let changed = false
  let key: string | undefined
  let hasDeepSeek = false
  const refs: Record<string, string> = {}
  const presentRefs = new Set<string>()
  let inRefs = false

  const sanitizeRefLine = (line: string, indent: string, name: string, spacing: string, rest: string, topLevel: boolean): string => {
    const parsed = parseScalar(rest)
    const value = parsed.value
    const suffix = rest.slice(parsed.end)
    const isDeepSeek = name === 'DEEPSEEK_API_KEY'
    if (value === '') {
      if (isDeepSeek) hasDeepSeek = false
      return line
    }
    if (isDeepSeek) {
      if (value === ANON_SENTINEL || value === VAULT_SENTINEL) {
        hasDeepSeek = true
        return line
      }
      hasDeepSeek = true
      key = value
      changed = true
      return `${indent}${name}:${spacing}"${VAULT_SENTINEL}"${suffix}`
    }
    if (!topLevel && inRefs) {
      presentRefs.add(name)
      const sentinel = vaultRefSentinel(name)
      if (value === sentinel) return line
      // A legacy generic sentinel carries no reference identity; rewrite it to
      // the per-reference sentinel while preserving any persisted vault entry.
      if (value === VAULT_SENTINEL) {
        changed = true
        return `${indent}${name}:${spacing}"${sentinel}"${suffix}`
      }
      refs[name] = value
      changed = true
      return `${indent}${name}:${spacing}"${sentinel}"${suffix}`
    }
    if (topLevel) {
      presentRefs.add(name)
      const sentinel = vaultRefSentinel(name)
      if (value === sentinel || value === VAULT_SENTINEL) return line
      refs[name] = value
      changed = true
      return `${indent}${name}:${spacing}"${sentinel}"${suffix}`
    }
    return line
  }

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index] as string
    const carriage = rawLine.endsWith('\r') ? '\r' : ''
    const line = carriage === '' ? rawLine : rawLine.slice(0, -1)
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^[ \t]/.test(line)) {
      if (/^refs:[ \t]*(?:#.*)?$/.test(line)) {
        inRefs = true
        continue
      }
      inRefs = false
      const top = /^([A-Za-z_][A-Za-z0-9_]*):([ \t]*)(.*)$/.exec(line)
      if (top !== null && top[1] === 'DEEPSEEK_API_KEY') {
        lines[index] = sanitizeRefLine(line, '', top[1], top[2] as string, top[3] as string, true) + carriage
      }
      continue
    }
    if (!inRefs) continue
    const ref = /^([ \t]+)([A-Za-z_][A-Za-z0-9_]*):([ \t]*)(.*)$/.exec(line)
    if (ref === null) continue
    lines[index] = sanitizeRefLine(line, ref[1] as string, ref[2] as string, ref[3] as string, ref[4] as string, false) + carriage
  }

  const nextText = changed ? lines.join('\n') : text
  return {
    changed,
    ...key === undefined ? {} : { key },
    hasDeepSeek,
    refs,
    presentRefs: [...presentRefs],
    text: nextText,
  }
}

/**
 * Stateful scrub wrapper: tracks whether the live document previously held a
 * DEEPSEEK_API_KEY so removal or emptying clears the vault, while unrelated
 * records-only writes on a fresh boot leave a persisted vault key intact.
 */
export function scrubCredentialsText(text: string, state: CredentialScrubState): CredentialScrubResult {
  const sanitized = sanitizeCredentialsText(text)
  let clearVault = false
  if (sanitized.hasDeepSeek) {
    state.sawDeepSeek = true
  } else if (state.sawDeepSeek) {
    clearVault = true
    state.sawDeepSeek = false
  }
  const present = new Set(sanitized.presentRefs)
  let clearRefs: string[] = []
  if (state.sawNamedRefs === undefined) {
    // Do not treat a records-only / refs-empty boot write as removal of the
    // persisted named refs; initialize the live set from the first non-empty
    // credentials view (the sentinel overlay ensures it contains every ref).
    if (present.size > 0 || sanitized.refs !== undefined && Object.keys(sanitized.refs).length > 0) {
      state.sawNamedRefs = new Set(present)
    }
  } else {
    clearRefs = [...state.sawNamedRefs].filter(name => !present.has(name))
    state.sawNamedRefs = new Set(present)
  }
  return { ...sanitized, clearVault, clearRefs }
}


export type CredentialWritePathKind = 'canonical' | 'atomic-tmp' | 'ignored'

/** Classify a VFS credentials sibling write; locks and other siblings are no-ops. */
export function classifyCredentialWritePath(
  path: string,
  credentialsPath = '/dsh/home/.credentials.yaml',
): CredentialWritePathKind {
  if (path === credentialsPath) return 'canonical'
  if (path.startsWith(`${credentialsPath}.`) && path.endsWith('.tmp')) return 'atomic-tmp'
  return 'ignored'
}

export interface CredentialWriteOptions {
  readonly path: string
  readonly bytes: Uint8Array
  readonly scrubState: CredentialScrubState
  readonly writeSanitized: (path: string, text: string) => void
  readonly originsFor?: (name: string) => readonly string[]
  readonly credentialsPath?: string
}

/**
 * Process one VFS credentials write with strict path classification:
 * canonical writes update the stateful scrub view; atomic `.tmp` writes only
 * extract new plaintext secrets without clearing or advancing scrub state;
 * `.lock` / `.lock.takeover-*` and other siblings are complete no-ops.
 */
export function processCredentialWrite(options: CredentialWriteOptions): CredentialWritePathKind {
  const kind = classifyCredentialWritePath(options.path, options.credentialsPath)
  if (kind === 'ignored') return kind
  if (options.scrubState.scrubbing) return kind
  const text = new TextDecoder().decode(options.bytes)
  if (kind === 'atomic-tmp') {
    const sanitized = sanitizeCredentialsText(text)
    if (sanitized.key !== undefined) setByokApiKeyNow(sanitized.key)
    if (Object.keys(sanitized.refs).length > 0) applyNamedRefsNow(sanitized.refs, options.originsFor)
    if (sanitized.changed) options.writeSanitized(options.path, sanitized.text)
    return kind
  }
  const result = scrubCredentialsText(text, options.scrubState)
  if (result.key !== undefined) setByokApiKeyNow(result.key)
  if (result.clearVault) setByokApiKeyNow(undefined)
  if (Object.keys(result.refs).length > 0) applyNamedRefsNow(result.refs, options.originsFor)
  if (result.clearRefs.length > 0) removeNamedRefsNow(result.clearRefs)
  if (result.changed) options.writeSanitized(options.path, result.text)
  return kind
}

