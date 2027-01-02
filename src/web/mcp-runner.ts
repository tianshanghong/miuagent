/**
 * Lazy Remote MCP Launch Card for `/app?mcp=<https-url>`. It is loaded only
 * when `?mcp=` is present, talks exclusively through the thin upstream
 * connectors/mcpManager/connectorAccounts bridge registered by the branding
 * plugin, and keeps all credentials in the existing private Vault flow.
 */
import type { EarlyAccessInterest, EarlyAccessLocale } from '../shared/early-access.ts'
import type { McpExtensionBridgeState } from './mcp-bridge.ts'
import {
  McpLaunchError,
  buildMcpBadgeMarkdown,
  buildMcpStarterPrompt,
  deriveMcpServerName,
  normalizeMcpNameKey,
  normalizeMcpUrl,
  parseMcpLaunchSpec,
  validateMcpServerName,
  type McpLaunchAuth,
  type McpLaunchSpec,
} from '../shared/mcp-launch.ts'

// ── Upstream public bridge shapes (structural, no runtime imports) ──────────

export interface McpDraftRow {
  readonly key: string
  readonly value: string
  readonly secret: boolean
  readonly ref?: string | undefined
}

export interface McpServerDraft {
  readonly name: string
  readonly transport: 'streamable-http'
  readonly url: string
  readonly headers: readonly McpDraftRow[]
  readonly command: string
  readonly args: readonly string[]
  readonly env: readonly McpDraftRow[]
  readonly cwd: string
  readonly auth: 'none' | 'token' | 'oauth'
  readonly token: string
  readonly tokenRef?: string | undefined
  readonly clientId: string
  readonly scope: string
}

export interface ConnectorServerRow {
  readonly id: string
  readonly name: string
  readonly state: 'on' | 'off' | 'failed'
  readonly error?: string
  readonly raw?: Readonly<Record<string, unknown>>
  readonly inherited?: boolean
}

export interface ConnectorsListView {
  readonly available: boolean
  readonly revision?: string
  readonly servers?: readonly ConnectorServerRow[]
}

export interface McpServerStatus {
  readonly state: string
  readonly attempt?: number
  readonly toolCount?: number
  readonly connectedAt?: number
  readonly lastError?: string
  readonly reason?: string
  readonly result?: unknown
}

export interface McpOAuthAttemptView {
  readonly id: string
  readonly phase: 'starting' | 'waiting-browser' | 'exchanging' | 'committing' | 'authorized' | 'cancelled' | 'failed'
  readonly authorizationUrl?: string
  readonly lastError?: string
}

export interface McpServerStatusView {
  readonly name: string
  readonly configured?: boolean
  readonly status: McpServerStatus
  readonly authorization?: McpOAuthAttemptView
}

export interface ConnectorAccountEntryView {
  readonly key: string
  readonly display?: {
    readonly phase?: string
    readonly failure?: { readonly text?: unknown; readonly details?: readonly string[] }
  }
  readonly operation?: { readonly id: string; readonly authorizationUrl?: string }
  readonly result?: { readonly id: string; readonly outcome?: string; readonly notice?: unknown }
}

export interface ConnectorAccountsView {
  readonly accounts: readonly ConnectorAccountEntryView[]
}

export interface McpHostBridge {
  watchServers(onUpdate: (value: ConnectorsListView) => void, onError: (error: unknown) => void): () => void
  watchStatus(onUpdate: (value: readonly McpServerStatusView[]) => void, onError: (error: unknown) => void): () => void
  watchAccounts(onUpdate: (value: ConnectorAccountsView) => void, onError: (error: unknown) => void): () => void
  saveServer(draft: McpServerDraft, revision: string, id?: string): Promise<unknown>
  removeServer(id: string, revision: string): Promise<unknown>
  setServerEnabled(id: string, enabled: boolean, revision: string): Promise<unknown>
  restartServer(name: string): Promise<unknown>
  startOAuth(name: string): Promise<unknown>
  cancelOAuth(name: string, operationId: string): Promise<unknown>
}

export interface McpRunnerEnvironment {
  readonly search: string
  readonly getLocale: () => EarlyAccessLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hasMountedFolders: () => boolean
  readonly isEphemeral: () => boolean
  readonly hasExtension: () => boolean
  readonly earlyAccessUrl: (interest: EarlyAccessInterest, locale?: EarlyAccessLocale) => string
  readonly clearMcpFromUrl: () => void
  readonly reloadWithUrl: () => void
  readonly openSession: (prompt: string) => void | Promise<void>
  readonly hasSessionOpener?: () => boolean
  readonly subscribeSessionOpener?: (listener: () => void) => () => void
  readonly getHostBridge?: () => McpHostBridge | undefined
  readonly subscribeHostBridge?: (listener: () => void) => () => void
  readonly document?: Document
  readonly getCurrentUrl?: () => string
  readonly openWindow?: (url: string) => void
  readonly userAgent?: string
  readonly maxTouchPoints?: number
  readonly getBridgeState?: () => McpExtensionBridgeState
  readonly onPendingChange?: (pending: boolean) => void
}

export type McpRunnerPhase =
  | 'invalid'
  | 'locked'
  | 'unavailable'
  | 'preparing'
  | 'form'
  | 'connecting'
  | 'connected'
  | 'cors'
  | 'existing-connected'
  | 'existing-issues'

export type McpErrorKind =
  | 'invalid-name'
  | 'name-conflict'
  | 'token-missing'
  | 'save-conflict'
  | 'save-failed'
  | 'oauth-required'
  | 'auth-required'
  | 'auth-rejected'
  | 'not-mcp'
  | 'generic'
  | 'dcr'
  | 'oauth-failed'
  | 'oauth-discovery'
  | 'oauth-exchange'
  | 'forbidden'

export interface McpExistingView {
  readonly server: ConnectorServerRow
  readonly status?: McpServerStatusView
  readonly connected: boolean
  readonly toolCount?: number
  readonly isOAuth: boolean
  readonly canEnable: boolean
  readonly canReauthorize: boolean
  readonly canRetry: boolean
}

export interface McpLaunchFormView {
  readonly name: string
  readonly auth: McpLaunchAuth
  readonly token: string
  readonly clientId: string
  readonly scope: string
  readonly showOAuthAdvanced: boolean
  readonly overwriteChecked: boolean
}

export interface McpLaunchViewState {
  readonly phase: McpRunnerPhase
  readonly spec?: McpLaunchSpec
  readonly invalidMessage?: string
  readonly bridgeReady: boolean
  readonly serversAvailable: boolean
  readonly ephemeral: boolean
  readonly hasMountedFolders: boolean
  readonly form: McpLaunchFormView
  readonly reconfigure: boolean
  readonly existing?: McpExistingView
  readonly conflict?: { readonly server: ConnectorServerRow; readonly key: string; readonly otherUrl: string }
  readonly error?: { readonly kind: McpErrorKind; readonly detail?: string }
  readonly nameError?: string
  readonly authUrl?: string
  readonly connected?: { readonly name: string; readonly toolCount: number }
  readonly cors?: { readonly origin: string; readonly desktopChromium: boolean }
  readonly oauthHighlight: boolean
  readonly extensionBridgeState?: McpExtensionBridgeState
  readonly focusNonce: number
  readonly focusTarget?: 'connect' | 'token' | 'client-id' | 'name'
  readonly currentUrl: string
  readonly extensionAvailable: boolean
}

// ── Pure browser / copy helpers ─────────────────────────────────────────────

export type CorsRecoveryClass = 'desktop-chromium' | 'limited'

/** Classify whether the optional Chromium/Edge companion extension can help this browser. */
export function detectCorsRecoveryBrowser(userAgent: string, maxTouchPoints = 0): CorsRecoveryClass {
  const ua = typeof userAgent === 'string' ? userAgent : ''
  if (maxTouchPoints > 0) return 'limited'
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/iu.test(ua)) return 'limited'
  if (/Firefox\/|FxiOS\//iu.test(ua)) return 'limited'
  if (/(?:Chrome|Chromium)\/\d+|Edg\/|OPR\/|Brave\//iu.test(ua)) return 'desktop-chromium'
  return 'limited'
}

/** Neutral, non-accusatory bilingual CORS request the user can copy for a server author. */
export function buildCorsRequestText(origin: string, locale: EarlyAccessLocale): string {
  if (locale === 'zh') {
    return [
      '你好！我正在用一个纯本地运行、不经服务端中转的浏览器客户端（miuAgent）连接这个 MCP 服务。',
      `能否考虑为浏览器客户端开启 CORS 支持（来源 ${origin}）？`,
      '需要：Access-Control-Allow-Origin 允许该来源，允许 Authorization、Content-Type、Mcp-Session-Id、MCP-Protocol-Version、Mcp-Method、Mcp-Name 请求头，',
      '并在响应中暴露 Mcp-Session-Id 与 WWW-Authenticate，同时允许 OPTIONS 预检请求，并允许浏览器来源的 Origin 请求头（不要以 403 拒绝合法浏览器 Origin）。谢谢！',
    ].join('')
  }
  return [
    'Hi! I am connecting to this MCP server from a local-first browser client (miuAgent) that connects directly from the browser and does not proxy traffic through a server. ',
    `Could you consider enabling CORS for browser clients from ${origin}? `,
    'Useful headers: allow Access-Control-Allow-Origin for that origin, allow the Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, and Mcp-Name request headers, ',
    'expose Mcp-Session-Id and WWW-Authenticate on responses, and allow OPTIONS preflight requests. Please also allow browser Origin requests rather than rejecting them with 403. Thank you!',
  ].join('')
}

type CopyEntry = { readonly en: string; readonly zh: string }
const COPY: Record<string, CopyEntry> = {
  title: { en: 'Connect a remote MCP server', zh: '连接远端 MCP 服务' },
  kicker: { en: 'Third-party Remote MCP · {host}', zh: '第三方远端 MCP · {host}' },
  copyBadge: { en: 'Copy README badge', zh: '复制 README 徽章' },
  copiedBadge: { en: 'Copied Markdown', zh: '已复制 Markdown' },
  copyBadgeTitle: { en: 'Copy Markdown badge for your README', zh: '复制可用于 README 的 Markdown 徽章代码' },
  nameLabel: { en: 'Server name', zh: '服务名称' },
  authNone: { en: 'No Login', zh: '免登录' },
  authToken: { en: 'API Key', zh: 'API Key' },
  authOAuth: { en: 'Sign in (OAuth)', zh: '账号登录' },
  tokenLabel: { en: 'API Key / Bearer token', zh: 'API Key / Bearer Token' },
  tokenPlaceholder: { en: 'Paste API key or Bearer token', zh: '粘贴 API Key 或 Bearer Token' },
  tokenHint: {
    en: 'Using a custom header? Configure it in Plugins → Connectors.',
    zh: '需要自定义 Header？请在 Plugins → Connectors 中配置。',
  },
  oauthOptional: { en: 'Optional Client ID / Scope', zh: '可选 Client ID / Scope' },
  clientIdLabel: { en: 'Client ID', zh: 'Client ID' },
  scopeLabel: { en: 'Scope', zh: 'Scope' },
  clientIdPlaceholder: { en: 'Pre-registered public client ID (optional)', zh: '预注册的公开 Client ID（可选）' },
  scopePlaceholder: { en: 'Requested OAuth scope (optional)', zh: '请求的 OAuth scope（可选）' },
  thirdParty: {
    en: 'Third-party remote server reminder: this connects your browser directly to the remote MCP endpoint and sends no credentials anywhere else. API keys and OAuth grants stay in this device\'s private vault.',
    zh: '第三方远端服务提醒：浏览器会直接连接该远端 MCP 端点，凭据不会发往其他位置；API Key 与 OAuth 授权仅保存在本机私密 Vault 中。',
  },
  localMount: {
    en: 'Risk reminder: mounted /dsh/local folders will be accessible to workspace tools after connecting.',
    zh: '风险提醒：连接后工作区工具可访问已挂载的 /dsh/local 本地目录。',
  },
  ephemeral: {
    en: 'Temporary mode: browser storage is unavailable. Configuration and credentials last only for this tab.',
    zh: '临时态提示：当前浏览器存储不可用，配置与凭据仅在本次标签页内有效。',
  },
  footerGuide: { en: 'Runs locally · Daily free allowance · Private key isolation', zh: '本地运行 · 每日免费额度 · 私密 Key 隔离' },
  cloudSandbox: { en: 'Cloud Sandbox Pro', zh: 'Cloud Sandbox Pro' },
  cancel: { en: 'Cancel', zh: '取消' },
  close: { en: 'Close', zh: '关闭' },
  connect: { en: 'Connect', zh: '连接' },
  signInConnect: { en: 'Sign in & Connect', zh: '登录并连接' },
  preparing: { en: 'Preparing workspace…', zh: '正在初始化本地工作区…' },
  connecting: { en: 'Connecting…', zh: '正在连接…' },
  oauthWaiting: { en: 'Complete sign-in in the authorization page…', zh: '请在授权页面完成登录…' },
  openAuth: { en: 'Open authorization page →', zh: '手动打开授权页 →' },
  retry: { en: 'Retry', zh: '重试' },
  openWorkspace: { en: 'Open Workspace', zh: '打开工作区' },
  reconfigure: { en: 'Reconfigure', zh: '重新配置' },
  enableConnect: { en: 'Enable & Connect', zh: '启用并连接' },
  alreadyConnected: { en: 'Already connected as {name} ({count} tools)', zh: '已连接为 {name}（{count} 个工具）' },
  existingOff: {
    en: 'A server with this URL is already configured but switched off.',
    zh: '该 URL 已有配置，但当前已关闭。',
  },
  existingIssues: {
    en: 'A server with this URL is already configured and needs attention. Enable, reauthorize, or reconfigure it.',
    zh: '该 URL 已有配置，当前需要启用、重新授权或重新配置。',
  },
  nameConflict: {
    en: 'Another server already uses this name (or an equivalent credential key). Rename it, or confirm overwrite.',
    zh: '已有其他服务使用相同名称（或等价凭据键），请改名或勾选确认覆盖。',
  },
  overwrite: {
    en: 'I understand and want to overwrite the existing server',
    zh: '我了解并确认覆盖现有配置',
  },
  oauthRequired: {
    en: 'This server requires OAuth sign-in. Continue with Sign in & Connect.',
    zh: '该服务需要 OAuth 登录，请点击「登录并连接」继续。',
  },
  authRequired: {
    en: 'This server needs an API key. Enter it below; if the server uses OAuth, switch to Sign in (OAuth).',
    zh: '该服务需要 API Key，请在下方填写；若使用 OAuth，可切换到「账号登录」。',
  },
  authRejected: {
    en: 'The API key was rejected (401). Check the key and try again.',
    zh: 'API Key 被拒绝（401），请检查密钥后重试。',
  },
  notMcp: {
    en: 'This URL did not respond as a Streamable HTTP MCP endpoint (404). Check the path; endpoints often end with /mcp.',
    zh: '该地址不是有效的 Streamable HTTP MCP 端点（404），请检查路径，端点通常以 /mcp 结尾。',
  },
  genericError: {
    en: 'Could not connect (network timeout or server error). Retry or check the URL.',
    zh: '连接失败（网络超时或服务端错误），请重试或检查 URL。',
  },
  forbidden: {
    en: 'Access denied by the server (403 Forbidden). This MCP endpoint may restrict access by client/IP allowlist or require additional permissions.',
    zh: '服务端拒绝访问（403 Forbidden）。该 MCP 端点可能限制了客户端/IP 白名单，或当前凭据缺少访问权限。',
  },
  forbiddenNone: {
    en: 'Access denied by the server (403 Forbidden). Some remote MCP servers reject browser Origins with 403—installing the miuAgent Companion extension often resolves this—or the endpoint may restrict access by IP/client allowlist or permissions.',
    zh: '服务端拒绝访问（403 Forbidden）。部分远端 MCP 会以 403 拒绝浏览器 Origin（安装 miuAgent 伴生扩展通常可解决），也可能是该端点限制了客户端/IP 白名单或当前凭据缺少权限。',
  },
  forbiddenOutdated: {
    en: 'Access denied by the server (403 Forbidden). Your miuAgent Companion extension is outdated and still sends a browser Origin header that some MCP servers reject. Update to v0.1.2+ and reload, or check IP/permission restrictions.',
    zh: '服务端拒绝访问（403 Forbidden）。当前安装的 miuAgent 伴生扩展版本较旧，仍会附带浏览器 Origin 头并可能被部分 MCP 拒绝。请将扩展更新至 v0.1.2+ 后刷新重试，或检查 IP/权限限制。',
  },
  invalidName: { en: 'Invalid server name.', zh: '服务名称无效。' },
  tokenMissing: { en: 'Enter an API key before connecting.', zh: '请先填写 API Key。' },
  saveFailed: { en: 'Could not save the server configuration: {detail}', zh: '保存服务配置失败：{detail}' },
  saveConflict: {
    en: 'The server configuration changed while saving. Retry to save again.',
    zh: '保存时服务配置已发生变化，请重试。',
  },
  dcrFailed: {
    en: 'Dynamic client registration failed. Enter a pre-registered Client ID and try again.',
    zh: '自动客户端注册失败，请填写预注册的 Client ID 后重试。',
  },
  oauthFailed: { en: 'OAuth sign-in failed: {detail}', zh: 'OAuth 登录失败：{detail}' },
  oauthDiscoveryFailed: {
    en: 'Could not start OAuth sign-in. This server may not support automatic browser registration (for example, platforms like GitHub require a pre-registered client) or standard OAuth discovery. Try switching to API Key (such as a PAT/token), or enter a pre-registered Client ID below.',
    zh: '无法启动 OAuth 登录：该服务可能不支持浏览器自动注册（例如 GitHub 等需要预注册客户端的平台），或未开启标准 OAuth 发现。建议切换上方「API Key」使用访问令牌（如 PAT）连接；如有预注册 Client ID，可在下方填写后重试。',
  },
  oauthExchangeFailed: {
    en: 'OAuth authorization did not finish (the server may have rejected a public client or required a client secret). Retry or switch to API Key.',
    zh: 'OAuth 授权未能完成（服务可能拒绝了公开客户端或需要客户端密钥），请重试或改用 API Key 连接。',
  },
  connected: { en: '✓ Connected · {count} tools ready', zh: '✓ 已连接 · {count} 个工具就绪' },
  invalidTitle: { en: 'Invalid MCP link', zh: 'MCP 链接无效' },
  invalidBody: {
    en: 'Only public https:// MCP endpoints without embedded credentials are supported. For local http://127.0.0.1 development servers, open Plugins → Connectors and add the server there.',
    zh: '仅支持公开 https:// 且不含内嵌凭据的 MCP 地址。本地 http://127.0.0.1 开发服务请关闭本卡片后前往 Plugins → Connectors 手动添加。',
  },
  unavailableNotice: {
    en: 'Connectors service is unavailable. Close this card and configure the server manually in Plugins → Connectors.',
    zh: 'Connectors 服务暂不可用，请关闭后前往 Plugins → Connectors 手动配置。',
  },
  unavailableButton: { en: 'Connectors unavailable', zh: 'Connectors 暂不可用' },
  lockedNotice: {
    en: 'Another tab is already running miuAgent. Close the old tab and retry, or copy the URL below and add it in Plugins → Connectors in the already-open tab.',
    zh: '检测到另一个标签页正在运行 miuAgent，请关闭旧标签页后重试，或复制下方 URL 到已打开标签页的 Plugins → Connectors 添加',
  },
  lockedButton: { en: 'Locked by another tab', zh: '已被其他标签页锁定' },
  copyUrl: { en: 'Copy MCP URL', zh: '复制 MCP URL' },
  copiedUrl: { en: 'MCP URL copied', zh: '已复制 MCP URL' },
  corsTitle: { en: 'Browser connection blocked by CORS', zh: '浏览器连接被 CORS 阻止' },
  corsBody: {
    en: 'This browser blocked the direct cross-origin request to {origin}. miuAgent is local-first and never proxies your MCP traffic through a server, so the server needs to allow browser origins, or you can use the optional desktop Chrome/Edge companion extension.',
    zh: '当前浏览器阻止了对 {origin} 的直接跨源请求。miuAgent 坚持纯本地运行，不会经服务端中转你的 MCP 流量，因此需要服务端允许浏览器来源，或使用可选的桌面 Chrome/Edge 伴生扩展。',
  },
  corsExtension: { en: 'Get the companion extension', zh: '前往安装伴生扩展' },
  corsExtensionUpdate: { en: 'Update the companion extension', zh: '前往更新伴生扩展' },
  corsTrust: {
    en: 'Open source & transparent · bridges only MCP servers you connect inside miuagent.com, never reads other pages',
    zh: '开源透明 · 仅在 miuagent.com 内桥接你主动连接的 MCP，不读取其他网页',
  },
  reloadRetry: { en: 'Reload & Retry', zh: '刷新并重试' },
  corsOtherBrowser: {
    en: 'The optional companion extension is only available for desktop Chrome/Edge.',
    zh: '伴生扩展仅支持桌面 Chrome/Edge。',
  },
  copyCors: {
    en: 'Copy a polite CORS request for the server author',
    zh: '不想装扩展 / 你是服务作者？复制开启 CORS 的礼貌建议',
  },
  copiedCors: { en: 'Copied CORS request', zh: '已复制 CORS 建议' },
  noExtra: { en: '', zh: '' },
  authHeadersNote: { en: 'No custom headers are sent from this card.', zh: '本卡片不会发送自定义 Header。' },
  credentialsVault: {
    en: 'Credentials are stored only in this device\'s private vault, never in the URL or workspace files.',
    zh: '凭据仅保存在本机私密 Vault，不会写入 URL 或工作区文件。',
  },
}

function tr(locale: EarlyAccessLocale, key: string, vars?: Record<string, string>): string {
  const entry = COPY[key] ?? COPY.noExtra!
  let text = locale === 'zh' ? entry.zh : entry.en
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.split(`{${name}}`).join(value)
    }
  }
  return text
}

