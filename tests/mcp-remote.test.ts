import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANON_SENTINEL, VAULT_REF_PREFIX, VAULT_SENTINEL, extractVaultRefSentinels, isDshWebControlFrame,
  parseVaultRefSentinel, substituteVaultRefSentinels, vaultRefSentinel,
} from '../src/shared/protocol.ts'
import { parseMcpConfigFromPatch, McpConfigRegistry } from '../src/worker/mcp-config.ts'
import {
  applyNamedRefsNow, classifyCredentialWritePath, deleteCredentialRecord, extractOAuthOriginsFromRecords,
  getCredentialRecord, getNamedRefEntry, getNamedRefs, getPersistedOAuthOrigins, getVaultSnapshot,
  listCredentialRecords, primeVault, processCredentialWrite, removeNamedRefsNow, sanitizeCredentialsText,
  scrubCredentialsText, setByokApiKey, setCredentialRecord, setNamedRef, type CredentialScrubState,
  type VaultCredentialRecord,
} from '../src/worker/vault.ts'
import { handleMcpBridgeFrame, installFetchInterceptor, isMcpBridgeFrame } from '../src/worker/fetch-interceptor.ts'
import { BROWSER_EXECA_UNAVAILABLE_ERROR, createBrowserStaticModules } from '../src/worker/node-builtins.ts'
import {
  OAUTH_CALLBACK_CHANNEL, installOAuthCallbackBridge, isValidOAuthCallbackPath,
} from '../src/web/oauth-callback-bridge.ts'
import { dispatchWorkerControlFrame } from '../src/worker/control-router.ts'
import {
  McpPageBridge, MCP_BRIDGE_CHANNEL, MCP_BRIDGE_MIN_ORIGIN_STRIP_VERSION, MCP_BRIDGE_READY_TIMEOUT_MS,
  MCP_BRIDGE_SOURCE_EXTENSION, isVersionAtLeast, type McpExtensionBridgeState,
} from '../src/web/mcp-bridge.ts'
import { base64ToBytes, bytesToBase64 } from '../src/shared/base64.ts'
import {
  McpLaunchError, buildMcpBadgeMarkdown, buildMcpStarterPrompt, buildSkillStarterPrompt, deriveMcpServerName,
  normalizeMcpNameKey, normalizeMcpUrl, parseMcpLaunchSpec, validateMcpServerName,
} from '../src/shared/mcp-launch.ts'
import {
  McpRunnerController, buildCorsRequestText, detectCorsRecoveryBrowser,
  type ConnectorAccountsView, type ConnectorsListView, type McpHostBridge, type McpRunnerEnvironment,
  type McpServerDraft, type McpServerStatusView,
} from '../src/web/mcp-runner.ts'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('per-ref vault sentinels and credentials scrubbing', () => {
  it('formats, parses, extracts, and substitutes per-reference sentinels', () => {
    expect(VAULT_REF_PREFIX).toBe('__DSH_VAULT_REF__')
    expect(vaultRefSentinel('MCP_DEMO_TOKEN')).toBe('__DSH_VAULT_REF__MCP_DEMO_TOKEN__')
    expect(parseVaultRefSentinel('__DSH_VAULT_REF__MCP_DEMO_TOKEN__')).toBe('MCP_DEMO_TOKEN')
    expect(parseVaultRefSentinel('__DSH_VAULT_MANAGED__')).toBeUndefined()
    expect(parseVaultRefSentinel('__DSH_VAULT_REF__bad-name__')).toBeUndefined()
    expect(() => vaultRefSentinel('bad name')).toThrow()
    expect(extractVaultRefSentinels('Bearer __DSH_VAULT_REF__A__ and __DSH_VAULT_REF__B__ and __DSH_VAULT_REF__A__'))
      .toEqual(['A', 'B'])
    expect(substituteVaultRefSentinels('Bearer __DSH_VAULT_REF__A__', name => name === 'A' ? 'secret' : undefined))
      .toBe('Bearer secret')
    expect(() => substituteVaultRefSentinels('__DSH_VAULT_REF__MISSING__', () => undefined)).toThrow('not configured')
  })

  it('rewrites named credentials refs to per-ref sentinels, extracts values, and tracks removals', () => {
    const text = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-deep\n  MCP_DEMO_TOKEN: test-key-mcp-1\n  MCP_OTHER: test-key-mcp-2\n'
    const first = sanitizeCredentialsText(text)
    expect(first.changed).toBe(true)
    expect(first.key).toBe('test-key-deep')
    expect(first.refs).toEqual({ MCP_DEMO_TOKEN: 'test-key-mcp-1', MCP_OTHER: 'test-key-mcp-2' })
    expect(first.presentRefs).toEqual(['MCP_DEMO_TOKEN', 'MCP_OTHER'])
    expect(first.text).toContain('DEEPSEEK_API_KEY: "__DSH_VAULT_MANAGED__"')
    expect(first.text).toContain('MCP_DEMO_TOKEN: "__DSH_VAULT_REF__MCP_DEMO_TOKEN__"')
    expect(first.text).toContain('MCP_OTHER: "__DSH_VAULT_REF__MCP_OTHER__"')
    expect(first.text).not.toContain('sk-')
    const second = sanitizeCredentialsText(first.text)
    expect(second.changed).toBe(false)
    expect(second.refs).toEqual({})

    const state = { sawDeepSeek: false, scrubbing: false }
    const live = scrubCredentialsText(first.text, state)
    expect(live.clearRefs).toEqual([])
    const removed = scrubCredentialsText('version: 1\nrefs:\n  MCP_DEMO_TOKEN: "__DSH_VAULT_REF__MCP_DEMO_TOKEN__"\n', state)
    expect(removed.clearRefs).toEqual(['MCP_OTHER'])
  })

  it('pins named vault references to the configured origins captured with the plaintext and clears removed refs', async () => {
    await primeVault()
    applyNamedRefsNow({ MCP_TEST_ORIGIN_TOKEN: 'test-key-first' }, () => ['https://old.example/mcp'])
    expect(await getNamedRefEntry('MCP_TEST_ORIGIN_TOKEN')).toEqual({
      value: 'test-key-first', origins: ['https://old.example'],
    })
    expect((await getNamedRefs()).MCP_TEST_ORIGIN_TOKEN?.origins).toEqual(['https://old.example'])
    // Re-entering the token after a server URL change re-pins it to the new origin.
    applyNamedRefsNow({ MCP_TEST_ORIGIN_TOKEN: 'test-key-first' }, () => ['https://new.example'])
    expect((await getNamedRefEntry('MCP_TEST_ORIGIN_TOKEN'))?.origins).toEqual(['https://new.example'])
    removeNamedRefsNow(['MCP_TEST_ORIGIN_TOKEN'])
    expect(await getNamedRefEntry('MCP_TEST_ORIGIN_TOKEN')).toBeUndefined()
  })
})

describe('vault-backed OAuth credential records', () => {
  it('round-trips records with deep-clone isolation and never touches the credentials file', async () => {
    const key = 'mcp-client/vault-record-test'
    await deleteCredentialRecord(key)
    const grant: VaultCredentialRecord = {
      kind: 'grant',
      payload: {
        version: 1, type: 'mcp-oauth-grant', id: 'grant-1',
        tokens: { access_token: 'access-secret', refresh_token: 'refresh-secret' },
      },
    }
    await setCredentialRecord(key, grant)
    const got = await getCredentialRecord(key)
    expect(got).toEqual(grant)
    const mutableGot = got as { payload: { tokens: { access_token: string } } }
    mutableGot.payload.tokens.access_token = 'mutated'
    expect((await getCredentialRecord(key))).toEqual(grant)

    const listedEntry = (await listCredentialRecords()).find(entry => entry.key === key)
    expect(listedEntry?.record).toEqual(grant)
    ;(listedEntry?.record as { payload: { tokens: { refresh_token: string } } }).payload.tokens.refresh_token = 'mutated'
    expect((await getCredentialRecord(key))).toEqual(grant)

    const snapshot = await getVaultSnapshot()
    ;(snapshot.credentialRecords[key] as { payload: { tokens: { access_token: string } } }).payload.tokens.access_token = 'mutated'
    expect((await getCredentialRecord(key))).toEqual(grant)

    const apiKeyRecord: VaultCredentialRecord = { kind: 'api-key', key: 'api-secret', env: { SOME_ENV: 'env-value' } }
    await setCredentialRecord(key, apiKeyRecord)
    expect(await getCredentialRecord(key)).toEqual(apiKeyRecord)
    await expect(setCredentialRecord('Bad/Key', grant)).rejects.toThrow()
    await expect(setCredentialRecord(key, { kind: 'unknown' } as unknown as VaultCredentialRecord)).rejects.toThrow()
    expect(await deleteCredentialRecord(key)).toBe(true)
    expect(await deleteCredentialRecord(key)).toBe(false)
    expect(await getCredentialRecord(key)).toBeUndefined()
    // Invalid keys never resolve records.
    expect(await getCredentialRecord('bad key')).toBeUndefined()
  })

  it('extracts OAuth origins from persisted grants with origin filtering, server scoping, and a per-server cap of 8', async () => {
    await primeVault()
    const serverOrigin = 'https://mcp.oauth-records.example'
    const now = Date.now()
    const records: Record<string, VaultCredentialRecord> = {
      'mcp-client/a': {
        kind: 'grant',
        payload: {
          type: 'mcp-oauth-grant', serverUrl: `${serverOrigin}/mcp`, issuer: 'https://as.example/issuer',
          metadata: {
            token_endpoint: 'https://as.example/token',
            registration_endpoint: 'http://127.0.0.1:4000/register',
            revocation_endpoint: 'http://[::1]:4001/revoke',
          },
        },
      },
      'mcp-client/b': {
        kind: 'grant',
        payload: {
          type: 'mcp-oauth-grant', serverUrl: `${serverOrigin}/mcp`, issuer: 'http://remote.example/issuer',
          metadata: { token_endpoint: 'https://as.example/duplicate-token', registration_endpoint: 'http://localhost:4002/register' },
        },
      },
      'mcp-client/other-server': {
        kind: 'grant',
        payload: {
          type: 'mcp-oauth-grant', serverUrl: 'https://other.example/mcp', issuer: 'https://as.example/shared',
        },
      },
      'mcp-client/non-grant': { kind: 'api-key', key: 'not-a-grant' },
      'mcp-client/wrong-payload': { kind: 'grant', payload: { type: 'other' } },
    }
    const extracted = extractOAuthOriginsFromRecords(records, new Set([serverOrigin]))
    expect(extracted.get(serverOrigin)).toEqual([
      'https://as.example', 'http://127.0.0.1:4000', 'http://[::1]:4001', 'http://localhost:4002',
    ])
    expect(extracted.has('https://other.example')).toBe(false)

    const cappedRecords: Record<string, VaultCredentialRecord> = {}
    for (let recordIndex = 0; recordIndex < 3; recordIndex += 1) {
      cappedRecords[`mcp-client/cap-${String(recordIndex)}`] = {
        kind: 'grant',
        payload: {
          type: 'mcp-oauth-grant',
          serverUrl: `${serverOrigin}/mcp`,
          issuer: `https://as-${String(recordIndex * 4)}.example`,
          metadata: {
            token_endpoint: `https://as-${String(recordIndex * 4 + 1)}.example/token`,
            registration_endpoint: `https://as-${String(recordIndex * 4 + 2)}.example/register`,
            revocation_endpoint: `https://as-${String(recordIndex * 4 + 3)}.example/revoke`,
          },
        },
      }
    }
    const capped = extractOAuthOriginsFromRecords(cappedRecords, new Set([serverOrigin]))
    expect(capped.get(serverOrigin)).toHaveLength(8)
    expect(capped.get(serverOrigin)).toEqual([
      'https://as-0.example', 'https://as-1.example', 'https://as-2.example', 'https://as-3.example',
      'https://as-4.example', 'https://as-5.example', 'https://as-6.example', 'https://as-7.example',
    ])

    const key = 'mcp-client/persisted-origins-test'
    await setCredentialRecord(key, {
      kind: 'grant',
      payload: {
        type: 'mcp-oauth-grant', serverUrl: `${serverOrigin}/mcp`, issuer: 'https://persisted-as.example',
        metadata: { token_endpoint: 'https://persisted-as.example/token' },
      },
    })
    expect(getPersistedOAuthOrigins(new Set([serverOrigin])).get(serverOrigin)).toContain('https://persisted-as.example')
    await deleteCredentialRecord(key)
    expect(getPersistedOAuthOrigins(new Set([serverOrigin])).get(serverOrigin) ?? []).not.toContain('https://persisted-as.example')
    expect(now).toBeGreaterThan(0)
  })
})

class FakeBridgeChannel {
  readonly listeners = new Set<(event: { readonly data?: unknown }) => void>()
  readonly messages: unknown[] = []
  closed = false
  addEventListener(type: 'message', listener: (event: { readonly data?: unknown }) => void): void {
    if (type === 'message') this.listeners.add(listener)
  }
  removeEventListener(type: 'message', listener: (event: { readonly data?: unknown }) => void): void {
    if (type === 'message') this.listeners.delete(listener)
  }
  postMessage(message: unknown): void {
    this.messages.push(message)
  }
  close(): void {
    this.closed = true
  }
  emit(data: unknown): void {
    for (const listener of [...this.listeners]) listener({ data })
  }
}

