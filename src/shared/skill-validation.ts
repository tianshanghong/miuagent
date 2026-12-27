/**
 * Shared GitHub skill-bundle validation invariants used by both the Page
 * parser and the Host Worker installer. The Worker always re-runs these checks
 * independently as defence in depth.
 */

export const SKILL_MAX_FILES = 10
export const SKILL_MAX_TOTAL_BYTES = 65_536
export const SKILL_MAX_DEPTH = 3
export const SKILL_MAX_SUBREQUESTS = 20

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
    totalBytes += encoder.encode(file.content).byteLength
    if (path === 'SKILL.md') hasSkillMd = true
  }
  if (!hasSkillMd) {
    return { ok: false, code: 'missing_skill_md', message: 'Skill must contain SKILL.md' }
  }
  if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
    return { ok: false, code: 'too_large', message: `Skill exceeds ${String(SKILL_MAX_TOTAL_BYTES)} bytes` }
  }
  return { ok: true, totalBytes }
}
