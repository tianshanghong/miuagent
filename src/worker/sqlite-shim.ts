/**
 * Minimal browser `node:sqlite` shim for dsh-session-query-sqlite.
 *
 * Only the five surfaces that package uses are implemented:
 *   new DatabaseSync(':memory:'), exec, prepare -> run/get/all (positional ?),
 *   and close. SQLite WASM (with FTS5 + STRICT) is fetched lazily on first use
 * from the same-origin hashed /wasm/ asset; the sqlite-wasm JS glue itself is
 * also code-split and loaded on demand. The module factory returns an
 * __esModule-tagged single-flight Promise until WASM is ready, then the cached
 * module object synchronously. Failed initialization is never cached.
 */
import { WASM_INTEGRITY } from '../generated/vfs-integrity.ts'

export type SqliteInitOptions = {
  wasmBinary: Uint8Array
  locateFile: (path: string) => string
  instantiateWasm: (
    imports: WebAssembly.Imports,
    success: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void,
  ) => object
}

type SqliteInit = (options: SqliteInitOptions) => unknown | Promise<unknown>

export interface SqliteModuleFactoryOptions {
  readonly origin: string
  readonly fetchImpl?: typeof fetch
  readonly initSqlite?: SqliteInit
}

interface SqliteStatementLike {
  bind(params: unknown[]): unknown
  step(): boolean
  get(ndx: Record<string, never>): Record<string, unknown>
  reset(clearBindings?: boolean): unknown
  finalize(): unknown
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike
  exec(sql: string): unknown
  changes(): number | bigint
  close(): void
  pointer?: unknown
  selectValue?: (sql: string) => unknown
}

interface Sqlite3Like {
  oo1: { DB: new (location: string) => SqliteDatabaseLike }
  capi?: { sqlite3_last_insert_rowid?: (db: unknown) => number | bigint }
}

export interface StatementResult {
  readonly changes: number
  readonly lastInsertRowid: number | bigint
}

export interface NodeSqliteModule {
  readonly DatabaseSync: new (location: string) => DatabaseSync
  readonly __esModule: true
  readonly default: { readonly DatabaseSync: new (location: string) => DatabaseSync }
}

const defaultInitSqlite: SqliteInit = async (options) => {
  // Keep the sqlite-wasm JS glue out of the Worker first-load bundle; this
  // dynamic import only runs on the first node:sqlite use (first search).
  const module = await import('@sqlite.org/sqlite-wasm')
  const init = module.default as unknown as (moduleArg: SqliteInitOptions) => Promise<unknown>
  return await init(options)
}

/** Minimal Node `StatementSync` wrapper over one sqlite-wasm prepared statement. */
export class StatementSync {
  private finalized = false

  constructor(private readonly database: DatabaseSync, private readonly statement: SqliteStatementLike) {}

  private assertUsable(): void {
    this.database.assertOpen()
    if (this.finalized) throw new Error('node:sqlite browser shim: statement is finalized')
  }

  private bind(params: unknown[]): void {
    if (params.length === 0) return
    // Node accepts undefined bindings as SQL NULL; normalize explicitly.
    this.statement.bind(params.map(value => value === undefined ? null : value))
  }

  private resetSafely(): void {
    try {
      this.statement.reset(true)
    } catch {
      // Preserve the original step/bind error; reset is best-effort cleanup.
    }
  }

  run(...params: unknown[]): StatementResult {
    this.assertUsable()
    try {
      this.bind(params)
      this.statement.step()
      const changes = this.database.changes()
      const lastInsertRowid = this.database.lastInsertRowid()
      return { changes, lastInsertRowid }
    } finally {
      this.resetSafely()
    }
  }

  get(...params: unknown[]): Record<string, unknown> | undefined {
    this.assertUsable()
    try {
      this.bind(params)
      if (!this.statement.step()) return undefined
      return this.statement.get({})
    } finally {
      this.resetSafely()
    }
  }

  all(...params: unknown[]): Array<Record<string, unknown>> {
    this.assertUsable()
    const rows: Array<Record<string, unknown>> = []
    try {
      this.bind(params)
      while (this.statement.step()) rows.push(this.statement.get({}))
      return rows
    } finally {
      this.resetSafely()
    }
  }

  /** Finalize the underlying WASM statement; called by DatabaseSync.close(). */
  finalize(): void {
    if (this.finalized) return
    this.finalized = true
    try {
      this.statement.finalize()
    } catch {
      // Closing a broken/closed database still releases whatever WASM owns.
    }
  }
}

