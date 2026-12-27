#!/usr/bin/env node
/**
 * Pack @deepseek-ai/dsh (installed in this project's node_modules) into the
 * browser VFS image served from public/vfs/ and generate the SHA-256 integrity
 * manifest read by the Host Worker.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'
import {
  bundlePatchPaths, composeEntries, loadOverlayPatches, resolveBundleDir,
} from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { collectModuleNames, packVfsImage } from '@deepseek-ai/dsh-experimental-webworker-packer'
import { packTar, parseTar } from '@deepseek-ai/dsh-experimental-webworker-runtime'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BIN_NAME = 'pack-vfs'
const PROFILE = 'web'
const modulesRoot = join(root, 'node_modules')
const scopeRoot = join(modulesRoot, '@deepseek-ai')
const dshDir = realpathSync(dirname(require.resolve('@deepseek-ai/dsh/package.json')))
const installation = { name: '@deepseek-ai/dsh', manifest: join(dshDir, 'package.json') }

/**
 * node-tar 8's minified ESM entry points use compact `yield*` expressions that
 * the webworker transform rejects as an expression statement. Point the local
 * package's ESM exports at its own equivalent unminified raw modules for the
 * duration of packing, restoring the original manifest afterwards so
 * node_modules/ is left untouched.
 *
 * Note: tar@8 changed list() to a Promise API, which is no longer compatible
 * with @deepseek-ai/dsh-upstream-skills's tar@7 stream usage. That path is
 * unreachable in the browser runtime because cross-origin GitHub tarball fetches
 * are blocked there; remove this temporary compatibility shim once upstream
 * @deepseek-ai/dsh upgrades to tar@8.
 */
function preferRawTarEsm() {
  const manifestPath = require.resolve('tar/package.json')
  const original = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(original)
  const rewrites = [
    [manifest.exports?.['.']?.import, './dist/esm/index.min.js', './dist/esm/server/index.js'],
    [manifest.exports?.['./core']?.import, './dist/esm/core.min.js', './dist/esm/index.js'],
  ]
  let changed = false
  for (const [entry, minified, raw] of rewrites) {
    if (entry?.default === minified) {
      entry.default = raw
      changed = true
    }
  }
  if (!changed) return () => {}
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log('vfs pack: switched tar ESM exports to unminified modules for webworker transform')
  return () => {
    writeFileSync(manifestPath, original)
  }
}

