/**
 * Browser Host Worker static module table: the runtime's Node builtins with
 * `os.homedir` redirected to the VFS workspace so the native directory picker
 * opens at /dsh/workspace instead of the internal /dsh/home state tree.
 */
import { createNodeBuiltins, REPLACED_PREFIXES } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtins.ts'
import * as upstreamFs from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/fs.ts'
import * as upstreamFsPromises from '@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/fs/promises.ts'
import { sharp } from './sharp-shim.ts'

export { REPLACED_PREFIXES }
export const BROWSER_HOME = '/dsh/workspace'
export const BROWSER_DSH_HOME = '/dsh/home'
export const BROWSER_DSH_AGENTS_HOME = '/dsh/home/.agents'

export type ModuleFactory = () => unknown

/** Override both the named `homedir` export and `default.homedir`, keeping every other export. */
export function withBrowserHome(osModule: unknown): Record<string, unknown> {
  const base = osModule as Record<string, unknown>
  const homedir = (): string => BROWSER_HOME
  const baseDefault = base.default !== null && typeof base.default === 'object'
    ? base.default as Record<string, unknown>
    : {}
  return { ...base, homedir, default: { ...baseDefault, homedir } }
}

/** Translate Node numeric open(2) flags into the string mode the VFS accepts. */
export function normalizeFsOpenFlags(flags: string | number | undefined): string | undefined {
  if (typeof flags !== 'number') return flags
  const O_WRONLY = 1
  const O_RDWR = 2
  const O_CREAT = 64
  const O_EXCL = 128
  const O_TRUNC = 512
  const O_APPEND = 1024
  const access = flags & 3
  const create = (flags & O_CREAT) !== 0
  const exclusive = (flags & O_EXCL) !== 0
  const truncate = (flags & O_TRUNC) !== 0
  const append = (flags & O_APPEND) !== 0
  if (create && exclusive) return access === O_RDWR ? 'wx+' : 'wx'
  if (append) return access === O_RDWR ? 'a+' : 'a'
  if (truncate) return access === O_RDWR ? 'w+' : 'w'
  if (create) return access === O_RDWR ? 'w+' : access === O_WRONLY ? 'w' : 'r+'
  return access === O_RDWR ? 'r+' : access === O_WRONLY ? 'w' : 'r'
}

function withNumericFsFlags(): { fs: Record<string, unknown>; fsPromises: Record<string, unknown> } {
  const constants = { ...upstreamFs.constants, O_EXCL: 128 }
  const promisesOpen = (path: Parameters<typeof upstreamFsPromises.open>[0], flags?: string | number, mode?: number) =>
    upstreamFsPromises.open(path, normalizeFsOpenFlags(flags), mode)
  const openSync = (path: Parameters<typeof upstreamFs.openSync>[0], flags?: string | number, mode?: number) =>
    upstreamFs.openSync(path, normalizeFsOpenFlags(flags), mode)
  const promises = { ...upstreamFsPromises.default, open: promisesOpen, constants }
  const fsPromises: Record<string, unknown> = {
    ...upstreamFsPromises,
    open: promisesOpen,
    constants,
    default: promises,
  }
  const fs: Record<string, unknown> = {
    ...upstreamFs,
    constants,
    openSync,
    promises,
    default: {
      ...(upstreamFs.default as Record<string, unknown>),
      constants,
      openSync,
      promises,
    },
  }
  return { fs, fsPromises }
}

export interface BrowserStaticModuleOptions {
  /** Lazy node:sqlite factory; omitted keeps the runtime's placeholder builtin. */
  readonly sqliteFactory?: ModuleFactory
  /** Python-aware node:child_process factory; omitted keeps the runtime's default. */
  readonly childProcessFactory?: ModuleFactory
  /** Additional Host static module factories, such as lazily loaded terminal packages. */
  readonly extraModules?: Readonly<Record<string, ModuleFactory>>
}

/** Build the Host Worker's static module table with the browser workspace home override. */
export function createBrowserStaticModules(options: BrowserStaticModuleOptions = {}): Record<string, ModuleFactory> {
  const table = createNodeBuiltins() as unknown as Record<string, ModuleFactory>
  const wrap = (factory: ModuleFactory | undefined): ModuleFactory => {
    if (factory === undefined) throw new Error('webworker runtime is missing its node:os builtin factory')
    return () => withBrowserHome(factory())
  }
  table.os = wrap(table.os)
  table['node:os'] = wrap(table['node:os'])
  if (options.sqliteFactory !== undefined) {
    table.sqlite = options.sqliteFactory
    table['node:sqlite'] = options.sqliteFactory
  }
  if (options.childProcessFactory !== undefined) {
    table.child_process = options.childProcessFactory
    table['node:child_process'] = options.childProcessFactory
  }
  // dsh-attachment-local calls require('sharp')(...) directly; expose a
  // callable CommonJS/ESM-compatible minimal raster shim.
  const sharpModule = Object.assign(sharp, { default: sharp, __esModule: true as const })
  const sharpFactory: ModuleFactory = () => sharpModule
  table.sharp = sharpFactory
  table['node:sharp'] = sharpFactory
  // dsh-attachment-local opens staging files with numeric O_CREAT|O_EXCL|O_WRONLY
  // flags and fsyncs directories; the upstream VFS fs constants omit O_EXCL and
  // its open parser expects string flags, so wrap both fs entry points.
  const { fs: browserFs, fsPromises: browserFsPromises } = withNumericFsFlags()
  const fsFactory: ModuleFactory = () => browserFs
  const fsPromisesFactory: ModuleFactory = () => browserFsPromises
  table.fs = fsFactory
  table['node:fs'] = fsFactory
  table['fs/promises'] = fsPromisesFactory
  table['node:fs/promises'] = fsPromisesFactory
  for (const [id, factory] of Object.entries(options.extraModules ?? {})) {
    table[id] = factory
  }
  return table
}
