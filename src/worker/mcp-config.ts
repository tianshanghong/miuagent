/**
 * Secure parser for MCP server rows stored in the user profile patch VFS file
 * (`/dsh/home/profiles/web/cordis.patch.yml`). YAML `!!js` tags are resolved as
 * inert strings and never evaluated. Only enabled, streamable-http rows with an
 * http(s) URL contribute configured origins and reference allowlists.
 */
import { parseDocument } from 'yaml'
import { extractVaultRefSentinels } from '../shared/protocol.ts'

export const MCP_SERVER_ROW_NAME = '@deepseek-ai/dsh-mcp-manager/server'
export const PROFILE_PATCH_VFS_PATH = '/dsh/home/profiles/web/cordis.patch.yml'

export interface McpServerConfig {
  readonly id: string
  readonly serverName: string
  readonly url: string
  readonly origin: string
  readonly headers: Readonly<Record<string, string>>
  readonly refs: readonly string[]
  readonly hasOAuth: boolean
}

export interface ParsedMcpConfig {
  readonly servers: readonly McpServerConfig[]
  readonly origins: readonly string[]
  /** Target origin -> credential reference names allowed to be substituted for that origin. */
  readonly refsByOrigin: Readonly<Record<string, readonly string[]>>
  /** Deduplicated origins of enabled streamable-http servers configured with OAuth. */
  readonly oauthOrigins: readonly string[]
}

const CREDENTIAL_TEMPLATE = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function collectRefs(value: unknown, into: Set<string>): void {
  if (typeof value !== 'string') return
  for (const match of value.matchAll(CREDENTIAL_TEMPLATE)) into.add(match[1] as string)
  for (const name of extractVaultRefSentinels(value)) into.add(name)
}

interface RowState {
  id: string
  name?: string
  disabled: boolean
  config?: Record<string, unknown>
}

function collectRows(value: unknown, states: Map<string, RowState>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRows(item, states)
    return
  }
  const map = record(value)
  if (map === undefined) return
  if (Array.isArray(map.insert)) {
    collectRows(map.insert, states)
  }
  if (typeof map.id === 'string' && ('name' in map || 'config' in map || 'disabled' in map)) {
    const id = map.id
    const existing = states.get(id)
    const next: RowState = existing ?? { id, disabled: false }
    if (typeof map.name === 'string') next.name = map.name
    if (typeof map.disabled === 'boolean') next.disabled = map.disabled
    else if (typeof map.disabled === 'string') next.disabled = true // inert !!js expression: fail closed
    const config = record(map.config)
    if (config !== undefined) next.config = config
    states.set(id, next)
  }
  // Nested include/group rows can carry inserts too; only walk known containers.
  for (const key of ['include', 'rows', 'servers', 'plugins']) {
    if (key in map) collectRows(map[key], states)
  }
}

function enabledMcpServers(value: unknown): McpServerConfig[] {
  const states = new Map<string, RowState>()
  collectRows(value, states)
  const servers: McpServerConfig[] = []
  for (const state of states.values()) {
    if (state.disabled) continue
    if (state.name !== MCP_SERVER_ROW_NAME) continue
    const config = state.config
    if (config === undefined) continue
    if (config.transport !== 'streamable-http') continue
    if (typeof config.serverName !== 'string' || config.serverName === '') continue
    const rawUrl = typeof config.url === 'string' ? config.url.trim() : ''
    if (rawUrl === '') continue
    let origin: string
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      origin = parsed.origin
    } catch {
      // A URL templated in its authority cannot be proven; skip fail-closed.
      continue
    }
    const headers: Record<string, string> = {}
    const rawHeaders = record(config.headers)
    if (rawHeaders !== undefined) {
      for (const [key, headerValue] of Object.entries(rawHeaders)) {
        if (typeof headerValue === 'string') headers[key] = headerValue
      }
    }
    const refs = new Set<string>()
    collectRefs(rawUrl, refs)
    for (const headerValue of Object.values(headers)) collectRefs(headerValue, refs)
    servers.push({
      id: state.id,
      serverName: config.serverName,
      url: rawUrl,
      origin,
      headers,
      refs: [...refs],
      hasOAuth: record(config.oauth) !== undefined,
    })
  }
  return servers
}

/**
 * Parse MCP server configuration from a profile `cordis.patch.yml` text.
 * Malformed documents and hostile `!!js` tags never execute code; malformed
 * input fails closed to an empty configuration.
 */
export function parseMcpConfigFromPatch(text: string): ParsedMcpConfig {
  if (typeof text !== 'string' || text.trim() === '') {
    return { servers: [], origins: [], refsByOrigin: {}, oauthOrigins: [] }
  }
  try {
    const document = parseDocument(text, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
      uniqueKeys: false,
    })
    if (document.errors.length > 0) return { servers: [], origins: [], refsByOrigin: {}, oauthOrigins: [] }
    const value: unknown = document.toJS({ maxAliasCount: 100 })
    const servers = enabledMcpServers(value)
    const origins = new Set<string>()
    const oauthOrigins = new Set<string>()
    const refsByOriginSets = new Map<string, Set<string>>()
    for (const server of servers) {
      origins.add(server.origin)
      if (server.hasOAuth) oauthOrigins.add(server.origin)
      let refs = refsByOriginSets.get(server.origin)
      if (refs === undefined) {
        refs = new Set<string>()
        refsByOriginSets.set(server.origin, refs)
      }
      for (const ref of server.refs) refs.add(ref)
    }
    const refsByOrigin: Record<string, readonly string[]> = {}
    for (const [origin, refs] of refsByOriginSets) refsByOrigin[origin] = [...refs]
    return { servers, origins: [...origins], refsByOrigin, oauthOrigins: [...oauthOrigins] }
  } catch {
    return { servers: [], origins: [], refsByOrigin: {}, oauthOrigins: [] }
  }
}

/** Mutable registry shared between the VFS profile listener and fetch interceptor. */
export class McpConfigRegistry {
  private current: ParsedMcpConfig = { servers: [], origins: [], refsByOrigin: {}, oauthOrigins: [] }
  private origins = new Set<string>()
  private refsByOrigin = new Map<string, Set<string>>()

  get config(): ParsedMcpConfig {
    return this.current
  }

  get originsList(): readonly string[] {
    return this.current.origins
  }

  updateFromPatch(text: string): ParsedMcpConfig {
    const parsed = parseMcpConfigFromPatch(text)
    this.current = parsed
    this.origins = new Set(parsed.origins)
    this.refsByOrigin = new Map()
    for (const [origin, refs] of Object.entries(parsed.refsByOrigin)) {
      this.refsByOrigin.set(origin, new Set(refs))
    }
    return parsed
  }

  isConfiguredOrigin(origin: string): boolean {
    return this.origins.has(origin)
  }

  allowedRefs(origin: string): ReadonlySet<string> {
    return this.refsByOrigin.get(origin) ?? new Set<string>()
  }

  isRefAllowed(origin: string, name: string): boolean {
    return this.refsByOrigin.get(origin)?.has(name) === true
  }

  originOfRef(name: string): readonly string[] {
    const origins: string[] = []
    for (const [origin, refs] of this.refsByOrigin) {
      if (refs.has(name)) origins.push(origin)
    }
    return origins
  }
}
