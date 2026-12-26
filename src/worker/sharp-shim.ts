/**
 * Minimal browser sharp-compatible raster pipeline for dsh attachment tools.
 * Image decoding/encoding is delegated to the browser's native C++ codecs via
 * createImageBitmap + OffscreenCanvas; only lightweight header inspection is
 * done in JS (magic, dimensions, alpha/animation/metadata flags).
 */
import { Buffer } from 'buffer'

export type SharpInput = Uint8Array | ArrayBuffer | Buffer

export interface RasterRenderOptions {
  readonly width: number
  readonly height: number
  readonly format: 'raw' | 'png' | 'jpeg' | 'webp'
  readonly quality?: number
}

export interface RasterRenderResult {
  readonly data: Uint8Array
  readonly width: number
  readonly height: number
  readonly mediaType?: string
}

export interface RasterBackend {
  measure(bytes: Uint8Array): Promise<{ width: number; height: number }>
  render(bytes: Uint8Array, options: RasterRenderOptions): Promise<RasterRenderResult>
}

export interface SharpMetadata {
  format: 'png' | 'jpeg' | 'webp' | 'gif'
  width: number
  height: number
  space: 'srgb'
  channels: number
  depth: 'uchar' | 'ushort'
  hasAlpha: boolean
  pages: number
  size: number
  exif?: Uint8Array
  icc?: Uint8Array
  xmp?: Uint8Array
  iptc?: Uint8Array
  comments?: string[]
  hasProfile?: boolean
}

export interface ResizeOptions {
  readonly width?: number
  readonly height?: number
  readonly fit?: string
  readonly withoutEnlargement?: boolean
}

export interface SharpOutputInfo {
  readonly width: number
  readonly height: number
  readonly format: string
  readonly channels: number
  readonly size: number
}

export interface SharpBufferResult {
  readonly data: Buffer
  readonly info: SharpOutputInfo
}

export interface SharpPipeline {
  metadata(): Promise<SharpMetadata>
  rotate(angle?: number): SharpPipeline
  toColourspace(space?: string): SharpPipeline
  resize(widthOrOptions?: number | ResizeOptions | null, height?: number | null, options?: ResizeOptions): SharpPipeline
  clone(): SharpPipeline
  raw(options?: unknown): SharpPipeline
  jpeg(options?: { quality?: number }): SharpPipeline
  webp(options?: { quality?: number; effort?: number }): SharpPipeline
  png(options?: unknown): SharpPipeline
  toBuffer(options?: { resolveWithObject?: boolean }): Promise<Buffer | SharpBufferResult>
}

export type SharpFactory = ((input: SharpInput, options?: unknown) => SharpPipeline) & {
  default?: SharpFactory
  __esModule?: boolean
}

interface ParsedHeader {
  readonly format: 'png' | 'jpeg' | 'webp' | 'gif'
  readonly depth: 'uchar' | 'ushort'
  readonly hasAlpha: boolean
  readonly pages: number
  readonly exif?: Uint8Array
  readonly xmp?: Uint8Array
  readonly icc?: Uint8Array
  readonly iptc?: Uint8Array
  readonly comments?: string[]
}

interface PipelineState {
  readonly input: Uint8Array
  format: 'raw' | 'png' | 'jpeg' | 'webp' | undefined
  quality: number | undefined
  resize: ResizeOptions | undefined
  rotation: boolean
  colourspace: string | undefined
  metadata: SharpMetadata | undefined
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let index = 0; index < length; index += 1) out += String.fromCharCode(bytes[offset + index] ?? 0)
  return out
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16)
    | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return false
  }
  return true
}

