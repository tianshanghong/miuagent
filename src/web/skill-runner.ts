/**
 * Lazy Browser Skill Runner: parses GitHub skill links, fetches bounded
 * directory metadata from the same-origin discovery endpoint and pulls file
 * bodies directly from raw.githubusercontent.com, then renders the zero-click
 * safe launch card. Only loaded when `/app` has a non-empty `?skill=` parameter.
 */
import { parse as parseYaml } from 'yaml'
import type { PageToWorkerFrame } from '../shared/protocol.ts'
import type { EarlyAccessInterest, EarlyAccessLocale } from '../shared/early-access.ts'
import { buildSkillCollectionStarterPrompt, buildSkillDraftPrompt, buildSkillStarterPrompt } from '../shared/mcp-launch.ts'
import {
  GITHUB_OWNER_PATTERN,
  GITHUB_REF_PATTERN,
  GITHUB_REPO_PATTERN,
  SKILL_COLLECTION_DEFAULT_SELECT_MAX,
  SKILL_COLLECTION_MAX_SKILLS,
  SKILL_COLLECTION_MAX_TOTAL_BYTES,
  SKILL_MAX_FILES,
  SKILL_MAX_TOTAL_BYTES,
  SKILL_MD_MAX_BYTES,
  SKILL_RAW_FETCH_CONCURRENCY,
  SKILL_TREE_PATH,
  decodeUtf8TextStrict,
  encodeGitHubRepoPath,
  isValidSkillName,
  validateSkillInstallPayload,
  validateSkillRelativePath,
  type SkillCollectionTreeEntry,
  type SkillFilePayload,
} from '../shared/skill-validation.ts'
import {
  mountSkillCollectionModal,
  type SkillCollectionAvailableSkill,
  type SkillCollectionBundle,
  type SkillCollectionFile,
  type SkillCollectionModalHandle,
  type SkillCollectionRowView,
  type SkillCollectionUnavailableReason,
  type SkillCollectionUnavailableSkill,
  type SkillCollectionViewState,
} from './skill-collection-ui.ts'

export { mountSkillCollectionModal } from './skill-collection-ui.ts'
export type {
  SkillCollectionAvailableSkill,
  SkillCollectionBundle,
  SkillCollectionFile,
  SkillCollectionRowView,
  SkillCollectionUnavailableReason,
  SkillCollectionUnavailableSkill,
  SkillCollectionViewState,
} from './skill-collection-ui.ts'

// ── Errors & public types ───────────────────────────────────────────────────

export type SkillRunnerErrorCode =
  | 'invalid_url'
  | 'not_found'
  | 'missing_skill_md'
  | 'invalid_skill'
  | 'limit_exceeded'
  | 'rate_limit'
  | 'network_error'
  | 'http_error'

export class SkillRunnerError extends Error {
  override readonly name = 'SkillRunnerError'

  constructor(readonly code: SkillRunnerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
  }
}

export interface GitHubSkillSpec {
  readonly owner: string
  readonly repo: string
  readonly ref: string | undefined
  readonly dirPath: string
}

export interface ParsedSkillMd {
  readonly name: string
  readonly description: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface SkillBundleFile {
  readonly path: string
  readonly content: string
  readonly bytes: number
}

export interface SkillBundle {
  readonly name: string
  readonly description: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly files: readonly SkillBundleFile[]
  readonly totalBytes: number
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly dirPath: string
  readonly sourceUrl: string
  readonly partial: boolean
  readonly partialReason?: 'rate_limit'
  readonly skippedFiles: readonly string[]
}

/** Build the copyable Markdown badge for a fetched skill bundle. */
export function buildSkillBadgeMarkdown(
  bundle: Pick<SkillBundle, 'owner' | 'repo' | 'ref' | 'dirPath'>,
  origin = 'https://miuagent.com',
): string {
  const ghPath = bundle.dirPath === ''
    ? `${bundle.owner}/${bundle.repo}/${bundle.ref}`
    : `${bundle.owner}/${bundle.repo}/${bundle.ref}/${bundle.dirPath}`
  return `[![Run in miuAgent](${origin}/badge-run-skill.svg)](${origin}/app?skill=${ghPath})`
}

export interface FetchSkillBundleOptions {
  readonly fetch?: typeof fetch
  readonly signal?: AbortSignal
  readonly reload?: boolean
  readonly timeoutMs?: number
}

const TIMEOUT_MS = 8_000
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u

function invalidUrl(message: string): never {
  throw new SkillRunnerError('invalid_url', message)
}

function decodePathSegment(raw: string): string {
  if (raw === '') invalidUrl('Empty path segment')
  if (CONTROL_CHAR.test(raw) || raw.includes('\\')) invalidUrl('Invalid path segment')
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    invalidUrl('Malformed percent encoding')
  }
  if (decoded === '' || decoded === '.' || decoded === '..') invalidUrl('Traversal segment rejected')
  if (decoded.startsWith('.')) invalidUrl('Hidden dot segment rejected')
  if (CONTROL_CHAR.test(decoded) || decoded.includes('/') || decoded.includes('\\')) {
    invalidUrl('Encoded path separator rejected')
  }
  return decoded
}

function validateOwner(owner: string): string {
  if (owner.length < 1 || owner.length > 39 || !GITHUB_OWNER_PATTERN.test(owner)) invalidUrl('Invalid GitHub owner')
  return owner
}

function validateRepo(repo: string): string {
  if (repo.length < 1 || repo.length > 100 || repo === '.' || repo === '..' || !GITHUB_REPO_PATTERN.test(repo)) {
    invalidUrl('Invalid GitHub repository')
  }
  return repo
}

function validateRef(ref: string): string {
  if (ref.length < 1 || ref.length > 128 || !GITHUB_REF_PATTERN.test(ref)) invalidUrl('Invalid Git ref')
  return ref
}

function validateDirSegments(segments: readonly string[]): string {
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.startsWith('.')) {
      invalidUrl('Invalid directory segment')
    }
  }
  const dirPath = segments.join('/')
  if (dirPath.length > 512 || segments.length > 16) invalidUrl('Directory path is too long')
  return dirPath
}

