import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { WASM_INTEGRITY } from '../src/generated/vfs-integrity.ts'
import { createSqliteModuleFactory } from '../src/worker/sqlite-shim.ts'
import { installBase64UrlSupport } from '../src/worker/buffer-base64url.ts'
import { Buffer } from 'buffer'
import {
  SESSION_QUERY_SQLITE_APPLICATION_ID,
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
} from '@deepseek-ai/dsh-session-query-sqlite/src/schema.ts'

const ORIGIN = 'https://app.example'

function wasmBytes(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(resolve(process.cwd(), 'public', 'wasm', WASM_INTEGRITY.sqliteFile)))
}

interface ShimModule {
  DatabaseSync: new (location: string) => ShimDatabase
  __esModule: true
  default: { DatabaseSync: new (location: string) => ShimDatabase }
}

interface ShimStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Array<Record<string, unknown>>
}

interface ShimDatabase {
  exec(sql: string): void
  prepare(sql: string): ShimStatement
  close(): void
}

const ns = (module: unknown): unknown =>
  module !== null && typeof module === 'object' && (module as { __esModule?: unknown }).__esModule === true
    ? module
    : Object.assign({}, module as object, { default: module })

const dynImport = (factory: () => unknown): Promise<unknown> =>
  Promise.resolve().then(() => ns(factory()))

describe('sqlite-shim minimal Node interface', () => {
  let DatabaseSync: ShimModule['DatabaseSync']

  beforeAll(async () => {
    const fetchImpl = vi.fn(async () => new Response(wasmBytes(), {
      status: 200, headers: { 'content-type': 'application/wasm' },
    }))
    const factory = createSqliteModuleFactory({ origin: ORIGIN, fetchImpl: fetchImpl as unknown as typeof fetch })
    const module = await factory() as ShimModule
    DatabaseSync = module.DatabaseSync
  })

  it('supports STRICT tables, insert/query, parameter reuse, and undefined-to-NULL normalization', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT) STRICT')
    const insert = db.prepare('INSERT INTO items (name, note) VALUES (?, ?)')
    const first = insert.run('alpha', undefined)
    expect(first.changes).toBe(1)
    expect(Number(first.lastInsertRowid)).toBe(1)
    const second = insert.run('beta', 'note')
    expect(second.changes).toBe(1)
    expect(Number(second.lastInsertRowid)).toBe(2)

    const byId = db.prepare('SELECT id, name, note FROM items WHERE id >= ? ORDER BY id')
    expect(byId.all(1)).toEqual([
      { id: 1, name: 'alpha', note: null },
      { id: 2, name: 'beta', note: 'note' },
    ])
    expect(byId.all(2)).toEqual([{ id: 2, name: 'beta', note: 'note' }])

    const single = db.prepare('SELECT name FROM items WHERE id = ?')
    expect(single.get(1)).toEqual({ name: 'alpha' })
    expect(single.get(999)).toBeUndefined()
    // Reusing the same prepared statement after get()/all()/run() must not finalize it.
    expect(single.get(2)).toEqual({ name: 'beta' })
    expect(single.all(1)).toEqual([{ name: 'alpha' }])
    expect(single.get(1)).toEqual({ name: 'alpha' })

    const nullValue = db.prepare('SELECT ? AS value').get(undefined)
    expect(nullValue).toEqual({ value: null })
    db.close()
  })

  it('supports FTS5 unicode61 search with highlight(), plus TEMP tables joined with temp.live_docs', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE VIRTUAL TABLE docs USING fts5(body, session_id UNINDEXED, tokenize = 'unicode61')
    `)
    const insert = db.prepare('INSERT INTO docs (body, session_id) VALUES (?, ?)')
    insert.run('The quick brown xylophone jumps', 'session-1')
    insert.run('你好 世界 中文 搜索 测试', 'session-2')
    const search = db.prepare(
      "SELECT session_id, highlight(docs, 0, '[', ']') AS snippet FROM docs WHERE docs MATCH ? ORDER BY session_id",
    )
    expect(search.all('xylophone')).toEqual([{ session_id: 'session-1', snippet: 'The quick brown [xylophone] jumps' }])
    expect(search.all('世界')).toEqual([{ session_id: 'session-2', snippet: '你好 [世界] 中文 搜索 测试' }])
    expect(search.all('xylophone')).toHaveLength(1)

    db.exec(`
      CREATE TEMP TABLE live_sessions (id TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS temp.live_docs USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        tokenize = 'unicode61'
      );
    `)
    db.prepare('INSERT INTO temp.live_sessions (id, version) VALUES (?, ?)').run('live-1', 4)
    const insertLive = db.prepare('INSERT INTO temp.live_docs (text, session_id, seq) VALUES (?, ?, ?)')
    insertLive.run('live xylophone marker', 'live-1', 1)
    insertLive.run('unrelated text', 'live-1', 2)
    const liveSearch = db.prepare(`
      SELECT ls.id AS session_id, ld.seq AS seq, highlight(live_docs, 0, '[', ']') AS marked_text
      FROM temp.live_docs AS ld
      JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
      WHERE live_docs MATCH ?
      ORDER BY ld.seq
    `)
    expect(liveSearch.all('xylophone')).toEqual([
      { session_id: 'live-1', seq: 1, marked_text: 'live [xylophone] marker' },
    ])
    db.close()
  })

  it('returns exact PRAGMA column names and accepts WAL mode on :memory:', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`PRAGMA application_id = ${SESSION_QUERY_SQLITE_APPLICATION_ID}`)
    db.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_SCHEMA_VERSION}`)
    expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: SESSION_QUERY_SQLITE_APPLICATION_ID })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SESSION_QUERY_SQLITE_SCHEMA_VERSION })
    expect(db.prepare('PRAGMA journal_mode = WAL').get()).toEqual({ journal_mode: 'memory' })
    db.close()
  })

  it('supports BEGIN IMMEDIATE / COMMIT / ROLLBACK', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE tx (value TEXT) STRICT')
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO tx (value) VALUES (?)').run('rolled-back')
    db.exec('ROLLBACK')
    expect(db.prepare('SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 })
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO tx (value) VALUES (?)').run('committed')
    db.exec('COMMIT')
    expect(db.prepare('SELECT value FROM tx').all()).toEqual([{ value: 'committed' }])
    db.close()
  })

  it('rejects non-:memory: databases explicitly', () => {
    expect(() => new DatabaseSync('/tmp/not-allowed.db')).toThrow('node:sqlite browser shim supports only :memory: databases')
    expect(() => new DatabaseSync('file::memory:')).toThrow('node:sqlite browser shim supports only :memory: databases')
  })

  it('closes idempotently, rejects operations after close, and finalizes tracked statements', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE closed_test (value TEXT) STRICT')
    const statement = db.prepare('SELECT value FROM closed_test')
    expect(statement.all()).toEqual([])
    db.close()
    expect(() => { db.close() }).not.toThrow()
    expect(() => { db.exec('SELECT 1') }).toThrow()
    expect(() => db.prepare('SELECT 1')).toThrow()
    expect(() => statement.all()).toThrow()
    expect(() => statement.run()).toThrow()
    expect(() => statement.get()).toThrow()
  })
})