function localizedText(value: unknown, locale: EarlyAccessLocale): string {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const chosen = record[locale] ?? record.en ?? record.zh ?? Object.values(record).find(item => typeof item === 'string')
    if (typeof chosen === 'string') return chosen
  }
  return ''
}

// ── DOM modal (Warm Editorial Paper, symmetric with skill-runner) ───────────

export interface McpLaunchModalOptions {
  readonly document?: Document
  readonly getLocale: () => EarlyAccessLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly earlyAccessUrl: (interest: EarlyAccessInterest, locale?: EarlyAccessLocale) => string
  readonly getState: () => McpLaunchViewState
  readonly onCancel: () => void
  readonly onSelectAuth: (auth: McpLaunchAuth) => void
  readonly onNameChange: (name: string) => void
  readonly onTokenChange: (token: string) => void
  readonly onClientIdChange: (value: string) => void
  readonly onScopeChange: (value: string) => void
  readonly onOverwriteChange: (checked: boolean) => void
  readonly onConnect: () => void
  readonly onRetry: () => void
  readonly onReconfigure: () => void
  readonly onExistingEnable: () => void
  readonly onExistingReauth: () => void
  readonly onExistingRetry: () => void
  readonly onReloadRetry: () => void
  readonly isBadgeCopied?: () => boolean
  readonly onCopyBadge?: () => void
  readonly isCorsCopied?: () => boolean
  readonly onCopyCors?: () => void
  readonly isUrlCopied?: () => boolean
  readonly onCopyUrl?: () => void
}

export interface McpLaunchModalHandle {
  readonly element: HTMLElement
  render(): void
  close(): void
}

const MCP_LAUNCH_STYLE_ID = 'dsh-web-mcp-launch-style'
const MCP_LAUNCH_STYLE = [
  '.dsh-mcp-launch-backdrop{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;background:rgba(28,25,23,.45);overflow-y:auto;min-height:100dvh;box-sizing:border-box;}',
  '.dsh-mcp-launch-card{width:min(680px,100%);max-height:calc(100dvh - 48px);margin:auto 0;display:flex;flex-direction:column;background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:18px;box-shadow:0 24px 64px rgba(28,25,23,.24);overflow:hidden;font-family:"Inter",system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}',
  '.dsh-mcp-launch-backdrop{--dsh-launch-background:#FAF8F4;--dsh-launch-border:#E4DDD3;--dsh-launch-elevated:#FFFFFF;--dsh-launch-error:#B4322B;--dsh-launch-error-bg:#FDECEB;--dsh-launch-on-primary:#FFFFFF;--dsh-launch-primary:#C4532A;--dsh-launch-primary-tint:#F9EAE3;--dsh-launch-sidebar:#F2EFE9;--dsh-launch-success:#266844;--dsh-launch-success-bg:#E8F3EC;--dsh-launch-surface:#ECE7DF;--dsh-launch-text:#1C1917;--dsh-launch-text-muted:#8A8075;--dsh-launch-text-secondary:#5E564E;--dsh-launch-warning:#8E5312;--dsh-launch-warning-bg:#FDF2DC;}',
  '.dsh-mcp-launch-notices{display:flex;flex-direction:column;gap:10px;}',
  '.dsh-mcp-launch-slot{display:flex;flex-direction:column;gap:12px;}.dsh-mcp-launch-slot:empty{display:none;}',
  '.dsh-mcp-launch-form{display:flex;flex-direction:column;gap:12px;}',
  'body.dsh-has-banner .dsh-mcp-launch-backdrop{padding-top:56px;}',
  '.dsh-mcp-launch-header{padding:22px 24px 12px;border-bottom:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));flex:none;}',
  '.dsh-mcp-launch-kicker{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:700;margin-bottom:6px;}',
  '.dsh-mcp-launch-title{margin:0 0 6px;font-family:"Newsreader","Noto Serif CJK SC","Songti SC",Georgia,serif;font-size:24px;font-weight:500;line-height:1.25;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-mcp-launch-source-row{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:6px 12px;}',
  '.dsh-mcp-launch-source{font-size:12px;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));word-break:break-all;flex:1 1 auto;min-width:0;}',
  '.dsh-mcp-launch-badge-action{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;font-size:12px;font-weight:500;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));cursor:pointer;text-decoration:underline;text-underline-offset:2px;white-space:nowrap;}',
  '.dsh-mcp-launch-badge-action:hover,.dsh-mcp-launch-badge-action[data-copied="true"]{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));}',
  '.dsh-mcp-launch-badge-action:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-mcp-launch-body{padding:14px 24px 18px;overflow-y:auto;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:12px;}',
  '.dsh-mcp-launch-notice{margin:0;padding:9px 12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));font-size:12px;line-height:1.55;}',
  '.dsh-mcp-launch-notice[data-kind="warning"]{background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));}',
  '.dsh-mcp-launch-notice[data-kind="success"]{background:var(--miu-success-bg, var(--dsh-launch-success-bg, #E8F3EC));color:var(--miu-success, var(--dsh-launch-success, #266844));font-weight:600;}',
  '.dsh-mcp-launch-error{padding:12px;border-radius:10px;border:1px solid var(--miu-error, var(--dsh-launch-error, #B4322B));background:var(--miu-error-bg, var(--dsh-launch-error-bg, #FDECEB));color:var(--miu-error, var(--dsh-launch-error, #B4322B));font-size:13px;line-height:1.55;}',
  '.dsh-mcp-launch-error-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px;}',
  '.dsh-mcp-launch-error a{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:600;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-mcp-launch-highlight{padding:10px 12px;border-radius:10px;border:1px solid var(--miu-warning, var(--dsh-launch-warning, #8E5312));background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));font-size:12px;line-height:1.55;}',
  '.dsh-mcp-launch-field{display:flex;flex-direction:column;gap:5px;}',
  '.dsh-mcp-launch-label{font-size:12px;font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-mcp-launch-input{box-sizing:border-box;width:100%;padding:9px 11px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:10px;background:var(--miu-background, var(--dsh-launch-background, #FAF8F4));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font:inherit;font-size:14px;}',
  '.dsh-mcp-launch-input:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:1px;}',
  '.dsh-mcp-launch-tabs{display:flex;flex-wrap:wrap;gap:6px;}',
  '.dsh-mcp-launch-tab{appearance:none;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:999px;background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));font:inherit;font-size:13px;font-weight:600;padding:7px 14px;cursor:pointer;}',
  '.dsh-mcp-launch-tab[data-active="true"]{border-color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));background:var(--miu-primary-tint, var(--dsh-launch-primary-tint, #F9EAE3));color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));}',
  '.dsh-mcp-launch-tab:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-mcp-launch-hint{margin:0;font-size:12px;line-height:1.5;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));}',
  '.dsh-mcp-launch-details summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));}',
  '.dsh-mcp-launch-details[open]{display:flex;flex-direction:column;gap:8px;}',
  '.dsh-mcp-launch-conflict{padding:11px 12px;border-radius:10px;border:1px solid var(--miu-warning, var(--dsh-launch-warning, #8E5312));background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));font-size:12px;line-height:1.55;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-mcp-launch-conflict label{display:flex;align-items:flex-start;gap:8px;font-weight:600;cursor:pointer;}',
  '.dsh-mcp-launch-existing{padding:11px 12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-mcp-launch-cors{padding:12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));font-size:12px;line-height:1.55;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-mcp-launch-cors a,.dsh-mcp-launch-existing a{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:600;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-mcp-launch-footer{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:12px 24px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-sidebar, var(--dsh-launch-sidebar, #F2EFE9));}',
  '.dsh-mcp-launch-footer a{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:600;font-size:12px;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-mcp-launch-footer-guide{margin:0;font-size:12px;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));}',
  '.dsh-mcp-launch-actions{flex:none;display:flex;justify-content:flex-end;flex-wrap:wrap;gap:10px;padding:14px 24px 18px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));}',
  '.dsh-mcp-launch-button{appearance:none;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font:inherit;font-size:14px;font-weight:600;padding:9px 16px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;}',
  '.dsh-mcp-launch-button:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-mcp-launch-button-primary{background:var(--miu-primary, var(--dsh-launch-primary, #C4532A));border-color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));color:var(--miu-on-primary, var(--dsh-launch-on-primary, #FFFFFF));}',
  '.dsh-mcp-launch-button:disabled{opacity:.5;cursor:not-allowed;}',
  '.dsh-mcp-launch-progress{padding:12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:8px;}',
  '@media (prefers-color-scheme:dark){.dsh-mcp-launch-backdrop{--dsh-launch-background:#151311;--dsh-launch-border:#332D28;--dsh-launch-elevated:#231F1C;--dsh-launch-error:#F49B94;--dsh-launch-error-bg:#37211F;--dsh-launch-on-primary:#151311;--dsh-launch-primary:#E89B73;--dsh-launch-primary-tint:#33231B;--dsh-launch-sidebar:#1C1917;--dsh-launch-success:#8ED0A5;--dsh-launch-success-bg:#1C2E23;--dsh-launch-surface:#26221E;--dsh-launch-text:#F5F2EC;--dsh-launch-text-muted:#8C8278;--dsh-launch-text-secondary:#BDB4AA;--dsh-launch-warning:#F0C274;--dsh-launch-warning-bg:#342A1B;}.dsh-mcp-launch-card{box-shadow:0 24px 64px rgba(0,0,0,.45);}}',
  '@media (max-width:560px){.dsh-mcp-launch-backdrop{padding:12px 10px;}.dsh-mcp-launch-card{max-height:none;}.dsh-mcp-launch-header,.dsh-mcp-launch-body,.dsh-mcp-launch-actions,.dsh-mcp-launch-footer{padding-left:16px;padding-right:16px;}}',
].join('')

