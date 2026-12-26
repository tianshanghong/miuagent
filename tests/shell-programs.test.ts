import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { setActiveVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/active.ts'
import { filesystemError, hostFileSystem } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/fs-access.ts'
import { runShellCommand } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/interpret.ts'
import { standardPrograms } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/programs/index.ts'
import type { ShellFileSystem, ShellProgram } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/shell/types.ts'
import { registerExtendedShellPrograms } from '../src/worker/shell-programs.ts'
import type { BinaryShellFileSystem } from '../src/worker/shell-child.ts'

let vfs: MemoryVfs
const CWD = '/dsh/workspace'

beforeEach(() => {
  vfs = new MemoryVfs()
  vfs.seed(`${CWD}/lines.txt`, 'one\ntwo\nthree\nfour\nfive\n')
  vfs.seed(`${CWD}/a.txt`, 'alpha\nbeta\ngamma\n')
  vfs.seed(`${CWD}/b.txt`, 'alpha\nBETA\ngamma\n')
  vfs.seed(`${CWD}/.hidden.txt`, 'hidden\n')
  vfs.seed(`${CWD}/dir/ok.md`, 'ok\n')
  vfs.seed(`${CWD}/dir/skip.md`, 'skip\n')
  vfs.seed(`${CWD}/dir/nested/deep.md`, 'deep\n')
  vfs.seed(`${CWD}/dir/nested/plain.txt`, 'plain\n')
  vfs.seed(`${CWD}/big.bin`, new Uint8Array(2048))
  setActiveVfs(vfs)
  registerExtendedShellPrograms(standardPrograms() as unknown as Map<string, ShellProgram>)
})

async function shell(
  command: string,
  fs?: ShellFileSystem,
  stdin?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await runShellCommand(command, {
    cwd: CWD,
    env: {},
    ...(fs === undefined ? {} : { fs }),
    ...(stdin === undefined ? {} : { stdin }),
  })
}

function binaryFs(): BinaryShellFileSystem {
  const base = hostFileSystem()
  const encoder = new TextEncoder()
  return {
    ...base,
    readBytes: async (path: string): Promise<Uint8Array> => {
      const stats = await base.stat(path)
      if (stats === undefined) throw filesystemError('ENOENT', 'read', path)
      if (stats.directory) throw filesystemError('EISDIR', 'read', path)
      const data = vfs.readFileSync(path)
      return typeof data === 'string' ? encoder.encode(data) : data.slice()
    },
    writeBytes: async (path: string, bytes: Uint8Array): Promise<void> => {
      const stats = await base.stat(path)
      if (stats?.directory === true) throw filesystemError('EISDIR', 'write', path)
      const parent = path.slice(0, path.lastIndexOf('/')) || '/'
      if (!vfs.existsSync(parent)) throw filesystemError('ENOENT', 'write', path)
      vfs.writeFileSync(path, bytes)
    },
  }
}

function makeBinaryFixture(): Uint8Array {
  const bytes = new Uint8Array(120_000)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let index = 8; index < bytes.length; index += 1) {
    bytes[index] = (index * 131 + 7) & 0xff
  }
  bytes[100] = 0x00
  bytes[101] = 0xff
  bytes[102] = 0xfe
  bytes[103] = 0x80
  return bytes
}

describe('enhanced head and tail programs', () => {
  it('supports numeric shorthand, tail -n +K, and tail -n 0', async () => {
    expect((await shell('head -2 lines.txt')).stdout).toBe('one\ntwo\n')
    expect((await shell('tail -2 lines.txt')).stdout).toBe('four\nfive\n')
    expect((await shell('tail -n +2 lines.txt')).stdout).toBe('two\nthree\nfour\nfive\n')
    expect((await shell('tail -n 0 lines.txt')).stdout).toBe('')
    expect((await shell('head -n 1 lines.txt')).stdout).toBe('one\n')
  })
})

