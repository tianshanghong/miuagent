/**
 * just-bash `IFileSystem` implementation backed by the Host Worker's eight
 * binary filesystem RPC primitives. All paths and bytes cross the worker
 * boundary without UTF-8 text coercion, so binary files survive cp/base64/
 * sha256sum/gzip round trips unchanged.
 */
import type {
  BufferEncoding, CpOptions, CreateExclusiveOptions, FileContent, FsStat, IFileSystem,
  MkdirOptions, RmOptions,
} from 'just-bash/browser'
import { base64ToBytes, bytesToBase64 } from '../shared/base64.ts'

interface ReadFileOptions {
  encoding?: BufferEncoding | null
}
interface WriteFileOptions {
  encoding?: BufferEncoding
}
interface DirentEntry {
  name: string
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
}

export type FilesystemRpcOperation =
  | 'stat' | 'list' | 'readBytes' | 'writeBytes'
  | 'mkdir' | 'remove' | 'rename' | 'chmod'

export type FilesystemRpcCall = (op: FilesystemRpcOperation, args: readonly unknown[]) => Promise<unknown>

type ByteStringLike = NonNullable<IFileSystem['readFileBytes']> extends (path: string) => Promise<infer T>
  ? T
  : string

type EncodingOptions = BufferEncoding | ReadFileOptions | WriteFileOptions | null | undefined

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function encodingOf(options: EncodingOptions): BufferEncoding | undefined {
  if (options === null || options === undefined) return undefined
  if (typeof options === 'string') return options
  return options.encoding ?? undefined
}

function bytesToLatin1(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let out = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
    out += String.fromCharCode(...chunk)
  }
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let index = 0; index < bytes.length; index += 1) {
    out += (bytes[index] as number).toString(16).padStart(2, '0')
  }
  return out
}

function bytesToBase64Local(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
}

/** Encode just-bash file content to raw bytes using the requested buffer encoding. */
export function encodeFileContent(content: FileContent, options?: EncodingOptions): Uint8Array {
  if (content instanceof Uint8Array) return content.slice()
  const encoding = encodingOf(options) ?? 'utf8'
  switch (encoding) {
    case 'base64':
      return base64ToBytes(content.replace(/\s+/gu, ''))
    case 'hex': {
      const length = Math.floor(content.length / 2)
      const out = new Uint8Array(length)
      for (let index = 0; index < length; index += 1) {
        const pair = content.slice(index * 2, index * 2 + 2)
        if (!/^[0-9a-fA-F]{2}$/u.test(pair)) return out.subarray(0, index)
        out[index] = Number.parseInt(pair, 16)
      }
      return out
    }
    case 'binary':
    case 'latin1': {
      const out = new Uint8Array(content.length)
      for (let index = 0; index < content.length; index += 1) out[index] = content.charCodeAt(index) & 0xff
      return out
    }
    case 'ascii': {
      const out = new Uint8Array(content.length)
      for (let index = 0; index < content.length; index += 1) out[index] = content.charCodeAt(index) & 0x7f
      return out
    }
    default:
      return textEncoder.encode(content)
  }
}

function decodeFileContent(bytes: Uint8Array, options: EncodingOptions): string {
  const encoding = encodingOf(options) ?? 'utf8'
  switch (encoding) {
    case 'base64':
      return bytesToBase64Local(bytes)
    case 'hex':
      return bytesToHex(bytes)
    case 'binary':
    case 'latin1':
      return bytesToLatin1(bytes)
    case 'ascii': {
      const chunkSize = 0x8000
      let out = ''
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
        let text = ''
        for (let index = 0; index < chunk.length; index += 1) text += String.fromCharCode((chunk[index] as number) & 0x7f)
        out += text
      }
      return out
    }
    default:
      return textDecoder.decode(bytes)
  }
}

function fsError(code: string, syscall: string, path: string, detail?: string): Error & { code: string } {
  const error = new Error(detail ?? `${code}: ${syscall} '${path}'`) as Error & { code: string }
  error.code = code
  return error
}