function parsePng(bytes: Uint8Array): ParsedHeader {
  if (!startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || bytes.length < 33) {
    throw new Error('Invalid or truncated PNG image')
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52 || readU32(bytes, 8) !== 13) {
    throw new Error('Invalid PNG IHDR chunk')
  }
  const depth = bytes[24] === 16 ? 'ushort' : 'uchar'
  const colorType = bytes[25] ?? 0
  let hasAlpha = colorType === 4 || colorType === 6
  let pages = 1
  let exif: Uint8Array | undefined
  let xmp: Uint8Array | undefined
  let icc: Uint8Array | undefined
  const comments: string[] = []
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) throw new Error('Truncated PNG chunk')
    if (type === 'tRNS') hasAlpha = true
    else if (type === 'acTL') pages = 2
    else if (type === 'eXIf') exif = bytes.slice(dataStart, dataEnd)
    else if (type === 'iCCP') icc = bytes.slice(dataStart, dataEnd)
    else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const chunk = bytes.subarray(dataStart, dataEnd)
      let zero = -1
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] === 0) { zero = index; break }
      }
      const keyword = zero >= 0 ? ascii(chunk, 0, zero) : ''
      if (type === 'iTXt' && /xmp/i.test(keyword)) xmp = chunk.slice()
      else if (type === 'tEXt' && zero >= 0) comments.push(new TextDecoder().decode(chunk.subarray(zero + 1)))
      else comments.push('')
    }
    offset = dataEnd + 4
    if (type === 'IEND') break
  }
  return {
    format: 'png', depth, hasAlpha, pages,
    ...(exif === undefined ? {} : { exif }),
    ...(xmp === undefined ? {} : { xmp }),
    ...(icc === undefined ? {} : { icc }),
    ...(comments.length === 0 ? {} : { comments }),
  }
}

function parseJpeg(bytes: Uint8Array): ParsedHeader {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new Error('Invalid or truncated JPEG image')
  }
  let exif: Uint8Array | undefined
  let xmp: Uint8Array | undefined
  let icc: Uint8Array | undefined
  let iptc: Uint8Array | undefined
  const comments: string[] = []
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error('Malformed JPEG marker stream')
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) throw new Error('Truncated JPEG marker')
    const marker = bytes[offset] as number
    offset += 1
    if (marker === 0xd9 || marker === 0xda) break
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue
    if (offset + 2 > bytes.length) throw new Error('Truncated JPEG segment')
    const length = readU16(bytes, offset)
    if (length < 2 || offset + length > bytes.length) throw new Error('Truncated JPEG segment')
    const payloadStart = offset + 2
    const payloadEnd = offset + length
    const payload = bytes.subarray(payloadStart, payloadEnd)
    if (marker === 0xe1) {
      if (startsWith(payload, [0x45, 0x78, 0x69, 0x66])) exif = payload.slice()
      else if (ascii(payload, 0, Math.min(payload.length, 29)).includes('http://ns.adobe.com/xap/1.0/')) xmp = payload.slice()
    } else if (marker === 0xe2) {
      if (ascii(payload, 0, Math.min(payload.length, 11)) === 'ICC_PROFILE') icc = payload.slice()
    } else if (marker === 0xed) {
      iptc = payload.slice()
    } else if (marker === 0xfe) {
      comments.push(new TextDecoder().decode(payload))
    }
    offset += length
  }
  return {
    format: 'jpeg', depth: 'uchar', hasAlpha: false, pages: 1,
    ...(exif === undefined ? {} : { exif }),
    ...(xmp === undefined ? {} : { xmp }),
    ...(icc === undefined ? {} : { icc }),
    ...(iptc === undefined ? {} : { iptc }),
    ...(comments.length === 0 ? {} : { comments }),
  }
}

function parseWebp(bytes: Uint8Array): ParsedHeader {
  if (bytes.length < 16 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') {
    throw new Error('Invalid or truncated WebP image')
  }
  const kind = ascii(bytes, 12, 4)
  if (kind === 'VP8X') {
    if (bytes.length < 21) throw new Error('Truncated WebP VP8X header')
    const flags = bytes[20] as number
    return {
      format: 'webp', depth: 'uchar',
      hasAlpha: (flags & 0x10) !== 0,
      pages: (flags & 0x02) !== 0 ? 2 : 1,
      ...((flags & 0x08) === 0 ? {} : { exif: new Uint8Array(1) }),
      ...((flags & 0x04) === 0 ? {} : { xmp: new Uint8Array(1) }),
      ...((flags & 0x20) === 0 ? {} : { icc: new Uint8Array(1) }),
    }
  }
  if (kind === 'VP8L') {
    return { format: 'webp', depth: 'uchar', hasAlpha: true, pages: 1 }
  }
  if (kind === 'VP8 ') {
    return { format: 'webp', depth: 'uchar', hasAlpha: false, pages: 1 }
  }
  throw new Error('Unsupported WebP chunk')
}

