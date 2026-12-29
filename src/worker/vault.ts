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
const KEY_RECORDS = 'credentialRecords'
const REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const CREDENTIAL_KEY_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u

/** One named credential reference, pinned to the origins authorized when it was captured. */
export interface NamedRefEntry {
  readonly value: string
  readonly origins: readonly string[]
}

export type VaultCredentialRecord =
  | { readonly kind: 'grant'; readonly payload: unknown }
  | { readonly kind: 'api-key'; readonly key?: string; readonly env?: Readonly<Record<string, string>> }

interface VaultSnapshot {
  byokApiKey?: string
  anonToken?: string
  namedRefs: Record<string, NamedRefEntry>
  credentialRecords: Record<string, VaultCredentialRecord>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeCredentialRecord(raw: unknown): VaultCredentialRecord | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (raw.kind === 'grant') {
    if (!('payload' in raw) || raw.payload === undefined) return undefined
    try {
      const cloned = JSON.parse(JSON.stringify(raw.payload)) as unknown
      if (cloned === undefined) return undefined
      return { kind: 'grant', payload: cloned }
    } catch {
      return undefined
    }
  }
  if (raw.kind === 'api-key') {
    const out: { kind: 'api-key'; key?: string; env?: Record<string, string> } = { kind: 'api-key' }
    if ('key' in raw && raw.key !== undefined) {
      if (typeof raw.key !== 'string' || raw.key.length === 0) return undefined
      out.key = raw.key
    }
    if ('env' in raw && raw.env !== undefined) {
      if (!isPlainRecord(raw.env)) return undefined
      const env: Record<string, string> = {}
      for (const [name, value] of Object.entries(raw.env)) {
        if (!REF_NAME_PATTERN.test(name) || typeof value !== 'string' || value.length === 0) return undefined
        env[name] = value
      }
      out.env = env
    }
    return out
  }
  return undefined
}

function cloneCredentialRecord(record: VaultCredentialRecord): VaultCredentialRecord {
  if (record.kind === 'grant') {
    return { kind: 'grant', payload: JSON.parse(JSON.stringify(record.payload)) as unknown }
  }
  return {
    kind: 'api-key',
    ...record.key === undefined ? {} : { key: record.key },
    ...record.env === undefined ? {} : { env: { ...record.env } },
  }
}

function toAllowedOAuthOrigin(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl === '') return undefined
  let url: URL
  try { url = new URL(rawUrl) } catch { return undefined }
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
    return url.origin
  }
  return undefined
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
      if (db === undefined) return { namedRefs: {}, credentialRecords: {} }
      const [byok, anon, named, recordsRaw] = await Promise.all([
        idbGet(db, KEY_BYOK), idbGet(db, KEY_ANON_TOKEN), idbGet(db, KEY_NAMED_REFS), idbGet(db, KEY_RECORDS),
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
      const credentialRecords: Record<string, VaultCredentialRecord> = {}
      if (isPlainRecord(recordsRaw)) {
        for (const [key, raw] of Object.entries(recordsRaw)) {
          if (!CREDENTIAL_KEY_PATTERN.test(key)) continue
          const record = normalizeCredentialRecord(raw)
          if (record !== undefined) credentialRecords[key] = record
        }
      }
      return {
        ...(typeof byok === 'string' && byok.length > 0 ? { byokApiKey: byok } : {}),
        ...(typeof anon === 'string' && anon.length > 0 ? { anonToken: anon } : {}),
        namedRefs,
        credentialRecords,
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
    credentialRecords: Object.fromEntries(Object.entries(current.credentialRecords).map(([key, record]) => [
      key, cloneCredentialRecord(record),
    ])),
  }
}

/** Read one persisted credential record from the private vault (deep JSON clone). */
export async function getCredentialRecord(key: string): Promise<VaultCredentialRecord | undefined> {
  if (!CREDENTIAL_KEY_PATTERN.test(key)) return undefined
  const record = (await loadSnapshot()).credentialRecords[key]
  return record === undefined ? undefined : cloneCredentialRecord(record)
}

/** Enumerate persisted credential record keys and tags without exposing payloads. */
export async function listCredentialRecords(): Promise<readonly { readonly key: string; readonly record: VaultCredentialRecord }[]> {
  const records = (await loadSnapshot()).credentialRecords
  return Object.keys(records).sort().flatMap(key => {
    const record = records[key]
    return record === undefined ? [] : [{ key, record: cloneCredentialRecord(record) }]
  })
}

/** Persist one credential record under the private vault's kv store (never the credentials file). */
export async function setCredentialRecord(key: string, record: VaultCredentialRecord): Promise<void> {
  if (!CREDENTIAL_KEY_PATTERN.test(key)) throw new TypeError(`Invalid credential record key: ${key}`)
  const normalized = normalizeCredentialRecord(record)
  if (normalized === undefined) throw new TypeError(`Invalid credential record for "${key}"`)
  const target = await loadSnapshot()
  target.credentialRecords[key] = normalized
  await persistKey(KEY_RECORDS, Object.fromEntries(Object.entries(target.credentialRecords).map(([name, value]) => [
    name, cloneCredentialRecord(value),
  ])))
}

/** Delete one credential record; returns whether an entry existed. */
export async function deleteCredentialRecord(key: string): Promise<boolean> {
  if (!CREDENTIAL_KEY_PATTERN.test(key)) throw new TypeError(`Invalid credential record key: ${key}`)
  const target = await loadSnapshot()
  if (!(key in target.credentialRecords)) return false
  delete target.credentialRecords[key]
  await persistKey(KEY_RECORDS, Object.fromEntries(Object.entries(target.credentialRecords).map(([name, value]) => [
    name, cloneCredentialRecord(value),
  ])))
  return true
}

/** Extract OAuth origins from persisted MCP grants scoped to configured server origins. */
export function extractOAuthOriginsFromRecords(
  records: Readonly<Record<string, VaultCredentialRecord>>,
  allowedServerOrigins: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>()
  for (const record of Object.values(records)) {
    if (record.kind !== 'grant') continue
    const payload = record.payload
    if (!isPlainRecord(payload) || payload.type !== 'mcp-oauth-grant' || typeof payload.serverUrl !== 'string') continue
    let serverOrigin: string
    try {
      const serverUrl = new URL(payload.serverUrl)
      if (serverUrl.protocol !== 'https:' && serverUrl.protocol !== 'http:') continue
      serverOrigin = serverUrl.origin
    } catch {
      continue
    }
    if (!allowedServerOrigins.has(serverOrigin)) continue
    let origins = result.get(serverOrigin)
    if (origins === undefined) {
      origins = []
      result.set(serverOrigin, origins)
    }
    const metadata = isPlainRecord(payload.metadata) ? payload.metadata : {}
    const candidates: unknown[] = [
      payload.issuer,
      metadata.token_endpoint,
      metadata.registration_endpoint,
      metadata.revocation_endpoint,
    ]
    for (const candidate of candidates) {
      if (origins.length >= 8) break
      const origin = toAllowedOAuthOrigin(candidate)
      if (origin !== undefined && !origins.includes(origin)) origins.push(origin)
    }
  }
  return result
}

/** Read persisted OAuth origins from the primed vault snapshot (sync, fail-closed). */
export function getPersistedOAuthOrigins(
  allowedServerOrigins: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
  return extractOAuthOriginsFromRecords(snapshot?.credentialRecords ?? {}, allowedServerOrigins)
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