function validateShorthandSegment(raw: string, label: string): string {
  if (raw === '' || raw === '.' || raw === '..') invalidUrl(`Invalid ${label}`)
  if (CONTROL_CHAR.test(raw) || /[\\?#]/u.test(raw)) invalidUrl(`Invalid ${label}`)
  if (raw.startsWith('.')) invalidUrl('Hidden dot segment rejected')
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    invalidUrl('Malformed percent encoding')
  }
  if (decoded === '' || decoded === '.' || decoded === '..') invalidUrl('Traversal segment rejected')
  if (decoded.startsWith('.')) invalidUrl('Hidden dot segment rejected')
  if (CONTROL_CHAR.test(decoded) || /[\\/?#]/u.test(decoded)) invalidUrl('Invalid encoded segment')
  return decoded
}

/** Normalize a GitHub skill link into repository coordinates. */
export function parseGitHubSkillSpec(raw: string): GitHubSkillSpec {
  if (typeof raw !== 'string') invalidUrl('Skill link must be a string')
  let trimmed = raw.trim()
  if (trimmed === '') invalidUrl('Empty skill link')
  trimmed = trimmed.replace(/\/+$/u, '')
  if (trimmed === '') invalidUrl('Empty skill link')
  if (CONTROL_CHAR.test(trimmed)) invalidUrl('Control characters are not allowed')

  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(trimmed) || trimmed.includes('://')
  if (!hasScheme) {
    if (trimmed.includes('\\')) invalidUrl('Backslashes are not allowed')
    const segments = trimmed.split('/')
    if (segments.some(segment => segment === '')) invalidUrl('Empty path segment')
    if (segments.length < 2) invalidUrl('Expected owner/repo')
    const owner = validateOwner(validateShorthandSegment(segments[0] as string, 'owner'))
    const repo = validateRepo(validateShorthandSegment(segments[1] as string, 'repository'))
    if (segments.length === 2) return { owner, repo, ref: undefined, dirPath: '' }
    const ref = validateRef(validateShorthandSegment(segments[2] as string, 'ref'))
    const dirSegments = segments.slice(3).map(segment => validateShorthandSegment(segment, 'directory segment'))
    return { owner, repo, ref, dirPath: validateDirSegments(dirSegments) }
  }

  if (!/^https:\/\//iu.test(trimmed)) invalidUrl('Only https GitHub links are accepted')
  const hostEnd = trimmed.indexOf('://') + 3
  const pathStart = trimmed.indexOf('/', hostEnd)
  const rawPath = pathStart < 0 ? '' : trimmed.slice(pathStart)
  const rawPathOnly = rawPath.split(/[?#]/u)[0] ?? ''
  for (const rawSegment of rawPathOnly.split('/').slice(1)) {
    if (rawSegment === '.' || rawSegment === '..') invalidUrl('Traversal segment rejected')
    if (/^%2e(?:%2e)?$/iu.test(rawSegment)) invalidUrl('Percent-encoded traversal rejected')
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    invalidUrl('Malformed URL')
  }
  if (url.protocol !== 'https:') invalidUrl('Only https GitHub links are accepted')
  if (url.username !== '' || url.password !== '') invalidUrl('Userinfo is not allowed')
  if (url.port !== '' && url.port !== '443') invalidUrl('Non-default ports are not allowed')
  if (url.search !== '' || url.hash !== '') invalidUrl('URL query and fragment are not allowed')
  const host = url.hostname.toLowerCase()
  if (host !== 'github.com' && host !== 'raw.githubusercontent.com') {
    invalidUrl('Only github.com and raw.githubusercontent.com URLs are accepted')
  }
  const rawSegments = url.pathname.split('/')
  if (rawSegments[0] !== '' || rawPathOnly.split('/').slice(1).some(part => part === '')) {
    invalidUrl('Empty path segment')
  }
  const segments = rawSegments.slice(1).map(decodePathSegment)
  if (segments.length < 2) invalidUrl('Expected owner and repository')
  const owner = validateOwner(segments[0] as string)
  const repo = validateRepo(segments[1] as string)

  if (host === 'raw.githubusercontent.com') {
    if (segments.length < 4) invalidUrl('Raw links require owner/repo/ref/path/SKILL.md')
    const ref = validateRef(segments[2] as string)
    const rest = segments.slice(3)
    if (rest[rest.length - 1] !== 'SKILL.md') invalidUrl('Raw links must point to SKILL.md')
    const dirPath = validateDirSegments(rest.slice(0, -1))
    return { owner, repo, ref, dirPath }
  }

  if (segments.length === 2) return { owner, repo, ref: undefined, dirPath: '' }
  const kind = segments[2]
  if (kind === 'tree') {
    if (segments.length < 4) invalidUrl('GitHub tree links require a ref')
    const ref = validateRef(segments[3] as string)
    const dirPath = validateDirSegments(segments.slice(4))
    return { owner, repo, ref, dirPath }
  }
  if (kind === 'blob') {
    if (segments.length < 5) invalidUrl('GitHub blob links require a ref and SKILL.md')
    const ref = validateRef(segments[3] as string)
    const rest = segments.slice(4)
    if (rest[rest.length - 1] !== 'SKILL.md') invalidUrl('Blob links must point to SKILL.md')
    const dirPath = validateDirSegments(rest.slice(0, -1))
    return { owner, repo, ref, dirPath }
  }
  invalidUrl('Unsupported GitHub URL form')
}

// ── Frontmatter validation (mirrors dsh-skill-filesystem) ──────────────────

function invalidSkill(message: string): never {
  throw new SkillRunnerError('invalid_skill', message)
}

function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/u, '')
    if (line === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
  return undefined
}

function rejectLegacyInvocationKey(data: Record<string, unknown>, legacy: string, canonical: string): void {
  if (Object.hasOwn(data, legacy)) {
    invalidSkill(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
  }
}

function frontmatterBoolean(data: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(data, key)) return undefined
  const value = data[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
      default:
        break
    }
  }
  return invalidSkill(`frontmatter field "${key}" must be a boolean`)
}

/** Parse SKILL.md YAML frontmatter with the same invariants as upstream. */
export function parseAndValidateSkillMd(content: string): ParsedSkillMd {
  if (typeof content !== 'string') invalidSkill('SKILL.md must be text')
  const firstLineEnd = content.indexOf('\n')
  if (firstLineEnd < 0) invalidSkill('SKILL.md is missing YAML frontmatter')
  const firstLine = content.slice(0, firstLineEnd).replace(/\r$/u, '')
  if (firstLine !== '---') invalidSkill('SKILL.md must start with YAML frontmatter')
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(content, start)
  if (closing === undefined) invalidSkill('SKILL.md frontmatter is not closed')
  const yamlText = content.slice(start, closing.start)
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch (error) {
    invalidSkill(`Invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    invalidSkill('SKILL.md frontmatter must be a mapping')
  }
  const data = parsed as Record<string, unknown>
  const name = data.name
  const description = data.description
  if (typeof name !== 'string' || name.length === 0) invalidSkill('frontmatter requires name')
  if (typeof description !== 'string' || description.length === 0) invalidSkill('frontmatter requires description')
  if (!isValidSkillName(name)) invalidSkill(`Invalid skill name "${name}"`)
  rejectLegacyInvocationKey(data, 'disableModelInvocation', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'modelInvocable', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'userInvocable', 'user-invocable')
  const disableModelInvocation = frontmatterBoolean(data, 'disable-model-invocation')
  const userInvocable = frontmatterBoolean(data, 'user-invocable')
  return {
    name,
    description,
    modelInvocable: disableModelInvocation !== true,
    userInvocable: userInvocable !== false,
  }
}

// ── GitHub discovery + raw data fetch ───────────────────────────────────────

function isRateLimited(response: Response): boolean {
  return response.status === 429
    || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
}

async function readTreeErrorCode(response: Response): Promise<string | undefined> {
  try {
    const parsed = await response.json() as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const error = (parsed as { error?: unknown }).error
    if (error === null || typeof error !== 'object' || Array.isArray(error)) return undefined
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

export type SkillRequestFn = (url: string, signal?: AbortSignal) => Promise<Response>

function createSkillRequest(fetchImpl: typeof fetch, cacheMode: RequestCache, timeoutMs: number): SkillRequestFn {
  return async (url: string, signal?: AbortSignal): Promise<Response> => {
    if (signal?.aborted === true) throw new SkillRunnerError('network_error', 'Skill fetch aborted')
    const controller = new AbortController()
    let timedOut = false
    const onOuterAbort = (): void => { controller.abort() }
    signal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      return await fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: cacheMode,
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof SkillRunnerError) throw error
      const message = timedOut
        ? `Skill request timed out after ${String(timeoutMs)}ms`
        : error instanceof Error ? error.message : String(error)
      throw new SkillRunnerError('network_error', message, { cause: error })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onOuterAbort)
    }
  }
}

/** Run async work with a fixed concurrency bound while preserving result order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  if (items.length === 0) return results
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency), items.length))
  let next = 0
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      if (signal?.aborted === true) throw new SkillRunnerError('network_error', 'Skill fetch aborted')
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index] as T, index)
    }
  })
  await Promise.all(workers)
  return results
}

export interface FetchSkillFilesOptions {
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly basePath: string
  readonly files: readonly string[]
  readonly skippedFiles?: readonly string[]
  readonly signal?: AbortSignal
  readonly request?: SkillRequestFn
  readonly fetch?: typeof fetch
  readonly reload?: boolean
  readonly timeoutMs?: number
}

export interface FetchSkillFilesResult {
  readonly files: readonly SkillBundleFile[]
  readonly skippedFiles: readonly string[]
  readonly totalBytes: number
}

type SingleFileFetchResult =
  | { readonly kind: 'file'; readonly path: string; readonly content: string; readonly bytes: number }
  | { readonly kind: 'skipped'; readonly path: string }

/** Single source of raw file fetching: bounded concurrency, Content-Length precheck, deterministic order. */
export async function fetchSkillFiles(options: FetchSkillFilesOptions): Promise<FetchSkillFilesResult> {
  const encoder = new TextEncoder()
  const requestImpl: SkillRequestFn = options.request ?? createSkillRequest(
    options.fetch ?? globalThis.fetch.bind(globalThis),
    options.reload === true ? 'reload' : 'default',
    options.timeoutMs ?? TIMEOUT_MS,
  )
  const fetched = await mapWithConcurrency(
    options.files,
    SKILL_RAW_FETCH_CONCURRENCY,
    async (relPath): Promise<SingleFileFetchResult> => {
      const repoPath = options.basePath === ''
        ? relPath
        : `${options.basePath}/${relPath}`
      const rawUrl = `https://raw.githubusercontent.com/${options.owner}/${options.repo}/${encodeURIComponent(options.ref)}/${encodeGitHubRepoPath(repoPath)}`
      let response: Response
      try {
        response = await requestImpl(rawUrl, options.signal)
      } catch (error) {
        if (error instanceof SkillRunnerError) throw error
        throw new SkillRunnerError('network_error', error instanceof Error ? error.message : String(error), { cause: error })
      }
      if (options.signal?.aborted === true) throw new SkillRunnerError('network_error', 'Skill fetch aborted')
      if (!response.ok) {
        if (relPath === 'SKILL.md') {
          throw new SkillRunnerError(
            response.status === 404 ? 'not_found' : 'http_error',
            `Could not fetch SKILL.md (${String(response.status)})`,
          )
        }
        return { kind: 'skipped', path: relPath }
      }
      const contentLengthHeader = response.headers.get('content-length')
      const declaredLength = contentLengthHeader === null ? undefined : Number(contentLengthHeader)
      if (declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength >= 0) {
        if (relPath === 'SKILL.md' && declaredLength > SKILL_MD_MAX_BYTES) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          throw new SkillRunnerError('limit_exceeded', 'SKILL.md exceeds the size limit')
        }
        if (relPath !== 'SKILL.md' && declaredLength > SKILL_MAX_TOTAL_BYTES) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          return { kind: 'skipped', path: relPath }
        }
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (relPath === 'SKILL.md' && bytes.byteLength > SKILL_MD_MAX_BYTES) {
        throw new SkillRunnerError('limit_exceeded', 'SKILL.md exceeds the size limit')
      }
      if (relPath !== 'SKILL.md' && bytes.byteLength > SKILL_MAX_TOTAL_BYTES) {
        return { kind: 'skipped', path: relPath }
      }
      const content = decodeUtf8TextStrict(bytes)
      if (content === null) {
        if (relPath === 'SKILL.md') invalidSkill('SKILL.md is not valid UTF-8 text')
        return { kind: 'skipped', path: relPath }
      }
      return { kind: 'file', path: relPath, content, bytes: bytes.byteLength }
    },
    options.signal,
  )
  const accepted: SkillBundleFile[] = []
  const skipped: string[] = options.skippedFiles === undefined ? [] : [...options.skippedFiles]
  let totalBytes = 0
  for (const result of fetched) {
    if (result.kind === 'skipped') {
      skipped.push(result.path)
      continue
    }
    totalBytes += encoder.encode(result.content).byteLength
    if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
      throw new SkillRunnerError('limit_exceeded', `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes`)
    }
    accepted.push({ path: result.path, content: result.content, bytes: result.bytes })
  }
  return { files: accepted, skippedFiles: [...new Set(skipped)], totalBytes }
}

interface ValidatedSkillTree {
  readonly ref: string
  readonly files: readonly string[]
  readonly skippedFiles: readonly string[]
}

function validateSkillTreePayload(raw: unknown): ValidatedSkillTree {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    invalidSkill('Skill tree response must be a JSON object')
  }
  const payload = raw as Record<string, unknown>
  const ref = payload.ref
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128 || !GITHUB_REF_PATTERN.test(ref)) {
    invalidSkill('Skill tree response has an invalid ref')
  }
  const rawFiles = payload.files
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    invalidSkill('Skill tree response must list files')
  }
  if (rawFiles.length > SKILL_MAX_FILES) {
    throw new SkillRunnerError('limit_exceeded', `Skill may contain at most ${String(SKILL_MAX_FILES)} files`)
  }
  const seen = new Set<string>()
  const files: string[] = []
  for (const item of rawFiles) {
    if (typeof item !== 'string' || validateSkillRelativePath(item) !== item) {
      invalidSkill('Skill tree response has an invalid file path')
    }
    if (seen.has(item)) invalidSkill('Skill tree response has duplicate file paths')
    seen.add(item)
    files.push(item)
  }
  if (!seen.has('SKILL.md')) invalidSkill('Skill tree response is missing SKILL.md')
  const skillIndex = files.indexOf('SKILL.md')
  if (skillIndex > 0) {
    files.splice(skillIndex, 1)
    files.unshift('SKILL.md')
  }
  let skippedFiles: string[] = []
  if (payload.skippedFiles !== undefined) {
    if (!Array.isArray(payload.skippedFiles) || payload.skippedFiles.some(item => typeof item !== 'string')) {
      invalidSkill('Skill tree response has invalid skippedFiles')
    }
    skippedFiles = payload.skippedFiles as string[]
  }
  return { ref, files, skippedFiles }
}

interface ValidatedSkillCollectionTree {
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly dirPath: string
  readonly skills: readonly SkillCollectionTreeEntry[]
  readonly totalFound: number
  readonly truncated: boolean
}

function validateCollectionTreePayload(raw: unknown): ValidatedSkillCollectionTree {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    invalidSkill('Skill collection tree response must be a JSON object')
  }
  const payload = raw as Record<string, unknown>
  if (payload.kind !== 'collection') invalidSkill('Skill collection tree response has an invalid kind')
  const owner = payload.owner
  const repo = payload.repo
  const ref = payload.ref
  const dirPath = payload.dirPath
  if (typeof owner !== 'string' || typeof repo !== 'string' || typeof ref !== 'string' || typeof dirPath !== 'string') {
    invalidSkill('Skill collection tree response has invalid coordinates')
  }
  if (!GITHUB_OWNER_PATTERN.test(owner) || !GITHUB_REPO_PATTERN.test(repo)) {
    invalidSkill('Skill collection tree response has invalid repository coordinates')
  }
  if (dirPath !== '' && (dirPath.length > 1024 || dirPath.includes('\\') || /[\u0000-\u001f\u007f]/u.test(dirPath)
    || dirPath.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || segment.startsWith('.')))) {
    invalidSkill('Skill collection tree response has an invalid dirPath')
  }
  if (ref.length === 0 || ref.length > 128 || !GITHUB_REF_PATTERN.test(ref)) invalidSkill('Skill collection tree response has an invalid ref')
  if (typeof payload.totalFound !== 'number' || !Number.isInteger(payload.totalFound) || payload.totalFound < 0) {
    invalidSkill('Skill collection tree response has an invalid totalFound')
  }
  if (typeof payload.truncated !== 'boolean') invalidSkill('Skill collection tree response has an invalid truncated flag')
  if (!Array.isArray(payload.skills)) invalidSkill('Skill collection tree response must list skills')
  if (payload.skills.length > SKILL_COLLECTION_MAX_SKILLS) invalidSkill('Skill collection tree response has too many skills')
  if (payload.totalFound < payload.skills.length) invalidSkill('Skill collection tree response has an invalid totalFound')
  const seenRelDirs = new Set<string>()
  const skills: SkillCollectionTreeEntry[] = []
  for (const rawSkill of payload.skills) {
    if (rawSkill === null || typeof rawSkill !== 'object' || Array.isArray(rawSkill)) {
      invalidSkill('Skill collection tree response has an invalid skill')
    }
    const skill = rawSkill as Record<string, unknown>
    if (typeof skill.relDir !== 'string' || validateSkillRelativePath(skill.relDir) !== skill.relDir) {
      invalidSkill('Skill collection tree response has an invalid relDir')
    }
    if (skill.relDir.split('/').length > 3 || seenRelDirs.has(skill.relDir)) {
      invalidSkill('Skill collection tree response has duplicate or deep relDir')
    }
    seenRelDirs.add(skill.relDir)
    if (skill.eligible === true) {
      if (!Array.isArray(skill.files) || skill.files.length === 0 || skill.files.length > SKILL_MAX_FILES
        || !skill.files.every(item => typeof item === 'string' && validateSkillRelativePath(item) === item)
        || new Set(skill.files).size !== skill.files.length
        || !skill.files.includes('SKILL.md')) {
        invalidSkill('Skill collection tree response has invalid files')
      }
      if (!Array.isArray(skill.skippedFiles)
        || !skill.skippedFiles.every(item => typeof item === 'string' && validateSkillRelativePath(item) === item)
        || new Set(skill.skippedFiles).size !== skill.skippedFiles.length) {
        invalidSkill('Skill collection tree response has invalid skippedFiles')
      }
      if (typeof skill.knownBytes !== 'number' || !Number.isFinite(skill.knownBytes) || skill.knownBytes < 0
        || skill.knownBytes > SKILL_MAX_TOTAL_BYTES) {
        invalidSkill('Skill collection tree response has invalid knownBytes')
      }
      skills.push({
        relDir: skill.relDir,
        eligible: true,
        files: skill.files as string[],
        skippedFiles: skill.skippedFiles as string[],
        knownBytes: skill.knownBytes,
      })
    } else if (skill.eligible === false) {
      const reason = skill.reason
      if (reason !== 'skill_md_too_large' && reason !== 'too_many_files' && reason !== 'too_large') {
        invalidSkill('Skill collection tree response has an invalid ineligible reason')
      }
      if (typeof skill.fileCount !== 'number' || !Number.isFinite(skill.fileCount) || skill.fileCount < 0
        || typeof skill.knownBytes !== 'number' || !Number.isFinite(skill.knownBytes) || skill.knownBytes < 0) {
        invalidSkill('Skill collection tree response has invalid ineligible counts')
      }
      skills.push({
        relDir: skill.relDir,
        eligible: false,
        reason,
        fileCount: skill.fileCount,
        knownBytes: skill.knownBytes,
      })
    } else {
      invalidSkill('Skill collection tree response has an invalid eligible flag')
    }
  }
  return {
    owner,
    repo,
    ref,
    dirPath,
    skills,
    totalFound: payload.totalFound,
    truncated: payload.truncated,
  }
}

