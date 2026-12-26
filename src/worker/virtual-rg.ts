/**
 * Pure in-memory ripgrep-compatible engine for the browser Worker.
 *
 * Supports the fixed argv templates used by dsh's glob/grep tools and the
 * workspace @-file search: --files, --json, --regexp/-e, --glob/-g (last match
 * wins, negation, braces, **, *, ?, [...], escaping), --hidden, --null/-0,
 * --sort=modified/path, --path-separator=/, --no-config, --no-ignore and `--`.
 */
import { isCredentialsPath } from './opfs.ts'

export interface VirtualRgStat {
  readonly mtimeMs: number | bigint
  readonly size?: number | bigint
  isDirectory(): boolean
  isFile?(): boolean
}

function numberOf(value: number | bigint | undefined): number {
  return typeof value === 'bigint' ? Number(value) : value ?? 0
}

export interface VirtualRgDirent {
  readonly name: string
  isDirectory(): boolean
  isFile(): boolean
}

export interface VirtualRgVfs {
  existsSync(path: string): boolean
  statSync(path: string): VirtualRgStat
  readdirSync(path: string, options?: { withFileTypes?: boolean }): unknown
  readFileSync(path: string): string | Uint8Array
}

export interface VirtualRgOptions {
  readonly cwd: string
  readonly vfs: VirtualRgVfs
  readonly signal?: AbortSignal
}

export interface VirtualRgResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const MAX_CONTENT_FILE_BYTES = 8 * 1024 * 1024
const BINARY_PROBE_BYTES = 8 * 1024

interface ParsedArgs {
  files: boolean
  json: boolean
  hidden: boolean
  nullSeparator: boolean
  sort: 'modified' | 'path' | undefined
  regexp: string | undefined
  globs: string[]
  targets: string[]
}

interface GlobRule {
  readonly negated: boolean
  readonly dirOnly: boolean
  readonly hasSlash: boolean
  readonly regex: RegExp
}

interface FileEntry {
  readonly absolute: string
  readonly display: string
  readonly relCwd: string | undefined
  readonly relRoot: string
  readonly mtimeMs: number
  readonly size: number
}

function normalizePosix(input: string): string {
  const absolute = input.startsWith('/')
  const segments: string[] = []
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length > 0) segments.pop()
      continue
    }
    segments.push(segment)
  }
  if (!absolute && segments.length === 0) return '.'
  return `/${segments.join('/')}`
}

function resolvePath(cwd: string, path: string): string {
  return normalizePosix(path.startsWith('/') ? path : `${normalizePosix(cwd)}/${path}`)
}

