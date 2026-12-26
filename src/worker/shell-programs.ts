/**
 * High-frequency 80/20 shell command enhancements for the browser Worker shell:
 * enhanced head/tail/ls/find/sed plus diff/du/type/command/uname.
 */
import picomatch from 'picomatch'
import { basename, resolve } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/module-system/posix-path.ts'
import { describeFailure, resolveIn } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { parseOptions, toLines } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/programs/options.ts'
import { standardPrograms } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/programs/index.ts'
import type { ShellFileSystem, ShellIo, ShellProgram, ShellState, ShellStats } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/types.ts'
import { base64ToBytes, bytesToBase64 } from '../shared/base64.ts'
import type { BinaryShellFileSystem } from './shell-child.ts'

async function readInputs(
  program: string,
  operands: readonly string[],
  io: ShellIo,
  state: ShellState,
  fs: ShellFileSystem,
): Promise<{ sources: { name: string; text: string }[]; status: number }> {
  if (operands.length === 0) return { sources: [{ name: '-', text: io.stdin }], status: 0 }
  const sources: { name: string; text: string }[] = []
  let status = 0
  for (const operand of operands) {
    if (operand === '-') {
      sources.push({ name: '-', text: io.stdin })
      continue
    }
    try {
      sources.push({ name: operand, text: await fs.readText(resolveIn(state.cwd, operand)) })
    } catch (error) {
      io.err(`${describeFailure(program, operand, error)}\n`)
      status = 1
    }
  }
  return { sources, status }
}

function terminated(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return String(bytes)
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}M`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}G`
}

// ── head / tail ─────────────────────────────────────────────────────────────

function parseLineCountArgs(argv: readonly string[]): { count: number; fromStart: boolean; operands: string[] } {
  const words = argv.slice(1)
  const operands: string[] = []
  let raw: string | undefined
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string
    if (word === '--') {
      operands.push(...words.slice(index + 1))
      break
    }
    if (word === '-n') {
      raw = words[index + 1]
      index += 1
      continue
    }
    if (word.startsWith('-n') && word.length > 2) {
      raw = word.slice(2)
      continue
    }
    if (/^-\d+$/u.test(word)) {
      raw = word.slice(1)
      continue
    }
    if (word.startsWith('-') && word !== '-') {
      operands.push(word)
      continue
    }
    operands.push(word)
  }
  let fromStart = false
  let count = 10
  if (raw !== undefined) {
    if (raw.startsWith('+')) {
      fromStart = true
      const parsed = Number.parseInt(raw.slice(1), 10)
      count = Number.isFinite(parsed) ? Math.max(1, parsed) : 1
    } else {
      const parsed = Number.parseInt(raw, 10)
      count = Number.isFinite(parsed) ? Math.max(0, parsed) : 10
    }
  }
  return { count, fromStart, operands }
}

const head: ShellProgram = async (argv, io, state, fs) => {
  const { count, operands } = parseLineCountArgs(['head', ...argv.slice(1)])
  const { sources, status } = await readInputs('head', operands, io, state, fs)
  for (const [index, source] of sources.entries()) {
    if (sources.length > 1) io.out(`${index > 0 ? '\n' : ''}==> ${source.name} <==\n`)
    io.out(terminated(toLines(source.text).slice(0, count).join('\n')))
  }
  return status
}

const tail: ShellProgram = async (argv, io, state, fs) => {
  const { count, fromStart, operands } = parseLineCountArgs(['tail', ...argv.slice(1)])
  const { sources, status } = await readInputs('tail', operands, io, state, fs)
  for (const [index, source] of sources.entries()) {
    if (sources.length > 1) io.out(`${index > 0 ? '\n' : ''}==> ${source.name} <==\n`)
    const lines = toLines(source.text)
    const selected = fromStart
      ? lines.slice(count - 1)
      : count === 0 ? [] : lines.slice(-count)
    io.out(terminated(selected.join('\n')))
  }
  return status
}

// ── ls ──────────────────────────────────────────────────────────────────────