function parseGif(bytes: Uint8Array): ParsedHeader {
  if (bytes.length < 13 || (ascii(bytes, 0, 6) !== 'GIF87a' && ascii(bytes, 0, 6) !== 'GIF89a')) {
    throw new Error('Invalid or truncated GIF image')
  }
  return { format: 'gif', depth: 'uchar', hasAlpha: true, pages: 1 }
}

function parseHeader(bytes: Uint8Array): ParsedHeader {
  if (bytes.length < 12) throw new Error('Invalid or truncated image data')
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return parsePng(bytes)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpeg(bytes)
  if (ascii(bytes, 0, 4) === 'RIFF') return parseWebp(bytes)
  if (ascii(bytes, 0, 3) === 'GIF') return parseGif(bytes)
  throw new Error('Unsupported or malformed image data')
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (((bytes[offset + 3] ?? 0) << 24) | ((bytes[offset + 2] ?? 0) << 16)
    | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset] ?? 0)) >>> 0
}

function writeU32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
  bytes[offset + 3] = (value >>> 24) & 0xff
}

function concatBytes(parts: readonly Uint8Array[], extraLength = 0): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, extraLength)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

/** Strip metadata chunks from canvas-generated WebP so normalized output is metadata-free. */
function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return bytes
  const chunks: Uint8Array[] = []
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4)
    const size = readU32LE(bytes, offset + 4)
    const dataEnd = offset + 8 + size
    if (dataEnd > bytes.length) return bytes
    const paddedEnd = Math.min(bytes.length, dataEnd + (size & 1))
    if (type !== 'ICCP' && type !== 'EXIF' && type !== 'XMP ') {
      const chunk = bytes.slice(offset, paddedEnd)
      if (type === 'VP8X' && chunk.length >= 9) {
        chunk[8] = (chunk[8] as number) & ~(0x20 | 0x08 | 0x04)
      }
      chunks.push(chunk)
    }
    offset = paddedEnd
  }
  const bodyLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0) + 4
  const header = new Uint8Array(12)
  header.set(encoderBytes('RIFF'), 0)
  writeU32LE(header, 4, bodyLength)
  header.set(encoderBytes('WEBP'), 8)
  return concatBytes([header, ...chunks])
}

const encoderBytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** Strip metadata APP/COM segments from canvas-generated JPEG output. */
function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes
  const parts: Uint8Array[] = [bytes.subarray(0, 2)]
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) { parts.push(bytes.subarray(offset)); break }
    const markerStart = offset
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) { parts.push(bytes.subarray(markerStart)); break }
    const marker = bytes[offset] as number
    offset += 1
    if (marker === 0xd9 || marker === 0xda) { parts.push(bytes.subarray(markerStart)); break }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(bytes.subarray(markerStart, offset))
      continue
    }
    if (offset + 2 > bytes.length) { parts.push(bytes.subarray(markerStart)); break }
    const length = readU16(bytes, offset)
    const segmentEnd = offset + length
    if (length < 2 || segmentEnd > bytes.length) { parts.push(bytes.subarray(markerStart)); break }
    if (marker !== 0xe1 && marker !== 0xe2 && marker !== 0xed && marker !== 0xfe) {
      parts.push(bytes.subarray(markerStart, segmentEnd))
    }
    offset = segmentEnd
  }
  return concatBytes(parts)
}

/** Strip ancillary metadata chunks from canvas-generated PNG output. */
function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 33 || !startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return bytes
  const parts: Uint8Array[] = [bytes.subarray(0, 8)]
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    const end = offset + 12 + length
    if (end > bytes.length) return bytes
    if (type !== 'eXIf' && type !== 'iCCP' && type !== 'tEXt' && type !== 'iTXt' && type !== 'zTXt') {
      parts.push(bytes.subarray(offset, end))
    }
    offset = end
    if (type === 'IEND') break
  }
  return concatBytes(parts)
}

function stripGeneratedMetadata(bytes: Uint8Array, format: 'png' | 'jpeg' | 'webp'): Uint8Array {
  if (format === 'webp') return stripWebpMetadata(bytes)
  if (format === 'jpeg') return stripJpegMetadata(bytes)
  return stripPngMetadata(bytes)
}