function baseName(relDir: string): string {
  const parts = relDir.split('/')
  return parts[parts.length - 1] ?? relDir
}

function joinBasePath(a: string, b: string): string {
  if (a === '') return b
  if (b === '') return a
  return `${a}/${b}`
}

function collectionPreviewErrorReason(error: unknown): SkillCollectionUnavailableReason {
  if (error instanceof SkillRunnerError) {
    if (error.code === 'limit_exceeded') return 'skill_md_too_large'
    if (error.code === 'invalid_skill') return 'invalid_skill'
  }
  return 'fetch_failed'
}

export type SkillLaunchPayload =
  | { readonly kind: 'single'; readonly bundle: SkillBundle }
  | { readonly kind: 'collection'; readonly collection: SkillCollectionBundle }

interface CollectionPreviewAvailable {
  readonly kind: 'available'
  readonly skill: SkillCollectionAvailableSkill
  readonly entry: Extract<SkillCollectionTreeEntry, { eligible: true }>
}

interface CollectionPreviewUnavailable {
  readonly kind: 'unavailable'
  readonly skill: SkillCollectionUnavailableSkill
}

type CollectionPreviewResult = CollectionPreviewAvailable | CollectionPreviewUnavailable

/** Fetch and validate either one skill or a GitHub skill collection. */
export async function fetchGitHubSkillLaunch(
  rawGh: string,
  options: FetchSkillBundleOptions = {},
): Promise<SkillLaunchPayload> {
  const spec = parseGitHubSkillSpec(rawGh)
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const cacheMode: RequestCache = options.reload === true ? 'reload' : 'default'
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const request = createSkillRequest(fetchImpl, cacheMode, timeoutMs)

  async function fallbackRateLimit(): Promise<SkillLaunchPayload> {
    const refForRaw = spec.ref ?? 'HEAD'
    const repoPath = spec.dirPath === '' ? 'SKILL.md' : `${spec.dirPath}/SKILL.md`
    const url = `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodeURIComponent(refForRaw)}/${encodeGitHubRepoPath(repoPath)}`
    let response: Response
    try {
      response = await request(url, options.signal)
    } catch (error) {
      throw new SkillRunnerError('rate_limit', 'GitHub rate limit fallback failed', { cause: error })
    }
    if (!response.ok) {
      throw new SkillRunnerError('rate_limit', 'GitHub rate limit fallback could not fetch SKILL.md')
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > SKILL_MD_MAX_BYTES) {
      throw new SkillRunnerError('rate_limit', 'Fallback SKILL.md exceeds the size limit')
    }
    const content = decodeUtf8TextStrict(bytes)
    if (content === null) {
      throw new SkillRunnerError('rate_limit', 'Fallback SKILL.md is not text')
    }
    let parsed: ParsedSkillMd
    try {
      parsed = parseAndValidateSkillMd(content)
      const validation = validateSkillInstallPayload(parsed.name, [{ path: 'SKILL.md', content }])
      if (!validation.ok) throw new Error(validation.message)
    } catch (error) {
      throw new SkillRunnerError('rate_limit', 'Fallback SKILL.md failed validation', { cause: error })
    }
    const encodedDir = encodeGitHubRepoPath(spec.dirPath)
    const sourceUrl = `https://github.com/${spec.owner}/${spec.repo}/tree/${encodeURIComponent(refForRaw)}${encodedDir === '' ? '' : `/${encodedDir}`}`
    return {
      kind: 'single',
      bundle: {
        name: parsed.name,
        description: parsed.description,
        modelInvocable: parsed.modelInvocable,
        userInvocable: parsed.userInvocable,
        files: [{ path: 'SKILL.md', content, bytes: bytes.byteLength }],
        totalBytes: bytes.byteLength,
        owner: spec.owner,
        repo: spec.repo,
        ref: refForRaw,
        dirPath: spec.dirPath,
        sourceUrl,
        partial: true,
        partialReason: 'rate_limit',
        skippedFiles: [],
      },
    }
  }

  const params = new URLSearchParams({ owner: spec.owner, repo: spec.repo })
  if (spec.ref !== undefined) params.set('ref', spec.ref)
  if (spec.dirPath !== '') params.set('path', spec.dirPath)
  const treeUrl = `${SKILL_TREE_PATH}?${params.toString()}`
  const treeResponse = await request(treeUrl, options.signal)
  if (treeResponse.status === 404) {
    throw new SkillRunnerError('not_found', 'GitHub skill folder was not found')
  }
  if (isRateLimited(treeResponse)) return await fallbackRateLimit()
  if (treeResponse.status === 400) {
    throw new SkillRunnerError('invalid_url', 'GitHub skill coordinates were rejected')
  }
  if (treeResponse.status === 422) {
    const code = await readTreeErrorCode(treeResponse)
    if (code === 'limit_exceeded') {
      throw new SkillRunnerError('limit_exceeded', 'Skill exceeds discovery limits')
    }
    if (code === 'missing_skill_md') {
      throw new SkillRunnerError('missing_skill_md', 'No SKILL.md was found in this GitHub directory.')
    }
    throw new SkillRunnerError('invalid_skill', 'Skill tree response was rejected')
  }
  if (!treeResponse.ok) {
    throw new SkillRunnerError('http_error', `Skill tree returned ${String(treeResponse.status)}`)
  }
  let treePayload: unknown
  try {
    treePayload = await treeResponse.json() as unknown
  } catch {
    invalidSkill('Skill tree returned invalid JSON')
  }

  if (treePayload !== null && typeof treePayload === 'object' && !Array.isArray(treePayload)
    && (treePayload as { kind?: unknown }).kind === 'collection') {
    const tree = validateCollectionTreePayload(treePayload)
    const entries = tree.skills
    if (entries.length === 0) {
      if (tree.truncated) {
        throw new SkillRunnerError('limit_exceeded', 'Skill collection tree is truncated; link a skill subdirectory directly')
      }
      throw new SkillRunnerError('missing_skill_md', 'No SKILL.md was found in this GitHub directory.')
    }
    const encoder = new TextEncoder()
    const results = await mapWithConcurrency(
      entries,
      SKILL_RAW_FETCH_CONCURRENCY,
      async (entry): Promise<CollectionPreviewResult> => {
        if (!entry.eligible) {
          return {
            kind: 'unavailable',
            skill: {
              relDir: entry.relDir,
              name: baseName(entry.relDir),
              reason: entry.reason,
              fileCount: entry.fileCount,
              knownBytes: entry.knownBytes,
            },
          }
        }
        try {
          const skillBasePath = joinBasePath(spec.dirPath, entry.relDir)
          const skillMdResult = await fetchSkillFiles({
            owner: spec.owner,
            repo: spec.repo,
            ref: tree.ref,
            basePath: skillBasePath,
            files: ['SKILL.md'],
            skippedFiles: [],
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            request,
          })
          const skillMdFile = skillMdResult.files.find(file => file.path === 'SKILL.md')
          if (skillMdFile === undefined) invalidSkill('SKILL.md was not loaded')
          const parsedMd = parseAndValidateSkillMd(skillMdFile.content)
          return {
            kind: 'available',
            entry,
            skill: {
              relDir: entry.relDir,
              name: parsedMd.name,
              description: parsedMd.description,
              modelInvocable: parsedMd.modelInvocable,
              userInvocable: parsedMd.userInvocable,
              files: entry.files,
              skippedFiles: entry.skippedFiles,
              knownBytes: entry.knownBytes,
              skillMd: skillMdFile.content,
              skillMdBytes: skillMdFile.bytes,
            },
          }
        } catch (error) {
          if (options.signal?.aborted === true) throw error
          return {
            kind: 'unavailable',
            skill: {
              relDir: entry.relDir,
              name: baseName(entry.relDir),
              reason: collectionPreviewErrorReason(error),
              ...(entry.eligible ? { fileCount: entry.files.length } : {}),
              knownBytes: entry.knownBytes,
            },
          }
        }
      },
      options.signal,
    )

    const orderedResults = results.slice().sort((a, b) =>
      a.skill.relDir < b.skill.relDir ? -1 : a.skill.relDir > b.skill.relDir ? 1 : 0)
    const seenNames = new Set<string>()
    const available: SkillCollectionAvailableSkill[] = []
    const previewByRelDir = new Map<string, CollectionPreviewAvailable>()
    const unavailable: SkillCollectionUnavailableSkill[] = []
    for (const result of orderedResults) {
      if (result.kind === 'unavailable') {
        unavailable.push(result.skill)
        continue
      }
      if (seenNames.has(result.skill.name)) {
        unavailable.push({
          relDir: result.skill.relDir,
          name: result.skill.name,
          reason: 'duplicate_name',
          fileCount: result.entry.files.length,
          knownBytes: result.entry.knownBytes,
        })
        continue
      }
      seenNames.add(result.skill.name)
      available.push(result.skill)
      previewByRelDir.set(result.skill.relDir, result)
    }
    if (available.length === 0 && unavailable.length === 0) {
      throw new SkillRunnerError('missing_skill_md', 'No SKILL.md was found in this GitHub directory.')
    }
    const truncatedCollection = tree.truncated
    if (available.length === 1 && unavailable.length === 0 && !truncatedCollection) {
      const first = available[0] as SkillCollectionAvailableSkill
      const preview = previewByRelDir.get(first.relDir) as CollectionPreviewAvailable
      try {
        const skillBasePath = joinBasePath(spec.dirPath, first.relDir)
        const companions = await fetchSkillFiles({
          owner: spec.owner,
          repo: spec.repo,
          ref: tree.ref,
          basePath: skillBasePath,
          files: first.files.filter(path => path !== 'SKILL.md'),
          skippedFiles: first.skippedFiles,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          request,
        })
        const allFiles: SkillBundleFile[] = [
          { path: 'SKILL.md', content: first.skillMd, bytes: first.skillMdBytes },
          ...companions.files,
        ]
        const totalBytes = encoder.encode(first.skillMd).byteLength + companions.totalBytes
        if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
          throw new SkillRunnerError('limit_exceeded', `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes`)
        }
        const validation = validateSkillInstallPayload(first.name, allFiles.map(file => ({
          path: file.path,
          content: file.content,
        })))
        if (!validation.ok) {
          throw new SkillRunnerError(validation.code === 'too_large' ? 'limit_exceeded' : 'invalid_skill', validation.message)
        }
        const encodedDir = encodeGitHubRepoPath(preview.skill.relDir === '' ? spec.dirPath : skillBasePath)
        const sourceUrl = `https://github.com/${spec.owner}/${spec.repo}/tree/${encodeURIComponent(tree.ref)}${encodedDir === '' ? '' : `/${encodedDir}`}`
        return {
          kind: 'single',
          bundle: {
            name: first.name,
            description: first.description,
            modelInvocable: first.modelInvocable,
            userInvocable: first.userInvocable,
            files: allFiles,
            totalBytes,
            owner: spec.owner,
            repo: spec.repo,
            ref: tree.ref,
            dirPath: skillBasePath,
            sourceUrl,
            partial: false,
            skippedFiles: [...new Set(companions.skippedFiles)],
          },
        }
      } catch (error) {
        const reason = error instanceof SkillRunnerError && error.code === 'limit_exceeded'
          ? 'too_large'
          : collectionPreviewErrorReason(error)
        return {
          kind: 'collection',
          collection: {
            owner: spec.owner,
            repo: spec.repo,
            ref: tree.ref,
            dirPath: spec.dirPath,
            totalFound: tree.totalFound,
            truncated: truncatedCollection,
            available: [],
            unavailable: [{
              relDir: first.relDir,
              name: first.name,
              reason,
              fileCount: first.files.length,
              knownBytes: first.knownBytes,
            }],
          },
        }
      }
    }
    return {
      kind: 'collection',
      collection: {
        owner: spec.owner,
        repo: spec.repo,
        ref: tree.ref,
        dirPath: spec.dirPath,
        totalFound: tree.totalFound,
        truncated: truncatedCollection,
        available,
        unavailable,
      },
    }
  }

  const tree = validateSkillTreePayload(treePayload)
  const resolvedRef = tree.ref
  const fetched = await fetchSkillFiles({
    owner: spec.owner,
    repo: spec.repo,
    ref: resolvedRef,
    basePath: spec.dirPath,
    files: tree.files,
    skippedFiles: tree.skippedFiles,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    request,
  })
  const accepted = [...fetched.files]
  const skillMd = accepted.find(file => file.path === 'SKILL.md')
  if (skillMd === undefined) invalidSkill('SKILL.md was not loaded')
  const parsed = parseAndValidateSkillMd(skillMd.content)
  const validation = validateSkillInstallPayload(parsed.name, accepted)
  if (!validation.ok) {
    throw new SkillRunnerError(
      validation.code === 'too_large' ? 'limit_exceeded' : 'invalid_skill',
      validation.message,
    )
  }
  const encodedDir = encodeGitHubRepoPath(spec.dirPath)
  const sourceUrl = `https://github.com/${spec.owner}/${spec.repo}/tree/${encodeURIComponent(resolvedRef)}${encodedDir === '' ? '' : `/${encodedDir}`}`
  return {
    kind: 'single',
    bundle: {
      name: parsed.name,
      description: parsed.description,
      modelInvocable: parsed.modelInvocable,
      userInvocable: parsed.userInvocable,
      files: accepted,
      totalBytes: fetched.totalBytes,
      owner: spec.owner,
      repo: spec.repo,
      ref: resolvedRef,
      dirPath: spec.dirPath,
      sourceUrl,
      partial: false,
      skippedFiles: [...new Set(fetched.skippedFiles)],
    },
  }
}

