/**
 * Lazy Browser Skill Runner: parses GitHub skill links, fetches a bounded
 * text-only skill bundle directly from api.github.com / raw.githubusercontent.com,
 * and renders the zero-click safe launch card. Only loaded when `/app` has a
 * non-empty `?gh=` query parameter.
 */
import { parse as parseYaml } from 'yaml'
import type { PageToWorkerFrame } from '../shared/protocol.ts'
import type { EarlyAccessInterest, EarlyAccessLocale } from '../shared/early-access.ts'
import {
  SKILL_BINARY_EXTS,
  SKILL_IGNORED_DIRS,
  SKILL_MAX_DEPTH,
  SKILL_MAX_FILES,
  SKILL_MAX_SUBREQUESTS,
  SKILL_MAX_TOTAL_BYTES,
  decodeUtf8TextStrict,
  isValidSkillName,
  validateSkillInstallPayload,
  validateSkillRelativePath,
  type SkillFilePayload,
} from '../shared/skill-validation.ts'

// ── Errors & public types ───────────────────────────────────────────────────

export type SkillRunnerErrorCode =
  | 'invalid_url'
  | 'not_found'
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

export interface FetchSkillBundleOptions {
  readonly fetch?: typeof fetch
  readonly signal?: AbortSignal
  readonly reload?: boolean
  readonly timeoutMs?: number
}

const TIMEOUT_MS = 8_000
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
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
  if (!OWNER_PATTERN.test(owner)) invalidUrl('Invalid GitHub owner')
  return owner
}

function validateRepo(repo: string): string {
  if (!REPO_PATTERN.test(repo) || repo === '.' || repo === '..') invalidUrl('Invalid GitHub repository')
  return repo
}

function validateRef(ref: string): string {
  if (!REF_PATTERN.test(ref)) invalidUrl('Invalid Git ref')
  return ref
}

function validateDirSegments(segments: readonly string[]): string {
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.startsWith('.')) {
      invalidUrl('Invalid directory segment')
    }
  }
  return segments.join('/')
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

// ── GitHub direct fetch ──────────────────────────────────────────────────────

class RateLimitSignal extends Error {}

function encodeRepoPath(path: string): string {
  if (path === '') return ''
  return path.split('/').map(segment => encodeURIComponent(segment)).join('/')
}

function encodeDirPath(dirPath: string): string {
  return encodeRepoPath(dirPath)
}

function extractRefFromEntries(entries: readonly unknown[]): string | undefined {
  const first = entries[0]
  if (first === null || typeof first !== 'object') return undefined
  const url = (first as { url?: unknown }).url
  if (typeof url !== 'string') return undefined
  try {
    const ref = new URL(url).searchParams.get('ref')
    return ref !== null && ref.length > 0 ? ref : undefined
  } catch {
    return undefined
  }
}

function isRateLimited(response: Response): boolean {
  return response.status === 429
    || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
}

interface ListingEntry {
  readonly name?: unknown
  readonly type?: unknown
  readonly size?: unknown
  readonly url?: unknown
}

interface FileDescriptor {
  readonly relPath: string
  readonly rootSkill: boolean
}