function longEntry(stats: ShellStats | undefined, name: string, human: boolean): string {
  const sizeValue = stats?.size ?? 0
  const size = human ? humanSize(sizeValue).padStart(6) : String(sizeValue).padStart(8)
  const modified = new Date(stats?.mtimeMs ?? 0).toISOString().replace('T', ' ').slice(0, 16)
  return `${stats?.directory === true ? 'drwxr-xr-x' : '-rw-r--r--'} ${size} ${modified} ${name}`
}

const ls: ShellProgram = async (argv, io, state, fs) => {
  const options = parseOptions(argv)
  const showHidden = options.flags.has('a') || options.flags.has('A')
  const long = options.flags.has('l')
  const human = options.flags.has('h')
  const recursive = options.flags.has('R')
  const directoryItself = options.flags.has('d')
  const operands = options.operands.length > 0 ? options.operands : ['.']
  let status = 0
  let printedHeader = false

  const printDir = async (path: string, displayPath: string, label: string | undefined): Promise<void> => {
    const baseEntries = (await fs.list(path))
      .filter(entry => showHidden || !entry.name.startsWith('.'))
      .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    const entries = options.flags.has('a')
      ? [{ name: '.', directory: true }, { name: '..', directory: true }, ...baseEntries]
      : baseEntries
    if (label !== undefined) {
      if (printedHeader) io.out('\n')
      io.out(`${label}:\n`)
      printedHeader = true
    }
    for (const entry of entries) {
      const shown = long
        ? longEntry(await fs.stat(resolve(path, entry.name)), entry.name, human)
        : entry.name
      io.out(`${shown}\n`)
    }
    if (recursive) {
      for (const entry of baseEntries) {
        if (!entry.directory) continue
        const childPath = resolve(path, entry.name)
        const childDisplay = displayPath === '.' ? `./${entry.name}` : `${displayPath.replace(/\/+$/u, '')}/${entry.name}`
        await printDir(childPath, childDisplay, childDisplay)
      }
    }
  }

  for (const operand of operands) {
    const path = resolveIn(state.cwd, operand)
    const stats = await fs.stat(path)
    if (stats === undefined) {
      io.err(`ls: ${operand}: No such file or directory\n`)
      status = 2
      continue
    }
    if (!stats.directory || directoryItself) {
      io.out(`${long ? longEntry(stats, operand, human) : operand}\n`)
      continue
    }
    await printDir(path, operand, operands.length > 1 || recursive ? operand : undefined)
  }
  return status
}

// ── find ────────────────────────────────────────────────────────────────────

type FindPredicate = (display: string, name: string, stats: ShellStats) => boolean

const find: ShellProgram = async (argv, io, state, fs) => {
  const words = argv.slice(1)
  const roots: string[] = []
  const predicates: FindPredicate[] = []
  let minDepth = 0
  let maxDepth = Number.POSITIVE_INFINITY
  let index = 0
  while (index < words.length && !words[index]?.startsWith('-') && words[index] !== '!') {
    roots.push(words[index] as string)
    index += 1
  }
  const parsePredicate = (): FindPredicate | undefined => {
    const word = words[index]
    if (word === undefined) return undefined
    if (word === '-not' || word === '!') {
      index += 1
      const inner = parsePredicate()
      return inner === undefined ? undefined : (display, name, stats) => !inner(display, name, stats)
    }
    index += 1
    if (word === '-name' || word === '-iname') {
      const pattern = words[index]
      index += 1
      if (pattern === undefined) return undefined
      const matcher = picomatch(pattern, { dot: true, ...(word === '-iname' ? { nocase: true } : {}) })
      return (_display, name) => matcher(name)
    }
    if (word === '-path') {
      const pattern = words[index]
      index += 1
      if (pattern === undefined) return undefined
      const matcher = picomatch(pattern, { dot: true })
      return display => matcher(display)
    }
    if (word === '-type') {
      const kind = words[index]
      index += 1
      if (kind !== 'f' && kind !== 'd') return undefined
      return (_display, _name, stats) => (kind === 'd') === stats.directory
    }
    if (word === '-maxdepth' || word === '-mindepth') {
      const value = Number.parseInt(words[index] ?? '', 10)
      index += 1
      if (!Number.isFinite(value) || value < 0) return undefined
      if (word === '-maxdepth') maxDepth = value
      else minDepth = value
      return () => true
    }
    io.err(`find: unsupported predicate ${word}\n`)
    return undefined
  }
  while (index < words.length) {
    const predicate = parsePredicate()
    if (predicate === undefined) return 2
    predicates.push(predicate)
  }
  let status = 0
  const visit = async (path: string, display: string, depth: number): Promise<void> => {
    const stats = await fs.stat(path)
    if (stats === undefined) {
      io.err(`find: ${display}: No such file or directory\n`)
      status = 1
      return
    }
    if (depth >= minDepth && depth <= maxDepth && predicates.every(predicate => predicate(display, basename(display), stats))) {
      io.out(`${display}\n`)
    }
    if (!stats.directory || depth >= maxDepth) return
    const entries = (await fs.list(path)).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    for (const entry of entries) {
      const childPath = resolve(path, entry.name)
      const childDisplay = display === '/' ? `/${entry.name}` : `${display.replace(/\/+$/u, '')}/${entry.name}`
      await visit(childPath, childDisplay, depth + 1)
    }
  }
  for (const root of roots.length > 0 ? roots : ['.']) {
    await visit(resolveIn(state.cwd, root), root, 0)
  }
  return status
}

