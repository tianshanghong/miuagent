import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VAULT_REF_PREFIX, extractVaultRefSentinels, isDshWebControlFrame, parseVaultRefSentinel,
  substituteVaultRefSentinels, vaultRefSentinel,
} from '../src/shared/protocol.ts'
import { parseMcpConfigFromPatch, McpConfigRegistry } from '../src/worker/mcp-config.ts'
import {
  applyNamedRefsNow, classifyCredentialWritePath, getNamedRefEntry, getNamedRefs, getVaultSnapshot,
  primeVault, processCredentialWrite, removeNamedRefsNow, sanitizeCredentialsText, scrubCredentialsText,
  setByokApiKey, setNamedRef, type CredentialScrubState,
} from '../src/worker/vault.ts'
import { handleMcpBridgeFrame, installFetchInterceptor, isMcpBridgeFrame } from '../src/worker/fetch-interceptor.ts'
import { dispatchWorkerControlFrame } from '../src/worker/control-router.ts'
import { McpPageBridge, MCP_BRIDGE_CHANNEL, MCP_BRIDGE_READY_TIMEOUT_MS, MCP_BRIDGE_SOURCE_EXTENSION } from '../src/web/mcp-bridge.ts'
import { base64ToBytes, bytesToBase64 } from '../src/shared/base64.ts'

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
    expect(notifications).toEqual([])
    // An origin that was never blocked emits no redundant cleared frame.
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
    expect('permissions' in manifest).toBe(false)
    expect('action' in manifest).toBe(false)
    expect(manifest.background).toEqual({ service_worker: 'background.js' })
    const contentScripts = manifest.content_scripts as Array<{ matches?: string[] }>
    expect(contentScripts[0]?.matches).toEqual(['http://127.0.0.1/*', 'http://localhost/*'])
    const content = readFileSync(resolve(root, 'content.js'), 'utf8')
    const background = readFileSync(resolve(root, 'background.js'), 'utf8')
    const core = readFileSync(resolve(root, 'bridge-core.js'), 'utf8')
    const readme = readFileSync(resolve(root, 'README.md'), 'utf8')
    expect(manifest.version).toBe('0.1.1')
    expect(content).toContain('chrome.runtime.connect')
    expect(content).toContain("name: 'dsh-mcp-bridge'")
    expect(content).toContain('window.postMessage')
    expect(content).toContain('const KEEPALIVE_INTERVAL_MS = 20_000')
    expect(content).toContain("type: 'keepalive'")
    expect(content).toContain('clearInterval(entry.keepaliveTimer)')
    expect(background).toContain("message.type === 'keepalive'")
    expect(background).toContain("type: 'keepalive'")
    expect(background).toContain('credentials: \'omit\'')
    expect(background).toContain('redirect: \'error\'')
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
  it('sends keepalives at 20s/40s/60s, echoes through background, leaks no window frames, and clears timers on every termination path', () => {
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

      const startRequest = (id: number): void => {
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
      }
      const keepalives = (messages: Array<Record<string, unknown>>, id: number): Array<Record<string, unknown>> =>
        messages.filter(message => message.type === 'keepalive' && message.id === id)

      // Slow 65s fetch: per-request keepalive fires at 20s, 40s and 60s.
      startRequest(1)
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
      startRequest(2)
      expect(vi.getTimerCount()).toBe(1)
      backgroundPort.postMessage({ type: 'error', id: 2, message: 'upstream failed' })
      expect(pageMessages.some(message => message.type === 'error' && message.id === 2)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      // Termination 3: page abort releases the timer.
      startRequest(3)
      expect(vi.getTimerCount()).toBe(1)
      emitFromPage({ channel: coreApi.CHANNEL, source: coreApi.PAGE_SOURCE, type: 'abort', id: 3 })
      expect(vi.getTimerCount()).toBe(0)

      // Termination 4: port disconnect releases the timer.
      startRequest(4)
      expect(vi.getTimerCount()).toBe(1)
      backgroundPort.disconnect()
      expect(pageMessages.some(message => message.type === 'error' && message.id === 4)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      // Send failure catches, clears the keepalive timer, and notifies the
      // page so the pending Host Worker request fails instead of hanging.
      startRequest(5)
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
    const expectedZip = resolve(process.cwd(), 'public', 'downloads', 'miuagent-companion-v0.1.1.zip')
    const sourceBefore = readTree(sourceRoot)
    const result = mod.buildProdExtension({ origin: 'https://miuagent.com' })
    expect(result.origin).toBe('https://miuagent.com')
    expect(result.outputDir).toBe(outputRoot)
    expect(result.version).toBe('0.1.1')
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
      const nextZip = join(zipDir, 'miuagent-companion-v0.1.1.zip')
      mod.buildProdExtension({
        origin: 'https://miuagent.com',
        outputDir: join(tempRoot, 'extension-prod'),
        zipPath: nextZip,
      })
      expect(readdirSync(zipDir).sort()).toEqual(['miuagent-companion-v0.1.1.zip'])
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
    expect(bridgeCore).not.toContain('localhost')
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