/** Fetch a GitHub-hosted skill bundle directly from the browser. */
export async function fetchGitHubSkillBundle(
  rawGh: string,
  options: FetchSkillBundleOptions = {},
): Promise<SkillBundle> {
  const spec = parseGitHubSkillSpec(rawGh)
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const cacheMode: RequestCache = options.reload === true ? 'reload' : 'default'
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const encoder = new TextEncoder()
  let subrequests = 0

  async function githubGet(url: string): Promise<Response> {
    if (subrequests >= SKILL_MAX_SUBREQUESTS) {
      throw new SkillRunnerError('limit_exceeded', `Skill fetch exceeds ${String(SKILL_MAX_SUBREQUESTS)} requests`)
    }
    subrequests += 1
    if (options.signal?.aborted === true) {
      throw new SkillRunnerError('network_error', 'Skill fetch aborted')
    }
    const controller = new AbortController()
    let timedOut = false
    const onOuterAbort = (): void => { controller.abort() }
    options.signal?.addEventListener('abort', onOuterAbort, { once: true })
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
        ? `GitHub request timed out after ${String(timeoutMs)}ms`
        : error instanceof Error ? error.message : String(error)
      throw new SkillRunnerError('network_error', message, { cause: error })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onOuterAbort)
    }
  }

  async function fetchContents(repoDirPath: string, ref: string | undefined): Promise<ListingEntry[]> {
    const encodedDir = encodeDirPath(repoDirPath)
    const url = `https://api.github.com/repos/${spec.owner}/${spec.repo}/contents/${encodedDir}${ref !== undefined ? `?ref=${encodeURIComponent(ref)}` : ''}`
    const response = await githubGet(url)
    if (response.status === 404) throw new SkillRunnerError('not_found', 'GitHub skill folder was not found')
    if (isRateLimited(response)) throw new RateLimitSignal('GitHub API rate limit')
    if (!response.ok) {
      throw new SkillRunnerError('http_error', `GitHub API returned ${String(response.status)}`)
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      invalidSkill('GitHub API returned invalid JSON')
    }
    if (!Array.isArray(payload)) invalidSkill('GitHub contents response is not a directory listing')
    return payload as ListingEntry[]
  }

  function inspectListing(
    entries: readonly ListingEntry[],
    relDir: string,
    skipped: string[],
  ): { files: FileDescriptor[]; dirs: string[] } {
    const files: FileDescriptor[] = []
    const dirs: string[] = []
    for (const raw of entries) {
      if (raw === null || typeof raw !== 'object') continue
      const name = raw.name
      const type = raw.type
      if (typeof name !== 'string' || name.length === 0) continue
      if (name.startsWith('.') || name.includes('/') || name.includes('\\') || CONTROL_CHAR.test(name)) continue
      if (SKILL_IGNORED_DIRS.has(name)) continue
      if (type !== 'file' && type !== 'dir') continue
      const relPath = relDir === '' ? name : `${relDir}/${name}`
      if (type === 'dir') {
        if (relPath.split('/').length > SKILL_MAX_DEPTH) continue
        if (validateSkillRelativePath(relPath) === null) continue
        dirs.push(relPath)
        continue
      }
      if (validateSkillRelativePath(relPath) === null) continue
      const lower = name.toLowerCase()
      let binary = false
      for (const ext of SKILL_BINARY_EXTS) {
        if (lower.endsWith(ext)) { binary = true; break }
      }
      const size = typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : undefined
      if (binary || (size !== undefined && size > SKILL_MAX_TOTAL_BYTES)) {
        skipped.push(relPath)
        continue
      }
      files.push({ relPath, rootSkill: relDir === '' && name === 'SKILL.md' })
    }
    return { files, dirs }
  }

  async function fallbackRateLimit(): Promise<SkillBundle> {
    const refForRaw = spec.ref ?? 'HEAD'
    const repoPath = spec.dirPath === '' ? 'SKILL.md' : `${spec.dirPath}/SKILL.md`
    const url = `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodeURIComponent(refForRaw)}/${encodeRepoPath(repoPath)}`
    let response: Response
    try {
      response = await githubGet(url)
    } catch (error) {
      throw new SkillRunnerError('rate_limit', 'GitHub API rate limit exceeded and fallback failed', { cause: error })
    }
    if (!response.ok) {
      throw new SkillRunnerError('rate_limit', 'GitHub API rate limit exceeded and SKILL.md fallback failed')
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > SKILL_MAX_TOTAL_BYTES) {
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
    const encodedDir = encodeDirPath(spec.dirPath)
    const sourceUrl = `https://github.com/${spec.owner}/${spec.repo}/tree/${encodeURIComponent(refForRaw)}${encodedDir === '' ? '' : `/${encodedDir}`}`
    return {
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
    }
  }

  try {
    const rootListing = await fetchContents(spec.dirPath, spec.ref)
    const resolvedRef = spec.ref ?? extractRefFromEntries(rootListing) ?? 'HEAD'
    const skipped: string[] = []
    const rootInspection = inspectListing(rootListing, '', skipped)
    if (!rootInspection.files.some(file => file.rootSkill)) {
      throw new SkillRunnerError('invalid_skill', 'The skill root is missing SKILL.md')
    }
    const descriptors: FileDescriptor[] = [...rootInspection.files]
    const dirQueue = [...rootInspection.dirs]
    if (descriptors.length > SKILL_MAX_FILES) {
      throw new SkillRunnerError('limit_exceeded', `Skill may contain at most ${String(SKILL_MAX_FILES)} files`)
    }
    let cursor = 0
    while (cursor < dirQueue.length) {
      const relDir = dirQueue[cursor] as string
      cursor += 1
      const repoDir = spec.dirPath === '' ? relDir : `${spec.dirPath}/${relDir}`
      const listing = await fetchContents(repoDir, resolvedRef)
      const inspected = inspectListing(listing, relDir, skipped)
      descriptors.push(...inspected.files)
      if (descriptors.length > SKILL_MAX_FILES) {
        throw new SkillRunnerError('limit_exceeded', `Skill may contain at most ${String(SKILL_MAX_FILES)} files`)
      }
      for (const dir of inspected.dirs) dirQueue.push(dir)
    }
    // Root SKILL.md is always fetched first.
    const skillMdIndex = descriptors.findIndex(file => file.rootSkill)
    if (skillMdIndex > 0) {
      const [skillMd] = descriptors.splice(skillMdIndex, 1)
      descriptors.unshift(skillMd as FileDescriptor)
    }
    if (subrequests + descriptors.length > SKILL_MAX_SUBREQUESTS) {
      throw new SkillRunnerError('limit_exceeded', `Skill fetch exceeds ${String(SKILL_MAX_SUBREQUESTS)} requests`)
    }

    const accepted: SkillBundleFile[] = []
    let totalBytes = 0
    for (const descriptor of descriptors) {
      const repoPath = spec.dirPath === ''
        ? descriptor.relPath
        : `${spec.dirPath}/${descriptor.relPath}`
      const rawUrl = `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodeURIComponent(resolvedRef)}/${encodeRepoPath(repoPath)}`
      const response = await githubGet(rawUrl)
      if (!response.ok) {
        if (descriptor.rootSkill) {
          throw new SkillRunnerError(
            response.status === 404 ? 'not_found' : 'http_error',
            `Could not fetch SKILL.md (${String(response.status)})`,
          )
        }
        skipped.push(descriptor.relPath)
        continue
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (descriptor.rootSkill && bytes.byteLength > SKILL_MAX_TOTAL_BYTES) {
        throw new SkillRunnerError('limit_exceeded', 'SKILL.md exceeds the total size limit')
      }
      if (!descriptor.rootSkill && bytes.byteLength > SKILL_MAX_TOTAL_BYTES) {
        skipped.push(descriptor.relPath)
        continue
      }
      const content = decodeUtf8TextStrict(bytes)
      if (content === null) {
        if (descriptor.rootSkill) invalidSkill('SKILL.md is not valid UTF-8 text')
        skipped.push(descriptor.relPath)
        continue
      }
      totalBytes += encoder.encode(content).byteLength
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw new SkillRunnerError('limit_exceeded', `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes`)
      }
      accepted.push({ path: descriptor.relPath, content, bytes: bytes.byteLength })
    }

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
    const encodedDir = encodeDirPath(spec.dirPath)
    const sourceUrl = `https://github.com/${spec.owner}/${spec.repo}/tree/${encodeURIComponent(resolvedRef)}${encodedDir === '' ? '' : `/${encodedDir}`}`
    return {
      name: parsed.name,
      description: parsed.description,
      modelInvocable: parsed.modelInvocable,
      userInvocable: parsed.userInvocable,
      files: accepted,
      totalBytes,
      owner: spec.owner,
      repo: spec.repo,
      ref: resolvedRef,
      dirPath: spec.dirPath,
      sourceUrl,
      partial: false,
      skippedFiles: [...new Set(skipped)],
    }
  } catch (error) {
    if (error instanceof RateLimitSignal) return await fallbackRateLimit()
    throw error
  }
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
  readonly installError?: string
  readonly canInstall?: boolean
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
}