describe('enhanced ls program', () => {
  it('supports -a, -A, -l, -h, -R, -d and -1', async () => {
    const all = await shell('ls -A')
    expect(all.stdout.split('\n')).toContain('.hidden.txt')
    expect(all.stdout.split('\n')).not.toContain('.')
    const dotAll = await shell('ls -a')
    expect(dotAll.stdout.split('\n')).toContain('.')
    expect(dotAll.stdout.split('\n')).toContain('..')
    expect(dotAll.stdout.split('\n')).toContain('.hidden.txt')
    const recursive = await shell('ls -R dir')
    expect(recursive.stdout).toContain('ok.md')
    expect(recursive.stdout).toContain('nested')
    expect(recursive.stdout).toContain('deep.md')
    const long = await shell('ls -lh big.bin')
    expect(long.stdout).toContain('big.bin')
    expect(long.stdout).toContain('K')
    const dirOnly = await shell('ls -d dir')
    expect(dirOnly.stdout.trim()).toBe('dir')
    const one = await shell('ls -1 dir')
    expect(one.stdout).toContain('ok.md\n')
  })
})

describe('enhanced find program', () => {
  it('supports mindepth, maxdepth, iname, -path, -type and -not without accepting unsupported predicates', async () => {
    const result = await shell("find . -mindepth 1 -maxdepth 2 -iname '*.md' -not -name 'skip*'")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('./dir/ok.md')
    expect(result.stdout).not.toContain('skip.md')
    expect(result.stdout).not.toContain('deep.md')

    const typed = await shell("find dir -type f -path '*/nested/*'")
    expect(typed.stdout.trim()).toBe('dir/nested/deep.md\ndir/nested/plain.txt')
    const unsupported = await shell("find . -exec echo {} \\;")
    expect(unsupported.exitCode).toBe(2)
    expect(unsupported.stderr).toContain('-exec')
  })
})

describe('enhanced sed program', () => {
  it('supports -n line/range printing and keeps substitution', async () => {
    expect((await shell("sed -n '2,3p' lines.txt")).stdout).toBe('two\nthree\n')
    expect((await shell("sed -n '2,$p' lines.txt")).stdout).toBe('two\nthree\nfour\nfive\n')
    expect((await shell("sed -n '$p' lines.txt")).stdout).toBe('five\n')
    expect((await shell("sed -n '1p' -e '4p' lines.txt")).stdout).toBe('one\nfour\n')
    expect((await shell('sed s/a/A/g a.txt')).stdout).toBe('AlphA\nbetA\ngAmmA\n')
  })
})

describe('diff, du, type, command, and uname programs', () => {
  it('diff reports equal, different, unified, quiet, and large-file fallback', async () => {
    expect(await shell('diff a.txt a.txt')).toMatchObject({ exitCode: 0, stdout: '' })
    const unified = await shell('diff -u a.txt b.txt')
    expect(unified.exitCode).toBe(1)
    expect(unified.stdout).toContain('--- a.txt')
    expect(unified.stdout).toContain('+++ b.txt')
    expect(unified.stdout).toContain('-beta')
    expect(unified.stdout).toContain('+BETA')
    vfs.seed(`${CWD}/prefix-a.txt`, 'same-1\nsame-2\nold\nsame-3\nsame-4\n')
    vfs.seed(`${CWD}/prefix-b.txt`, 'same-1\nsame-2\nnew\nsame-3\nsame-4\n')
    const hunk = await shell('diff -u prefix-a.txt prefix-b.txt')
    expect(hunk.stdout).toContain('@@ -3,1 +3,1 @@')
    expect(hunk.stdout).not.toContain('@@ -1,5 +1,5 @@')
    expect(hunk.stdout).toContain('-old')
    expect(hunk.stdout).toContain('+new')
    const quiet = await shell('diff -q a.txt b.txt')
    expect(quiet.exitCode).toBe(1)
    expect(quiet.stdout).toContain('differ')
    expect((await shell('diff a.txt missing.txt')).exitCode).toBe(2)

    const bigA = Array.from({ length: 4001 }, (_, i) => `line-${String(i)}\n`).join('')
    const bigB = bigA.replace('line-2000', 'changed-2000')
    vfs.seed(`${CWD}/big-a.txt`, bigA)
    vfs.seed(`${CWD}/big-b.txt`, bigB)
    const fallback = await shell('diff big-a.txt big-b.txt')
    expect(fallback.exitCode).toBe(1)
    expect(fallback.stdout).toContain('Files differ (too large for built-in diff; use python3 difflib)')
  })

  it('du reports sizes in s/h/depth forms', async () => {
    const total = await shell('du -sh dir')
    expect(total.exitCode).toBe(0)
    expect(total.stdout).toMatch(/^\d+(?:\.\d+)?K?\t?dir\n?$/u)
    const depth = await shell('du -d 1 dir')
    expect(depth.stdout).toContain('dir')
    expect(depth.stdout).toContain('nested')
    const longDepth = await shell('du --max-depth=1 dir')
    expect(longDepth.stdout).toContain('dir')
    expect(longDepth.stdout).toContain('nested')
    const bytes = await shell('du -s big.bin')
    expect(bytes.stdout).toContain('2')
    expect(bytes.stdout).toContain('big.bin')
  })

  it('type, command, and uname answer shell capability queries', async () => {
    expect(await shell('type diff')).toMatchObject({ exitCode: 0, stdout: 'diff is a shell builtin\n' })
    expect((await shell('type definitely_missing')).exitCode).toBe(1)
    expect(await shell('command -v diff')).toMatchObject({ exitCode: 0, stdout: 'diff\n' })
    expect(await shell('command -V diff')).toMatchObject({ exitCode: 0 })
    expect(await shell('command echo hi')).toMatchObject({ exitCode: 0, stdout: 'hi\n' })
    expect(await shell('uname -s')).toMatchObject({ exitCode: 0, stdout: 'Linux\n' })
    expect(await shell('uname -sr')).toMatchObject({ exitCode: 0, stdout: 'Linux dsh-web-browser\n' })
    const all = await shell('uname -a')
    expect(all.stdout).toContain('Linux')
    expect(all.stdout).toContain('dsh-web')
    expect(all.stdout).toContain('wasm32')
  })
})