// ── sed ─────────────────────────────────────────────────────────────────────

const sed: ShellProgram = async (argv, io, state, fs) => {
  const scripts: string[] = []
  const operands: string[] = []
  let quiet = false
  let sawScriptFlag = false
  const words = argv.slice(1)
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string
    if (word === '--') {
      operands.push(...words.slice(index + 1))
      break
    }
    if (word === '-n') { quiet = true; continue }
    if (word === '-e') {
      const script = words[index + 1]
      if (script === undefined) { io.err('sed: -e requires a script\n'); return 2 }
      scripts.push(script)
      sawScriptFlag = true
      index += 1
      continue
    }
    if (word.startsWith('-e') && word.length > 2) {
      scripts.push(word.slice(2))
      sawScriptFlag = true
      continue
    }
    if (word.startsWith('-') && !word.startsWith('-n') && scripts.length === 0) {
      if (/^-[inEru]+$/u.test(word)) {
        if (word.includes('n')) quiet = true
        continue
      }
    }
    if (!sawScriptFlag && scripts.length === 0) {
      scripts.push(word)
      sawScriptFlag = true
    } else {
      operands.push(word)
    }
  }
  if (scripts.length === 0) {
    io.err('sed: no script given\n')
    return 2
  }
  type LineRef = number | 'last'
  type ParsedScript = { kind: 'sub'; matcher: RegExp; replacement: string } | { kind: 'print'; start: LineRef; end: LineRef }
  const parsedScripts: ParsedScript[] = []
  const lineRef = (raw: string): LineRef => raw === '$' ? 'last' : Number.parseInt(raw, 10)
  for (const script of scripts) {
    const printRange = /^(\d+|\$)(?:,(\d+|\$))?p$/u.exec(script)
    if (printRange !== null) {
      const start = lineRef(printRange[1] as string)
      const endRaw = printRange[2]
      const end = endRaw === undefined ? start : lineRef(endRaw)
      parsedScripts.push({ kind: 'print', start, end })
      continue
    }
    const parsed = /^s(.)(.*?[^\\])?\1(.*?)\1([gi]*)$/u.exec(script)
    if (parsed === null) {
      io.err('sed: unsupported script\n')
      return 2
    }
    const [, , pattern = '', replacement = '', modifiers = ''] = parsed
    let matcher: RegExp
    try {
      matcher = new RegExp(pattern, modifiers.includes('g') ? `g${modifiers.replace('g', '')}` : modifiers)
    } catch (error) {
      io.err(`sed: invalid pattern: ${error instanceof Error ? error.message : String(error)}\n`)
      return 2
    }
    parsedScripts.push({ kind: 'sub', matcher, replacement: replacement.replace(/\\(\d)/gu, '$$$1') })
  }
  const { sources, status } = await readInputs('sed', operands, io, state, fs)
  for (const source of sources) {
    const lines = toLines(source.text)
    for (let index = 0; index < lines.length; index += 1) {
      let text = lines[index] as string
      let shouldPrint = !quiet
      const lineNumber = index + 1
      for (const script of parsedScripts) {
        if (script.kind === 'print') {
          const start = script.start === 'last' ? lines.length : script.start
          const end = script.end === 'last' ? lines.length : script.end
          if (lineNumber >= start && lineNumber <= end) shouldPrint = true
        } else {
          text = text.replace(script.matcher, script.replacement)
        }
      }
      if (shouldPrint) io.out(`${text}\n`)
    }
  }
  return status
}

