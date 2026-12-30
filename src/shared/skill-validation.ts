/**
 * Shared GitHub skill-bundle validation invariants used by both the Page
 * parser and the Host Worker installer. The Worker always re-runs these checks
 * independently as defence in depth.
 */

export const SKILL_MAX_FILES = 60
export const SKILL_MD_MAX_BYTES = 65_536
export const SKILL_MAX_TOTAL_BYTES = 524_288
export const SKILL_MAX_DEPTH = 3
export const SKILL_MAX_SUBREQUESTS = 20
export const SKILL_MAX_TREE_SUBREQUESTS = 10
export const SKILL_TREE_PATH = '/_skill/tree'
export const SKILL_COLLECTION_MAX_SKILLS = 100
export const SKILL_COLLECTION_MAX_TOTAL_BYTES = 4 * 1024 * 1024
export const SKILL_COLLECTION_MAX_TREE_BYTES = 4 * 1024 * 1024
export const SKILL_COLLECTION_MAX_ROOT_DEPTH = 3
export const SKILL_COLLECTION_DEFAULT_SELECT_MAX = 20
export const SKILL_RAW_FETCH_CONCURRENCY = 6

export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
export const GITHUB_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

export const SKILL_IGNORED_DIRS = new Set(['node_modules', '__pycache__', 'dist', 'build', 'venv'])

export const SKILL_BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz', '.pdf',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.whl', '.wasm',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.mp4', '.mov', '.mp3', '.wav',
  '.woff', '.woff2', '.ttf', '.otf', '.xlsx', '.xls', '.docx', '.doc',
  '.pptx', '.ppt', '.sqlite', '.db', '.parquet',
])

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** Whether a string is a valid kebab-case skill name. */
export function isValidSkillName(name: string): boolean {
  return typeof name === 'string' && SKILL_NAME_PATTERN.test(name)
}

/**
 * Validate one skill-relative path. Returns the valid path unchanged or null
 * when it is empty, traverses, is hidden, uses a reserved directory, or is
 * deeper than the four-segment limit.
 */
export function validateSkillRelativePath(relPath: string): string | null {
  if (typeof relPath !== 'string' || relPath.length === 0) return null
  if (relPath.includes('\\') || relPath.includes('\0')) return null
  if (/[\u0000-\u001f\u007f]/u.test(relPath)) return null
  if (relPath.startsWith('/') || relPath.endsWith('/')) return null
  const segments = relPath.split('/')
  if (segments.length === 0 || segments.length > SKILL_MAX_DEPTH + 1) return null
  for (const segment of segments) {
    if (segment.length === 0) return null
    if (segment === '.' || segment === '..') return null
    if (segment.startsWith('.')) return null
    if (SKILL_IGNORED_DIRS.has(segment)) return null
  }
  return relPath
}

/** Decode strict UTF-8 text, rejecting NUL bytes and malformed sequences. */
export function decodeUtf8TextStrict(bytes: Uint8Array): string | null {
  if (!(bytes instanceof Uint8Array)) return null
  for (const byte of bytes) {
    if (byte === 0) return null
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export interface GitHubTreeQuery {
  readonly owner?: string
  readonly repo?: string
  readonly ref?: string
  readonly path?: string
}

export type GitHubTreeQueryValidation =
  | { readonly ok: true; readonly owner: string; readonly repo: string; readonly ref: string | undefined; readonly dirPath: string }
  | { readonly ok: false; readonly message: string }

function hasEncodedPathHazard(value: string): boolean {
  let current = value
  for (let round = 0; round < 2; round += 1) {
    if (/%(?:2e|2f|5c|00)/iu.test(current)) return true
    if (!/%[0-9A-Fa-f]{2}/u.test(current)) break
    try {
      const decoded = decodeURIComponent(current)
      if (decoded === current) break
      current = decoded
    } catch {
      return true
    }
  }
  return false
}

/** Validate shared GitHub tree coordinates for the gateway and browser parser. */
export function validateGitHubTreeQuery(raw: GitHubTreeQuery): GitHubTreeQueryValidation {
  const owner = typeof raw.owner === 'string' ? raw.owner : ''
  if (owner.length < 1 || owner.length > 39 || !GITHUB_OWNER_PATTERN.test(owner)) {
    return { ok: false, message: 'Invalid GitHub owner' }
  }
  const repo = typeof raw.repo === 'string' ? raw.repo : ''
  if (repo.length < 1 || repo.length > 100 || repo === '.' || repo === '..' || !GITHUB_REPO_PATTERN.test(repo)) {
    return { ok: false, message: 'Invalid GitHub repository' }
  }
  let ref: string | undefined
  if (raw.ref !== undefined && raw.ref !== '') {
    if (typeof raw.ref !== 'string' || raw.ref.length > 128 || !GITHUB_REF_PATTERN.test(raw.ref)) {
      return { ok: false, message: 'Invalid Git ref' }
    }
    ref = raw.ref
  }
  const rawPath = raw.path === undefined ? '' : raw.path
  if (typeof rawPath !== 'string') return { ok: false, message: 'Invalid directory path' }
  let dirPath = ''
  if (rawPath !== '') {
    if (rawPath.length > 512) return { ok: false, message: 'Directory path is too long' }
    if (/[\u0000-\u001f\u007f]/u.test(rawPath)) return { ok: false, message: 'Control characters are not allowed' }
    if (rawPath.includes('\\')) return { ok: false, message: 'Backslashes are not allowed' }
    if (rawPath.startsWith('/') || rawPath.endsWith('/')) return { ok: false, message: 'Leading or trailing slash is not allowed' }
    if (rawPath.includes('//')) return { ok: false, message: 'Empty directory segment' }
    if (hasEncodedPathHazard(rawPath)) return { ok: false, message: 'Encoded path traversal is not allowed' }
    const segments = rawPath.split('/')
    if (segments.length > 16) return { ok: false, message: 'Directory path is too deep' }
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('.')) {
        return { ok: false, message: 'Invalid directory segment' }
      }
    }
    dirPath = rawPath
  }
  return { ok: true, owner, repo, ref, dirPath }
}