/** Every @deepseek-ai package installed in node_modules is a workspace entry for reachability. */
function scanWorkspaces() {
  const map = new Map()
  for (const entry of readdirSync(scopeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = join(scopeRoot, entry.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    const name = JSON.parse(readFileSync(manifest, 'utf8')).name
    if (typeof name === 'string') map.set(name, realpathSync(dir))
  }
  return map
}

/** Collect plugin package names from any nested row array (preset configs embed `plugins`). */
function collectRows(rows, names) {
  collectModuleNames(rows, names)
  const visit = (value) => {
    if (Array.isArray(value)) {
      collectModuleNames(value, names)
      for (const item of value) visit(item)
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) visit(child)
    }
  }
  visit(rows)
}

const workspaces = scanWorkspaces()
workspaces.set('miuagent-branding', join(root, 'packages', 'miuagent-branding'))
const bundles = PROFILE_TEMPLATES[PROFILE].bundles
// Official optional/experimental bundles that run natively in the browser.
// They are packed into the image so the Plugins page can enable them on demand;
// only PROFILE_TEMPLATES.web.bundles participate in the composed home patch.
const OPTIONAL_BROWSER_BUNDLES = [
  '@deepseek-ai/dsh-timeline',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-read-aloud-bundle',
  '@deepseek-ai/dsh-experimental-cot-translation-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-session-auto-resume',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-client-ui-connectors',
]
const roster = new Set()
const allPatches = []
const profileDir = dshDir

function scanBundle(bundle, compose) {
  const dir = resolveBundleDir(BIN_NAME, bundle, installation.manifest, profileDir)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const declaration = manifest.dsh?.bundle
  if (declaration === undefined) throw new Error(`bundle ${bundle} declares no dsh.bundle`)
  roster.add(bundle)
  for (const patchFile of bundlePatchPaths(dir, declaration)) {
    const patches = loadOverlayPatches(BIN_NAME, patchFile)
    if (compose) allPatches.push(patches)
    collectRows(patches, roster)
  }
}

for (const bundle of bundles) scanBundle(bundle, true)
roster.add('miuagent-branding')
for (const bundle of OPTIONAL_BROWSER_BUNDLES) {
  if (bundles.includes(bundle)) continue
  scanBundle(bundle, false)
}

// Platform-disabled rows (e.g. cua-macos on Linux) may name optional packages
// that npm did not install for this platform; drop only roster names that are
// absent locally, and still fail below on any transitive dependency gap.
const resolvedRoster = []
for (const name of roster) {
  if (workspaces.has(name) || existsSync(join(modulesRoot, name, 'package.json'))) {
    resolvedRoster.push(name)
  } else {
    console.warn(`vfs pack: skipping absent optional platform package ${name}`)
  }
}

function findRow(rows, id) {
  if (!Array.isArray(rows)) return undefined
  for (const row of rows) {
    if (row?.id === id) return row
    const nested = findRow(row?.config, id)
    if (nested !== undefined) return nested
  }
  return undefined
}

function configOf(row) {
  return typeof row?.config === 'object' && row.config !== null && !Array.isArray(row.config) ? row.config : {}
}

const composed = composeEntries(allPatches)
const overrides = [
  ['session-persistence-jsonl', (config) => ({ id: 'session-persistence-jsonl', config: { ...config, compression: 'none' } })],
  ['session-log-deepseek', (config) => ({ id: 'session-log-deepseek', config: { ...config, enabled: false } })],
  ['session-telemetry-otel', () => ({ id: 'session-telemetry-otel', disabled: true })],
  ['llm-deepseek-account', () => ({ id: 'llm-deepseek-account', disabled: true })],
  ['web', (config) => ({
    id: 'web',
    config: { ...config, searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' },
  })],
  ['agent-default-model', (config) => ({
    id: 'agent-default-model', config: { ...config, provider: 'deepseek-official', model: 'deepseek-flash' },
  })],
  ['ui-settings-models', (config) => ({
    id: 'ui-settings-models', config: { ...config, credentialOnboarding: false },
  })],
  ['ui-settings-general', (config) => ({
    id: 'ui-settings-general', config: { ...config, welcomeNoticeVersion: '2026-09-28.1' },
  })],
  ['session-query-sqlite', (config) => ({
    id: 'session-query-sqlite', config: { ...config, path: ':memory:', openAt: 'first-search' },
  })],
  ['workspace-controller', (config) => ({
    id: 'workspace-controller', config: { ...config, documentsDirectory: '/dsh/workspace' },
  })],
  ['harness-dev-context', () => ({ id: 'harness-dev-context', disabled: true })],
  ['ui-brand-official', () => ({ id: 'ui-brand-official', disabled: true })],
]

const homePatch = []
for (const [id, build] of overrides) {
  const row = findRow(composed, id)
  if (row === undefined) throw new Error(`composed profile has no row ${id}`)
  homePatch.push(build(configOf(row)))
}
homePatch.push({ insert: [{ id: 'ui-brand-miuagent', name: 'miuagent-branding' }] })

const restoreTarExports = preferRawTarEsm()
let result
try {
  result = packVfsImage({
    profile: PROFILE,
    roster: resolvedRoster,
    installation,
    workspaces,
    resolveFrom: root,
    homePatch,
  })
} finally {
  restoreTarExports()
}

if (result.missing.length > 0) {
  console.error(`VFS pack failed: ${result.missing.length} unresolved dependencies:`)
  for (const entry of result.missing) console.error(`  ${entry}`)
  process.exit(1)
}

/**
 * Patch generated image metadata only (never node_modules): expose session-search
 * in the Plugins page and enable the native Connectors bundle in the default web
 * profile so Plugins → Connectors is available without an extra UI.
 */
function exposeSessionSearchListing(image) {
  const sessionSearchManifest = 'node_modules/@deepseek-ai/dsh-experimental-session-search/package.json'
  const officialBundles = 'node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js'
  const entries = parseTar(new Uint8Array(gunzipSync(image)))
  const files = {}
  let changed = false
  for (const entry of entries) {
    const key = entry.directory && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name
    if (!entry.directory && entry.name === sessionSearchManifest) {
      const manifest = JSON.parse(new TextDecoder().decode(entry.bytes))
      if (manifest.dsh?.bundle?.listedByDefault === false) {
        delete manifest.dsh.bundle.listedByDefault
        files[key] = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`)
        changed = true
        continue
      }
    }
    if (!entry.directory && entry.name === officialBundles) {
      const text = new TextDecoder().decode(entry.bytes)
      const needle = 'web: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] }'
      const replacement = 'web: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-client-ui-connectors"] }'
      if (text.includes(needle)) {
        files[key] = new TextEncoder().encode(text.replace(needle, replacement))
        changed = true
        continue
      }
    }
    files[key] = entry.bytes
  }
  if (!changed) return image
  const compressed = gzipSync(packTar(files), { level: 9 })
  compressed[9] = 255 // deterministic OS byte, matching the packer
  return new Uint8Array(compressed)
}

const imageBytes = exposeSessionSearchListing(result.image)

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const imageSha256 = sha256(imageBytes)
const imageFile = `vfs-image.${imageSha256.slice(0, 12)}.tar.gz`

const vfsRoot = join(root, 'public', 'vfs')
rmSync(vfsRoot, { recursive: true, force: true })
mkdirSync(join(vfsRoot, 'lazy'), { recursive: true })
writeFileSync(join(vfsRoot, imageFile), imageBytes)

const lazySha256ByName = {}
let lazyBytes = 0
for (const archive of result.lazyArchives) {
  const target = join(vfsRoot, archive.name)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, archive.image)
  lazySha256ByName[archive.name] = sha256(archive.image)
  lazyBytes += archive.image.byteLength
}

const sortedLazy = Object.fromEntries(Object.entries(lazySha256ByName).sort(([a], [b]) => a.localeCompare(b)))

// Browser SQLite WASM (FTS5/STRICT) is served same-origin with content-hash
// naming; the Worker fetch interceptor verifies these bytes against WASM_INTEGRITY.
const sqlitePackage = dirname(require.resolve('@sqlite.org/sqlite-wasm/package.json'))
const sqliteWasmSource = [
  join(sqlitePackage, 'dist', 'sqlite3.wasm'),
  join(sqlitePackage, 'sqlite3.wasm'),
].find(candidate => existsSync(candidate))
if (sqliteWasmSource === undefined) {
  throw new Error('VFS pack failed: @sqlite.org/sqlite-wasm does not ship sqlite3.wasm')
}
const sqliteWasmBytes = readFileSync(sqliteWasmSource)
const sqliteSha256 = sha256(sqliteWasmBytes)
const sqliteFile = `sqlite3.${sqliteSha256.slice(0, 12)}.wasm`
const wasmRoot = join(root, 'public', 'wasm')
rmSync(wasmRoot, { recursive: true, force: true })
mkdirSync(wasmRoot, { recursive: true })
writeFileSync(join(wasmRoot, sqliteFile), sqliteWasmBytes)

// Browser-native PDF.js worker + CJK cmaps + standard fonts, all same-origin
// content-addressed. PDF.js runs on the Page main thread, so only cache-busting
// integrity metadata is emitted here (the Host Worker does not intercept it).
const pdfjsPackage = dirname(require.resolve('pdfjs-dist/package.json'))
const pdfjsWorkerSource = join(pdfjsPackage, 'legacy', 'build', 'pdf.worker.min.mjs')
const pdfjsCmapsSource = join(pdfjsPackage, 'cmaps')
const pdfjsFontsSource = join(pdfjsPackage, 'standard_fonts')
if (!existsSync(pdfjsWorkerSource)) throw new Error(`VFS pack failed: missing ${pdfjsWorkerSource}`)
if (!existsSync(pdfjsCmapsSource)) throw new Error(`VFS pack failed: missing ${pdfjsCmapsSource}`)
if (!existsSync(pdfjsFontsSource)) throw new Error(`VFS pack failed: missing ${pdfjsFontsSource}`)
const pdfjsWorkerBytes = readFileSync(pdfjsWorkerSource)
const pdfjsWorkerSha256 = sha256(pdfjsWorkerBytes)
const pdfjsWorkerFile = `pdf.worker.${pdfjsWorkerSha256.slice(0, 12)}.mjs`
const pdfjsRoot = join(root, 'public', 'pdfjs')
rmSync(pdfjsRoot, { recursive: true, force: true })
mkdirSync(join(pdfjsRoot, 'cmaps'), { recursive: true })
mkdirSync(join(pdfjsRoot, 'standard_fonts'), { recursive: true })
writeFileSync(join(pdfjsRoot, pdfjsWorkerFile), pdfjsWorkerBytes)
const copyPdfjsDirectory = (source, targetDir) => {
  let count = 0
  let bytes = 0
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error(`VFS pack failed: unexpected non-file in ${source}: ${entry.name}`)
    const content = readFileSync(join(source, entry.name))
    writeFileSync(join(targetDir, entry.name), content)
    count += 1
    bytes += content.byteLength
  }
  return { count, bytes }
}
const pdfjsCmaps = copyPdfjsDirectory(pdfjsCmapsSource, join(pdfjsRoot, 'cmaps'))
const pdfjsFonts = copyPdfjsDirectory(pdfjsFontsSource, join(pdfjsRoot, 'standard_fonts'))
if (pdfjsCmaps.count === 0) throw new Error('VFS pack failed: pdfjs cmaps directory is empty')
if (pdfjsFonts.count === 0) throw new Error('VFS pack failed: pdfjs standard_fonts directory is empty')

// Pyodide 0.29.5 core runtime (CPython 3.13) served same-origin under
// content-addressed names; the Worker verifies every byte against
// PYODIDE_INTEGRITY / PYODIDE_WHEELS_INTEGRITY before the sandbox sees it.
const pyodideDir = dirname(require.resolve('pyodide/package.json'))
const pyodidePackages = JSON.parse(readFileSync(join(root, 'scripts', 'pyodide-packages.json'), 'utf8'))
const upstreamLock = JSON.parse(readFileSync(join(pyodideDir, 'pyodide-lock.json'), 'utf8'))
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0
if (!Array.isArray(pyodidePackages) || pyodidePackages.length === 0) {
  throw new Error('VFS pack failed: scripts/pyodide-packages.json must be a non-empty array')
}
const manifestNames = new Set()
const manifestFiles = new Set()
for (const [index, entry] of pyodidePackages.entries()) {
  const where = `scripts/pyodide-packages.json[${index}]`
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`VFS pack failed: ${where} must be an object`)
  }
  for (const field of ['name', 'version', 'file', 'package_type']) {
    if (!isNonEmptyString(entry[field])) {
      throw new Error(`VFS pack failed: ${where}.${field} must be a non-empty string`)
    }
  }
  if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.sha256)) {
    throw new Error(`VFS pack failed: ${where}.sha256 must be 64 lowercase hex characters`)
  }
  for (const field of ['imports', 'depends']) {
    if (!Array.isArray(entry[field]) || entry[field].some(value => !isNonEmptyString(value))) {
      throw new Error(`VFS pack failed: ${where}.${field} must be an array of non-empty strings`)
    }
  }
  if (manifestNames.has(entry.name)) {
    throw new Error(`VFS pack failed: duplicate wheel package name ${entry.name}`)
  }
  if (manifestFiles.has(entry.file)) {
    throw new Error(`VFS pack failed: duplicate wheel file ${entry.file}`)
  }
  manifestNames.add(entry.name)
  manifestFiles.add(entry.file)
  if (entry.url === undefined) {
    const locked = upstreamLock?.packages?.[entry.name]
    if (locked === undefined) {
      throw new Error(`VFS pack failed: ${entry.name} is absent from upstream pyodide-lock.json`)
    }
    if (locked.file_name !== entry.file || locked.sha256 !== entry.sha256) {
      throw new Error(`VFS pack failed: ${entry.name} does not match upstream pyodide-lock.json file/sha256`)
    }
  }
}
for (const entry of pyodidePackages) {
  for (const dependency of entry.depends) {
    if (!manifestNames.has(dependency)) {
      throw new Error(`VFS pack failed: ${entry.name} depends on unknown package ${dependency}`)
    }
  }
}
const wheelCacheDir = process.env.DSH_PYODIDE_WHEEL_CACHE ?? join(root, '.cache', 'pyodide-wheels')
const pyodideCdnBase = `${(process.env.DSH_PYODIDE_CDN_BASE ?? 'https://cdn.jsdelivr.net/pyodide/v0.29.5/full/').replace(/\/+$/u, '')}/`
mkdirSync(wheelCacheDir, { recursive: true })
const sleep = (ms) => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const resolveWheelBytes = async (entry) => {
  const cachePath = join(wheelCacheDir, entry.file)
  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath)
    if (sha256(cached) === entry.sha256) return new Uint8Array(cached)
  }
  const url = entry.url ?? `${pyodideCdnBase}${entry.file}`
  let lastError
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const actual = sha256(bytes)
      if (actual !== entry.sha256) {
        const mismatch = new Error(`VFS pack failed: ${entry.file} SHA-256 mismatch (expected ${entry.sha256}, got ${actual})`)
        mismatch.noRetry = true
        throw mismatch
      }
      writeFileSync(cachePath, bytes)
      return bytes
    } catch (error) {
      if (error && error.noRetry === true) throw error
      lastError = error
      if (attempt < 2) await sleep(200 * (attempt + 1))
    }
  }
  throw new Error(`VFS pack failed: could not download ${entry.file}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}
const wheelBytesByIndex = new Array(pyodidePackages.length)
let wheelCursor = 0
const wheelWorker = async () => {
  for (;;) {
    const index = wheelCursor
    wheelCursor += 1
    if (index >= pyodidePackages.length) return
    wheelBytesByIndex[index] = await resolveWheelBytes(pyodidePackages[index])
  }
}
await Promise.all(Array.from({ length: Math.min(6, pyodidePackages.length) }, () => wheelWorker()))
const pyodideSpecs = [
  ['pyodideJs', 'pyodide.js', (hash) => `pyodide.${hash}.js`],
  ['pyodideAsmJs', 'pyodide.asm.js', (hash) => `pyodide.asm.${hash}.js`],
  ['pyodideAsmWasm', 'pyodide.asm.wasm', (hash) => `pyodide.asm.${hash}.wasm`],
  ['pythonStdlibZip', 'python_stdlib.zip', (hash) => `python_stdlib.${hash}.zip`],
]
const pyodideRoot = join(root, 'public', 'pyodide')
rmSync(pyodideRoot, { recursive: true, force: true })
mkdirSync(join(pyodideRoot, 'wheels'), { recursive: true })
const pyodideIntegrity = {}
let pyodideBytes = 0
for (const [key, sourceName, nameOf] of pyodideSpecs) {
  const bytes = readFileSync(join(pyodideDir, sourceName))
  const hash = sha256(bytes)
  const file = nameOf(hash.slice(0, 12))
  writeFileSync(join(pyodideRoot, file), bytes)
  pyodideIntegrity[key] = { file, sha256: hash }
  pyodideBytes += bytes.byteLength
}
const trimmedPackages = {}
for (const entry of [...pyodidePackages].sort((left, right) => left.name.localeCompare(right.name))) {
  trimmedPackages[entry.name] = {
    name: entry.name,
    version: entry.version,
    file_name: `wheels/${entry.file}`,
    sha256: entry.sha256,
    package_type: entry.package_type,
    imports: [...entry.imports],
    depends: [...entry.depends],
    install_dir: entry.install_dir ?? upstreamLock.packages[entry.name]?.install_dir ?? 'site',
  }
}
const trimmedLockBytes = new TextEncoder().encode(`${JSON.stringify({
  info: upstreamLock.info,
  packages: trimmedPackages,
})}\n`)
const pyodideLockHash = sha256(trimmedLockBytes)
const pyodideLockFile = `pyodide-lock.${pyodideLockHash.slice(0, 12)}.json`
writeFileSync(join(pyodideRoot, pyodideLockFile), trimmedLockBytes)
pyodideIntegrity.pyodideLockJson = { file: pyodideLockFile, sha256: pyodideLockHash }
pyodideBytes += trimmedLockBytes.byteLength
const pyodideWheelsIntegrity = {}
let wheelTotalBytes = 0
for (let index = 0; index < pyodidePackages.length; index += 1) {
  const entry = pyodidePackages[index]
  const bytes = wheelBytesByIndex[index]
  writeFileSync(join(pyodideRoot, 'wheels', entry.file), bytes)
  pyodideWheelsIntegrity[`wheels/${entry.file}`] = entry.sha256
  wheelTotalBytes += bytes.byteLength
}

// Self-hosted Newsreader Medium (SIL OFL) for the Warm Editorial Paper brand.
const newsreaderDir = dirname(require.resolve('@fontsource/newsreader/package.json'))
const newsreaderFontSource = join(newsreaderDir, 'files', 'newsreader-latin-500-normal.woff2')
const newsreaderLicenseSource = join(newsreaderDir, 'LICENSE')
if (!existsSync(newsreaderFontSource)) throw new Error(`VFS pack failed: missing ${newsreaderFontSource}`)
if (!existsSync(newsreaderLicenseSource)) throw new Error(`VFS pack failed: missing ${newsreaderLicenseSource}`)
const fontsRoot = join(root, 'public', 'fonts')
rmSync(fontsRoot, { recursive: true, force: true })
mkdirSync(fontsRoot, { recursive: true })
const newsreaderFontBytes = readFileSync(newsreaderFontSource)
writeFileSync(join(fontsRoot, 'newsreader-latin-500-v1.woff2'), newsreaderFontBytes)
writeFileSync(join(fontsRoot, 'Newsreader-OFL.txt'), readFileSync(newsreaderLicenseSource))

// Self-hosted Inter Variable (SIL OFL) for default UI text.
const interDir = dirname(require.resolve('@fontsource-variable/inter/package.json'))
const interFontSource = join(interDir, 'files', 'inter-latin-wght-normal.woff2')
const interLicenseSource = join(interDir, 'LICENSE')
if (!existsSync(interFontSource)) throw new Error(`VFS pack failed: missing ${interFontSource}`)
if (!existsSync(interLicenseSource)) throw new Error(`VFS pack failed: missing ${interLicenseSource}`)
const interFontBytes = readFileSync(interFontSource)
writeFileSync(join(fontsRoot, 'inter-latin-wght-v1.woff2'), interFontBytes)
writeFileSync(join(fontsRoot, 'Inter-OFL.txt'), readFileSync(interLicenseSource))

const pyodideLines = Object.entries(pyodideIntegrity)
  .map(([key, value]) => `  ${key}: { file: ${JSON.stringify(value.file)}, sha256: ${JSON.stringify(value.sha256)} },`)
  .join('\n')
const pyodideWheelLines = Object.keys(pyodideWheelsIntegrity)
  .sort()
  .map(key => `  ${JSON.stringify(key)}: ${JSON.stringify(pyodideWheelsIntegrity[key])},`)
  .join('\n')
const generated = `// Generated by scripts/pack-vfs.mjs. Do not edit. 
export const VFS_INTEGRITY = {
  imageFile: ${JSON.stringify(imageFile)},
  imageSha256: ${JSON.stringify(imageSha256)},
  lazySha256ByName: ${JSON.stringify(sortedLazy, null, 2)},
} as const

export const WASM_INTEGRITY = {
  sqliteFile: ${JSON.stringify(sqliteFile)},
  sqliteSha256: ${JSON.stringify(sqliteSha256)},
} as const

export const PDFJS_INTEGRITY = {
  workerFile: ${JSON.stringify(pdfjsWorkerFile)},
  workerSha256: ${JSON.stringify(pdfjsWorkerSha256)},
} as const

export const PYODIDE_INTEGRITY = {
${pyodideLines}
} as const

export const PYODIDE_WHEELS_INTEGRITY: Readonly<Record<string, string>> = {
${pyodideWheelLines}
} as const
`
mkdirSync(join(root, 'src', 'generated'), { recursive: true })
writeFileSync(join(root, 'src', 'generated', 'vfs-integrity.ts'), generated)

const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`
console.log('vfs pack complete')
console.log(`  missing: ${result.missing.length}`)
console.log(`  roster entries: ${result.roster.length}, packages: ${result.packages.size}, files: ${Object.keys(result.files).length}`)
console.log(`  image: public/vfs/${imageFile}`)
console.log(`  image size: ${imageBytes.byteLength} bytes (${mb(imageBytes.byteLength)})`)
console.log(`  lazy archives: ${result.lazyArchives.length} (${lazyBytes} bytes, ${mb(lazyBytes)})`)
console.log(`  wasm: public/wasm/${sqliteFile} (${sqliteWasmBytes.byteLength} bytes)`)
console.log(`  pdfjs worker: public/pdfjs/${pdfjsWorkerFile} (${pdfjsWorkerBytes.byteLength} bytes)`)
console.log(`  pdfjs cmaps: ${pdfjsCmaps.count} files (${pdfjsCmaps.bytes} bytes)`)
console.log(`  pdfjs standard_fonts: ${pdfjsFonts.count} files (${pdfjsFonts.bytes} bytes)`)
for (const [key, value] of Object.entries(pyodideIntegrity)) {
  console.log(`  pyodide ${key}: public/pyodide/${value.file}`)
}
console.log(`  pyodide total: ${pyodideBytes} bytes (${mb(pyodideBytes)})`)
console.log(`  pyodide wheels: ${pyodidePackages.length} files (${wheelTotalBytes} bytes, ${mb(wheelTotalBytes)})`)
console.log(`  font: public/fonts/newsreader-latin-500-v1.woff2 (${newsreaderFontBytes.byteLength} bytes)`)
console.log(`  font license: public/fonts/Newsreader-OFL.txt (${readFileSync(newsreaderLicenseSource).byteLength} bytes)`)
console.log(`  font inter: public/fonts/inter-latin-wght-v1.woff2 (${interFontBytes.byteLength} bytes)`)
console.log(`  font inter license: public/fonts/Inter-OFL.txt (${readFileSync(interLicenseSource).byteLength} bytes)`)
console.log(`  integrity: src/generated/vfs-integrity.ts`)
