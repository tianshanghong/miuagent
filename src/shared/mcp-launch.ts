/**
 * Pure, fail-closed validation and copy helpers for `?mcp=` launch links.
 * Nothing here touches the DOM, the network, or any storage; unknown query
 * parameters (including any token, key, header, or prompt) are ignored.
 */

export type McpLaunchAuth = 'none' | 'bearer' | 'oauth'

export interface McpLaunchSpec {
  /** Parsed public HTTPS MCP endpoint with any fragment removed. */
  readonly url: string
  /** Lowercase hostname (URL-normalized IPv4/Punycode included). */
  readonly host: string
  /** Validated public launch name, or a safe name derived from the host. */
  readonly name: string
  /** Explicitly requested auth mode, or undefined for the default flow. */
  readonly auth: McpLaunchAuth | undefined
  readonly clientId: string | undefined
  readonly scope: string | undefined
  readonly hasUrlOAuthParams: boolean
}

export class McpLaunchError extends Error {
  override readonly name = 'McpLaunchError'
  readonly code = 'invalid_url' as const

  constructor(message: string) {
    super(message)
  }
}

const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u
const NAME_OAUTH_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u
const NAME_BASIC_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u
const MAX_URL_LENGTH = 2048
const MAX_OAUTH_PARAM_LENGTH = 256

function invalid(message: string): never {
  throw new McpLaunchError(message)
}

function parseIPv4(host: string): readonly number[] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return undefined
  const parts = host.split('.').map(part => Number(part))
  if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return parts
}

function isPublicIPv4(parts: readonly number[]): boolean {
  const [a, b] = parts
  if (a === undefined || b === undefined) return false
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a >= 224) return false
  return true
}

function parseIPv6Hextets(host: string): readonly number[] | undefined {
  if (!host.startsWith('[') || !host.endsWith(']')) return undefined
  const raw = host.slice(1, -1).toLowerCase()
  if (raw === '' || raw.includes('%') || raw.includes('.')) return undefined
  if (!/^[0-9a-f:]+$/u.test(raw)) return undefined
  const halves = raw.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (side: string): number[] | undefined => {
    if (side === '') return []
    const groups = side.split(':')
    const out: number[] = []
    for (const group of groups) {
      if (group.length === 0 || group.length > 4 || !/^[0-9a-f]+$/u.test(group)) return undefined
      out.push(Number.parseInt(group, 16))
    }
    return out
  }
  if (halves.length === 1) {
    const all = parseSide(halves[0] as string)
    return all !== undefined && all.length === 8 ? all : undefined
  }
  const left = parseSide(halves[0] as string)
  const right = parseSide(halves[1] as string)
  if (left === undefined || right === undefined) return undefined
  if (left.length + right.length >= 8) return undefined
  const zeros = new Array<number>(8 - left.length - right.length).fill(0)
  return [...left, ...zeros, ...right]
}

function isPublicIPv6(host: string): boolean {
  const hextets = parseIPv6Hextets(host)
  if (hextets === undefined) return false
  const first = hextets[0] ?? 0
  // Only global unicast 2000::/3 is accepted; this rejects ::, ::1, fc00::/7,
  // fe80::/10, multicast, and IPv4-mapped/embedded literals.
  return (first & 0xe000) === 0x2000
}

function isForbiddenHostname(host: string): boolean {
  if (host === '' || host.length > 253) return true
  if (host === 'localhost') return true
  for (const suffix of ['.localhost', '.local', '.internal', '.localdomain']) {
    if (host.endsWith(suffix)) return true
  }
  return false
}

export function deriveMcpServerName(hostname: string): string {
  let host = hostname.toLowerCase().replace(/\.+$/u, '')
  if (host.startsWith('[') || host === '') return 'remote-mcp'
  let stripped = true
  while (stripped) {
    stripped = false
    for (const prefix of ['mcp.', 'api.', 'www.', 'open.']) {
      if (host.startsWith(prefix) && host.length > prefix.length) {
        host = host.slice(prefix.length)
        stripped = true
      }
    }
  }
  const firstLabel = host.split('.')[0] ?? ''
  let candidate = firstLabel.toLowerCase().replace(/[^a-z0-9-]/gu, '-').replace(/-+/gu, '-').replace(/^-+|-+$/gu, '')
  if (candidate === '') return 'remote-mcp'
  if (!/^[a-z]/u.test(candidate)) candidate = `mcp-${candidate}`
  candidate = candidate.slice(0, 32)
  return NAME_OAUTH_PATTERN.test(candidate) ? candidate : 'remote-mcp'
}

function readOptionalOAuthParam(label: string, value: string | null): string | undefined {
  if (value === null) return undefined
  if (CONTROL_CHAR.test(value)) invalid(`Invalid ${label}`)
  const trimmed = value.trim()
  if (trimmed.length > MAX_OAUTH_PARAM_LENGTH) invalid(`${label} is too long`)
  return trimmed === '' ? undefined : trimmed
}