/** Encode a repository path segment-by-segment for GitHub URLs. */
export function encodeGitHubRepoPath(path: string): string {
  if (path === '') return ''
  return path.split('/').map(segment => encodeURIComponent(segment)).join('/')
}

export interface SkillFilePayload {
  readonly path: string
  readonly content: string
}

export type SkillValidationErrorCode =
  | 'invalid_name'
  | 'invalid_files'
  | 'too_many_files'
  | 'missing_skill_md'
  | 'invalid_path'
  | 'duplicate_path'
  | 'invalid_content'
  | 'too_large'

export type SkillValidationResult =
  | { readonly ok: true; readonly totalBytes: number }
  | { readonly ok: false; readonly code: SkillValidationErrorCode; readonly message: string }

/** Validate a complete skill install payload (name, paths, UTF-8 text, limits). */
export function validateSkillInstallPayload(
  name: string,
  files: readonly SkillFilePayload[],
): SkillValidationResult {
  if (!isValidSkillName(name)) {
    return { ok: false, code: 'invalid_name', message: 'Skill name must be kebab-case' }
  }
  if (!Array.isArray(files)) {
    return { ok: false, code: 'invalid_files', message: 'Skill files must be an array' }
  }
  if (files.length === 0) {
    return { ok: false, code: 'invalid_files', message: 'Skill must include at least one file' }
  }
  if (files.length > SKILL_MAX_FILES) {
    return { ok: false, code: 'too_many_files', message: `Skill may contain at most ${String(SKILL_MAX_FILES)} files` }
  }
  const encoder = new TextEncoder()
  const seen = new Set<string>()
  let totalBytes = 0
  let hasSkillMd = false
  for (const file of files) {
    if (file === null || typeof file !== 'object' || typeof file.path !== 'string' || typeof file.content !== 'string') {
      return { ok: false, code: 'invalid_files', message: 'Skill files must contain string path and content' }
    }
    const path = validateSkillRelativePath(file.path)
    if (path === null) {
      return { ok: false, code: 'invalid_path', message: `Invalid skill file path: ${file.path}` }
    }
    if (seen.has(path)) {
      return { ok: false, code: 'duplicate_path', message: `Duplicate skill file path: ${path}` }
    }
    seen.add(path)
    if (file.content.includes('\0')) {
      return { ok: false, code: 'invalid_content', message: `Skill file contains a NUL byte: ${path}` }
    }
    const bytes = encoder.encode(file.content).byteLength
    if (path === 'SKILL.md') {
      if (bytes > SKILL_MD_MAX_BYTES) {
        return { ok: false, code: 'too_large', message: `SKILL.md exceeds ${String(SKILL_MD_MAX_BYTES)} bytes` }
      }
      hasSkillMd = true
    }
    totalBytes += bytes
  }
  if (!hasSkillMd) {
    return { ok: false, code: 'missing_skill_md', message: 'Skill must contain SKILL.md' }
  }
  if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
    return { ok: false, code: 'too_large', message: `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes` }
  }
  return { ok: true, totalBytes }
}


export interface GitTreeEntryInput {
  readonly path?: unknown
  readonly type?: unknown
  readonly mode?: unknown
  readonly size?: unknown
}

export type SkillCollectionIneligibleReason =
  | 'skill_md_too_large'
  | 'too_many_files'
  | 'too_large'

