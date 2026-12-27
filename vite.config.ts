import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const stub = resolve(root, 'src/web/node-module-stub.ts')

/** Browser stand-in for Node's module builtin (mirrors dsh-web-frontend's node-module-stub). */
function nodeModuleStub(): Plugin {
  return {
    name: 'dsh-node-module-stub',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'node:module' || id === 'module') return stub
      return undefined
    },
  }
}

/** Map Node's zlib builtin to the fflate-backed browser shim for just-bash gzip commands. */
function nodeZlibShim(): Plugin {
  const shim = resolve(root, 'src/worker/zlib-shim.ts')
  return {
    name: 'dsh-node-zlib-shim',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'node:zlib' || id === 'zlib') return shim
      return undefined
    },
  }
}

/**
 * `@xterm/headless` declares `module: lib/xterm.mjs`, which is absent from the
 * published package (the real ESM build is `lib-headless/xterm-headless.mjs`).
 * Point both lazy xterm imports at their published ESM files explicitly.
 */
function xtermPackageResolve(): Plugin {
  const targets: Record<string, string> = {
    '@xterm/headless': resolve(root, 'node_modules/@xterm/headless/lib-headless/xterm-headless.mjs'),
    '@xterm/addon-serialize': resolve(root, 'node_modules/@xterm/addon-serialize/lib/addon-serialize.mjs'),
  }
  return {
    name: 'dsh-xterm-package-resolve',
    enforce: 'pre',
    resolveId(id) {
      return targets[id]
    },
  }
}

/**
 * Fail the build if any secondary worker chunk imports a worker entry chunk.
 * WebKit does not deduplicate the root worker script URL against static ESM
 * back-imports, re-evaluating the entry module and its top-level side effects.
 */
function assertNoWorkerEntryBackImport(): Plugin {
  return {
    name: 'dsh-assert-no-worker-entry-back-import',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const entryFiles = new Set<string>()
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk' && output.isEntry) entryFiles.add(output.fileName)
      }
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || output.isEntry) continue
        for (const dep of [...output.imports, ...output.dynamicImports]) {
          if (entryFiles.has(dep)) {
            this.error(
              `Worker chunk "${output.fileName}" imports worker entry chunk "${dep}"; `
              + 'WebKit re-evaluates module worker entry scripts on back-imports.',
            )
          }
        }
      }
    },
  }
}

/** Emit the app HTML entry at dist/public/app/index.html instead of its source-relative path. */
function flattenHtmlEntry(): Plugin {
  return {
    name: 'dsh-flatten-html-entry',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type === 'asset' && output.fileName === 'src/web/index.html') {
          output.fileName = 'app/index.html'
        }
      }
    },
  }
}

/**
 * sqlite-wasm's browser bundle carries dead OPFS/worker `new URL(...)`
 * fallbacks that Vite copies into assets/. This deployment instantiates the
 * sanctioned public/wasm/sqlite3.<hash12>.wasm bytes directly (never the
 * library's fallback fetch), so drop those duplicate/unverified build assets.
 */
function pruneSqliteFallbackAssets(): Plugin {
  return {
    name: 'dsh-prune-sqlite-fallback-assets',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        const base = fileName.split('/').pop() ?? fileName
        if (/^sqlite3-[A-Za-z0-9_-]+\.wasm$/u.test(base)
          || /^sqlite3-(?:worker1|opfs-async-proxy)-[A-Za-z0-9_-]+\.js$/u.test(base)) {
          delete bundle[fileName]
        }
      }
    },
  }
}

function xtermChunk(id: string): string | undefined {
  if (id.includes('/node_modules/@xterm/headless/') || id.includes('/node_modules/@xterm/addon-serialize/')) {
    return 'xterm'
  }
  return undefined
}

export default defineConfig({
  root,
  base: '/',
  publicDir: resolve(root, 'public'),
  plugins: [nodeZlibShim(), nodeModuleStub(), flattenHtmlEntry(), pruneSqliteFallbackAssets()],
  define: {
    'process.execArgv': '[]',
    'process.versions.node': '"0.0.0"',
    'process.platform': '"linux"',
    'process.pid': '1',
    'process.env.CORDIS_SHARED': 'undefined',
  },
  worker: {
    format: 'es',
    plugins: () => [nodeZlibShim(), nodeModuleStub(), xtermPackageResolve(), assertNoWorkerEntryBackImport()],
    rollupOptions: {
      output: {
        manualChunks: xtermChunk,
      },
    },
  },
  build: {
    outDir: resolve(root, 'dist/public'),
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      input: resolve(root, 'src/web/index.html'),
      output: {
        manualChunks: xtermChunk,
      },
    },
  },
  server: {
    port: 5173,
  },
})