describe('OAuth callback BroadcastChannel bridge', () => {
  it('validates callback paths, relays a scrubbed callback via tunnel.fetch, and replies status-only', async () => {
    expect(isValidOAuthCallbackPath('/mcp/oauth/callback/AbC_123-z')).toBe(true)
    expect(isValidOAuthCallbackPath(`/mcp/oauth/callback/${'a'.repeat(128)}`)).toBe(true)
    expect(isValidOAuthCallbackPath(`/mcp/oauth/callback/${'a'.repeat(129)}`)).toBe(false)
    for (const invalid of [
      '/mcp/oauth/callback/', '/mcp/oauth/callback/bad.id', '/mcp/oauth/callback/../etc',
      '/mcp/oauth/callback/a/b', '/other/path',
    ]) {
      expect(isValidOAuthCallbackPath(invalid), invalid).toBe(false)
    }

    const channel = new FakeBridgeChannel()
    const calls: Array<{ input: URL | string; init?: RequestInit }> = []
    const dispose = installOAuthCallbackBridge({
      fetch: async (input, init) => {
        calls.push({ input, init })
        return new Response('<html>secret callback body</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      },
    }, { origin: 'https://miuagent.com/', createChannel: name => {
      expect(name).toBe(OAUTH_CALLBACK_CHANNEL)
      return channel
    } })
    channel.emit({ type: 'callback-request', id: 'req-1', path: '/mcp/oauth/callback/abc_123', search: '?code=c&state=s' })
    await expect.poll(() => channel.messages.length).toBe(1)
    expect(calls).toEqual([{
      input: 'https://miuagent.com/mcp/oauth/callback/abc_123?code=c&state=s',
      init: { method: 'GET', cache: 'no-store' },
    }])
    expect(channel.messages[0]).toEqual({ type: 'callback-response', id: 'req-1', ok: true, status: 200 })
    expect(JSON.stringify(channel.messages)).not.toContain('secret callback body')

    // Invalid frames are ignored without fetching or replying.
    channel.messages.length = 0
    for (const frame of [
      { type: 'callback-request', id: '', path: '/mcp/oauth/callback/abc', search: '' },
      { type: 'callback-request', id: 'x', path: '/mcp/oauth/callback/../etc', search: '' },
      { type: 'callback-request', id: 'x', path: '/mcp/oauth/callback/abc', search: 'code=1' },
      { type: 'callback-request', id: 'x', path: '/mcp/oauth/callback/abc', search: `?x=${'a'.repeat(8192)}` },
      { type: 'callback-request', id: 'x'.repeat(129), path: '/mcp/oauth/callback/abc', search: '' },
      { type: 'other', id: 'x', path: '/mcp/oauth/callback/abc', search: '' },
    ]) channel.emit(frame)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
    expect(calls).toHaveLength(1)
    expect(channel.messages).toHaveLength(0)

    dispose()
    expect(channel.closed).toBe(true)
    channel.emit({ type: 'callback-request', id: 'late', path: '/mcp/oauth/callback/abc', search: '' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
    expect(calls).toHaveLength(1)

    // Graceful no-op when BroadcastChannel is unavailable.
    const noopDispose = installOAuthCallbackBridge({
      fetch: async () => new Response('unreachable'),
    }, { origin: 'https://miuagent.com', createChannel: () => undefined })
    expect(() => noopDispose()).not.toThrow()

    // Tunnel failures reply with ok:false status:500 and never throw.
    const errorChannel = new FakeBridgeChannel()
    const errorDispose = installOAuthCallbackBridge({
      fetch: async () => { throw new Error('offline') },
    }, { origin: 'https://miuagent.com', createChannel: () => errorChannel })
    errorChannel.emit({ type: 'callback-request', id: 'err-1', path: '/mcp/oauth/callback/abc', search: '' })
    await expect.poll(() => errorChannel.messages.length).toBe(1)
    expect(errorChannel.messages[0]).toEqual({ type: 'callback-response', id: 'err-1', ok: false, status: 500 })
    errorDispose()
  })
})

describe('BrowserCredentialProvider vault record isolation', () => {
  interface ProviderLike {
    readRecord(key: string): Promise<VaultCredentialRecord | undefined>
    describeRecord(key: string): Promise<Record<string, unknown>>
    listRecords(): Promise<readonly { key: string; kind: string }[]>
    modifyRecord(key: string, mutate: (current: VaultCredentialRecord | undefined) => Promise<VaultCredentialRecord | undefined>): Promise<VaultCredentialRecord | undefined>
    deleteRecord(key: string): Promise<void>
    resolve(ref: string): Promise<unknown>
    describe(ref: string): Promise<Record<string, unknown>>
    recordsClosed: boolean
  }

  async function loadProviderClass(): Promise<new (ctx: unknown, config: unknown) => ProviderLike> {
    const moduleUrl = pathToFileURL(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'credentials.js')).href
    const loaded = await import(/* @vite-ignore */ moduleUrl) as { default: new (ctx: unknown, config: unknown) => ProviderLike }
    return loaded.default
  }

  function makeProviderCtx(): { ctx: Record<string, unknown>; recordEvents: string[] } {
    const recordEvents: string[] = []
    const ctx = {
      reflect: { provide() {} },
      get() { return undefined },
      events: {
        dispatch(_mode: string, args: unknown[]) {
          if (args[0] === 'credentials/record-updated') return [(subject: string) => { recordEvents.push(subject) }]
          return []
        },
      },
      logger: { warn() {} },
    }
    return { ctx, recordEvents }
  }

  it('serializes record writes, emits events, isolates clones, validates without leaking secrets, and never writes .credentials.yaml', async () => {
    const BrowserCredentialProvider = await loadProviderClass()
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-browser-credential-'))
    const credentialsPath = join(tempDir, '.credentials.yaml')
    const backing = new Map<string, VaultCredentialRecord>()
    const bridgeSymbol = Symbol.for('dsh-web.oauth-host-bridge')
    const previousBridge = (globalThis as Record<symbol, unknown>)[bridgeSymbol]
    const clone = (value: VaultCredentialRecord | undefined): VaultCredentialRecord | undefined =>
      value === undefined ? undefined : JSON.parse(JSON.stringify(value)) as VaultCredentialRecord
    ;(globalThis as Record<symbol, unknown>)[bridgeSymbol] = {
      origin: 'https://miuagent.com',
      readRecord: async (key: string) => clone(backing.get(key)),
      listRecords: async () => [...backing.entries()].map(([key, record]) => ({ key, record: clone(record) })),
      setRecord: async (key: string, record: VaultCredentialRecord) => { backing.set(key, clone(record) as VaultCredentialRecord) },
      deleteRecord: async (key: string) => backing.delete(key),
    }
    try {
      const { ctx, recordEvents } = makeProviderCtx()
      const provider = new BrowserCredentialProvider(ctx, { path: credentialsPath, watch: false })
      const key = 'mcp-client/oauth-provider'
      expect(await provider.readRecord(key)).toBeUndefined()
      expect(await provider.describeRecord(key)).toEqual({ configured: false, writable: true })
      expect(await provider.listRecords()).toEqual([])

      const order: string[] = []
      const first = provider.modifyRecord(key, async (current) => {
        order.push(`first:${String(current)}`)
        await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
        return { kind: 'grant', payload: { type: 'mcp-oauth-grant', version: 1, tokens: { access_token: 'access-1' } } }
      })
      const second = provider.modifyRecord(key, async (current) => {
        const version = (current as { payload?: { version?: number } } | undefined)?.payload?.version ?? 0
        order.push(`second:${String(version)}`)
        return { kind: 'grant', payload: { type: 'mcp-oauth-grant', version: version + 1, tokens: { access_token: 'access-2' } } }
      })
      const [firstResult, secondResult] = await Promise.all([first, second])
      expect(order).toEqual(['first:undefined', 'second:1'])
      expect((secondResult as { payload: { version: number } } | undefined)?.payload.version).toBe(2)
      expect(recordEvents).toEqual([key, key])
      expect((await provider.describeRecord(key))).toEqual({ configured: true, kind: 'grant', writable: true })
      expect(await provider.listRecords()).toEqual([{ key, kind: 'grant' }])
      ;(firstResult as { payload: { tokens: { access_token: string } } } | undefined)!.payload.tokens.access_token = 'mutated'
      expect(((await provider.readRecord(key)) as { payload: { tokens: { access_token: string } } } | undefined)?.payload.tokens.access_token).toBe('access-2')

      // Returning undefined from mutate leaves the record untouched and emits nothing.
      const eventsBeforeNoop = recordEvents.length
      expect(await provider.modifyRecord(key, async () => undefined)).toEqual(backing.get(key))
      expect(recordEvents).toHaveLength(eventsBeforeNoop)

      // Invalid records are rejected without quoting secret values.
      const secret = 'super-secret-value-xyz'
      let invalidMessage = ''
      try {
        await provider.modifyRecord(key, async () => ({ kind: 'api-key', key: '', env: { SECRET_NAME: secret } }))
      } catch (error) {
        invalidMessage = error instanceof Error ? error.message : String(error)
      }
      expect(invalidMessage).toContain('Invalid credential record')
      expect(invalidMessage).not.toContain(secret)
      await expect(provider.modifyRecord(key, async () => ({ kind: 'grant', payload: { n: Number.NaN } })))
        .rejects.toThrow(/Invalid credential record/)
      await expect(provider.modifyRecord(key, async () => ({ kind: 'grant', payload: undefined })))
        .rejects.toThrow(/Invalid credential record/)
      await expect(provider.modifyRecord('bad key', async () => undefined)).rejects.toThrow()

      // deleteRecord is a no-op when absent and notifies when present.
      const eventsBeforeAbsentDelete = recordEvents.length
      await provider.deleteRecord('mcp-client/absent')
      expect(recordEvents).toHaveLength(eventsBeforeAbsentDelete)
      await provider.deleteRecord(key)
      expect(recordEvents).toHaveLength(eventsBeforeAbsentDelete + 1)
      expect(backing.has(key)).toBe(false)

      // Refs: methods remain delegated to LocalCredentialProvider and do not touch the file.
      expect(await provider.resolve('MCP_UNSET_REF')).toBeUndefined()
      expect(await provider.describe('MCP_UNSET_REF')).toEqual({ configured: false, writable: true })
      expect(existsSync(credentialsPath)).toBe(false)

      // Absent bridge uses the tiny in-memory fallback and still never writes the credentials file.
      delete (globalThis as Record<symbol, unknown>)[bridgeSymbol]
      const fallback = new BrowserCredentialProvider(ctx, { path: credentialsPath, watch: false })
      const fallbackKey = 'mcp-client/fallback'
      await fallback.modifyRecord(fallbackKey, async () => ({ kind: 'grant', payload: { type: 'mcp-oauth-grant', marker: 'local' } }))
      expect((await fallback.readRecord(fallbackKey) as { payload?: unknown } | undefined)?.payload).toEqual({ type: 'mcp-oauth-grant', marker: 'local' })
      await fallback.deleteRecord(fallbackKey)
      expect(await fallback.readRecord(fallbackKey)).toBeUndefined()
      expect(existsSync(credentialsPath)).toBe(false)
    } finally {
      if (previousBridge === undefined) delete (globalThis as Record<symbol, unknown>)[bridgeSymbol]
      else (globalThis as Record<symbol, unknown>)[bridgeSymbol] = previousBridge
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('atomic credential write regression', () => {
  it('ignores lock/takeover files, sanitizes tmp without mutating scrub state, and keeps key + named refs across reload', async () => {
    expect(classifyCredentialWritePath('/dsh/home/.credentials.yaml')).toBe('canonical')
    expect(classifyCredentialWritePath('/dsh/home/.credentials.yaml.ab12.tmp')).toBe('atomic-tmp')
    expect(classifyCredentialWritePath('/dsh/home/.credentials.yaml.lock')).toBe('ignored')
    expect(classifyCredentialWritePath('/dsh/home/.credentials.yaml.lock.takeover-123')).toBe('ignored')

    await primeVault()
    await setByokApiKey(undefined)
    for (const name of Object.keys(await getNamedRefs())) await setNamedRef(name, undefined)
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()

    const createWriter = (scrubState: CredentialScrubState) => {
      const sanitizedWrites: Array<{ path: string; text: string }> = []
      const apply = (path: string, text: string): void => {
        processCredentialWrite({
          path,
          bytes: encoder.encode(text),
          scrubState,
          originsFor: name => name === 'MCP_DEMO_TOKEN' ? ['https://mcp.example'] : [],
          writeSanitized: (target, sanitized) => {
            sanitizedWrites.push({ path: target, text: sanitized })
            // Simulate the synchronous re-entrant VFS mutation event.
            scrubState.scrubbing = true
            try {
              processCredentialWrite({
                path: target,
                bytes: encoder.encode(sanitized),
                scrubState,
                writeSanitized: () => {},
              })
            } finally {
              scrubState.scrubbing = false
            }
          },
        })
      }
      return { sanitizedWrites, apply }
    }

    // Save DEEPSEEK_API_KEY first through atomic lock -> tmp -> rename -> unlock.
    const state: CredentialScrubState = { sawDeepSeek: false, sawNamedRefs: new Set(), scrubbing: false }
    const writer = createWriter(state)
    writer.apply('/dsh/home/.credentials.yaml.lock', '1\n')
    expect(await getVaultSnapshot()).toMatchObject({ namedRefs: {} })
    expect((await getVaultSnapshot()).byokApiKey).toBeUndefined()
    expect(writer.sanitizedWrites).toHaveLength(0)

    const keyPlaintext = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-first\n'
    writer.apply('/dsh/home/.credentials.yaml.a1.tmp', keyPlaintext)
    expect(writer.sanitizedWrites).toHaveLength(1)
    expect(writer.sanitizedWrites[0]?.text).toContain('DEEPSEEK_API_KEY: "__DSH_VAULT_MANAGED__"')
    expect(writer.sanitizedWrites[0]?.text).not.toContain('test-key-first')
    expect(state.sawDeepSeek).toBe(false)
    expect((await getVaultSnapshot()).byokApiKey).toBe('test-key-first')
    writer.apply('/dsh/home/.credentials.yaml', writer.sanitizedWrites[0]!.text)
    expect(state.sawDeepSeek).toBe(true)
    writer.apply('/dsh/home/.credentials.yaml.lock', '1\n')
    writer.apply('/dsh/home/.credentials.yaml.lock.takeover-9', '1\n')

    // Add MCP named ref with the key still present; both coexist.
    const combinedPlaintext = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-first\n  MCP_DEMO_TOKEN: test-key-mcp-token\n'
    writer.apply('/dsh/home/.credentials.yaml.b2.tmp', combinedPlaintext)
    const tmpSanitized = writer.sanitizedWrites.at(-1)!.text
    expect(tmpSanitized).not.toContain('test-key-first')
    expect(tmpSanitized).not.toContain('test-key-mcp-token')
    writer.apply('/dsh/home/.credentials.yaml', tmpSanitized)
    let vault = await getVaultSnapshot()
    expect(vault.byokApiKey).toBe('test-key-first')
    expect(vault.namedRefs.MCP_DEMO_TOKEN).toEqual({ value: 'test-key-mcp-token', origins: ['https://mcp.example'] })
    expect(state.sawNamedRefs).toEqual(new Set(['MCP_DEMO_TOKEN']))

    // Simulated reload: sawDeepSeek seeded from BYOK vault, named refs from persisted vault.
    const persistedRefs = await getNamedRefs()
    const reloadState: CredentialScrubState = {
      sawDeepSeek: true,
      sawNamedRefs: new Set(Object.keys(persistedRefs)),
      scrubbing: false,
    }
    const reloadWriter = createWriter(reloadState)
    reloadWriter.apply('/dsh/home/.credentials.yaml.lock', '1\n')
    const changedKeyPlaintext = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: test-key-second\n  MCP_DEMO_TOKEN: "__DSH_VAULT_REF__MCP_DEMO_TOKEN__"\n'
    reloadWriter.apply('/dsh/home/.credentials.yaml.c3.tmp', changedKeyPlaintext)
    expect(reloadState.sawDeepSeek).toBe(true)
    reloadWriter.apply('/dsh/home/.credentials.yaml', reloadWriter.sanitizedWrites.at(-1)!.text)
    vault = await getVaultSnapshot()
    expect(vault.byokApiKey).toBe('test-key-second')
    expect(vault.namedRefs.MCP_DEMO_TOKEN?.value).toBe('test-key-mcp-token')

    // Removing only the key clears only the key and keeps named refs.
    reloadWriter.apply('/dsh/home/.credentials.yaml', 'version: 1\nrefs:\n  MCP_DEMO_TOKEN: "__DSH_VAULT_REF__MCP_DEMO_TOKEN__"\n')
    vault = await getVaultSnapshot()
    expect(vault.byokApiKey).toBeUndefined()
    expect(vault.namedRefs.MCP_DEMO_TOKEN?.value).toBe('test-key-mcp-token')
    expect(reloadState.sawNamedRefs).toEqual(new Set(['MCP_DEMO_TOKEN']))

    // Removing only the named ref clears only that ref.
    reloadWriter.apply('/dsh/home/.credentials.yaml', 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "__DSH_VAULT_MANAGED__"\n')
    vault = await getVaultSnapshot()
    expect(vault.namedRefs).toEqual({})
    expect(reloadState.sawNamedRefs).toEqual(new Set())
    expect(decoder.decode(encoder.encode('ok'))).toBe('ok')
    await setByokApiKey(undefined)
    for (const name of Object.keys(await getNamedRefs())) await setNamedRef(name, undefined)
  })
})

describe('secure MCP profile patch parsing', () => {
  it('parses inserted server rows, applies overrides, and never evaluates !!js expressions', () => {
    const globalRecord = globalThis as Record<string, unknown>
    delete globalRecord.__dshMcpPwned
    const patch = [
      '- insert:',
      '    - id: mcp-server-demo',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      config:',
      '        serverName: demo',
      '        transport: streamable-http',
      '        url: https://mcp.example/mcp?x=1',
      '        headers:',
      '          Authorization: Bearer ${credential:MCP_DEMO_TOKEN}',
      '          X-Extra: !!js "globalThis.__dshMcpPwned = true"',
      '    - id: mcp-server-off',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      disabled: true',
      '      config:',
      '        serverName: off',
      '        transport: streamable-http',
      '        url: https://off.example/mcp',
      '    - id: mcp-server-stdio',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      config:',
      '        serverName: stdio',
      '        transport: stdio',
      '        command: node',
      '- id: mcp-server-demo',
      '  config:',
      '    serverName: demo2',
      '    transport: streamable-http',
      '    url: http://127.0.0.1:9999/mcp',
      '    headers:',
      '      X-Token: ${credential:MCP_DEMO_TOKEN}',
      '',
    ].join('\n')
    const parsed = parseMcpConfigFromPatch(patch)
    expect(globalRecord.__dshMcpPwned).toBeUndefined()
    expect(parsed.servers).toHaveLength(1)
    expect(parsed.servers[0]).toMatchObject({
      serverName: 'demo2',
      origin: 'http://127.0.0.1:9999',
      refs: ['MCP_DEMO_TOKEN'],
    })
    expect(parsed.origins).toEqual(['http://127.0.0.1:9999'])
    expect(parsed.refsByOrigin).toEqual({ 'http://127.0.0.1:9999': ['MCP_DEMO_TOKEN'] })

    const disabled = parseMcpConfigFromPatch('- id: mcp-x\n  name: \'@deepseek-ai/dsh-mcp-manager/server\'\n  disabled: true\n  config:\n    serverName: x\n    transport: streamable-http\n    url: https://x.example/mcp\n')
    expect(disabled.servers).toEqual([])
    expect(parseMcpConfigFromPatch('not: [valid').servers).toEqual([])
    const registry = new McpConfigRegistry()
    registry.updateFromPatch(patch)
    expect(registry.isConfiguredOrigin('http://127.0.0.1:9999')).toBe(true)
    expect(registry.isConfiguredOrigin('https://evil.example')).toBe(false)
    expect(registry.isRefAllowed('http://127.0.0.1:9999', 'MCP_DEMO_TOKEN')).toBe(true)
    expect(registry.isRefAllowed('https://evil.example', 'MCP_DEMO_TOKEN')).toBe(false)
  })

  it('extracts hasOAuth and oauthOrigins only for enabled OAuth streamable-http servers', () => {
    const patch = [
      '- insert:',
      '    - id: mcp-oauth-on',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      config:',
      '        serverName: oauth-on',
      '        transport: streamable-http',
      '        url: https://oauth.example/mcp',
      '        oauth:',
      '          credentialKey: mcp-client/oauth-on',
      '    - id: mcp-oauth-off',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      disabled: true',
      '      config:',
      '        serverName: oauth-off',
      '        transport: streamable-http',
      '        url: https://disabled.example/mcp',
      '        oauth:',
      '          credentialKey: mcp-client/oauth-off',
      '    - id: mcp-token',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      config:',
      '        serverName: token-only',
      '        transport: streamable-http',
      '        url: https://oauth.example/token-route',
      '        headers:',
      '          Authorization: Bearer token',
      '    - id: mcp-stdio',
      "      name: '@deepseek-ai/dsh-mcp-manager/server'",
      '      config:',
      '        serverName: stdio-oauth-shaped',
      '        transport: stdio',
      '        command: echo',
      '        oauth:',
      '          credentialKey: mcp-client/stdio',
      '',
    ].join('\n')
    const parsed = parseMcpConfigFromPatch(patch)
    expect(parsed.servers.find(server => server.id === 'mcp-oauth-on')?.hasOAuth).toBe(true)
    expect(parsed.servers.find(server => server.id === 'mcp-token')?.hasOAuth).toBe(false)
    expect(parsed.servers.some(server => server.id === 'mcp-oauth-off')).toBe(false)
    expect(parsed.oauthOrigins).toEqual(['https://oauth.example'])
    expect([...parsed.origins].sort()).toEqual(['https://oauth.example'])
  })
})

describe('fetch interceptor Branch C remote MCP transport', () => {
  const config = {
    origins: ['https://mcp.example', 'http://127.0.0.1:9999'],
    refsByOrigin: {
      'https://mcp.example': ['MCP_TOKEN'],
      'http://127.0.0.1:9999': ['MCP_OTHER'],
    },
  }
  const noQuota = { getToken: async () => 'dsh_anon_test', invalidate: async () => {} }
  const vaultEntries = {
    MCP_TOKEN: { value: 'secret-token', origins: ['https://mcp.example'] },
    MCP_OTHER: { value: 'secret-other', origins: ['http://127.0.0.1:9999'] },
  }
  const getNamedRefEntry = async (name: string) => vaultEntries[name as keyof typeof vaultEntries]

  it('blocks unconfigured cross-origin fetches fail-closed even without sentinels and rejects generic sentinels', async () => {
    let calls = 0
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { calls++; return new Response('ok') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => config,
      getNamedRefEntry,
    })
    await expect(globalThis.fetch('https://unconfigured.example/data')).rejects.toThrow('Cross-origin fetch blocked: origin is not a configured MCP server')
    await expect(globalThis.fetch('https://mcp.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_MANAGED__' },
    })).rejects.toThrow()
    await expect(globalThis.fetch('https://mcp.example/mcp?token=__DSH_BROWSER_ANON__')).rejects.toThrow()
    expect(calls).toBe(0)
  })

  it('rejects a stale pinned vault entry after the profile patch changes the MCP server origin', async () => {
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => new Response('should not send'),
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://new.example'],
        refsByOrigin: { 'https://new.example': ['MCP_TOKEN'] },
      }),
      getNamedRefEntry: async name => name === 'MCP_TOKEN'
        ? { value: 'old-secret', origins: ['https://mcp.example'] }
        : undefined,
    })
    await expect(globalThis.fetch('https://new.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_TOKEN__' },
    })).rejects.toThrow('MCP credential injection is not allowed for this origin; re-enter the token in Connectors to authorize the new server URL.')
  })

  it('rejects credential references to unconfigured origins and cross-origin ref reuse', async () => {
    let calls = 0
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { calls++; return new Response('ok') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => config,
      getNamedRefEntry,
    })
    await expect(globalThis.fetch('https://evil.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_TOKEN__' },
    })).rejects.toThrow('Cross-origin fetch blocked: origin is not a configured MCP server')
    await expect(globalThis.fetch('https://mcp.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_OTHER__' },
    })).rejects.toThrow('MCP credential injection is not allowed for this origin; re-enter the token in Connectors to authorize the new server URL.')
    expect(calls).toBe(0)
  })

  it('reports a vault-missing named ref distinctly from an origin mismatch', async () => {
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => new Response('should not send'),
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://mcp.example'],
        refsByOrigin: { 'https://mcp.example': ['MCP_MISSING'] },
      }),
      getNamedRefEntry: async () => undefined,
    })
    await expect(globalThis.fetch('https://mcp.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_MISSING__' },
    })).rejects.toThrow('MCP credential "MCP_MISSING" is missing from browser vault; please re-save it in Plugins → Connectors.')
  })

  it('substitutes allowed refs in URL/headers and uses credentials omit + redirect error directly', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async (input, init) => {
        seen.push({ url: String(input), init })
        return new Response('direct-ok', { status: 200 })
      },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => config,
      getNamedRefEntry,
    })
    const response = await globalThis.fetch('https://mcp.example/mcp?key=__DSH_VAULT_REF__MCP_TOKEN__', {
      method: 'POST',
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_TOKEN__', 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0"}',
    })
    expect(await response.text()).toBe('direct-ok')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://mcp.example/mcp?key=secret-token')
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('authorization')).toBe('Bearer secret-token')
    expect(seen[0]?.init?.credentials).toBe('omit')
    expect(seen[0]?.init?.redirect).toBe('error')
  })

  it('emits mcp-cors-blocked on direct TypeError, clears after any HTTP response, and exempts aborts', async () => {
    const notifications: Array<Record<string, unknown>> = []
    let impl: typeof fetch = async () => { throw new TypeError('Failed to fetch') }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: (input, init) => impl(input, init),
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => config,
      getNamedRefEntry,
    })
    await expect(globalThis.fetch('https://mcp.example/mcp')).rejects.toThrow(/CORS.*Companion extension/s)
    expect(notifications).toContainEqual({ t: 'dsh-web:mcp-cors-blocked', origin: 'https://mcp.example' })

    // Any HTTP response proves CORS is not blocking that origin and clears it once.
    notifications.length = 0
    impl = async () => new Response('unauthorized', { status: 401 })
    const response = await globalThis.fetch('https://mcp.example/mcp')
    expect(response.status).toBe(401)
    expect(notifications).toContainEqual({ t: 'dsh-web:mcp-cors-cleared', origin: 'https://mcp.example' })
    notifications.length = 0
    await globalThis.fetch('https://mcp.example/mcp')
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: false,
    }])
    // An origin that was never blocked emits no redundant cleared frame or status frame.
    notifications.length = 0
    impl = async () => new Response('ok', { status: 200 })
    await globalThis.fetch('http://127.0.0.1:9999/mcp')
    expect(notifications).toEqual([])

    // Aborted direct fetches must not emit mcp-cors-blocked.
    impl = async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = (): void => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (init?.signal?.aborted === true) { abort(); return }
        init?.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    notifications.length = 0
    const controller = new AbortController()
    const pending = globalThis.fetch('https://mcp.example/mcp', { signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    expect(notifications).toEqual([])
    // Signal carried by a Request object is also respected.
    const requestController = new AbortController()
    const pendingRequest = globalThis.fetch(new Request('https://mcp.example/mcp', { signal: requestController.signal }))
    await new Promise(resolve => setTimeout(resolve, 0))
    requestController.abort()
    await expect(pendingRequest).rejects.toBeDefined()
    expect(notifications).toEqual([])
  })

  it('prunes CORS-blocked origins that disappear from the active MCP configuration', async () => {
    const notifications: Array<Record<string, unknown>> = []
    const handle = installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new TypeError('Failed to fetch') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => config,
      getNamedRefEntry,
    })
    await expect(globalThis.fetch('https://mcp.example/mcp')).rejects.toThrow(/CORS/)
    await expect(globalThis.fetch('http://127.0.0.1:9999/mcp')).rejects.toThrow(/CORS/)
    expect(notifications.filter(frame => frame.t === 'dsh-web:mcp-cors-blocked')).toHaveLength(2)
    notifications.length = 0
    handle.pruneCorsBlockedOrigins(['https://mcp.example'])
    expect(notifications).toEqual([{ t: 'dsh-web:mcp-cors-cleared', origin: 'http://127.0.0.1:9999' }])
    notifications.length = 0
    handle.pruneCorsBlockedOrigins([])
    expect(notifications).toEqual([{ t: 'dsh-web:mcp-cors-cleared', origin: 'https://mcp.example' }])
    notifications.length = 0
    handle.pruneCorsBlockedOrigins(['https://mcp.example'])
    expect(notifications).toEqual([])
  })

  it('isolates every dsh-web:* control frame and late bridge responses from the upstream tunnel', async () => {
    expect(isMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head' })).toBe(true)
    expect(isMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-chunk' })).toBe(true)
    expect(isMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end' })).toBe(true)
    expect(isMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-error' })).toBe(true)
    expect(isMcpBridgeFrame({ t: 'dsh-web:flush' })).toBe(false)
    expect(isMcpBridgeFrame({ t: 'init' })).toBe(false)
    expect(isDshWebControlFrame({ t: 'dsh-web:future-event' })).toBe(true)
    expect(isDshWebControlFrame({ t: 'init' })).toBe(false)
    expect(isDshWebControlFrame(null)).toBe(false)

    const calls: string[] = []
    const bridged: unknown[] = []
    const handlers = {
      onFlush: () => calls.push('flush'),
      onMcpBridgeReady: (ready: boolean, extension: boolean) => calls.push(`ready:${String(ready)}:${String(extension)}`),
      onMcpBridgeFrame: (frame: unknown) => { bridged.push(frame); return false },
      onLocalMountSeed: (frame: { slug?: unknown }) => calls.push(`seed:${String(frame.slug)}`),
      onLocalMountSync: (frame: { slug?: unknown }) => calls.push(`sync:${String(frame.slug)}`),
      onPyodideRequestAssets: () => calls.push('pyodide-assets'),
      onPyodideResult: (frame: { runId?: unknown }) => calls.push(`pyodide-result:${String(frame.runId)}`),
      onBackupExport: (reqId: number) => calls.push(`backup-export:${String(reqId)}`),
      onBackupImport: (frame: { reqId?: unknown; bytes?: unknown }) => calls.push(`backup-import:${String(frame.reqId)}:${String(frame.bytes instanceof ArrayBuffer)}`),
    }
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:flush' }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:mcp-bridge-ready', ready: false, extension: true }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:mcp-bridge-ready', ready: true }, handlers)).toBe(true)
    for (const type of ['head', 'chunk', 'end', 'error']) {
      expect(dispatchWorkerControlFrame({ t: `dsh-web:mcp-fetch-${type}`, id: 99 }, handlers)).toBe(true)
    }
    expect(bridged).toHaveLength(4)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:local-mount-seed', slug: 's', files: [] }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:local-mount-sync', slug: 's', changes: [] }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:pyodide-request-assets' }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:pyodide-result', runId: 7 }, handlers)).toBe(true)
    const backupBuffer = new ArrayBuffer(2)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:backup-export', reqId: 42 }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:backup-import', reqId: 43, bytes: backupBuffer }, handlers)).toBe(true)
    const beforeUnknown = calls.length
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:future-event', anything: 1 }, handlers)).toBe(true)
    expect(calls.length).toBe(beforeUnknown)
    expect(dispatchWorkerControlFrame({ t: 'init' }, handlers)).toBe(false)
    expect(dispatchWorkerControlFrame({ t: 'shell-out' }, handlers)).toBe(false)
    expect(calls).toEqual([
      'flush', 'ready:false:true', 'ready:true:false', 'seed:s', 'sync:s', 'pyodide-assets', 'pyodide-result:7',
      'backup-export:42', 'backup-import:43:true',
    ])

    // Late bridge frames after cancel/abort/204 cleanup are still swallowed by
    // the control router even though no pending bridge consumes them.
    const outgoing: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not be called') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      postToPage: frame => { outgoing.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => config,
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const controller = new AbortController()
    const pending = globalThis.fetch('https://mcp.example/mcp', { signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    const start = outgoing.find(frame => frame.t === 'dsh-web:mcp-fetch-start') as { id: number }
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    const late = [
      { t: 'dsh-web:mcp-fetch-head', id: start.id, status: 200, statusText: 'OK', headers: [] },
      { t: 'dsh-web:mcp-fetch-chunk', id: start.id, data: 'late' },
      { t: 'dsh-web:mcp-fetch-end', id: start.id },
      { t: 'dsh-web:mcp-fetch-error', id: start.id, message: 'late' },
    ]
    for (const frame of late) {
      expect(handleMcpBridgeFrame(frame)).toBe(false)
      const lateCalls: unknown[] = []
      expect(dispatchWorkerControlFrame(frame, { onMcpBridgeFrame: f => { lateCalls.push(f); return false } })).toBe(true)
      expect(lateCalls).toEqual([frame])
    }
  })

  it('streams responses through the page bridge and resolves 204 responses without a body', async () => {
    const outgoing: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not be called') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { outgoing.push(frame as unknown as Record<string, unknown>) },
      postToPage: frame => { outgoing.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => config,
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const pending = globalThis.fetch('https://mcp.example/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_TOKEN__' },
      body: '{}',
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    const start = outgoing.find(frame => frame.t === 'dsh-web:mcp-fetch-start') as { id: number; headers: unknown; url: string; body: string }
    expect(start).toBeDefined()
    expect(start.url).toBe('https://mcp.example/mcp')
    expect(start.body).toBe(bytesToBase64(new TextEncoder().encode('{}')))
    expect(JSON.stringify(start.headers)).toContain('Bearer secret-token')
    expect(handleMcpBridgeFrame({
      t: 'dsh-web:mcp-fetch-head', id: start.id, status: 200, statusText: 'OK',
      headers: [['content-type', 'text/event-stream']],
    })).toBe(true)
    expect(handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-chunk', id: start.id, data: bytesToBase64(new TextEncoder().encode('hel')) })).toBe(true)
    expect(handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id: start.id })).toBe(true)
    const response = await pending
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('hel')
    expect(handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-chunk', id: start.id, data: 'ignored' })).toBe(false)

    const pending204 = globalThis.fetch('https://mcp.example/mcp', { method: 'DELETE' })
    await new Promise(resolve => setTimeout(resolve, 0))
    const start204 = [...outgoing].reverse().find(frame => frame.t === 'dsh-web:mcp-fetch-start' && frame.method === 'DELETE') as { id: number } | undefined
    const id204 = start204!.id
    handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head', id: id204, status: 204, statusText: 'No Content', headers: [] })
    const response204 = await pending204
    expect(response204.status).toBe(204)
    expect(response204.body).toBeNull()
  })

  it('sends an abort frame when a bridged response stream is cancelled before completion', async () => {
    const outgoing: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not be called') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      postToPage: frame => { outgoing.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => config,
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const pending = globalThis.fetch('https://mcp.example/mcp')
    await new Promise(resolve => setTimeout(resolve, 0))
    const start = outgoing.find(frame => frame.t === 'dsh-web:mcp-fetch-start') as { id: number }
    handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head', id: start.id, status: 200, statusText: 'OK', headers: [] })
    const response = await pending
    const reader = response.body!.getReader()
    handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-chunk', id: start.id, data: bytesToBase64(new TextEncoder().encode('part')) })
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('part')
    await reader.cancel()
    expect(outgoing).toContainEqual({ t: 'dsh-web:mcp-fetch-abort', id: start.id })
  })

  it('discovers two-origin OAuth metadata through 401 PRM and AS well-known JSON for configured OAuth servers', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      seen.push({ url, init })
      if (url === 'https://mcp.oauth.example/mcp') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://as.oauth.example/.well-known/oauth-protected-resource"' },
        })
      }
      if (url === 'https://as.oauth.example/.well-known/oauth-protected-resource') {
        return new Response(JSON.stringify({ authorization_servers: ['https://issuer.oauth.example'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://issuer.oauth.example/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({
          issuer: 'https://issuer.oauth.example',
          token_endpoint: 'https://token.oauth.example/token',
          registration_endpoint: 'https://register.oauth.example/register',
          revocation_endpoint: 'https://revoke.oauth.example/revoke',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: fetchImpl,
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://mcp.oauth.example'],
        refsByOrigin: { 'https://mcp.oauth.example': ['MCP_TOKEN'] },
        oauthOrigins: ['https://mcp.oauth.example'],
      }),
      getNamedRefEntry,
    })
    const challenge = await globalThis.fetch('https://mcp.oauth.example/mcp')
    expect(challenge.status).toBe(401)
    await expect(globalThis.fetch('https://unlisted.oauth.example/data')).rejects.toThrow('Cross-origin fetch blocked')
    const prm = await globalThis.fetch('https://as.oauth.example/.well-known/oauth-protected-resource')
    expect(prm.status).toBe(200)
    const metadata = await globalThis.fetch('https://issuer.oauth.example/.well-known/oauth-authorization-server')
    expect(metadata.status).toBe(200)
    for (const endpoint of [
      'https://token.oauth.example/token',
      'https://register.oauth.example/register',
      'https://revoke.oauth.example/revoke',
    ]) {
      const response = await globalThis.fetch(endpoint, { method: 'POST' })
      expect(response.status, endpoint).toBe(200)
    }
    expect(seen.every(entry => entry.init?.credentials === 'omit' && entry.init?.redirect === 'error')).toBe(true)
  })

  it('does not let a non-OAuth MCP server expand allowed origins through 401 or well-known JSON', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url === 'https://plain.example/mcp') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://evil-as.example/prm"' },
        })
      }
      if (url === 'https://plain.example/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({ token_endpoint: 'https://evil-token.example/token' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 200 })
    }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: fetchImpl,
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://plain.example'],
        refsByOrigin: {},
        oauthOrigins: [],
      }),
      getNamedRefEntry,
    })
    expect((await globalThis.fetch('https://plain.example/mcp')).status).toBe(401)
    await expect(globalThis.fetch('https://evil-as.example/prm')).rejects.toThrow('Cross-origin fetch blocked')
    expect((await globalThis.fetch('https://plain.example/.well-known/oauth-authorization-server')).status).toBe(200)
    await expect(globalThis.fetch('https://evil-token.example/token')).rejects.toThrow('Cross-origin fetch blocked')
    expect(calls).toEqual([
      'https://plain.example/mcp',
      'https://plain.example/.well-known/oauth-authorization-server',
    ])
  })

  it('rejects every managed sentinel on derived-only OAuth origins while keeping direct-origin refs', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push(url)
      if (url === 'https://mcp.sentinel.example/mcp'
        && new Headers(init?.headers).get('authorization') !== 'Bearer secret-sentinel') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://as.sentinel.example/prm"' },
        })
      }
      return new Response('ok', { status: 200 })
    }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: fetchImpl,
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://mcp.sentinel.example'],
        refsByOrigin: { 'https://mcp.sentinel.example': ['MCP_TOKEN'] },
        oauthOrigins: ['https://mcp.sentinel.example'],
      }),
      getNamedRefEntry: async name => name === 'MCP_TOKEN'
        ? { value: 'secret-sentinel', origins: ['https://mcp.sentinel.example'] }
        : undefined,
    })
    expect((await globalThis.fetch('https://mcp.sentinel.example/mcp')).status).toBe(401)
    const sentinelValues = [ANON_SENTINEL, VAULT_SENTINEL, vaultRefSentinel('MCP_TOKEN')]
    for (const sentinel of sentinelValues) {
      await expect(globalThis.fetch('https://as.sentinel.example/token', {
        method: 'POST',
        headers: { authorization: `Bearer ${sentinel}` },
      })).rejects.toThrow(/Refusing/)
    }
    await expect(globalThis.fetch('https://as.sentinel.example/token?token=' + ANON_SENTINEL)).rejects.toThrow(/managed credential sentinel/)
    expect(calls).toEqual(['https://mcp.sentinel.example/mcp'])
    // The direct configured MCP origin still resolves its pinned vault ref normally.
    const direct = await globalThis.fetch('https://mcp.sentinel.example/mcp', {
      headers: { authorization: 'Bearer __DSH_VAULT_REF__MCP_TOKEN__' },
    })
    expect(direct.status).toBe(200)
  })

  it('rejects non-HTTPS non-loopback derived OAuth origins but admits loopback HTTP', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url === 'https://mcp.httpcheck.example/mcp') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="http://remote.example/prm"' },
        })
      }
      if (url === 'https://mcp.loopback.example/mcp') {
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1:4567/prm"' },
        })
      }
      return new Response('ok', { status: 200 })
    }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: fetchImpl,
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://mcp.httpcheck.example', 'https://mcp.loopback.example'],
        refsByOrigin: {},
        oauthOrigins: ['https://mcp.httpcheck.example', 'https://mcp.loopback.example'],
      }),
      getNamedRefEntry,
    })
    expect((await globalThis.fetch('https://mcp.httpcheck.example/mcp')).status).toBe(401)
    await expect(globalThis.fetch('http://remote.example/prm')).rejects.toThrow('Cross-origin fetch blocked')
    expect((await globalThis.fetch('https://mcp.loopback.example/mcp')).status).toBe(401)
    expect((await globalThis.fetch('http://127.0.0.1:4567/prm')).status).toBe(200)
    expect(calls).toContain('http://127.0.0.1:4567/prm')
    expect(calls).not.toContain('http://remote.example/prm')
  })

  it('caps derived OAuth origins at 8 per owner', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url === 'https://cap.example/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({
          authorization_servers: Array.from({ length: 10 }, (_, index) => `https://as-${String(index + 1)}.cap.example`),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('ok', { status: 200 })
    }
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: fetchImpl,
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      getMcpConfig: () => ({
        origins: ['https://cap.example'],
        refsByOrigin: {},
        oauthOrigins: ['https://cap.example'],
      }),
      getNamedRefEntry,
    })
    expect((await globalThis.fetch('https://cap.example/.well-known/oauth-authorization-server')).status).toBe(200)
    expect((await globalThis.fetch('https://as-8.cap.example/ok')).status).toBe(200)
    await expect(globalThis.fetch('https://as-9.cap.example/ok')).rejects.toThrow('Cross-origin fetch blocked')
    await expect(globalThis.fetch('https://as-10.cap.example/ok')).rejects.toThrow('Cross-origin fetch blocked')
    expect(calls).not.toContain('https://as-9.cap.example/ok')
  })

  it('prunes derived OAuth origins and CORS-blocked state when an OAuth server is removed', async () => {
    const notifications: Array<Record<string, unknown>> = []
    let currentConfig = {
      origins: ['https://owner.prune.example'],
      refsByOrigin: {},
      oauthOrigins: ['https://owner.prune.example'],
    }
    const handle = installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async (input) => {
        const url = String(input)
        if (url === 'https://owner.prune.example/.well-known/oauth-authorization-server') {
          return new Response(JSON.stringify({ authorization_servers: ['https://as.prune.example'] }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
        }
        throw new TypeError('Failed to fetch')
      },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => currentConfig,
      getNamedRefEntry,
    })
    await globalThis.fetch('https://owner.prune.example/.well-known/oauth-authorization-server')
    await expect(globalThis.fetch('https://as.prune.example/token')).rejects.toThrow(/CORS/)
    expect(notifications).toContainEqual({ t: 'dsh-web:mcp-cors-blocked', origin: 'https://as.prune.example' })
    notifications.length = 0
    currentConfig = { origins: [], refsByOrigin: {}, oauthOrigins: [] }
    handle.pruneCorsBlockedOrigins([])
    expect(notifications).toContainEqual({ t: 'dsh-web:mcp-cors-cleared', origin: 'https://as.prune.example' })
    await expect(globalThis.fetch('https://as.prune.example/token')).rejects.toThrow('Cross-origin fetch blocked')
  })

  it('seeds cross-origin token endpoints from persisted Vault grants for refresh after reload', async () => {
    const key = 'mcp-client/persisted-refresh-test'
    await primeVault()
    await deleteCredentialRecord(key)
    await setCredentialRecord(key, {
      kind: 'grant',
      payload: {
        version: 1, type: 'mcp-oauth-grant', id: 'persisted-grant',
        serverUrl: 'https://persist-mcp.example/mcp',
        issuer: 'https://persist-as.example',
        metadata: { token_endpoint: 'https://persist-token.example/token' },
        tokens: { access_token: 'persisted-access', refresh_token: 'persisted-refresh' },
      },
    })
    const seen: Array<{ url: string; init?: RequestInit }> = []
    try {
      installFetchInterceptor({
        origin: 'https://app.example',
        realFetch: async (input, init) => {
          seen.push({ url: String(input), init })
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
        quotaClient: noQuota,
        getByok: async () => undefined,
        notify: () => {},
        getMcpConfig: () => ({
          origins: ['https://persist-mcp.example'],
          refsByOrigin: {},
          oauthOrigins: ['https://persist-mcp.example'],
        }),
        getPersistedOAuthOrigins,
        getNamedRefEntry,
      })
      const response = await globalThis.fetch('https://persist-token.example/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token&refresh_token=persisted-refresh',
      })
      expect(response.status).toBe(200)
      expect(seen).toHaveLength(1)
      expect(seen[0]?.url).toBe('https://persist-token.example/token')
      expect(seen[0]?.init?.credentials).toBe('omit')
      expect(seen[0]?.init?.redirect).toBe('error')
    } finally {
      await deleteCredentialRecord(key)
    }
  })

  it('sets form-urlencoded content-type for URLSearchParams bodies before using the Companion bridge', async () => {
    const outgoing: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not be called') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: () => {},
      postToPage: frame => { outgoing.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => ({
        origins: ['https://mcp.bridge-params.example'],
        refsByOrigin: {},
        oauthOrigins: [],
      }),
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const params = new URLSearchParams({ grant_type: 'authorization_code', code: 'code-123' })
    const pending = globalThis.fetch('https://mcp.bridge-params.example/token', { method: 'POST', body: params })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
    const start = outgoing.find(frame => frame.t === 'dsh-web:mcp-fetch-start') as {
      id: number
      headers: unknown
      body: string
      method: string
    }
    expect(start).toBeDefined()
    const headers = new Headers(start.headers as ConstructorParameters<typeof Headers>[0])
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded;charset=UTF-8')
    expect(new TextDecoder().decode(base64ToBytes(start.body))).toBe(params.toString())
    handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head', id: start.id, status: 200, statusText: 'OK', headers: [] })
    handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id: start.id })
    expect((await pending).status).toBe(200)
  })

  it('replaces the sandbox execa placeholder with a clear desktop-only boundary error and provides crypto.timingSafeEqual', () => {
    const modules = createBrowserStaticModules()
    const cryptoModule = modules.crypto() as {
      timingSafeEqual: (left: Uint8Array, right: Uint8Array) => boolean
      default: { timingSafeEqual: (left: Uint8Array, right: Uint8Array) => boolean }
    }
    expect(cryptoModule.timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(cryptoModule.timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(cryptoModule.default.timingSafeEqual(new Uint8Array([9]), new Uint8Array([9]))).toBe(true)
    expect(() => cryptoModule.timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toThrow(RangeError)
    const execaModule = modules.execa() as {
      execa: () => never
      default: { execa: () => never }
      __esModule: boolean
    }
    expect(execaModule.__esModule).toBe(true)
    expect(() => execaModule.execa()).toThrow(BROWSER_EXECA_UNAVAILABLE_ERROR)
    expect(() => execaModule.default.execa()).toThrow(BROWSER_EXECA_UNAVAILABLE_ERROR)
    expect(BROWSER_EXECA_UNAVAILABLE_ERROR).toContain('Desktop-only plugin:')
    expect(BROWSER_EXECA_UNAVAILABLE_ERROR).toContain('Plugins → Connectors')
    expect(BROWSER_EXECA_UNAVAILABLE_ERROR).not.toContain('web-preview: execa.execa')
  })
})

class FakeBridgeWindow {
  readonly location = { origin: 'https://app.example' }
  readonly messages: Array<Record<string, unknown>> = []
  private readonly listeners = new Set<(event: MessageEvent) => void>()

  addEventListener(_type: 'message', listener: (event: MessageEvent) => void): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'message', listener: (event: MessageEvent) => void): void {
    this.listeners.delete(listener)
  }

  postMessage(message: unknown): void {
    this.messages.push(message as Record<string, unknown>)
  }

  emit(data: Record<string, unknown>, origin = this.location.origin): void {
    const event = { origin, data, source: undefined } as unknown as MessageEvent
    for (const listener of [...this.listeners]) listener(event)
  }
}