function createEl(doc: Document, tag: string, attributes?: Record<string, string>, text?: string): HTMLElement {
  const node = doc.createElement(tag) as HTMLElement
  if (attributes !== undefined) {
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'id') {
        node.id = value
        node.setAttribute('id', value)
      } else if (key === 'href' || key === 'value' || key === 'type' || key === 'disabled') {
        node.setAttribute(key, value)
        if (key === 'href' && 'href' in node) (node as HTMLAnchorElement).href = value
        if (key === 'value' && 'value' in node) (node as HTMLInputElement).value = value
      } else {
        node.setAttribute(key, value)
      }
    }
  }
  if (text !== undefined) node.textContent = text
  return node
}

function appendAll(parent: HTMLElement, children: readonly (HTMLElement | null | undefined)[]): void {
  for (const child of children) {
    if (child !== null && child !== undefined) parent.appendChild(child)
  }
}

function setDisabled(button: HTMLButtonElement, disabled: boolean): void {
  button.disabled = disabled
  if (disabled) button.setAttribute('disabled', '')
  else button.removeAttribute('disabled')
}

function findFocusTarget(root: HTMLElement, value: string): HTMLElement | null {
  const visit = (node: HTMLElement): HTMLElement | null => {
    if (typeof node.getAttribute === 'function' && node.getAttribute('data-miuagent-mcp-launch') === value) return node
    const children = (node as HTMLElement & { children?: ArrayLike<Element> }).children
    if (children !== undefined && children !== null) {
      for (const child of Array.from(children)) {
        if (child !== null && typeof child === 'object' && 'getAttribute' in child) {
          const found = visit(child as HTMLElement)
          if (found !== null) return found
        }
      }
    }
    return null
  }
  return visit(root)
}

interface BearerPanelView {
  readonly kind: 'bearer'
  readonly field: HTMLElement
  readonly label: HTMLElement
  readonly input: HTMLInputElement
  readonly tokenHint: HTMLElement
  readonly vaultHint: HTMLElement
}

interface OAuthPanelView {
  readonly kind: 'oauth'
  readonly expanded: boolean
  readonly container: HTMLElement
  readonly summary?: HTMLElement
  readonly clientLabel: HTMLElement
  readonly clientInput: HTMLInputElement
  readonly scopeLabel: HTMLElement
  readonly scopeInput: HTMLInputElement
  readonly vaultHint: HTMLElement
}

type AuthPanelView = BearerPanelView | OAuthPanelView

interface ConflictView {
  readonly key: string
  readonly box: HTMLElement
  readonly message: HTMLElement
  readonly checkbox: HTMLInputElement
  readonly labelText: HTMLElement
}

interface FormView {
  readonly formBox: HTMLElement
  readonly nameLabel: HTMLElement
  readonly nameInput: HTMLInputElement
  readonly nameErrorSlot: HTMLElement
  nameErrorNode?: HTMLElement
  readonly conflictSlot: HTMLElement
  conflict?: ConflictView
  readonly tabsBox: HTMLElement
  readonly tabs: Record<McpLaunchAuth, { readonly button: HTMLButtonElement; readonly key: string }>
  readonly authPanelSlot: HTMLElement
  authPanel?: AuthPanelView
}

interface ShellView {
  readonly card: HTMLElement
  readonly kicker: HTMLElement
  readonly title: HTMLElement
  readonly sourceUrl: HTMLElement
  readonly copyBadge: HTMLButtonElement
  readonly noticesSlot: HTMLElement
  readonly contentSlot: HTMLElement
  readonly footerGuide: HTMLElement
  readonly cloudLink: HTMLAnchorElement
  readonly actionsSlot: HTMLElement
  formView?: FormView
}

function buildInvalidCard(doc: Document, options: McpLaunchModalOptions): HTMLElement {
  const locale = options.getLocale()
  const card = createEl(doc, 'div', { class: 'dsh-mcp-launch-card', 'data-miuagent-mcp-launch': 'card' })
  const header = createEl(doc, 'div', { class: 'dsh-mcp-launch-header' })
  appendAll(header, [
    createEl(doc, 'div', { class: 'dsh-mcp-launch-kicker', 'data-miuagent-mcp-launch': 'kicker' }, 'Remote MCP'),
    createEl(doc, 'h2', { class: 'dsh-mcp-launch-title', 'data-miuagent-mcp-launch': 'invalid-title' }, tr(locale, 'invalidTitle')),
  ])
  const body = createEl(doc, 'div', { class: 'dsh-mcp-launch-body' })
  body.appendChild(createEl(doc, 'div', {
    class: 'dsh-mcp-launch-error', role: 'alert', 'data-miuagent-mcp-launch': 'invalid-notice',
  }, tr(locale, 'invalidBody')))
  const actions = createEl(doc, 'div', { class: 'dsh-mcp-launch-actions' })
  const close = createEl(doc, 'button', {
    type: 'button', class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary', 'data-miuagent-mcp-launch': 'close',
  }, tr(locale, 'close')) as HTMLButtonElement
  close.addEventListener('click', () => { options.onCancel() })
  actions.appendChild(close)
  appendAll(card, [header, body, actions])
  return card
}

function buildBearerPanel(doc: Document, options: McpLaunchModalOptions): BearerPanelView {
  const field = createEl(doc, 'label', { class: 'dsh-mcp-launch-field' })
  const label = createEl(doc, 'span', { class: 'dsh-mcp-launch-label' })
  const input = createEl(doc, 'input', {
    class: 'dsh-mcp-launch-input',
    type: 'password',
    'data-miuagent-mcp-launch': 'token-input',
    autocomplete: 'off',
  }) as HTMLInputElement
  input.addEventListener('input', () => { options.onTokenChange(input.value) })
  field.appendChild(label)
  field.appendChild(input)
  const tokenHint = createEl(doc, 'p', { class: 'dsh-mcp-launch-hint', 'data-miuagent-mcp-launch': 'token-hint' })
  const vaultHint = createEl(doc, 'p', { class: 'dsh-mcp-launch-hint' })
  return { kind: 'bearer', field, label, input, tokenHint, vaultHint }
}

function buildOAuthPanel(doc: Document, expanded: boolean, options: McpLaunchModalOptions): OAuthPanelView {
  const container = expanded
    ? createEl(doc, 'div', {
      style: 'display:flex;flex-direction:column;gap:8px;',
      'data-miuagent-mcp-launch': 'oauth-advanced-fields',
    })
    : createEl(doc, 'details', { class: 'dsh-mcp-launch-details', 'data-miuagent-mcp-launch': 'oauth-advanced' })
  let summary: HTMLElement | undefined
  if (!expanded) {
    summary = createEl(doc, 'summary')
    container.appendChild(summary)
  }
  const clientField = createEl(doc, 'label', { class: 'dsh-mcp-launch-field' })
  const clientLabel = createEl(doc, 'span', { class: 'dsh-mcp-launch-label' })
  const clientInput = createEl(doc, 'input', {
    class: 'dsh-mcp-launch-input',
    type: 'text',
    'data-miuagent-mcp-launch': 'client-id-input',
    autocomplete: 'off',
  }) as HTMLInputElement
  clientInput.addEventListener('input', () => { options.onClientIdChange(clientInput.value) })
  clientField.appendChild(clientLabel)
  clientField.appendChild(clientInput)
  const scopeField = createEl(doc, 'label', { class: 'dsh-mcp-launch-field' })
  const scopeLabel = createEl(doc, 'span', { class: 'dsh-mcp-launch-label' })
  const scopeInput = createEl(doc, 'input', {
    class: 'dsh-mcp-launch-input',
    type: 'text',
    'data-miuagent-mcp-launch': 'scope-input',
    autocomplete: 'off',
  }) as HTMLInputElement
  scopeInput.addEventListener('input', () => { options.onScopeChange(scopeInput.value) })
  scopeField.appendChild(scopeLabel)
  scopeField.appendChild(scopeInput)
  appendAll(container, [clientField, scopeField])
  const vaultHint = createEl(doc, 'p', { class: 'dsh-mcp-launch-hint' })
  return {
    kind: 'oauth', expanded, container,
    ...(summary === undefined ? {} : { summary }),
    clientLabel, clientInput, scopeLabel, scopeInput, vaultHint,
  }
}

function buildFormView(doc: Document, options: McpLaunchModalOptions): FormView {
  const formBox = createEl(doc, 'div', { class: 'dsh-mcp-launch-form', 'data-miuagent-mcp-launch': 'form' })
  const nameField = createEl(doc, 'label', { class: 'dsh-mcp-launch-field' })
  const nameLabel = createEl(doc, 'span', { class: 'dsh-mcp-launch-label' })
  const nameInput = createEl(doc, 'input', {
    class: 'dsh-mcp-launch-input',
    type: 'text',
    'data-miuagent-mcp-launch': 'name-input',
    autocomplete: 'off',
    spellcheck: 'false',
  }) as HTMLInputElement
  nameInput.addEventListener('input', () => { options.onNameChange(nameInput.value) })
  nameField.appendChild(nameLabel)
  nameField.appendChild(nameInput)
  const nameErrorSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-slot' })
  const conflictSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-slot' })
  const tabsBox = createEl(doc, 'div', { class: 'dsh-mcp-launch-tabs', role: 'tablist', 'aria-label': 'Authentication' })
  const tabs = {} as Record<McpLaunchAuth, { readonly button: HTMLButtonElement; readonly key: string }>
  const authOptions: Array<{ readonly value: McpLaunchAuth; readonly key: string }> = [
    { value: 'none', key: 'authNone' },
    { value: 'bearer', key: 'authToken' },
    { value: 'oauth', key: 'authOAuth' },
  ]
  for (const option of authOptions) {
    const button = createEl(doc, 'button', {
      type: 'button',
      class: 'dsh-mcp-launch-tab',
      role: 'tab',
      'data-miuagent-mcp-launch': `tab-${option.value}`,
    }) as HTMLButtonElement
    button.addEventListener('click', () => { options.onSelectAuth(option.value) })
    tabs[option.value] = { button, key: option.key }
    tabsBox.appendChild(button)
  }
  const authPanelSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-slot' })
  appendAll(formBox, [nameField, nameErrorSlot, conflictSlot, tabsBox, authPanelSlot])
  return { formBox, nameLabel, nameInput, nameErrorSlot, conflictSlot, tabsBox, tabs, authPanelSlot }
}

function ensureConflictView(
  form: FormView,
  doc: Document,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): ConflictView | undefined {
  const conflict = state.conflict
  if (conflict === undefined) {
    if (form.conflict !== undefined) {
      form.conflictSlot.replaceChildren()
      form.conflict = undefined
    }
    return undefined
  }
  if (form.conflict?.key === conflict.key) return form.conflict
  form.conflictSlot.replaceChildren()
  const box = createEl(doc, 'div', {
    class: 'dsh-mcp-launch-conflict', role: 'alert', 'data-miuagent-mcp-launch': 'conflict',
  })
  const message = createEl(doc, 'div', { 'data-miuagent-mcp-launch': 'conflict-message' })
  const label = createEl(doc, 'label')
  const checkbox = createEl(doc, 'input', {
    type: 'checkbox', 'data-miuagent-mcp-launch': 'overwrite-checkbox',
  }) as HTMLInputElement
  checkbox.addEventListener('change', () => { options.onOverwriteChange(checkbox.checked) })
  const labelText = createEl(doc, 'span')
  label.appendChild(checkbox)
  label.appendChild(labelText)
  box.appendChild(message)
  box.appendChild(label)
  form.conflictSlot.replaceChildren(box)
  const view: ConflictView = { key: conflict.key, box, message, checkbox, labelText }
  form.conflict = view
  return view
}