describe('binary-safe cp, base64, and sha256sum programs', () => {
  it('copies binary files and recursive trees byte-for-byte and rejects invalid copies', async () => {
    const data = makeBinaryFixture()
    const fs = binaryFs()
    vfs.writeFileSync(`${CWD}/src.png`, data)
    vfs.mkdirSync(`${CWD}/tree/sub`, { recursive: true })
    vfs.writeFileSync(`${CWD}/tree/sub/blob.bin`, data)

    const copied = await shell('cp src.png copy.png', fs)
    expect(copied.exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/copy.png`)).toEqual(data)
    expect((await shell('cp -p src.png copy-p.png', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/copy-p.png`)).toEqual(data)
    expect((await shell('cp -f src.png copy-f.png', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/copy-f.png`)).toEqual(data)

    expect((await shell('cp -r tree tree-copy', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/tree-copy/sub/blob.bin`)).toEqual(data)
    expect((await shell('cp -R tree tree-copy-r', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/tree-copy-r/sub/blob.bin`)).toEqual(data)
    expect((await shell('cp -a tree tree-copy-a', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/tree-copy-a/sub/blob.bin`)).toEqual(data)

    vfs.mkdirSync(`${CWD}/out`, { recursive: true })
    expect((await shell('cp a.txt b.txt out', fs)).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/out/a.txt`, 'utf8')).toBe('alpha\nbeta\ngamma\n')
    expect(vfs.readFileSync(`${CWD}/out/b.txt`, 'utf8')).toBe('alpha\nBETA\ngamma\n')

    const noRecursive = await shell('cp tree tree-copy2', fs)
    expect(noRecursive.exitCode).toBe(1)
    expect(noRecursive.stderr).toContain('cp:')
    const selfCopy = await shell('cp src.png src.png', fs)
    expect(selfCopy.exitCode).toBe(1)
    expect(selfCopy.stderr).toContain('cp:')
    const intoSelf = await shell('cp -r tree tree/sub', fs)
    expect(intoSelf.exitCode).toBe(1)
    expect(vfs.existsSync(`${CWD}/tree/sub/tree`)).toBe(false)
    const rootIntoChild = await shell('cp -r / tree/root-copy', fs)
    expect(rootIntoChild.exitCode).toBe(1)
    expect(rootIntoChild.stderr).toContain('cp:')
    expect(vfs.existsSync(`${CWD}/tree/root-copy`)).toBe(false)

    // Fallback text interface still works when readBytes/writeBytes are absent.
    expect((await shell('cp lines.txt lines.copy')).exitCode).toBe(0)
    expect(vfs.readFileSync(`${CWD}/lines.copy`, 'utf8')).toBe('one\ntwo\nthree\nfour\nfive\n')
  })

  it('base64 encodes with 76-column wrapping, supports -w 0 and lossless decode/roundtrip', async () => {
    const data = makeBinaryFixture()
    const fs = binaryFs()
    vfs.writeFileSync(`${CWD}/src.png`, data)
    const defaultEncoded = await shell('base64 src.png', fs)
    expect(defaultEncoded.exitCode).toBe(0)
    const lines = defaultEncoded.stdout.trimEnd().split('\n')
    expect(lines.length).toBeGreaterThan(2)
    expect(lines.every(line => line.length <= 76)).toBe(true)
    expect(lines.slice(0, -1).every(line => line.length === 76)).toBe(true)

    const noWrap = await shell('base64 -w 0 src.png', fs)
    expect(noWrap.exitCode).toBe(0)
    expect(noWrap.stdout).not.toContain('\n')
    expect(noWrap.stdout.length).toBeGreaterThan(100_000)

    const wrapped20 = await shell('base64 -w 20 src.png', fs)
    expect(wrapped20.exitCode).toBe(0)
    expect(wrapped20.stdout.trimEnd().split('\n').every(line => line.length <= 20)).toBe(true)

    const decodedFile = await shell('base64 -d src.b64', fs)
    expect(decodedFile.exitCode).not.toBe(0)
    expect((await shell('base64 src.png > src.b64', fs)).exitCode).toBe(0)
    const decoded = await shell('base64 -d src.b64', fs)
    expect(decoded.exitCode).toBe(0)
    const decodedBytes = Uint8Array.from(decoded.stdout, char => char.charCodeAt(0) & 0xff)
    expect(decodedBytes).toEqual(data)

    const stdinDecoded = await shell('base64 --decode', fs, defaultEncoded.stdout)
    expect(stdinDecoded.exitCode).toBe(0)
    expect(Uint8Array.from(stdinDecoded.stdout, char => char.charCodeAt(0) & 0xff)).toEqual(data)

    const expectedHash = createHash('sha256').update(data).digest('hex')
    const roundtrip = await shell('base64 -d src.b64 | sha256sum', fs)
    expect(roundtrip.exitCode).toBe(0)
    expect(roundtrip.stdout).toBe(`${expectedHash}  -\n`)
    const doubleRoundtrip = await shell('base64 src.png | base64 -d | sha256sum', fs)
    expect(doubleRoundtrip.stdout).toBe(`${expectedHash}  -\n`)

    const invalid = await shell('base64 -d', fs, 'not-base64!!!')
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr).toContain('base64:')

    const utf8Encoded = await shell('base64 -w 0', fs, '你好\n')
    expect(utf8Encoded.exitCode).toBe(0)
    expect(utf8Encoded.stdout).toBe(Buffer.from('你好\n', 'utf8').toString('base64'))
  })

  it('sha256sum hashes files, multiple files, and stdin with standard lowercase hex output', async () => {
    const data = makeBinaryFixture()
    const fs = binaryFs()
    vfs.writeFileSync(`${CWD}/src.png`, data)
    const expected = createHash('sha256').update(data).digest('hex')
    const fileHash = await shell('sha256sum src.png', fs)
    expect(fileHash.exitCode).toBe(0)
    expect(fileHash.stdout).toBe(`${expected}  src.png\n`)

    const textHash = createHash('sha256').update('hello world\n').digest('hex')
    expect((await shell('sha256sum', fs, 'hello world\n')).stdout).toBe(`${textHash}  -\n`)
    expect((await shell('sha256sum -', fs, 'hello world\n')).stdout).toBe(`${textHash}  -\n`)

    const utf8Hash = await shell('sha256sum', fs, '你好\n')
    expect(utf8Hash.exitCode).toBe(0)
    expect(utf8Hash.stdout).toBe(`${createHash('sha256').update('你好\n', 'utf8').digest('hex')}  -\n`)

    const multi = await shell('sha256sum a.txt src.png', fs)
    expect(multi.exitCode).toBe(0)
    expect(multi.stdout.split('\n').slice(0, 2)).toEqual([
      `${createHash('sha256').update('alpha\nbeta\ngamma\n').digest('hex')}  a.txt`,
      `${expected}  src.png`,
    ])
  })
})