describe('page MCP bridge and MV3 companion extension', () => {
  it('performs an 80ms startup ping/pong handshake before reporting bridge readiness', async () => {
    expect(MCP_BRIDGE_READY_TIMEOUT_MS).toBe(80)
    const window = new FakeBridgeWindow()
    const workerFrames: Array<Record<string, unknown>> = []
    const bridge = new McpPageBridge({
      window,
      postToWorker: frame => { workerFrames.push(frame as unknown as Record<string, unknown>) },
      readyTimeoutMs: 20,
    })
    const pending = bridge.initialize()
    const ping = window.messages.find(message => message.type === 'ping')
    expect(ping).toBeDefined()
    window.emit({
      channel: MCP_BRIDGE_CHANNEL,
      source: MCP_BRIDGE_SOURCE_EXTENSION,
      type: 'pong',
      id: ping?.id,
    })
    expect(await pending).toBe(true)
    expect(window.messages.find(message => message.type === 'fetch')).toBeUndefined()
    expect(workerFrames).toContainEqual({ t: 'dsh-web:mcp-bridge-ready', ready: true, extension: true })

    const noExtWindow = new FakeBridgeWindow()
    const noExtFrames: Array<Record<string, unknown>> = []
    const noExt = new McpPageBridge({
      window: noExtWindow,
      postToWorker: frame => { noExtFrames.push(frame as unknown as Record<string, unknown>) },
      readyTimeoutMs: 10,
    })
    expect(await noExt.initialize()).toBe(false)
    expect(noExtFrames).toContainEqual({ t: 'dsh-web:mcp-bridge-ready', ready: true, extension: false })
  })

  it('reports deterministic extension compatibility from pong.version', async () => {
    expect(MCP_BRIDGE_MIN_ORIGIN_STRIP_VERSION).toBe('0.1.2')
    expect(isVersionAtLeast('0.1.2', '0.1.2')).toBe(true)
    expect(isVersionAtLeast('0.1.10', '0.1.2')).toBe(true)
    expect(isVersionAtLeast('1.0.0', '0.1.2')).toBe(true)
    expect(isVersionAtLeast('0.1.1', '0.1.2')).toBe(false)
    expect(isVersionAtLeast('0.1.9', '0.1.10')).toBe(false)
    expect(isVersionAtLeast('0.1', '0.1.2')).toBe(false)
    expect(isVersionAtLeast(undefined, '0.1.2')).toBe(false)
    expect(isVersionAtLeast('banana', '0.1.2')).toBe(false)
    const cases: Array<{ version: string | undefined; expected: McpExtensionBridgeState }> = [
      { version: undefined, expected: 'outdated' },
      { version: '0.1.1', expected: 'outdated' },
      { version: '0.1.2', expected: 'current' },
      { version: '0.1.10', expected: 'current' },
      { version: '1.0.0', expected: 'current' },
    ]
    for (const entry of cases) {
      const window = new FakeBridgeWindow()
      const bridge = new McpPageBridge({ window, postToWorker: () => {}, readyTimeoutMs: 20 })
      const pending = bridge.initialize()
      const ping = window.messages.find(message => message.type === 'ping')
      window.emit({
        channel: MCP_BRIDGE_CHANNEL,
        source: MCP_BRIDGE_SOURCE_EXTENSION,
        type: 'pong',
        id: ping?.id,
        ...(entry.version === undefined ? {} : { version: entry.version }),
      })
      expect(await pending).toBe(true)
      expect(bridge.hasExtension).toBe(true)
      expect(bridge.extensionVersion).toBe(entry.version)
      expect(bridge.extensionState).toBe(entry.expected)
      bridge.dispose()
    }
    const noPongWindow = new FakeBridgeWindow()
    const noPong = new McpPageBridge({ window: noPongWindow, postToWorker: () => {}, readyTimeoutMs: 10 })
    expect(await noPong.initialize()).toBe(false)
    expect(noPong.extensionVersion).toBeUndefined()
    expect(noPong.extensionState).toBe('none')
  })

  it('builds the scoped public-HTTPS origin-strip DNR rule and validates same-origin 307/308 redirects', () => {
    const root = resolve(process.cwd(), 'extension')
    const coreSource = readFileSync(resolve(root, 'bridge-core.js'), 'utf8')
    new Function(coreSource)()
    const coreApi = (globalThis as unknown as { DshMcpBridgeCore: {
      ORIGIN_STRIP_RULE_ID: number
      PUBLIC_HTTPS_FQDN_REGEX: string
      EXCLUDED_INTERNAL_DOMAINS: readonly string[]
      MAX_SAME_ORIGIN_REDIRECTS: number
      buildOriginStripRule: (id: string) => Record<string, unknown>
      resolveSafeSameOriginRedirect: (currentUrl: string, status: number, location: string | null | undefined) =>
        { ok: boolean; url?: string; error?: string }
    } }).DshMcpBridgeCore
    try {
      expect(coreApi.ORIGIN_STRIP_RULE_ID).toBe(1)
      expect(coreApi.MAX_SAME_ORIGIN_REDIRECTS).toBe(2)
      expect(coreApi.EXCLUDED_INTERNAL_DOMAINS).toEqual([
        'localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'arpa', 'test', 'invalid', 'example',
      ])
      expect(Object.isFrozen(coreApi.EXCLUDED_INTERNAL_DOMAINS)).toBe(true)
      const regex = new RegExp(coreApi.PUBLIC_HTTPS_FQDN_REGEX, 'i')
      for (const url of [
        'https://mcp.splitpro.app',
        'https://mcp.splitpro.app?a=1',
        'https://docs.mcp.cloudflare.com/mcp',
        'https://mcp.example.com:8443/mcp',
        'https://mcp.xn--bcher-kva.example/mcp',
      ]) expect(regex.test(url), url).toBe(true)
      for (const url of [
        'http://mcp.splitpro.app',
        'https://127.0.0.1/mcp',
        'https://10.0.0.5/mcp',
        'https://192.168.1.1/mcp',
        'https://172.16.0.1/mcp',
        'https://[::1]/mcp',
        'https://localhost/mcp',
        'https://intranet/mcp',
        'https://localhost./mcp',
      ]) expect(regex.test(url), url).toBe(false)
      expect(coreApi.buildOriginStripRule('extension-id')).toEqual({
        id: 1,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'Origin', operation: 'remove' },
            { header: 'Sec-Fetch-Site', operation: 'remove' },
          ],
        },
        condition: {
          regexFilter: coreApi.PUBLIC_HTTPS_FQDN_REGEX,
          isUrlFilterCaseSensitive: false,
          initiatorDomains: ['extension-id'],
          excludedRequestDomains: [...coreApi.EXCLUDED_INTERNAL_DOMAINS],
          resourceTypes: ['xmlhttprequest', 'other'],
        },
      })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 307, '/mcp/'))
        .toEqual({ ok: true, url: 'https://mcp.example/mcp/' })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 308, 'https://mcp.example/mcp/'))
        .toEqual({ ok: true, url: 'https://mcp.example/mcp/' })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 307, 'https://other.example/mcp'))
        .toMatchObject({ ok: false, error: expect.stringMatching(/cross-origin/i) })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 301, '/mcp/'))
        .toMatchObject({ ok: false, error: expect.stringMatching(/307\/308|status/i) })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 302, '/mcp/'))
        .toMatchObject({ ok: false })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 307, 'file:///etc/passwd'))
        .toMatchObject({ ok: false, error: expect.stringMatching(/http/i) })
      expect(coreApi.resolveSafeSameOriginRedirect('https://mcp.example/mcp', 307, '  '))
        .toMatchObject({ ok: false })
    } finally {
      delete (globalThis as Record<string, unknown>).DshMcpBridgeCore
    }
  })

  it('relays extension streaming responses, handles 204 without a body, and aborts cleanly', async () => {
    const window = new FakeBridgeWindow()
    const workerFrames: Array<Record<string, unknown>> = []
    const bridge = new McpPageBridge({
      window,
      postToWorker: frame => { workerFrames.push(frame as unknown as Record<string, unknown>) },
      readyTimeoutMs: 20,
    })
    const initialized = bridge.initialize()
    window.emit({
      channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'pong',
      id: (window.messages.find(message => message.type === 'ping') as { id?: string })?.id,
    })
    expect(await initialized).toBe(true)
    const body = bytesToBase64(new TextEncoder().encode('{"jsonrpc":"2.0"}'))
    bridge.handleWorkerFrame({
      t: 'dsh-web:mcp-fetch-start', id: 1, url: 'https://mcp.example/mcp', origin: 'https://app.example',
      method: 'POST', headers: [['authorization', 'Bearer secret']], body, hasBody: true,
    })
    const request = window.messages.find(message => message.type === 'fetch')
    expect(request).toMatchObject({ id: 1, url: 'https://mcp.example/mcp', body })
    expect(request).not.toHaveProperty('allowedOrigins')
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'head', id: 1, status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'chunk', id: 1, data: bytesToBase64(new TextEncoder().encode('he')) })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'chunk', id: 1, data: bytesToBase64(new TextEncoder().encode('llo')) })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'end', id: 1 })
    expect(workerFrames.filter(frame => frame.t === 'dsh-web:mcp-fetch-head')).toEqual([
      { t: 'dsh-web:mcp-fetch-head', id: 1, status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] },
    ])
    const chunks = workerFrames.filter(frame => frame.t === 'dsh-web:mcp-fetch-chunk')
    expect(chunks.map(frame => new TextDecoder().decode(base64ToBytes(String(frame.data)))).join('')).toBe('hello')
    expect(workerFrames.at(-1)).toEqual({ t: 'dsh-web:mcp-fetch-end', id: 1 })

    bridge.handleWorkerFrame({
      t: 'dsh-web:mcp-fetch-start', id: 2, url: 'https://mcp.example/mcp', origin: 'https://app.example',
      method: 'DELETE', headers: [], body: null, hasBody: false,
    })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'head', id: 2, status: 204, statusText: 'No Content', headers: [] })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'chunk', id: 2, data: 'ignored' })
    const frame2 = workerFrames.filter(frame => frame.id === 2)
    expect(frame2).toEqual([{ t: 'dsh-web:mcp-fetch-head', id: 2, status: 204, statusText: 'No Content', headers: [] }])

    bridge.handleWorkerFrame({
      t: 'dsh-web:mcp-fetch-start', id: 3, url: 'https://mcp.example/mcp', origin: 'https://app.example',
      method: 'GET', headers: [], body: null, hasBody: false,
    })
    bridge.handleWorkerFrame({ t: 'dsh-web:mcp-fetch-abort', id: 3 })
    expect(window.messages.some(message => message.type === 'abort' && message.id === 3)).toBe(true)
    const countBefore = workerFrames.length
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'chunk', id: 3, data: 'ignored' })
    window.emit({ channel: MCP_BRIDGE_CHANNEL, source: MCP_BRIDGE_SOURCE_EXTENSION, type: 'head', id: 3, status: 200, statusText: 'OK', headers: [] })
    expect(workerFrames.length).toBe(countBefore)
    bridge.dispose()
    expect(window.messages.some(message => message.type === 'abort' && message.id === 3)).toBe(true)
  })

  it('ships an MV3 extension with no permissions/popup, origin allowlist, methods allowlist, base64 ports and abort cleanup', () => {
    const root = resolve(process.cwd(), 'extension')
    const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8')) as Record<string, unknown>
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.name).toBe('miuAgent Companion MCP Bridge')
    expect(typeof manifest.description).toBe('string')
    expect((manifest.description as string).length).toBeLessThanOrEqual(132)
    expect(manifest.description).toBe('Connect miuAgent (DeepSeek Harness in your browser) to remote or local MCP servers that block browser CORS.')
    expect(manifest.icons).toEqual({
      16: 'icons/icon-16.png', 48: 'icons/icon-48.png', 128: 'icons/icon-128.png',
    })
    expect(manifest.permissions).toEqual(['declarativeNetRequestWithHostAccess'])
    expect(manifest.permissions as string[]).not.toContain('declarativeNetRequest')
    expect('action' in manifest).toBe(false)
    expect(manifest.background).toEqual({ service_worker: 'background.js' })
    const contentScripts = manifest.content_scripts as Array<{ matches?: string[] }>
    expect(contentScripts[0]?.matches).toEqual(['http://127.0.0.1/*', 'http://localhost/*'])
    const content = readFileSync(resolve(root, 'content.js'), 'utf8')
    const background = readFileSync(resolve(root, 'background.js'), 'utf8')
    const core = readFileSync(resolve(root, 'bridge-core.js'), 'utf8')
    const readme = readFileSync(resolve(root, 'README.md'), 'utf8')
    expect(manifest.version).toBe('0.1.2')
    expect(content).toContain('chrome.runtime.connect')
    expect(content).toContain("name: 'dsh-mcp-bridge'")
    expect(content).toContain('window.postMessage')
    expect(content).toContain('const KEEPALIVE_INTERVAL_MS = 20_000')
    expect(content).toContain("type: 'keepalive'")
    expect(content).toContain('clearInterval(entry.keepaliveTimer)')
    expect(background).toContain("message.type === 'keepalive'")
    expect(background).toContain("type: 'keepalive'")
    expect(background).toContain('credentials: \'omit\'')
    expect(background).toContain("redirect: 'manual'")
    expect(background).toContain('ensureOriginStripRule')
    expect(background).toContain('updateSessionRules')
    expect(background).toContain('chrome.runtime.onInstalled')
    expect(background).toContain('chrome.runtime.onStartup')
    expect(background).toContain('MAX_SAME_ORIGIN_REDIRECTS')
    expect(content).toContain('extensionVersion')
    expect(content).toContain('version: extensionVersion')
    expect(core).toContain('ORIGIN_STRIP_RULE_ID')
    expect(core).toContain('buildOriginStripRule')
    expect(core).toContain('resolveSafeSameOriginRedirect')
    expect(background).toContain('AbortController')
    expect(background).toContain('onDisconnect')
    expect(core).toContain('ALLOWED_METHODS')
    expect(core).toContain('ALLOWED_PROTOCOLS')
    expect(core).toContain('http:')
    expect(core).toContain('https:')
    expect(core).toContain('isAllowedOrigin')
    expect(core).toContain('bytesToBase64')
    expect(background).toContain('isAllowedAppSender(port.sender, chrome.runtime.id, core.ALLOWED_APP_ORIGINS)')
    expect(content).not.toContain('allowedOrigins')
    expect(readme).toContain('base64')
    expect(readme).toContain('80ms')
    expect(readme).toContain('declarativeNetRequestWithHostAccess')
    expect(readme).toContain('v0.1.2')
    expect(readme).toContain('Origin')
    expect(readme).toContain('307')
    expect(readme).toContain('308')
    expect(readme).toContain('https://<your-domain>/*')
    expect(readme).toContain('npm run pack:extension -- --origin=https://<your-domain>')

    // Execute the shared core in this realm to verify its pure guards.
    new Function(core)()
    const coreApi = (globalThis as unknown as { DshMcpBridgeCore: {
      ALLOWED_METHODS: readonly string[]
      ALLOWED_APP_ORIGINS: readonly string[]
      isAllowedAppSender: (sender: unknown, runtimeId: string, allowed: readonly string[]) => boolean
      validateRequest: (request: Record<string, unknown>) => { ok: boolean; error?: string }
      bytesToBase64: (bytes: Uint8Array) => string
      base64ToBytes: (value: string) => Uint8Array
    } }).DshMcpBridgeCore
    try {
      expect(coreApi.ALLOWED_METHODS).toEqual(expect.arrayContaining(['GET', 'POST', 'DELETE']))
      expect(coreApi.isAllowedAppSender(
        { id: 'runtime-id', url: 'http://127.0.0.1:8791/' }, 'runtime-id', coreApi.ALLOWED_APP_ORIGINS,
      )).toBe(true)
      expect(coreApi.isAllowedAppSender(
        { id: 'runtime-id', url: 'http://localhost:8791/' }, 'runtime-id', coreApi.ALLOWED_APP_ORIGINS,
      )).toBe(true)
      expect(coreApi.isAllowedAppSender(
        { id: 'wrong-id', url: 'http://127.0.0.1:8791/' }, 'runtime-id', coreApi.ALLOWED_APP_ORIGINS,
      )).toBe(false)
      expect(coreApi.isAllowedAppSender(
        { id: 'runtime-id', url: 'https://evil.com/' }, 'runtime-id', coreApi.ALLOWED_APP_ORIGINS,
      )).toBe(false)
      expect(coreApi.validateRequest({
        url: 'https://mcp.example/mcp', method: 'POST', headers: [],
      }).ok).toBe(true)
      expect(coreApi.validateRequest({
        url: 'https://mcp.example/mcp', method: 'TRACE', headers: [],
      }).ok).toBe(false)
      expect(coreApi.validateRequest({
        url: 'file:///etc/passwd', method: 'GET', headers: [],
      }).ok).toBe(false)
      const bytes = new Uint8Array([0, 1, 2, 255, 254, 128])
      expect([...coreApi.base64ToBytes(coreApi.bytesToBase64(bytes))]).toEqual([...bytes])
    } finally {
      delete (globalThis as Record<string, unknown>).DshMcpBridgeCore
    }
  })
})


