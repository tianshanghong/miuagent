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

const BROWSER_RUNTIME_PERSONA_SUFFIX = [
  'Runtime environment: miuAgent (dsh-web browser-local DeepSeek Harness runtime) runs locally inside the user\'s browser Web Worker (dsh-web), not on a remote server or container (127.0.0.1:3080 is an in-browser virtual tunnel).',
  'Storage: /dsh/home and /dsh/workspace persist in browser OPFS (scoped to this browser origin). /dsh/local/<slug> mirrors a user-picked local disk directory for the current tab session only; after a page reload the user must click Add workspace to re-grant access. To download sessions to the user\'s computer, direct them to /export or the session menu.',
  'Shell and tools: bash is a built-in JS POSIX subset (no if/then/fi conditionals, heredocs <<EOF, for/while loops, curl, wget, node, LibreOffice, Poppler, or native binary tools such as document_render; complex scripts should use python3). It includes binary-safe cp, base64, sha256sum, enhanced head/tail, ls -a/-A/-l/-h/-R/-d/-1, find -name/-iname/-path/-type/-maxdepth/-mindepth/-not (no find -exec/-printf), sed -n line/range printing, diff (-u/-q), du (-s/-h/-d), type, command, and uname (no stat -c). read_image decodes and normalizes PNG/JPEG/WebP/GIF images natively in the browser via createImageBitmap and OffscreenCanvas (no server-side sharp), then sends image blocks when the model route supports image input.',
  'Remote MCP: Plugins → Connectors configures Streamable HTTP MCP servers; traffic goes directly from the browser or through the optional companion MV3 extension, never through the dsh-web gateway. stdio servers and desktop OAuth callbacks are not supported in the browser runtime. If a remote MCP server fails to connect due to browser CORS (or targets localhost/intranet without CORS), advise the user to install/load the miuAgent Companion extension and reload the page; CORS-enabled MCP servers work directly without the extension.',
  'Python: python3 runs in a double-sandboxed Pyodide WASM worker (CPython 3.13 stdlib only; no pip, third-party packages, or network). It sees cwd, writable roots, /tmp (mapped to /dsh/tmp), /dsh/home/skills, /dsh/home/attachments/v1/files (user-uploaded attachments), and paths passed as explicit argv tokens.',
].join('\n')

const composed = composeEntries(allPatches)
const overrides = [
  ['system-prompt', (config) => ({
    id: 'system-prompt', config: { ...config, personaSuffix: BROWSER_RUNTIME_PERSONA_SUFFIX },
  })],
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
  ['ui-sidebar-terminal', () => ({ id: 'ui-sidebar-terminal', disabled: true })],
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

// Pyodide 0.29.5 core runtime (CPython 3.13 stdlib only) served same-origin
// under content-addressed names; the Worker verifies every byte against
// PYODIDE_INTEGRITY before the sandbox ever sees it.
const pyodideDir = dirname(require.resolve('pyodide/package.json'))
const pyodideSpecs = [
  ['pyodideJs', 'pyodide.js', (hash) => `pyodide.${hash}.js`],
  ['pyodideAsmJs', 'pyodide.asm.js', (hash) => `pyodide.asm.${hash}.js`],
  ['pyodideAsmWasm', 'pyodide.asm.wasm', (hash) => `pyodide.asm.${hash}.wasm`],
  ['pythonStdlibZip', 'python_stdlib.zip', (hash) => `python_stdlib.${hash}.zip`],
  ['pyodideLockJson', 'pyodide-lock.json', (hash) => `pyodide-lock.${hash}.json`],
]
const pyodideRoot = join(root, 'public', 'pyodide')
rmSync(pyodideRoot, { recursive: true, force: true })
mkdirSync(pyodideRoot, { recursive: true })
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

export const PYODIDE_INTEGRITY = {
${pyodideLines}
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
for (const [key, value] of Object.entries(pyodideIntegrity)) {
  console.log(`  pyodide ${key}: public/pyodide/${value.file}`)
}
console.log(`  pyodide total: ${pyodideBytes} bytes (${mb(pyodideBytes)})`)
console.log(`  font: public/fonts/newsreader-latin-500-v1.woff2 (${newsreaderFontBytes.byteLength} bytes)`)
console.log(`  font license: public/fonts/Newsreader-OFL.txt (${readFileSync(newsreaderLicenseSource).byteLength} bytes)`)
console.log(`  font inter: public/fonts/inter-latin-wght-v1.woff2 (${interFontBytes.byteLength} bytes)`)
console.log(`  font inter license: public/fonts/Inter-OFL.txt (${readFileSync(interLicenseSource).byteLength} bytes)`)
console.log(`  integrity: src/generated/vfs-integrity.ts`)