function syncFormView(
  form: FormView,
  doc: Document,
  locale: EarlyAccessLocale,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): void {
  const nameLabelText = tr(locale, 'nameLabel')
  form.nameLabel.textContent = nameLabelText
  form.nameInput.setAttribute('aria-label', nameLabelText)
  if (form.nameInput.value !== state.form.name) form.nameInput.value = state.form.name
  if (state.nameError !== undefined) {
    if (form.nameErrorNode === undefined) {
      form.nameErrorNode = createEl(doc, 'p', {
        class: 'dsh-mcp-launch-hint',
        role: 'alert',
        style: 'color:var(--miu-error, var(--dsh-launch-error, #B4322B));',
        'data-miuagent-mcp-launch': 'name-error',
      })
    }
    form.nameErrorNode.textContent = state.nameError
    form.nameErrorSlot.replaceChildren(form.nameErrorNode)
  } else {
    form.nameErrorSlot.replaceChildren()
  }
  const conflictView = ensureConflictView(form, doc, state, options)
  if (conflictView !== undefined) {
    conflictView.message.textContent = tr(locale, 'nameConflict')
    conflictView.labelText.textContent = tr(locale, 'overwrite')
    if (conflictView.checkbox.checked !== state.form.overwriteChecked) {
      conflictView.checkbox.checked = state.form.overwriteChecked
    }
  }
  for (const auth of ['none', 'bearer', 'oauth'] as const) {
    const tab = form.tabs[auth]
    tab.button.textContent = tr(locale, tab.key)
    const active = state.form.auth === auth ? 'true' : 'false'
    tab.button.setAttribute('aria-selected', active)
    tab.button.setAttribute('data-active', active)
  }
  const auth = state.form.auth
  if (auth === 'none') {
    if (form.authPanel !== undefined) {
      form.authPanelSlot.replaceChildren()
      form.authPanel = undefined
    }
    return
  }
  if (auth === 'bearer') {
    if (form.authPanel?.kind !== 'bearer') {
      form.authPanelSlot.replaceChildren()
      const panel = buildBearerPanel(doc, options)
      form.authPanel = panel
      form.authPanelSlot.replaceChildren(panel.field, panel.tokenHint, panel.vaultHint)
    }
    const panel = form.authPanel as BearerPanelView
    const tokenLabelText = tr(locale, 'tokenLabel')
    panel.label.textContent = tokenLabelText
    panel.input.setAttribute('aria-label', tokenLabelText)
    panel.input.setAttribute('placeholder', tr(locale, 'tokenPlaceholder'))
    if (panel.input.value !== state.form.token) panel.input.value = state.form.token
    panel.tokenHint.textContent = tr(locale, 'tokenHint')
    panel.vaultHint.textContent = tr(locale, 'credentialsVault')
    return
  }
  const expanded = state.form.showOAuthAdvanced || state.spec?.hasUrlOAuthParams === true
  if (form.authPanel?.kind !== 'oauth' || form.authPanel.expanded !== expanded) {
    form.authPanelSlot.replaceChildren()
    const panel = buildOAuthPanel(doc, expanded, options)
    form.authPanel = panel
    form.authPanelSlot.replaceChildren(panel.container, panel.vaultHint)
  }
  const panel = form.authPanel as OAuthPanelView
  const clientLabelText = tr(locale, 'clientIdLabel')
  const scopeLabelText = tr(locale, 'scopeLabel')
  if (panel.summary !== undefined) panel.summary.textContent = tr(locale, 'oauthOptional')
  panel.clientLabel.textContent = clientLabelText
  panel.clientInput.setAttribute('aria-label', clientLabelText)
  panel.clientInput.setAttribute('placeholder', tr(locale, 'clientIdPlaceholder'))
  if (panel.clientInput.value !== state.form.clientId) panel.clientInput.value = state.form.clientId
  panel.scopeLabel.textContent = scopeLabelText
  panel.scopeInput.setAttribute('aria-label', scopeLabelText)
  panel.scopeInput.setAttribute('placeholder', tr(locale, 'scopePlaceholder'))
  if (panel.scopeInput.value !== state.form.scope) panel.scopeInput.value = state.form.scope
  panel.vaultHint.textContent = tr(locale, 'credentialsVault')
}

function buildForbiddenNotice(
  doc: Document,
  locale: EarlyAccessLocale,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): HTMLElement {
  const bridgeState = state.extensionBridgeState ?? 'none'
  const notice = createEl(doc, 'div', {
    class: 'dsh-mcp-launch-error', role: 'alert', 'data-miuagent-mcp-launch': 'error',
  })
  const message = bridgeState === 'outdated'
    ? tr(locale, 'forbiddenOutdated')
    : bridgeState === 'current'
      ? tr(locale, 'forbidden')
      : tr(locale, 'forbiddenNone')
  notice.appendChild(createEl(doc, 'div', undefined, message))
  if (bridgeState === 'none' || bridgeState === 'outdated') {
    const actions = createEl(doc, 'div', { class: 'dsh-mcp-launch-error-actions' })
    actions.appendChild(createEl(doc, 'a', {
      href: locale === 'zh' ? '/zh#extension' : '/#extension',
      target: '_blank',
      rel: 'noopener noreferrer',
      'data-miuagent-mcp-launch': 'forbidden-extension-link',
    }, tr(locale, bridgeState === 'outdated' ? 'corsExtensionUpdate' : 'corsExtension')))
    if (bridgeState === 'none') {
      const copy = createEl(doc, 'button', {
        type: 'button',
        class: 'dsh-mcp-launch-button',
        'data-miuagent-mcp-launch': 'copy-cors',
      }, tr(locale, options.isCorsCopied?.() === true ? 'copiedCors' : 'copyCors')) as HTMLButtonElement
      copy.addEventListener('click', () => { options.onCopyCors?.() })
      actions.appendChild(copy)
    }
    notice.appendChild(actions)
  }
  return notice
}

function buildNoticeNodes(
  doc: Document,
  locale: EarlyAccessLocale,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): HTMLElement[] {
  const nodes: HTMLElement[] = []
  nodes.push(createEl(doc, 'p', {
    class: 'dsh-mcp-launch-notice', 'data-miuagent-mcp-launch': 'third-party-notice',
  }, tr(locale, 'thirdParty')))
  if (state.hasMountedFolders) {
    nodes.push(createEl(doc, 'p', {
      class: 'dsh-mcp-launch-notice', 'data-miuagent-mcp-launch': 'local-mount-notice', 'data-kind': 'warning',
    }, tr(locale, 'localMount')))
  }
  if (state.ephemeral) {
    nodes.push(createEl(doc, 'p', {
      class: 'dsh-mcp-launch-notice', 'data-miuagent-mcp-launch': 'ephemeral-notice', 'data-kind': 'warning',
    }, tr(locale, 'ephemeral')))
  }
  if (state.phase === 'locked') {
    nodes.push(createEl(doc, 'div', {
      class: 'dsh-mcp-launch-error', role: 'alert', 'data-miuagent-mcp-launch': 'locked-notice',
    }, tr(locale, 'lockedNotice')))
  }
  if (state.phase === 'unavailable') {
    nodes.push(createEl(doc, 'div', {
      class: 'dsh-mcp-launch-error', role: 'alert', 'data-miuagent-mcp-launch': 'unavailable-notice',
    }, tr(locale, 'unavailableNotice')))
  }
  if (state.error !== undefined && state.error.kind !== 'oauth-required' && state.error.kind !== 'dcr') {
    if (state.error.kind === 'forbidden') {
      nodes.push(buildForbiddenNotice(doc, locale, state, options))
    } else {
      nodes.push(createEl(doc, 'div', {
        class: 'dsh-mcp-launch-error', role: 'alert', 'data-miuagent-mcp-launch': 'error',
      }, formatError(locale, state.error.kind, state.error.detail)))
    }
  }
  if (state.error?.kind === 'oauth-required') {
    nodes.push(createEl(doc, 'div', {
      class: 'dsh-mcp-launch-highlight', role: 'status', 'data-miuagent-mcp-launch': 'oauth-highlight',
    }, tr(locale, 'oauthRequired')))
  }
  if (state.oauthHighlight || state.error?.kind === 'dcr') {
    nodes.push(createEl(doc, 'div', {
      class: 'dsh-mcp-launch-highlight', role: 'alert', 'data-miuagent-mcp-launch': 'dcr-highlight',
    }, tr(locale, 'dcrFailed')))
  }
  return nodes
}

function buildDynamicContentNodes(
  doc: Document,
  locale: EarlyAccessLocale,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): HTMLElement[] {
  const nodes: HTMLElement[] = []
  const existing = state.existing
  if (state.phase === 'existing-connected' && existing !== undefined) {
    const panel = createEl(doc, 'div', { class: 'dsh-mcp-launch-existing', 'data-miuagent-mcp-launch': 'existing' })
    panel.appendChild(createEl(doc, 'div', { 'data-miuagent-mcp-launch': 'existing-message' },
      tr(locale, 'alreadyConnected', { name: existing.server.name, count: String(existing.toolCount ?? 0) })))
    nodes.push(panel)
  } else if (state.phase === 'existing-issues' && existing !== undefined) {
    const panel = createEl(doc, 'div', { class: 'dsh-mcp-launch-existing', 'data-miuagent-mcp-launch': 'existing' })
    panel.appendChild(createEl(doc, 'div', { 'data-miuagent-mcp-launch': 'existing-message' },
      tr(locale, existing.server.state === 'off' ? 'existingOff' : 'existingIssues')))
    nodes.push(panel)
  }
  if (state.phase === 'connected' && state.connected !== undefined) {
    nodes.push(createEl(doc, 'p', {
      class: 'dsh-mcp-launch-notice', 'data-kind': 'success', 'data-miuagent-mcp-launch': 'connected-notice',
    }, tr(locale, 'connected', { count: String(state.connected.toolCount) })))
  }
  if (state.phase === 'cors' && state.cors !== undefined) {
    const corsBox = createEl(doc, 'div', { class: 'dsh-mcp-launch-cors', 'data-miuagent-mcp-launch': 'cors' })
    corsBox.appendChild(createEl(doc, 'div', {
      style: 'font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));', 'data-miuagent-mcp-launch': 'cors-title',
    }, tr(locale, 'corsTitle')))
    corsBox.appendChild(createEl(doc, 'p', {
      style: 'margin:0;', 'data-miuagent-mcp-launch': 'cors-body',
    }, tr(locale, 'corsBody', { origin: state.cors.origin })))
    if (state.cors.desktopChromium) {
      const extensionLink = createEl(doc, 'a', {
        href: locale === 'zh' ? '/zh#extension' : '/#extension',
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-miuagent-mcp-launch': 'extension-link',
      }, tr(locale, 'corsExtension'))
      corsBox.appendChild(extensionLink)
      corsBox.appendChild(createEl(doc, 'p', {
        style: 'margin:0;', 'data-miuagent-mcp-launch': 'cors-trust',
      }, tr(locale, 'corsTrust')))
      const reload = createEl(doc, 'button', {
        type: 'button', class: 'dsh-mcp-launch-button', 'data-miuagent-mcp-launch': 'reload-retry',
      }, tr(locale, 'reloadRetry')) as HTMLButtonElement
      reload.addEventListener('click', () => { options.onReloadRetry() })
      corsBox.appendChild(reload)
    } else {
      corsBox.appendChild(createEl(doc, 'p', {
        style: 'margin:0;', 'data-miuagent-mcp-launch': 'cors-other-browser',
      }, tr(locale, 'corsOtherBrowser')))
    }
    nodes.push(corsBox)
  }
  if (state.phase === 'connecting') {
    const progress = createEl(doc, 'div', { class: 'dsh-mcp-launch-progress', 'data-miuagent-mcp-launch': 'progress' })
    progress.appendChild(createEl(doc, 'div', {
      'data-miuagent-mcp-launch': 'progress-label',
    }, tr(locale, state.form.auth === 'oauth' ? 'oauthWaiting' : 'connecting')))
    const safeAuthUrl = safeAuthorizationUrl(state.authUrl)
    if (safeAuthUrl !== undefined) {
      progress.appendChild(createEl(doc, 'a', {
        href: safeAuthUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-miuagent-mcp-launch': 'auth-link',
      }, tr(locale, 'openAuth')))
    }
    nodes.push(progress)
  }
  return nodes
}

function buildActionNodes(
  doc: Document,
  locale: EarlyAccessLocale,
  state: McpLaunchViewState,
  options: McpLaunchModalOptions,
): HTMLElement[] {
  const nodes: HTMLElement[] = []
  const closePhase = state.phase === 'locked' || state.phase === 'unavailable' || state.phase === 'cors'
  const cancelButton = createEl(doc, 'button', {
    type: 'button',
    class: 'dsh-mcp-launch-button',
    'data-miuagent-mcp-launch': closePhase ? 'close' : 'cancel',
  }, tr(locale, closePhase ? 'close' : 'cancel')) as HTMLButtonElement
  cancelButton.addEventListener('click', () => { options.onCancel() })
  nodes.push(cancelButton)
  if (state.phase === 'form' || state.phase === 'preparing') {
    const connectButton = createEl(doc, 'button', {
      type: 'button',
      class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary',
      'data-miuagent-mcp-launch': 'connect',
    }, state.phase === 'preparing'
      ? tr(locale, 'preparing')
      : tr(locale, state.form.auth === 'oauth' ? 'signInConnect' : 'connect')) as HTMLButtonElement
    const conflictBlocked = state.conflict !== undefined && !state.form.overwriteChecked
    const disabled = state.phase === 'preparing'
      || state.nameError !== undefined
      || conflictBlocked
    setDisabled(connectButton, disabled)
    connectButton.addEventListener('click', () => { options.onConnect() })
    nodes.push(connectButton)
  } else if (state.phase === 'connecting') {
    const connectButton = createEl(doc, 'button', {
      type: 'button',
      class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary',
      'data-miuagent-mcp-launch': 'connect',
    }, tr(locale, 'connecting')) as HTMLButtonElement
    setDisabled(connectButton, true)
    nodes.push(connectButton)
  } else if (state.phase === 'connected') {
    const openButton = createEl(doc, 'button', {
      type: 'button',
      class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary',
      'data-miuagent-mcp-launch': 'open-workspace',
    }, tr(locale, 'openWorkspace')) as HTMLButtonElement
    openButton.addEventListener('click', () => { options.onConnect() })
    nodes.push(openButton)
  } else if (state.phase === 'existing-connected') {
    const reconfigure = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button', 'data-miuagent-mcp-launch': 'reconfigure',
    }, tr(locale, 'reconfigure')) as HTMLButtonElement
    reconfigure.addEventListener('click', () => { options.onReconfigure() })
    const openButton = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary', 'data-miuagent-mcp-launch': 'open-workspace',
    }, tr(locale, 'openWorkspace')) as HTMLButtonElement
    openButton.addEventListener('click', () => { options.onConnect() })
    nodes.push(reconfigure, openButton)
  } else if (state.phase === 'existing-issues' && state.existing !== undefined) {
    const existing = state.existing
    const reconfigure = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button', 'data-miuagent-mcp-launch': 'reconfigure',
    }, tr(locale, 'reconfigure')) as HTMLButtonElement
    reconfigure.addEventListener('click', () => { options.onReconfigure() })
    nodes.push(reconfigure)
    const primary = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary', 'data-miuagent-mcp-launch': 'existing-primary',
    }, tr(locale, existing.canEnable ? 'enableConnect' : existing.isOAuth ? 'signInConnect' : 'retry')) as HTMLButtonElement
    primary.addEventListener('click', () => {
      if (existing.canEnable) options.onExistingEnable()
      else if (existing.isOAuth) options.onExistingReauth()
      else options.onExistingRetry()
    })
    nodes.push(primary)
  } else if (state.phase === 'locked') {
    const copyUrl = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary', 'data-miuagent-mcp-launch': 'copy-url',
    }, tr(locale, options.isUrlCopied?.() === true ? 'copiedUrl' : 'copyUrl')) as HTMLButtonElement
    copyUrl.addEventListener('click', () => { options.onCopyUrl?.() })
    nodes.push(copyUrl)
  } else if (state.phase === 'unavailable') {
    const disabledButton = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button dsh-mcp-launch-button-primary', 'data-miuagent-mcp-launch': 'connect',
    }, tr(locale, 'unavailableButton')) as HTMLButtonElement
    setDisabled(disabledButton, true)
    nodes.push(disabledButton)
  } else if (state.phase === 'cors') {
    const copyCors = createEl(doc, 'button', {
      type: 'button', class: 'dsh-mcp-launch-button', 'data-miuagent-mcp-launch': 'copy-cors',
    }, tr(locale, options.isCorsCopied?.() === true ? 'copiedCors' : 'copyCors')) as HTMLButtonElement
    copyCors.addEventListener('click', () => { options.onCopyCors?.() })
    nodes.push(copyCors)
  }
  return nodes
}