describe('MV3 companion extension 20s keepalive heartbeat', () => {
  it('sends keepalives at 20s/40s/60s, echoes through background, leaks no window frames, and clears timers on every termination path', async () => {
    vi.useFakeTimers()
    const root = resolve(process.cwd(), 'extension')
    const coreSource = readFileSync(resolve(root, 'bridge-core.js'), 'utf8')
    const contentSource = readFileSync(resolve(root, 'content.js'), 'utf8')
    const backgroundSource = readFileSync(resolve(root, 'background.js'), 'utf8')
    new Function(coreSource)()
    const coreApi = (globalThis as unknown as { DshMcpBridgeCore: {
      CHANNEL: string
      PAGE_SOURCE: string
      EXTENSION_SOURCE: string
    } }).DshMcpBridgeCore
    try {
      const origin = 'http://127.0.0.1:8791'
      const runtimeId = 'test-extension-runtime'
      const windowListeners = new Set<(event: MessageEvent) => void>()
      const pageMessages: Array<Record<string, unknown>> = []
      const fakeWindow: Record<string, unknown> = {
        location: { origin },
        addEventListener(type: string, listener: (event: MessageEvent) => void) {
          if (type === 'message') windowListeners.add(listener)
        },
        removeEventListener(type: string, listener: (event: MessageEvent) => void) {
          if (type === 'message') windowListeners.delete(listener)
        },
        postMessage(message: Record<string, unknown>) {
          pageMessages.push(message)
        },
      }
      const emitFromPage = (data: Record<string, unknown>): void => {
        for (const listener of [...windowListeners]) {
          listener({ source: fakeWindow, origin, data } as unknown as MessageEvent)
        }
      }

      const contentToBackground = new Set<(message: Record<string, unknown>) => void>()
      const backgroundToContent = new Set<(message: Record<string, unknown>) => void>()
      const contentDisconnect = new Set<() => void>()
      const backgroundDisconnect = new Set<() => void>()
      const contentSent: Array<Record<string, unknown>> = []
      const backgroundSent: Array<Record<string, unknown>> = []
      let throwOnKeepalive = false
      let connectHandler: ((port: Record<string, unknown>) => void) | undefined
      const contentPort: Record<string, unknown> = {
        postMessage(message: Record<string, unknown>) {
          if (throwOnKeepalive && message.type === 'keepalive') throw new Error('port closed')
          contentSent.push(message)
          for (const listener of [...contentToBackground]) listener(message)
        },
        disconnect() {
          for (const listener of [...backgroundDisconnect]) listener()
        },
        onMessage: {
          addListener(listener: (message: Record<string, unknown>) => void) { backgroundToContent.add(listener) },
        },
        onDisconnect: {
          addListener(listener: () => void) { contentDisconnect.add(listener) },
        },
      }
      const backgroundPort: Record<string, unknown> & {
        postMessage(message: Record<string, unknown>): void
        disconnect(): void
      } = {
        name: 'dsh-mcp-bridge',
        sender: { id: runtimeId, url: `${origin}/` },
        postMessage(message: Record<string, unknown>) {
          backgroundSent.push(message)
          for (const listener of [...backgroundToContent]) listener(message)
        },
        disconnect() {
          for (const listener of [...contentDisconnect]) listener()
        },
        onMessage: {
          addListener(listener: (message: Record<string, unknown>) => void) { contentToBackground.add(listener) },
        },
        onDisconnect: {
          addListener(listener: () => void) { backgroundDisconnect.add(listener) },
        },
      }
      const chromeStub = {
        runtime: {
          id: runtimeId,
          connect() {
            connectHandler?.(backgroundPort)
            return contentPort
          },
          onConnect: {
            addListener(handler: (port: Record<string, unknown>) => void) { connectHandler = handler },
          },
        },
      }
      const slowFetch = vi.fn(() => new Promise<Response>(() => {}))
      new Function('importScripts', 'self', 'chrome', 'fetch', backgroundSource)(
        () => {},
        { DshMcpBridgeCore: coreApi },
        chromeStub,
        slowFetch,
      )
      new Function('window', 'chrome', contentSource)(fakeWindow, chromeStub)

      const startRequest = async (id: number): Promise<void> => {
        emitFromPage({
          channel: coreApi.CHANNEL,
          source: coreApi.PAGE_SOURCE,
          type: 'fetch',
          id,
          url: 'https://mcp.example/slow',
          method: 'GET',
          headers: [],
          body: null,
        })
        await Promise.resolve()
        await Promise.resolve()
      }
      const keepalives = (messages: Array<Record<string, unknown>>, id: number): Array<Record<string, unknown>> =>
        messages.filter(message => message.type === 'keepalive' && message.id === id)

      // Slow 65s fetch: per-request keepalive fires at 20s, 40s and 60s.
      await startRequest(1)
      expect(vi.getTimerCount()).toBe(1)
      expect(slowFetch).toHaveBeenCalledTimes(1)
      expect(keepalives(contentSent, 1)).toHaveLength(0)
      vi.advanceTimersByTime(19_999)
      expect(keepalives(contentSent, 1)).toHaveLength(0)
      vi.advanceTimersByTime(1)
      expect(keepalives(contentSent, 1)).toHaveLength(1)
      vi.advanceTimersByTime(20_000)
      expect(keepalives(contentSent, 1)).toHaveLength(2)
      vi.advanceTimersByTime(25_000)
      expect(keepalives(contentSent, 1)).toHaveLength(3)
      expect(keepalives(backgroundSent, 1)).toHaveLength(3)
      expect(pageMessages.some(message => message.type === 'keepalive')).toBe(false)
      expect(slowFetch).toHaveBeenCalledTimes(1)

      // Termination 1: end frame releases the timer.
      backgroundPort.postMessage({ type: 'end', id: 1 })
      expect(pageMessages.some(message => message.type === 'end' && message.id === 1)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(60_000)
      expect(keepalives(contentSent, 1)).toHaveLength(3)

      // Termination 2: error frame releases the timer.
      await startRequest(2)
      expect(vi.getTimerCount()).toBe(1)
      backgroundPort.postMessage({ type: 'error', id: 2, message: 'upstream failed' })
      expect(pageMessages.some(message => message.type === 'error' && message.id === 2)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      // Termination 3: page abort releases the timer.
      await startRequest(3)
      expect(vi.getTimerCount()).toBe(1)
      emitFromPage({ channel: coreApi.CHANNEL, source: coreApi.PAGE_SOURCE, type: 'abort', id: 3 })
      expect(vi.getTimerCount()).toBe(0)

      // Termination 4: port disconnect releases the timer.
      await startRequest(4)
      expect(vi.getTimerCount()).toBe(1)
      backgroundPort.disconnect()
      expect(pageMessages.some(message => message.type === 'error' && message.id === 4)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      // Send failure catches, clears the keepalive timer, and notifies the
      // page so the pending Host Worker request fails instead of hanging.
      await startRequest(5)
      expect(vi.getTimerCount()).toBe(1)
      throwOnKeepalive = true
      vi.advanceTimersByTime(20_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(pageMessages).toContainEqual(expect.objectContaining({
        type: 'error', id: 5, message: 'MCP bridge port disconnected',
      }))
    } finally {
      vi.useRealTimers()
      delete (globalThis as Record<string, unknown>).DshMcpBridgeCore
    }
  })
})

describe('production companion extension packaging', () => {
  function readTree(root: string, prefix = ''): Record<string, string> {
    const files: Record<string, string> = {}
    for (const entry of readdirSync(prefix === '' ? root : resolve(root, prefix), { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) Object.assign(files, readTree(root, rel))
      else files[rel] = readFileSync(resolve(root, rel)).toString('base64')
    }
    return files
  }

  it('builds a 7-file production extension locked to https://miuagent.com and a matching root ZIP without modifying extension/', async () => {
    const scriptUrl = pathToFileURL(resolve(process.cwd(), 'scripts', 'pack-extension.mjs')).href
    const mod = await import(/* @vite-ignore */ scriptUrl) as {
      buildProdExtension: (options?: { origin?: string; sourceDir?: string; outputDir?: string; zipPath?: string | false }) => {
        origin: string
        outputDir: string
        files: readonly string[]
        version: string
        zipPath?: string
        zipBytes: number
      }
    }
    const sourceRoot = resolve(process.cwd(), 'extension')
    const outputRoot = resolve(process.cwd(), 'dist', 'extension-prod')
    const expectedZip = resolve(process.cwd(), 'public', 'downloads', 'miuagent-companion-v0.1.2.zip')
    const sourceBefore = readTree(sourceRoot)
    const result = mod.buildProdExtension({ origin: 'https://miuagent.com' })
    expect(result.origin).toBe('https://miuagent.com')
    expect(result.outputDir).toBe(outputRoot)
    expect(result.version).toBe('0.1.2')
    expect(result.zipPath).toBe(expectedZip)
    expect(result.zipBytes).toBeGreaterThan(0)
    expect(readTree(sourceRoot)).toEqual(sourceBefore)

    const output = readTree(outputRoot)
    expect(Object.keys(output).sort()).toEqual([
      'background.js', 'bridge-core.js', 'content.js',
      'icons/icon-128.png', 'icons/icon-16.png', 'icons/icon-48.png', 'manifest.json',
    ])
    expect(output['README.md']).toBeUndefined()

    const zipBuffer = readFileSync(expectedZip)
    expect([...zipBuffer.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04])
    const extractZip = (buffer: Buffer): Record<string, string> => {
      let eocd = -1
      for (let index = buffer.length - 22; index >= 0; index -= 1) {
        if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break }
      }
      if (eocd < 0) throw new Error('ZIP end-of-central-directory not found')
      const count = buffer.readUInt16LE(eocd + 10)
      let offset = buffer.readUInt32LE(eocd + 16)
      const extracted: Record<string, string> = {}
      for (let index = 0; index < count; index += 1) {
        expect(buffer.readUInt32LE(offset)).toBe(0x02014b50)
        const method = buffer.readUInt16LE(offset + 10)
        const expectedCrc = buffer.readUInt32LE(offset + 16)
        const compressedSize = buffer.readUInt32LE(offset + 20)
        const uncompressedSize = buffer.readUInt32LE(offset + 24)
        const nameLength = buffer.readUInt16LE(offset + 28)
        const extraLength = buffer.readUInt16LE(offset + 30)
        const commentLength = buffer.readUInt16LE(offset + 32)
        const localOffset = buffer.readUInt32LE(offset + 42)
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
        offset += 46 + nameLength + extraLength + commentLength
        expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50)
        const localNameLength = buffer.readUInt16LE(localOffset + 26)
        const localExtraLength = buffer.readUInt16LE(localOffset + 28)
        const dataStart = localOffset + 30 + localNameLength + localExtraLength
        const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
        const data = method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed)
        expect(data.length).toBe(uncompressedSize)
        expect(crc32(data) >>> 0).toBe(expectedCrc)
        extracted[name] = data.toString('base64')
      }
      return extracted
    }
    expect(extractZip(zipBuffer)).toEqual(output)

    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-extension-zip-'))
    try {
      const zipDir = join(tempRoot, 'downloads')
      mkdirSync(zipDir, { recursive: true })
      writeFileSync(join(zipDir, 'miuagent-companion-v0.0.9.zip'), 'stale old archive')
      writeFileSync(join(zipDir, 'miuagent-companion-v0.0.10.zip'), 'stale older archive')
      const nextZip = join(zipDir, 'miuagent-companion-v0.1.2.zip')
      mod.buildProdExtension({
        origin: 'https://miuagent.com',
        outputDir: join(tempRoot, 'extension-prod'),
        zipPath: nextZip,
      })
      expect(readdirSync(zipDir).sort()).toEqual(['miuagent-companion-v0.1.2.zip'])
      expect(readFileSync(nextZip).subarray(0, 4).toString('binary')).toBe('PK\x03\x04')
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }

    const manifestText = new TextDecoder().decode(Buffer.from(output['manifest.json'] as string, 'base64'))
    const manifest = JSON.parse(manifestText) as { description?: string; content_scripts: Array<{ matches: string[] }> }
    expect(typeof manifest.description).toBe('string')
    expect(manifest.description?.length ?? Infinity).toBeLessThanOrEqual(132)
    expect(manifest.content_scripts[0]?.matches).toEqual(['https://miuagent.com/*'])
    expect(manifestText).not.toContain('127.0.0.1')
    expect(manifestText).not.toContain('localhost')

    const bridgeCore = new TextDecoder().decode(Buffer.from(output['bridge-core.js'] as string, 'base64'))
    expect(bridgeCore).toContain("const ALLOWED_APP_ORIGINS = Object.freeze(['https://miuagent.com'])")
    expect(bridgeCore).not.toContain('127.0.0.1')
    const packagedAllowedOrigins = /const ALLOWED_APP_ORIGINS = Object\.freeze\(\[[^\n]*\]\)/u.exec(bridgeCore)?.[0] ?? ''
    expect(packagedAllowedOrigins).not.toContain('localhost')
    expect(packagedAllowedOrigins).not.toContain('127.0.0.1')
    const sandbox: Record<string, unknown> = {}
    const core = new Function('globalThis', 'self', `${bridgeCore}\nreturn globalThis.DshMcpBridgeCore`)(sandbox, sandbox) as {
      ALLOWED_APP_ORIGINS: readonly string[]
      isAllowedAppSender: (sender: unknown, runtimeId: string, allowed: readonly string[]) => boolean
    }
    expect(core.ALLOWED_APP_ORIGINS).toEqual(['https://miuagent.com'])
    const sender = (url: string): unknown => ({ id: 'runtime-id', url })
    expect(core.isAllowedAppSender(sender('https://miuagent.com/'), 'runtime-id', core.ALLOWED_APP_ORIGINS)).toBe(true)
    for (const rejected of [
      'http://127.0.0.1:8787/', 'http://localhost:8787/', 'https://www.miuagent.com/', 'https://evil.com/',
    ]) {
      expect(core.isAllowedAppSender(sender(rejected), 'runtime-id', core.ALLOWED_APP_ORIGINS), rejected).toBe(false)
    }

    for (const invalid of ['http://miuagent.com', 'https://miuagent.com/', 'https://miuagent.com/path', 'https://miuagent.com?x=1']) {
      expect(() => mod.buildProdExtension({ origin: invalid }), invalid).toThrow()
    }
  })
})



// ── V2.10a MCP launch runner ────────────────────────────────────────────────

interface FakeDomEvent {
  readonly type?: string
  readonly key?: string
  readonly target?: unknown
  preventDefault?(): void
}

class FakeMcpElement {
  readonly tagName: string
  readonly attributes: Record<string, string> = {}
  readonly children: FakeMcpElement[] = []
  parent: FakeMcpElement | null = null
  readonly listeners = new Map<string, Array<(event: FakeDomEvent) => void>>()
  private text = ''
  value = ''
  checked = false
  disabled = false
  inert = false
  focused = false
  id = ''
  className = ''
  href = ''
  removed = false

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text
    return this.text + this.children.map(child => child.textContent).join('')
  }

  set textContent(value: string) {
    this.text = String(value)
    for (const child of this.children) child.parent = null
    this.children.length = 0
  }

  appendChild(child: FakeMcpElement): FakeMcpElement {
    if (child.parent !== null) {
      const index = child.parent.children.indexOf(child)
      if (index >= 0) child.parent.children.splice(index, 1)
    }
    child.parent = this
    this.children.push(child)
    return child
  }

  replaceChildren(...nodes: FakeMcpElement[]): void {
    for (const child of this.children) child.parent = null
    this.children.length = 0
    this.text = ''
    for (const node of nodes) this.appendChild(node)
  }

  remove(): void {
    this.removed = true
    if (this.parent !== null) {
      const index = this.parent.children.indexOf(this)
      if (index >= 0) this.parent.children.splice(index, 1)
      this.parent = null
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'href') this.href = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  removeAttribute(name: string): void {
    delete this.attributes[name]
  }

  addEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }

  dispatchEvent(event: FakeDomEvent): void {
    for (const listener of [...(this.listeners.get(event.type ?? '') ?? [])]) listener(event)
  }

  click(): void {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click', target: this, preventDefault() {} })
  }

  focus(): void {
    this.focused = true
  }
}

class FakeMcpDocument {
  readonly root = new FakeMcpElement('div')
  readonly head = new FakeMcpElement('head')
  readonly body = new FakeMcpElement('body')
  readonly keydownListeners = new Set<(event: FakeDomEvent) => void>()

  constructor() {
    this.root.id = 'root'
    this.root.setAttribute('id', 'root')
  }

  createElement(tag: string): FakeMcpElement {
    return new FakeMcpElement(tag)
  }

  getElementById(id: string): FakeMcpElement | null {
    if (id === 'root') return this.root
    const find = (node: FakeMcpElement): FakeMcpElement | null => {
      if (node.id === id || node.attributes.id === id) return node
      for (const child of node.children) {
        const found = find(child)
        if (found !== null) return found
      }
      return null
    }
    return find(this.head) ?? find(this.body)
  }

  addEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    if (type === 'keydown') this.keydownListeners.add(listener)
  }

  removeEventListener(type: string, listener: (event: FakeDomEvent) => void): void {
    if (type === 'keydown') this.keydownListeners.delete(listener)
  }

  dispatchKeydown(key: string): void {
    for (const listener of [...this.keydownListeners]) listener({ type: 'keydown', key, preventDefault() {} })
  }

  asDocument(): Document {
    return this as unknown as Document
  }
}