function defaultBackend(): RasterBackend {
  const decodeBitmap = async (bytes: Uint8Array): Promise<ImageBitmap> => {
    if (typeof createImageBitmap !== 'function') throw new Error('createImageBitmap is not available')
    const blob = new Blob([bytes.slice() as unknown as BlobPart], { type: 'application/octet-stream' })
    return await createImageBitmap(blob)
  }
  return {
    async measure(bytes) {
      const bitmap = await decodeBitmap(bytes)
      try {
        if (bitmap.width <= 0 || bitmap.height <= 0) throw new Error('Invalid decoded image dimensions')
        return { width: bitmap.width, height: bitmap.height }
      } finally {
        bitmap.close?.()
      }
    },
    async render(bytes, options) {
      const bitmap = await decodeBitmap(bytes)
      try {
        const canvas = new OffscreenCanvas(options.width, options.height)
        const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null
        if (context === null) throw new Error('2D canvas context is unavailable')
        context.imageSmoothingEnabled = true
        context.imageSmoothingQuality = 'high'
        context.drawImage(bitmap, 0, 0, options.width, options.height)
        if (options.format === 'raw') {
          const imageData = context.getImageData(0, 0, options.width, options.height)
          const data = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength).slice()
          return { data, width: options.width, height: options.height }
        }
        const mediaType = options.format === 'jpeg' ? 'image/jpeg' : options.format === 'webp' ? 'image/webp' : 'image/png'
        const blob = await canvas.convertToBlob({
          type: mediaType,
          ...(options.quality === undefined ? {} : { quality: Math.max(0, Math.min(1, options.quality / 100)) }),
        })
        if (options.format === 'webp' && blob.type !== 'image/webp') {
          throw new Error('WebP encoding is not supported by this browser; refusing to return mislabeled bytes')
        }
        const rawBytes = new Uint8Array(await blob.arrayBuffer())
        if (options.format === 'webp'
          && !(rawBytes[0] === 0x52 && rawBytes[1] === 0x49 && rawBytes[2] === 0x46 && rawBytes[3] === 0x46)) {
          throw new Error('WebP encoding produced invalid RIFF bytes')
        }
        const data = stripGeneratedMetadata(rawBytes, options.format)
        return { data, width: options.width, height: options.height, mediaType }
      } finally {
        bitmap.close?.()
      }
    },
  }
}

const fallbackBackend = defaultBackend()

function toBytes(input: SharpInput): Uint8Array {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  throw new TypeError('sharp expects an image byte buffer')
}

function cloneState(state: PipelineState): PipelineState {
  return {
    input: state.input,
    format: state.format,
    quality: state.quality,
    resize: state.resize === undefined ? undefined : { ...state.resize },
    rotation: state.rotation,
    colourspace: state.colourspace,
    metadata: state.metadata,
  }
}

function targetDimensions(meta: { width: number; height: number }, resize: ResizeOptions | undefined): { width: number; height: number } {
  if (resize === undefined) return { width: meta.width, height: meta.height }
  const widthOpt = resize.width
  const heightOpt = resize.height
  if (widthOpt === undefined && heightOpt === undefined) return { width: meta.width, height: meta.height }
  let scale: number
  if (widthOpt !== undefined && heightOpt !== undefined) {
    const widthScale = widthOpt / meta.width
    const heightScale = heightOpt / meta.height
    scale = resize.fit === 'cover' || resize.fit === 'outside'
      ? Math.max(widthScale, heightScale)
      : Math.min(widthScale, heightScale)
  } else if (widthOpt !== undefined) {
    scale = widthOpt / meta.width
  } else {
    scale = (heightOpt as number) / meta.height
  }
  if (resize.withoutEnlargement === true && scale > 1) scale = 1
  return {
    width: Math.max(1, Math.round(meta.width * scale)),
    height: Math.max(1, Math.round(meta.height * scale)),
  }
}

class BrowserSharpPipeline implements SharpPipeline {
  private readonly state: PipelineState
  private readonly resolveBackend: () => RasterBackend

  constructor(input: Uint8Array, resolveBackend: () => RasterBackend, state?: PipelineState) {
    this.resolveBackend = resolveBackend
    this.state = state ?? {
      input,
      format: undefined,
      quality: undefined,
      resize: undefined,
      rotation: false,
      colourspace: undefined,
      metadata: undefined,
    }
  }