// ── diff ────────────────────────────────────────────────────────────────────

function commonTrim(a: string[], b: string[]): { a: string[]; b: string[]; prefix: number; suffix: number } {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1
  return { a: a.slice(prefix, a.length - suffix), b: b.slice(prefix, b.length - suffix), prefix, suffix }
}

function unifiedDiff(aText: string, bText: string, aName: string, bName: string): string {
  const a = toLines(aText)
  const b = toLines(bText)
  const { a: coreA, b: coreB, prefix } = commonTrim(a, b)
  const width = coreB.length + 1
  const dp = new Uint16Array((coreA.length + 1) * width)
  for (let i = coreA.length - 1; i >= 0; i -= 1) {
    for (let j = coreB.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] = coreA[i] === coreB[j]
        ? (dp[(i + 1) * width + j + 1] as number) + 1
        : Math.max(dp[(i + 1) * width + j] as number, dp[i * width + j + 1] as number)
    }
  }
  const lines: string[] = []
  let i = 0
  let j = 0
  while (i < coreA.length || j < coreB.length) {
    if (i < coreA.length && j < coreB.length && coreA[i] === coreB[j]) {
      lines.push(` ${coreA[i] as string}`)
      i += 1
      j += 1
    } else if (j < coreB.length && (i >= coreA.length || (dp[i * width + j + 1] as number) > (dp[(i + 1) * width + j] as number))) {
      lines.push(`+${coreB[j] as string}`)
      j += 1
    } else {
      lines.push(`-${coreA[i] as string}`)
      i += 1
    }
  }
  const aStart = coreA.length === 0 ? prefix : prefix + 1
  const bStart = coreB.length === 0 ? prefix : prefix + 1
  return `--- ${aName}\n+++ ${bName}\n@@ -${String(aStart)},${String(coreA.length)} +${String(bStart)},${String(coreB.length)} @@\n${lines.map(line => `${line}\n`).join('')}`
}

const diff: ShellProgram = async (argv, io, state, fs) => {
  const options = parseOptions(argv)
  const operands = options.operands
  if (operands.length !== 2) {
    io.err('diff: expected exactly two files\n')
    return 2
  }
  const [aName, bName] = operands as [string, string]
  let aText: string
  let bText: string
  try {
    aText = await fs.readText(resolveIn(state.cwd, aName))
    bText = await fs.readText(resolveIn(state.cwd, bName))
  } catch (error) {
    const target = (error as { path?: string }).path ?? aName
    io.err(`${describeFailure('diff', target, error)}\n`)
    return 2
  }
  if (aText === bText) return 0
  if (options.flags.has('q')) {
    io.out(`Files ${aName} and ${bName} differ\n`)
    return 1
  }
  const a = toLines(aText)
  const b = toLines(bText)
  const tooLarge = a.length > 4000 || b.length > 4000
  const trimmed = commonTrim(a, b)
  const oversizedCore = trimmed.a.length * trimmed.b.length > 4_000_000
  if (tooLarge || oversizedCore) {
    io.out('Files differ (too large for built-in diff; use python3 difflib)\n')
    return 1
  }
  if (options.flags.has('u')) {
    io.out(unifiedDiff(aText, bText, aName, bName))
    return 1
  }
  io.out(`Files ${aName} and ${bName} differ\n`)
  return 1
}

// ── du ──────────────────────────────────────────────────────────────────────