/** Backwards-compatible single-skill fetch; throws when the link points to a collection. */
export async function fetchGitHubSkillBundle(
  rawGh: string,
  options: FetchSkillBundleOptions = {},
): Promise<SkillBundle> {
  const payload = await fetchGitHubSkillLaunch(rawGh, options)
  if (payload.kind === 'single') return payload.bundle
  throw new SkillRunnerError('invalid_skill', 'GitHub link points to a skill collection')
}

// ── Launch modal UI ──────────────────────────────────────────────────────────

export interface SkillLaunchConflictState {
  readonly exists: boolean
  readonly existingFiles: readonly string[]
  readonly checked: boolean
  readonly checkPending: boolean
}

export interface SkillLaunchViewState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly bundle?: SkillBundle
  readonly error?: { readonly code: string; readonly message?: string }
  readonly conflict?: SkillLaunchConflictState
  readonly installing?: boolean
  readonly preparing?: boolean
  readonly installError?: string
  readonly canInstall?: boolean
  readonly lockConflict?: boolean
}

export interface SkillLaunchModalOptions {
  readonly document?: Document
  readonly getLocale: () => EarlyAccessLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hasMountedFolders: () => boolean
  readonly isEphemeral: () => boolean
  readonly earlyAccessUrl: (interest: EarlyAccessInterest, locale?: EarlyAccessLocale) => string
  readonly getState: () => SkillLaunchViewState
  readonly onCancel: () => void
  readonly onRetry: () => void
  readonly onClose: () => void
  readonly onInstall: (overwrite: boolean) => void
  readonly onOverwriteChange: (checked: boolean) => void
  readonly isBadgeCopied?: () => boolean
  readonly onCopyBadge?: () => void
}

export interface SkillLaunchModalHandle {
  readonly element: HTMLElement
  render(): void
  close(): void
}

const LAUNCH_STYLE_ID = 'dsh-web-skill-launch-style'

const LAUNCH_STYLE = [
  '.dsh-skill-launch-backdrop{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;background:rgba(28,25,23,.45);overflow-y:auto;min-height:100dvh;box-sizing:border-box;}',
  '.dsh-skill-launch-card{width:min(680px,100%);max-height:calc(100dvh - 48px);margin:auto 0;display:flex;flex-direction:column;background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:18px;box-shadow:0 24px 64px rgba(28,25,23,.24);overflow:hidden;font-family:"Inter",system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}',
  '.dsh-skill-launch-backdrop{--dsh-launch-background:#FAF8F4;--dsh-launch-border:#E4DDD3;--dsh-launch-elevated:#FFFFFF;--dsh-launch-error:#B4322B;--dsh-launch-error-bg:#FDECEB;--dsh-launch-on-primary:#FFFFFF;--dsh-launch-primary:#C4532A;--dsh-launch-primary-tint:#F9EAE3;--dsh-launch-sidebar:#F2EFE9;--dsh-launch-success:#266844;--dsh-launch-success-bg:#E8F3EC;--dsh-launch-surface:#ECE7DF;--dsh-launch-text:#1C1917;--dsh-launch-text-muted:#8A8075;--dsh-launch-text-secondary:#5E564E;--dsh-launch-warning:#8E5312;--dsh-launch-warning-bg:#FDF2DC;}',
  '.dsh-skill-launch-notices{display:flex;flex-direction:column;gap:10px;}',
  'body.dsh-has-banner .dsh-skill-launch-backdrop{padding-top:56px;}',
  '.dsh-skill-launch-header{padding:22px 24px 12px;border-bottom:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));flex:none;}',
  '.dsh-skill-launch-kicker{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:700;margin-bottom:6px;}',
  '.dsh-skill-launch-title{margin:0 0 6px;font-family:"Newsreader","Noto Serif CJK SC","Songti SC",Georgia,serif;font-size:24px;font-weight:500;line-height:1.25;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-skill-launch-desc{margin:0 0 10px;font-size:14px;line-height:1.6;color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));}',
  '.dsh-skill-launch-source{font-size:12px;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));word-break:break-all;}',
  '.dsh-skill-launch-body{padding:14px 24px 18px;overflow-y:auto;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:12px;}',
  '.dsh-skill-launch-notice{margin:0;padding:9px 12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));font-size:12px;line-height:1.55;}',
  '.dsh-skill-launch-notice[data-kind="warning"]{background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));}',
  '.dsh-skill-launch-files-head{font-size:12px;font-weight:700;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-skill-launch-files{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;}',
  '.dsh-skill-launch-file{border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:10px;background:var(--miu-background, var(--dsh-launch-background, #FAF8F4));overflow:hidden;}',
  '.dsh-skill-launch-file summary{cursor:pointer;padding:8px 11px;font-size:12px;font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-skill-launch-file pre{margin:0;padding:10px 12px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));overflow:auto;max-height:220px;background:var(--miu-sidebar, var(--dsh-launch-sidebar, #F2EFE9));font-size:12px;line-height:1.5;}',
  '.dsh-skill-launch-file code{font-family:ui-monospace,"SFMono-Regular",Consolas,monospace;white-space:pre;}',
  '.dsh-skill-launch-conflict{padding:11px 12px;border-radius:10px;border:1px solid var(--miu-warning, var(--dsh-launch-warning, #8E5312));background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));font-size:12px;line-height:1.55;}',
  '.dsh-skill-launch-conflict label{display:flex;align-items:flex-start;gap:8px;margin-top:8px;font-weight:600;cursor:pointer;}',
  '.dsh-skill-launch-error{padding:12px;border-radius:10px;border:1px solid var(--miu-error, var(--dsh-launch-error, #B4322B));background:var(--miu-error-bg, var(--dsh-launch-error-bg, #FDECEB));color:var(--miu-error, var(--dsh-launch-error, #B4322B));font-size:13px;line-height:1.55;}',
  '.dsh-skill-launch-source-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px;}',
  '.dsh-skill-launch-badge-action{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;font-size:12px;font-weight:500;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));cursor:pointer;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-skill-launch-badge-action:hover,.dsh-skill-launch-badge-action[data-copied="true"]{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));}',
  '.dsh-skill-launch-badge-action:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-skill-launch-footer-guide{margin:0;font-size:12px;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));}',
  '.dsh-skill-launch-footer{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:12px 24px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-sidebar, var(--dsh-launch-sidebar, #F2EFE9));}',
  '.dsh-skill-launch-footer a{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:600;font-size:12px;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-skill-launch-actions{flex:none;display:flex;justify-content:flex-end;flex-wrap:wrap;gap:10px;padding:14px 24px 18px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));}',
  '.dsh-skill-launch-button{appearance:none;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font:inherit;font-size:14px;font-weight:600;padding:9px 16px;cursor:pointer;}',
  '.dsh-skill-launch-button:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-skill-launch-button-primary{background:var(--miu-primary, var(--dsh-launch-primary, #C4532A));border-color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));color:var(--miu-on-primary, var(--dsh-launch-on-primary, #FFFFFF));}',
  '.dsh-skill-launch-button:disabled{opacity:.5;cursor:not-allowed;}',
  '@media (prefers-color-scheme:dark){.dsh-skill-launch-backdrop{--dsh-launch-background:#151311;--dsh-launch-border:#332D28;--dsh-launch-elevated:#231F1C;--dsh-launch-error:#F49B94;--dsh-launch-error-bg:#37211F;--dsh-launch-on-primary:#151311;--dsh-launch-primary:#E89B73;--dsh-launch-primary-tint:#33231B;--dsh-launch-sidebar:#1C1917;--dsh-launch-success:#8ED0A5;--dsh-launch-success-bg:#1C2E23;--dsh-launch-surface:#26221E;--dsh-launch-text:#F5F2EC;--dsh-launch-text-muted:#8C8278;--dsh-launch-text-secondary:#BDB4AA;--dsh-launch-warning:#F0C274;--dsh-launch-warning-bg:#342A1B;}.dsh-skill-launch-card{box-shadow:0 24px 64px rgba(0,0,0,.45);}}',
  '@media (max-width:560px){.dsh-skill-launch-backdrop{padding:12px 10px;}.dsh-skill-launch-card{max-height:none;}.dsh-skill-launch-header,.dsh-skill-launch-body,.dsh-skill-launch-actions,.dsh-skill-launch-footer{padding-left:16px;padding-right:16px;}}',
].join('')

const ERROR_COPY: Record<string, { en: string; zh: string }> = {
  invalid_url: { en: 'Invalid GitHub skill link.', zh: 'GitHub Skill 链接格式无效。' },
  missing_skill_md: { en: 'No SKILL.md was found in this GitHub directory.', zh: '该 GitHub 目录下未找到 SKILL.md。' },
  not_found: { en: 'The skill folder or SKILL.md was not found on GitHub.', zh: '在 GitHub 上未找到该 Skill 目录或 SKILL.md。' },
  rate_limit: { en: 'GitHub rate limit was reached and the SKILL.md fallback failed.', zh: 'GitHub 触发限流，且回退获取 SKILL.md 失败。' },
  invalid_skill: { en: 'SKILL.md is missing required frontmatter or contains invalid values.', zh: 'SKILL.md 缺少必需的 frontmatter 或包含非法字段。' },
  limit_exceeded: { en: 'The skill exceeds the size, depth, file-count, or request limits.', zh: 'Skill 超出文件数、大小、目录深度或请求次数限制。' },
  network_error: { en: 'Could not reach GitHub. Check your network connection and retry.', zh: '无法连接 GitHub，请检查网络连接后重试。' },
  http_error: { en: 'GitHub returned an unexpected response.', zh: 'GitHub 返回了异常响应。' },
}

const ERROR_FALLBACK = {
  en: 'Automatic loading failed. Open the skill folder on GitHub, download SKILL.md and any companion text files, then drag them into the chat box in the workspace to attach them.',
  zh: '自动加载失败。请在 GitHub 打开该 Skill 目录，下载 SKILL.md 及同目录纯文本文件，然后将其拖入工作区聊天框作为附件。',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function copyFor(locale: EarlyAccessLocale, key: string): string {
  const en: Record<string, string> = {
    loadingTitle: 'Loading skill…',
    loadingBody: 'Fetching SKILL.md and companion text files directly from GitHub. Nothing is written until you click Install & Open.',
    skillKicker: 'GitHub Skill',
    thirdParty: 'Third-party code reminder: review the source before installing. Installation only writes plain text files under /dsh/home/skills/<name>/.',
    localMount: 'Risk reminder: mounted /dsh/local folders will be accessible to workspace tools after installation.',
    ephemeral: 'Temporary mode: browser storage is unavailable. This install lasts only for this tab and will not survive a reload.',
    partial: 'GitHub rate limit fallback loaded only the main SKILL.md document; companion files were skipped.',
    userOnly: 'This skill has disabled /<name> slash invocation; it will be opened with a natural-language prompt instead.',
    conflict: 'Overwrite will delete stale files from the previous version.',
    overwrite: 'I understand and want to overwrite the existing skill',
    install: 'Install & Open',
    copyBadge: 'Copy README badge',
    copiedBadge: 'Copied Markdown',
    copyBadgeTitle: 'Copy Markdown badge for your GitHub README',
    cancel: 'Cancel',
    retry: 'Retry',
    close: 'Close',
    footerGuide: 'Runs locally · Daily free allowance · Private key isolation',
    cloudSandbox: 'Cloud Sandbox Pro',
    errorTitle: 'Skill load failed',
    lockConflict: 'Another tab is already running miuAgent. Close the other tab and reload, or close this card.',
  }
  const zh: Record<string, string> = {
    loadingTitle: '正在加载 Skill…',
    loadingBody: '正在从 GitHub 直连获取 SKILL.md 及同目录纯文本文件；点击「安装并打开」前不会写入任何数据。',
    skillKicker: 'GitHub Skill',
    thirdParty: '第三方代码提醒：安装前请先审查 Skill 源码。安装只会将纯文本文件写入 /dsh/home/skills/<name>/。',
    localMount: '风险提醒：安装后工作区工具可访问已挂载的 /dsh/local 本地目录。',
    ephemeral: '临时态提示：当前浏览器存储不可用，安装仅在本次标签页内有效，刷新后不会保留。',
    partial: 'GitHub 限流回退仅加载主文档 SKILL.md，未拉取同目录附加文件。',
    userOnly: '该 Skill 已禁用 /<name> 斜杠调用，将改为使用自然语言提示引导触发。',
    conflict: '覆盖会先删除旧版残留文件。',
    overwrite: '我了解并确认覆盖现有 Skill',
    install: '安装并打开',
    copyBadge: '复制 README 徽章',
    copiedBadge: '已复制 Markdown',
    copyBadgeTitle: '复制可用于 GitHub README 的 Markdown 徽章代码',
    cancel: '取消',
    retry: '重试',
    close: '关闭',
    footerGuide: '本地运行 · 每日免费额度 · 私密 Key 隔离',
    cloudSandbox: 'Cloud Sandbox Pro',
    errorTitle: 'Skill 加载失败',
    lockConflict: '检测到另一个标签页正在运行 miuAgent，请关闭旧标签页后刷新重试，或关闭此卡片。',
  }
  return (locale === 'zh' ? zh : en)[key] ?? en[key] ?? key
}

function createElement(
  doc: Document,
  tag: string,
  attrs?: Record<string, string>,
  text?: string,
): HTMLElement {
  const node = doc.createElement(tag) as HTMLElement
  if (attrs !== undefined) {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'id') {
        node.id = value
        node.setAttribute('id', value)
      } else {
        node.setAttribute(key, value)
      }
    }
  }
  if (text !== undefined) node.textContent = text
  return node
}