export type SkillCollectionTreeEntry =
  | {
    readonly relDir: string
    readonly eligible: true
    readonly files: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly knownBytes: number
  }
  | {
    readonly relDir: string
    readonly eligible: false
    readonly reason: SkillCollectionIneligibleReason
    readonly fileCount: number
    readonly knownBytes: number
  }

export interface ExtractedSkillCollection {
  readonly skills: readonly SkillCollectionTreeEntry[]
  readonly totalFound: number
  readonly truncated: boolean
}

function validCollectionTreePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.includes('\\') || value.includes('\0')) return false
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) return false
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false
    if (segment.startsWith('.')) return false
    if (SKILL_IGNORED_DIRS.has(segment)) return false
  }
  return true
}

function knownTreeSize(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Extract independently-validatable skill directories from a GitHub git/trees
 * snapshot (pure, fail-closed, no directory-name heuristics).
 */
export function extractCollectionFromGitTree(
  entries: readonly GitTreeEntryInput[],
): ExtractedSkillCollection {
  const blobs: Array<{ readonly path: string; readonly size: number | undefined }> = []
  const seenPaths = new Set<string>()
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object') continue
    if (raw.type !== 'blob') continue
    if (raw.mode !== undefined && raw.mode !== '100644' && raw.mode !== '100755') continue
    if (!validCollectionTreePath(raw.path)) continue
    if (seenPaths.has(raw.path)) continue
    seenPaths.add(raw.path)
    blobs.push({ path: raw.path, size: knownTreeSize(raw.size) })
  }

  const candidateSet = new Set<string>()
  for (const blob of blobs) {
    if (!blob.path.endsWith('/SKILL.md')) continue
    const relDir = blob.path.slice(0, -'/SKILL.md'.length)
    const segments = relDir.split('/')
    if (segments.length < 1 || segments.length > SKILL_COLLECTION_MAX_ROOT_DEPTH) continue
    candidateSet.add(relDir)
  }
  const orderedShallow = [...candidateSet].sort((a, b) =>
    a.split('/').length - b.split('/').length || compareLex(a, b))
  const acceptedRoots: string[] = []
  for (const candidate of orderedShallow) {
    if (acceptedRoots.some(root => candidate === root || candidate.startsWith(`${root}/`))) continue
    acceptedRoots.push(candidate)
  }
  const totalFound = acceptedRoots.length
  const truncated = totalFound > SKILL_COLLECTION_MAX_SKILLS
  const kept = acceptedRoots.slice().sort(compareLex).slice(0, SKILL_COLLECTION_MAX_SKILLS)

  const skills: SkillCollectionTreeEntry[] = kept.map(relDir => {
    const prefix = `${relDir}/`
    let skillMdTooLarge = false
    let knownBytes = 0
    const files: string[] = []
    const skipped = new Set<string>()
    const seenChildren = new Set<string>()
    for (const blob of blobs) {
      if (!blob.path.startsWith(prefix)) continue
      const childRel = blob.path.slice(prefix.length)
      if (validateSkillRelativePath(childRel) !== childRel) continue
      if (seenChildren.has(childRel)) continue
      seenChildren.add(childRel)
      if (childRel === 'SKILL.md') {
        if (blob.size !== undefined && blob.size > SKILL_MD_MAX_BYTES) {
          skillMdTooLarge = true
          continue
        }
        files.push(childRel)
        if (blob.size !== undefined) knownBytes += blob.size
        continue
      }
      const lower = childRel.toLowerCase()
      let binary = false
      for (const ext of SKILL_BINARY_EXTS) {
        if (lower.endsWith(ext)) { binary = true; break }
      }
      if (binary || (blob.size !== undefined && blob.size > SKILL_MAX_TOTAL_BYTES)) {
        skipped.add(childRel)
        continue
      }
      files.push(childRel)
      if (blob.size !== undefined) knownBytes += blob.size
    }
    let reason: SkillCollectionIneligibleReason | undefined
    if (skillMdTooLarge) reason = 'skill_md_too_large'
    else if (files.length > SKILL_MAX_FILES) reason = 'too_many_files'
    else if (knownBytes > SKILL_MAX_TOTAL_BYTES) reason = 'too_large'
    if (reason !== undefined) {
      return { relDir, eligible: false, reason, fileCount: files.length, knownBytes }
    }
    files.sort(compareLex)
    const skillIndex = files.indexOf('SKILL.md')
    if (skillIndex > 0) files.unshift(files.splice(skillIndex, 1)[0] as string)
    return {
      relDir,
      eligible: true,
      files,
      skippedFiles: [...skipped].sort(compareLex),
      knownBytes,
    }
  })

  return { skills, totalFound, truncated }
}