const du: ShellProgram = async (argv, io, state, fs) => {
  const options = parseOptions(argv, new Set(['d']))
  const summarize = options.flags.has('s')
  const human = options.flags.has('h')
  const depthRaw = options.values.get('d') ?? options.values.get('max-depth')
  const maxDepth = depthRaw === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Number.parseInt(depthRaw, 10) || 0)
  const operands = options.operands.length > 0 ? options.operands : ['.']
  let status = 0
  for (const operand of operands) {
    const path = resolveIn(state.cwd, operand.replace(/\/+$/u, '') || '/')
    const stats = await fs.stat(path)
    if (stats === undefined) {
      io.err(`du: ${operand}: No such file or directory\n`)
      status = 1
      continue
    }
    if (!stats.directory) {
      const size = stats.size
      io.out(`${human ? humanSize(size) : String(size)}\t${operand}\n`)
      continue
    }
    const rows: Array<{ text: string; depth: number }> = []
    const walk = async (childPath: string, display: string, depth: number): Promise<number> => {
      const childStats = await fs.stat(childPath)
      if (childStats === undefined) return 0
      if (!childStats.directory) return childStats.size
      let total = 0
      for (const entry of await fs.list(childPath)) {
        total += await walk(resolve(childPath, entry.name), `${display.replace(/\/+$/u, '')}/${entry.name}`, depth + 1)
      }
      rows.push({ text: `${human ? humanSize(total) : String(total)}\t${display}`, depth })
      return total
    }
    await walk(path, operand, 0)
    const selected = summarize ? rows.filter(row => row.depth === 0) : rows.filter(row => row.depth <= maxDepth)
    selected.sort((left, right) => left.depth - right.depth || (left.text < right.text ? -1 : 1))
    for (const row of selected) io.out(`${row.text}\n`)
  }
  return status
}

// ── type / command / uname ──────────────────────────────────────────────────

const typeProgram: ShellProgram = (argv, io) => {
  if (argv.length < 2) return 1
  let status = 0
  for (const name of argv.slice(1)) {
    if (standardPrograms().has(name)) io.out(`${name} is a shell builtin\n`)
    else {
      io.err(`type: ${name}: not found\n`)
      status = 1
    }
  }
  return status
}

const commandProgram: ShellProgram = async (argv, io, state, fs) => {
  if (argv[1] === '-v') {
    const name = argv[2]
    if (name === undefined || !standardPrograms().has(name)) return 1
    io.out(`${name}\n`)
    return 0
  }
  if (argv[1] === '-V') {
    const name = argv[2]
    if (name === undefined || !standardPrograms().has(name)) {
      io.err(`command: ${name ?? ''}: not found\n`)
      return 1
    }
    io.out(`${name} is a shell builtin\n`)
    return 0
  }
  const name = argv[1]
  if (name === undefined) return 0
  const program = standardPrograms().get(name)
  if (program === undefined) {
    io.err(`command: ${name}: command not found\n`)
    return 127
  }
  return await program([name, ...argv.slice(2)], io, state, fs)
}

const uname: ShellProgram = (argv, io) => {
  const flags = new Set<string>()
  for (const word of argv.slice(1)) {
    if (word === '--') continue
    if (word.startsWith('-')) {
      for (const letter of word.slice(1)) flags.add(letter)
    }
  }
  const values: Record<string, string> = {
    s: 'Linux',
    n: 'dsh-web',
    r: 'dsh-web-browser',
    m: 'wasm32',
  }
  if (flags.size === 0) flags.add('s')
  if (flags.has('a')) {
    io.out(`${values.s} ${values.n} ${values.r} ${values.m}\n`)
    return 0
  }
  const parts: string[] = []
  for (const key of ['s', 'n', 'r', 'm']) if (flags.has(key)) parts.push(values[key] as string)
  io.out(`${parts.join(' ')}\n`)
  return 0
}


// ── binary-safe cp / base64 / sha256sum ─────────────────────────────────────

function bytesFromRawString(text: string): Uint8Array {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0xff) return new TextEncoder().encode(text)
  }
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index) & 0xff
  return bytes
}

function rawStringFromBytes(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let output = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
    output += String.fromCharCode(...chunk)
  }
  return output
}

