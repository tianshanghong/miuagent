/**
 * Browser Host terminal bridge: lazily loads the headless xterm packages used by
 * the upstream terminal controller, exposes them as Host static modules, and
 * provides a line-oriented interactive shell handle backed by the shared
 * shell-child Worker (just-bash + py-exec bridge).
 */
import { registerProcess, releaseProcess } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/process-table.ts'
import type { ModuleFactory } from './node-builtins.ts'
import { BROWSER_SHELL_COMMANDS } from './browser-shell-commands.ts'
import {
  executeShellWorker, WorkerReadable,
  type RunPython, type ShellWorkerExecution, type ShellWorkerOutcome, type WorkerLike,
} from './shell-supervisor.ts'
import type { Readable } from 'node:stream'
import type {
  SubprocessOutcome, SubprocessRuntime, SubprocessTerminalActivity, SubprocessTerminalForeground,
  SubprocessTerminalHandle, SubprocessTerminalSignal, SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'

const DEFAULT_HOME = '/dsh/workspace'
const DEFAULT_PATH = '/dsh/bin:/usr/bin:/bin'
const DEFAULT_TERM = 'xterm-256color'
const MAX_HISTORY = 200

export interface TerminalVfs {
  existsSync(path: string): boolean
  statSync(path: string): { isDirectory(): boolean }
  readdirSync(path: string): string[]
}

export interface BrowserTerminalDeps {
  readonly runPython: RunPython
  readonly beginBusy?: () => () => void
  readonly getVfs: () => TerminalVfs
  readonly ensureXtermLoaded?: () => Promise<void>
  readonly createWorker?: (url: string, options: { type: 'module' }) => WorkerLike
}

type XtermHeadlessModule = Record<string, unknown> & {
  Terminal: new (options: Record<string, unknown>) => unknown
}
type XtermSerializeModule = Record<string, unknown> & {
  SerializeAddon: new () => unknown
}

function normalizeHeadlessModule(mod: unknown): XtermHeadlessModule {
  const record = mod as Record<string, unknown> | null | undefined
  const fallback = record?.default as Record<string, unknown> | null | undefined
  const Terminal = record?.Terminal ?? fallback?.Terminal
  if (typeof Terminal !== 'function') throw new Error('@xterm/headless did not export Terminal')
  return { Terminal: Terminal as XtermHeadlessModule['Terminal'], default: { Terminal }, __esModule: true }
}

function normalizeSerializeModule(mod: unknown): XtermSerializeModule {
  const record = mod as Record<string, unknown> | null | undefined
  const fallback = record?.default as Record<string, unknown> | null | undefined
  const SerializeAddon = record?.SerializeAddon ?? fallback?.SerializeAddon
  if (typeof SerializeAddon !== 'function') {
    throw new Error('@xterm/addon-serialize did not export SerializeAddon')
  }
  return {
    SerializeAddon: SerializeAddon as XtermSerializeModule['SerializeAddon'],
    default: { SerializeAddon },
    __esModule: true,
  }
}

export interface XtermHostModuleLoader {
  ensureLoaded(): Promise<void>
  readonly staticModules: Readonly<Record<string, ModuleFactory>>
}

/**
 * Single-flight, retryable lazy loader for the upstream terminal controller's
 * `createLazyRequire('@xterm/...')` calls. The Host module loader answers those
 * requires synchronously from `staticModules` once `ensureLoaded()` has run.
 */
export function createXtermHostModuleLoader(): XtermHostModuleLoader {
  let headless: XtermHeadlessModule | undefined
  let serialize: XtermSerializeModule | undefined
  let pending: Promise<void> | undefined

  const load = async (): Promise<void> => {
    const [headlessMod, serializeMod] = await Promise.all([
      import('@xterm/headless'),
      import('@xterm/addon-serialize'),
    ])
    const nextHeadless = normalizeHeadlessModule(headlessMod)
    const nextSerialize = normalizeSerializeModule(serializeMod)
    headless = nextHeadless
    serialize = nextSerialize
  }

  const ensureLoaded = (): Promise<void> => {
    if (headless !== undefined && serialize !== undefined) return Promise.resolve()
    if (pending === undefined) {
      pending = load().catch((error: unknown) => {
        pending = undefined
        throw error
      })
    }
    return pending
  }

  const staticModules: Record<string, ModuleFactory> = {
    '@xterm/headless': () => {
      if (headless === undefined) throw new Error('@xterm/headless is not loaded yet')
      return headless
    },
    '@xterm/addon-serialize': () => {
      if (serialize === undefined) throw new Error('@xterm/addon-serialize is not loaded yet')
      return serialize
    },
  }

  return { ensureLoaded, staticModules }
}

function normalizeCwdPath(cwd: string, path: string): string {
  const raw = path.startsWith('/') ? path : `${cwd === '/' ? '' : cwd.replace(/\/+$/u, '')}/${path}`
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function promptPath(cwd: string): string {
  if (cwd === DEFAULT_HOME) return '~/workspace'
  if (cwd.startsWith(`${DEFAULT_HOME}/`)) return `~${cwd.slice('/dsh'.length)}`
  return cwd
}

function promptText(cwd: string): string {
  return `\x1b[32m${promptPath(cwd)} $ \x1b[0m`
}

function prevBoundary(text: string, index: number): number {
  if (index <= 0) return 0
  const prev = text.charCodeAt(index - 1)
  if (prev >= 0xdc00 && prev <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return index - 2
  }
  return index - 1
}

function nextBoundary(text: string, index: number): number {
  if (index >= text.length) return text.length
  const current = text.charCodeAt(index)
  if (current >= 0xd800 && current <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return index + 2
  }
  return index + 1
}

function trailingHighSurrogate(text: string): boolean {
  if (text.length === 0) return false
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

interface BoundaryNotice {
  readonly command: string
  readonly message: string
}

function boundaryNotice(line: string): BoundaryNotice | undefined {
  const trimmed = line.trim()
  if (trimmed === 'python' || trimmed === 'python3') {
    return {
      command: trimmed,
      message: `bash: ${trimmed}: interactive Python REPL is not supported in this browser terminal; use "${trimmed} script.py" or "${trimmed} -c \\"code\\"" instead.`,
    }
  }
  const match = /^([A-Za-z0-9_.-]+)(?:\s|$)/u.exec(trimmed)
  if (match === null) return undefined
  const command = match[1] as string
  if (command === 'vim' || command === 'vi' || command === 'nano') {
    return {
      command,
      message: `bash: ${command}: interactive full-screen editors are not supported in this browser terminal; use cat/head/tail or python3 for file edits.`,
    }
  }
  if (command === 'less' || command === 'more') {
    return {
      command,
      message: `bash: ${command}: interactive pagers are not supported in this browser terminal; use cat, head, or tail instead.`,
    }
  }
  if (command === 'top' || command === 'htop') {
    return {
      command,
      message: `bash: ${command}: interactive process monitors are not supported in this browser terminal.`,
    }
  }
  return undefined
}

class BrowserTerminalHandle implements SubprocessTerminalHandle {
  readonly pid: number
  private readonly outputStream = new WorkerReadable()
  readonly output: Readable = this.outputStream as unknown as Readable
  readonly done: Promise<SubprocessOutcome>

  private readonly deps: BrowserTerminalDeps
  private readonly resolveDone: (outcome: SubprocessOutcome) => void
  private cols: number
  private rows: number
  private cwd: string
  private env: Record<string, string>
  private line = ''
  private cursor = 0
  private history: string[] = []
  private historyIndex = 0
  private historyDraft = ''
  private lastTab: { tokenStart: number; token: string; line: string } | undefined
  private inputBuffer = ''
  private queue: string[] = []
  private processing = false
  private activeCommand: ShellWorkerExecution | undefined
  private lastExitCode = 0
  private activityState: 'idle' | 'busy' = 'idle'
  private activityRevision = 0
  private closed = false
  private settled = false
  private termination: Promise<void> | undefined

  constructor(spec: SubprocessTerminalSpawnSpec, deps: BrowserTerminalDeps) {
    this.deps = deps
    const entry = registerProcess()
    this.pid = entry.pid
    let resolveDone!: (outcome: SubprocessOutcome) => void
    this.done = new Promise<SubprocessOutcome>((resolvePromise) => { resolveDone = resolvePromise })
    this.resolveDone = resolveDone
    this.cols = spec.cols > 0 ? spec.cols : 80
    this.rows = spec.rows > 0 ? spec.rows : 24
    const requestedCwd = normalizeCwdPath('/', spec.cwd)
    let resolvedCwd = requestedCwd
    try {
      const vfs = deps.getVfs()
      if (!vfs.existsSync(requestedCwd) || !vfs.statSync(requestedCwd).isDirectory()) {
        resolvedCwd = DEFAULT_HOME
      }
    } catch {
      resolvedCwd = DEFAULT_HOME
    }
    this.cwd = resolvedCwd
    this.env = {
      ...(spec.env ?? {}),
      HOME: DEFAULT_HOME,
      PWD: this.cwd,
      OLDPWD: this.cwd,
      PATH: DEFAULT_PATH,
      TERM: spec.terminalType !== '' ? spec.terminalType : DEFAULT_TERM,
      COLUMNS: String(this.cols),
      LINES: String(this.rows),
      SHELL: '/bin/bash',
    }
    // Give listeners/iterators attached right after spawnTerminal a chance to
    // subscribe before the initial welcome and prompt are pushed.
    setTimeout(() => { this.start() }, 0)
  }

  private start(): void {
    if (this.closed) return
    this.emitRaw('miuAgent browser terminal (shell commands share the browser VFS/OPFS).\n')
    this.writePrompt()
  }

  private normalizeNewlines(text: string): string {
    let out = ''
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (char === '\r') {
        if (text[index + 1] === '\n') {
          out += '\r\n'
          index += 1
        } else {
          out += '\r'
        }
      } else if (char === '\n') {
        out += '\r\n'
      } else {
        out += char
      }
    }
    return out
  }

  private emitRaw(text: string): void {
    if (this.closed || text === '') return
    this.outputStream.push(this.normalizeNewlines(text))
  }

  private setActivity(state: 'idle' | 'busy'): void {
    if (this.activityState === state) return
    this.activityState = state
    this.activityRevision += 1
  }

  private writePrompt(): void {
    const prompt = promptText(this.cwd)
    const remaining = Array.from(this.line.slice(this.cursor)).length
    const move = remaining > 0 ? `\x1b[${remaining}D` : ''
    this.emitRaw(`${prompt}${this.line}${move}`)
  }

  private redrawLine(): void {
    const prompt = promptText(this.cwd)
    const remaining = Array.from(this.line.slice(this.cursor)).length
    const move = remaining > 0 ? `\x1b[${remaining}D` : ''
    this.emitRaw(`\r\x1b[K${prompt}${this.line}${move}`)
  }

  private addHistory(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '') return
    if (this.history[this.history.length - 1] === line) {
      this.historyIndex = this.history.length
      return
    }
    this.history.push(line)
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY)
    this.historyIndex = this.history.length
    this.historyDraft = ''
  }

  private historyUp(): void {
    if (this.history.length === 0) return
    if (this.historyIndex === this.history.length) this.historyDraft = this.line
    if (this.historyIndex > 0) this.historyIndex -= 1
    const next = this.history[this.historyIndex] ?? ''
    this.line = next
    this.cursor = next.length
    this.redrawLine()
  }

  private historyDown(): void {
    if (this.historyIndex >= this.history.length) return
    this.historyIndex += 1
    const next = this.historyIndex === this.history.length ? this.historyDraft : (this.history[this.historyIndex] ?? '')
    this.line = next
    this.cursor = next.length
    this.redrawLine()
  }

  private insertText(text: string): void {
    if (text === '') return
    const atEnd = this.cursor === this.line.length
    this.line = `${this.line.slice(0, this.cursor)}${text}${this.line.slice(this.cursor)}`
    this.cursor += text.length
    this.historyIndex = this.history.length
    if (atEnd) {
      // Append directly so long commands wrap naturally in the terminal
      // instead of repainting the whole prompt line on every keystroke.
      this.emitRaw(text)
      return
    }
    this.redrawLine()
  }

  private backspace(): void {
    if (this.cursor <= 0) return
    const previous = prevBoundary(this.line, this.cursor)
    const atEnd = this.cursor === this.line.length
    this.line = `${this.line.slice(0, previous)}${this.line.slice(this.cursor)}`
    this.cursor = previous
    this.historyIndex = this.history.length
    if (atEnd) {
      this.emitRaw('\b \b')
      return
    }
    this.redrawLine()
  }

  private deleteForward(): void {
    if (this.cursor >= this.line.length) return
    const next = nextBoundary(this.line, this.cursor)
    this.line = `${this.line.slice(0, this.cursor)}${this.line.slice(next)}`
    this.historyIndex = this.history.length
    this.redrawLine()
  }

  private commandCompletions(): string[] {
    const names = new Set<string>(BROWSER_SHELL_COMMANDS)
    for (const extra of ['cd', 'exit', 'export', 'unset', 'clear', 'python', 'python3', 'uname', 'history']) {
      names.add(extra)
    }
    return [...names].sort()
  }

  private completeLine(): void {
    const beforeCursor = this.line.slice(0, this.cursor)
    const tokenStart = Math.max(beforeCursor.lastIndexOf(' '), beforeCursor.lastIndexOf('\t')) + 1
    const token = beforeCursor.slice(tokenStart)
    const isCommand = tokenStart === 0
    const vfs = (() => {
      try { return this.deps.getVfs() } catch { return undefined }
    })()

    let candidates: string[] = []
    let tokenDir = ''
    let namePrefix = token

    if (isCommand) {
      candidates = this.commandCompletions().filter(name => name.startsWith(token))
      if (candidates.length === 0) return
      if (candidates.length === 1) {
        this.line = `${candidates[0] ?? ''} ${this.line.slice(this.cursor)}`
        this.cursor = (candidates[0] ?? '').length + 1
        this.lastTab = undefined
        this.redrawLine()
        return
      }
    } else {
      const slash = token.lastIndexOf('/')
      tokenDir = slash === -1 ? '' : token.slice(0, slash + 1)
      namePrefix = slash === -1 ? token : token.slice(slash + 1)
      const dirPath = normalizeCwdPath(this.cwd, tokenDir === '' ? '.' : tokenDir)
      if (vfs === undefined) return
      let entries: string[] = []
      try { entries = [...vfs.readdirSync(dirPath)] } catch { entries = [] }
      candidates = entries
        .filter(name => name.startsWith(namePrefix))
        .filter(name => namePrefix.startsWith('.') || !name.startsWith('.'))
        .sort()
        .map(name => {
          let directory = false
          try { directory = vfs.statSync(`${dirPath === '/' ? '' : dirPath}/${name}`).isDirectory() } catch { directory = false }
          return `${name}${directory ? '/' : ''}`
        })
      if (candidates.length === 0) return
      if (candidates.length === 1) {
        const candidate = candidates[0] as string
        const isDirectory = candidate.endsWith('/')
        const suffix = isDirectory ? '' : ' '
        const completed = `${tokenDir}${candidate}${suffix}`
        this.line = `${this.line.slice(0, tokenStart)}${completed}${this.line.slice(this.cursor)}`
        this.cursor = tokenStart + completed.length
        this.lastTab = undefined
        this.redrawLine()
        return
      }
    }

    const common = commonPrefix(candidates)
    const comparedPrefix = isCommand ? token : namePrefix
    if (common.length > comparedPrefix.length) {
      const replacement = isCommand ? common : `${tokenDir}${common}`
      this.line = `${this.line.slice(0, tokenStart)}${replacement}${this.line.slice(this.cursor)}`
      this.cursor = tokenStart + replacement.length
      this.lastTab = undefined
      this.redrawLine()
      return
    }

    const previous = this.lastTab
    if (previous !== undefined && previous.tokenStart === tokenStart && previous.token === token && previous.line === this.line) {
      const display = isCommand
        ? candidates
        : candidates.map(candidate => candidate + (candidate.endsWith('/') ? '' : ' '))
      this.lastTab = undefined
      this.emitRaw(`\n${display.join('  ')}\n`)
      this.redrawLine()
      return
    }
    this.lastTab = { tokenStart, token, line: this.line }
  }

  private handlePaste(content: string): void {
    if (this.activeCommand !== undefined) return
    const normalized = content.replace(/\r\n?/gu, '\n')
    if (!normalized.includes('\n')) {
      this.insertText(normalized)
      return
    }
    const endsWithNewline = normalized.endsWith('\n')
    const segments = normalized.split('\n')
    if (endsWithNewline) segments.pop()
    const first = segments[0] ?? ''
    if (first !== '') this.insertText(first)
    this.submitCurrentLine()
    const rest = segments.slice(1)
    for (let index = 0; index < rest.length; index += 1) {
      const segment = rest[index] ?? ''
      const isLast = index === rest.length - 1
      if (!endsWithNewline && isLast) {
        this.line = segment
        this.cursor = segment.length
        this.historyIndex = this.history.length
        this.lastTab = undefined
        return
      }
      this.emitRaw(`${segment}\n`)
      this.submitLine(segment)
    }
  }

  private parseInput(): void {
    while (!this.closed && this.inputBuffer.length > 0) {
      if (this.activeCommand !== undefined) {
        const ctrlC = this.inputBuffer.indexOf('\x03')
        if (ctrlC === -1) {
          this.inputBuffer = ''
          return
        }
        this.inputBuffer = this.inputBuffer.slice(ctrlC + 1)
        this.handleCtrlC()
        continue
      }
      if (this.inputBuffer.startsWith('\x1b[200~')) {
        const end = this.inputBuffer.indexOf('\x1b[201~', 6)
        if (end === -1) return
        const content = this.inputBuffer.slice(6, end)
        this.inputBuffer = this.inputBuffer.slice(end + 6)
        this.handlePaste(content)
        continue
      }

      const first = this.inputBuffer[0] as string
      if (first === '\x1b') {
        if (this.inputBuffer.length < 2) return
        const second = this.inputBuffer[1] as string
        if (second === '[') {
          let index = 2
          while (index < this.inputBuffer.length) {
            const code = this.inputBuffer.charCodeAt(index)
            if (code >= 0x40 && code <= 0x7e) break
            if (code < 0x20 || code > 0x3f) break
            index += 1
          }
          if (index >= this.inputBuffer.length) return
          const finalCode = this.inputBuffer.charCodeAt(index)
          if (finalCode < 0x40 || finalCode > 0x7e) {
            // Malformed CSI: drop the ESC and continue with the rest.
            this.inputBuffer = this.inputBuffer.slice(1)
            continue
          }
          const sequence = this.inputBuffer.slice(0, index + 1)
          this.inputBuffer = this.inputBuffer.slice(index + 1)
          this.handleCsi(sequence)
          continue
        }
        if (second === ']') {
          const bell = this.inputBuffer.indexOf('\x07', 2)
          const st = this.inputBuffer.indexOf('\x1b\\', 2)
          if (bell === -1 && st === -1) return
          if (bell !== -1 && (st === -1 || bell < st)) {
            this.inputBuffer = this.inputBuffer.slice(bell + 1)
          } else {
            this.inputBuffer = this.inputBuffer.slice(st + 2)
          }
          continue
        }
        if (second === 'P' || second === '_' || second === '^') {
          const st = this.inputBuffer.indexOf('\x1b\\', 2)
          if (st === -1) return
          this.inputBuffer = this.inputBuffer.slice(st + 2)
          continue
        }
        if (second === 'O') {
          if (this.inputBuffer.length < 3) return
          const third = this.inputBuffer[2] as string
          this.inputBuffer = this.inputBuffer.slice(3)
          if (third === 'H') this.moveCursor('home')
          else if (third === 'F') this.moveCursor('end')
          continue
        }
        // Unknown lone ESC: drop it so subsequent typing is not swallowed.
        this.inputBuffer = this.inputBuffer.slice(1)
        continue
      }

      const firstCode = first.charCodeAt(0)
      if (firstCode >= 0xd800 && firstCode <= 0xdbff) {
        if (this.inputBuffer.length < 2) return
        const low = this.inputBuffer.charCodeAt(1)
        if (low < 0xdc00 || low > 0xdfff) {
          this.inputBuffer = this.inputBuffer.slice(1)
          continue
        }
      }
      if (this.inputBuffer.length === 1 && trailingHighSurrogate(this.inputBuffer)) return
      const codePoint = this.inputBuffer.codePointAt(0) as number
      const char = String.fromCodePoint(codePoint)
      this.inputBuffer = this.inputBuffer.slice(char.length)
      this.handleChar(char)
    }
  }

  private handleCsi(sequence: string): void {
    if (this.activeCommand !== undefined) return
    if (sequence === '\x1b[A') this.historyUp()
    else if (sequence === '\x1b[B') this.historyDown()
    else if (sequence === '\x1b[C') this.moveCursor('right')
    else if (sequence === '\x1b[D') this.moveCursor('left')
    else if (sequence === '\x1b[H' || sequence === '\x1b[1~' || sequence === '\x1b[7~') this.moveCursor('home')
    else if (sequence === '\x1b[F' || sequence === '\x1b[4~' || sequence === '\x1b[8~') this.moveCursor('end')
    else if (sequence === '\x1b[3~') this.deleteForward()
    // Focus/mouse/paste-boundary and unknown CSI sequences are ignored.
  }

  private moveCursor(direction: 'left' | 'right' | 'home' | 'end'): void {
    if (direction === 'home') {
      if (this.cursor === 0) return
      this.cursor = 0
    } else if (direction === 'end') {
      if (this.cursor === this.line.length) return
      this.cursor = this.line.length
    } else if (direction === 'left') {
      if (this.cursor === 0) return
      this.cursor = prevBoundary(this.line, this.cursor)
    } else {
      if (this.cursor >= this.line.length) return
      this.cursor = nextBoundary(this.line, this.cursor)
    }
    this.redrawLine()
  }

  private handleChar(char: string): void {
    if (this.activeCommand !== undefined) {
      if (char === '\x03') this.handleCtrlC()
      return
    }
    switch (char) {
      case '\r':
      case '\n':
        if (char === '\r' && this.inputBuffer.startsWith('\n')) this.inputBuffer = this.inputBuffer.slice(1)
        this.submitCurrentLine()
        return
      case '\x7f':
      case '\x08':
        this.backspace()
        return
      case '\x03':
        this.handleCtrlC()
        return
      case '\x04':
        this.handleCtrlD()
        return
      case '\x01':
        this.moveCursor('home')
        return
      case '\x05':
        this.moveCursor('end')
        return
      case '\x15':
        this.line = this.line.slice(this.cursor)
        this.cursor = 0
        this.historyIndex = this.history.length
        this.redrawLine()
        return
      case '\x0b':
        this.line = this.line.slice(0, this.cursor)
        this.historyIndex = this.history.length
        this.redrawLine()
        return
      case '\x17': {
        let start = this.cursor
        while (start > 0) {
          const previous = prevBoundary(this.line, start)
          if (!/\s/u.test(this.line.slice(previous, start))) break
          start = previous
        }
        while (start > 0) {
          const previous = prevBoundary(this.line, start)
          if (/\s/u.test(this.line.slice(previous, start))) break
          start = previous
        }
        this.line = `${this.line.slice(0, start)}${this.line.slice(this.cursor)}`
        this.cursor = start
        this.historyIndex = this.history.length
        this.redrawLine()
        return
      }
      case '\x0c':
        this.emitRaw('\x1b[2J\x1b[H')
        this.redrawLine()
        return
      case '\t':
        this.completeLine()
        return
      default: {
        if (char < ' ' || char === '\x7f') return
        this.insertText(char)
      }
    }
  }

  private submitCurrentLine(): void {
    const line = this.line
    this.line = ''
    this.cursor = 0
    this.lastTab = undefined
    this.emitRaw('\n')
    this.submitLine(line)
  }

  private submitLine(line: string): void {
    this.addHistory(line)
    this.historyDraft = ''
    this.queue.push(line)
    void this.processQueue()
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.closed) return
    this.processing = true
    try {
      while (!this.closed && this.queue.length > 0) {
        const line = this.queue.shift() as string
        await this.runLine(line)
      }
    } finally {
      this.processing = false
    }
  }

  private async runLine(line: string): Promise<void> {
    const trimmed = line.trim()
    if (trimmed === '') {
      if (!this.closed) this.writePrompt()
      return
    }
    const tokens = trimmed.split(/\s+/u)
    if (tokens[0] === 'exit') {
      this.handleExit(tokens.slice(1))
      return
    }
    if (trimmed === 'clear') {
      this.emitRaw('\x1b[2J\x1b[H')
      this.writePrompt()
      return
    }
    const notice = boundaryNotice(trimmed)
    if (notice !== undefined) {
      this.lastExitCode = 127
      this.emitRaw(`${notice.message}\n`)
      this.writePrompt()
      return
    }
    await this.executeExternal(line)
  }

  private handleExit(args: readonly string[]): void {
    let code = this.lastExitCode
    if (args.length > 0) {
      const parsed = Number(args[0])
      if (!Number.isFinite(parsed)) {
        this.emitRaw(`bash: exit: ${args[0] ?? ''}: numeric argument required\n`)
        code = 2
      } else {
        code = parsed & 0xff
      }
    }
    this.finishTerminal({ exitCode: code, signal: null })
  }

  private handleCtrlD(): void {
    if (this.closed || this.activeCommand !== undefined) return
    if (this.line.length === 0) {
      this.emitRaw('exit\n')
      this.finishTerminal({ exitCode: this.lastExitCode, signal: null })
      return
    }
    this.deleteForward()
  }

  private handleCtrlC(): void {
    if (this.closed) return
    this.queue.length = 0
    this.inputBuffer = ''
    this.line = ''
    this.cursor = 0
    this.lastTab = undefined
    const active = this.activeCommand
    this.activeCommand = undefined
    if (active !== undefined) active.destroy()
    this.emitRaw('^C\n')
    // A running command's completion path writes the next prompt; when idle,
    // show it immediately.
    if (active === undefined) this.writePrompt()
  }

  private async executeExternal(line: string): Promise<void> {
    if (this.closed) return
    this.setActivity('busy')
    const execution = executeShellWorker({
      argv: ['/bin/bash', '-c', line],
      script: line,
      cwd: this.cwd,
      env: { ...this.env },
      stdin: '',
      policy: { mode: 'danger-full-access', cwd: this.cwd },
      runPython: this.deps.runPython,
      ...(this.deps.beginBusy === undefined ? {} : { beginBusy: this.deps.beginBusy }),
      ...(this.deps.createWorker === undefined ? {} : { createWorker: this.deps.createWorker }),
      returnEnv: true,
      onOutput: (_stream, text) => { this.emitRaw(text) },
    })
    this.activeCommand = execution
    let outcome: ShellWorkerOutcome | undefined
    try {
      outcome = await execution.done
    } catch (error) {
      if (!this.closed) {
        this.emitRaw(`bash: ${error instanceof Error ? error.message : String(error)}\n`)
        this.lastExitCode = 1
      }
    } finally {
      if (this.activeCommand === execution) this.activeCommand = undefined
    }
    if (this.closed) return
    if (outcome !== undefined) {
      this.lastExitCode = outcome.exitCode
      const returnedEnv = resultEnv(outcome.env)
      if (returnedEnv !== undefined) {
        this.env = { ...returnedEnv, COLUMNS: String(this.cols), LINES: String(this.rows) }
        const pwd = returnedEnv.PWD
        if (typeof pwd === 'string' && pwd.startsWith('/')) this.cwd = normalizeCwdPath('/', pwd)
      }
    }
    this.setActivity('idle')
    this.writePrompt()
  }

  private finishTerminal(outcome: SubprocessOutcome): void {
    if (this.settled) return
    this.settled = true
    this.closed = true
    this.queue.length = 0
    releaseProcess(this.pid)
    this.setActivity('idle')
    this.outputStream.finish()
    this.resolveDone(outcome)
  }

  async write(data: string): Promise<void> {
    if (this.closed || data === '') return
    this.inputBuffer += data
    this.parseInput()
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.closed) return
    this.cols = Math.max(1, Math.trunc(cols))
    this.rows = Math.max(1, Math.trunc(rows))
    this.env = { ...this.env, COLUMNS: String(this.cols), LINES: String(this.rows) }
  }

  async inspectForeground(): Promise<SubprocessTerminalForeground | undefined> {
    return { processGroupId: this.pid, inputWaiting: this.activeCommand === undefined }
  }

  async inspectActivity(): Promise<SubprocessTerminalActivity> {
    return { state: this.activityState, revision: this.activityRevision }
  }

  async signalForeground(signal: SubprocessTerminalSignal): Promise<number> {
    if (!this.closed) {
      if (signal === 'SIGINT') {
        this.handleCtrlC()
      } else if (signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGHUP') {
        this.terminateInBackground()
      }
    }
    return this.pid
  }

  terminate(): Promise<void> {
    if (this.termination === undefined) this.termination = this.terminateNow()
    return this.termination
  }

  private terminateInBackground(): void {
    void this.terminateNow()
  }

  private async terminateNow(): Promise<void> {
    if (this.settled) return
    this.closed = true
    this.queue.length = 0
    this.inputBuffer = ''
    const active = this.activeCommand
    this.activeCommand = undefined
    if (active !== undefined) active.destroy()
    this.finishTerminal({ exitCode: null, signal: 'SIGTERM' })
  }
}

