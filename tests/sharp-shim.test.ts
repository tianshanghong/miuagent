import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createSharp, type RasterBackend } from '../src/worker/sharp-shim.ts'
import { createBrowserStaticModules } from '../src/worker/node-builtins.ts'

const encoder = new TextEncoder()
function u8(input: string | Uint8Array): Uint8Array {
  return typeof input === 'string' ? encoder.encode(input) : input
}
function be32(value: number): number[] {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}
function be16(value: number): number[] {
  return [(value >>> 8) & 255, value & 255]
}
function concat(...parts: Array<string | Uint8Array | number[]>): Uint8Array {
  const arrays = parts.map(part => typeof part === 'string' ? encoder.encode(part) : part instanceof Uint8Array ? part : new Uint8Array(part))
  const total = arrays.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of arrays) { out.set(part, offset); offset += part.length }
  return out
}
function pngChunk(type: string, data: Uint8Array | number[] = []): Uint8Array {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  return concat(be32(bytes.length), type, bytes, [0, 0, 0, 0])
}
function makePng(options: { width?: number; height?: number; depth?: number; colorType?: number; chunks?: Array<[string, Uint8Array | number[]]> } = {}): Uint8Array {
  const width = options.width ?? 10
  const height = options.height ?? 20
  const ihdr = concat(be32(width), be32(height), [options.depth ?? 8, options.colorType ?? 2, 0, 0, 0])
  return concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pngChunk('IHDR', ihdr), ...(options.chunks ?? []).map(([t, d]) => pngChunk(t, d)), pngChunk('IEND'))
}
function makeJpeg(options: { width?: number; height?: number; app1?: boolean; app13?: boolean; com?: boolean } = {}): Uint8Array {
  const width = options.width ?? 30
  const height = options.height ?? 40
  const segments: Uint8Array[] = []
  if (options.app1 === true) segments.push(concat([0xff, 0xe1], be16(6), 'Exif'))
  if (options.app13 === true) segments.push(concat([0xff, 0xed], be16(6), 'IPTC'))
  if (options.com === true) segments.push(concat([0xff, 0xfe], be16(4), 'hi'))
  segments.push(concat([0xff, 0xc0], be16(11), [8], be16(height), be16(width), [1, 1, 0x11, 0]))
  return concat([0xff, 0xd8], ...segments, [0xff, 0xd9])
}
function makeWebp(kind: 'VP8 ' | 'VP8L' | 'VP8X', options: { width?: number; height?: number; flags?: number } = {}): Uint8Array {
  const width = options.width ?? 50
  const height = options.height ?? 60
  const flags = options.flags ?? 0
  const payload = kind === 'VP8X'
    ? concat([flags, 0, 0, 0], [width - 1, 0, 0], [height - 1, 0, 0])
    : kind === 'VP8L'
      ? concat([0x2f], [1, 2, 3, 4], [width, height])
      : concat([0, 0, 0, 0], [width, height])
  const body = concat(kind, be32(payload.length), payload)
  return concat('RIFF', be32(body.length + 4), 'WEBP', body)
}
function makeGif(): Uint8Array {
  return concat('GIF89a', [10, 0, 20, 0, 0, 0, 0])
}

type FakeMeta = { width: number; height: number; mediaType: string }
function fakeBackend(): { backend: RasterBackend; calls: Array<Record<string, unknown>>; register: (bytes: Uint8Array, meta: FakeMeta) => void } {
  const known = new Map<string, FakeMeta>()
  const keyOf = (bytes: Uint8Array): string => Array.from(bytes.subarray(0, Math.min(bytes.length, 64))).join(',') + ':' + String(bytes.length)
  const calls: Array<Record<string, unknown>> = []
  let count = 0
  const backend: RasterBackend = {
    measure: async (bytes) => {
      const meta = known.get(keyOf(bytes)) ?? { width: 0, height: 0, mediaType: '' }
      if (meta.width <= 0 || meta.height <= 0) throw new Error('decode failed')
      return { width: meta.width, height: meta.height }
    },
    render: async (bytes, options) => {
      calls.push({ ...options })
      const source = known.get(keyOf(bytes))
      const width = options.width
      const height = options.height
      if (options.format === 'raw') {
        return { data: new Uint8Array(width * height * 4).fill(7), width, height }
      }
      count += 1
      const out = options.format === 'png'
        ? makePng({ width, height, colorType: source?.mediaType === 'image/png' ? 2 : 2 })
        : options.format === 'webp'
          ? makeWebp('VP8L', { width, height })
          : makeJpeg({ width, height })
      // Re-encode into unique bytes so each render result carries its own metadata.
      const unique = new Uint8Array(out.length + 0)
      unique.set(out)
      known.set(keyOf(unique), { width, height, mediaType: options.format === 'png' ? 'image/png' : options.format === 'webp' ? 'image/webp' : 'image/jpeg' })
      void count
      return { data: unique, width, height, mediaType: options.format === 'png' ? 'image/png' : options.format === 'webp' ? 'image/webp' : 'image/jpeg' }
    },
  }
  return {
    backend,
    calls,
    register: (bytes, meta) => { known.set(keyOf(bytes), meta) },
  }
}