  async metadata(): Promise<SharpMetadata> {
    if (this.state.metadata !== undefined) return { ...this.state.metadata }
    const header = parseHeader(this.state.input)
    const measured = await this.resolveBackend().measure(this.state.input)
    if (!Number.isFinite(measured.width) || !Number.isFinite(measured.height) || measured.width <= 0 || measured.height <= 0) {
      throw new Error('Invalid decoded image dimensions')
    }
    const metadata: SharpMetadata = {
      format: header.format,
      width: measured.width,
      height: measured.height,
      space: 'srgb',
      channels: header.hasAlpha ? 4 : 3,
      depth: header.depth,
      hasAlpha: header.hasAlpha,
      pages: header.pages,
      size: this.state.input.byteLength,
      ...(header.exif === undefined ? {} : { exif: header.exif }),
      ...(header.xmp === undefined ? {} : { xmp: header.xmp }),
      ...(header.icc === undefined ? {} : { icc: header.icc, hasProfile: true }),
      ...(header.iptc === undefined ? {} : { iptc: header.iptc }),
      ...(header.comments === undefined ? {} : { comments: header.comments }),
    }
    this.state.metadata = metadata
    return { ...metadata }
  }

  rotate(_angle?: number): SharpPipeline {
    this.state.rotation = true
    return this
  }

  toColourspace(space?: string): SharpPipeline {
    this.state.colourspace = space
    return this
  }

  resize(widthOrOptions?: number | ResizeOptions | null, height?: number | null, options?: ResizeOptions): SharpPipeline {
    if (typeof widthOrOptions === 'number' || widthOrOptions === null) {
      this.state.resize = {
        ...(typeof widthOrOptions === 'number' ? { width: widthOrOptions } : {}),
        ...(typeof height === 'number' ? { height } : {}),
        ...(options ?? {}),
      }
    } else if (widthOrOptions !== undefined) {
      this.state.resize = { ...widthOrOptions }
    }
    return this
  }

  clone(): SharpPipeline {
    return new BrowserSharpPipeline(this.state.input, this.resolveBackend, cloneState(this.state))
  }

  raw(_options?: unknown): SharpPipeline {
    this.state.format = 'raw'
    return this
  }

  jpeg(options?: { quality?: number }): SharpPipeline {
    this.state.format = 'jpeg'
    this.state.quality = options?.quality
    return this
  }

  webp(options?: { quality?: number; effort?: number }): SharpPipeline {
    this.state.format = 'webp'
    this.state.quality = options?.quality
    return this
  }

  png(_options?: unknown): SharpPipeline {
    this.state.format = 'png'
    this.state.quality = undefined
    return this
  }

  async toBuffer(options?: { resolveWithObject?: boolean }): Promise<Buffer | SharpBufferResult> {
    const metadata = await this.metadata()
    const target = targetDimensions(metadata, this.state.resize)
    const format = this.state.format ?? (metadata.format === 'png' ? 'png' : metadata.format === 'webp' ? 'webp' : 'jpeg')
    const rendered = await this.resolveBackend().render(this.state.input, {
      width: target.width,
      height: target.height,
      format,
      ...(this.state.quality === undefined ? {} : { quality: this.state.quality }),
    })
    if (format === 'webp') {
      const data = rendered.data
      if ((rendered.mediaType !== undefined && rendered.mediaType !== 'image/webp')
        || !(data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46)) {
        throw new Error('WebP encoding is not supported by this browser; refusing to return mislabeled bytes')
      }
    }
    const data = Buffer.from(rendered.data)
    if (options?.resolveWithObject !== true) return data
    const outputFormat = format === 'raw' ? 'raw' : format
    return {
      data,
      info: {
        width: rendered.width,
        height: rendered.height,
        format: outputFormat,
        channels: format === 'raw' ? 4 : metadata.hasAlpha ? 4 : 3,
        size: data.length,
      },
    }
  }
}

/** Create a sharp-compatible callable with an optional injected raster backend. */
export function createSharp(backend?: RasterBackend): SharpFactory {
  const resolveBackend = (): RasterBackend => backend ?? fallbackBackend
  const factory = ((input: SharpInput, _options?: unknown): SharpPipeline =>
    new BrowserSharpPipeline(toBytes(input), resolveBackend)) as SharpFactory
  factory.default = factory
  factory.__esModule = true
  return factory
}

export const sharp: SharpFactory = createSharp()
export default sharp
