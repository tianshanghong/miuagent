import { describe, expect, it } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import { createChildProcessModule } from '../src/worker/shell-supervisor.ts'
import { runVirtualRipgrep } from '../src/worker/virtual-rg.ts'

const CWD = '/dsh/workspace/proj'
const encoder = new TextEncoder()

function makeVfs(): MemoryVfs {
  const vfs = new MemoryVfs()
  vfs.seed(`${CWD}/hello.txt`, 'Hello from dsh-web mock!\nsecond line\n', { mtimeMs: 1000 })
  vfs.seed(`${CWD}/src/app.ts`, 'const a = 1\nHello from dsh-web mock!\nexport default a\n', { mtimeMs: 3000 })
  vfs.seed(`${CWD}/src/nested/deep.ts`, 'nested Hello from dsh-web mock!\n', { mtimeMs: 2000 })
  vfs.seed(`${CWD}/src/other.js`, 'Hello from dsh-web mock!\n', { mtimeMs: 4000 })
  vfs.seed(`${CWD}/src/binary.ts`, new Uint8Array([0, 1, 2, 72, 101, 108, 108, 111, 32, 102, 114, 111, 109, 32, 100, 115, 104, 45, 119, 101, 98, 32, 109, 111, 99, 107, 33, 0]), { mtimeMs: 1500 })
  vfs.seed(`${CWD}/.git/HEAD`, 'Hello from dsh-web mock!\n', { mtimeMs: 5000 })
  vfs.seed(`${CWD}/.git/config`, '[core]\n', { mtimeMs: 5000 })
  vfs.seed(`${CWD}/.hidden.ts`, 'Hello from dsh-web mock!\n', { mtimeMs: 6000 })
  vfs.seed('/dsh/home/.credentials.yaml', 'refs:\n  DEEPSEEK_API_KEY: test-key-secret\n', { mtimeMs: 100 })
  vfs.seed('/dsh/home/.credentials.yaml.a1b2c3d4e5f6.tmp', 'DEEPSEEK_API_KEY test-key-secret\n', { mtimeMs: 100 })
  vfs.seed('/dsh/home/notes.txt', 'safe home note\n', { mtimeMs: 100 })
  return vfs
}

describe('virtual ripgrep glob --files templates', () => {
  it('supports the glob tool fixed argv template, pruning directory globs, sort, hidden and VCS excludes', () => {
    const vfs = makeVfs()
    const result = runVirtualRipgrep([
      '--no-config', '--files',
      '--glob=!**', '--glob={src}/', '--glob=src/**/*.ts',
      '--sort=modified', '--no-ignore', '--hidden',
      '--glob=!**/.git', '--glob=!**/.git/**',
    ], { cwd: CWD, vfs })
    expect(result.exitCode).toBe(0)
    const files = result.stdout.split('\n').filter(Boolean)
    expect(files).toEqual(['src/binary.ts', 'src/app.ts'])
    expect(files).not.toContain('src/nested/deep.ts')
    expect(files).not.toContain('.git/HEAD')
    expect(files).not.toContain('.hidden.ts')

    const explicitGlob = runVirtualRipgrep([
      '--no-config', '--files', '--hidden',
      '--glob=!**', '--glob={src}/', '--glob=src/app.ts',
      '--no-ignore', '--glob=!**/.git', '--glob=!**/.git/**',
    ], { cwd: CWD, vfs })
    expect(explicitGlob.exitCode).toBe(0)
    expect(explicitGlob.stdout.trim()).toBe('src/app.ts')

    const hidden = runVirtualRipgrep([
      '--no-config', '--files', '--hidden', '--sort=path',
      '--no-ignore', '--glob=!**/.git', '--glob=!**/.git/**',
    ], { cwd: CWD, vfs })
    expect(hidden.exitCode).toBe(0)
    expect(hidden.stdout.split('\n')).toContain('.hidden.ts')
    expect(hidden.stdout.split('\n')).not.toContain('.git/HEAD')

    const homeFiles = runVirtualRipgrep(['--files', '--', '/dsh/home'], { cwd: CWD, vfs })
    expect(homeFiles.exitCode).toBe(0)
    expect(homeFiles.stdout.trim()).toBe('/dsh/home/notes.txt')
    expect(homeFiles.stdout).not.toContain('.credentials.yaml')
  })

  it('never matches ancestor /workspace path segments from the absolute VFS path', () => {
    const vfs = makeVfs()
    const matchAncestor = runVirtualRipgrep(['--files', '--glob=**/workspace/**'], { cwd: CWD, vfs })
    expect(matchAncestor.exitCode).toBe(1)
    expect(matchAncestor.stdout).toBe('')

    const excludeAncestor = runVirtualRipgrep(['--files', '--glob=!**/workspace/**'], { cwd: CWD, vfs })
    expect(excludeAncestor.exitCode).toBe(0)
    const files = excludeAncestor.stdout.split('\n').filter(Boolean)
    expect(files).toContain('hello.txt')
    expect(files).toContain('src/app.ts')
  })

  it('reports missing targets with exit 2 and absolute/relative display conventions', () => {
    const vfs = makeVfs()
    const missing = runVirtualRipgrep(['--files', '--', 'no-such-dir'], { cwd: CWD, vfs })
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr).toBe('rg: no-such-dir: No such file or directory\n')

    const absolute = runVirtualRipgrep(['--files', '--', `${CWD}/src`], { cwd: CWD, vfs })
    expect(absolute.exitCode).toBe(0)
    expect(absolute.stdout.split('\n')).toContain(`${CWD}/src/app.ts`)
    const relative = runVirtualRipgrep(['--files', '--', 'src'], { cwd: CWD, vfs })
    expect(relative.exitCode).toBe(0)
    expect(relative.stdout.split('\n')).toContain('src/app.ts')
    const dotRelative = runVirtualRipgrep(['--files', '--', './src'], { cwd: CWD, vfs })
    expect(dotRelative.stdout.split('\n')).toContain('./src/app.ts')
  })
})