function resultEnv(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === '?' || typeof value !== 'string') continue
    env[key] = value
  }
  return env
}

function commonPrefix(values: readonly string[]): string {
  if (values.length === 0) return ''
  let prefix = values[0] as string
  for (const value of values.slice(1)) {
    let index = 0
    while (index < prefix.length && index < value.length && prefix[index] === value[index]) index += 1
    prefix = prefix.slice(0, index)
    if (prefix === '') break
  }
  return prefix
}

const BASH_SHELL_NAMES = new Set(['bash', '/bin/bash', '/usr/bin/bash', 'sh', '/bin/sh'])

function throwAbortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason
    throw reason instanceof Error ? reason : new Error(reason === undefined ? 'The operation was aborted' : String(reason))
  }
}

function executableNotFound(command: string, error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error))
  if (failure.name === 'SubprocessExecutableNotFoundError') return failure
  const wrapped = new Error(failure.message === '' ? `executable not found: ${command}` : failure.message) as Error & { cause?: unknown }
  wrapped.name = 'SubprocessExecutableNotFoundError'
  wrapped.cause = error
  return wrapped
}

/**
 * Override only `terminalEnvironment`, `resolveExecutable`, and `spawnTerminal`
 * on the shared subprocess service, restoring the originals on dispose.
 */