const state = vi.hoisted(() => ({ sharp: undefined as unknown }))
vi.mock('@deepseek-ai/dsh-lazy-require', () => ({
  createLazyRequire: () => () => state.sharp,
}))

describe('minimal browser sharp shim', () => {
  it('parses PNG/JPEG/WebP/GIF headers, alpha, animation, depth, metadata and rejects invalid bytes', async () => {
    const fake = fakeBackend()
    const sharp = createSharp(fake.backend)
    const check = async (bytes: Uint8Array, result: FakeMeta) => {
      fake.register(bytes, result)
      return await sharp(bytes).metadata()
    }
    const rgb = makePng({ width: 12, height: 34, depth: 8, colorType: 2 })
    const metaRgb = await check(rgb, { width: 12, height: 34, mediaType: 'image/png' })
    expect(metaRgb).toMatchObject({ format: 'png', width: 12, height: 34, depth: 'uchar', hasAlpha: false, pages: 1, space: 'srgb' })
    expect(metaRgb).not.toHaveProperty('orientation')

    const rgba = makePng({ colorType: 6 })
    expect((await check(rgba, { width: 10, height: 20, mediaType: 'image/png' })).hasAlpha).toBe(true)
    const trns = makePng({ colorType: 2, chunks: [['tRNS', [0, 0, 0, 0, 0, 0]]] })
    expect((await check(trns, { width: 10, height: 20, mediaType: 'image/png' })).hasAlpha).toBe(true)
    const deep = makePng({ depth: 16 })
    expect((await check(deep, { width: 10, height: 20, mediaType: 'image/png' })).depth).toBe('ushort')
    const apng = makePng({ chunks: [['acTL', [0, 0, 0, 2, 0, 0, 0, 0]]] })
    expect((await check(apng, { width: 10, height: 20, mediaType: 'image/png' })).pages).toBe(2)
    const textPng = makePng({ chunks: [['tEXt', u8('Comment\0hello')]] })
    const textMeta = await check(textPng, { width: 10, height: 20, mediaType: 'image/png' })
    expect(textMeta.exif !== undefined || textMeta.comments !== undefined || textMeta.xmp !== undefined).toBe(true)

    const cleanJpeg = makeJpeg()
    const cleanJpegMeta = await check(cleanJpeg, { width: 30, height: 40, mediaType: 'image/jpeg' })
    expect(cleanJpegMeta).toMatchObject({ format: 'jpeg', width: 30, height: 40, depth: 'uchar', hasAlpha: false, pages: 1 })
    expect(cleanJpegMeta.exif).toBeUndefined()
    const dirtyJpeg = makeJpeg({ app1: true, app13: true, com: true })
    const dirtyJpegMeta = await check(dirtyJpeg, { width: 30, height: 40, mediaType: 'image/jpeg' })
    expect(dirtyJpegMeta.exif).toBeDefined()
    expect(dirtyJpegMeta.iptc).toBeDefined()
    expect(dirtyJpegMeta.comments).toEqual(['hi'])

    const vp8 = makeWebp('VP8 ', { width: 50, height: 60 })
    expect(await check(vp8, { width: 50, height: 60, mediaType: 'image/webp' })).toMatchObject({ format: 'webp', hasAlpha: false, pages: 1 })
    const vp8l = makeWebp('VP8L')
    expect((await check(vp8l, { width: 50, height: 60, mediaType: 'image/webp' })).hasAlpha).toBe(true)
    const vp8xAlphaAnim = makeWebp('VP8X', { flags: 0x10 | 0x02 })
    const vp8xMeta = await check(vp8xAlphaAnim, { width: 50, height: 60, mediaType: 'image/webp' })
    expect(vp8xMeta.hasAlpha).toBe(true)
    expect(vp8xMeta.pages).toBe(2)
    const vp8xMetaFlags = makeWebp('VP8X', { flags: 0x28 })
    const vp8xFlagsMeta = await check(vp8xMetaFlags, { width: 50, height: 60, mediaType: 'image/webp' })
    expect(vp8xFlagsMeta.exif).toBeDefined()
    expect(vp8xFlagsMeta.icc).toBeDefined()

    const gif = makeGif()
    expect(await check(gif, { width: 10, height: 20, mediaType: 'image/gif' })).toMatchObject({
      format: 'gif', depth: 'uchar', hasAlpha: true, pages: 1,
    })

    for (const bad of [new Uint8Array([1, 2, 3]), new Uint8Array(12), makePng().slice(0, 20), makeJpeg().slice(0, 2), makeWebp('VP8X').slice(0, 18)]) {
      fake.register(bad, { width: 1, height: 1, mediaType: 'image/png' })
      await expect(sharp(bad).metadata()).rejects.toThrow()
    }
  })

  it('resizes proportionally, supports withoutEnlargement and isolated clone pipelines', async () => {
    const fake = fakeBackend()
    const sharp = createSharp(fake.backend)
    const source = makePng({ width: 100, height: 50 })
    fake.register(source, { width: 100, height: 50, mediaType: 'image/png' })
    const base = sharp(source).resize({ width: 50, height: 50, fit: 'inside', withoutEnlargement: true }).png()
    const clone = base.clone()
    const small = await base.toBuffer({ resolveWithObject: true }) as { data: Buffer; info: { width: number; height: number } }
    expect(small.info).toMatchObject({ width: 50, height: 25 })
    const enlarged = await sharp(source).resize({ width: 200, withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true }) as { info: { width: number; height: number } }
    expect(enlarged.info).toMatchObject({ width: 100, height: 50 })
    const single = await sharp(source).resize({ height: 25 }).jpeg({ quality: 75 }).toBuffer({ resolveWithObject: true }) as { info: { width: number; height: number; format: string } }
    expect(single.info).toMatchObject({ width: 50, height: 25, format: 'jpeg' })
    const cloneOut = await clone.resize({ width: 10 }).webp({ quality: 85, effort: 0 }).toBuffer({ resolveWithObject: true }) as { info: { width: number; height: number; format: string } }
    expect(cloneOut.info).toMatchObject({ width: 10, height: 5, format: 'webp' })
    const again = await base.toBuffer() as Buffer
    expect(Buffer.isBuffer(again)).toBe(true)
  })

  it('returns raw RGBA pixels and rejects silently mislabeled WebP output', async () => {
    const fake = fakeBackend()
    const sharp = createSharp(fake.backend)
    const source = makePng({ width: 4, height: 3, colorType: 6 })
    fake.register(source, { width: 4, height: 3, mediaType: 'image/png' })
    const raw = await sharp(source).raw().toBuffer({ resolveWithObject: true }) as { data: Buffer; info: { width: number; height: number; channels: number; size: number } }
    expect(raw.info).toMatchObject({ width: 4, height: 3, channels: 4, size: 48 })
    expect(raw.data.length).toBe(48)
    expect(raw.data[0]).toBe(7)

    const fallbackSharp = createSharp({
      ...fake.backend,
      render: async (bytes, options) => {
        if (options.format === 'webp') {
          return { data: makePng({ width: options.width, height: options.height }), width: options.width, height: options.height, mediaType: 'image/png' }
        }
        return await fake.backend.render(bytes, options)
      },
    })
    await expect(fallbackSharp(source).webp({ quality: 80 }).toBuffer()).rejects.toThrow(/WebP/i)
  })

  it('works through the static sharp module shape (callable + default + __esModule)', () => {
    const module = createBrowserStaticModules().sharp?.() as {
      (input: Uint8Array): unknown
      default: unknown
      __esModule: boolean
    }
    expect(typeof module).toBe('function')
    expect(module.default).toBe(module)
    expect(module.__esModule).toBe(true)
  })

  it('passes the attachment-local detect/probe/normalize/request-image pipeline with injected backend', async () => {
    const fake = fakeBackend()
    state.sharp = createSharp(fake.backend)
    const image = await import('@deepseek-ai/dsh-attachment-local/src/image.ts')
    const normalization = await import('@deepseek-ai/dsh-attachment-local/src/normalization.ts')
    const requestImage = await import('@deepseek-ai/dsh-attachment-local/src/request-image.ts')
    const dirty = makePng({ width: 120, height: 80, colorType: 2, chunks: [['tEXt', u8('Comment\0dirty')]] })
    fake.register(dirty, { width: 120, height: 80, mediaType: 'image/png' })
    const detected = await image.detectImage(dirty)
    expect(detected).toMatchObject({ mediaType: 'image/png', width: 120, height: 80, carriesMetadata: true, hasAlpha: false })
    expect(await image.probeImage(dirty)).toMatchObject({ mediaType: 'image/png', width: 120, height: 80 })
    const normalized = await normalization.normalizeImage(dirty, detected, { maxPixels: 4000, maxDimension: 100, maxBytes: 1024 })
    expect(normalized.mediaType).toBe('image/jpeg')
    expect(normalized.width).toBeLessThanOrEqual(100)
    expect(normalized.height).toBeLessThanOrEqual(100)

    const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-sharp-test-'))
    try {
      const stored = {
        attachmentId: 'att-1' as never,
        mediaType: normalized.mediaType,
        data: normalized.data,
        ref: { attachmentId: 'att-1', mediaType: normalized.mediaType, width: normalized.width, height: normalized.height } as never,
      }
      const target = { width: 20, height: 20, maxImageBytes: 1024, imageTargetBytes: 1024 }
      const result = await requestImage.readRequestImageFile(
        tempRoot, stored as never, target, { minShrinkFactor: 1.1, byteHeadroom: 0.9 }, new AbortController().signal,
      )
      expect(result.width).toBeLessThanOrEqual(20)
      expect(result.height).toBeLessThanOrEqual(20)
      expect(result.mediaType).toBe('image/jpeg')
      expect(result.bytes).toBeLessThanOrEqual(1024)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