function appendAll(parent: HTMLElement, children: readonly (HTMLElement | null | undefined)[]): void {
  for (const child of children) {
    if (child !== null && child !== undefined) parent.appendChild(child)
  }
}

function setButtonDisabled(button: HTMLButtonElement, disabled: boolean): void {
  button.disabled = disabled
  if (disabled) button.setAttribute('disabled', '')
  else button.removeAttribute('disabled')
}

function buildLaunchCard(doc: Document, options: SkillLaunchModalOptions): HTMLElement {
  const locale = options.getLocale()
  const state = options.getState()
  const card = createElement(doc, 'div', {
    class: 'dsh-skill-launch-card',
    'data-miuagent-skill-launch': 'card',
  })

  if (state.status === 'loading') {
    const header = createElement(doc, 'div', { class: 'dsh-skill-launch-header' })
    appendAll(header, [
      createElement(doc, 'div', { class: 'dsh-skill-launch-kicker', 'data-miuagent-skill-launch': 'kicker' }, copyFor(locale, 'skillKicker')),
      createElement(doc, 'h2', { class: 'dsh-skill-launch-title', 'data-miuagent-skill-launch': 'loading-title' }, copyFor(locale, 'loadingTitle')),
    ])
    const body = createElement(doc, 'div', { class: 'dsh-skill-launch-body', 'data-miuagent-skill-launch': 'loading' })
    body.appendChild(createElement(doc, 'p', { class: 'dsh-skill-launch-desc' }, copyFor(locale, 'loadingBody')))
    const actions = createElement(doc, 'div', { class: 'dsh-skill-launch-actions' })
    const cancel = createElement(doc, 'button', {
      type: 'button', class: 'dsh-skill-launch-button', 'data-miuagent-skill-launch': 'cancel',
    }, copyFor(locale, 'cancel')) as HTMLButtonElement
    cancel.addEventListener('click', () => { options.onCancel() })
    actions.appendChild(cancel)
    appendAll(card, [header, body, actions])
    return card
  }

  if (state.status === 'error') {
    const header = createElement(doc, 'div', { class: 'dsh-skill-launch-header' })
    appendAll(header, [
      createElement(doc, 'div', { class: 'dsh-skill-launch-kicker', 'data-miuagent-skill-launch': 'kicker' }, copyFor(locale, 'skillKicker')),
      createElement(doc, 'h2', { class: 'dsh-skill-launch-title', 'data-miuagent-skill-launch': 'error-title' }, copyFor(locale, 'errorTitle')),
    ])
    const body = createElement(doc, 'div', { class: 'dsh-skill-launch-body' })
    const errorBox = createElement(doc, 'div', {
      class: 'dsh-skill-launch-error', role: 'alert', 'data-miuagent-skill-launch': 'error',
    })
    const code = state.error?.code ?? 'http_error'
    const copy = ERROR_COPY[code] ?? ERROR_COPY.http_error
    const reasonText = (copy as { en: string; zh: string })[locale]
    appendAll(errorBox, [
      createElement(doc, 'div', { 'data-miuagent-skill-launch': 'error-message' }, reasonText),
    ])
    if (state.error?.message !== undefined && state.error.message !== '') {
      errorBox.appendChild(createElement(doc, 'div', { 'data-miuagent-skill-launch': 'error-detail' }, state.error.message))
    }
    body.appendChild(errorBox)
    body.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'error-fallback', 'data-kind': 'warning',
    }, ERROR_FALLBACK[locale]))
    const actions = createElement(doc, 'div', { class: 'dsh-skill-launch-actions' })
    const retry = createElement(doc, 'button', {
      type: 'button', class: 'dsh-skill-launch-button', 'data-miuagent-skill-launch': 'retry',
    }, copyFor(locale, 'retry')) as HTMLButtonElement
    retry.addEventListener('click', () => { options.onRetry() })
    const close = createElement(doc, 'button', {
      type: 'button', class: 'dsh-skill-launch-button dsh-skill-launch-button-primary', 'data-miuagent-skill-launch': 'close',
    }, copyFor(locale, 'close')) as HTMLButtonElement
    close.addEventListener('click', () => { options.onClose() })
    appendAll(actions, [retry, close])
    appendAll(card, [header, body, actions])
    return card
  }

  const bundle = state.bundle as SkillBundle
  const badgeCopied = options.isBadgeCopied?.() === true
  const header = createElement(doc, 'div', { class: 'dsh-skill-launch-header' })
  const sourceLink = createElement(doc, 'a', {
    class: 'dsh-skill-launch-source',
    'data-miuagent-skill-launch': 'source-link',
    href: bundle.sourceUrl,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, `GitHub · ${bundle.owner}/${bundle.repo}@${bundle.ref}`)
  const copyBadgeButton = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-skill-launch-badge-action',
    'data-miuagent-skill-launch': 'copy-badge',
    title: copyFor(locale, 'copyBadgeTitle'),
    ...(badgeCopied ? { 'data-copied': 'true' } : {}),
  }, copyFor(locale, badgeCopied ? 'copiedBadge' : 'copyBadge')) as HTMLButtonElement
  copyBadgeButton.addEventListener('click', () => { options.onCopyBadge?.() })
  const sourceRow = createElement(doc, 'div', {
    class: 'dsh-skill-launch-source-row',
    'data-miuagent-skill-launch': 'source-row',
  })
  appendAll(sourceRow, [sourceLink, copyBadgeButton])
  appendAll(header, [
    createElement(doc, 'div', { class: 'dsh-skill-launch-kicker', 'data-miuagent-skill-launch': 'kicker' }, copyFor(locale, 'skillKicker')),
    createElement(doc, 'h2', { class: 'dsh-skill-launch-title', 'data-miuagent-skill-launch': 'title' }, bundle.name),
    createElement(doc, 'p', { class: 'dsh-skill-launch-desc', 'data-miuagent-skill-launch': 'description' }, bundle.description),
    sourceRow,
  ])

  const body = createElement(doc, 'div', { class: 'dsh-skill-launch-body', 'data-miuagent-skill-launch': 'body' })
  const notices = createElement(doc, 'div', { class: 'dsh-skill-launch-notices', 'data-miuagent-skill-launch': 'notices' })
  notices.appendChild(createElement(doc, 'p', {
    class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'third-party-notice',
  }, copyFor(locale, 'thirdParty')))
  if (options.hasMountedFolders()) {
    notices.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'local-mount-notice', 'data-kind': 'warning',
    }, copyFor(locale, 'localMount')))
  }
  if (options.isEphemeral()) {
    notices.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'ephemeral-notice', 'data-kind': 'warning',
    }, copyFor(locale, 'ephemeral')))
  }
  if (bundle.partial) {
    notices.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'partial-notice', 'data-kind': 'warning',
    }, copyFor(locale, 'partial')))
  }
  if (bundle.skippedFiles.length > 0) {
    const names = bundle.skippedFiles.join(', ')
    const skippedText = locale === 'zh'
      ? `已跳过 ${String(bundle.skippedFiles.length)} 个不支持或超限文件：${names}`
      : `Skipped ${String(bundle.skippedFiles.length)} unsupported or oversized file(s): ${names}`
    notices.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'skipped-notice',
    }, skippedText))
  }
  if (!bundle.userInvocable) {
    notices.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'user-only-notice', 'data-kind': 'warning',
    }, copyFor(locale, 'userOnly')))
  }
  body.appendChild(notices)

  const fileSummary = locale === 'zh'
    ? `${String(bundle.files.length)} 个文件 · ${formatBytes(bundle.totalBytes)}`
    : `${String(bundle.files.length)} files · ${formatBytes(bundle.totalBytes)}`
  body.appendChild(createElement(doc, 'div', {
    class: 'dsh-skill-launch-files-head', 'data-miuagent-skill-launch': 'files-summary',
  }, fileSummary))
  const filesList = createElement(doc, 'ul', { class: 'dsh-skill-launch-files', 'data-miuagent-skill-launch': 'files' })
  for (const file of bundle.files) {
    const item = createElement(doc, 'li', { class: 'dsh-skill-launch-file', 'data-miuagent-skill-launch': 'file' })
    const details = createElement(doc, 'details', { 'data-miuagent-skill-launch': 'source-viewer' })
    details.appendChild(createElement(doc, 'summary', undefined, `${file.path} · ${formatBytes(file.bytes)}`))
    const pre = createElement(doc, 'pre', { 'data-miuagent-skill-launch': 'source-pre' })
    const code = createElement(doc, 'code', { 'data-miuagent-skill-launch': 'file-content' })
    code.textContent = file.content
    pre.appendChild(code)
    details.appendChild(pre)
    item.appendChild(details)
    filesList.appendChild(item)
  }
  body.appendChild(filesList)

  if (state.installError !== undefined && state.installError !== '') {
    body.appendChild(createElement(doc, 'div', {
      class: 'dsh-skill-launch-error', role: 'alert', 'data-miuagent-skill-launch': 'install-error',
    }, state.installError))
  }
  if (state.lockConflict === true) {
    body.appendChild(createElement(doc, 'div', {
      class: 'dsh-skill-launch-error', role: 'alert', 'data-miuagent-skill-launch': 'lock-conflict',
    }, copyFor(locale, 'lockConflict')))
  }

  const conflict = state.conflict
  if (conflict !== undefined && conflict.checkPending && state.lockConflict !== true) {
    body.appendChild(createElement(doc, 'p', {
      class: 'dsh-skill-launch-notice', 'data-miuagent-skill-launch': 'conflict-pending',
    }, locale === 'zh' ? '正在检查同名 Skill…' : 'Checking for an existing skill…'))
  }
  let checkbox: HTMLInputElement | undefined
  if (conflict !== undefined && conflict.exists && !conflict.checkPending) {
    const conflictBox = createElement(doc, 'div', {
      class: 'dsh-skill-launch-conflict', 'data-miuagent-skill-launch': 'conflict',
    })
    const warning = locale === 'zh'
      ? `已存在同名 Skill "${bundle.name}"（${conflict.existingFiles.join(', ')}）。${copyFor(locale, 'conflict')}`
      : `A skill named "${bundle.name}" already exists (${conflict.existingFiles.join(', ')}). ${copyFor(locale, 'conflict')}`
    conflictBox.appendChild(createElement(doc, 'div', { 'data-miuagent-skill-launch': 'conflict-message' }, warning))
    const label = createElement(doc, 'label')
    checkbox = createElement(doc, 'input', {
      type: 'checkbox', 'data-miuagent-skill-launch': 'overwrite-checkbox',
    }) as HTMLInputElement
    checkbox.checked = conflict.checked
    checkbox.addEventListener('change', () => {
      options.onOverwriteChange(checkbox?.checked === true)
    })
    label.appendChild(checkbox)
    label.appendChild(createElement(doc, 'span', undefined, copyFor(locale, 'overwrite')))
    conflictBox.appendChild(label)
    body.appendChild(conflictBox)
  }

  const footer = createElement(doc, 'div', { class: 'dsh-skill-launch-footer', 'data-miuagent-skill-launch': 'footer' })
  footer.appendChild(createElement(doc, 'p', {
    class: 'dsh-skill-launch-footer-guide', 'data-miuagent-skill-launch': 'footer-guide',
  }, copyFor(locale, 'footerGuide')))
  const cloudLink = createElement(doc, 'a', {
    'data-miuagent-skill-launch': 'cloud-sandbox-link',
    href: options.earlyAccessUrl('cloud_sandbox', locale),
    target: '_blank',
    rel: 'noopener noreferrer',
  }, copyFor(locale, 'cloudSandbox'))
  footer.appendChild(cloudLink)

  const actions = createElement(doc, 'div', { class: 'dsh-skill-launch-actions', 'data-miuagent-skill-launch': 'actions' })
  const cancelButton = createElement(doc, 'button', {
    type: 'button', class: 'dsh-skill-launch-button', 'data-miuagent-skill-launch': 'cancel',
  }, copyFor(locale, 'cancel')) as HTMLButtonElement
  setButtonDisabled(cancelButton, state.installing === true)
  cancelButton.addEventListener('click', () => {
    if (state.installing === true) return
    options.onCancel()
  })
  const installButton = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-skill-launch-button dsh-skill-launch-button-primary',
    'data-miuagent-skill-launch': 'install',
  }, state.preparing === true && state.lockConflict !== true
    ? (locale === 'zh' ? '正在初始化本地工作区…' : 'Preparing workspace…')
    : state.installing === true
      ? (locale === 'zh' ? '正在安装…' : 'Installing…')
      : copyFor(locale, 'install')) as HTMLButtonElement
  setButtonDisabled(
    installButton,
    state.canInstall !== true || state.installing === true || state.preparing === true || state.lockConflict === true,
  )
  installButton.addEventListener('click', () => {
    if (state.canInstall !== true || state.installing === true || state.lockConflict === true) return
    options.onInstall(conflict !== undefined && conflict.exists && conflict.checked)
  })
  appendAll(actions, [cancelButton, installButton])
  appendAll(card, [header, body, footer, actions])
  return card
}