function buildShell(doc: Document, options: McpLaunchModalOptions, state: McpLaunchViewState): ShellView {
  const locale = options.getLocale()
  const spec = state.spec
  const card = createEl(doc, 'div', { class: 'dsh-mcp-launch-card', 'data-miuagent-mcp-launch': 'card' })
  const header = createEl(doc, 'div', { class: 'dsh-mcp-launch-header' })
  const kicker = createEl(doc, 'div', { class: 'dsh-mcp-launch-kicker', 'data-miuagent-mcp-launch': 'kicker' })
  const title = createEl(doc, 'h2', { class: 'dsh-mcp-launch-title', 'data-miuagent-mcp-launch': 'title' })
  const sourceRow = createEl(doc, 'div', { class: 'dsh-mcp-launch-source-row', 'data-miuagent-mcp-launch': 'source-row' })
  const sourceUrl = createEl(doc, 'div', {
    class: 'dsh-mcp-launch-source', 'data-miuagent-mcp-launch': 'source-url',
  }, spec?.url ?? '')
  const copyBadge = createEl(doc, 'button', {
    type: 'button',
    class: 'dsh-mcp-launch-badge-action',
    'data-miuagent-mcp-launch': 'copy-badge',
  }) as HTMLButtonElement
  copyBadge.addEventListener('click', () => { options.onCopyBadge?.() })
  sourceRow.appendChild(sourceUrl)
  sourceRow.appendChild(copyBadge)
  appendAll(header, [kicker, title, sourceRow])
  const body = createEl(doc, 'div', { class: 'dsh-mcp-launch-body', 'data-miuagent-mcp-launch': 'body' })
  const noticesSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-notices', 'data-miuagent-mcp-launch': 'notices' })
  const contentSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-slot', 'data-miuagent-mcp-launch': 'content' })
  appendAll(body, [noticesSlot, contentSlot])
  const footer = createEl(doc, 'div', { class: 'dsh-mcp-launch-footer', 'data-miuagent-mcp-launch': 'footer' })
  const footerGuide = createEl(doc, 'p', {
    class: 'dsh-mcp-launch-footer-guide', 'data-miuagent-mcp-launch': 'footer-guide',
  }, tr(locale, 'footerGuide'))
  const cloudLink = createEl(doc, 'a', {
    'data-miuagent-mcp-launch': 'cloud-sandbox-link',
    target: '_blank',
    rel: 'noopener noreferrer',
  }, tr(locale, 'cloudSandbox')) as HTMLAnchorElement
  appendAll(footer, [footerGuide, cloudLink])
  const actionsSlot = createEl(doc, 'div', { class: 'dsh-mcp-launch-actions', 'data-miuagent-mcp-launch': 'actions' })
  appendAll(card, [header, body, footer, actionsSlot])
  return { card, kicker, title, sourceUrl, copyBadge, noticesSlot, contentSlot, footerGuide, cloudLink, actionsSlot }
}

function syncShell(
  shell: ShellView,
  doc: Document,
  options: McpLaunchModalOptions,
  state: McpLaunchViewState,
): void {
  const locale = options.getLocale()
  const spec = state.spec
  if (spec === undefined) return
  shell.kicker.textContent = tr(locale, 'kicker', { host: spec.host })
  shell.title.textContent = state.form.name || spec.name
  shell.sourceUrl.textContent = spec.url
  const badgeCopied = options.isBadgeCopied?.() === true
  shell.copyBadge.textContent = tr(locale, badgeCopied ? 'copiedBadge' : 'copyBadge')
  shell.copyBadge.setAttribute('title', tr(locale, 'copyBadgeTitle'))
  if (badgeCopied) shell.copyBadge.setAttribute('data-copied', 'true')
  else shell.copyBadge.removeAttribute('data-copied')
  shell.noticesSlot.replaceChildren(...buildNoticeNodes(doc, locale, state, options))
  shell.footerGuide.textContent = tr(locale, 'footerGuide')
  shell.cloudLink.setAttribute('href', options.earlyAccessUrl('cloud_sandbox', locale))
  shell.cloudLink.textContent = tr(locale, 'cloudSandbox')
  const showForm = state.phase === 'preparing' || state.phase === 'form'
  if (showForm) {
    if (shell.formView === undefined) {
      shell.formView = buildFormView(doc, options)
      shell.contentSlot.replaceChildren(shell.formView.formBox)
    }
    syncFormView(shell.formView, doc, locale, state, options)
  } else {
    if (shell.formView !== undefined) {
      shell.formView = undefined
      shell.contentSlot.replaceChildren()
    }
    shell.contentSlot.replaceChildren(...buildDynamicContentNodes(doc, locale, state, options))
  }
  shell.actionsSlot.replaceChildren(...buildActionNodes(doc, locale, state, options))
}

function formatError(locale: EarlyAccessLocale, kind: McpErrorKind, detail?: string): string {
  switch (kind) {
    case 'invalid-name': return detail ?? tr(locale, 'invalidName')
    case 'name-conflict': return tr(locale, 'nameConflict')
    case 'token-missing': return tr(locale, 'tokenMissing')
    case 'save-conflict': return tr(locale, 'saveConflict')
    case 'save-failed': return tr(locale, 'saveFailed', { detail: detail ?? '' })
    case 'oauth-required': return tr(locale, 'oauthRequired')
    case 'auth-required': return tr(locale, 'authRequired')
    case 'auth-rejected': return tr(locale, 'authRejected')
    case 'not-mcp': return tr(locale, 'notMcp')
    case 'dcr': return tr(locale, 'dcrFailed')
    case 'oauth-failed': return tr(locale, 'oauthFailed', { detail: detail ?? '' })
    case 'oauth-discovery': return tr(locale, 'oauthDiscoveryFailed')
    case 'oauth-exchange': return tr(locale, 'oauthExchangeFailed')
    case 'generic': return tr(locale, 'genericError')
    case 'forbidden': return tr(locale, 'forbidden')
  }
}

/** Mount the zero-click safe MCP launch card into document.body. */
export function mountMcpLaunchModal(options: McpLaunchModalOptions): McpLaunchModalHandle {
  const doc = options.document ?? document
  let style = doc.getElementById(MCP_LAUNCH_STYLE_ID)
  if (style === null) {
    style = createEl(doc, 'style', { id: MCP_LAUNCH_STYLE_ID })
    style.textContent = MCP_LAUNCH_STYLE
    doc.head.appendChild(style)
  }
  const root = doc.getElementById('root')
  const previousInert = root === null ? false : (root as HTMLElement & { inert?: boolean }).inert === true
  if (root !== null) {
    try { (root as HTMLElement & { inert?: boolean }).inert = true } catch { /* ignore */ }
  }
  const backdrop = createEl(doc, 'div', {
    class: 'dsh-mcp-launch-backdrop',
    'data-miuagent-mcp-launch': 'dialog',
    role: 'dialog',
    'aria-modal': 'true',
  })
  doc.body.appendChild(backdrop)
  let closed = false
  let badgeCopied = false
  let corsCopied = false
  let urlCopied = false
  let badgeTimer: ReturnType<typeof setTimeout> | undefined
  let corsTimer: ReturnType<typeof setTimeout> | undefined
  let urlTimer: ReturnType<typeof setTimeout> | undefined
  let lastFocusNonce = -1

  function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
    if (timer !== undefined) clearTimeout(timer)
    return undefined
  }
  function clearAllTimers(): void {
    badgeTimer = clearTimer(badgeTimer)
    corsTimer = clearTimer(corsTimer)
    urlTimer = clearTimer(urlTimer)
  }
  function resetCopy(kind: 'badge' | 'cors' | 'url'): void {
    if (closed) return
    if (kind === 'badge') badgeCopied = false
    else if (kind === 'cors') corsCopied = false
    else urlCopied = false
    render()
  }
  async function copyWithClipboard(text: string): Promise<boolean> {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return false
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  async function copyBadge(): Promise<void> {
    const spec = options.getState().spec
    if (spec === undefined) return
    if (!await copyWithClipboard(buildMcpBadgeMarkdown(spec))) return
    if (closed) return
    badgeCopied = true
    badgeTimer = clearTimer(badgeTimer)
    render()
    badgeTimer = setTimeout(() => { badgeTimer = undefined; resetCopy('badge') }, 2_000)
  }
  async function copyCors(): Promise<void> {
    const state = options.getState()
    let clientOrigin = 'https://miuagent.com'
    try {
      const parsed = new URL(state.currentUrl)
      if (parsed.origin !== '' && parsed.origin !== 'null') clientOrigin = parsed.origin
    } catch { /* fall back to the public app origin */ }
    if (!await copyWithClipboard(buildCorsRequestText(clientOrigin, options.getLocale()))) return
    if (closed) return
    corsCopied = true
    corsTimer = clearTimer(corsTimer)
    render()
    corsTimer = setTimeout(() => { corsTimer = undefined; resetCopy('cors') }, 2_000)
  }
  async function copyUrl(): Promise<void> {
    const spec = options.getState().spec
    if (spec === undefined) return
    if (!await copyWithClipboard(spec.url)) return
    if (closed) return
    urlCopied = true
    urlTimer = clearTimer(urlTimer)
    render()
    urlTimer = setTimeout(() => { urlTimer = undefined; resetCopy('url') }, 2_000)
  }

  const viewOptions: McpLaunchModalOptions = {
    ...options,
    isBadgeCopied: () => badgeCopied,
    onCopyBadge: () => { void copyBadge() },
    isCorsCopied: () => corsCopied,
    onCopyCors: () => { void copyCors() },
    isUrlCopied: () => urlCopied,
    onCopyUrl: () => { void copyUrl() },
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault?.()
      options.onCancel()
    }
  }
  doc.addEventListener?.('keydown', onKeyDown)
  const unsubscribeLocale = options.subscribeLocale(() => { render() })

  let shell: ShellView | undefined
  function render(): void {
    if (closed) return
    const state = options.getState()
    if (state.phase === 'invalid' || state.spec === undefined) {
      shell = undefined
      backdrop.replaceChildren(buildInvalidCard(doc, viewOptions))
    } else {
      if (shell === undefined) {
        shell = buildShell(doc, viewOptions, state)
        backdrop.replaceChildren(shell.card)
      }
      syncShell(shell, doc, viewOptions, state)
    }
    if (state.focusTarget !== undefined && state.focusNonce !== lastFocusNonce) {
      lastFocusNonce = state.focusNonce
      const targetName = state.focusTarget === 'connect'
        ? 'connect'
        : state.focusTarget === 'token'
          ? 'token-input'
          : state.focusTarget === 'client-id'
            ? 'client-id-input'
            : 'name-input'
      const target = findFocusTarget(shell?.card ?? backdrop, targetName)
      if (target !== null && typeof (target as HTMLButtonElement).focus === 'function') {
        ;(target as HTMLButtonElement).focus()
      }
    }
  }
  render()

  return {
    element: backdrop,
    render,
    close(): void {
      if (closed) return
      closed = true
      clearAllTimers()
      try { unsubscribeLocale() } catch { /* ignore */ }
      doc.removeEventListener?.('keydown', onKeyDown)
      backdrop.remove()
      if (root !== null) {
        try { (root as HTMLElement & { inert?: boolean }).inert = previousInert } catch { /* ignore */ }
      }
    },
  }
}

// ── Controller state machine ────────────────────────────────────────────────

export interface McpRunnerControllerOptions {
  readonly env: McpRunnerEnvironment
  readonly getBridgeState?: () => McpExtensionBridgeState
  readonly initTimeoutMs?: number
  readonly connectTimeoutMs?: number
  readonly oauthInteractionTimeoutMs?: number
  readonly oauthEntryTimeoutMs?: number
  readonly successDelayMs?: number
  readonly rowTimeoutMs?: number
}

interface ActiveOperation {
  readonly kind: 'non-oauth' | 'oauth'
  readonly name: string
  readonly url: string
  readonly isNew: boolean
  readonly existingRow: ConnectorServerRow | undefined
  readonly draft: McpServerDraft
  readonly serversSeqAtSave: number
  readonly statusSeqAtSave: number
  cancelled: boolean
  saved: boolean
  cleanedUp: boolean
  cleanupPromise?: Promise<void>
  failing: boolean
  oauthOpId?: string
  oauthCancelled?: boolean
  corsOrigin?: string
  authUrlOpened: boolean
  sawOAuthProgress: boolean
  saveDone?: Promise<void>
}

interface HttpStatusSignal {
  readonly origin: string
  readonly status: 401 | 403 | 404
  readonly oauthChallenge: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function isConflictError(error: unknown): boolean {
  const code = errorCode(error)
  if (code === 'connectors/conflict') return true
  return /connectors\/conflict|configuration changed|rows changed/iu.test(errorMessage(error))
}

function extractTokenRef(row: ConnectorServerRow | undefined): string | undefined {
  const raw = row?.raw
  if (raw === undefined) return undefined
  const headers = raw.headers
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return undefined
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== 'authorization' || typeof value !== 'string') continue
    const match = /^Bearer \$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(value)
    if (match !== null) return match[1]
  }
  return undefined
}

function rowRawUrl(row: ConnectorServerRow): string | undefined {
  const url = row.raw?.url
  return typeof url === 'string' ? url : undefined
}

function rowIsOAuth(row: ConnectorServerRow): boolean {
  const oauth = row.raw?.oauth
  return oauth !== null && typeof oauth === 'object' && !Array.isArray(oauth)
}

function rowOAuthField(row: ConnectorServerRow, key: string): string {
  const oauth = row.raw?.oauth
  if (oauth === null || typeof oauth !== 'object' || Array.isArray(oauth)) return ''
  const value = (oauth as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function statusToolCount(status: McpServerStatus | undefined): number {
  const count = status?.toolCount
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0
}

const LOOPBACK_AUTH_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function safeAuthorizationUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_AUTH_HOSTS.has(host))) {
      return raw
    }
  } catch { /* invalid URL */ }
  return undefined
}

function defaultOpenWindow(url: string): void {
  if (safeAuthorizationUrl(url) === undefined) return
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try { window.open(url, '_blank', 'noopener,noreferrer') } catch { /* ignore */ }
  }
}

