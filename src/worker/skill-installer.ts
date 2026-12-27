/**
 * Host Worker depth-defence skill installer. Writes only beneath
 * `/dsh/home/skills/<name>/`; VFS subscriptions automatically mirror to OPFS
 * and notify the upstream dsh-skill-filesystem VFS watcher (no forged events).
 */
import { isCredentialsPath, isPlatformConfigPath } from './opfs.ts'
import {
  isValidSkillName, validateSkillInstallPayload, type SkillFilePayload,
} from '../shared/skill-validation.ts'

export const SKILLS_VFS_ROOT = '/dsh/home/skills'

/** Minimal VFS slice needed by the installer (satisfied by MemoryVfs). */
export interface SkillInstallerVfs {
  existsSync(path: string): boolean
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean }
  readdirSync(path: string, options?: { withFileTypes?: boolean }): unknown[]
  mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined
  writeFileSync(path: string, data: string | Uint8Array): void
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

export interface SkillExistsResult {
  readonly exists: boolean
  readonly existingFiles: readonly string[]
}

export type SkillInstallResult =
  | { readonly ok: true; readonly name: string; readonly installedFiles: readonly string[] }
  | {
    readonly ok: false
    readonly code: 'ALREADY_EXISTS' | 'INVALID_PAYLOAD' | 'PATH_REJECTED' | 'VFS_ERROR'
    readonly error: string
  }

export interface SkillInstallRequest {
  readonly name: string
  readonly files: readonly SkillFilePayload[]
  readonly overwrite?: boolean
  readonly overwriteConfirmed?: boolean
}

function skillRootFor(name: string): string {
  return `${SKILLS_VFS_ROOT}/${name}`
}

function collectRelativeFiles(vfs: SkillInstallerVfs, directory: string, prefix: string, out: string[]): void {
  let entries: unknown[]
  try {
    entries = vfs.readdirSync(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object') continue
    const entry = raw as { name?: unknown; isDirectory?(): boolean; isFile?(): boolean }
    if (typeof entry.name !== 'string') continue
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = `${directory}/${entry.name}`
    let isDirectory = typeof entry.isDirectory === 'function' ? entry.isDirectory() : false
    let isFile = typeof entry.isFile === 'function' ? entry.isFile() : false
    if (!isDirectory && !isFile) {
      try {
        const stat = vfs.statSync(full)
        isDirectory = stat.isDirectory()
        isFile = stat.isFile()
      } catch {
        continue
      }
    }
    if (isDirectory) collectRelativeFiles(vfs, full, rel, out)
    else if (isFile) out.push(rel)
  }
}

/** Report whether `/dsh/home/skills/<name>` exists and its relative file names. */
export function checkSkillExists(vfs: SkillInstallerVfs, name: string): SkillExistsResult {
  if (!isValidSkillName(name)) return { exists: false, existingFiles: [] }
  const root = skillRootFor(name)
  if (!vfs.existsSync(root)) return { exists: false, existingFiles: [] }
  const existingFiles: string[] = []
  try {
    if (vfs.statSync(root).isDirectory()) collectRelativeFiles(vfs, root, '', existingFiles)
  } catch {
    // An unreadable root still counts as an existing install target.
  }
  existingFiles.sort()
  return { exists: true, existingFiles }
}

/**
 * Validate and atomically install one skill bundle under
 * `/dsh/home/skills/<name>/`. Overwrite removes the whole previous skill root
 * first so stale files cannot survive.
 */
export function installSkillToVfs(vfs: SkillInstallerVfs, request: SkillInstallRequest): SkillInstallResult {
  const name = typeof request?.name === 'string' ? request.name : ''
  const files = Array.isArray(request?.files) ? request.files : []
  const validation = validateSkillInstallPayload(name, files)
  if (!validation.ok) {
    return { ok: false, code: 'INVALID_PAYLOAD', error: validation.message }
  }
  const root = skillRootFor(name)
  const targets: Array<{ relPath: string; absPath: string; content: string }> = []
  for (const file of files) {
    const absPath = `${root}/${file.path}`
    if (isCredentialsPath(absPath) || isPlatformConfigPath(absPath)) {
      return { ok: false, code: 'PATH_REJECTED', error: `Protected path cannot be written: ${absPath}` }
    }
    if (!absPath.startsWith(`${root}/`)) {
      return { ok: false, code: 'PATH_REJECTED', error: `Path escapes skill root: ${file.path}` }
    }
    targets.push({ relPath: file.path, absPath, content: file.content })
  }

  try {
    const exists = checkSkillExists(vfs, name).exists
    const overwrite = request.overwrite === true || request.overwriteConfirmed === true
    if (exists && !overwrite) {
      return { ok: false, code: 'ALREADY_EXISTS', error: `Skill "${name}" already exists` }
    }
    if (exists && overwrite) {
      vfs.rmSync(root, { recursive: true, force: true })
    }
    vfs.mkdirSync(root, { recursive: true })
    for (const target of targets) {
      const parent = target.absPath.slice(0, target.absPath.lastIndexOf('/'))
      if (parent !== root) vfs.mkdirSync(parent, { recursive: true })
      vfs.writeFileSync(target.absPath, target.content)
    }
    return { ok: true, name, installedFiles: targets.map(target => target.relPath) }
  } catch (error) {
    return {
      ok: false,
      code: 'VFS_ERROR',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
