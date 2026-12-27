import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { constants, gunzipSync, gzipSync } from '../src/worker/zlib-shim.ts'

describe('browser node:zlib shim', () => {
  it('exports Node-compatible zlib constants', () => {
    expect(constants).toEqual({
      Z_NO_COMPRESSION: 0,
      Z_BEST_SPEED: 1,
      Z_BEST_COMPRESSION: 9,
      Z_DEFAULT_COMPRESSION: -1,
      Z_NO_FLUSH: 0,
      Z_SYNC_FLUSH: 2,
      Z_FINISH: 4,
    })
  })

  it('round-trips buffers and maps default/out-of-range compression levels safely', () => {
    const source = Buffer.from('miuAgent gzip 往返\n' + 'line\n'.repeat(500), 'utf8')
    for (const level of [-1, 0, 1, 6, 9]) {
      const compressed = gzipSync(source, { level })
      expect(Buffer.isBuffer(compressed)).toBe(true)
      expect(compressed.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]))
      expect(gunzipSync(compressed)).toEqual(source)
    }
    expect(gunzipSync(gzipSync('plain text'))).toEqual(Buffer.from('plain text', 'utf8'))
    expect(gunzipSync(new Uint8Array(gzipSync(source)))).toEqual(source)
  })

  it('aborts gunzip immediately with ERR_BUFFER_TOO_LARGE when expanding beyond maxOutputLength', () => {
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41))
    let failure: unknown
    try {
      gunzipSync(bomb, { maxOutputLength: 64 * 1024 })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(RangeError)
    expect((failure as Error & { code?: string }).code).toBe('ERR_BUFFER_TOO_LARGE')
    expect(() => gunzipSync(Buffer.from('not gzip'))).toThrow()

    const corrupt = new Uint8Array(gzipSync('checksum payload'))
    corrupt[corrupt.length - 5] = (corrupt[corrupt.length - 5] as number) ^ 0xff
    expect(() => gunzipSync(corrupt)).toThrow(/data check/u)
  })

  it('enforces maxOutputLength on gzipSync output as well', () => {
    const source = Buffer.alloc(64 * 1024, 0x42)
    let failure: unknown
    try {
      gzipSync(source, { maxOutputLength: 8 })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(RangeError)
    expect((failure as Error & { code?: string }).code).toBe('ERR_BUFFER_TOO_LARGE')
  })
})