describe('sqlite-shim lazy single-flight module factory', () => {
  const fakeSqlite = { fake: true }

  it('fetches nothing at construction and resolves one single-flight __esModule-tagged Promise through __dsh$dynImport', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
    const initSqlite = vi.fn(async (moduleArg: { wasmBinary?: Uint8Array }) => {
      expect(moduleArg.wasmBinary).toBeInstanceOf(Uint8Array)
      return fakeSqlite
    })
    const factory = createSqliteModuleFactory({
      origin: ORIGIN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initSqlite,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(0)
    expect(initSqlite).toHaveBeenCalledTimes(0)

    const pendingA = factory()
    const pendingB = factory()
    expect(pendingA).toBeInstanceOf(Promise)
    expect(pendingB).toBe(pendingA)
    expect((pendingA as { __esModule?: unknown }).__esModule).toBe(true)
    expect(ns(pendingA)).toBe(pendingA)

    const [first, second] = await Promise.all([
      dynImport(factory),
      dynImport(factory),
    ]) as [ShimModule, ShimModule]
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${ORIGIN}/wasm/${WASM_INTEGRITY.sqliteFile}`)
    expect(initSqlite).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    expect(first.__esModule).toBe(true)
    expect(typeof first.DatabaseSync).toBe('function')
    expect(first.default.DatabaseSync).toBe(first.DatabaseSync)

    // Once resolved, the factory returns the cached module synchronously.
    const cached = factory()
    expect(cached).toBe(first)
    expect(cached).not.toBeInstanceOf(Promise)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failed initialization and retries on the next call', async () => {
    let attempts = 0
    const fetchImpl = vi.fn(async () => {
      attempts++
      if (attempts === 1) throw new Error('network down')
      return new Response(new Uint8Array([9, 8, 7]), { status: 200 })
    })
    const initSqlite = vi.fn(async () => fakeSqlite)
    const factory = createSqliteModuleFactory({
      origin: ORIGIN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initSqlite,
    })
    await expect(factory() as Promise<unknown>).rejects.toThrow(/network down|sqlite3\.wasm/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const retried = await factory() as ShimModule
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(initSqlite).toHaveBeenCalledTimes(1)
    expect(typeof retried.DatabaseSync).toBe('function')
    expect(factory()).toBe(retried)
  })

  it('rejects non-2xx wasm responses and retries rather than caching failure', async () => {
    let attempts = 0
    const fetchImpl = vi.fn(async () => {
      attempts++
      return attempts === 1
        ? new Response('missing', { status: 404 })
        : new Response(new Uint8Array([4, 5, 6]), { status: 200 })
    })
    const factory = createSqliteModuleFactory({
      origin: ORIGIN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initSqlite: async () => fakeSqlite,
    })
    await expect(factory() as Promise<unknown>).rejects.toThrow(/404/)
    const ok = await factory() as ShimModule
    expect(typeof ok.DatabaseSync).toBe('function')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('worker buffer base64url support', () => {
  it('encodes and decodes base64url used by session-search cursors', () => {
    installBase64UrlSupport()
    const raw = Buffer.from('{"offset":12,"scope":"sessions"}', 'utf8')
    const encoded = raw.toString('base64url')
    expect(encoded).not.toMatch(/[+/=]/)
    expect(encoded).toBe(raw.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, ''))
    expect(raw.toString('BASE64URL' as BufferEncoding)).toBe(encoded)
    expect(Buffer.from(encoded, 'base64url').toString('utf8')).toBe('{"offset":12,"scope":"sessions"}')
    expect((Buffer.from as unknown as (value: string, encoding: string) => Buffer)(encoded, 'BASE64URL').toString('utf8'))
      .toBe('{"offset":12,"scope":"sessions"}')
  })
})

describe('sqlite-shim full dsh-session-query-sqlite schema flow', () => {
  it('runs the real upstream persistent + temp schema, writes, and FTS5 highlight search', async () => {
    const fetchImpl = vi.fn(async () => new Response(wasmBytes(), {
      status: 200, headers: { 'content-type': 'application/wasm' },
    }))
    const factory = createSqliteModuleFactory({ origin: ORIGIN, fetchImpl: fetchImpl as unknown as typeof fetch })
    const { DatabaseSync } = await factory() as ShimModule
    const db = new DatabaseSync(':memory:')
    expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: 0 })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    db.exec(`PRAGMA application_id = ${SESSION_QUERY_SQLITE_APPLICATION_ID}`)
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        global_generation INTEGER NOT NULL
      ) STRICT
    `)
    db.exec('INSERT OR IGNORE INTO search_state (singleton, global_generation) VALUES (1, 0)')
    db.exec(`
      CREATE TABLE IF NOT EXISTS persisted_sessions (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        cwd TEXT,
        parent_session TEXT,
        seed_length INTEGER,
        delegation_depth INTEGER,
        agent_preset TEXT,
        revision TEXT NOT NULL,
        generation INTEGER NOT NULL
      ) STRICT
    `)
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS persisted_docs USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        type UNINDEXED,
        time UNINDEXED,
        surface UNINDEXED,
        codepoint_length UNINDEXED,
        tokenize = 'unicode61'
      )
    `)
    db.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_SCHEMA_VERSION}`)
    db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS live_sessions (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        cwd TEXT,
        parent_session TEXT,
        seed_length INTEGER,
        delegation_depth INTEGER,
        agent_preset TEXT,
        fingerprint TEXT NOT NULL,
        persisted INTEGER NOT NULL CHECK (persisted IN (0, 1)),
        generation INTEGER NOT NULL
      ) STRICT
    `)
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS temp.live_docs USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        type UNINDEXED,
        time UNINDEXED,
        surface UNINDEXED,
        codepoint_length UNINDEXED,
        tokenize = 'unicode61'
      )
    `)

    db.exec('BEGIN IMMEDIATE')
    db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(7)
    db.prepare(`
      INSERT INTO persisted_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, revision, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('session-old', 4, 1000, '/dsh/workspace', null, null, 0, 'standard', 'rev-1', 7)
    const insertPersisted = db.prepare(`
      INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    insertPersisted.run('persisted xylophone marker', 'session-old', 1, 'user', 1000, 'chat', 26)
    insertPersisted.run('second persisted row', 'session-old', 2, 'assistant', 1001, 'chat', 20)
    db.exec('COMMIT')
    expect(db.prepare('SELECT global_generation FROM search_state WHERE singleton = 1').get()).toEqual({ global_generation: 7 })

    // Live session overlays temp.live_docs; UNION query mirrors the real engine.
    db.prepare(`
      INSERT INTO temp.live_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, fingerprint, persisted, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('session-live', 4, 2000, '/dsh/workspace', null, null, 0, 'standard', 'fp-1', 0, 7)
    const insertLive = db.prepare(`
      INSERT INTO temp.live_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    insertLive.run('live xylophone marker', 'session-live', 1, 'user', 2000, 'chat', 21)
    insertLive.run('普通中文 世界 内容', 'session-live', 2, 'assistant', 2001, 'chat', 10)

    const candidates = db.prepare(`
      SELECT * FROM (
        SELECT
          pd.session_id AS session_id,
          ps.version AS version,
          ps.created_at AS created_at,
          ps.cwd AS cwd,
          ps.parent_session AS parent_session,
          ps.seed_length AS seed_length,
          ps.delegation_depth AS delegation_depth,
          ps.agent_preset AS agent_preset,
          0 AS live,
          1 AS persisted,
          CAST(pd.seq AS INTEGER) AS seq,
          pd.type AS type,
          CAST(pd.time AS INTEGER) AS time,
          pd.surface AS surface,
          highlight(persisted_docs, 0, ?, ?) AS marked_text,
          CAST(pd.codepoint_length AS INTEGER) AS document_length
        FROM persisted_docs AS pd
        JOIN persisted_sessions AS ps ON ps.id = pd.session_id
        WHERE persisted_docs MATCH ?
          AND ? = 1
          AND NOT EXISTS (SELECT 1 FROM temp.live_sessions AS ls WHERE ls.id = pd.session_id)
        UNION ALL
        SELECT
          ld.session_id AS session_id,
          ls.version AS version,
          ls.created_at AS created_at,
          ls.cwd AS cwd,
          ls.parent_session AS parent_session,
          ls.seed_length AS seed_length,
          ls.delegation_depth AS delegation_depth,
          ls.agent_preset AS agent_preset,
          1 AS live,
          CASE WHEN ? = 1 THEN ls.persisted ELSE 0 END AS persisted,
          CAST(ld.seq AS INTEGER) AS seq,
          ld.type AS type,
          CAST(ld.time AS INTEGER) AS time,
          ld.surface AS surface,
          highlight(live_docs, 0, ?, ?) AS marked_text,
          CAST(ld.codepoint_length AS INTEGER) AS document_length
        FROM temp.live_docs AS ld
        JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
        WHERE live_docs MATCH ?
      )
      ORDER BY live DESC, created_at DESC, seq ASC
      LIMIT ?
    `)
    const rows = candidates.all('\uFDD0', '\uFDD1', 'xylophone', 1, 1, '\uFDD0', '\uFDD1', 'xylophone', 20)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      session_id: 'session-live',
      live: 1,
      seq: 1,
      marked_text: 'live \uFDD0xylophone\uFDD1 marker',
    })
    expect(rows[1]).toMatchObject({
      session_id: 'session-old',
      live: 0,
      seq: 1,
      marked_text: 'persisted \uFDD0xylophone\uFDD1 marker',
    })

    // Chinese unicode61 tokenizer path through the same temp.live_docs table.
    const chinese = db.prepare(
      "SELECT highlight(live_docs, 0, '[', ']') AS snippet FROM temp.live_docs WHERE live_docs MATCH ?",
    )
    expect(chinese.all('世界')).toEqual([{ snippet: '普通中文 [世界] 内容' }])
    db.close()
  })
})