/** Parse and strictly validate a `?mcp=` launch URL and its safe public options. */
export function parseMcpLaunchSpec(params: URLSearchParams): McpLaunchSpec {
  const rawMcp = params.get('mcp')
  if (rawMcp === null) invalid('Missing MCP server URL')
  const raw = rawMcp.trim()
  if (raw === '') invalid('Empty MCP server URL')
  if (CONTROL_CHAR.test(raw)) invalid('Control characters are not allowed in MCP server URL')
  if (raw.length > MAX_URL_LENGTH) invalid('MCP server URL is too long')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    invalid('Malformed MCP server URL')
  }
  if (url.protocol !== 'https:') invalid('Only public https:// MCP server URLs are accepted')
  if (url.username !== '' || url.password !== '') invalid('Embedded credentials are not allowed in MCP server URL')
  url.hash = ''
  const host = url.hostname.toLowerCase()
  if (host.startsWith('[')) {
    if (!isPublicIPv6(host)) invalid('Private or non-public IPv6 MCP endpoints are not allowed')
  } else {
    if (isForbiddenHostname(host)) invalid('Local or private MCP hostnames are not allowed')
    if (host.endsWith('.')) invalid('MCP hostname must not end with a dot')
    const ipv4 = parseIPv4(host)
    if (ipv4 !== undefined) {
      if (!isPublicIPv4(ipv4)) invalid('Private or non-public IPv4 MCP endpoints are not allowed')
    } else {
      if (!host.includes('.') || host.startsWith('.') || host.includes('..')) {
        invalid('MCP hostname must be a public multi-label domain')
      }
    }
  }

  const derivedName = deriveMcpServerName(host)
  let name = derivedName
  const rawName = params.get('name')
  if (rawName !== null) {
    const trimmedName = rawName.trim()
    if (!CONTROL_CHAR.test(trimmedName) && NAME_OAUTH_PATTERN.test(trimmedName)) name = trimmedName
  }
  const rawAuth = params.get('auth')?.trim()
  const auth: McpLaunchAuth | undefined = rawAuth === 'none' || rawAuth === 'bearer' || rawAuth === 'oauth'
    ? rawAuth
    : undefined
  const clientId = readOptionalOAuthParam('client_id', params.get('client_id'))
  const scope = readOptionalOAuthParam('scope', params.get('scope'))
  return {
    url: url.href,
    host,
    name,
    auth,
    clientId,
    scope,
    hasUrlOAuthParams: clientId !== undefined || scope !== undefined,
  }
}

/** Canonical form used to identify whether the same remote server is already configured. */
export function normalizeMcpUrl(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  try {
    const url = new URL(trimmed)
    url.hash = ''
    if (url.pathname.length > 1) {
      const trimmedPath = url.pathname.replace(/\/+$/u, '')
      url.pathname = trimmedPath === '' ? '/' : trimmedPath
    }
    return url.href
  } catch {
    return trimmed
  }
}

/** Match upstream credentialRef() name normalization to catch my-app vs my_app collisions. */
export function normalizeMcpNameKey(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')
}

/** Validate a server name under the stricter OAuth naming rule when OAuth is used. */
export function validateMcpServerName(name: string, auth: McpLaunchAuth): string | null {
  if (auth === 'oauth') {
    return NAME_OAUTH_PATTERN.test(name)
      ? null
      : 'Name must start with a lowercase letter and use only lowercase letters, digits, and hyphens (max 32 characters).'
  }
  return NAME_BASIC_PATTERN.test(name)
    ? null
    : 'Name may contain only letters, digits, underscores, and hyphens (1-32 characters).'
}

/** Build the copyable Markdown badge for a remote MCP launch link. */
export function buildMcpBadgeMarkdown(spec: McpLaunchSpec, origin = 'https://miuagent.com'): string {
  const params = new URLSearchParams()
  params.set('mcp', spec.url)
  if (spec.name !== '') params.set('name', spec.name)
  if (spec.auth !== undefined) params.set('auth', spec.auth)
  if (spec.clientId !== undefined) params.set('client_id', spec.clientId)
  if (spec.scope !== undefined) params.set('scope', spec.scope)
  return `[![Connect in miuAgent](${origin}/badge-connect-mcp.svg)](${origin}/app?${params.toString()})`
}

function safeServerName(name: string): string {
  const trimmed = String(name).trim()
  const cleaned = trimmed.replace(/[^A-Za-z0-9_-]/gu, '-').slice(0, 32)
  return /^[A-Za-z0-9_-]{1,32}$/u.test(cleaned) ? cleaned : 'remote-mcp'
}

function safeSkillName(name: string): string {
  const trimmed = String(name).trim()
  const cleaned = trimmed.toLowerCase().replace(/[^a-z0-9-]/gu, '-').slice(0, 64)
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(cleaned) ? cleaned : 'skill'
}