export function installBrowserTerminal(subprocess: SubprocessRuntime, deps: BrowserTerminalDeps): () => void {
  const target = subprocess as unknown as Record<string, unknown>
  const keys = ['terminalEnvironment', 'resolveExecutable', 'spawnTerminal'] as const
  const originals = new Map<string, { hadOwn: boolean; value: unknown }>()
  for (const key of keys) {
    originals.set(key, {
      hadOwn: Object.prototype.hasOwnProperty.call(target, key),
      value: target[key],
    })
  }

  const originalResolveExecutable = subprocess.resolveExecutable

  target.terminalEnvironment = async (signal?: AbortSignal) => {
    throwAbortIfNeeded(signal)
    return { platform: 'posix' as const, defaultShell: '/bin/bash' }
  }

  target.resolveExecutable = async (
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => {
    throwAbortIfNeeded(signal)
    if (BASH_SHELL_NAMES.has(command)) return '/bin/bash'
    try {
      return await originalResolveExecutable.call(subprocess, command, env, signal)
    } catch (error) {
      throw executableNotFound(command, error)
    }
  }

  target.spawnTerminal = async (spec: SubprocessTerminalSpawnSpec) => {
    throwAbortIfNeeded(spec.signal)
    if (deps.ensureXtermLoaded !== undefined) await deps.ensureXtermLoaded()
    throwAbortIfNeeded(spec.signal)
    return new BrowserTerminalHandle(spec, deps)
  }

  return () => {
    for (const key of keys) {
      const original = originals.get(key)
      if (original === undefined) continue
      if (original.hadOwn) target[key] = original.value
      else delete target[key]
    }
  }
}