export interface SkillLaunchModalHandle {
  readonly element: HTMLElement
  render(): void
  close(): void
}

const LAUNCH_STYLE_ID = 'dsh-web-skill-launch-style'

const LAUNCH_STYLE = [
  '.dsh-skill-launch-backdrop{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;background:rgba(28,25,23,.45);overflow-y:auto;min-height:100dvh;box-sizing:border-box;}',
  '.dsh-skill-launch-card{width:min(680px,100%);max-height:calc(100dvh - 48px);display:flex;flex-direction:column;background:var(--miu-elevated,#FFFFFF);color:var(--miu-text,#1C1917);border:1px solid var(--miu-border,#E4DDD3);border-radius:18px;box-shadow:0 24px 64px rgba(28,25,23,.24);overflow:hidden;font-family:"Inter",system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}',
  '.dsh-skill-launch-header{padding:22px 24px 12px;border-bottom:1px solid var(--miu-border,#E4DDD3);flex:none;}',
  '.dsh-skill-launch-kicker{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--miu-primary,#C4532A);font-weight:700;margin-bottom:6px;}',
  '.dsh-skill-launch-title{margin:0 0 6px;font-family:"Newsreader","Noto Serif CJK SC","Songti SC",Georgia,serif;font-size:24px;font-weight:500;line-height:1.25;color:var(--miu-text,#1C1917);}',
  '.dsh-skill-launch-desc{margin:0 0 10px;font-size:14px;line-height:1.6;color:var(--miu-text-secondary,#5E564E);}',
  '.dsh-skill-launch-source{font-size:12px;color:var(--miu-primary,#C4532A);word-break:break-all;}',
  '.dsh-skill-launch-body{padding:14px 24px 18px;overflow-y:auto;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:12px;}',
  '.dsh-skill-launch-notice{margin:0;padding:9px 12px;border-radius:10px;border:1px solid var(--miu-border,#E4DDD3);background:var(--miu-surface,#ECE7DF);color:var(--miu-text-secondary,#5E564E);font-size:12px;line-height:1.55;}',
  '.dsh-skill-launch-notice[data-kind="warning"]{background:var(--miu-warning-bg,#FDF2DC);color:var(--miu-warning,#8E5312);}',
  '.dsh-skill-launch-files-head{font-size:12px;font-weight:700;color:var(--miu-text,#1C1917);}',
  '.dsh-skill-launch-files{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;}',
  '.dsh-skill-launch-file{border:1px solid var(--miu-border,#E4DDD3);border-radius:10px;background:var(--miu-background,#FAF8F4);overflow:hidden;}',
  '.dsh-skill-launch-file summary{cursor:pointer;padding:8px 11px;font-size:12px;font-weight:600;color:var(--miu-text,#1C1917);}',
  '.dsh-skill-launch-file pre{margin:0;padding:10px 12px;border-top:1px solid var(--miu-border,#E4DDD3);overflow:auto;max-height:220px;background:var(--miu-sidebar,#F2EFE9);font-size:12px;line-height:1.5;}',
  '.dsh-skill-launch-file code{font-family:ui-monospace,"SFMono-Regular",Consolas,monospace;white-space:pre;}',
  '.dsh-skill-launch-conflict{padding:11px 12px;border-radius:10px;border:1px solid var(--miu-warning,#8E5312);background:var(--miu-warning-bg,#FDF2DC);color:var(--miu-warning,#8E5312);font-size:12px;line-height:1.55;}',
  '.dsh-skill-launch-conflict label{display:flex;align-items:flex-start;gap:8px;margin-top:8px;font-weight:600;cursor:pointer;}',
  '.dsh-skill-launch-error{padding:12px;border-radius:10px;border:1px solid var(--miu-error,#B4322B);background:var(--miu-error-bg,#FDECEB);color:var(--miu-error,#B4322B);font-size:13px;line-height:1.55;}',
  '.dsh-skill-launch-footer-guide{margin:0;font-size:12px;color:var(--miu-text-muted,#8A8075);}',
  '.dsh-skill-launch-footer{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:12px 24px;border-top:1px solid var(--miu-border,#E4DDD3);background:var(--miu-sidebar,#F2EFE9);}',
  '.dsh-skill-launch-footer a{color:var(--miu-primary,#C4532A);font-weight:600;font-size:12px;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-skill-launch-actions{flex:none;display:flex;justify-content:flex-end;flex-wrap:wrap;gap:10px;padding:14px 24px 18px;border-top:1px solid var(--miu-border,#E4DDD3);}',
  '.dsh-skill-launch-button{appearance:none;border-radius:10px;border:1px solid var(--miu-border,#E4DDD3);background:var(--miu-elevated,#FFFFFF);color:var(--miu-text,#1C1917);font:inherit;font-size:14px;font-weight:600;padding:9px 16px;cursor:pointer;}',
  '.dsh-skill-launch-button:focus-visible{outline:2px solid var(--miu-primary,#C4532A);outline-offset:2px;}',
  '.dsh-skill-launch-button-primary{background:var(--miu-primary,#C4532A);border-color:var(--miu-primary,#C4532A);color:var(--miu-on-primary,#FFFFFF);}',
  '.dsh-skill-launch-button:disabled{opacity:.5;cursor:not-allowed;}',
  '@media (prefers-color-scheme:dark){.dsh-skill-launch-card{box-shadow:0 24px 64px rgba(0,0,0,.45);}}',
  '@media (max-width:560px){.dsh-skill-launch-backdrop{padding:12px 10px;}.dsh-skill-launch-card{max-height:none;}.dsh-skill-launch-header,.dsh-skill-launch-body,.dsh-skill-launch-actions,.dsh-skill-launch-footer{padding-left:16px;padding-right:16px;}}',
].join('')