function relativeTo(base: string, absolute: string): string | undefined {
  const root = normalizePosix(base)
  if (root === '/') return absolute === '/' ? '' : absolute.slice(1)
  if (absolute === root) return ''
  if (!absolute.startsWith(`${root}/`)) return undefined
  return absolute.slice(root.length + 1)
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function escapeRegExp(char: string): string {
  return /[\\^$.*+?()[\]{}|/]/u.test(char) ? `\\${char}` : char
}

function globToRegex(pattern: string): RegExp {
  const length = pattern.length
  let index = 0

  const parse = (stopAtBrace: boolean): string => {
    let out = ''
    while (index < length) {
      const char = pattern[index] as string
      if (stopAtBrace && (char === ',' || char === '}')) break
      if (char === '\\') {
        index += 1
        if (index < length) {
          out += escapeRegExp(pattern[index] as string)
          index += 1
        } else {
          out += '\\\\'
        }
        continue
      }
      if (char === '{') {
        index += 1
        const alternatives: string[] = []
        let closed = false
        while (index < length) {
          alternatives.push(parse(true))
          if (pattern[index] === ',') {
            index += 1
            continue
          }
          if (pattern[index] === '}') {
            index += 1
            closed = true
          }
          break
        }
        if (closed && alternatives.length > 0) {
          out += `(?:${alternatives.join('|')})`
        } else {
          out += '\\{'
        }
        continue
      }
      if (char === '*') {
        if (pattern[index + 1] === '*') {
          let next = index + 2
          while (pattern[next] === '*') next += 1
          if (pattern[next] === '/') {
            out += '(?:.*/)?'
            index = next + 1
          } else {
            out += '.*'
            index = next
          }
          continue
        }
        out += '[^/]*'
        index += 1
        continue
      }
      if (char === '?') {
        out += '[^/]'
        index += 1
        continue
      }
      if (char === '[') {
        let cursor = index + 1
        let charClass = '['
        if (pattern[cursor] === '!' || pattern[cursor] === '^') {
          charClass += '^'
          cursor += 1
        }
        if (pattern[cursor] === ']') {
          charClass += '\\]'
          cursor += 1
        }
        let closed = false
        while (cursor < length) {
          const current = pattern[cursor] as string
          if (current === '\\') {
            if (cursor + 1 < length) {
              charClass += `\\${pattern[cursor + 1] as string}`
              cursor += 2
              continue
            }
            charClass += '\\\\'
            cursor += 1
            continue
          }
          if (current === ']') {
            charClass += ']'
            cursor += 1
            closed = true
            break
          }
          charClass += current === '[' ? '\\[' : current
          cursor += 1
        }
        if (closed) {
          out += charClass
          index = cursor
          continue
        }
        out += '\\['
        index += 1
        continue
      }
      out += escapeRegExp(char)
      index += 1
    }
    return out
  }

  const source = parse(false)
  return new RegExp(`^${source}$`, 'u')
}

function compileGlobRule(pattern: string): GlobRule {
  let negated = false
  let raw = pattern
  if (raw.startsWith('!')) {
    negated = true
    raw = raw.slice(1)
  }
  let dirOnly = false
  if (raw.endsWith('/') && !raw.endsWith('\\/')) {
    dirOnly = true
    raw = raw.slice(0, -1)
  }
  if (raw.startsWith('/')) raw = raw.slice(1)
  const hasSlash = raw.includes('/')
  return { negated, dirOnly, hasSlash, regex: globToRegex(raw) }
}

function parseArgs(args: readonly string[]): { parsed: ParsedArgs } | { error: string } {
  const parsed: ParsedArgs = {
    files: false, json: false, hidden: false, nullSeparator: false,
    sort: undefined, regexp: undefined, globs: [], targets: [],
  }
  const takeValue = (index: number, flag: string): string | undefined => {
    const value = args[index]
    if (value === undefined) return undefined
    void flag
    return value
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === '--') {
      parsed.targets.push(...args.slice(index + 1))
      break
    }
    if (arg === '--no-config' || arg === '--no-ignore' || arg === '--path-separator=/') continue
    if (arg === '--files') { parsed.files = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--hidden') { parsed.hidden = true; continue }
    if (arg === '--null' || arg === '-0') { parsed.nullSeparator = true; continue }
    if (arg === '--sort=modified') { parsed.sort = 'modified'; continue }
    if (arg === '--sort=path') { parsed.sort = 'path'; continue }
    if (arg === '--sort') {
      const value = args[index + 1]
      if (value !== 'modified' && value !== 'path') return { error: `rg: invalid sort mode: ${value ?? ''}\n` }
      parsed.sort = value
      index += 1
      continue
    }
    if (arg.startsWith('--regexp=')) { parsed.regexp = arg.slice('--regexp='.length); continue }
    if (arg === '--regexp' || arg === '-e') {
      const value = takeValue(index + 1, arg)
      if (value === undefined) return { error: `rg: ${arg} requires a value\n` }
      parsed.regexp = value
      index += 1
      continue
    }
    if (arg.startsWith('-e') && arg.length > 2) { parsed.regexp = arg.slice(2); continue }
    if (arg.startsWith('--glob=')) { parsed.globs.push(arg.slice('--glob='.length)); continue }
    if (arg === '--glob' || arg === '-g') {
      const value = takeValue(index + 1, arg)
      if (value === undefined) return { error: `rg: ${arg} requires a value\n` }
      parsed.globs.push(value)
      index += 1
      continue
    }
    if (arg.startsWith('-g') && arg.length > 2) { parsed.globs.push(arg.slice(2)); continue }
    if (arg === '--path-separator') { index += 1; continue }
    if (arg.startsWith('--path-separator=')) continue
    if (arg.startsWith('-')) return { error: `rg: unrecognized flag: ${arg}\n` }
    parsed.targets.push(arg)
  }
  return { parsed }
}

function ruleMatches(
  rule: GlobRule,
  basename: string,
  candidates: readonly string[],
  isDirectory: boolean,
): boolean {
  if (rule.dirOnly && !isDirectory) return false
  if (!rule.hasSlash) return rule.regex.test(basename)
  for (const candidate of candidates) {
    if (candidate !== '' && rule.regex.test(candidate)) return true
  }
  return false
}

function matchRules(
  rules: readonly GlobRule[],
  basename: string,
  candidates: readonly string[],
  isDirectory: boolean,
  includeDirOnly: boolean,
  defaultUnmatched: boolean,
): boolean {
  let accepted = true
  let matched = false
  for (const rule of rules) {
    if (!includeDirOnly && rule.dirOnly) continue
    if (!ruleMatches(rule, basename, candidates, isDirectory)) continue
    matched = true
    accepted = !rule.negated
  }
  return matched ? accepted : defaultUnmatched
}

function displayForTarget(rawTarget: string | undefined, isDefault: boolean, relativeInTarget: string): string {
  if (isDefault) return relativeInTarget
  const raw = rawTarget ?? ''
  if (raw.startsWith('/')) {
    const base = normalizePosix(raw)
    return relativeInTarget === '' ? base : `${base}/${relativeInTarget}`
  }
  const trimmed = raw.replace(/\/+$/u, '')
  if (relativeInTarget === '') return trimmed === '' ? '.' : trimmed
  if (trimmed === '') return relativeInTarget
  if (trimmed === '.') return `./${relativeInTarget}`
  return `${trimmed}/${relativeInTarget}`
}

function readDirents(vfs: VirtualRgVfs, path: string): VirtualRgDirent[] | undefined {
  try {
    const raw = vfs.readdirSync(path, { withFileTypes: true })
    if (!Array.isArray(raw)) return undefined
    const entries: VirtualRgDirent[] = []
    for (const item of raw) {
      if (typeof item === 'string') {
        entries.push({ name: item, isDirectory: () => false, isFile: () => true })
        continue
      }
      const dirent = item as VirtualRgDirent
      if (dirent !== null && typeof dirent === 'object' && typeof dirent.name === 'string') entries.push(dirent)
    }
    entries.sort((left, right) => compareStrings(left.name, right.name))
    return entries
  } catch {
    return undefined
  }
}

function collectTargetFiles(
  parsed: ParsedArgs,
  rules: readonly GlobRule[],
  options: VirtualRgOptions,
  files: FileEntry[],
  errors: string[],
  explicitTargets: boolean,
): number {
  const cwd = normalizePosix(options.cwd)
  const vfs = options.vfs
  const isAborted = (): boolean => options.signal?.aborted === true
  const hasPositiveFileRule = rules.some(rule => !rule.negated && !rule.dirOnly)
  const rawTargets: Array<string | undefined> = explicitTargets ? parsed.targets : [undefined]
  let exitCode = 0
  let hiddenForDefault = parsed.hidden

  for (const rawTarget of rawTargets) {
    if (isAborted()) break
    const explicit = explicitTargets
    const targetAbs = rawTarget === undefined ? cwd : resolvePath(cwd, rawTarget)
    let stat: VirtualRgStat
    try {
      if (!vfs.existsSync(targetAbs)) throw new Error('missing')
      stat = vfs.statSync(targetAbs)
    } catch {
      errors.push(`rg: ${explicit ? rawTarget as string : targetAbs}: No such file or directory\n`)
      exitCode = 2
      continue
    }
    const targetHidden = explicit && rawTarget !== undefined
      ? rawTarget.split('/').some(segment => segment.startsWith('.') && segment !== '.' && segment !== '..')
      : false
    const includeHidden = hiddenForDefault || targetHidden
    if (!explicit) hiddenForDefault = includeHidden

    if (!stat.isDirectory()) {
      if (isCredentialsPath(targetAbs)) continue
      const relativeCwd = relativeTo(cwd, targetAbs)
      const relRoot = targetAbs.slice(targetAbs.lastIndexOf('/') + 1)
      const display = explicit && rawTarget !== undefined
        ? (rawTarget.startsWith('/') ? normalizePosix(rawTarget) : rawTarget.replace(/\/+$/u, ''))
        : relRoot
      const candidates = [relativeCwd, relRoot].filter((value): value is string => value !== undefined && value !== '')
      const basename = relRoot
      if (!includeHidden && basename.startsWith('.')) continue
      if (!matchRules(rules, basename, candidates, false, false, !hasPositiveFileRule)) continue
      files.push({
        absolute: targetAbs,
        display,
        relCwd: relativeCwd,
        relRoot,
        mtimeMs: numberOf(stat.mtimeMs),
        size: numberOf(stat.size),
      })
      continue
    }

    const walk = (directoryAbs: string, relativeInTarget: string, relativeCwd: string | undefined): void => {
      if (isAborted()) return
      const entries = readDirents(vfs, directoryAbs)
      if (entries === undefined) return
      for (const entry of entries) {
        if (isAborted()) return
        const childAbs = directoryAbs === '/' ? `/${entry.name}` : `${directoryAbs}/${entry.name}`
        const childInTarget = relativeInTarget === '' ? entry.name : `${relativeInTarget}/${entry.name}`
        const childRelCwd = relativeCwd === undefined
          ? undefined
          : relativeCwd === '' ? entry.name : `${relativeCwd}/${entry.name}`
        if (isCredentialsPath(childAbs)) continue
        if (!includeHidden && entry.name.startsWith('.')) continue
        const isDirectory = entry.isDirectory()
        const candidates = [childRelCwd, childInTarget]
          .filter((value): value is string => value !== undefined && value !== '')
        if (isDirectory) {
          if (!matchRules(rules, entry.name, candidates, true, true, true)) continue
          walk(childAbs, childInTarget, childRelCwd)
          continue
        }
        if (!entry.isFile()) continue
        if (!matchRules(rules, entry.name, candidates, false, false, !hasPositiveFileRule)) continue
        let fileStat: VirtualRgStat
        try {
          fileStat = vfs.statSync(childAbs)
        } catch {
          continue
        }
        if (fileStat.isDirectory()) continue
        const display = displayForTarget(rawTarget, !explicit, childInTarget)
        files.push({
          absolute: childAbs,
          display,
          relCwd: childRelCwd,
          relRoot: childInTarget,
          mtimeMs: numberOf(fileStat.mtimeMs),
          size: numberOf(fileStat.size),
        })
      }
    }
    walk(targetAbs, '', relativeTo(cwd, targetAbs))
  }
  return exitCode
}

export function runVirtualRipgrep(args: readonly string[], options: VirtualRgOptions): VirtualRgResult {
  const parsedResult = parseArgs(args)
  if ('error' in parsedResult) return { exitCode: 2, stdout: '', stderr: parsedResult.error }
  const parsed = parsedResult.parsed
  const rules = parsed.globs.map(compileGlobRule)

  let regex: RegExp | undefined
  if (!parsed.files) {
    if (parsed.regexp === undefined) {
      return { exitCode: 2, stdout: '', stderr: 'rg: regexp must be specified for content search\n' }
    }
    let pattern = parsed.regexp
    let flags = ''
    while (pattern.startsWith('(?') && /^\(\?[ims]+\)/u.test(pattern)) {
      const end = pattern.indexOf(')')
      const optionsFlags = pattern.slice(2, end)
      for (const flag of optionsFlags) if (!flags.includes(flag)) flags += flag
      pattern = pattern.slice(end + 1)
    }
    try {
      regex = new RegExp(pattern, flags)
    } catch (error) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `rg: regex parse error: ${error instanceof Error ? error.message : String(error)}\n`,
      }
    }
  }

  const files: FileEntry[] = []
  const errors: string[] = []
  const explicitTargets = parsed.targets.length > 0
  const targetExitCode = collectTargetFiles(parsed, rules, options, files, errors, explicitTargets)

  if (options.signal?.aborted === true) {
    return { exitCode: 1, stdout: '', stderr: errors.join('') }
  }

  if (parsed.sort === 'path') {
    files.sort((left, right) => compareStrings(left.display, right.display))
  } else if (parsed.sort === 'modified') {
    files.sort((left, right) => left.mtimeMs - right.mtimeMs || compareStrings(left.display, right.display))
  }

  if (parsed.files) {
    if (files.length === 0) return { exitCode: targetExitCode === 2 ? 2 : 1, stdout: '', stderr: errors.join('') }
    const separator = parsed.nullSeparator ? '\0' : '\n'
    return {
      exitCode: targetExitCode === 2 ? 2 : 0,
      stdout: files.map(file => `${file.display}${separator}`).join(''),
      stderr: errors.join(''),
    }
  }

  const stdoutChunks: string[] = []
  let matched = false
  const aborted = (): boolean => options.signal?.aborted === true
  for (const file of files) {
    if (aborted()) break
    if (file.size > MAX_CONTENT_FILE_BYTES) continue
    let raw: string | Uint8Array
    try {
      raw = options.vfs.readFileSync(file.absolute)
    } catch {
      // Deferred/not-yet-hydrated or unreadable files are skipped quietly.
      continue
    }
    const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw
    if (bytes.byteLength > MAX_CONTENT_FILE_BYTES) continue
    let binary = false
    const probeLength = Math.min(bytes.byteLength, BINARY_PROBE_BYTES)
    for (let index = 0; index < probeLength; index += 1) {
      if (bytes[index] === 0) { binary = true; break }
    }
    if (binary) continue
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(bytes)
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string
      if (regex === undefined || !regex.test(line)) continue
      matched = true
      stdoutChunks.push(`${JSON.stringify({
        type: 'match',
        data: {
          path: { text: file.display },
          lines: { text: `${line}\n` },
          line_number: index + 1,
        },
      })}\n`)
    }
  }

  return {
    exitCode: targetExitCode === 2 ? 2 : matched ? 0 : 1,
    stdout: stdoutChunks.join(''),
    stderr: errors.join(''),
  }
}
