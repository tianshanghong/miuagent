/**
 * Browser-safe `node:zlib` shim backed by fflate's streaming gzip/gunzip
 * primitives. just-bash's `gzip`/`gunzip`/`zcat` commands import these two
 * functions plus `constants`; the Vite pre-plugin maps both `node:zlib` and
 * `zlib` here so no Node builtin leaks into the browser bundle.
 */
import { Buffer } from 'buffer'
import { Gunzip, Gzip } from 'fflate'

// just-bash's browser gzip command converts decompressed bytes through the
// ambient Buffer global. Install the bundled Buffer in standalone workers
// (such as shell-child-worker) where the Host Worker did not boot first.
if ((globalThis as { Buffer?: unknown }).Buffer === undefined) {
  Object.defineProperty(globalThis, 'Buffer', { value: Buffer, writable: true, configurable: true })
}

/** Node-compatible zlib constants used by just-bash's gzip command. */
export const constants = {
  Z_NO_COMPRESSION: 0,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1,
  Z_NO_FLUSH: 0,
  Z_SYNC_FLUSH: 2,
  Z_FINISH: 4,
} as const

type ZlibInput = string | ArrayBuffer | ArrayBufferView
type ZlibLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

export interface ZlibOptions {
  readonly level?: number
  readonly maxOutputLength?: number
  readonly finishFlush?: number
  readonly flush?: number
  readonly chunkSize?: number
  readonly windowBits?: number
}

function outputTooLarge(limit: number): RangeError {
  const error = new RangeError(`Cannot create a Buffer larger than ${String(limit)} bytes`) as RangeError & { code?: string }
  error.code = 'ERR_BUFFER_TOO_LARGE'
  return error
}

function toBytes(input: ZlibInput): Uint8Array {
  if (typeof input === 'string') return Buffer.from(input, 'utf8')
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  throw new TypeError('The "buffer" argument must be a string, Buffer, TypedArray, or DataView')
}

function joined(chunks: readonly Uint8Array[], total: number): Buffer {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength)
}

function normalizeLevel(level: number | undefined): ZlibLevel {
  if (level === undefined || level === constants.Z_DEFAULT_COMPRESSION || !Number.isFinite(level)) return 6
  const clamped = Math.max(0, Math.min(9, Math.trunc(level)))
  return clamped as ZlibLevel
}

let crcTable: Uint32Array | undefined

function crc32(bytes: Uint8Array): number {
  if (crcTable === undefined) {
    const table = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      let value = index
      for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
      table[index] = value >>> 0
    }
    crcTable = table
  }
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (crc >>> 8) ^ (crcTable[(crc ^ (bytes[index] as number)) & 0xff] as number)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number)
    | ((bytes[offset + 1] as number) << 8)
    | ((bytes[offset + 2] as number) << 16)
    | ((bytes[offset + 3] as number) << 24)) >>> 0
}

/** Streaming gzip compression with Node's `maxOutputLength` bomb guard. */
export function gzipSync(input: ZlibInput, options: ZlibOptions = {}): Buffer {
  const data = toBytes(input)
  const limit = options.maxOutputLength === undefined ? Number.POSITIVE_INFINITY : options.maxOutputLength
  const chunks: Uint8Array[] = []
  let total = 0
  const stream = new Gzip({ level: normalizeLevel(options.level) }, (chunk) => {
    if (chunk.byteLength === 0) return
    total += chunk.byteLength
    if (total > limit) throw outputTooLarge(limit)
    chunks.push(chunk)
  })
  stream.push(data, true)
  return joined(chunks, total)
}

/** Streaming gzip decompression with an immediate output-size bomb guard. */
export function gunzipSync(input: ZlibInput, options: ZlibOptions = {}): Buffer {
  const data = toBytes(input)
  const limit = options.maxOutputLength === undefined ? Number.POSITIVE_INFINITY : options.maxOutputLength
  const chunks: Uint8Array[] = []
  let total = 0
  let multiMember = false
  const stream = new Gunzip((chunk) => {
    if (chunk.byteLength === 0) return
    total += chunk.byteLength
    if (total > limit) throw outputTooLarge(limit)
    chunks.push(chunk)
  })
  stream.onmember = () => { multiMember = true }
  stream.push(data, true)
  const output = joined(chunks, total)
  // fflate's Gunzip skips the gzip trailer checks; validate single-member
  // streams so corrupted payloads fail like Node's zlib.
  if (!multiMember && data.byteLength >= 18 && data[0] === 0x1f && data[1] === 0x8b) {
    const crcOffset = data.byteLength - 8
    const expectedCrc = readUint32LE(data, crcOffset)
    const expectedSize = readUint32LE(data, crcOffset + 4)
    if ((output.byteLength >>> 0) !== expectedSize) {
      const error = new Error('incorrect length check') as Error & { code?: string }
      error.code = 'Z_DATA_ERROR'
      throw error
    }
    if (crc32(output) !== expectedCrc) {
      const error = new Error('incorrect data check') as Error & { code?: string }
      error.code = 'Z_DATA_ERROR'
      throw error
    }
  }
  return output
}

export default { constants, gzipSync, gunzipSync }