const ERROR_COPY: Record<string, { en: string; zh: string }> = {
  invalid_url: { en: 'Invalid GitHub skill link.', zh: 'GitHub Skill 链接格式无效。' },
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
    conflict: 'A skill with this name already exists. Overwrite will delete stale files from the previous version.',
    overwrite: 'I understand and want to overwrite the existing skill',
    install: 'Install & Open',
    cancel: 'Cancel',
    retry: 'Retry',
    close: 'Close',
    footerGuide: 'Runs locally · Daily free allowance · Private key isolation',
    cloudSandbox: 'Cloud Sandbox Pro',
    errorTitle: 'Skill load failed',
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
    conflict: '已存在同名 Skill。覆盖会先删除旧版残留文件。',
    overwrite: '我了解并确认覆盖现有 Skill',
    install: '安装并打开',
    cancel: '取消',
    retry: '重试',
    close: '关闭',
    footerGuide: '本地运行 · 每日免费额度 · 私密 Key 隔离',
    cloudSandbox: 'Cloud Sandbox Pro',
    errorTitle: 'Skill 加载失败',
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
  const header = createElement(doc, 'div', { class: 'dsh-skill-launch-header' })
  const sourceLink = createElement(doc, 'a', {
    class: 'dsh-skill-launch-source',
    'data-miuagent-skill-launch': 'source-link',
    href: bundle.sourceUrl,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, `GitHub · ${bundle.owner}/${bundle.repo}@${bundle.ref}`)
  appendAll(header, [
    createElement(doc, 'div', { class: 'dsh-skill-launch-kicker', 'data-miuagent-skill-launch': 'kicker' }, copyFor(locale, 'skillKicker')),
    createElement(doc, 'h2', { class: 'dsh-skill-launch-title', 'data-miuagent-skill-launch': 'title' }, bundle.name),
    createElement(doc, 'p', { class: 'dsh-skill-launch-desc', 'data-miuagent-skill-launch': 'description' }, bundle.description),
    sourceLink,
  ])

  const body = createElement(doc, 'div', { class: 'dsh-skill-launch-body', 'data-miuagent-skill-launch': 'body' })
  const notices = createElement(doc, 'div', { 'data-miuagent-skill-launch': 'notices' })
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
      ? `已跳过 ${String(bundle.skippedFiles.length)} 个非文本文件：${names}`
      : `Skipped ${String(bundle.skippedFiles.length)} non-text file(s): ${names}`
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

  const conflict = state.conflict
  if (conflict !== undefined && conflict.checkPending) {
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
  cancelButton.addEventListener('click', () => { options.onCancel() })
  const installButton = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-skill-launch-button dsh-skill-launch-button-primary',
    'data-miuagent-skill-launch': 'install',
  }, state.installing === true
    ? (locale === 'zh' ? '正在安装…' : 'Installing…')
    : copyFor(locale, 'install')) as HTMLButtonElement
  setButtonDisabled(installButton, state.canInstall !== true || state.installing === true)
  installButton.addEventListener('click', () => {
    if (state.canInstall !== true || state.installing === true) return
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

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault?.()
      options.onCancel()
    }
  }
  doc.addEventListener?.('keydown', onKeyDown)
  const unsubscribeLocale = options.subscribeLocale(() => { render() })

  function render(): void {
    if (closed) return
    const card = buildLaunchCard(doc, options)
    backdrop.replaceChildren(card)
  }
  render()

  return {
    element: backdrop,
    render,
    close(): void {
      if (closed) return
      closed = true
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
}

interface PendingWorkerRequest {
  readonly kind: 'exists' | 'install'
  readonly name: string
}

/** Orchestrates the launch card, Worker existence/install frames, and session opener. */
export class SkillRunnerController {
  private readonly rawGh: string
  private readonly env: SkillRunnerEnvironment
  private readonly fetchImpl: typeof fetch | undefined
  private readonly timeoutMs: number | undefined
  private state: SkillLaunchViewState = { status: 'loading' }
  private modal: SkillLaunchModalHandle | undefined
  private pendingLaunch = true
  private workerReady = false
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
  }

  /** Whether the launch card is still covering the workspace (suppresses WelcomeModal). */
  hasPendingLaunch(): boolean {
    return this.pendingLaunch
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
    void this.loadBundle(false)
  }

  /** Re-render after external state changes (ephemeral mode, locale). */
  refresh(): void {
    if (this.mounted) this.render()
  }

  markWorkerReady(): void {
    this.workerReady = true
    this.maybeRequestConflictCheck()
  }

  private viewState(): SkillLaunchViewState {
    const conflict = this.state.conflict
    const canInstall = this.state.status === 'ready'
      && this.workerReady
      && this.openerReady
      && this.state.installing !== true
      && conflict !== undefined
      && conflict.checkPending === false
      && !(conflict.exists && !conflict.checked)
    return { ...this.state, canInstall }
  }

  private render(): void {
    this.modal?.render()
  }

  private postPending(clearGh: boolean): void {
    this.pendingLaunch = false
    if (clearGh) this.env.clearGhFromUrl()
    this.modal?.close()
    this.modal = undefined
    this.openerUnsubscribe?.()
    this.openerUnsubscribe = undefined
    this.env.onPendingChange?.(false)
  }

  private cancel(): void {
    if (!this.pendingLaunch) return
    this.postPending(true)
  }

  private async retry(): Promise<void> {
    if (!this.pendingLaunch) return
    this.state = { status: 'loading' }
    this.render()
    await this.loadBundle(true)
  }

  private async loadBundle(reload: boolean): Promise<void> {
    try {
      const bundle = await fetchGitHubSkillBundle(this.rawGh, {
        ...(this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl }),
        ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
        reload,
      })
      if (!this.pendingLaunch) return
      this.state = {
        status: 'ready',
        bundle,
        conflict: { exists: false, existingFiles: [], checked: false, checkPending: true },
      }
      this.render()
      this.maybeRequestConflictCheck()
    } catch (error) {
      if (!this.pendingLaunch) return
      const runnerError = error instanceof SkillRunnerError
        ? error
        : new SkillRunnerError('http_error', error instanceof Error ? error.message : String(error))
      this.state = {
        status: 'error',
        error: { code: runnerError.code, message: runnerError.message },
      }
      this.render()
    }
  }

  private maybeRequestConflictCheck(): void {
    if (!this.workerReady) return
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

  /** Route one Worker control frame; returns true when consumed. */
  handleWorkerFrame(frame: unknown): boolean {
    if (frame === null || typeof frame !== 'object') return false
    const data = frame as Record<string, unknown>
    if (data.t !== 'dsh-web:skill-exists-result' && data.t !== 'dsh-web:skill-install-result') return false
    const reqId = typeof data.reqId === 'number' ? data.reqId : -1
    const pending = this.pendingRequests.get(reqId)
    if (pending !== undefined) this.pendingRequests.delete(reqId)

    if (data.t === 'dsh-web:skill-exists-result') {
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

    if (pending === undefined || pending.kind !== 'install') return true
    const state = this.state
    if (state.status !== 'ready') return true
    if (data.ok === true) {
      const bundle = state.bundle
      if (bundle === undefined) return true
      const prompt = bundle.userInvocable
        ? `/${bundle.name} `
        : `Please use the ${bundle.name} skill: `
      this.postPending(true)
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