function findMcpDom(root: FakeMcpElement, value: string): FakeMcpElement[] {
  const out: FakeMcpElement[] = []
  const visit = (node: FakeMcpElement): void => {
    if (node.attributes['data-miuagent-mcp-launch'] === value) out.push(node)
    for (const child of node.children) visit(child)
  }
  visit(root)
  return out
}

function findOneMcpDom(root: FakeMcpElement, value: string): FakeMcpElement {
  const found = findMcpDom(root, value)
  if (found.length === 0) throw new Error(`missing data-miuagent-mcp-launch="${value}"`)
  return found[0] as FakeMcpElement
}

interface BridgeHarness {
  readonly bridge: McpHostBridge
  readonly calls: {
    readonly save: Array<{ draft: McpServerDraft; revision: string; id?: string }>
    readonly remove: Array<{ id: string; revision: string }>
    readonly setEnabled: Array<{ id: string; enabled: boolean; revision: string }>
    readonly restart: string[]
    readonly startOAuth: string[]
    readonly cancelOAuth: Array<{ name: string; operationId: string }>
  }
  readonly disposed: { servers: number; status: number; accounts: number }
  saveHandler?: (draft: McpServerDraft, revision: string, id?: string) => Promise<unknown>
  removeHandler?: (id: string, revision: string) => Promise<unknown>
  emitServers(value: ConnectorsListView): void
  emitStatus(value: readonly McpServerStatusView[]): void
  emitAccounts(value: ConnectorAccountsView): void
}

function createBridgeHarness(): BridgeHarness {
  let serversCb: ((value: ConnectorsListView) => void) | undefined
  let statusCb: ((value: readonly McpServerStatusView[]) => void) | undefined
  let accountsCb: ((value: ConnectorAccountsView) => void) | undefined
  const calls: BridgeHarness['calls'] = {
    save: [], remove: [], setEnabled: [], restart: [], startOAuth: [], cancelOAuth: [],
  }
  const disposed = { servers: 0, status: 0, accounts: 0 }
  const harness: BridgeHarness = {
    calls,
    disposed,
    emitServers(value) { serversCb?.(value) },
    emitStatus(value) { statusCb?.(value) },
    emitAccounts(value) { accountsCb?.(value) },
    bridge: undefined as unknown as McpHostBridge,
  }
  const bridge: McpHostBridge = {
    watchServers(onUpdate) {
      serversCb = onUpdate
      return () => { disposed.servers += 1 }
    },
    watchStatus(onUpdate) {
      statusCb = onUpdate
      return () => { disposed.status += 1 }
    },
    watchAccounts(onUpdate) {
      accountsCb = onUpdate
      return () => { disposed.accounts += 1 }
    },
    saveServer(draft, revision, id) {
      calls.save.push({ draft, revision, ...(id === undefined ? {} : { id }) })
      return harness.saveHandler !== undefined ? harness.saveHandler(draft, revision, id) : Promise.resolve(undefined)
    },
    removeServer(id, revision) {
      calls.remove.push({ id, revision })
      return harness.removeHandler !== undefined ? harness.removeHandler(id, revision) : Promise.resolve(undefined)
    },
    setServerEnabled(id, enabled, revision) {
      calls.setEnabled.push({ id, enabled, revision })
      return Promise.resolve(undefined)
    },
    restartServer(name) {
      calls.restart.push(name)
      return Promise.resolve(undefined)
    },
    startOAuth(name) {
      calls.startOAuth.push(name)
      return Promise.resolve('op-1')
    },
    cancelOAuth(name, operationId) {
      calls.cancelOAuth.push({ name, operationId })
      return Promise.resolve(undefined)
    },
  }
  ;(harness as { bridge: McpHostBridge }).bridge = bridge
  return harness
}

interface EnvHarness {
  readonly env: McpRunnerEnvironment
  readonly state: {
    cleared: number
    reloaded: number
    readonly prompts: string[]
    readonly windows: string[]
    readonly pending: boolean[]
  }
  setLocale(locale: 'en' | 'zh'): void
  setBridge(bridge: McpHostBridge | undefined): void
}

function createEnvHarness(
  search: string,
  options: {
    readonly bridge?: McpHostBridge
    readonly locale?: 'en' | 'zh'
    readonly document?: Document
    readonly userAgent?: string
    readonly maxTouchPoints?: number
    readonly ephemeral?: boolean
    readonly mounted?: boolean
    readonly extension?: boolean
  } = {},
): EnvHarness {
  let locale: 'en' | 'zh' = options.locale ?? 'en'
  let currentBridge = options.bridge
  const localeListeners = new Set<() => void>()
  const hostListeners = new Set<() => void>()
  const state: EnvHarness['state'] = {
    cleared: 0, reloaded: 0, prompts: [], windows: [], pending: [],
  }
  const env: McpRunnerEnvironment = {
    search,
    getLocale: () => locale,
    subscribeLocale: listener => {
      localeListeners.add(listener)
      return () => { localeListeners.delete(listener) }
    },
    hasMountedFolders: () => options.mounted === true,
    isEphemeral: () => options.ephemeral === true,
    hasExtension: () => options.extension === true,
    earlyAccessUrl: (interest, requestedLocale) =>
      `https://early.example/${interest}?locale=${requestedLocale ?? locale}&source=mcp_launch_card`,
    clearMcpFromUrl: () => { state.cleared += 1 },
    reloadWithUrl: () => { state.reloaded += 1 },
    openSession: prompt => { state.prompts.push(prompt) },
    getHostBridge: () => currentBridge,
    subscribeHostBridge: listener => {
      hostListeners.add(listener)
      return () => { hostListeners.delete(listener) }
    },
    getCurrentUrl: () => `https://miuagent.com/app${search}`,
    openWindow: url => { state.windows.push(url) },
    ...(options.document === undefined ? {} : { document: options.document }),
    ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
    ...(options.maxTouchPoints === undefined ? {} : { maxTouchPoints: options.maxTouchPoints }),
    onPendingChange: pending => { state.pending.push(pending) },
  }
  return {
    env,
    state,
    setLocale(next) {
      locale = next
      for (const listener of [...localeListeners]) listener()
    },
    setBridge(bridge) {
      currentBridge = bridge
      for (const listener of [...hostListeners]) listener()
    },
  }
}

const tick = (ms = 0): Promise<void> => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

async function waitForCondition(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await tick(2)
  }
}

async function mountReadyController(options: {
  readonly mcp?: string
  readonly extra?: Record<string, string>
  readonly servers?: ConnectorsListView
  readonly statuses?: readonly McpServerStatusView[]
  readonly accounts?: ConnectorAccountsView
  readonly bridge?: BridgeHarness
  readonly getBridgeState?: () => McpExtensionBridgeState
  readonly envOptions?: Parameters<typeof createEnvHarness>[1]
  readonly controllerOptions?: {
    readonly initTimeoutMs?: number
    readonly connectTimeoutMs?: number
    readonly oauthInteractionTimeoutMs?: number
    readonly oauthEntryTimeoutMs?: number
    readonly successDelayMs?: number
    readonly rowTimeoutMs?: number
  }
} = {}) {
  const params = new URLSearchParams()
  params.set('mcp', options.mcp ?? 'https://mcp-demo.example/mcp')
  for (const [key, value] of Object.entries(options.extra ?? {})) params.set(key, value)
  const bridge = options.bridge ?? createBridgeHarness()
  const envHarness = createEnvHarness(`?${params.toString()}`, {
    bridge: bridge.bridge,
    ...options.envOptions,
  })
  const controller = new McpRunnerController({
    env: envHarness.env,
    ...(options.getBridgeState === undefined ? {} : { getBridgeState: options.getBridgeState }),
    initTimeoutMs: options.controllerOptions?.initTimeoutMs ?? 100,
    connectTimeoutMs: options.controllerOptions?.connectTimeoutMs ?? 40,
    oauthInteractionTimeoutMs: options.controllerOptions?.oauthInteractionTimeoutMs ?? 600_000,
    oauthEntryTimeoutMs: options.controllerOptions?.oauthEntryTimeoutMs ?? 30,
    successDelayMs: options.controllerOptions?.successDelayMs ?? 5,
    rowTimeoutMs: options.controllerOptions?.rowTimeoutMs ?? 5,
  })
  controller.mount()
  bridge.emitServers(options.servers ?? { available: true, revision: 'rev-1', servers: [] })
  bridge.emitStatus(options.statuses ?? [])
  bridge.emitAccounts(options.accounts ?? { accounts: [] })
  await tick()
  return { controller, bridge, envHarness }
}