/** Mount the zero-click safe skill launch card into document.body. */
export function mountSkillLaunchModal(options: SkillLaunchModalOptions): SkillLaunchModalHandle {
  const doc = options.document ?? document
  let style = doc.getElementById(LAUNCH_STYLE_ID)
  if (style === null) {
    style = createElement(doc, 'style', { id: LAUNCH_STYLE_ID })
    style.textContent = LAUNCH_STYLE
    doc.head.appendChild(style)
  }
  const root = doc.getElementById('root')
  const previousInert = root === null ? false : (root as HTMLElement & { inert?: boolean }).inert === true
  if (root !== null) {
    try { (root as HTMLElement & { inert?: boolean }).inert = true } catch { /* ignore */ }
  }
  const backdrop = createElement(doc, 'div', {
    class: 'dsh-skill-launch-backdrop',
    'data-miuagent-skill-launch': 'dialog',
    role: 'dialog',
    'aria-modal': 'true',
  })
  doc.body.appendChild(backdrop)
  let closed = false
  let badgeCopied = false
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined

  function clearCopyTimer(): void {
    if (copyResetTimer === undefined) return
    clearTimeout(copyResetTimer)
    copyResetTimer = undefined
  }

  async function copyBadge(): Promise<void> {
    const bundle = options.getState().bundle
    if (bundle === undefined) return
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return
    try {
      await clipboard.writeText(buildSkillBadgeMarkdown(bundle))
    } catch {
      return
    }
    if (closed) return
    badgeCopied = true
    clearCopyTimer()
    render()
    copyResetTimer = setTimeout(() => {
      copyResetTimer = undefined
      if (closed) return
      badgeCopied = false
      render()
    }, 2_000)
  }

  const viewOptions: SkillLaunchModalOptions = {
    ...options,
    isBadgeCopied: () => badgeCopied,
    onCopyBadge: () => { void copyBadge() },
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      if (options.getState().installing === true) return
      event.preventDefault?.()
      options.onCancel()
    }
  }
  doc.addEventListener?.('keydown', onKeyDown)
  const unsubscribeLocale = options.subscribeLocale(() => { render() })

  function render(): void {
    if (closed) return
    const card = buildLaunchCard(doc, viewOptions)
    backdrop.replaceChildren(card)
  }
  render()

  return {
    element: backdrop,
    render,
    close(): void {
      if (closed) return
      closed = true
      clearCopyTimer()
      try { unsubscribeLocale() } catch { /* ignore */ }
      doc.removeEventListener?.('keydown', onKeyDown)
      backdrop.remove()
      if (root !== null) {
        try { (root as HTMLElement & { inert?: boolean }).inert = previousInert } catch { /* ignore */ }
      }
    },
  }
}

// ── Controller: fetch lifecycle, Worker checks, install & open ──────────────

export interface SkillRunnerEnvironment {
  readonly getLocale: () => EarlyAccessLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hasMountedFolders: () => boolean
  readonly isEphemeral: () => boolean
  readonly earlyAccessUrl: (interest: EarlyAccessInterest, locale?: EarlyAccessLocale) => string
  readonly postToWorker: (frame: PageToWorkerFrame) => void
  readonly clearGhFromUrl: () => void
  readonly hasSessionOpener: () => boolean
  readonly subscribeSessionOpener: (listener: () => void) => () => void
  readonly openSkillSession: (prompt: string) => void | Promise<void>
  readonly onPendingChange?: (pending: boolean) => void
  readonly fetch?: typeof fetch
  readonly document?: Document
}

export interface SkillRunnerControllerOptions {
  readonly rawGh: string
  readonly env: SkillRunnerEnvironment
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly initialDraft?: string
}

interface PendingWorkerRequest {
  readonly kind: 'exists' | 'install' | 'collection-exists' | 'collection-install'
  readonly name: string
  readonly relDir?: string
  readonly resolve?: (result: { readonly ok: boolean; readonly error?: string; readonly code?: string }) => void
}

interface CollectionRowRuntime {
  checkPending: boolean
  checkRequested: boolean
  exists: boolean
  existingFiles: string[]
  checkError?: string
  installed: boolean
  installing: boolean
  failedMessage?: string
  filesLoaded: boolean
  loadingFiles: boolean
  filesError?: string
}

interface FullCollectionSkillFiles {
  readonly files: readonly SkillCollectionFile[]
  readonly skippedFiles: readonly string[]
  readonly totalBytes: number
}

/** Orchestrates the launch card, Worker existence/install frames, and session opener. */
export class SkillRunnerController {
  private readonly rawGh: string
  private readonly env: SkillRunnerEnvironment
  private readonly fetchImpl: typeof fetch | undefined
  private readonly timeoutMs: number | undefined
  private state: SkillLaunchViewState = { status: 'loading' }
  private modal: SkillLaunchModalHandle | undefined
  private mode: 'single' | 'collection' = 'single'
  private collectionModal: SkillCollectionModalHandle | undefined
  private collectionBundle: SkillCollectionBundle | undefined
  private readonly collectionRows = new Map<string, CollectionRowRuntime>()
  private readonly collectionFileCache = new Map<string, Map<string, SkillCollectionFile>>()
  private readonly collectionSkipped = new Map<string, string[]>()
  private readonly collectionFilePromises = new Map<string, Promise<FullCollectionSkillFiles>>()
  private collectionSelected = new Set<string>()
  private collectionExpanded = new Set<string>()
  private collectionUnavailableExpanded = true
  private collectionSearch = ''
  private collectionOverwriteChecked = false
  private collectionInstalling = false
  private collectionInstallProgress: { current: number; total: number; name: string } | undefined
  private loadController: AbortController | undefined
  private collectionAbort: AbortController | undefined
  private pendingDraft: string | undefined
  private loadSeq = 0
  private pendingLaunch = true
  private workerReady = false
  private lockConflict = false
  private openerReady = false
  private requestSeq = 0
  private readonly pendingRequests = new Map<number, PendingWorkerRequest>()
  private openerUnsubscribe: (() => void) | undefined
  private mounted = false

  constructor(options: SkillRunnerControllerOptions) {
    this.rawGh = options.rawGh
    this.env = options.env
    this.fetchImpl = options.fetch ?? options.env.fetch
    this.timeoutMs = options.timeoutMs
    this.pendingDraft = options.initialDraft
  }

  /** Whether the launch card is still covering the workspace (suppresses WelcomeModal). */
  hasPendingLaunch(): boolean {
    return this.pendingLaunch
  }

  private openSingleModal(): void {
    if (this.modal !== undefined) return
    this.modal = mountSkillLaunchModal({
      ...(this.env.document === undefined ? {} : { document: this.env.document }),
      getLocale: () => this.env.getLocale(),
      subscribeLocale: listener => this.env.subscribeLocale(listener),
      hasMountedFolders: () => this.env.hasMountedFolders(),
      isEphemeral: () => this.env.isEphemeral(),
      earlyAccessUrl: (interest, locale) => this.env.earlyAccessUrl(interest, locale),
      getState: () => this.viewState(),
      onCancel: () => { this.cancel() },
      onRetry: () => { void this.retry() },
      onClose: () => { this.cancel() },
      onInstall: overwrite => { this.install(overwrite) },
      onOverwriteChange: checked => {
        const conflict = this.state.conflict
        if (conflict === undefined) return
        this.state = { ...this.state, conflict: { ...conflict, checked } }
        this.render()
      },
    })
  }

  /** Mount the card immediately and start the direct GitHub fetch. */
  mount(): void {
    if (this.mounted) return
    this.mounted = true
    this.pendingLaunch = true
    this.env.onPendingChange?.(true)
    this.openerReady = this.env.hasSessionOpener()
    this.openerUnsubscribe = this.env.subscribeSessionOpener(() => {
      const ready = this.env.hasSessionOpener()
      if (ready === this.openerReady) return
      this.openerReady = ready
      this.render()
    })
    this.openSingleModal()
    void this.loadLaunch(false)
  }

  /** Re-render/sync after external state changes (ephemeral mode, locale). */
  refresh(): void {
    if (this.mounted) this.render()
  }

  markLockConflict(): void {
    this.lockConflict = true
    this.render()
  }

  markWorkerReady(): void {
    this.lockConflict = false
    this.workerReady = true
    if (this.mode === 'collection') this.requestCollectionExistsChecks()
    else this.maybeRequestConflictCheck()
    this.render()
  }

  private viewState(): SkillLaunchViewState {
    const conflict = this.state.conflict
    const canInstall = this.mode === 'single'
      && this.state.status === 'ready'
      && this.workerReady
      && !this.lockConflict
      && this.openerReady
      && this.state.installing !== true
      && conflict !== undefined
      && conflict.checkPending === false
      && !(conflict.exists && !conflict.checked)
    return {
      ...this.state,
      lockConflict: this.lockConflict,
      preparing: this.state.status === 'ready' && !this.workerReady && !this.lockConflict,
      canInstall,
    }
  }

  /** Public read-only collection view state for tests and diagnostics. */
  getCollectionViewState(): SkillCollectionViewState | undefined {
    if (this.mode !== 'collection' || this.collectionBundle === undefined) return undefined
    return this.collectionViewState()
  }

  private render(): void {
    if (this.mode === 'collection') this.syncCollectionCard()
    else this.modal?.render()
  }

  private syncCollectionCard(): void {
    this.collectionModal?.sync()
  }

  private postPending(clearGh: boolean): void {
    this.pendingLaunch = false
    if (clearGh) this.env.clearGhFromUrl()
    this.loadController?.abort()
    this.loadController = undefined
    this.collectionAbort?.abort()
    this.collectionAbort = undefined
    this.loadSeq += 1
    try { this.modal?.close() } catch { /* ignore */ }
    this.modal = undefined
    try { this.collectionModal?.close() } catch { /* ignore */ }
    this.collectionModal = undefined
    this.mode = 'single'
    this.collectionInstalling = false
    this.collectionInstallProgress = undefined
    this.openerUnsubscribe?.()
    this.openerUnsubscribe = undefined
    this.env.onPendingChange?.(false)
    this.pendingDraft = undefined
  }

  private cancel(): void {
    if (!this.pendingLaunch) return
    if (this.mode === 'collection' && this.collectionInstalling) return
    if (this.mode === 'single' && this.state.installing === true) return
    this.loadController?.abort()
    this.loadController = undefined
    this.loadSeq += 1
    this.postPending(true)
  }

  private async retry(): Promise<void> {
    if (!this.pendingLaunch) return
    this.loadController?.abort()
    this.loadController = undefined
    this.collectionAbort?.abort()
    this.collectionAbort = undefined
    this.loadSeq += 1
    if (this.mode === 'collection') {
      try { this.collectionModal?.close() } catch { /* ignore */ }
      this.collectionModal = undefined
      this.mode = 'single'
    }
    this.openSingleModal()
    this.state = { status: 'loading' }
    this.render()
    await this.loadLaunch(true)
  }