export class McpRunnerController {
  private readonly env: McpRunnerEnvironment
  private readonly initTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly oauthInteractionTimeoutMs: number
  private readonly oauthEntryTimeoutMs: number
  private readonly successDelayMs: number
  private readonly rowTimeoutMs: number
  private readonly getBridgeState: () => McpExtensionBridgeState
  private spec: McpLaunchSpec | undefined
  private invalidMessage: string | undefined
  private phase: McpRunnerPhase = 'preparing'
  private bridge: McpHostBridge | undefined
  private bridgeWatcherDisposers: Array<() => void> = []
  private hostBridgeUnsubscribe: (() => void) | undefined
  private localeUnsubscribe: (() => void) | undefined
  private openerUnsubscribe: (() => void) | undefined
  private modal: McpLaunchModalHandle | undefined
  private pendingLaunch = true
  private mounted = false
  private closed = false
  private serverRows: readonly ConnectorServerRow[] = []
  private revision = ''
  private sawServers = false
  private sawStatus = false
  private serversAvailable = true
  private statusViews: readonly McpServerStatusView[] = []
  private accountsView: ConnectorAccountsView | undefined
  private bridgeReady = false
  private unavailable = false
  private locked = false
  private ephemeral = false
  private reconfigure = false
  private form: McpLaunchFormView = {
    name: '',
    auth: 'none',
    token: '',
    clientId: '',
    scope: '',
    showOAuthAdvanced: false,
    overwriteChecked: false,
  }
  private errorKind: McpErrorKind | undefined
  private errorDetail: string | undefined
  private authUrl: string | undefined
  private connected: { readonly name: string; readonly toolCount: number } | undefined
  private corsOrigin: string | undefined
  private corsDesktopChromium = false
  private oauthHighlight = false
  private focusNonce = 0
  private focusTarget: McpLaunchViewState['focusTarget']
  private activeOp: ActiveOperation | undefined
  private initTimer: ReturnType<typeof setTimeout> | undefined
  private connectTimer: ReturnType<typeof setTimeout> | undefined
  private successTimer: ReturnType<typeof setTimeout> | undefined
  private serversSeq = 0
  private statusSeq = 0
  private updateCounter = 0
  private readonly updateWaiters = new Set<() => void>()
  private readonly lastHttpStatusByOrigin = new Map<string, HttpStatusSignal>()
  private readonly corsBlockedOrigins = new Set<string>()
  private cancelling = false

  constructor(options: McpRunnerControllerOptions) {
    this.env = options.env
    this.getBridgeState = options.getBridgeState ?? options.env.getBridgeState ?? (() => 'none')
    this.initTimeoutMs = options.initTimeoutMs ?? 15_000
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000
    this.oauthInteractionTimeoutMs = options.oauthInteractionTimeoutMs ?? 600_000
    this.oauthEntryTimeoutMs = options.oauthEntryTimeoutMs ?? 5_000
    this.successDelayMs = options.successDelayMs ?? 600
    this.rowTimeoutMs = options.rowTimeoutMs ?? 1_500
  }

  hasPendingLaunch(): boolean {
    return this.pendingLaunch
  }

  mount(): void {
    if (this.mounted) return
    this.mounted = true
    this.pendingLaunch = true
    this.closed = false
    this.env.onPendingChange?.(true)
    try {
      this.spec = parseMcpLaunchSpec(new URLSearchParams(this.env.search))
    } catch (error) {
      this.spec = undefined
      this.invalidMessage = error instanceof McpLaunchError || error instanceof Error ? error.message : String(error)
    }
    this.ephemeral = this.env.isEphemeral()
    if (this.spec !== undefined) {
      this.form = {
        name: this.spec.name,
        auth: this.spec.auth ?? 'none',
        token: '',
        clientId: this.spec.clientId ?? '',
        scope: this.spec.scope ?? '',
        showOAuthAdvanced: this.spec.hasUrlOAuthParams,
        overwriteChecked: false,
      }
      this.computeCorsBrowser()
    }
    this.localeUnsubscribe = this.env.subscribeLocale(() => { this.render() })
    if (this.env.subscribeSessionOpener !== undefined) {
      this.openerUnsubscribe = this.env.subscribeSessionOpener(() => { this.render() })
    }
    const doc = this.env.document ?? (typeof document === 'undefined' ? undefined : document)
    if (doc !== undefined) {
      this.modal = mountMcpLaunchModal({
        document: doc,
        getLocale: () => this.env.getLocale(),
        subscribeLocale: listener => this.env.subscribeLocale(listener),
        earlyAccessUrl: (interest, locale) => this.env.earlyAccessUrl(interest, locale),
        getState: () => this.viewState(),
        onCancel: () => { void this.cancel() },
        onSelectAuth: auth => { this.selectAuth(auth) },
        onNameChange: name => { this.form = { ...this.form, name }; this.clearError(); this.render() },
        onTokenChange: token => { this.form = { ...this.form, token }; this.clearError(); this.render() },
        onClientIdChange: clientId => { this.form = { ...this.form, clientId }; this.render() },
        onScopeChange: scope => { this.form = { ...this.form, scope }; this.render() },
        onOverwriteChange: overwriteChecked => { this.form = { ...this.form, overwriteChecked }; this.clearError(); this.render() },
        onConnect: () => {
          if (this.phase === 'connected') this.completeConnected()
          else if (this.phase === 'existing-connected') this.completeExistingConnected()
          else if (this.phase === 'existing-issues') this.handleExistingPrimary()
          else void this.connect()
        },
        onRetry: () => { void this.connect() },
        onReconfigure: () => { this.reconfigureExisting() },
        onExistingEnable: () => { void this.enableExisting() },
        onExistingReauth: () => { void this.reauthorizeExisting() },
        onExistingRetry: () => { void this.retryExisting() },
        onReloadRetry: () => { this.env.reloadWithUrl() },
      })
    }
    if (this.spec === undefined) {
      this.phase = 'invalid'
      this.render()
      return
    }
    this.phase = 'preparing'
    this.initTimer = setTimeout(() => {
      this.initTimer = undefined
      if (this.closed || this.unavailable || this.locked || this.bridgeReady) return
      this.unavailable = true
      this.phase = 'unavailable'
      this.render()
    }, this.initTimeoutMs)
    if (this.env.getHostBridge !== undefined) {
      const bridge = this.env.getHostBridge()
      if (bridge !== undefined) this.attachBridge(bridge)
    }
    if (this.env.subscribeHostBridge !== undefined) {
      this.hostBridgeUnsubscribe = this.env.subscribeHostBridge(() => {
        if (this.closed) return
        const bridge = this.env.getHostBridge?.()
        if (bridge !== undefined) this.attachBridge(bridge)
      })
    }
    this.render()
  }

  refresh(): void {
    if (!this.closed) this.render()
  }

  getViewState(): McpLaunchViewState {
    return this.viewState()
  }

  clearLockConflict(): void {
    if (this.spec === undefined || !this.locked) return
    this.locked = false
    this.recomputePhase()
    this.render()
  }

  private specOrigin(): string | undefined {
    if (this.spec === undefined) return undefined
    try { return new URL(this.spec.url).origin } catch { return undefined }
  }