describe('V2.10a MCP launch runner', () => {
  const noQuota = { getToken: async () => 'dsh_anon_test', invalidate: async () => {} }
  const getNamedRefEntry = async (name: string) => name === 'MCP_TOKEN'
    ? { value: 'secret-token', origins: ['https://mcp.example'] }
    : undefined

  it('validates public https MCP links, derives safe names, normalizes identity, and builds bilingual copy helpers', () => {
    const spec = parseMcpLaunchSpec(new URLSearchParams({
      mcp: '  https://mcp-demo.example/mcp#fragment  ',
      name: 'my-server',
      auth: 'oauth',
      client_id: ' pre-client ',
      scope: ' read write ',
      token: 'should-not-be-read',
      prompt: 'ignored prompt',
      header: 'x-secret',
    }))
    expect(spec).toEqual({
      url: 'https://mcp-demo.example/mcp',
      host: 'mcp-demo.example',
      name: 'my-server',
      auth: 'oauth',
      clientId: 'pre-client',
      scope: 'read write',
      hasUrlOAuthParams: true,
    })
    expect(JSON.stringify(spec)).not.toContain('should-not-be-read')
    expect(JSON.stringify(spec)).not.toContain('ignored prompt')
    expect(JSON.stringify(spec)).not.toContain('x-secret')
    const minimal = parseMcpLaunchSpec(new URLSearchParams({ mcp: 'https://api.future-mcp.example/mcp' }))
    expect(minimal.name).toBe('future-mcp')
    expect(minimal.auth).toBeUndefined()
    expect(minimal.hasUrlOAuthParams).toBe(false)
    expect(parseMcpLaunchSpec(new URLSearchParams({ mcp: 'https://mcp.example.com/mcp', auth: 'unknown' })).auth)
      .toBeUndefined()
    expect(parseMcpLaunchSpec(new URLSearchParams({ mcp: 'https://[2606:4700:4700::1111]/mcp' })).host)
      .toBe('[2606:4700:4700::1111]')
    expect(parseMcpLaunchSpec(new URLSearchParams({ mcp: 'https://8.8.8.8/mcp' })).host).toBe('8.8.8.8')

    const invalidUrls = [
      '',
      'http://mcp-demo.example/mcp',
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'https://user:pass@mcp-demo.example/mcp',
      'https://localhost/mcp',
      'https://foo.localhost/mcp',
      'https://device.local/mcp',
      'https://svc.internal/mcp',
      'https://host.localdomain/mcp',
      'https://intranet/mcp',
      'https://0.0.0.0/mcp',
      'https://10.1.2.3/mcp',
      'https://100.64.0.1/mcp',
      'https://100.127.255.254/mcp',
      'https://127.0.0.1/mcp',
      'https://169.254.1.1/mcp',
      'https://172.16.0.1/mcp',
      'https://172.31.255.255/mcp',
      'https://192.168.1.1/mcp',
      'https://224.0.0.1/mcp',
      'https://239.255.255.255/mcp',
      'https://240.0.0.1/mcp',
      'https://255.255.255.255/mcp',
      'https://2130706433/mcp',
      'https://[::]/mcp',
      'https://[::1]/mcp',
      'https://[fc00::1]/mcp',
      'https://[fd12::1]/mcp',
      'https://[fe80::1]/mcp',
      'https://[febf::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://mcp-demo.example/mcp\u0001',
      `https://mcp-demo.example/${'a'.repeat(2050)}`,
    ]
    for (const raw of invalidUrls) {
      expect(() => parseMcpLaunchSpec(new URLSearchParams({ mcp: raw })), raw).toThrowError(McpLaunchError)
      try {
        parseMcpLaunchSpec(new URLSearchParams({ mcp: raw }))
      } catch (error) {
        expect((error as { code?: string }).code, raw).toBe('invalid_url')
      }
    }
    expect(() => parseMcpLaunchSpec(new URLSearchParams()))
      .toThrowError(McpLaunchError)
    expect(() => parseMcpLaunchSpec(new URLSearchParams({
      mcp: 'https://mcp-demo.example/mcp', client_id: `bad\u0001id`,
    }))).toThrowError(McpLaunchError)
    expect(() => parseMcpLaunchSpec(new URLSearchParams({
      mcp: 'https://mcp-demo.example/mcp', scope: 's'.repeat(257),
    }))).toThrowError(McpLaunchError)

    const nameSamples = [
      'mcp-demo.example', 'api.my_app.example', 'www.example.com', 'open.foo-bar.io',
      '123.example.com', 'a..b.example', '[2606:4700::1]', '', 'mcp.', 'very-long-' + 'x'.repeat(80) + '.example',
    ]
    for (const host of nameSamples) {
      const derived = deriveMcpServerName(host)
      expect(derived, host).toMatch(/^[a-z][a-z0-9-]{0,31}$/u)
    }
    expect(deriveMcpServerName('mcp-demo.example')).toBe('mcp-demo')
    expect(deriveMcpServerName('api.my_app.example')).toBe('my-app')
    expect(deriveMcpServerName('www.example.com')).toBe('example')
    expect(deriveMcpServerName('123.example.com')).toBe('mcp-123')
    expect(deriveMcpServerName('')).toBe('remote-mcp')
    expect(validateMcpServerName('my-app', 'oauth')).toBeNull()
    expect(validateMcpServerName('My-App', 'oauth')).toBeTypeOf('string')
    expect(validateMcpServerName('My_App', 'none')).toBeNull()
    expect(validateMcpServerName('My App', 'bearer')).toBeTypeOf('string')
    expect(validateMcpServerName('', 'none')).toBeTypeOf('string')

    expect(normalizeMcpUrl('HTTPS://MCP.Example.COM/mcp/#frag')).toBe('https://mcp.example.com/mcp')
    expect(normalizeMcpUrl('HTTPS://MCP.Example.COM/#frag')).toBe('https://mcp.example.com/')
    expect(normalizeMcpUrl('https://mcp.example.com/mcp/?x=1#h')).toBe('https://mcp.example.com/mcp?x=1')
    expect(normalizeMcpNameKey('my-app')).toBe('MY_APP')
    expect(normalizeMcpNameKey('my_app')).toBe('MY_APP')

    const badge = buildMcpBadgeMarkdown(spec)
    expect(badge).toBe(
      '[![Connect in miuAgent](https://miuagent.com/badge-connect-mcp.svg)](https://miuagent.com/app?mcp=https%3A%2F%2Fmcp-demo.example%2Fmcp&name=my-server&auth=oauth&client_id=pre-client&scope=read+write)',
    )
    expect(badge).not.toContain('should-not-be-read')

    expect(buildMcpStarterPrompt('demo', 3, 'en')).toBe(
      'I just connected the "demo" MCP server (3 tools ready). Briefly summarize what you can do with it and suggest 3 concrete tasks I can try right now.',
    )
    expect(buildMcpStarterPrompt('demo', 3, 'zh')).toBe(
      '我刚连接了「demo」MCP 服务（共 3 个工具已就绪）。请先简要说明你能用它帮我做什么，并给我 3 个可以直接尝试的具体任务。',
    )
    expect(buildSkillStarterPrompt('invoice-demo', true, 'en')).toBe(
      '/invoice-demo Briefly explain what this skill can do for me, and walk me through 1 quick starter example (if it includes sample data, run it directly).',
    )
    expect(buildSkillStarterPrompt('invoice-demo', true, 'zh')).toBe(
      '/invoice-demo 请先简要说明这个 Skill 能帮我做什么，并给出 1 个最快的上手示例（如果自带样例数据，直接带我跑一遍）。',
    )
    expect(buildSkillStarterPrompt('admin-tool', false, 'en')).toContain('Please use the admin-tool skill.')
    expect(buildSkillStarterPrompt('admin-tool', false, 'zh')).toContain('请使用 admin-tool Skill。')

    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36', 0)).toBe('desktop-chromium')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Edg/131.0.0.0 Chrome/131.0.0.0 Safari/537.36', 0)).toBe('desktop-chromium')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 OPR/114.0.0.0 Chrome/128.0.0.0 Safari/537.36', 0)).toBe('desktop-chromium')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Version/17.0 Safari/605.1.15', 0)).toBe('limited')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Firefox/131.0', 0)).toBe('limited')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Android Mobile Chrome/131.0.0.0', 0)).toBe('limited')
    expect(detectCorsRecoveryBrowser('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36', 1)).toBe('limited')
    const corsEn = buildCorsRequestText('https://mcp-demo.example', 'en')
    const corsZh = buildCorsRequestText('https://mcp-demo.example', 'zh')
    for (const text of [corsEn, corsZh]) {
      expect(text).toContain('https://mcp-demo.example')
      expect(text.toLowerCase()).toContain('access-control-allow-origin')
      expect(text.toLowerCase()).toContain('www-authenticate')
      expect(text.toLowerCase()).toContain('mcp-session-id')
      expect(text.toLowerCase()).toContain('mcp-protocol-version')
      expect(text.toLowerCase()).toContain('mcp-method')
      expect(text.toLowerCase()).toContain('mcp-name')
      expect(text).toContain('403')
      expect(text).toContain('Origin')
    }
  })

  it('emits shallow mcp-http-status frames for direct and bridged 401/404 responses without leaking paths or headers', async () => {
    const notifications: Array<Record<string, unknown>> = []
    let responseFactory: () => Response = () => new Response('unauthorized', {
      status: 401,
      headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"' },
    })
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => responseFactory(),
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => ({
        origins: ['https://mcp.example'],
        refsByOrigin: { 'https://mcp.example': ['MCP_TOKEN'] },
      }),
      getNamedRefEntry,
    })
    const first = await globalThis.fetch('https://mcp.example/.well-known/secret-path', {
      headers: { authorization: 'Bearer secret-token-value' },
    })
    expect(first.status).toBe(401)
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: true,
    }])
    notifications.length = 0
    responseFactory = () => new Response('unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer realm="mcp"' } })
    await globalThis.fetch('https://mcp.example/mcp')
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: false,
    }])
    notifications.length = 0
    responseFactory = () => new Response('missing', { status: 404 })
    await globalThis.fetch('https://mcp.example/secret/not-found')
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 404, oauthChallenge: false,
    }])
    expect(JSON.stringify(notifications)).not.toContain('secret')
    notifications.length = 0
    responseFactory = () => new Response('ok', { status: 200 })
    await globalThis.fetch('https://mcp.example/mcp')
    expect(notifications).toEqual([])

    // Companion bridge path also emits the same shallow frame before returning the response.
    const bridgeNotifications: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not run') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { bridgeNotifications.push(frame as unknown as Record<string, unknown>) },
      postToPage: frame => {
        if (frame.t !== 'dsh-web:mcp-fetch-start') return
        const id = frame.id
        queueMicrotask(() => {
          handleMcpBridgeFrame({
            t: 'dsh-web:mcp-fetch-head', id, status: 401, statusText: 'Unauthorized',
            headers: [['www-authenticate', 'Bearer resource_metadata="https://mcp.example/prm"']],
          })
          handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id })
        })
      },
      getMcpConfig: () => ({
        origins: ['https://mcp.example'],
        refsByOrigin: { 'https://mcp.example': ['MCP_TOKEN'] },
      }),
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const bridged = await globalThis.fetch('https://mcp.example/bridge-path')
    expect(bridged.status).toBe(401)
    expect(bridgeNotifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: true,
    }])
  })

  it('reports 403 Forbidden on direct and bridged MCP paths while ignoring OAuth discovery probes', async () => {
    const notifications: Array<Record<string, unknown>> = []
    let responseFactory: () => Response = () => new Response('forbidden', {
      status: 403,
      headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"' },
    })
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => responseFactory(),
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => ({
        origins: ['https://mcp.example'],
        refsByOrigin: { 'https://mcp.example': ['MCP_TOKEN'] },
      }),
      getNamedRefEntry,
    })
    const forbidden = await globalThis.fetch('https://mcp.example/mcp/private?token=secret-token-value', {
      headers: { authorization: 'Bearer secret-token-value' },
    })
    expect(forbidden.status).toBe(403)
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 403, oauthChallenge: false,
    }])
    expect(JSON.stringify(notifications)).not.toContain('secret')
    expect(JSON.stringify(notifications)).not.toContain('/private')

    notifications.length = 0
    responseFactory = () => new Response('unauthorized', { status: 401 })
    await globalThis.fetch('https://mcp.example/mcp')
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: false,
    }])
    responseFactory = () => new Response('forbidden discovery', { status: 403 })
    expect((await globalThis.fetch('https://mcp.example/.well-known/oauth-protected-resource')).status).toBe(403)
    responseFactory = () => new Response('missing discovery', { status: 404 })
    expect((await globalThis.fetch('https://mcp.example/.well-known/oauth-authorization-server')).status).toBe(404)
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 401, oauthChallenge: false,
    }])

    const bridgeNotifications: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not run') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { bridgeNotifications.push(frame as unknown as Record<string, unknown>) },
      postToPage: frame => {
        if (frame.t !== 'dsh-web:mcp-fetch-start') return
        const id = frame.id
        const status = frame.url.includes('/.well-known/') ? 404 : 403
        queueMicrotask(() => {
          handleMcpBridgeFrame({
            t: 'dsh-web:mcp-fetch-head', id, status, statusText: 'Forbidden', headers: [],
          })
          handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id })
        })
      },
      getMcpConfig: () => ({
        origins: ['https://mcp.example'],
        refsByOrigin: { 'https://mcp.example': ['MCP_TOKEN'] },
      }),
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const bridgedForbidden = await globalThis.fetch('https://mcp.example/mcp')
    expect(bridgedForbidden.status).toBe(403)
    expect(bridgeNotifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.example', status: 403, oauthChallenge: false,
    }])
    bridgeNotifications.length = 0
    const bridgedDiscovery = await globalThis.fetch('https://mcp.example/.well-known/oauth-protected-resource')
    expect(bridgedDiscovery.status).toBe(404)
    expect(bridgeNotifications).toEqual([])
  })

  it('auto-detects OAuth discovery on bare login-free 401 fallback via path PRM, root PRM, or AS and caches hits', async () => {
    const cases = [
      { origin: 'https://mcp.path.example', prmPath: true, root: false, as: false, body: { authorization_servers: ['https://as.path.example'] } },
      { origin: 'https://mcp.root.example', prmPath: false, root: true, as: false, body: { authorization_endpoint: 'https://as.root.example/authorize' } },
      { origin: 'https://mcp.as.example', prmPath: false, root: false, as: true, body: { authorization_servers: ['https://as.as.example'] } },
    ]
    for (const testCase of cases) {
      const notifications: Array<Record<string, unknown>> = []
      const probeCalls: Array<{ url: string; init?: RequestInit }> = []
      installFetchInterceptor({
        origin: 'https://app.example',
        realFetch: async (input, init) => {
          const url = new URL(String(input))
          if (url.pathname === '/mcp') return new Response('unauthorized', { status: 401 })
          probeCalls.push({ url: url.href, ...(init === undefined ? {} : { init }) })
          if (url.pathname.endsWith('/.well-known/oauth-protected-resource/mcp')) {
            if (testCase.prmPath) {
              return new Response(JSON.stringify(testCase.body), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response('missing', { status: 404 })
          }
          if (url.pathname === '/.well-known/oauth-protected-resource') {
            if (testCase.root) {
              return new Response(JSON.stringify(testCase.body), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response('missing', { status: 404 })
          }
          if (url.pathname === '/.well-known/oauth-authorization-server') {
            if (testCase.as) {
              return new Response(JSON.stringify(testCase.body), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response('missing', { status: 404 })
          }
          throw new TypeError('unexpected probe URL')
        },
        quotaClient: noQuota,
        getByok: async () => undefined,
        notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
        getMcpConfig: () => ({
          origins: [testCase.origin],
          refsByOrigin: {},
          oauthOrigins: [],
        }),
        getNamedRefEntry,
      })
      const first = await globalThis.fetch(`${testCase.origin}/mcp`)
      expect(first.status).toBe(401)
      expect(notifications).toEqual([{
        t: 'dsh-web:mcp-http-status', origin: testCase.origin, status: 401, oauthChallenge: true,
      }])
      const expectedProbes = testCase.prmPath ? 1 : testCase.root ? 2 : 3
      expect(probeCalls).toHaveLength(expectedProbes)
      expect(probeCalls.every(call => call.url.startsWith(`${testCase.origin}/.well-known/`))).toBe(true)
      expect(probeCalls.every(call => new Headers(call.init?.headers).get('accept') === 'application/json')).toBe(true)
      expect(probeCalls.every(call => call.init?.credentials === 'omit' && call.init?.redirect === 'error')).toBe(true)
      notifications.length = 0
      probeCalls.length = 0
      const second = await globalThis.fetch(`${testCase.origin}/mcp`)
      expect(second.status).toBe(401)
      expect(notifications).toEqual([{
        t: 'dsh-web:mcp-http-status', origin: testCase.origin, status: 401, oauthChallenge: true,
      }])
      expect(probeCalls).toHaveLength(0)
    }
  })

  it('runs the 401 OAuth discovery fallback through the companion bridge transport', async () => {
    const notifications: Array<Record<string, unknown>> = []
    const starts: string[] = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async () => { throw new Error('direct fetch should not run') },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      postToPage: frame => {
        if (frame.t !== 'dsh-web:mcp-fetch-start') return
        starts.push(frame.url)
        const id = frame.id
        queueMicrotask(() => {
          if (frame.url === 'https://mcp.bridge-fallback.example/mcp') {
            handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head', id, status: 401, statusText: 'Unauthorized', headers: [] })
            handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id })
            return
          }
          if (frame.url === 'https://mcp.bridge-fallback.example/.well-known/oauth-protected-resource/mcp') {
            handleMcpBridgeFrame({
              t: 'dsh-web:mcp-fetch-head', id, status: 200, statusText: 'OK',
              headers: [['content-type', 'application/json']],
            })
            handleMcpBridgeFrame({
              t: 'dsh-web:mcp-fetch-chunk', id,
              data: bytesToBase64(new TextEncoder().encode(JSON.stringify({ authorization_servers: ['https://as.bridge.example'] }))),
            })
            handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id })
            return
          }
          handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-head', id, status: 404, statusText: 'Not Found', headers: [] })
          handleMcpBridgeFrame({ t: 'dsh-web:mcp-fetch-end', id })
        })
      },
      getMcpConfig: () => ({
        origins: ['https://mcp.bridge-fallback.example'],
        refsByOrigin: {},
        oauthOrigins: [],
      }),
      getNamedRefEntry,
      isMcpBridgeAvailable: () => true,
    })
    const response = await globalThis.fetch('https://mcp.bridge-fallback.example/mcp')
    expect(response.status).toBe(401)
    expect(starts).toEqual([
      'https://mcp.bridge-fallback.example/mcp',
      'https://mcp.bridge-fallback.example/.well-known/oauth-protected-resource/mcp',
    ])
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.bridge-fallback.example', status: 401, oauthChallenge: true,
    }])
  })

  it('skips 401 OAuth discovery fallback when Authorization/X-Api-Key is present or the origin is an OAuth owner', async () => {
    const notifications: Array<Record<string, unknown>> = []
    const probes: string[] = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/mcp') return new Response('unauthorized', { status: 401 })
        probes.push(url.href)
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => ({
        origins: ['https://mcp.header.example', 'https://mcp.xkey.example', 'https://mcp.oauth.example'],
        refsByOrigin: {},
        oauthOrigins: ['https://mcp.oauth.example'],
      }),
      getNamedRefEntry,
    })
    await globalThis.fetch('https://mcp.header.example/mcp', { headers: { authorization: 'Bearer literal-token' } })
    await globalThis.fetch('https://mcp.xkey.example/mcp', { headers: { 'x-api-key': 'literal-key' } })
    await globalThis.fetch('https://mcp.oauth.example/mcp')
    expect(probes).toEqual([])
    expect(notifications).toEqual([
      { t: 'dsh-web:mcp-http-status', origin: 'https://mcp.header.example', status: 401, oauthChallenge: false },
      { t: 'dsh-web:mcp-http-status', origin: 'https://mcp.xkey.example', status: 401, oauthChallenge: false },
      { t: 'dsh-web:mcp-http-status', origin: 'https://mcp.oauth.example', status: 401, oauthChallenge: false },
    ])
  })

  it('silently falls back on OAuth discovery probe TypeError or timeout without CORS-blocked frames', async () => {
    const notifications: Array<Record<string, unknown>> = []
    installFetchInterceptor({
      origin: 'https://app.example',
      realFetch: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === '/mcp') return new Response('unauthorized', { status: 401 })
        if (url.hostname === 'mcp.typeerror.example') throw new TypeError('Failed to fetch')
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (signal?.aborted === true) {
            reject(new DOMException('Aborted', 'AbortError'))
            return
          }
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      },
      quotaClient: noQuota,
      getByok: async () => undefined,
      notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
      getMcpConfig: () => ({
        origins: ['https://mcp.typeerror.example', 'https://mcp.timeout.example'],
        refsByOrigin: {},
        oauthOrigins: [],
      }),
      getNamedRefEntry,
    })
    const typeErrorResponse = await globalThis.fetch('https://mcp.typeerror.example/mcp')
    expect(typeErrorResponse.status).toBe(401)
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.typeerror.example', status: 401, oauthChallenge: false,
    }])
    expect(notifications.some(frame => frame.t === 'dsh-web:mcp-cors-blocked')).toBe(false)
    notifications.length = 0
    const timeoutResponse = await globalThis.fetch('https://mcp.timeout.example/mcp')
    expect(timeoutResponse.status).toBe(401)
    expect(notifications).toEqual([{
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp.timeout.example', status: 401, oauthChallenge: false,
    }])
    expect(notifications.some(frame => frame.t === 'dsh-web:mcp-cors-blocked')).toBe(false)
  }, 10_000)

  it('does not cache an OAuth discovery fallback false result when the probe times out', async () => {
    vi.useFakeTimers()
    try {
      const notifications: Array<Record<string, unknown>> = []
      let probeCalls = 0
      let hangProbe = true
      installFetchInterceptor({
        origin: 'https://app.example',
        realFetch: async (input, init) => {
          const url = new URL(String(input))
          if (url.pathname === '/mcp') return new Response('unauthorized', { status: 401 })
          probeCalls += 1
          if (!hangProbe) return new Response('missing', { status: 404 })
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal
            if (signal?.aborted === true) {
              reject(new DOMException('Aborted', 'AbortError'))
              return
            }
            signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
          })
        },
        quotaClient: noQuota,
        getByok: async () => undefined,
        notify: frame => { notifications.push(frame as unknown as Record<string, unknown>) },
        getMcpConfig: () => ({
          origins: ['https://mcp.probe-timeout.example'],
          refsByOrigin: {},
          oauthOrigins: [],
        }),
        getNamedRefEntry,
      })
      const pending = globalThis.fetch('https://mcp.probe-timeout.example/mcp')
      await vi.advanceTimersByTimeAsync(2_600)
      const first = await pending
      expect(first.status).toBe(401)
      expect(probeCalls).toBe(1)
      expect(notifications).toEqual([{
        t: 'dsh-web:mcp-http-status', origin: 'https://mcp.probe-timeout.example', status: 401, oauthChallenge: false,
      }])
      // Timeout must not poison the cache: the next request probes all discovery paths again.
      hangProbe = false
      probeCalls = 0
      notifications.length = 0
      const second = await globalThis.fetch('https://mcp.probe-timeout.example/mcp')
      expect(second.status).toBe(401)
      expect(probeCalls).toBe(3)
      expect(notifications).toEqual([{
        t: 'dsh-web:mcp-http-status', origin: 'https://mcp.probe-timeout.example', status: 401, oauthChallenge: false,
      }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows bilingual forbidden guidance on 403 Forbidden and rolls back a newly saved server row without switching auth tabs', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      envOptions: { document: doc.asDocument() },
      getBridgeState: () => 'current',
      controllerOptions: { connectTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 5 },
    })
    expect(controller.getViewState().phase).toBe('form')
    expect(controller.getViewState().form.auth).toBe('none')
    const connecting = controller.connect()
    await tick()
    expect(bridge.calls.save).toHaveLength(1)
    bridge.emitServers({
      available: true,
      revision: 'rev-2',
      servers: [{ id: 'row-forbidden', name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
    })
    controller.handleWorkerFrame({
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp-demo.example', status: 403, oauthChallenge: false,
    })
    bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'failed', reason: 'gave-up', lastError: 'HTTP 403' } }])
    await connecting
    await tick(5)
    const view = controller.getViewState()
    expect(view.phase).toBe('form')
    expect(view.error?.kind).toBe('forbidden')
    expect(view.form.auth).toBe('none')
    expect(view.focusTarget).not.toBe('token')
    expect(bridge.calls.remove).toEqual([{ id: 'row-forbidden', revision: 'rev-2' }])
    expect(findOneMcpDom(doc.body, 'error').textContent).toBe(
      'Access denied by the server (403 Forbidden). This MCP endpoint may restrict access by client/IP allowlist or require additional permissions.',
    )
    expect(findOneMcpDom(doc.body, 'tab-none').getAttribute('data-active')).toBe('true')
    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'error').textContent).toBe(
      '服务端拒绝访问（403 Forbidden）。该 MCP 端点可能限制了客户端/IP 白名单，或当前凭据缺少访问权限。',
    )
    await controller.cancel()
  })

  it('gates cold start on both watch streams, fails closed after timeout/unavailable, and short-circuits on lock conflict', async () => {
    const bridge = createBridgeHarness()
    const envHarness = createEnvHarness('?mcp=https://mcp-demo.example/mcp', { bridge: bridge.bridge })
    const controller = new McpRunnerController({
      env: envHarness.env, initTimeoutMs: 100, connectTimeoutMs: 30, oauthEntryTimeoutMs: 20, successDelayMs: 1, rowTimeoutMs: 2,
    })
    controller.mount()
    expect(controller.getViewState().phase).toBe('preparing')
    expect(controller.getViewState().bridgeReady).toBe(false)
    bridge.emitServers({ available: true, revision: 'rev-1', servers: [] })
    expect(controller.getViewState().phase).toBe('preparing')
    bridge.emitStatus([])
    await tick()
    expect(controller.getViewState().phase).toBe('form')
    expect(controller.getViewState().bridgeReady).toBe(true)

    const timeoutBridge = createBridgeHarness()
    const timeoutEnv = createEnvHarness('?mcp=https://mcp-demo.example/mcp', { bridge: timeoutBridge.bridge })
    const timedOut = new McpRunnerController({
      env: timeoutEnv.env, initTimeoutMs: 15, connectTimeoutMs: 30, oauthEntryTimeoutMs: 20, successDelayMs: 1, rowTimeoutMs: 2,
    })
    timedOut.mount()
    await tick(25)
    expect(timedOut.getViewState().phase).toBe('unavailable')

    const unavailableBridge = createBridgeHarness()
    const unavailableEnv = createEnvHarness('?mcp=https://mcp-demo.example/mcp', { bridge: unavailableBridge.bridge })
    const unavailable = new McpRunnerController({ env: unavailableEnv.env })
    unavailable.mount()
    unavailableBridge.emitServers({ available: false })
    unavailableBridge.emitStatus([])
    await tick()
    expect(unavailable.getViewState().phase).toBe('unavailable')

    const lockedBridge = createBridgeHarness()
    const lockedEnv = createEnvHarness('?mcp=https://mcp-demo.example/mcp', { bridge: lockedBridge.bridge })
    const locked = new McpRunnerController({ env: lockedEnv.env, initTimeoutMs: 50 })
    locked.mount()
    locked.handleWorkerFrame({ t: 'dsh-web:lock-conflict' })
    expect(locked.getViewState().phase).toBe('locked')
    lockedBridge.emitServers({ available: true, revision: 'rev-1', servers: [] })
    lockedBridge.emitStatus([])
    await tick()
    expect(locked.getViewState().phase).toBe('locked')
    locked.handleWorkerFrame({ t: 'dsh-web:ephemeral-mode' })
    expect(locked.getViewState().ephemeral).toBe(true)
    await locked.cancel()
    expect(lockedEnv.state.cleared).toBe(1)
    expect(locked.hasPendingLaunch()).toBe(false)
  })

  it('switches bare 401 to API Key, cleans up new failures, connects with Bearer, and opens the trusted starter prompt', async () => {
    const { controller, bridge, envHarness } = await mountReadyController({
      controllerOptions: { connectTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 5 },
    })
    expect(controller.getViewState().phase).toBe('form')
    const connecting = controller.connect()
    await tick()
    expect(bridge.calls.save).toHaveLength(1)
    expect(bridge.calls.save[0]?.draft.auth).toBe('none')
    expect(bridge.calls.save[0]?.revision).toBe('rev-1')
    expect(controller.getViewState().phase).toBe('connecting')
    bridge.emitServers({
      available: true,
      revision: 'rev-2',
      servers: [{ id: 'row-new-1', name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
    })
    controller.handleWorkerFrame({
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp-demo.example', status: 401, oauthChallenge: false,
    })
    bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'reconnecting', attempt: 1, lastError: 'HTTP 401' } }])
    await connecting
    await tick(5)
    expect(bridge.calls.remove).toEqual([{ id: 'row-new-1', revision: 'rev-2' }])
    let view = controller.getViewState()
    expect(view.phase).toBe('form')
    expect(view.form.auth).toBe('bearer')
    expect(view.error?.kind).toBe('auth-required')
    expect(view.focusTarget).toBe('token')

    controller.setFormValue({ token: 'secret-bearer-token' })
    view = controller.getViewState()
    expect(view.form.token).toBe('secret-bearer-token')
    const retry = controller.connect()
    await tick()
    expect(bridge.calls.save).toHaveLength(2)
    expect(bridge.calls.save[1]?.draft.auth).toBe('token')
    expect(bridge.calls.save[1]?.draft.token).toBe('secret-bearer-token')
    bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'connected', toolCount: 1, connectedAt: 1 } }])
    await retry
    expect(controller.getViewState().phase).toBe('connected')
    expect(controller.getViewState().connected).toEqual({ name: 'mcp-demo', toolCount: 1 })
    await tick(10)
    expect(envHarness.state.cleared).toBe(1)
    expect(envHarness.state.prompts).toEqual([buildMcpStarterPrompt('mcp-demo', 1, 'en')])
    expect(controller.hasPendingLaunch()).toBe(false)
    expect(envHarness.state.pending.at(-1)).toBe(false)
  })

  it('auto-switches 401 with resource_metadata to OAuth and maps 404 to a precise non-MCP endpoint error', async () => {
    const switchDoc = new FakeMcpDocument()
    const first = await mountReadyController({
      envOptions: { document: switchDoc.asDocument() },
      controllerOptions: { connectTimeoutMs: 30, rowTimeoutMs: 2 },
    })
    const p1 = first.controller.connect()
    await tick()
    first.bridge.emitServers({
      available: true, revision: 'rev-2',
      servers: [{ id: 'row-oauth-switch', name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
    })
    first.controller.handleWorkerFrame({
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp-demo.example', status: 401, oauthChallenge: true,
    })
    first.bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'failed', reason: 'gave-up', lastError: '401' } }])
    await p1
    await tick(5)
    const oauthView = first.controller.getViewState()
    expect(oauthView.phase).toBe('form')
    expect(oauthView.form.auth).toBe('oauth')
    expect(oauthView.error?.kind).toBe('oauth-required')
    expect(oauthView.focusTarget).toBe('connect')
    expect(first.bridge.calls.remove).toHaveLength(1)
    expect(findMcpDom(switchDoc.body, 'oauth-highlight')).toHaveLength(1)
    expect(findMcpDom(switchDoc.body, 'error')).toHaveLength(0)

    const second = await mountReadyController({ controllerOptions: { connectTimeoutMs: 30, rowTimeoutMs: 2 } })
    const p2 = second.controller.connect()
    await tick()
    second.controller.handleWorkerFrame({
      t: 'dsh-web:mcp-http-status', origin: 'https://mcp-demo.example', status: 404, oauthChallenge: false,
    })
    second.bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'failed', reason: 'gave-up', lastError: '404' } }])
    await p2
    await tick(5)
    const notMcp = second.controller.getViewState()
    expect(notMcp.phase).toBe('form')
    expect(notMcp.error?.kind).toBe('not-mcp')
    expect(notMcp.form.auth).toBe('none')
  })

  it('removes a freshly saved server on CORS failure and renders browser-specific recovery while preserving ?mcp=', async () => {
    for (const entry of [
      {
        name: 'desktop-chromium',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
        desktop: true,
      },
      {
        name: 'safari-mobile',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
        desktop: false,
      },
      {
        name: 'touch-chromium',
        userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
        maxTouchPoints: 2,
        desktop: false,
      },
    ]) {
      const doc = new FakeMcpDocument()
      const { controller, bridge, envHarness } = await mountReadyController({
        envOptions: {
          document: doc.asDocument(),
          userAgent: entry.userAgent,
          maxTouchPoints: entry.maxTouchPoints,
        },
        controllerOptions: { connectTimeoutMs: 30, rowTimeoutMs: 2 },
      })
      const connecting = controller.connect()
      await tick()
      bridge.emitServers({
        available: true, revision: 'rev-2',
        servers: [{ id: `row-${entry.name}`, name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
      })
      controller.handleWorkerFrame({ t: 'dsh-web:mcp-cors-blocked', origin: 'https://mcp-demo.example' })
      await waitForCondition(() => controller.getViewState().phase === 'cors')
      await tick(5)
      const view = controller.getViewState()
      expect(view.phase, entry.name).toBe('cors')
      expect(view.cors, entry.name).toEqual({ origin: 'https://mcp-demo.example', desktopChromium: entry.desktop })
      expect(envHarness.state.cleared, entry.name).toBe(0)
      expect(view.currentUrl, entry.name).toContain('mcp=https%3A%2F%2Fmcp-demo.example%2Fmcp')
      expect(bridge.calls.remove, entry.name).toEqual([{ id: `row-${entry.name}`, revision: 'rev-2' }])
      const body = doc.body
      expect(findOneMcpDom(body, 'cors-title').textContent, entry.name).toContain('CORS')
      if (entry.desktop) {
        expect(findMcpDom(body, 'extension-link'), entry.name).toHaveLength(1)
        expect(findMcpDom(body, 'reload-retry'), entry.name).toHaveLength(1)
        expect(findOneMcpDom(body, 'cors-trust').textContent, entry.name).toContain('never reads other pages')
      } else {
        expect(findMcpDom(body, 'extension-link'), entry.name).toHaveLength(0)
        expect(findOneMcpDom(body, 'cors-other-browser').textContent, entry.name).toContain('desktop Chrome/Edge')
      }
      expect(findMcpDom(body, 'copy-cors'), entry.name).toHaveLength(1)
      if (entry.name === 'desktop-chromium') {
        const copiedTexts: string[] = []
        vi.stubGlobal('navigator', {
          clipboard: { writeText: async (text: string) => { copiedTexts.push(text) } },
        })
        try {
          findOneMcpDom(body, 'copy-cors').click()
          await tick(2)
          expect(copiedTexts).toHaveLength(1)
          const copiedText = copiedTexts[0] ?? ''
          const lowerCopied = copiedText.toLowerCase()
          expect(copiedText).toContain('https://miuagent.com')
          expect(copiedText).not.toContain('mcp-demo.example')
          expect(lowerCopied).toContain('mcp-protocol-version')
          expect(lowerCopied).toContain('mcp-method')
          expect(lowerCopied).toContain('mcp-name')
        } finally {
          vi.unstubAllGlobals()
        }
      }
      await controller.cancel()
      await connecting.catch(() => {})
      expect(doc.keydownListeners.size, entry.name).toBe(0)
    }
  })

  it('shows gentle Already connected for the same URL and treats same-name overwrite failures as non-destructive', async () => {
    const doc = new FakeMcpDocument()
    const existing = await mountReadyController({
      envOptions: { document: doc.asDocument() },
      servers: {
        available: true,
        revision: 'rev-old',
        servers: [{
          id: 'row-old', name: 'oldmcp', state: 'on',
          raw: { transport: 'streamable-http', url: 'https://mcp-demo.example/mcp/' },
        }],
      },
      statuses: [{ name: 'oldmcp', status: { state: 'connected', toolCount: 3, connectedAt: 1 } }],
    })
    expect(existing.controller.getViewState().phase).toBe('existing-connected')
    expect(existing.controller.getViewState().existing?.toolCount).toBe(3)
    expect(findOneMcpDom(doc.body, 'existing-message').textContent).toBe('Already connected as oldmcp (3 tools)')
    findOneMcpDom(doc.body, 'open-workspace').click()
    expect(existing.envHarness.state.cleared).toBe(1)
    expect(existing.envHarness.state.prompts).toEqual([buildMcpStarterPrompt('oldmcp', 3, 'en')])
    expect(existing.controller.hasPendingLaunch()).toBe(false)
    expect(doc.keydownListeners.size).toBe(0)

    const conflict = await mountReadyController({
      servers: {
        available: true,
        revision: 'rev-conflict',
        servers: [{
          id: 'row-existing', name: 'mcp-demo', state: 'on',
          raw: { transport: 'streamable-http', url: 'https://other.example/mcp' },
        }],
      },
      controllerOptions: { connectTimeoutMs: 20, rowTimeoutMs: 2 },
    })
    expect(conflict.controller.getViewState().conflict?.server.id).toBe('row-existing')
    expect(conflict.controller.getViewState().nameError).toBeUndefined()
    // Unchecked overwrite cannot connect.
    await conflict.controller.connect()
    expect(conflict.bridge.calls.save).toHaveLength(0)
    conflict.controller.setFormValue({ overwriteChecked: true })
    const p = conflict.controller.connect()
    await tick()
    expect(conflict.bridge.calls.save).toHaveLength(1)
    expect(conflict.bridge.calls.save[0]?.id).toBe('row-existing')
    conflict.bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'failed', reason: 'gave-up', lastError: 'boom' } }])
    await p
    await tick(5)
    expect(conflict.bridge.calls.remove).toHaveLength(0)
    expect(conflict.controller.getViewState().phase).toBe('form')
    expect(conflict.controller.getViewState().error?.kind).toBe('generic')
  })

  it('keeps URL OAuth client_id/scope visible, waits for mcp:<name> before startOAuth, renders the manual link, switches locale, and cleans up on cancel', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-demo', client_id: 'preclient', scope: 'read write' },
      envOptions: { document: doc.asDocument(), locale: 'en' },
      controllerOptions: { connectTimeoutMs: 80, oauthEntryTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    let view = controller.getViewState()
    expect(view.form.auth).toBe('oauth')
    expect(view.form.clientId).toBe('preclient')
    expect(view.form.scope).toBe('read write')
    expect(findMcpDom(doc.body, 'oauth-advanced-fields')).toHaveLength(1)
    const clientInput = findOneMcpDom(doc.body, 'client-id-input')
    expect(clientInput.value).toBe('preclient')
    expect(findOneMcpDom(doc.body, 'scope-input').value).toBe('read write')

    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'kicker').textContent).toContain('第三方远端 MCP')
    expect(findOneMcpDom(doc.body, 'tab-oauth').textContent).toBe('账号登录')
    expect(findOneMcpDom(doc.body, 'cloud-sandbox-link').getAttribute('href')).toContain('source=mcp_launch_card')
    envHarness.setLocale('en')

    const connecting = controller.connect()
    await tick(5)
    expect(bridge.calls.startOAuth).toHaveLength(0)
    expect(controller.getViewState().phase).toBe('connecting')
    bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-demo' }] })
    await waitForCondition(() => bridge.calls.startOAuth.length === 1)
    expect(bridge.calls.startOAuth).toEqual(['oauth-demo'])
    const authUrl = 'https://auth.example/authorize?client_id=preclient&state=abc'
    bridge.emitStatus([{
      name: 'oauth-demo',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: authUrl },
    }])
    bridge.emitAccounts({
      accounts: [{
        key: 'mcp:oauth-demo',
        operation: { id: 'op-1', authorizationUrl: authUrl },
        display: { phase: 'connecting' },
      }],
    })
    await tick(5)
    view = controller.getViewState()
    expect(view.authUrl).toBe(authUrl)
    expect(envHarness.state.windows).toEqual([authUrl])
    const authLink = findOneMcpDom(doc.body, 'auth-link')
    expect(authLink.getAttribute('href')).toBe(authUrl)
    expect(authLink.getAttribute('target')).toBe('_blank')
    expect(authLink.getAttribute('rel')).toBe('noopener noreferrer')
    expect(authLink.textContent).toBe('Open authorization page →')

    await controller.cancel()
    await connecting.catch(() => {})
    expect(bridge.calls.cancelOAuth).toEqual([{ name: 'oauth-demo', operationId: 'op-1' }])
    expect(bridge.calls.remove).toHaveLength(1)
    expect(envHarness.state.cleared).toBe(1)
    expect(doc.keydownListeners.size).toBe(0)
    expect(doc.body.children).toHaveLength(0)
  })

  it('completes OAuth after connected status, auto-opens one auth URL, and expands Client ID on DCR failure', async () => {
    const doc = new FakeMcpDocument()
    const success = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-ok' },
      envOptions: { document: doc.asDocument() },
      controllerOptions: { connectTimeoutMs: 80, oauthEntryTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    // default optional OAuth fields are collapsed until needed
    expect(findMcpDom(doc.body, 'oauth-advanced')).toHaveLength(1)
    expect(findMcpDom(doc.body, 'oauth-advanced-fields')).toHaveLength(0)
    const connecting = success.controller.connect()
    await tick(5)
    success.bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-ok' }] })
    await waitForCondition(() => success.bridge.calls.startOAuth.length === 1)
    const url = 'https://auth.example/authorize?state=ok'
    success.bridge.emitStatus([{
      name: 'oauth-ok',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'a-ok', phase: 'waiting-browser', authorizationUrl: url },
    }])
    await tick(3)
    expect(success.envHarness.state.windows).toEqual([url])
    success.bridge.emitStatus([{
      name: 'oauth-ok',
      status: { state: 'connected', toolCount: 2, connectedAt: 1 },
      authorization: { id: 'a-ok', phase: 'authorized' },
    }])
    await connecting
    expect(success.controller.getViewState().phase).toBe('connected')
    await tick(10)
    expect(success.envHarness.state.cleared).toBe(1)
    expect(success.envHarness.state.prompts).toEqual([buildMcpStarterPrompt('oauth-ok', 2, 'en')])
    expect(success.controller.hasPendingLaunch()).toBe(false)
    expect(doc.keydownListeners.size).toBe(0)

    const dcrDoc = new FakeMcpDocument()
    const dcr = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-dcr' },
      envOptions: { document: dcrDoc.asDocument() },
      controllerOptions: { connectTimeoutMs: 80, oauthEntryTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    const dcrConnecting = dcr.controller.connect()
    await tick(5)
    dcr.bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-dcr' }] })
    await waitForCondition(() => dcr.bridge.calls.startOAuth.length === 1)
    dcr.bridge.emitStatus([{
      name: 'oauth-dcr',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'a-dcr', phase: 'failed', lastError: 'Dynamic client registration failed: registration_endpoint rejected' },
    }])
    await waitForCondition(() => dcr.controller.getViewState().phase === 'form')
    await tick(5)
    const dcrView = dcr.controller.getViewState()
    expect(dcrView.error?.kind).toBe('dcr')
    expect(dcrView.oauthHighlight).toBe(true)
    expect(dcrView.form.showOAuthAdvanced).toBe(true)
    expect(dcrView.focusTarget).toBe('client-id')
    expect(findMcpDom(dcrDoc.body, 'oauth-advanced-fields')).toHaveLength(1)
    expect(findMcpDom(dcrDoc.body, 'dcr-highlight')).toHaveLength(1)
    expect(findMcpDom(dcrDoc.body, 'error')).toHaveLength(0)
    expect(findOneMcpDom(dcrDoc.body, 'client-id-input').focused).toBe(true)
    expect(dcr.bridge.calls.remove).toHaveLength(1)
    await dcrConnecting.catch(() => {})
    await dcr.controller.cancel()
  })

  it('captures cross-origin OAuth CORS blocks while ignoring background frames from other configured MCP servers', async () => {
    const bridge = createBridgeHarness()
    const doc = new FakeMcpDocument()
    const { controller, envHarness } = await mountReadyController({
      mcp: 'https://api.githubcopilot.com/mcp',
      extra: { auth: 'oauth', name: 'gh-mcp' },
      bridge,
      envOptions: { document: doc.asDocument() },
      servers: {
        available: true,
        revision: 'rev-1',
        servers: [{
          id: 'row-other', name: 'other-mcp', state: 'on',
          raw: { transport: 'streamable-http', url: 'https://other.example/mcp' },
        }],
      },
      controllerOptions: { connectTimeoutMs: 80, oauthEntryTimeoutMs: 30, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    const connecting = controller.connect()
    await tick(5)
    bridge.emitAccounts({ accounts: [{ key: 'mcp:gh-mcp' }] })
    await waitForCondition(() => bridge.calls.startOAuth.length === 1)
    expect(controller.getViewState().phase).toBe('connecting')

    // A background CORS block belonging to another configured MCP service is ignored.
    expect(controller.handleWorkerFrame({
      t: 'dsh-web:mcp-cors-blocked', origin: 'https://other.example',
    })).toBe(false)
    await tick(5)
    expect(controller.getViewState().phase).toBe('connecting')
    expect(controller.getViewState().cors).toBeUndefined()
    expect(bridge.calls.remove).toHaveLength(0)

    // A cross-origin OAuth AS/Token endpoint block is attributed to the active OAuth op.
    expect(controller.handleWorkerFrame({
      t: 'dsh-web:mcp-cors-blocked', origin: 'https://github.com',
    })).toBe(true)
    await waitForCondition(() => controller.getViewState().phase === 'cors')
    await connecting.catch(() => {})
    await tick(5)
    const view = controller.getViewState()
    expect(view.phase).toBe('cors')
    expect(view.cors?.origin).toBe('https://github.com')
    expect(bridge.calls.remove.length).toBeGreaterThanOrEqual(1)
    expect(envHarness.state.cleared).toBe(0)
    await controller.cancel()
  })

  it('guides pre-authorization generic OAuth failures toward API Key or pre-registered Client ID without stealing focus', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-discovery-fail' },
      envOptions: { document: doc.asDocument() },
      controllerOptions: { connectTimeoutMs: 80, oauthEntryTimeoutMs: 30, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    expect(controller.getViewState().form.showOAuthAdvanced).toBe(false)
    const connecting = controller.connect()
    await tick(5)
    bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-discovery-fail' }] })
    await waitForCondition(() => bridge.calls.startOAuth.length === 1)
    bridge.emitStatus([{
      name: 'oauth-discovery-fail',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'disc', phase: 'failed', lastError: 'MCP OAuth request failed' },
    }])
    await waitForCondition(() => controller.getViewState().phase === 'form')
    await connecting.catch(() => {})
    await tick(5)
    const view = controller.getViewState()
    expect(view.error?.kind).toBe('oauth-discovery')
    expect(view.form.showOAuthAdvanced).toBe(true)
    expect(view.oauthHighlight).toBe(false)
    expect(view.focusTarget).toBeUndefined()
    expect(view.focusTarget).not.toBe('client-id')
    expect(findMcpDom(doc.body, 'oauth-advanced-fields')).toHaveLength(1)
    expect(findMcpDom(doc.body, 'dcr-highlight')).toHaveLength(0)
    const expectedEn = 'Could not start OAuth sign-in. This server may not support automatic browser registration (for example, platforms like GitHub require a pre-registered client) or standard OAuth discovery. Try switching to API Key (such as a PAT/token), or enter a pre-registered Client ID below.'
    expect(findOneMcpDom(doc.body, 'error').textContent).toBe(expectedEn)
    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'error').textContent).toBe(
      '无法启动 OAuth 登录：该服务可能不支持浏览器自动注册（例如 GitHub 等需要预注册客户端的平台），或未开启标准 OAuth 发现。建议切换上方「API Key」使用访问令牌（如 PAT）连接；如有预注册 Client ID，可在下方填写后重试。',
    )
    await controller.cancel()
  })

  it('shows post-authorization oauth-exchange guidance without expanding Client ID fields or discovery copy', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-exchange-fail' },
      envOptions: { document: doc.asDocument() },
      controllerOptions: {
        connectTimeoutMs: 80, oauthInteractionTimeoutMs: 100, oauthEntryTimeoutMs: 30, successDelayMs: 5, rowTimeoutMs: 2,
      },
    })
    const connecting = controller.connect()
    await tick(5)
    bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-exchange-fail' }] })
    await waitForCondition(() => bridge.calls.startOAuth.length === 1)
    const authUrl = 'https://auth.example/authorize?state=exchange'
    bridge.emitStatus([{
      name: 'oauth-exchange-fail',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'exch', phase: 'waiting-browser', authorizationUrl: authUrl },
    }])
    await tick(4)
    expect(envHarness.state.windows).toEqual([authUrl])
    expect(controller.getViewState().authUrl).toBe(authUrl)
    expect(controller.getViewState().form.showOAuthAdvanced).toBe(false)
    bridge.emitStatus([{
      name: 'oauth-exchange-fail',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'exch', phase: 'failed', lastError: 'MCP OAuth request failed' },
    }])
    await waitForCondition(() => controller.getViewState().phase === 'form')
    await connecting.catch(() => {})
    await tick(5)
    const view = controller.getViewState()
    expect(view.error?.kind).toBe('oauth-exchange')
    expect(view.form.showOAuthAdvanced).toBe(false)
    expect(view.oauthHighlight).toBe(false)
    expect(view.focusTarget).not.toBe('client-id')
    expect(findMcpDom(doc.body, 'oauth-advanced-fields')).toHaveLength(0)
    expect(findMcpDom(doc.body, 'dcr-highlight')).toHaveLength(0)
    expect(findOneMcpDom(doc.body, 'error').textContent).toBe(
      'OAuth authorization did not finish (the server may have rejected a public client or required a client secret). Retry or switch to API Key.',
    )
    envHarness.setLocale('zh')
    const zhText = findOneMcpDom(doc.body, 'error').textContent
    expect(zhText).toBe('OAuth 授权未能完成（服务可能拒绝了公开客户端或需要客户端密钥），请重试或改用 API Key 连接。')
    expect(zhText).not.toContain('无法启动 OAuth 登录')
    await controller.cancel()
  })

  it('keeps name, bearer token, and OAuth client/scope inputs plus unexpanded details as the same DOM nodes across typing, locale switches, copy-badge, and bridge updates', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      extra: { auth: 'oauth', name: 'stable-mcp' },
      envOptions: { document: doc.asDocument() },
      controllerOptions: { initTimeoutMs: 500, connectTimeoutMs: 80, oauthEntryTimeoutMs: 30, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    expect(controller.getViewState().phase).toBe('form')
    const nameInput = findOneMcpDom(doc.body, 'name-input')
    const oauthDetails = findOneMcpDom(doc.body, 'oauth-advanced')
    const clientInput = findOneMcpDom(doc.body, 'client-id-input')
    const scopeInput = findOneMcpDom(doc.body, 'scope-input')
    expect(oauthDetails.tagName).toBe('DETAILS')
    const detailsState = oauthDetails as unknown as { open: boolean }
    detailsState.open = true

    const typeInto = (input: FakeMcpElement, value: string): void => {
      input.value = value
      input.dispatchEvent({ type: 'input', target: input })
      expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
      expect(findOneMcpDom(doc.body, 'oauth-advanced')).toBe(oauthDetails)
      expect(findOneMcpDom(doc.body, 'client-id-input')).toBe(clientInput)
      expect(findOneMcpDom(doc.body, 'scope-input')).toBe(scopeInput)
    }
    for (const value of ['s', 'st', 'sta', 'stab', 'stable-mcp-ui']) {
      typeInto(nameInput, value)
      expect(nameInput.value).toBe(value)
      expect(findOneMcpDom(doc.body, 'title').textContent).toBe(value)
    }
    for (const value of ['c', 'cl', 'cli']) typeInto(clientInput, value)
    for (const value of ['r', 're', 'rea']) typeInto(scopeInput, value)
    expect(detailsState.open).toBe(true)

    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
    expect(findOneMcpDom(doc.body, 'oauth-advanced')).toBe(oauthDetails)
    expect(findOneMcpDom(doc.body, 'client-id-input')).toBe(clientInput)
    expect(findOneMcpDom(doc.body, 'scope-input')).toBe(scopeInput)
    expect(findOneMcpDom(doc.body, 'kicker').textContent).toContain('第三方远端 MCP')
    expect(findOneMcpDom(doc.body, 'tab-none').textContent).toBe('免登录')
    expect(findOneMcpDom(doc.body, 'tab-oauth').textContent).toBe('账号登录')
    expect(findOneMcpDom(doc.body, 'connect').textContent).toBe('登录并连接')
    expect(detailsState.open).toBe(true)
    envHarness.setLocale('en')
    expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
    expect(findOneMcpDom(doc.body, 'oauth-advanced')).toBe(oauthDetails)
    expect(findOneMcpDom(doc.body, 'client-id-input')).toBe(clientInput)
    expect(findOneMcpDom(doc.body, 'scope-input')).toBe(scopeInput)
    expect(findOneMcpDom(doc.body, 'kicker').textContent).toContain('Third-party Remote MCP')
    expect(findOneMcpDom(doc.body, 'tab-none').textContent).toBe('No Login')
    expect(findOneMcpDom(doc.body, 'connect').textContent).toBe('Sign in & Connect')

    bridge.emitStatus([{ name: 'stable-mcp-ui', status: { state: 'connecting', attempt: 1 } }])
    bridge.emitStatus([])
    bridge.emitServers({
      available: true,
      revision: 'rev-2',
      servers: [{
        id: 'row-conflict', name: 'stable-mcp-ui', state: 'on',
        raw: { transport: 'streamable-http', url: 'https://other.example/mcp' },
      }],
    })
    expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
    expect(findOneMcpDom(doc.body, 'oauth-advanced')).toBe(oauthDetails)
    expect(findOneMcpDom(doc.body, 'client-id-input')).toBe(clientInput)
    expect(findOneMcpDom(doc.body, 'scope-input')).toBe(scopeInput)
    expect(findOneMcpDom(doc.body, 'title').textContent).toBe('stable-mcp-ui')
    expect(findOneMcpDom(doc.body, 'conflict').textContent).toContain('Another server already uses this name')
    const checkbox = findOneMcpDom(doc.body, 'overwrite-checkbox')
    expect(findOneMcpDom(doc.body, 'connect').disabled).toBe(true)
    checkbox.checked = true
    checkbox.dispatchEvent({ type: 'change', target: checkbox })
    expect(findOneMcpDom(doc.body, 'overwrite-checkbox')).toBe(checkbox)
    expect(findOneMcpDom(doc.body, 'connect').disabled).toBe(false)
    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'conflict').textContent).toContain('已有其他服务使用相同名称')
    expect(findOneMcpDom(doc.body, 'overwrite-checkbox')).toBe(checkbox)
    expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
    expect(findOneMcpDom(doc.body, 'oauth-advanced')).toBe(oauthDetails)
    expect(findOneMcpDom(doc.body, 'client-id-input')).toBe(clientInput)
    expect(findOneMcpDom(doc.body, 'scope-input')).toBe(scopeInput)
    envHarness.setLocale('en')

    findOneMcpDom(doc.body, 'tab-bearer').click()
    expect(controller.getViewState().form.auth).toBe('bearer')
    const tokenInput = findOneMcpDom(doc.body, 'token-input')
    for (const value of ['t', 'to', 'tok', 'token-value']) {
      tokenInput.value = value
      tokenInput.dispatchEvent({ type: 'input', target: tokenInput })
      expect(findOneMcpDom(doc.body, 'token-input')).toBe(tokenInput)
      expect(tokenInput.value).toBe(value)
    }
    envHarness.setLocale('zh')
    expect(findOneMcpDom(doc.body, 'token-input')).toBe(tokenInput)
    expect(findOneMcpDom(doc.body, 'token-hint').textContent).toContain('需要自定义 Header')
    expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
    envHarness.setLocale('en')
    expect(findOneMcpDom(doc.body, 'token-input')).toBe(tokenInput)
    expect(findOneMcpDom(doc.body, 'token-hint').textContent).toContain('Using a custom header')

    const writes: string[] = []
    vi.stubGlobal('navigator', { clipboard: { writeText: async (text: string) => { writes.push(text) } } })
    try {
      findOneMcpDom(doc.body, 'copy-badge').click()
      await tick(2)
      expect(writes).toHaveLength(1)
      expect(findOneMcpDom(doc.body, 'token-input')).toBe(tokenInput)
      expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
      expect(findOneMcpDom(doc.body, 'copy-badge').textContent).toBe('Copied Markdown')
    } finally {
      vi.unstubAllGlobals()
    }
    await controller.cancel()
  })

  it('renders deterministic 403 guidance for none, outdated, and current extension states and keeps input nodes stable', async () => {
    const cases = [
      {
        state: 'none' as const,
        en: 'Access denied by the server (403 Forbidden). Some remote MCP servers reject browser Origins with 403—installing the miuAgent Companion extension often resolves this—or the endpoint may restrict access by IP/client allowlist or permissions.',
        zh: '服务端拒绝访问（403 Forbidden）。部分远端 MCP 会以 403 拒绝浏览器 Origin（安装 miuAgent 伴生扩展通常可解决），也可能是该端点限制了客户端/IP 白名单或当前凭据缺少权限。',
        link: true,
        copy: true,
      },
      {
        state: 'outdated' as const,
        en: 'Access denied by the server (403 Forbidden). Your miuAgent Companion extension is outdated and still sends a browser Origin header that some MCP servers reject. Update to v0.1.2+ and reload, or check IP/permission restrictions.',
        zh: '服务端拒绝访问（403 Forbidden）。当前安装的 miuAgent 伴生扩展版本较旧，仍会附带浏览器 Origin 头并可能被部分 MCP 拒绝。请将扩展更新至 v0.1.2+ 后刷新重试，或检查 IP/权限限制。',
        link: true,
        copy: false,
      },
      {
        state: 'current' as const,
        en: 'Access denied by the server (403 Forbidden). This MCP endpoint may restrict access by client/IP allowlist or require additional permissions.',
        zh: '服务端拒绝访问（403 Forbidden）。该 MCP 端点可能限制了客户端/IP 白名单，或当前凭据缺少访问权限。',
        link: false,
        copy: false,
      },
    ]
    for (const entry of cases) {
      const doc = new FakeMcpDocument()
      const writes: string[] = []
      vi.stubGlobal('navigator', { clipboard: { writeText: async (text: string) => { writes.push(text) } } })
      try {
        const { controller, bridge, envHarness } = await mountReadyController({
          envOptions: { document: doc.asDocument() },
          getBridgeState: () => entry.state,
          controllerOptions: { connectTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 5 },
        })
        const connecting = controller.connect()
        await tick()
        bridge.emitServers({
          available: true,
          revision: 'rev-2',
          servers: [{ id: 'row-403', name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
        })
        controller.handleWorkerFrame({
          t: 'dsh-web:mcp-http-status', origin: 'https://mcp-demo.example', status: 403, oauthChallenge: false,
        })
        bridge.emitStatus([{ name: 'mcp-demo', status: { state: 'failed', reason: 'gave-up', lastError: 'HTTP 403' } }])
        await connecting
        await tick(5)
        expect(controller.getViewState().error?.kind).toBe('forbidden')
        expect(controller.getViewState().extensionBridgeState).toBe(entry.state)
        const nameInput = findOneMcpDom(doc.body, 'name-input')
        expect(findOneMcpDom(doc.body, 'error').textContent).toContain(entry.en)
        if (entry.link) {
          const link = findOneMcpDom(doc.body, 'forbidden-extension-link')
          expect(link.getAttribute('href')).toBe('/#extension')
          expect(link.getAttribute('target')).toBe('_blank')
          expect(link.getAttribute('rel')).toBe('noopener noreferrer')
          expect(link.textContent).toBe(entry.state === 'outdated' ? 'Update the companion extension' : 'Get the companion extension')
          expect(link.parent?.getAttribute('class')).toBe('dsh-mcp-launch-error-actions')
        } else {
          expect(findMcpDom(doc.body, 'forbidden-extension-link')).toHaveLength(0)
        }
        if (entry.copy) {
          const copy = findOneMcpDom(doc.body, 'copy-cors')
          copy.click()
          await tick(2)
          expect(writes).toHaveLength(1)
          expect(writes[0]).toContain('403')
          expect(writes[0]).toContain('Origin')
          expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
        } else {
          expect(findMcpDom(doc.body, 'copy-cors')).toHaveLength(0)
        }
        envHarness.setLocale('zh')
        expect(findOneMcpDom(doc.body, 'error').textContent).toContain(entry.zh)
        if (entry.link) {
          const zhLink = findOneMcpDom(doc.body, 'forbidden-extension-link')
          expect(zhLink.getAttribute('href')).toBe('/zh#extension')
          expect(zhLink.textContent).toBe(entry.state === 'outdated' ? '前往更新伴生扩展' : '前往安装伴生扩展')
        }
        expect(findOneMcpDom(doc.body, 'name-input')).toBe(nameInput)
        await controller.cancel()
      } finally {
        vi.unstubAllGlobals()
      }
    }
  })

  it('cancels an in-flight new non-OAuth save/connection with removeServer rollback and full stream cleanup', async () => {
    let resolveSave: ((value: unknown) => void) | undefined
    const bridge = createBridgeHarness()
    bridge.saveHandler = () => new Promise<unknown>(resolve => { resolveSave = resolve })
    const doc = new FakeMcpDocument()
    const { controller, envHarness } = await mountReadyController({
      bridge,
      envOptions: { document: doc.asDocument() },
      controllerOptions: { connectTimeoutMs: 100, rowTimeoutMs: 2, successDelayMs: 5 },
    })
    const connecting = controller.connect()
    await tick()
    expect(bridge.calls.save).toHaveLength(1)
    const cancelling = controller.cancel()
    resolveSave?.(undefined)
    await cancelling
    await connecting
    expect(bridge.calls.remove.length).toBeGreaterThanOrEqual(1)
    expect(bridge.disposed).toEqual({ servers: 1, status: 1, accounts: 1 })
    expect(envHarness.state.cleared).toBe(1)
    expect(controller.hasPendingLaunch()).toBe(false)
    expect(doc.keydownListeners.size).toBe(0)
  })

  it('keeps waiting for browser OAuth interaction past discovery timeout once authorizationUrl/waiting-browser appears and rejects unsafe auth URLs', async () => {
    const doc = new FakeMcpDocument()
    const { controller, bridge, envHarness } = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-slow' },
      envOptions: { document: doc.asDocument() },
      controllerOptions: {
        connectTimeoutMs: 25,
        oauthInteractionTimeoutMs: 160,
        oauthEntryTimeoutMs: 30,
        successDelayMs: 5,
        rowTimeoutMs: 2,
      },
    })
    const connecting = controller.connect()
    await tick(5)
    bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-slow' }] })
    await waitForCondition(() => bridge.calls.startOAuth.length === 1)
    bridge.emitStatus([{
      name: 'oauth-slow',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'slow-attempt', phase: 'waiting-browser', authorizationUrl: 'javascript:alert(1)' },
    }])
    await tick(4)
    expect(envHarness.state.windows).toEqual([])
    expect(controller.getViewState().authUrl).toBeUndefined()
    expect(findMcpDom(doc.body, 'auth-link')).toHaveLength(0)

    const validUrl = 'https://auth.example/authorize?state=slow'
    bridge.emitStatus([{
      name: 'oauth-slow',
      status: { state: 'waiting-authorization', reason: 'missing', lastError: '' },
      authorization: { id: 'slow-attempt', phase: 'waiting-browser', authorizationUrl: validUrl },
    }])
    await tick(4)
    expect(envHarness.state.windows).toEqual([validUrl])
    expect(findMcpDom(doc.body, 'auth-link')).toHaveLength(1)
    await tick(55)
    expect(controller.getViewState().phase).toBe('connecting')
    expect(bridge.calls.cancelOAuth).toHaveLength(0)
    expect(bridge.calls.remove).toHaveLength(0)
    expect(envHarness.state.cleared).toBe(0)

    bridge.emitStatus([{
      name: 'oauth-slow',
      status: { state: 'connected', toolCount: 1, connectedAt: 1 },
      authorization: { id: 'slow-attempt', phase: 'authorized' },
    }])
    await connecting
    await tick(10)
    expect(envHarness.state.prompts).toEqual([buildMcpStarterPrompt('oauth-slow', 1, 'en')])
    expect(controller.hasPendingLaunch()).toBe(false)

    // Before authorizationUrl/waiting-browser, discovery still fails closed at connectTimeoutMs.
    const discovery = await mountReadyController({
      extra: { auth: 'oauth', name: 'oauth-discovery' },
      controllerOptions: {
        connectTimeoutMs: 25,
        oauthInteractionTimeoutMs: 160,
        oauthEntryTimeoutMs: 30,
        successDelayMs: 2,
        rowTimeoutMs: 1,
      },
    })
    const discoveryConnecting = discovery.controller.connect()
    await tick(5)
    discovery.bridge.emitAccounts({ accounts: [{ key: 'mcp:oauth-discovery' }] })
    await waitForCondition(() => discovery.bridge.calls.startOAuth.length === 1)
    await tick(45)
    expect(discovery.controller.getViewState().phase).toBe('form')
    expect(discovery.controller.getViewState().error?.kind).toBe('oauth-discovery')
    expect(discovery.bridge.calls.remove).toHaveLength(1)
    await discoveryConnecting.catch(() => {})
  })

  it('cleans up a newly saved row when mcp-cors-blocked arrives before saveServer resolves', async () => {
    let resolveSave: ((value: unknown) => void) | undefined
    const bridge = createBridgeHarness()
    bridge.saveHandler = () => new Promise<unknown>(resolve => { resolveSave = resolve })
    const { controller, envHarness } = await mountReadyController({
      bridge,
      controllerOptions: { connectTimeoutMs: 80, rowTimeoutMs: 5 },
    })
    const connecting = controller.connect()
    await tick()
    expect(bridge.calls.save).toHaveLength(1)
    controller.handleWorkerFrame({ t: 'dsh-web:mcp-cors-blocked', origin: 'https://mcp-demo.example' })
    await tick(4)
    expect(controller.getViewState().phase).toBe('connecting')
    resolveSave?.(undefined)
    await tick(2)
    bridge.emitServers({
      available: true,
      revision: 'rev-after-save',
      servers: [{ id: 'row-late-cors', name: 'mcp-demo', state: 'on', raw: { url: 'https://mcp-demo.example/mcp' } }],
    })
    await waitForCondition(() => controller.getViewState().phase === 'cors')
    await tick(4)
    expect(bridge.calls.remove).toEqual([{ id: 'row-late-cors', revision: 'rev-after-save' }])
    expect(envHarness.state.cleared).toBe(0)
    await connecting.catch(() => {})
  })

  it('backfills existing names/auth/OAuth fields on Reconfigure and passes the old row id only when the name is unchanged', async () => {
    const oauthDoc = new FakeMcpDocument()
    const oauthExisting = await mountReadyController({
      envOptions: { document: oauthDoc.asDocument() },
      servers: {
        available: true,
        revision: 'rev-old',
        servers: [{
          id: 'old-oauth-row', name: 'my-demo', state: 'on',
          raw: {
            transport: 'streamable-http', url: 'https://mcp-demo.example/mcp',
            oauth: { clientId: 'old-client', scope: 'old-scope' },
          },
        }],
      },
      statuses: [{ name: 'my-demo', status: { state: 'connected', toolCount: 2, connectedAt: 1 } }],
    })
    findOneMcpDom(oauthDoc.body, 'reconfigure').click()
    expect(oauthExisting.controller.getViewState().form).toMatchObject({
      name: 'my-demo', auth: 'oauth', clientId: 'old-client', scope: 'old-scope', showOAuthAdvanced: true,
    })
    await oauthExisting.controller.cancel()

    const bearerRaw = {
      transport: 'streamable-http', url: 'https://mcp-demo.example/mcp',
      headers: { Authorization: 'Bearer ${credential:MCP_MY_DEMO_TOKEN}' },
    }
    // Go through the mounted controller's Reconfigure via the DOM to exercise the handler.
    const bearerDoc = new FakeMcpDocument()
    const existingBearerDoc = await mountReadyController({
      envOptions: { document: bearerDoc.asDocument() },
      servers: {
        available: true,
        revision: 'rev-old',
        servers: [{ id: 'old-bearer-row', name: 'my-demo', state: 'on', raw: bearerRaw }],
      },
      statuses: [{ name: 'my-demo', status: { state: 'connected', toolCount: 2, connectedAt: 1 } }],
      controllerOptions: { connectTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    findOneMcpDom(bearerDoc.body, 'reconfigure').click()
    expect(existingBearerDoc.controller.getViewState().form.name).toBe('my-demo')
    expect(existingBearerDoc.controller.getViewState().form.auth).toBe('bearer')
    const keepingId = existingBearerDoc.controller.connect()
    await tick()
    expect(existingBearerDoc.bridge.calls.save).toHaveLength(1)
    expect(existingBearerDoc.bridge.calls.save[0]?.id).toBe('old-bearer-row')
    expect(existingBearerDoc.bridge.calls.save[0]?.draft.name).toBe('my-demo')
    existingBearerDoc.bridge.emitStatus([{ name: 'my-demo', status: { state: 'connected', toolCount: 2, connectedAt: 1 } }])
    await keepingId
    await tick(10)
    expect(existingBearerDoc.envHarness.state.prompts).toEqual([buildMcpStarterPrompt('my-demo', 2, 'en')])

    const renameDoc = new FakeMcpDocument()
    const renamed = await mountReadyController({
      envOptions: { document: renameDoc.asDocument() },
      servers: {
        available: true,
        revision: 'rev-old',
        servers: [{ id: 'old-bearer-row', name: 'my-demo', state: 'on', raw: bearerRaw }],
      },
      statuses: [{ name: 'my-demo', status: { state: 'connected', toolCount: 2, connectedAt: 1 } }],
      controllerOptions: { connectTimeoutMs: 40, successDelayMs: 5, rowTimeoutMs: 2 },
    })
    findOneMcpDom(renameDoc.body, 'reconfigure').click()
    renamed.controller.setFormValue({ name: 'renamed-demo', token: 'new-token' })
    const newRow = renamed.controller.connect()
    await tick()
    expect(renamed.bridge.calls.save).toHaveLength(1)
    expect(renamed.bridge.calls.save[0]?.id).toBeUndefined()
    expect(renamed.bridge.calls.save[0]?.draft.name).toBe('renamed-demo')
    renamed.bridge.emitStatus([{ name: 'my-demo', status: { state: 'connected', toolCount: 2, connectedAt: 1 } }])
    renamed.bridge.emitStatus([{ name: 'renamed-demo', status: { state: 'connected', toolCount: 1, connectedAt: 1 } }])
    await newRow
    await tick(10)
    expect(renamed.envHarness.state.prompts).toEqual([buildMcpStarterPrompt('renamed-demo', 1, 'en')])
  })


  it('clears the lock conflict phase through clearLockConflict() and returns to the form', async () => {
    const doc = new FakeMcpDocument()
    const { controller } = await mountReadyController({
      envOptions: { document: doc.asDocument() },
    })
    expect(controller.getViewState().phase).toBe('form')
    expect(controller.handleWorkerFrame({ t: 'dsh-web:lock-conflict' })).toBe(true)
    expect(controller.getViewState().phase).toBe('locked')
    expect(findOneMcpDom(doc.body, 'locked-notice').textContent).toContain('Another tab is already running')
    controller.clearLockConflict()
    expect(controller.getViewState().phase).toBe('form')
    expect(findMcpDom(doc.body, 'locked-notice')).toHaveLength(0)
    controller.clearLockConflict()
    expect(controller.getViewState().phase).toBe('form')
    await controller.cancel()
  })

  it('copies the MCP endpoint URL from the locked card without a redundant disabled button and ships spacing/banner/dark-safe styles', async () => {
    const doc = new FakeMcpDocument()
    const { controller } = await mountReadyController({
      envOptions: { document: doc.asDocument() },
    })
    controller.handleWorkerFrame({ t: 'dsh-web:lock-conflict' })
    expect(controller.getViewState().phase).toBe('locked')
    const actionBar = findOneMcpDom(doc.body, 'actions')
    const actionButtons = actionBar.children.filter(child => child.tagName === 'BUTTON')
    expect(actionButtons.map(button => button.textContent)).toEqual(['Close', 'Copy MCP URL'])
    expect(actionButtons.some(button => button.textContent.includes('Locked by another tab'))).toBe(false)

    const writes: string[] = []
    vi.stubGlobal('navigator', {
      clipboard: { writeText: async (text: string) => { writes.push(text) } },
    })
    try {
      findOneMcpDom(doc.body, 'copy-url').click()
      await tick(2)
      expect(writes).toEqual(['https://mcp-demo.example/mcp'])
      expect(writes[0]).not.toContain('miuagent.com/app')
      expect(findOneMcpDom(doc.body, 'copy-url').textContent).toBe('MCP URL copied')
    } finally {
      vi.unstubAllGlobals()
    }
    await controller.cancel()

    const mcpStyle = doc.getElementById('dsh-web-mcp-launch-style')?.textContent ?? ''
    expect(mcpStyle).toContain('.dsh-mcp-launch-form{display:flex;flex-direction:column;gap:12px;}')
    expect(mcpStyle).toContain('.dsh-mcp-launch-notices{display:flex;flex-direction:column;gap:10px;}')
    expect(mcpStyle).toContain('margin:auto 0;')
    expect(mcpStyle).toContain('body.dsh-has-banner .dsh-mcp-launch-backdrop{padding-top:56px;}')
    expect(mcpStyle).toContain('@media (prefers-color-scheme:dark)')
    expect(mcpStyle).toContain('--dsh-launch-elevated:#231F1C')
    const skillSource = readFileSync(resolve(process.cwd(), 'src', 'web', 'skill-runner.ts'), 'utf8')
    expect(skillSource).toContain('.dsh-skill-launch-notices{display:flex;flex-direction:column;gap:10px;}')
    expect(skillSource).toContain('body.dsh-has-banner .dsh-skill-launch-backdrop{padding-top:56px;}')
    expect(skillSource).toContain('--dsh-launch-elevated:#231F1C')
    expect(skillSource).toContain('margin:auto 0;')
  })

})
