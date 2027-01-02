import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULT_ORIGIN = 'https://miuagent.com'
const ZIP_DOS_TIME = 0x0000
const ZIP_DOS_DATE = 0x5c21
const ZIP_UNIX_FILE_ATTR = ((0o100644 << 16) >>> 0)

/** Build a deterministic, zero-dependency PKZIP 2.0 archive from [relativePath, Buffer] pairs. */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const [relativePath, raw] of entries) {
    const nameBytes = Buffer.from(relativePath, 'utf8')
    const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    const checksum = crc32(rawBuf) >>> 0
    const deflated = deflateRawSync(rawBuf, { level: 9 })
    const useDeflate = deflated.length < rawBuf.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : rawBuf

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(ZIP_DOS_TIME, 10)
    localHeader.writeUInt16LE(ZIP_DOS_DATE, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(rawBuf.length, 22)
    localHeader.writeUInt16LE(nameBytes.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBytes, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(0x0314, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(ZIP_DOS_TIME, 12)
    centralHeader.writeUInt16LE(ZIP_DOS_DATE, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(rawBuf.length, 24)
    centralHeader.writeUInt16LE(nameBytes.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(ZIP_UNIX_FILE_ATTR, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBytes)

    offset += localHeader.length + nameBytes.length + payload.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(0x06054b50, 0)
  endRecord.writeUInt16LE(0, 4)
  endRecord.writeUInt16LE(0, 6)
  endRecord.writeUInt16LE(entries.length, 8)
  endRecord.writeUInt16LE(entries.length, 10)
  endRecord.writeUInt32LE(centralDirectory.length, 12)
  endRecord.writeUInt32LE(offset, 16)
  endRecord.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDirectory, endRecord])
}

function validateOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0 || origin !== origin.trim()) {
    throw new Error('pack-extension: origin must be a pure https:// origin')
  }
  if (!origin.startsWith('https://') || origin.endsWith('/') || /[?#\\'"\s]/u.test(origin)) {
    throw new Error(`pack-extension: invalid origin (no path, query or trailing slash): ${origin}`)
  }
  let parsed
  try { parsed = new URL(origin) } catch { throw new Error(`pack-extension: invalid origin: ${origin}`) }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username !== '' || parsed.password !== '') {
    throw new Error(`pack-extension: invalid origin: ${origin}`)
  }
  return origin
}

function nonCommentLines(source) {
  return source.split(/\r?\n/u).filter((line) => {
    const trimmed = line.trim()
    return !(trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.endsWith('*/'))
  }).join('\n')
}

function assertNoLoopback(label, content) {
  if (/127\.0\.0\.1|localhost/u.test(content)) {
    throw new Error(`pack-extension: ${label} must not contain loopback origins`)
  }
}

function withoutExcludedInternalDomains(source) {
  return source.replace(/const EXCLUDED_INTERNAL_DOMAINS = Object\.freeze\(\[[\s\S]*?\]\)/gu, '')
}

/** Build the Chrome Web Store production extension folder without touching extension/. */
export function buildProdExtension(options = {}) {
  const origin = validateOrigin(options.origin ?? DEFAULT_ORIGIN)
  const sourceDir = options.sourceDir ?? resolve(ROOT, 'extension')
  const outputDir = options.outputDir ?? resolve(ROOT, 'dist', 'extension-prod')

  const manifestSource = readFileSync(resolve(sourceDir, 'manifest.json'), 'utf8')
  const manifest = JSON.parse(manifestSource)
  if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length === 0) {
    throw new Error('pack-extension: manifest.json is missing content_scripts[0]')
  }
  manifest.content_scripts[0].matches = [`${origin}/*`]
  const manifestOutput = `${JSON.stringify(manifest, null, 2)}\n`

  const bridgeSource = readFileSync(resolve(sourceDir, 'bridge-core.js'), 'utf8')
  const allowedPattern = /const ALLOWED_APP_ORIGINS = Object\.freeze\(\[[^\]]*\]\)/gu
  const matches = [...bridgeSource.matchAll(allowedPattern)]
  if (matches.length !== 1) {
    throw new Error(`pack-extension: expected exactly one ALLOWED_APP_ORIGINS declaration, found ${matches.length}`)
  }
  const bridgeOutput = bridgeSource.replace(allowedPattern, `const ALLOWED_APP_ORIGINS = Object.freeze(['${origin}'])`)

  assertNoLoopback('manifest.json', manifestOutput)
  assertNoLoopback('bridge-core.js', nonCommentLines(withoutExcludedInternalDomains(bridgeOutput)))

  const sandbox = {}
  const core = new Function('globalThis', 'self', `${bridgeOutput}\nreturn globalThis.DshMcpBridgeCore`)(sandbox, sandbox)
  if (core === null || typeof core !== 'object'
    || JSON.stringify(core.ALLOWED_APP_ORIGINS) !== JSON.stringify([origin])) {
    throw new Error('pack-extension: ALLOWED_APP_ORIGINS self-check failed')
  }
  const runtimeId = 'pack-extension-selfcheck'
  const sender = url => ({ id: runtimeId, url })
  if (core.isAllowedAppSender(sender(`${origin}/`), runtimeId, core.ALLOWED_APP_ORIGINS) !== true) {
    throw new Error(`pack-extension: origin ${origin} was not allowed by bridge-core.js`)
  }
  for (const rejected of [
    'http://127.0.0.1:8787/', 'http://localhost:8787/', 'https://www.miuagent.com/', 'https://evil.com/',
  ]) {
    if (core.isAllowedAppSender(sender(rejected), runtimeId, core.ALLOWED_APP_ORIGINS) !== false) {
      throw new Error(`pack-extension: bridge-core.js must reject ${rejected}`)
    }
  }

  const copies = [
    ['background.js', readFileSync(resolve(sourceDir, 'background.js'))],
    ['bridge-core.js', Buffer.from(bridgeOutput, 'utf8')],
    ['content.js', readFileSync(resolve(sourceDir, 'content.js'))],
    ['icons/icon-16.png', readFileSync(resolve(sourceDir, 'icons', 'icon-16.png'))],
    ['icons/icon-48.png', readFileSync(resolve(sourceDir, 'icons', 'icon-48.png'))],
    ['icons/icon-128.png', readFileSync(resolve(sourceDir, 'icons', 'icon-128.png'))],
    ['manifest.json', Buffer.from(manifestOutput, 'utf8')],
  ]

  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(resolve(outputDir, 'icons'), { recursive: true })
  for (const [relative, bytes] of copies) writeFileSync(resolve(outputDir, relative), bytes)

  const version = typeof manifest.version === 'string' && manifest.version.length > 0 ? manifest.version : '0.1.0'
  let zipPath
  let zipBytes = 0
  if (options.zipPath === false) {
    zipPath = undefined
  } else if (typeof options.zipPath === 'string') {
    zipPath = options.zipPath
  } else if (options.outputDir === undefined) {
    zipPath = resolve(ROOT, 'public', 'downloads', `miuagent-companion-v${version}.zip`)
  }
  if (zipPath !== undefined) {
    const archive = buildZip(copies)
    const zipDir = dirname(zipPath)
    mkdirSync(zipDir, { recursive: true })
    for (const name of readdirSync(zipDir)) {
      if (/^miuagent-companion-v.*\.zip$/u.test(name)) rmSync(resolve(zipDir, name), { force: true })
    }
    writeFileSync(zipPath, archive)
    zipBytes = archive.length
  }
  return { origin, outputDir, files: copies.map(([relative]) => relative), version, zipPath, zipBytes }
}

function parseCliOrigin(argv) {
  let origin = DEFAULT_ORIGIN
  for (const arg of argv) {
    if (arg.startsWith('--origin=')) origin = arg.slice('--origin='.length)
    else throw new Error(`pack-extension: unknown argument ${arg}`)
  }
  return origin
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  const result = buildProdExtension({ origin: parseCliOrigin(process.argv.slice(2)) })
  const zipSummary = result.zipPath !== undefined ? ` | zip: ${result.zipPath} (${String(result.zipBytes)} bytes)` : ''
  console.log(`pack-extension complete: ${String(result.files.length)} files -> ${result.outputDir}${zipSummary}`)
}