async function readFsBytes(_program: string, path: string, state: ShellState, fs: ShellFileSystem): Promise<Uint8Array> {
  const absolute = resolveIn(state.cwd, path)
  const binary = fs as BinaryShellFileSystem
  if (typeof binary.readBytes === 'function') return await binary.readBytes(absolute)
  try {
    return new TextEncoder().encode(await fs.readText(absolute))
  } catch (error) {
    const failure = error as { path?: string }
    if (failure.path === undefined) failure.path = path
    throw error
  }
}

async function writeFsBytes(fs: ShellFileSystem, path: string, bytes: Uint8Array): Promise<void> {
  const binary = fs as BinaryShellFileSystem
  if (typeof binary.writeBytes === 'function') {
    await binary.writeBytes(path, bytes)
    return
  }
  await fs.writeText(path, new TextDecoder().decode(bytes))
}

const cp: ShellProgram = async (argv, io, state, fs) => {
  const options = parseOptions(argv)
  const recursive = options.flags.has('r') || options.flags.has('R') || options.flags.has('a')
  const operands = [...options.operands]
  if (operands.length < 2) {
    io.err('cp: missing file operand\n')
    return 1
  }
  const destinationOperand = operands.pop() as string
  const sources = operands
  const destinationPath = resolveIn(state.cwd, destinationOperand)
  let destinationIsDirectory = false
  try {
    destinationIsDirectory = (await fs.stat(destinationPath))?.directory === true
  } catch {
    destinationIsDirectory = false
  }
  if (sources.length > 1 && !destinationIsDirectory) {
    io.err(`cp: target '${destinationOperand}' is not a directory\n`)
    return 1
  }

  let status = 0
  const copyFile = async (sourcePath: string, targetPath: string, display: string): Promise<void> => {
    try {
      const bytes = await readFsBytes('cp', sourcePath, state, fs)
      await writeFsBytes(fs, targetPath, bytes)
    } catch (error) {
      const target = (error as { path?: string }).path ?? display
      io.err(`${describeFailure('cp', target, error)}\n`)
      status = 1
    }
  }
  const copyDirectory = async (sourcePath: string, targetPath: string, display: string): Promise<void> => {
    try {
      const existing = await fs.stat(targetPath)
      if (existing !== undefined && !existing.directory) {
        io.err(`cp: cannot overwrite non-directory '${display}' with a directory\n`)
        status = 1
        return
      }
      await fs.mkdir(targetPath, true)
      const entries = await fs.list(sourcePath)
      for (const entry of entries) {
        const childSource = resolve(sourcePath, entry.name)
        const childTarget = resolve(targetPath, entry.name)
        const childDisplay = `${display.replace(/\/+$/u, '')}/${entry.name}`
        if (entry.directory) await copyDirectory(childSource, childTarget, childDisplay)
        else await copyFile(childSource, childTarget, childDisplay)
      }
    } catch (error) {
      const target = (error as { path?: string }).path ?? display
      io.err(`${describeFailure('cp', target, error)}\n`)
      status = 1
    }
  }

  for (const sourceOperand of sources) {
    const sourcePath = resolveIn(state.cwd, sourceOperand)
    let stats: ShellStats | undefined
    try {
      stats = await fs.stat(sourcePath)
    } catch (error) {
      const target = (error as { path?: string }).path ?? sourceOperand
      io.err(`${describeFailure('cp', target, error)}\n`)
      status = 1
      continue
    }
    if (stats === undefined) {
      io.err(`cp: ${sourceOperand}: No such file or directory\n`)
      status = 1
      continue
    }
    if (stats.directory && !recursive) {
      io.err(`cp: -r not specified; omitting directory '${sourceOperand}'\n`)
      status = 1
      continue
    }
    const targetPath = destinationIsDirectory
      ? resolve(destinationPath, basename(sourcePath))
      : destinationPath
    if (targetPath === sourcePath) {
      io.err(`cp: '${sourceOperand}' and '${destinationOperand}' are the same file\n`)
      status = 1
      continue
    }
    if (stats.directory && (sourcePath === '/' || targetPath.startsWith(`${sourcePath}/`))) {
      io.err(`cp: cannot copy a directory, '${sourceOperand}', into itself, '${destinationOperand}'\n`)
      status = 1
      continue
    }
    if (stats.directory) await copyDirectory(sourcePath, targetPath, sourceOperand)
    else await copyFile(sourcePath, targetPath, sourceOperand)
  }
  return status
}