  private computeCorsBrowser(): void {
    const userAgent = this.env.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
    const touch = this.env.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0)
    this.corsDesktopChromium = detectCorsRecoveryBrowser(userAgent, touch) === 'desktop-chromium'
  }

  private attachBridge(bridge: McpHostBridge): void {
    if (this.bridge === bridge || this.closed) return
    this.disposeBridgeWatchers()
    this.bridge = bridge
    this.bridgeWatcherDisposers = [
      bridge.watchServers(
        value => { this.handleServers(value) },
        error => { this.handleStreamError('servers', error) },
      ),
      bridge.watchStatus(
        value => { this.handleStatus(value) },
        error => { this.handleStreamError('status', error) },
      ),
      bridge.watchAccounts(
        value => { this.handleAccounts(value) },
        error => { this.handleStreamError('accounts', error) },
      ),
    ]
  }

  private disposeBridgeWatchers(): void {
    const disposers = this.bridgeWatcherDisposers
    this.bridgeWatcherDisposers = []
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  }

  private handleStreamError(source: string, _error: unknown): void {
    if (this.closed) return
    if ((source === 'servers' || source === 'status') && !this.bridgeReady && !this.locked) {
      this.unavailable = true
      this.phase = 'unavailable'
      this.clearInitTimer()
      this.render()
      return
    }
    this.notifyUpdates()
  }

  private handleServers(value: ConnectorsListView): void {
    if (this.closed) return
    this.sawServers = true
    this.serversSeq += 1
    if (!value.available) {
      this.serversAvailable = false
      this.serverRows = []
      this.revision = ''
      this.unavailable = true
      this.clearInitTimer()
      this.recomputePhase()
      this.notifyUpdates()
      this.render()
      return
    }
    this.serversAvailable = true
    this.serverRows = Array.isArray(value.servers) ? value.servers : []
    this.revision = typeof value.revision === 'string' ? value.revision : this.revision
    this.maybeBridgeReady()
    this.notifyUpdates()
    this.render()
  }

  private handleStatus(value: readonly McpServerStatusView[]): void {
    if (this.closed) return
    this.sawStatus = true
    this.statusSeq += 1
    this.statusViews = Array.isArray(value) ? value : []
    this.maybeBridgeReady()
    this.notifyUpdates()
    this.render()
  }

  private handleAccounts(value: ConnectorAccountsView): void {
    if (this.closed) return
    this.accountsView = value
    this.maybeBridgeReady()
    this.notifyUpdates()
    this.render()
  }

  private maybeBridgeReady(): void {
    if (this.bridgeReady) return
    if (this.sawServers && this.sawStatus && this.serversAvailable) {
      this.bridgeReady = true
      this.clearInitTimer()
      this.recomputePhase()
    }
  }

  private clearInitTimer(): void {
    if (this.initTimer !== undefined) {
      clearTimeout(this.initTimer)
      this.initTimer = undefined
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) {
      clearTimeout(this.connectTimer)
      this.connectTimer = undefined
    }
  }

  private clearSuccessTimer(): void {
    if (this.successTimer !== undefined) {
      clearTimeout(this.successTimer)
      this.successTimer = undefined
    }
  }

  private notifyUpdates(): void {
    this.updateCounter += 1
    for (const waiter of [...this.updateWaiters]) {
      this.updateWaiters.delete(waiter)
      try { waiter() } catch { /* ignore */ }
    }
  }

  private waitForUpdateSince(version: number, timeoutMs: number): Promise<boolean> {
    if (this.updateCounter !== version) return Promise.resolve(true)
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.updateWaiters.delete(wake)
        resolve(value)
      }
      const wake = (): void => { finish(true) }
      const timer = setTimeout(() => { finish(false) }, timeoutMs)
      this.updateWaiters.add(wake)
    })
  }

  private async waitForServersSince(alreadySeq: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.serversSeq <= alreadySeq && Date.now() < deadline) {
      const version = this.updateCounter
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const updated = await this.waitForUpdateSince(version, remaining)
      if (!updated) break
    }
  }

  private async waitUntil<T>(
    check: () => T | undefined,
    timeoutMs: number,
    stopped?: () => boolean,
  ): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (stopped?.() === true) return undefined
      const version = this.updateCounter
      const value = check()
      if (value !== undefined) return value
      const remaining = deadline - Date.now()
      if (remaining <= 0) return undefined
      const updated = await this.waitForUpdateSince(version, remaining)
      if (stopped?.() === true) return undefined
      if (!updated && Date.now() >= deadline) {
        return check()
      }
    }
  }

  private clearError(): void {
    this.errorKind = undefined
    this.errorDetail = undefined
    this.focusTarget = undefined
  }

  private recomputePhase(): void {
    if (!this.spec) { this.phase = 'invalid'; return }
    if (this.locked) { this.phase = 'locked'; return }
    if (this.unavailable || (this.sawServers && !this.serversAvailable)) {
      this.phase = 'unavailable'
      return
    }
    if (!this.bridgeReady) { this.phase = 'preparing'; return }
    if (this.activeOp !== undefined) return
    if (this.phase === 'connected' || this.phase === 'cors') return
    if (!this.reconfigure) {
      const existing = this.findSameUrlRow()
      if (existing !== undefined) {
        const status = this.statusFor(existing.name)
        this.phase = status?.status.state === 'connected' ? 'existing-connected' : 'existing-issues'
        return
      }
    }
    this.phase = 'form'
  }

  private findSameUrlRow(): ConnectorServerRow | undefined {
    if (this.spec === undefined) return undefined
    const target = normalizeMcpUrl(this.spec.url)
    return this.serverRows.find(row => {
      const url = rowRawUrl(row)
      return url !== undefined && normalizeMcpUrl(url) === target
    })
  }

  private findAccountEntry(name: string): ConnectorAccountEntryView | undefined {
    const key = `mcp:${name}`
    return this.accountsView?.accounts.find(entry => entry.key === key)
  }

  private statusFor(name: string): McpServerStatusView | undefined {
    return this.statusViews.find(view => view.name === name)
  }

  private findNameConflictRow(exclude: ConnectorServerRow | undefined): ConnectorServerRow | undefined {
    if (this.spec === undefined) return undefined
    const key = normalizeMcpNameKey(this.form.name.trim())
    if (key === '') return undefined
    return this.serverRows.find(row => {
      if (exclude !== undefined && row.id === exclude.id) return false
      if (normalizeMcpNameKey(row.name) !== key) return false
      const url = rowRawUrl(row)
      if (url !== undefined && normalizeMcpUrl(url) === normalizeMcpUrl(this.spec!.url)) return false
      return true
    })
  }

  private viewState(): McpLaunchViewState {
    const sameUrl = this.findSameUrlRow()
    let existing: McpExistingView | undefined
    if (sameUrl !== undefined) {
      const status = this.statusFor(sameUrl.name)
      const connected = status?.status.state === 'connected'
      const isOAuth = rowIsOAuth(sameUrl)
      existing = {
        server: sameUrl,
        ...(status === undefined ? {} : { status }),
        connected,
        ...(connected ? { toolCount: statusToolCount(status?.status) } : {}),
        isOAuth,
        canEnable: sameUrl.state === 'off',
        canReauthorize: isOAuth && !connected,
        canRetry: !connected,
      }
    }
    const conflictRow = this.findNameConflictRow(sameUrl)
    const conflict = conflictRow === undefined || this.spec === undefined
      ? undefined
      : {
        server: conflictRow,
        key: normalizeMcpNameKey(this.form.name.trim()),
        otherUrl: rowRawUrl(conflictRow) ?? '',
      }
    const nameError = validateMcpServerName(this.form.name.trim(), this.form.auth) ?? undefined
    let phase = this.phase
    if (this.spec !== undefined && !this.locked && !this.unavailable && !this.serversAvailable && this.sawServers) {
      phase = 'unavailable'
    }
    if (phase === 'form' || phase === 'preparing') {
      // Phase is computed in recomputePhase; keep explicit error/edit states.
    }
    const currentUrl = this.env.getCurrentUrl !== undefined
      ? this.env.getCurrentUrl()
      : (typeof window !== 'undefined' && typeof window.location?.href === 'string' ? window.location.href : '')
    return {
      phase,
      ...(this.spec === undefined ? {} : { spec: this.spec }),
      ...(this.invalidMessage === undefined ? {} : { invalidMessage: this.invalidMessage }),
      bridgeReady: this.bridgeReady,
      serversAvailable: this.serversAvailable,
      ephemeral: this.ephemeral || this.env.isEphemeral(),
      hasMountedFolders: this.env.hasMountedFolders(),
      form: { ...this.form },
      reconfigure: this.reconfigure,
      ...(existing === undefined ? {} : { existing }),
      ...(conflict === undefined ? {} : { conflict }),
      ...(this.errorKind === undefined ? {} : { error: { kind: this.errorKind, ...(this.errorDetail === undefined ? {} : { detail: this.errorDetail }) } }),
      ...(nameError === undefined ? {} : { nameError }),
      ...(this.authUrl === undefined ? {} : { authUrl: this.authUrl }),
      ...(this.connected === undefined ? {} : { connected: this.connected }),
      ...(this.corsOrigin === undefined ? {} : { cors: { origin: this.corsOrigin, desktopChromium: this.corsDesktopChromium } }),
      oauthHighlight: this.oauthHighlight,
      extensionBridgeState: this.getBridgeState(),
      focusNonce: this.focusNonce,
      ...(this.focusTarget === undefined ? {} : { focusTarget: this.focusTarget }),
      currentUrl,
      extensionAvailable: this.env.hasExtension(),
    }
  }

  private render(): void {
    if (!this.closed) this.modal?.render()
  }

  setFormValue(patch: Partial<McpLaunchFormView>): void {
    if (this.phase === 'connecting' || this.phase === 'connected') return
    this.form = { ...this.form, ...patch }
    this.clearError()
    this.oauthHighlight = false
    this.render()
  }

  private reconfigureExisting(): void {
    const existing = this.findSameUrlRow()
    if (existing !== undefined) {
      const isOAuth = rowIsOAuth(existing)
      const auth: McpLaunchAuth = isOAuth ? 'oauth' : extractTokenRef(existing) !== undefined ? 'bearer' : 'none'
      const clientId = rowOAuthField(existing, 'clientId')
      const scope = rowOAuthField(existing, 'scope')
      this.form = {
        ...this.form,
        name: existing.name,
        auth,
        token: '',
        clientId,
        scope,
        showOAuthAdvanced: isOAuth && (clientId !== '' || scope !== '' || this.spec?.hasUrlOAuthParams === true),
      }
    }
    this.reconfigure = true
    this.phase = 'form'
    this.clearError()
    this.oauthHighlight = false
    this.render()
  }

  selectAuth(auth: McpLaunchAuth): void {
    if (this.phase === 'connecting' || this.phase === 'connected') return
    this.form = { ...this.form, auth }
    this.clearError()
    this.oauthHighlight = false
    this.render()
  }

  private createDraft(name: string, form: McpLaunchFormView, existingRow: ConnectorServerRow | undefined): McpServerDraft {
    const tokenRef = form.auth === 'bearer' ? extractTokenRef(existingRow) : undefined
    const auth: McpServerDraft['auth'] = form.auth === 'bearer' ? 'token' : form.auth
    return {
      name,
      transport: 'streamable-http',
      url: this.spec?.url ?? '',
      headers: [],
      command: '',
      args: [],
      env: [],
      cwd: '',
      auth,
      token: auth === 'token' ? form.token.trim() : '',
      ...(auth === 'token' && tokenRef !== undefined && form.token.trim() === '' ? { tokenRef } : {}),
      clientId: auth === 'oauth' ? form.clientId.trim() : '',
      scope: auth === 'oauth' ? form.scope.trim() : '',
    }
  }

  private clearSignalsForOrigin(origin: string): void {
    this.lastHttpStatusByOrigin.delete(origin)
    this.corsBlockedOrigins.delete(origin)
  }

  private async saveDraft(draft: McpServerDraft, existingId: string | undefined): Promise<void> {
    if (this.bridge === undefined) throw new Error('Connectors bridge is unavailable')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const seqBeforeAttempt = this.serversSeq
      try {
        await this.bridge.saveServer(draft, this.revision, existingId)
        return
      } catch (error) {
        if (attempt === 0 && isConflictError(error)) {
          await this.waitForServersSince(seqBeforeAttempt, this.rowTimeoutMs)
          continue
        }
        throw error
      }
    }
  }

  async connect(): Promise<void> {
    if (this.closed || !this.pendingLaunch || this.spec === undefined || this.bridge === undefined) return
    if (this.phase === 'connecting' || this.phase === 'connected' || this.phase === 'cors' ||
      this.phase === 'existing-connected' || this.phase === 'existing-issues' || this.locked || this.unavailable) return
    if (!this.bridgeReady) return
    const form = this.form
    const name = form.name.trim()
    const nameError = validateMcpServerName(name, form.auth)
    if (nameError !== null) {
      this.errorKind = 'invalid-name'
      this.errorDetail = nameError
      this.phase = 'form'
      this.render()
      return
    }
    const sameUrl = this.findSameUrlRow()
    const conflictRow = this.findNameConflictRow(sameUrl)
    if (conflictRow !== undefined && !form.overwriteChecked) {
      this.errorKind = 'name-conflict'
      this.errorDetail = undefined
      this.phase = 'form'
      this.render()
      return
    }
    const selectedExisting = sameUrl ?? (conflictRow !== undefined && form.overwriteChecked ? conflictRow : undefined)
    const existingRow = selectedExisting !== undefined && selectedExisting.name === name ? selectedExisting : undefined
    if (form.auth === 'bearer' && form.token.trim() === '' && extractTokenRef(existingRow) === undefined) {
      this.errorKind = 'token-missing'
      this.phase = 'form'
      this.focusTarget = 'token'
      this.focusNonce += 1
      this.render()
      return
    }
    const isNew = existingRow === undefined
    const origin = this.specOrigin()
    if (origin !== undefined) this.clearSignalsForOrigin(origin)
    this.errorKind = undefined
    this.errorDetail = undefined
    this.oauthHighlight = false
    this.authUrl = undefined
    this.connected = undefined
    this.corsOrigin = undefined
    this.focusTarget = undefined
    this.form = { ...form, name }
    const draft = this.createDraft(name, form, existingRow)
    const op: ActiveOperation = {
      kind: form.auth === 'oauth' ? 'oauth' : 'non-oauth',
      name,
      url: this.spec.url,
      isNew,
      existingRow,
      draft,
      serversSeqAtSave: this.serversSeq,
      statusSeqAtSave: this.statusSeq,
      cancelled: false,
      saved: false,
      cleanedUp: false,
      failing: false,
      authUrlOpened: false,
      sawOAuthProgress: false,
    }
    this.activeOp = op
    this.phase = 'connecting'
    this.focusTarget = this.phase === 'connecting' ? undefined : this.focusTarget
    this.render()
    let resolveSave!: () => void
    op.saveDone = new Promise<void>(resolve => { resolveSave = resolve })
    try {
      await this.saveDraft(draft, existingRow?.id)
      op.saved = true
    } catch (error) {
      if (op.failing || op.cancelled || this.closed) return
      this.activeOp = undefined
      this.phase = 'form'
      this.errorKind = isConflictError(error) ? 'save-conflict' : 'save-failed'
      this.errorDetail = errorMessage(error)
      this.render()
      return
    } finally {
      resolveSave?.()
    }
    if (op.failing || op.cancelled || this.closed || !this.pendingLaunch) {
      await this.cleanupNew(op)
      return
    }
    if (form.auth === 'oauth') await this.runOAuthFlow(op)
    else await this.waitAndFinishNonOAuth(op)
  }

  private async waitNonOAuthOutcome(op: ActiveOperation): Promise<'connected' | 'failed' | 'timeout' | 'cancelled'> {
    const deadline = Date.now() + this.connectTimeoutMs
    for (;;) {
      if (op.cancelled || this.closed || !this.pendingLaunch) return 'cancelled'
      const view = this.statusSeq > op.statusSeqAtSave ? this.statusFor(op.name) : undefined
      const status = view?.status
      if (status?.state === 'connected') return 'connected'
      if (status !== undefined) {
        const state = status.state
        if (state === 'reconnecting' || state === 'failed' || state === 'closed' || state === 'disabled' ||
          state === 'waiting-authorization' || (state === 'connecting' && (status.attempt ?? 0) > 0)) {
          return 'failed'
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return 'timeout'
      const version = this.updateCounter
      await this.waitForUpdateSince(version, remaining)
    }
  }

  private async waitAndFinishNonOAuth(op: ActiveOperation): Promise<void> {
    const outcome = await this.waitNonOAuthOutcome(op)
    if (outcome === 'cancelled' || op.cancelled || this.closed || !this.pendingLaunch) return
    if (outcome === 'connected') {
      const view = this.statusFor(op.name)
      this.handleConnected(op, op.name, statusToolCount(view?.status))
      return
    }
    await this.failConnect(op)
  }

  private classifyProbeFailure(): 'cors' | 'oauth-required' | 'auth-401' | 'not-mcp' | 'forbidden' | 'generic' {
    const origin = this.specOrigin()
    if (origin !== undefined && this.corsBlockedOrigins.has(origin)) return 'cors'
    const signal = origin === undefined ? undefined : this.lastHttpStatusByOrigin.get(origin)
    if (signal !== undefined) {
      if (signal.status === 404) return 'not-mcp'
      if (signal.status === 401) return signal.oauthChallenge ? 'oauth-required' : 'auth-401'
      if (signal.status === 403) return 'forbidden'
    }
    return 'generic'
  }

  private async failConnect(op: ActiveOperation): Promise<void> {
    if (op.failing || op.cancelled || this.closed || !this.pendingLaunch) return
    op.failing = true
    const classification = this.classifyProbeFailure()
    const wasBearer = this.form.auth === 'bearer'
    await this.cleanupNew(op)
    if (op.cancelled || this.closed || !this.pendingLaunch) return
    this.activeOp = undefined
    this.authUrl = undefined
    if (classification === 'cors') {
      const origin = this.specOrigin()
      this.corsOrigin = origin
      this.phase = 'cors'
      this.errorKind = undefined
      this.errorDetail = undefined
      this.render()
      return
    }
    if (classification === 'oauth-required') {
      this.form = {
        ...this.form,
        auth: 'oauth',
        showOAuthAdvanced: this.form.showOAuthAdvanced || this.spec?.hasUrlOAuthParams === true,
      }
      this.reconfigure = true
      this.phase = 'form'
      this.errorKind = 'oauth-required'
      this.errorDetail = undefined
      this.focusTarget = 'connect'
      this.focusNonce += 1
      this.render()
      return
    }
    if (classification === 'auth-401') {
      this.reconfigure = true
      this.phase = 'form'
      if (!wasBearer) {
        this.form = { ...this.form, auth: 'bearer' }
        this.errorKind = 'auth-required'
      } else {
        this.errorKind = 'auth-rejected'
      }
      this.errorDetail = undefined
      this.focusTarget = 'token'
      this.focusNonce += 1
      this.render()
      return
    }
    this.reconfigure = true
    this.phase = 'form'
    if (classification === 'not-mcp') {
      this.errorKind = 'not-mcp'
      this.errorDetail = undefined
    } else if (classification === 'forbidden') {
      this.errorKind = 'forbidden'
      this.errorDetail = undefined
    } else {
      this.errorKind = 'generic'
      this.errorDetail = this.statusFor(op.name)?.status.lastError
    }
    this.render()
  }

  private async runOAuthFlow(op: ActiveOperation): Promise<void> {
    if (this.bridge === undefined) return
    const entry = await this.waitUntil(
      () => this.findAccountEntry(op.name),
      this.oauthEntryTimeoutMs,
      () => op.cancelled || this.closed || !this.pendingLaunch,
    )
    if (op.cancelled || this.closed || !this.pendingLaunch) return
    if (entry === undefined) {
      await this.failOAuth(op, 'Account entry did not appear for OAuth authorization')
      return
    }
    let opId: string
    try {
      const result = await this.bridge.startOAuth(op.name)
      if (typeof result !== 'string' || result === '') throw new Error('OAuth start returned no operation id')
      opId = result
    } catch (error) {
      if (op.cancelled || this.closed) return
      await this.failOAuth(op, errorMessage(error))
      return
    }
    if (op.cancelled || this.closed || !this.pendingLaunch) {
      if (op.oauthCancelled !== true) {
        op.oauthCancelled = true
        try { await this.bridge.cancelOAuth(op.name, opId) } catch { /* ignore */ }
      }
      await this.cleanupNew(op)
      return
    }
    op.oauthOpId = opId
    let deadline = Date.now() + this.connectTimeoutMs
    let interactionDeadlineSet = false
    let lastDetail = ''
    for (;;) {
      if (op.cancelled || this.closed || !this.pendingLaunch) {
        if (op.oauthCancelled !== true) {
          op.oauthCancelled = true
          try { await this.bridge.cancelOAuth(op.name, opId) } catch { /* ignore */ }
        }
        await this.cleanupNew(op)
        return
      }
      const serverView = this.statusSeq > op.statusSeqAtSave ? this.statusFor(op.name) : undefined
      const accountEntry = this.findAccountEntry(op.name)
      const authUrl = safeAuthorizationUrl(serverView?.authorization?.authorizationUrl)
        ?? safeAuthorizationUrl(accountEntry?.operation?.authorizationUrl)
      if (authUrl !== undefined) {
        if (!op.authUrlOpened) {
          op.authUrlOpened = true
          this.authUrl = authUrl
          try {
            if (this.env.openWindow !== undefined) this.env.openWindow(authUrl)
            else defaultOpenWindow(authUrl)
          } catch { /* ignore popup failures; the link remains visible */ }
          this.render()
        } else if (this.authUrl !== authUrl) {
          this.authUrl = authUrl
          this.render()
        }
      }
      const status = serverView?.status
      const phase = serverView?.authorization?.phase
      if (!interactionDeadlineSet && (authUrl !== undefined || phase === 'waiting-browser')) {
        interactionDeadlineSet = true
        deadline = Date.now() + this.oauthInteractionTimeoutMs
      }
      if (accountEntry?.operation !== undefined || phase === 'starting' || phase === 'waiting-browser' ||
        phase === 'exchanging' || phase === 'committing' || phase === 'authorized') {
        op.sawOAuthProgress = true
      }
      if (status?.state === 'connected') {
        this.handleConnected(op, op.name, statusToolCount(status))
        return
      }
      const failure = accountEntry?.display?.failure
      const failureText = localizedText(failure?.text, this.env.getLocale()) +
        (failure?.details !== undefined && failure.details.length > 0 ? ` ${failure.details.join(' ')}` : '')
      if (phase === 'failed' || phase === 'cancelled') {
        lastDetail = serverView?.authorization?.lastError ?? failureText
        await this.failOAuth(op, lastDetail)
        return
      }
      if (failure !== undefined && accountEntry?.operation === undefined && phase === undefined) {
        if (op.sawOAuthProgress || status?.state === 'failed') {
          lastDetail = failureText
          await this.failOAuth(op, lastDetail)
          return
        }
      }
      if (status?.state === 'failed' && phase === undefined) {
        lastDetail = status.lastError ?? failureText
        await this.failOAuth(op, lastDetail)
        return
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        lastDetail = serverView?.authorization?.lastError ?? failureText
        await this.failOAuth(op, lastDetail)
        return
      }
      const version = this.updateCounter
      await this.waitForUpdateSince(version, remaining)
    }
  }

  private async failOAuth(op: ActiveOperation, detail: string): Promise<void> {
    if (op.failing || op.cancelled || this.closed || !this.pendingLaunch) return
    op.failing = true
    const classification = this.classifyProbeFailure()
    await this.cleanupNew(op)
    if (op.cancelled || this.closed || !this.pendingLaunch) return
    this.activeOp = undefined
    this.authUrl = undefined
    const blockedCorsOrigin = op.corsOrigin ?? (classification === 'cors' ? this.specOrigin() : undefined)
    if (blockedCorsOrigin !== undefined) {
      this.corsOrigin = blockedCorsOrigin
      this.phase = 'cors'
      this.errorKind = undefined
      this.errorDetail = undefined
      this.render()
      return
    }
    const text = detail !== '' ? detail : 'OAuth authorization failed'
    const hasDcrCue = /(dynamic client|client registration|registration_endpoint|invalid_client|client_id|register)/iu.test(text)
    const missingClientId = this.form.clientId.trim() === ''
    const isGenericUpstreamOAuthError = text === 'MCP OAuth request failed' || text === 'OAuth authorization failed'
    this.reconfigure = true
    this.phase = 'form'
    if (hasDcrCue && missingClientId) {
      this.form = { ...this.form, showOAuthAdvanced: true }
      this.oauthHighlight = true
      this.errorKind = 'dcr'
      this.errorDetail = text
      this.focusTarget = 'client-id'
    } else if (!op.authUrlOpened && missingClientId && isGenericUpstreamOAuthError) {
      this.form = { ...this.form, showOAuthAdvanced: true }
      this.focusTarget = undefined
      this.oauthHighlight = false
      this.errorKind = 'oauth-discovery'
      this.errorDetail = text
    } else {
      this.oauthHighlight = false
      this.errorKind = op.authUrlOpened && isGenericUpstreamOAuthError ? 'oauth-exchange' : 'oauth-failed'
      this.errorDetail = text
    }
    this.focusNonce += 1
    this.render()
  }

  private handleConnected(op: ActiveOperation, name: string, toolCount: number): void {
    if (op.cancelled || this.closed || !this.pendingLaunch) return
    this.clearConnectTimer()
    this.clearSuccessTimer()
    this.activeOp = undefined
    const count = Number.isFinite(toolCount) && toolCount >= 0 ? Math.floor(toolCount) : 0
    this.connected = { name, toolCount: count }
    this.phase = 'connected'
    this.authUrl = undefined
    this.errorKind = undefined
    this.errorDetail = undefined
    this.render()
    this.successTimer = setTimeout(() => {
      this.successTimer = undefined
      this.completeConnected()
    }, this.successDelayMs)
  }

  private completeConnected(): void {
    if (this.closed || !this.pendingLaunch || this.connected === undefined) return
    this.clearSuccessTimer()
    this.completeWithPrompt(this.connected.name, this.connected.toolCount)
  }

  private completeExistingConnected(): void {
    const existing = this.findSameUrlRow()
    if (existing === undefined) return
    const status = this.statusFor(existing.name)
    if (status?.status.state !== 'connected') return
    this.completeWithPrompt(existing.name, statusToolCount(status.status))
  }

  private completeWithPrompt(name: string, toolCount: number): void {
    if (this.closed || !this.pendingLaunch) return
    const prompt = buildMcpStarterPrompt(name, toolCount, this.env.getLocale())
    this.env.clearMcpFromUrl()
    try {
      const opened = this.env.openSession(prompt)
      if (opened !== undefined && opened !== null && typeof (opened as Promise<void>).then === 'function') {
        void (opened as Promise<void>).catch((error: unknown) => {
          console.warn('dsh-web mcp runner: session opener failed', error)
        })
      }
    } catch (error) {
      console.warn('dsh-web mcp runner: session opener failed', error)
    }
    this.closeInternal(false)
  }

  private cleanupNew(op: ActiveOperation): Promise<void> {
    if (!op.isNew || this.bridge === undefined) return Promise.resolve()
    if (op.cleanupPromise !== undefined) return op.cleanupPromise
    const bridge = this.bridge
    op.cleanupPromise = (async () => {
      if (!op.saved && op.saveDone !== undefined) await op.saveDone
      if (!op.saved) return
      op.cleanedUp = true
      if (this.serversSeq <= op.serversSeqAtSave) {
        await this.waitForServersSince(op.serversSeqAtSave, this.rowTimeoutMs)
      }
      const matched = this.serverRows.find(row => {
        const url = rowRawUrl(row)
        return (row.name === op.name || normalizeMcpNameKey(row.name) === normalizeMcpNameKey(op.name)) &&
          (url === undefined || normalizeMcpUrl(url) === normalizeMcpUrl(op.url))
      })
      const rowId = matched?.id ?? op.existingRow?.id ?? `mcp-server-${op.name}`
      try {
        await bridge.removeServer(rowId, this.revision)
      } catch (error) {
        console.warn('dsh-web mcp runner: failed to remove new server after failure', error)
      }
    })()
    return op.cleanupPromise
  }

  async cancel(): Promise<void> {
    if (this.closed || !this.pendingLaunch || this.cancelling) return
    this.cancelling = true
    const op = this.activeOp
    if (op !== undefined) {
      op.cancelled = true
      this.notifyUpdates()
    }
    this.clearConnectTimer()
    this.clearSuccessTimer()
    this.clearInitTimer()
    if (op !== undefined && !op.saved && op.saveDone !== undefined) {
      await op.saveDone
    }
    if (op?.oauthOpId !== undefined && op.oauthCancelled !== true && this.bridge !== undefined) {
      op.oauthCancelled = true
      try { await this.bridge.cancelOAuth(op.name, op.oauthOpId) } catch { /* ignore */ }
    }
    if (op !== undefined) await this.cleanupNew(op)
    this.closeInternal(true)
  }

  private closeInternal(clearUrl: boolean): void {
    if (this.closed) return
    this.closed = true
    if (this.pendingLaunch) {
      this.pendingLaunch = false
      this.env.onPendingChange?.(false)
    }
    this.clearInitTimer()
    this.clearConnectTimer()
    this.clearSuccessTimer()
    this.notifyUpdates()
    if (clearUrl) this.env.clearMcpFromUrl()
    try { this.modal?.close() } catch { /* ignore */ }
    this.modal = undefined
    this.disposeBridgeWatchers()
    try { this.hostBridgeUnsubscribe?.() } catch { /* ignore */ }
    try { this.localeUnsubscribe?.() } catch { /* ignore */ }
    try { this.openerUnsubscribe?.() } catch { /* ignore */ }
    this.hostBridgeUnsubscribe = undefined
    this.localeUnsubscribe = undefined
    this.openerUnsubscribe = undefined
  }

  private handleExistingPrimary(): void {
    const existing = this.findSameUrlRow()
    if (existing === undefined) return
    const view = this.viewState().existing
    if (view === undefined) return
    if (view.canEnable) void this.enableExisting()
    else if (view.isOAuth) void this.reauthorizeExisting()
    else void this.retryExisting()
  }

  private async enableExisting(): Promise<void> {
    const existing = this.findSameUrlRow()
    if (existing === undefined || this.bridge === undefined || this.closed) return
    const origin = this.specOrigin()
    if (origin !== undefined) this.clearSignalsForOrigin(origin)
    this.errorKind = undefined
    this.reconfigure = true
    this.phase = 'connecting'
    this.render()
    try {
      await this.bridge.setServerEnabled(existing.id, true, this.revision)
    } catch (error) {
      this.phase = 'form'
      this.errorKind = 'save-failed'
      this.errorDetail = errorMessage(error)
      this.render()
      return
    }
    if (this.closed) return
    if (rowIsOAuth(existing)) {
      this.form = {
        ...this.form,
        name: existing.name,
        auth: 'oauth',
        clientId: rowOAuthField(existing, 'clientId') || this.form.clientId,
        scope: rowOAuthField(existing, 'scope') || this.form.scope,
        showOAuthAdvanced: true,
      }
      const op = this.createExistingOperation(existing, 'oauth')
      this.activeOp = op
      this.phase = 'connecting'
      this.render()
      await this.runOAuthFlow(op)
      return
    }
    const tokenRef = extractTokenRef(existing)
    const op = this.createExistingOperation(existing, tokenRef !== undefined ? 'bearer' : 'none')
    this.activeOp = op
    this.phase = 'connecting'
    this.render()
    await this.waitAndFinishNonOAuth(op)
  }

  private createExistingOperation(existing: ConnectorServerRow, auth: McpLaunchAuth): ActiveOperation {
    const form: McpLaunchFormView = {
      ...this.form,
      name: existing.name,
      auth,
      token: '',
      clientId: rowOAuthField(existing, 'clientId'),
      scope: rowOAuthField(existing, 'scope'),
    }
    return {
      kind: auth === 'oauth' ? 'oauth' : 'non-oauth',
      name: existing.name,
      url: this.spec?.url ?? rowRawUrl(existing) ?? '',
      isNew: false,
      existingRow: existing,
      draft: this.createDraft(existing.name, form, existing),
      serversSeqAtSave: this.serversSeq,
      statusSeqAtSave: this.statusSeq,
      cancelled: false,
      saved: true,
      cleanedUp: false,
      failing: false,
      authUrlOpened: false,
      sawOAuthProgress: false,
    }
  }

  private async reauthorizeExisting(): Promise<void> {
    const existing = this.findSameUrlRow()
    if (existing === undefined || this.bridge === undefined || this.closed) return
    const origin = this.specOrigin()
    if (origin !== undefined) this.clearSignalsForOrigin(origin)
    this.errorKind = undefined
    this.oauthHighlight = false
    this.authUrl = undefined
    this.reconfigure = true
    this.form = {
      ...this.form,
      name: existing.name,
      auth: 'oauth',
      clientId: rowOAuthField(existing, 'clientId') || this.form.clientId,
      scope: rowOAuthField(existing, 'scope') || this.form.scope,
      showOAuthAdvanced: true,
    }
    const op = this.createExistingOperation(existing, 'oauth')
    this.activeOp = op
    this.phase = 'connecting'
    this.render()
    await this.runOAuthFlow(op)
  }

  private async retryExisting(): Promise<void> {
    const existing = this.findSameUrlRow()
    if (existing === undefined || this.bridge === undefined || this.closed) return
    const origin = this.specOrigin()
    if (origin !== undefined) this.clearSignalsForOrigin(origin)
    this.clearError()
    this.authUrl = undefined
    this.reconfigure = true
    this.phase = 'connecting'
    this.render()
    try {
      await this.bridge.restartServer(existing.name)
    } catch (error) {
      this.phase = 'form'
      this.errorKind = 'save-failed'
      this.errorDetail = errorMessage(error)
      this.render()
      return
    }
    if (this.closed) return
    const op = this.createExistingOperation(existing, rowIsOAuth(existing) ? 'oauth' : extractTokenRef(existing) !== undefined ? 'bearer' : 'none')
    this.activeOp = op
    if (rowIsOAuth(existing)) await this.runOAuthFlow(op)
    else await this.waitAndFinishNonOAuth(op)
  }

  /** Route one Worker notification frame; returns true when it affected the open launch card. */
  handleWorkerFrame(frame: unknown): boolean {
    if (frame === null || typeof frame !== 'object') return false
    const data = frame as Record<string, unknown>
    const type = data.t
    if (type === 'dsh-web:mcp-http-status') {
      if (this.spec === undefined) return false
      const origin = typeof data.origin === 'string' ? data.origin : ''
      const status = data.status
      const oauthChallenge = data.oauthChallenge === true
      if (origin !== this.specOrigin() || (status !== 401 && status !== 403 && status !== 404)) return false
      this.lastHttpStatusByOrigin.set(origin, { origin, status, oauthChallenge })
      return true
    }
    if (type === 'dsh-web:mcp-cors-blocked') {
      const origin = typeof data.origin === 'string' ? data.origin : ''
      if (origin === '') return false
      this.corsBlockedOrigins.add(origin)
      const op = this.activeOp
      if (op !== undefined && !op.failing && !op.cancelled) {
        if (op.kind === 'oauth') {
          const specOrigin = this.specOrigin()
          const isOtherConfiguredService = this.serverRows.some(row => {
            if (row.name === op.name) return false
            const url = rowRawUrl(row)
            if (url === undefined) return false
            try {
              return new URL(url).origin === origin && origin !== specOrigin
            } catch {
              return false
            }
          })
          if (isOtherConfiguredService) return false
          op.corsOrigin = origin
          void this.failOAuth(op, 'Browser CORS blocked')
          return true
        }
        if (this.specOrigin() !== origin) return false
        op.corsOrigin = origin
        void this.failConnect(op)
        return true
      }
      if (this.specOrigin() !== origin) return false
      if (!this.closed && this.pendingLaunch && this.phase !== 'locked' && this.phase !== 'connected') {
        this.corsOrigin = origin
        this.phase = 'cors'
        this.errorKind = undefined
        this.render()
      }
      return true
    }
    if (type === 'dsh-web:mcp-cors-cleared') {
      const origin = typeof data.origin === 'string' && data.origin !== '' ? data.origin : undefined
      if (origin === undefined) this.corsBlockedOrigins.clear()
      else this.corsBlockedOrigins.delete(origin)
      return origin === undefined || origin === this.specOrigin()
    }
    if (type === 'dsh-web:lock-conflict') {
      if (this.spec === undefined) return false
      this.locked = true
      this.clearInitTimer()
      this.clearConnectTimer()
      this.clearSuccessTimer()
      this.recomputePhase()
      this.render()
      return true
    }
    if (type === 'dsh-web:ephemeral-mode') {
      this.ephemeral = true
      this.render()
      return true
    }
    return false
  }
}

/** Convenience factory used by main.ts for the dynamic mcp-runner chunk. */
export function createMcpRunner(options: McpRunnerControllerOptions): McpRunnerController {
  return new McpRunnerController(options)
}

export { deriveMcpServerName }