function normalizePath(base: string, path: string): string {
  const raw = path.startsWith('/')
    ? path
    : `${base === '/' ? '' : base.replace(/\/+$/u, '')}/${path}`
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

function mapTmpAlias(path: string): string {
  if (path === '/tmp') return '/dsh/tmp'
  if (path.startsWith('/tmp/')) return `/dsh/tmp${path.slice('/tmp'.length)}`
  return path
}

function containsPath(root: string, path: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`)
}

function joinPath(base: string, name: string): string {
  return base === '/' ? `/${name}` : `${base}/${name}`
}

interface RawStat {
  readonly directory: boolean
  readonly size: number
  readonly mtimeMs: number
  readonly mode?: number
}

function bytesFromRpc(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value.slice()
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
  }
  if (value === undefined || value === null) return new Uint8Array(0)
  throw fsError('EIO', 'read', '', 'filesystem RPC did not return bytes')
}

function toFsStat(value: unknown, path: string): FsStat {
  if (value === undefined || value === null) throw fsError('ENOENT', 'stat', path)
  const raw = value as RawStat
  const directory = raw.directory === true
  const mode = typeof raw.mode === 'number' ? raw.mode : (directory ? 0o755 : 0o644)
  return {
    isFile: !directory,
    isDirectory: directory,
    isSymbolicLink: false,
    mode,
    size: typeof raw.size === 'number' ? raw.size : 0,
    mtime: new Date(typeof raw.mtimeMs === 'number' ? raw.mtimeMs : 0),
  }
}

export class JustBashFilesystem implements IFileSystem {
  constructor(private readonly callRpc: FilesystemRpcCall) {}

  private canonical(base: string, path: string): string {
    return mapTmpAlias(normalizePath(base, path))
  }

  resolvePath(base: string, path: string): string {
    return normalizePath(base, path)
  }

  getAllPaths(): string[] {
    return []
  }

  async stat(path: string): Promise<FsStat> {
    const value = await this.callRpc('stat', [this.canonical('/', path)])
    return toFsStat(value, path)
  }

  async lstat(path: string): Promise<FsStat> {
    const value = await this.callRpc('stat', [this.canonical('/', path)])
    return toFsStat(value, path)
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path)
      return true
    } catch {
      return false
    }
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const value = await this.callRpc('readBytes', [this.canonical('/', path)])
    return bytesFromRpc(value)
  }

  async readFileBytes(path: string): Promise<ByteStringLike> {
    const bytes = await this.readFileBuffer(path)
    return bytesToLatin1(bytes) as unknown as ByteStringLike
  }

  async readFile(path: string, options?: ReadFileOptions | BufferEncoding): Promise<string> {
    return decodeFileContent(await this.readFileBuffer(path), options)
  }

  async writeFile(path: string, content: FileContent, options?: WriteFileOptions | BufferEncoding): Promise<void> {
    const target = this.canonical('/', path)
    const bytes = encodeFileContent(content, options)
    await this.callRpc('writeBytes', [target, bytes, false])
  }

  async appendFile(path: string, content: FileContent, options?: WriteFileOptions | BufferEncoding): Promise<void> {
    const target = this.canonical('/', path)
    const bytes = encodeFileContent(content, options)
    await this.callRpc('writeBytes', [target, bytes, true])
  }

  async createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    let exists = true
    try {
      await this.stat(path)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT') throw error
      exists = false
    }
    if (exists) throw fsError('EEXIST', options.directory === true ? 'mkdir' : 'open', path)
    if (options.directory === true) await this.mkdir(path, { recursive: false })
    else await this.writeFile(path, new Uint8Array(0))
    await this.chmod(path, options.mode)
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    await this.callRpc('mkdir', [this.canonical('/', path), options?.recursive === true])
  }

  async readdir(path: string): Promise<string[]> {
    const value = await this.callRpc('list', [this.canonical('/', path)]) as Array<{ name: string }>
    return value.map(entry => entry.name)
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const value = await this.callRpc('list', [this.canonical('/', path)]) as Array<{ name: string; directory: boolean }>
    return value.map(entry => ({
      name: entry.name,
      isFile: !entry.directory,
      isDirectory: entry.directory,
      isSymbolicLink: false,
    }))
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    await this.callRpc('remove', [this.canonical('/', path), {
      recursive: options?.recursive === true,
      force: options?.force === true,
    }])
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const source = this.canonical('/', src)
    const target = this.canonical('/', dest)
    if (source === target) throw fsError('EINVAL', 'cp', src, `EINVAL: cannot copy '${src}' onto itself, '${dest}'`)
    const stats = await this.lstat(source)
    if (stats.isDirectory) {
      if (options?.recursive !== true) throw fsError('EISDIR', 'cp', src, `EISDIR: is a directory, cp '${src}'`)
      if (containsPath(source, target)) {
        throw fsError('EINVAL', 'cp', src, `EINVAL: cannot copy '${src}' into itself, '${dest}'`)
      }
      await this.mkdir(target, { recursive: true })
      for (const name of await this.readdir(source)) {
        await this.cp(joinPath(source, name), joinPath(target, name), options)
      }
      return
    }
    try {
      const destinationStat = await this.stat(target)
      if (destinationStat.isDirectory) {
        throw fsError('EISDIR', 'cp', dest, `EISDIR: illegal operation on a directory, cp '${dest}'`)
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error
    }
    const bytes = await this.readFileBuffer(source)
    await this.writeFile(target, bytes)
  }

  async mv(src: string, dest: string): Promise<void> {
    const source = this.canonical('/', src)
    const target = this.canonical('/', dest)
    if (source === target) return
    const stats = await this.lstat(source)
    if (stats.isDirectory && containsPath(source, target)) {
      throw fsError('EINVAL', 'mv', src, `EINVAL: cannot move '${src}' into itself, '${dest}'`)
    }
    await this.callRpc('rename', [source, target])
  }

  async chmod(path: string, mode: number): Promise<void> {
    await this.callRpc('chmod', [this.canonical('/', path), mode])
  }

  async utimes(path: string, _atime: Date, _mtime: Date): Promise<void> {
    await this.stat(path)
  }

  async realpath(path: string): Promise<string> {
    const resolved = this.canonical('/', path)
    await this.stat(resolved)
    return resolved
  }

  async symlink(_target: string, linkPath: string): Promise<void> {
    throw fsError('ENOTSUP', 'symlink', linkPath, `ENOTSUP: symbolic links are not supported, symlink '${linkPath}'`)
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    await this.lstat(existingPath)
    if (await this.exists(newPath)) throw fsError('EEXIST', 'link', newPath)
    throw fsError('ENOTSUP', 'link', newPath, `ENOTSUP: hard links are not supported, link '${newPath}'`)
  }

  async readlink(path: string): Promise<string> {
    await this.lstat(path)
    throw fsError('EINVAL', 'readlink', path, `EINVAL: invalid argument, readlink '${path}'`)
  }
}

export function createJustBashFilesystem(callRpc: FilesystemRpcCall): IFileSystem {
  return new JustBashFilesystem(callRpc)
}