/** Minimal Node `DatabaseSync` implementation over a :memory: sqlite-wasm handle. */
export class DatabaseSync {
  private readonly sqlite: Sqlite3Like
  private readonly database: SqliteDatabaseLike
  private readonly statements = new Set<StatementSync>()
  private closed = false

  constructor(location: string, sqlite3?: Sqlite3Like) {
    if (location !== ':memory:') {
      throw new Error('node:sqlite browser shim supports only :memory: databases')
    }
    if (sqlite3 === undefined) {
      throw new Error('node:sqlite browser shim is not initialized; obtain DatabaseSync via createSqliteModuleFactory()')
    }
    this.sqlite = sqlite3
    this.database = new sqlite3.oo1.DB(':memory:')
  }

  assertOpen(): void {
    if (this.closed) throw new Error('node:sqlite browser shim: database is closed')
  }

  exec(sql: string): void {
    this.assertOpen()
    this.database.exec(sql)
  }

  prepare(sql: string): StatementSync {
    this.assertOpen()
    const statement = new StatementSync(this, this.database.prepare(sql))
    this.statements.add(statement)
    return statement
  }

  changes(): number {
    const value = this.database.changes()
    return typeof value === 'bigint' ? Number(value) : value
  }

  lastInsertRowid(): number | bigint {
    let value: unknown
    try {
      value = this.sqlite.capi?.sqlite3_last_insert_rowid?.(this.database.pointer)
    } catch {
      value = undefined
    }
    if (value === undefined) {
      try {
        value = this.database.selectValue?.('SELECT last_insert_rowid()')
      } catch {
        value = 0
      }
    }
    if (typeof value === 'bigint') {
      return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(value)
        : value
    }
    return typeof value === 'number' ? value : Number(value ?? 0)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const statement of [...this.statements]) statement.finalize()
    this.statements.clear()
    this.database.close()
  }
}

function createModule(sqlite3: Sqlite3Like): NodeSqliteModule {
  class BoundDatabaseSync extends DatabaseSync {
    constructor(location: string) {
      super(location, sqlite3)
    }
  }
  return {
    DatabaseSync: BoundDatabaseSync,
    __esModule: true,
    default: { DatabaseSync: BoundDatabaseSync },
  }
}

/**
 * Build the lazy `node:sqlite` module factory. Nothing is fetched until the
 * first call; concurrent calls share one __esModule-tagged Promise; failures
 * clear the in-flight state so a later call can retry.
 */
export function createSqliteModuleFactory(options: SqliteModuleFactoryOptions): () => unknown {
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const initSqlite = options.initSqlite ?? defaultInitSqlite
  const wasmUrl = `${options.origin.replace(/\/+$/, '')}/wasm/${WASM_INTEGRITY.sqliteFile}`
  let resolved: NodeSqliteModule | undefined
  let inflight: Promise<NodeSqliteModule> | undefined

  const load = async (): Promise<NodeSqliteModule> => {
    let response: Response
    try {
      response = await fetchImpl(wasmUrl, { method: 'GET', credentials: 'same-origin' })
    } catch (error) {
      throw new Error(`node:sqlite browser shim: failed to fetch sqlite3.wasm: ${String(error)}`, { cause: error })
    }
    if (!response.ok) {
      throw new Error(`node:sqlite browser shim: failed to fetch sqlite3.wasm (HTTP ${response.status})`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const sqlite3 = await initSqlite({
      wasmBinary: bytes,
      locateFile: (path: string) => {
        throw new Error(`node:sqlite browser shim: secondary sqlite3.wasm fetch is forbidden (${path})`)
      },
      instantiateWasm(imports, success) {
        // Synchronous compile + instantiate inside the Promise executor. Fake
        // injected initializers never call this (so unit tests can use stub
        // bytes), while real invalid wasm fails into a clean rejection instead
        // of hanging Emscripten's async instantiation path.
        const module = new WebAssembly.Module(bytes as BufferSource)
        const instance = new WebAssembly.Instance(module, imports)
        success(instance, module)
        return {}
      },
    }) as Sqlite3Like
    return createModule(sqlite3)
  }

  return () => {
    if (resolved !== undefined) return resolved
    if (inflight === undefined) {
      const pending = Promise.resolve()
        .then(load)
        .then((module) => {
          resolved = module
          inflight = undefined
          return module
        }, (error: unknown) => {
          inflight = undefined
          throw error
        })
      // __dsh$ns() returns __esModule modules verbatim; the Promise itself must
      // therefore carry the marker so __dsh$dynImport awaits it instead of wrapping it.
      Object.defineProperty(pending, '__esModule', { value: true })
      inflight = pending
    }
    return inflight
  }
}
