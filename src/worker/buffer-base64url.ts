/**
 * Base64URL support for the worker's `buffer` polyfill (feross buffer 6.0.3
 * predates Node's `base64url` encoding). `dsh-session-query-sqlite` uses
 * `Buffer.toString('base64url')` and `Buffer.from(cursor, 'base64url')` for
 * its search cursor, so augment the shared Buffer class in-place at boot.
 */
import { Buffer } from 'buffer'

let installed = false

export function installBase64UrlSupport(): void {
  if (installed) return
  installed = true
  const prototype = Buffer.prototype as Buffer
  const previousToString = prototype.toString
  prototype.toString = function toString(
    this: Buffer,
    encoding?: BufferEncoding | 'base64url',
    start?: number,
    end?: number,
  ): string {
    if (typeof encoding === 'string' && encoding.toLowerCase() === 'base64url') {
      const base64 = previousToString.call(this, 'base64', start, end)
      return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '')
    }
    return previousToString.call(this, encoding, start, end)
  }

  const previousFrom = Buffer.from as unknown as (value: unknown, encodingOrOffset?: unknown, length?: unknown) => Buffer
  Buffer.from = function from(value: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer {
    if (typeof value === 'string' && typeof encodingOrOffset === 'string' && encodingOrOffset.toLowerCase() === 'base64url') {
      const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
      return previousFrom(padded, 'base64', length)
    }
    return previousFrom(value, encodingOrOffset, length)
  } as typeof Buffer.from
}