const base64: ShellProgram = async (argv, io, state, fs) => {
  const options = parseOptions(argv, new Set(['w']))
  const decode = options.flags.has('d') || options.flags.has('decode')
  let wrap = 76
  const wrapRaw = options.values.get('w')
  if (wrapRaw !== undefined) {
    if (!/^\d+$/u.test(wrapRaw)) {
      io.err('base64: invalid wrap size\n')
      return 1
    }
    wrap = Number.parseInt(wrapRaw, 10)
  }
  const operands = options.operands.length === 0 ? ['-'] : options.operands

  const combineBytes = async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = []
    let total = 0
    for (const operand of operands) {
      const chunk = operand === '-'
        ? bytesFromRawString(io.stdin)
        : await readFsBytes('base64', operand, state, fs)
      chunks.push(chunk)
      total += chunk.byteLength
    }
    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return combined
  }

  const combineText = async (): Promise<string> => {
    let text = ''
    for (const operand of operands) {
      if (operand === '-') {
        text += io.stdin
        continue
      }
      const bytes = await readFsBytes('base64', operand, state, fs)
      text += rawStringFromBytes(bytes)
    }
    return text
  }

  if (!decode) {
    let bytes: Uint8Array
    try {
      bytes = await combineBytes()
    } catch (error) {
      const target = (error as { path?: string }).path ?? operands[0] ?? '-'
      io.err(`${describeFailure('base64', target, error)}\n`)
      return 1
    }
    const encoded = bytesToBase64(bytes)
    if (encoded === '') return 0
    if (wrap === 0) {
      io.out(encoded)
      return 0
    }
    const lines: string[] = []
    for (let offset = 0; offset < encoded.length; offset += wrap) lines.push(encoded.slice(offset, offset + wrap))
    io.out(`${lines.join('\n')}\n`)
    return 0
  }

  let input: string
  try {
    input = await combineText()
  } catch (error) {
    const target = (error as { path?: string }).path ?? operands[0] ?? '-'
    io.err(`${describeFailure('base64', target, error)}\n`)
    return 1
  }
  const compact = input.replace(/\s+/gu, '')
  if (compact === '') return 0
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(compact) || compact.length % 4 === 1
    || (compact.includes('=') && compact.length % 4 !== 0)) {
    io.err('base64: invalid input\n')
    return 1
  }
  try {
    const bytes = base64ToBytes(compact)
    io.out(rawStringFromBytes(bytes))
    return 0
  } catch {
    io.err('base64: invalid input\n')
    return 1
  }
}

const sha256sum: ShellProgram = async (argv, io, state, fs) => {
  const operands = argv.slice(1).filter(word => word !== '--')
  const targets = operands.length === 0 ? ['-'] : operands
  let status = 0
  for (const operand of targets) {
    try {
      const bytes = operand === '-'
        ? bytesFromRawString(io.stdin)
        : await readFsBytes('sha256sum', operand, state, fs)
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource))
      const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
      io.out(`${hex}  ${operand}\n`)
    } catch (error) {
      const target = (error as { path?: string }).path ?? operand
      io.err(`${describeFailure('sha256sum', target, error)}\n`)
      status = 1
    }
  }
  return status
}

export const EXTENDED_PROGRAMS: Readonly<Record<string, ShellProgram>> = {
  head, tail, ls, find, sed, diff, du, type: typeProgram, command: commandProgram, uname,
  cp, base64, sha256sum,
}

/** Register enhanced/new programs into the shared command table (idempotent). */
export function registerExtendedShellPrograms(
  table: Map<string, ShellProgram> = standardPrograms() as unknown as Map<string, ShellProgram>,
): void {
  for (const [name, program] of Object.entries(EXTENDED_PROGRAMS)) table.set(name, program)
}