function safeToolCount(toolCount: number): number {
  if (!Number.isFinite(toolCount)) return 0
  return Math.max(0, Math.floor(toolCount))
}

/** Local-only bilingual starter prompt for a freshly connected MCP server. */
export function buildMcpStarterPrompt(serverName: string, toolCount: number, locale: 'en' | 'zh'): string {
  const name = safeServerName(serverName)
  const count = safeToolCount(toolCount)
  if (locale === 'zh') {
    return `我刚连接了「${name}」MCP 服务（共 ${String(count)} 个工具已就绪）。请先简要说明你能用它帮我做什么，并给我 3 个可以直接尝试的具体任务。`
  }
  return `I just connected the "${name}" MCP server (${String(count)} tools ready). Briefly summarize what you can do with it and suggest 3 concrete tasks I can try right now.`
}

/** Local-only bilingual starter prompt for a freshly installed GitHub skill. */
export function buildSkillStarterPrompt(skillName: string, userInvocable: boolean, locale: 'en' | 'zh'): string {
  const name = safeSkillName(skillName)
  if (locale === 'zh') {
    if (userInvocable) {
      return `/${name} 请先简要说明这个 Skill 能帮我做什么，并给出 1 个最快的上手示例（如果自带样例数据，直接带我跑一遍）。`
    }
    return `请使用 ${name} Skill。请先简要说明这个 Skill 能帮我做什么，并给出 1 个最快的上手示例（如果自带样例数据，直接带我跑一遍）。`
  }
  if (userInvocable) {
    return `/${name} Briefly explain what this skill can do for me, and walk me through 1 quick starter example (if it includes sample data, run it directly).`
  }
  return `Please use the ${name} skill. Briefly explain what this skill can do for me, and walk me through 1 quick starter example (if it includes sample data, run it directly).`
}

export const PENDING_SKILL_DRAFT_KEY = 'miuagent:pending-skill-draft'
export const PENDING_SKILL_DRAFT_TTL_MS = 5 * 60 * 1000

/** One-shot same-origin sessionStorage draft consumer with fail-closed validation. */
export function consumePendingSkillDraft(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | undefined,
  expectedSkill: string,
  now = Date.now(),
): string | undefined {
  if (storage === undefined) return undefined
  const expected = expectedSkill.trim()
  let raw: string | null = null
  try {
    raw = storage.getItem(PENDING_SKILL_DRAFT_KEY)
  } catch {
    raw = null
  }
  try {
    storage.removeItem(PENDING_SKILL_DRAFT_KEY)
  } catch { /* ignore unavailable storage */ }
  if (expected === '' || raw === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const payload = parsed as Record<string, unknown>
  if (payload.skill !== expected) return undefined
  if (typeof payload.expiresAt !== 'number' || !Number.isFinite(payload.expiresAt) || now > payload.expiresAt) {
    return undefined
  }
  if (typeof payload.text !== 'string' || payload.text.trim() === '') return undefined
  return payload.text.trim()
}

/** Build a local-only starter prompt that carries a consumed draft verbatim. */
export function buildSkillDraftPrompt(
  skillName: string,
  userInvocable: boolean,
  draftText: string,
  locale: 'en' | 'zh',
): string {
  const name = safeSkillName(skillName)
  if (locale === 'zh') {
    if (userInvocable) {
      return `/${name} 请使用 ${name} Skill 处理以下文本（完整保留所有事实、引语与数字）：\n\n${draftText}`
    }
    return `请使用 ${name} Skill 处理以下文本（完整保留所有事实、引语与数字）：\n\n${draftText}`
  }
  if (userInvocable) {
    return `/${name} Please apply the ${name} skill to the following text (keep all facts intact):\n\n${draftText}`
  }
  return `Please use the ${name} skill on the following text (keep all facts intact):\n\n${draftText}`
}


function safeCollectionSkillNames(skillNames: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of skillNames) {
    const name = safeSkillName(raw)
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out.length > 0 ? out : ['skill']
}

/** Local-only bilingual starter prompt for a batch-installed skill collection. */
export function buildSkillCollectionStarterPrompt(
  skillNames: readonly string[],
  locale: 'en' | 'zh',
): string {
  const names = safeCollectionSkillNames(skillNames)
  const total = names.length
  const shown = names.slice(0, 8)
  if (locale === 'zh') {
    const list = shown.join('、') + (total > 8 ? ` 等共 ${String(total)} 个` : '')
    return `我刚批量安装了 ${String(total)} 个 Skill（${list}）。请先简要说明这一套 Skill 各自的作用和配合方式，并建议我从哪一个开始。`
  }
  const list = shown.join(', ') + (total > 8 ? ` and ${String(total - 8)} more` : '')
  return `I just installed ${String(total)} skills (${list}). Briefly summarize what each skill does, how they work together, and suggest the best one to start with.`
}