describe('virtual ripgrep grep --json templates', () => {
  it('emits parseable match NDJSON, filters globs, skips binary/credentials/huge files, and handles exit codes', () => {
    const vfs = makeVfs()
    const huge = new Uint8Array(8 * 1024 * 1024 + 1)
    huge.set(encoder.encode('Hello from dsh-web mock!\n'))
    vfs.seed(`${CWD}/src/huge.ts`, huge, { mtimeMs: 10 })

    const result = runVirtualRipgrep([
      '--no-config', '--json', '--regexp=Hello from dsh-web mock!',
      '--glob=*.ts', '--', 'src',
    ], { cwd: CWD, vfs })
    expect(result.exitCode).toBe(0)
    const lines = result.stdout.split('\n').filter(Boolean)
    expect(lines.length).toBeGreaterThanOrEqual(2)
    const records = lines.map(line => JSON.parse(line) as {
      type: string
      data: { path: { text: string }; lines: { text: string }; line_number: number }
    })
    for (const record of records) {
      expect(record.type).toBe('match')
      expect(typeof record.data.path.text).toBe('string')
      expect(typeof record.data.lines.text).toBe('string')
      expect(typeof record.data.line_number).toBe('number')
    }
    const byPath = new Map(records.map(record => [record.data.path.text, record.data]))
    expect(byPath.get('src/app.ts')).toEqual({
      path: { text: 'src/app.ts' },
      lines: { text: 'Hello from dsh-web mock!\n' },
      line_number: 2,
    })
    expect(byPath.get('src/nested/deep.ts')).toBeDefined()
    expect(byPath.has('src/binary.ts')).toBe(false)
    expect(byPath.has('src/huge.ts')).toBe(false)
    expect(byPath.has('src/other.js')).toBe(false)
    expect(result.stdout).not.toContain('.hidden.ts')

    const noMatch = runVirtualRipgrep(['--json', '--regexp=definitely-absent-xyz', '--', 'src'], { cwd: CWD, vfs })
    expect(noMatch.exitCode).toBe(1)
    expect(noMatch.stdout).toBe('')

    const badRegex = runVirtualRipgrep(['--json', '--regexp=(', '--', 'src'], { cwd: CWD, vfs })
    expect(badRegex.exitCode).toBe(2)
    expect(badRegex.stderr.length).toBeGreaterThan(0)

    const missing = runVirtualRipgrep(['--json', '--regexp=Hello', '--', 'missing-dir'], { cwd: CWD, vfs })
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr).toBe('rg: missing-dir: No such file or directory\n')

    const homeGrep = runVirtualRipgrep(['--json', '--regexp=DEEPSEEK', '--hidden', '--', '/dsh/home'], { cwd: CWD, vfs })
    expect(homeGrep.exitCode).toBe(1)
    expect(homeGrep.stdout).toBe('')
  })
})

describe('virtual ripgrep child_process streaming integration', () => {
  it('streams NUL-separated relative paths through WorkerReadable async iterator for @ file search', async () => {
    const vfs = makeVfs()
    setActiveVfs(vfs)
    const module = createChildProcessModule({ runPython: async () => { throw new Error('not used') } })
    const child = module.spawn('/dsh/bin/rg', [
      '--no-config', '--files', '--sort=path', '--null', '--path-separator=/',
      '--hidden', '--glob=!.git', '--glob=!node_modules',
    ], { cwd: CWD, stdio: 'pipe' })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('close', (...args: unknown[]) => {
        resolve({ code: args[0] as number | null, signal: args[1] as NodeJS.Signals | null })
      })
    })
    expect(child.stdout).not.toBeNull()
    child.stdout?.setEncoding('utf8')
    const chunks: string[] = []
    for await (const chunk of child.stdout as AsyncIterable<string>) {
      expect(typeof chunk).toBe('string')
      chunks.push(chunk)
    }
    const outcome = await closed
    expect(outcome.code).toBe(0)
    expect(outcome.signal).toBeNull()
    const stdout = chunks.join('')
    const paths = stdout.split('\0')
    expect(paths.at(-1)).toBe('')
    const listed = paths.slice(0, -1)
    expect(listed).toContain('hello.txt')
    expect(listed).toContain('.hidden.ts')
    expect(listed).toContain('src/app.ts')
    expect(listed).not.toContain('.git/HEAD')
    expect(listed).not.toContain('.credentials.yaml')
  })
})
