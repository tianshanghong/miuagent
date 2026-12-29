import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { credentialRef, parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import { Service } from '@deepseek-ai/cordis'

const BRIDGE = Symbol.for('dsh-web.oauth-host-bridge')

function cloneRecord(record) {
  if (record === undefined) return undefined
  if (record.kind === 'grant') return { kind: 'grant', payload: JSON.parse(JSON.stringify(record.payload)) }
  return {
    kind: 'api-key',
    ...(record.key === undefined ? {} : { key: record.key }),
    ...(record.env === undefined ? {} : { env: { ...record.env } }),
  }
}

function assertJsonValue(value, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return
    throw new TypeError('non-finite number')
  }
  if (typeof value !== 'object') throw new TypeError('non-JSON value')
  if (seen.has(value)) throw new TypeError('cyclic value')
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('non-JSON value')
  }
  seen.add(value)
  for (const nested of Object.values(value)) assertJsonValue(nested, seen)
  seen.delete(value)
}

function normalizeRecord(key, next) {
  if (next === null || typeof next !== 'object' || Array.isArray(next)) {
    throw new TypeError(`Invalid credential record for "${key}"`)
  }
  if (next.kind === 'grant') {
    for (const field of Object.keys(next)) {
      if (field !== 'kind' && field !== 'payload') {
        throw new TypeError(`Invalid credential record for "${key}": unknown grant field`)
      }
    }
    if (!('payload' in next) || next.payload === undefined) {
      throw new TypeError(`Invalid credential record for "${key}": grant requires payload`)
    }
    try {
      assertJsonValue(next.payload, new Set())
      const cloned = JSON.parse(JSON.stringify(next))
      if (cloned === null || typeof cloned !== 'object' || !('payload' in cloned)) throw new TypeError('invalid JSON')
      return { kind: 'grant', payload: cloned.payload }
    } catch {
      throw new TypeError(`Invalid credential record for "${key}": grant payload is not finite JSON`)
    }
  }
  if (next.kind === 'api-key') {
    for (const field of Object.keys(next)) {
      if (field !== 'kind' && field !== 'key' && field !== 'env') {
        throw new TypeError(`Invalid credential record for "${key}": unknown api-key field`)
      }
    }
    const normalized = { kind: 'api-key' }
    if (next.key !== undefined) {
      if (typeof next.key !== 'string' || next.key.length === 0) {
        throw new TypeError(`Invalid credential record for "${key}": api-key key must be a non-empty string`)
      }
      normalized.key = next.key
    }
    if (next.env !== undefined) {
      if (next.env === null || typeof next.env !== 'object' || Array.isArray(next.env)) {
        throw new TypeError(`Invalid credential record for "${key}": api-key env must be a mapping`)
      }
      const env = {}
      for (const [name, value] of Object.entries(next.env)) {
        if (typeof value !== 'string' || value.length === 0) {
          throw new TypeError(`Invalid credential record for "${key}": api-key env values must be non-empty strings`)
        }
        try { credentialRef(name) } catch {
          throw new TypeError(`Invalid credential record for "${key}": api-key env name is invalid`)
        }
        env[name] = value
      }
      normalized.env = env
    }
    return normalized
  }
  throw new TypeError(`Invalid credential record for "${key}": unknown kind`)
}

export default class BrowserCredentialProvider extends LocalCredentialProvider {
  static Config = LocalCredentialProvider.Config

  recordOps = Promise.resolve()
  recordsClosed = false
  localRecords = new Map()

  async* [Service.init]() {
    yield async () => {
      this.recordsClosed = true
      await this.recordOps
    }
    yield* super[Service.init]()
  }

  bridge() {
    const candidate = globalThis[BRIDGE]
    return candidate !== null && typeof candidate === 'object' ? candidate : undefined
  }

  async rawRead(key) {
    const bridge = this.bridge()
    if (bridge !== undefined && typeof bridge.readRecord === 'function') return await bridge.readRecord(key)
    return this.localRecords.get(key)
  }

  async rawList() {
    const bridge = this.bridge()
    if (bridge !== undefined && typeof bridge.listRecords === 'function') return await bridge.listRecords()
    return [...this.localRecords.entries()].map(([key, record]) => ({ key, record }))
  }

  async rawSet(key, record) {
    const bridge = this.bridge()
    if (bridge !== undefined && typeof bridge.setRecord === 'function') {
      await bridge.setRecord(key, record)
      return
    }
    this.localRecords.set(key, cloneRecord(record))
  }

  async rawDelete(key) {
    const bridge = this.bridge()
    if (bridge !== undefined && typeof bridge.deleteRecord === 'function') {
      await bridge.deleteRecord(key)
      return
    }
    this.localRecords.delete(key)
  }

  enqueueRecordOp(operation) {
    const task = this.recordOps.then(operation)
    this.recordOps = task.then(() => undefined, () => undefined)
    return task
  }

  async readRecord(key) {
    const parsed = parseCredentialKey(key)
    const record = await this.rawRead(parsed)
    return record === undefined ? undefined : cloneRecord(record)
  }

  async describeRecord(key) {
    const parsed = parseCredentialKey(key)
    const record = await this.rawRead(parsed)
    if (record === undefined) return { configured: false, writable: true }
    return { configured: true, kind: record.kind, writable: true }
  }

  async listRecords() {
    const entries = await this.rawList()
    return entries.map(entry => ({ key: parseCredentialKey(entry.key), kind: entry.record.kind }))
  }

  async modifyRecord(key, mutate) {
    const parsed = parseCredentialKey(key)
    if (this.recordsClosed) throw new Error(`credentials provider is disposed: cannot modify "${parsed}"`)
    return this.enqueueRecordOp(async () => {
      if (this.recordsClosed) throw new Error(`credentials provider was disposed before the queued "${parsed}" modify ran`)
      const currentRaw = await this.rawRead(parsed)
      const current = currentRaw === undefined ? undefined : cloneRecord(currentRaw)
      const next = await mutate(current)
      if (next === undefined) return current
      const normalized = normalizeRecord(parsed, next)
      await this.rawSet(parsed, normalized)
      this.notifyRecordUpdated(parsed)
      return cloneRecord(normalized)
    })
  }

  async deleteRecord(key) {
    const parsed = parseCredentialKey(key)
    if (this.recordsClosed) throw new Error(`credentials provider is disposed: cannot delete "${parsed}"`)
    await this.enqueueRecordOp(async () => {
      if (this.recordsClosed) throw new Error(`credentials provider was disposed before the queued "${parsed}" delete ran`)
      const current = await this.rawRead(parsed)
      if (current === undefined) return
      await this.rawDelete(parsed)
      this.notifyRecordUpdated(parsed)
    })
  }
}