  private async loadLaunch(reload: boolean): Promise<void> {
    const controller = new AbortController()
    this.loadController?.abort()
    this.loadController = controller
    const seq = ++this.loadSeq
    try {
      const payload = await fetchGitHubSkillLaunch(this.rawGh, {
        ...(this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl }),
        ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
        reload,
        signal: controller.signal,
      })
      if (!this.pendingLaunch || controller.signal.aborted || seq !== this.loadSeq) return
      this.loadController = undefined
      if (payload.kind === 'single') {
        this.mode = 'single'
        this.collectionBundle = undefined
        this.openSingleModal()
        this.state = {
          status: 'ready',
          bundle: payload.bundle,
          conflict: { exists: false, existingFiles: [], checked: false, checkPending: true },
        }
        this.render()
        this.maybeRequestConflictCheck()
      } else {
        this.enterCollection(payload.collection)
      }
    } catch (error) {
      if (!this.pendingLaunch || controller.signal.aborted || seq !== this.loadSeq) return
      this.loadController = undefined
      const runnerError = error instanceof SkillRunnerError
        ? error
        : new SkillRunnerError('http_error', error instanceof Error ? error.message : String(error))
      this.mode = 'single'
      this.openSingleModal()
      this.state = {
        status: 'error',
        error: { code: runnerError.code, message: runnerError.message },
      }
      this.render()
    }
  }

  private maybeRequestConflictCheck(): void {
    if (this.mode !== 'single' || !this.workerReady) return
    if (this.state.status !== 'ready') return
    const bundle = this.state.bundle
    const conflict = this.state.conflict
    if (bundle === undefined || conflict === undefined) return
    if (conflict.checkPending !== true || this.hasPendingExistsRequest()) return
    this.requestCheckExists(bundle.name)
  }

  private hasPendingExistsRequest(): boolean {
    for (const request of this.pendingRequests.values()) {
      if (request.kind === 'exists') return true
    }
    return false
  }

  private requestCheckExists(name: string): void {
    const reqId = ++this.requestSeq
    this.pendingRequests.set(reqId, { kind: 'exists', name })
    this.env.postToWorker({ t: 'dsh-web:skill-exists', reqId, name })
  }

  private install(overwrite: boolean): void {
    if (this.mode !== 'single') return
    const state = this.viewState()
    const bundle = state.bundle
    if (state.canInstall !== true || bundle === undefined || state.installing === true) return
    const reqId = ++this.requestSeq
    this.pendingRequests.set(reqId, { kind: 'install', name: bundle.name })
    this.state = { ...this.state, installing: true, installError: undefined }
    this.render()
    this.env.postToWorker({
      t: 'dsh-web:skill-install',
      reqId,
      name: bundle.name,
      files: bundle.files.map(file => ({ path: file.path, content: file.content })),
      overwrite: overwrite === true,
    })
  }

  private openSessionPrompt(prompt: string): void {
    try {
      const opened = this.env.openSkillSession(prompt)
      if (opened !== undefined && opened !== null && typeof (opened as Promise<void>).then === 'function') {
        void (opened as Promise<void>).catch((error: unknown) => {
          console.warn('dsh-web skill runner: session opener failed', error)
        })
      }
    } catch (error) {
      console.warn('dsh-web skill runner: session opener failed', error)
    }
  }

  private collectionRuntime(relDir: string): CollectionRowRuntime {
    let runtime = this.collectionRows.get(relDir)
    if (runtime === undefined) {
      runtime = {
        checkPending: true,
        checkRequested: false,
        exists: false,
        existingFiles: [],
        installed: false,
        installing: false,
        filesLoaded: true,
        loadingFiles: false,
      }
      this.collectionRows.set(relDir, runtime)
    }
    return runtime
  }

  private enterCollection(collection: SkillCollectionBundle): void {
    this.mode = 'collection'
    this.collectionBundle = collection
    this.collectionAbort?.abort()
    this.collectionAbort = new AbortController()
    this.collectionRows.clear()
    this.collectionFileCache.clear()
    this.collectionSkipped.clear()
    this.collectionFilePromises.clear()
    this.collectionExpanded.clear()
    this.collectionSearch = ''
    this.collectionOverwriteChecked = false
    this.collectionInstalling = false
    this.collectionInstallProgress = undefined
    this.collectionUnavailableExpanded = true
    this.collectionSelected = new Set(
      collection.available.length <= SKILL_COLLECTION_DEFAULT_SELECT_MAX
        ? collection.available.map(skill => skill.relDir)
        : [],
    )
    for (const skill of collection.available) {
      const cache = new Map<string, SkillCollectionFile>()
      cache.set('SKILL.md', { path: 'SKILL.md', content: skill.skillMd, bytes: skill.skillMdBytes })
      this.collectionFileCache.set(skill.relDir, cache)
      this.collectionSkipped.set(skill.relDir, [...skill.skippedFiles])
      this.collectionRows.set(skill.relDir, {
        checkPending: true,
        checkRequested: false,
        exists: false,
        existingFiles: [],
        installed: false,
        installing: false,
        filesLoaded: skill.files.length <= 1,
        loadingFiles: false,
      })
    }
    try { this.modal?.close() } catch { /* ignore */ }
    this.modal = undefined
    const doc = this.env.document ?? (typeof document === 'undefined' ? undefined : document)
    if (doc !== undefined) {
      this.collectionModal = mountSkillCollectionModal({
        document: doc,
        getLocale: () => this.env.getLocale(),
        subscribeLocale: listener => this.env.subscribeLocale(listener),
        earlyAccessUrl: (interest, locale) => this.env.earlyAccessUrl(interest, locale),
        getState: () => this.collectionViewState(),
        onCancel: () => { this.cancel() },
        onRetry: () => { void this.retry() },
        onSearch: query => {
          if (this.collectionInstalling) return
          this.collectionSearch = query
          this.syncCollectionCard()
        },
        onToggleSelect: (relDir, selected) => {
          if (this.collectionInstalling) return
          const runtime = this.collectionRows.get(relDir)
          if (runtime === undefined || runtime.installed) return
          if (selected) {
            this.collectionSelected.add(relDir)
          } else {
            this.collectionSelected.delete(relDir)
            runtime.failedMessage = undefined
          }
          this.syncCollectionCard()
        },
        onSelectVisible: select => {
          if (this.collectionInstalling) return
          for (const row of this.collectionRowsViews()) {
            if (row.kind !== 'available' || row.hidden || row.installed) continue
            if (select) {
              this.collectionSelected.add(row.relDir)
            } else {
              this.collectionSelected.delete(row.relDir)
              const runtime = this.collectionRows.get(row.relDir)
              if (runtime !== undefined) runtime.failedMessage = undefined
            }
          }
          this.syncCollectionCard()
        },
        onToggleOverwrite: checked => {
          if (this.collectionInstalling) return
          this.collectionOverwriteChecked = checked
          this.syncCollectionCard()
        },
        onToggleDetails: (relDir, open) => {
          if (open) this.collectionExpanded.add(relDir)
          else this.collectionExpanded.delete(relDir)
          this.syncCollectionCard()
          if (open) void this.loadCollectionFiles(relDir)
        },
        onToggleUnavailable: open => {
          this.collectionUnavailableExpanded = open
          this.syncCollectionCard()
        },
        onInstall: () => { void this.installCollectionSelected() },
        onRetryFailed: () => { void this.retryFailedCollection() },
        onOpenWorkspace: () => { this.openCollectionWorkspace() },
      })
    }
    if (this.workerReady) this.requestCollectionExistsChecks()
    this.syncCollectionCard()
  }

  private collectionRowsViews(): SkillCollectionRowView[] {
    const collection = this.collectionBundle
    if (collection === undefined) return []
    const query = this.collectionSearch.trim().toLowerCase()
    const sortedRelDirs = [
      ...collection.available.map(skill => skill.relDir),
      ...collection.unavailable.map(skill => skill.relDir),
    ].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    const rows: SkillCollectionRowView[] = []
    for (const relDir of sortedRelDirs) {
      const available = collection.available.find(skill => skill.relDir === relDir)
      if (available !== undefined) {
        const runtime = this.collectionRuntime(relDir)
        const selected = this.collectionSelected.has(relDir) && !runtime.installed
        const matches = query === ''
          || available.name.toLowerCase().includes(query)
          || available.relDir.toLowerCase().includes(query)
          || available.description.toLowerCase().includes(query)
        const cache = this.collectionFileCache.get(relDir)
        const loadedFiles = cache === undefined
          ? []
          : available.files.map(path => cache.get(path)).filter((file): file is SkillCollectionFile => file !== undefined)
        const loadedSkippedFiles = this.collectionSkipped.get(relDir) ?? [...available.skippedFiles]
        rows.push({
          relDir,
          kind: 'available',
          name: available.name,
          description: available.description,
          userInvocable: available.userInvocable,
          files: available.files,
          skippedFiles: available.skippedFiles,
          knownBytes: available.knownBytes,
          selected,
          disabled: this.collectionInstalling || runtime.installing || runtime.installed,
          exists: runtime.exists,
          existingFiles: runtime.existingFiles,
          checkPending: runtime.checkPending,
          ...(runtime.checkError === undefined ? {} : { checkError: runtime.checkError }),
          installed: runtime.installed,
          installing: runtime.installing,
          ...(runtime.failedMessage === undefined ? {} : { failedMessage: runtime.failedMessage }),
          filesLoaded: runtime.filesLoaded,
          loadingFiles: runtime.loadingFiles,
          ...(runtime.filesError === undefined ? {} : { filesError: runtime.filesError }),
          loadedFiles,
          loadedSkippedFiles,
          expanded: this.collectionExpanded.has(relDir),
          hidden: !matches,
        })
        continue
      }
      const unavailable = collection.unavailable.find(skill => skill.relDir === relDir)
      if (unavailable === undefined) continue
      const name = unavailable.name ?? baseName(relDir)
      const matches = query === ''
        || name.toLowerCase().includes(query)
        || relDir.toLowerCase().includes(query)
      rows.push({
        relDir,
        kind: 'unavailable',
        name,
        description: '',
        userInvocable: false,
        files: [],
        skippedFiles: [],
        knownBytes: unavailable.knownBytes,
        reason: unavailable.reason,
        ...(unavailable.fileCount === undefined ? {} : { fileCount: unavailable.fileCount }),
        selected: false,
        disabled: true,
        exists: false,
        existingFiles: [],
        checkPending: false,
        installed: false,
        installing: false,
        filesLoaded: false,
        loadingFiles: false,
        loadedFiles: [],
        loadedSkippedFiles: [],
        expanded: false,
        hidden: !matches,
      })
    }
    return rows
  }

  private collectionViewState(): SkillCollectionViewState {
    const collection = this.collectionBundle as SkillCollectionBundle
    const rows = this.collectionRowsViews()
    const availableRows = rows.filter(row => row.kind === 'available')
    const selectedRows = availableRows.filter(row => row.selected && !row.installed)
    const selectedKnownBytes = selectedRows.reduce((sum, row) => sum + row.knownBytes, 0)
    const oversize = selectedKnownBytes > SKILL_COLLECTION_MAX_TOTAL_BYTES
    const hasConflictsSelected = selectedRows.some(row => row.exists)
    const conflictCheckPending = !this.lockConflict && this.workerReady && selectedRows.some(row => row.checkPending)
    const conflictCheckFailed = selectedRows.some(row => row.checkError !== undefined)
    const visibleAvailable = availableRows.filter(row => !row.hidden && !row.installed)
    const allVisibleSelected = visibleAvailable.length > 0 && visibleAvailable.every(row => row.selected)
    const installedNames = collection.available
      .filter(skill => this.collectionRuntime(skill.relDir).installed)
      .map(skill => skill.name)
    const failedCount = availableRows.filter(row => row.failedMessage !== undefined).length
    const preparing = !this.lockConflict && !this.workerReady
    const canInstall = this.mode === 'collection'
      && !this.collectionInstalling
      && !this.lockConflict
      && !preparing
      && this.openerReady
      && selectedRows.length > 0
      && !oversize
      && !conflictCheckPending
      && !conflictCheckFailed
      && !(hasConflictsSelected && !this.collectionOverwriteChecked)
      && failedCount === 0
    return {
      status: 'ready',
      collection,
      rows,
      selectedCount: selectedRows.length,
      selectedKnownBytes,
      oversize,
      visibleAvailableCount: visibleAvailable.length,
      allVisibleSelected,
      showSearch: collection.available.length > SKILL_COLLECTION_DEFAULT_SELECT_MAX,
      searchQuery: this.collectionSearch,
      hasConflictsSelected,
      conflictCheckPending,
      conflictCheckFailed,
      overwriteChecked: this.collectionOverwriteChecked,
      installing: this.collectionInstalling,
      ...(this.collectionInstallProgress === undefined ? {} : { installProgress: this.collectionInstallProgress }),
      installedNames,
      installedCount: installedNames.length,
      failedCount,
      canInstall,
      preparing,
      lockConflict: this.lockConflict,
      hasMountedFolders: this.env.hasMountedFolders(),
      ephemeral: this.env.isEphemeral(),
      unavailableExpanded: this.collectionUnavailableExpanded,
    }
  }

  private requestCollectionExistsChecks(): void {
    const collection = this.collectionBundle
    if (this.mode !== 'collection' || collection === undefined || !this.workerReady) return
    for (const skill of collection.available) {
      const runtime = this.collectionRuntime(skill.relDir)
      if (runtime.checkRequested) continue
      runtime.checkRequested = true
      runtime.checkPending = true
      const reqId = ++this.requestSeq
      this.pendingRequests.set(reqId, { kind: 'collection-exists', name: skill.name, relDir: skill.relDir })
      this.env.postToWorker({ t: 'dsh-web:skill-exists', reqId, name: skill.name })
    }
    this.syncCollectionCard()
  }

  private ensureCollectionFiles(relDir: string): Promise<FullCollectionSkillFiles> {
    const existingPromise = this.collectionFilePromises.get(relDir)
    if (existingPromise !== undefined) return existingPromise
    const collection = this.collectionBundle
    const skill = collection?.available.find(item => item.relDir === relDir)
    if (collection === undefined || skill === undefined) {
      return Promise.reject(new SkillRunnerError('invalid_skill', 'Skill entry is unavailable'))
    }
    const promise = (async (): Promise<FullCollectionSkillFiles> => {
      const cache = this.collectionFileCache.get(relDir) ?? new Map<string, SkillCollectionFile>()
      this.collectionFileCache.set(relDir, cache)
      if (!cache.has('SKILL.md')) {
        cache.set('SKILL.md', { path: 'SKILL.md', content: skill.skillMd, bytes: skill.skillMdBytes })
      }
      const missing = skill.files.filter(path => !cache.has(path))
      if (missing.length > 0) {
        const request = createSkillRequest(
          this.fetchImpl ?? globalThis.fetch.bind(globalThis),
          'default',
          this.timeoutMs ?? TIMEOUT_MS,
        )
        const result = await fetchSkillFiles({
          owner: collection.owner,
          repo: collection.repo,
          ref: collection.ref,
          basePath: joinBasePath(collection.dirPath, skill.relDir),
          files: missing,
          skippedFiles: [],
          ...(this.collectionAbort === undefined ? {} : { signal: this.collectionAbort.signal }),
          request,
        })
        for (const file of result.files) cache.set(file.path, file)
        const skipped = this.collectionSkipped.get(relDir) ?? [...skill.skippedFiles]
        this.collectionSkipped.set(relDir, [...new Set([...skipped, ...result.skippedFiles])])
      }
      const encoder = new TextEncoder()
      const orderedFiles: SkillCollectionFile[] = []
      let totalBytes = 0
      for (const path of skill.files) {
        const file = cache.get(path)
        if (file === undefined) continue
        orderedFiles.push(file)
        totalBytes += encoder.encode(file.content).byteLength
      }
      if (!orderedFiles.some(file => file.path === 'SKILL.md')) {
        throw new SkillRunnerError('invalid_skill', 'SKILL.md was not loaded')
      }
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw new SkillRunnerError('limit_exceeded', `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes`)
      }
      return {
        files: orderedFiles,
        skippedFiles: [...new Set(this.collectionSkipped.get(relDir) ?? skill.skippedFiles)],
        totalBytes,
      }
    })()
    this.collectionFilePromises.set(relDir, promise)
    void promise.finally(() => {
      if (this.collectionFilePromises.get(relDir) === promise) this.collectionFilePromises.delete(relDir)
    }).catch(() => {})
    return promise
  }

  private async loadCollectionFiles(relDir: string): Promise<void> {
    const runtime = this.collectionRows.get(relDir)
    if (runtime === undefined || runtime.filesLoaded || runtime.loadingFiles) return
    const seq = this.loadSeq
    runtime.loadingFiles = true
    runtime.filesError = undefined
    this.syncCollectionCard()
    try {
      await this.ensureCollectionFiles(relDir)
      if (!this.pendingLaunch || seq !== this.loadSeq) return
      runtime.filesLoaded = true
      runtime.loadingFiles = false
    } catch (error) {
      if (!this.pendingLaunch || seq !== this.loadSeq) return
      runtime.loadingFiles = false
      runtime.filesError = error instanceof Error ? error.message : String(error)
    }
    this.syncCollectionCard()
  }

  private postCollectionInstall(
    name: string,
    files: readonly SkillCollectionFile[],
    overwrite: boolean,
  ): Promise<{ readonly ok: boolean; readonly error?: string; readonly code?: string }> {
    const reqId = ++this.requestSeq
    return new Promise(resolve => {
      this.pendingRequests.set(reqId, { kind: 'collection-install', name, resolve })
      this.env.postToWorker({
        t: 'dsh-web:skill-install',
        reqId,
        name,
        files: files.map(file => ({ path: file.path, content: file.content })),
        overwrite,
      })
    })
  }

  private async installCollectionSelected(): Promise<void> {
    const collection = this.collectionBundle
    if (collection === undefined || !this.collectionViewState().canInstall) return
    const targets = collection.available.filter(skill => {
      const runtime = this.collectionRuntime(skill.relDir)
      return this.collectionSelected.has(skill.relDir) && !runtime.installed
    })
    if (targets.length === 0) return
    await this.runCollectionInstall(targets)
  }

  private async retryFailedCollection(): Promise<void> {
    const collection = this.collectionBundle
    if (collection === undefined || this.collectionInstalling) return
    const view = this.collectionViewState()
    if (view.hasConflictsSelected && !view.overwriteChecked) return
    if (view.conflictCheckPending || view.conflictCheckFailed) return
    const targets = collection.available.filter(skill => {
      const runtime = this.collectionRuntime(skill.relDir)
      return this.collectionSelected.has(skill.relDir)
        && runtime.failedMessage !== undefined
        && !runtime.installed
    })
    if (targets.length === 0) return
    await this.runCollectionInstall(targets)
  }

  private async runCollectionInstall(targets: readonly SkillCollectionAvailableSkill[]): Promise<void> {
    if (this.collectionInstalling || this.mode !== 'collection') return
    this.collectionInstalling = true
    this.collectionInstallProgress = undefined
    for (const skill of targets) {
      const runtime = this.collectionRuntime(skill.relDir)
      runtime.installing = true
      runtime.failedMessage = undefined
    }
    this.syncCollectionCard()
    const overwrite = this.collectionOverwriteChecked
    let cumulativeBytes = 0
    for (let index = 0; index < targets.length; index += 1) {
      if (!this.pendingLaunch) break
      const skill = targets[index] as SkillCollectionAvailableSkill
      const runtime = this.collectionRuntime(skill.relDir)
      this.collectionInstallProgress = { current: index + 1, total: targets.length, name: skill.name }
      runtime.installing = true
      runtime.failedMessage = undefined
      this.syncCollectionCard()
      let full: FullCollectionSkillFiles
      try {
        full = await this.ensureCollectionFiles(skill.relDir)
      } catch (error) {
        runtime.installing = false
        runtime.failedMessage = error instanceof Error ? error.message : String(error)
        this.syncCollectionCard()
        continue
      }
      if (cumulativeBytes + full.totalBytes > SKILL_COLLECTION_MAX_TOTAL_BYTES) {
        const message = this.env.getLocale() === 'zh'
          ? '合集实际安装大小超过 4 MiB 上限'
          : 'Installed files exceed the 4 MiB collection limit'
        for (let rest = index; rest < targets.length; rest += 1) {
          const restSkill = targets[rest] as SkillCollectionAvailableSkill
          const restRuntime = this.collectionRuntime(restSkill.relDir)
          restRuntime.installing = false
          restRuntime.failedMessage = message
        }
        break
      }
      cumulativeBytes += full.totalBytes
      const validation = validateSkillInstallPayload(skill.name, full.files.map(file => ({
        path: file.path,
        content: file.content,
      })))
      if (!validation.ok) {
        runtime.installing = false
        runtime.failedMessage = validation.message
        this.syncCollectionCard()
        continue
      }
      const result = await this.postCollectionInstall(skill.name, full.files, overwrite)
      if (result.ok) {
        runtime.installed = true
        runtime.installing = false
        runtime.failedMessage = undefined
        this.collectionSelected.delete(skill.relDir)
      } else {
        runtime.installing = false
        runtime.failedMessage = result.error ?? result.code ?? 'Install failed'
      }
      this.syncCollectionCard()
    }
    this.collectionInstalling = false
    this.collectionInstallProgress = undefined
    this.syncCollectionCard()
    if (!this.pendingLaunch) return
    const collection = this.collectionBundle
    if (collection === undefined) return
    const remainingFailed = collection.available.filter(skill => this.collectionRuntime(skill.relDir).failedMessage !== undefined)
    if (remainingFailed.length === 0 && this.collectionRuntimeInstalledCount(collection) > 0) {
      this.completeCollectionWithInstalled()
    }
  }

  private collectionRuntimeInstalledCount(collection: SkillCollectionBundle): number {
    return collection.available.filter(skill => this.collectionRuntime(skill.relDir).installed).length
  }

  private collectionPrompt(collection: SkillCollectionBundle): string | undefined {
    const installed = collection.available.filter(skill => this.collectionRuntime(skill.relDir).installed)
    if (installed.length === 0) return undefined
    if (installed.length === 1) {
      const only = installed[0] as SkillCollectionAvailableSkill
      return buildSkillStarterPrompt(only.name, only.userInvocable, this.env.getLocale())
    }
    return buildSkillCollectionStarterPrompt(installed.map(skill => skill.name), this.env.getLocale())
  }

  private completeCollectionWithInstalled(): void {
    const collection = this.collectionBundle
    if (collection === undefined) return
    const prompt = this.collectionPrompt(collection)
    if (prompt === undefined) return
    this.postPending(true)
    this.openSessionPrompt(prompt)
  }

  private openCollectionWorkspace(): void {
    if (this.collectionInstalling || this.collectionBundle === undefined) return
    const prompt = this.collectionPrompt(this.collectionBundle)
    if (prompt === undefined) return
    this.postPending(true)
    this.openSessionPrompt(prompt)
  }

  /** Route one Worker control frame; returns true when consumed. */
  handleWorkerFrame(frame: unknown): boolean {
    if (frame === null || typeof frame !== 'object') return false
    const data = frame as Record<string, unknown>
    if (data.t !== 'dsh-web:skill-exists-result' && data.t !== 'dsh-web:skill-install-result') return false
    const reqId = typeof data.reqId === 'number' ? data.reqId : -1
    const pending = this.pendingRequests.get(reqId)
    if (pending !== undefined) this.pendingRequests.delete(reqId)

    if (data.t === 'dsh-web:skill-exists-result') {
      if (pending?.kind === 'collection-exists' && pending.relDir !== undefined) {
        const runtime = this.collectionRows.get(pending.relDir)
        if (runtime === undefined) return true
        runtime.checkPending = false
        if (typeof data.error === 'string' && data.error !== '') {
          runtime.checkError = data.error
          runtime.exists = false
          runtime.existingFiles = []
        } else {
          runtime.checkError = undefined
          runtime.exists = data.exists === true
          runtime.existingFiles = Array.isArray(data.existingFiles)
            ? data.existingFiles.filter((item): item is string => typeof item === 'string')
            : []
        }
        this.syncCollectionCard()
        return true
      }
      if (pending === undefined || pending.kind !== 'exists') return true
      if (this.state.status !== 'ready') return true
      const bundle = this.state.bundle
      if (bundle === undefined || bundle.name !== pending.name) return true
      if (typeof data.error === 'string' && data.error !== '') {
        this.state = {
          ...this.state,
          conflict: {
            exists: false,
            existingFiles: [],
            checked: false,
            checkPending: false,
          },
          installError: data.error,
        }
        this.render()
        return true
      }
      const exists = data.exists === true
      const existingFiles = Array.isArray(data.existingFiles)
        ? data.existingFiles.filter((item): item is string => typeof item === 'string')
        : []
      this.state = {
        ...this.state,
        conflict: {
          exists,
          existingFiles,
          checked: exists ? (this.state.conflict?.checked === true && this.state.conflict.exists) : false,
          checkPending: false,
        },
      }
      this.render()
      return true
    }

    if (pending?.kind === 'collection-install') {
      pending.resolve?.({
        ok: data.ok === true,
        ...(typeof data.error === 'string' && data.error !== '' ? { error: data.error } : {}),
        ...(typeof data.code === 'string' && data.code !== '' ? { code: data.code } : {}),
      })
      return true
    }
    if (pending === undefined || pending.kind !== 'install') return true
    const state = this.state
    if (state.status !== 'ready') return true
    if (data.ok === true) {
      const bundle = state.bundle
      if (bundle === undefined) return true
      const draft = this.pendingDraft
      this.pendingDraft = undefined
      const prompt = draft !== undefined
        ? buildSkillDraftPrompt(bundle.name, bundle.userInvocable, draft, this.env.getLocale())
        : buildSkillStarterPrompt(bundle.name, bundle.userInvocable, this.env.getLocale())
      this.postPending(true)
      this.openSessionPrompt(prompt)
      return true
    }
    this.state = {
      ...state,
      installing: false,
      installError: typeof data.error === 'string' && data.error !== ''
        ? data.error
        : (typeof data.code === 'string' ? data.code : 'Install failed'),
    }
    this.render()
    return true
  }
}

/** Convenience factory used by main.ts for the dynamic skill-runner chunk. */
export function createSkillRunner(options: SkillRunnerControllerOptions): SkillRunnerController {
  return new SkillRunnerController(options)
}

export type { SkillFilePayload }
