/**
 * Host shell bilingual copy and locale state: browser-preferred fallback
 * before dsh mounts, then authoritative sync from the dsh locale service.
 */

export type UiLocale = 'en' | 'zh'
export type LocalMountDiskAction = 'create-parent' | 'stat-file' | 'stat-parent' | 'stat-dir' | 'sync-disk'

export interface BrowserNavigatorLike {
  readonly languages?: readonly string[]
  readonly language?: string
}

export interface UiLocaleBridge {
  sync(activeLocale: string): void
}

export interface UiLocaleController {
  getLocale(): UiLocale
  sync(activeLocale: string): void
  subscribe(listener: (locale: UiLocale) => void): () => void
}

/** Normalize a locale tag to the two shell UI locales. */
export function normalizeUiLocale(tag: string | undefined): UiLocale {
  if (typeof tag !== 'string') return 'en'
  const normalized = tag.trim().toLowerCase()
  return normalized.startsWith('zh') ? 'zh' : 'en'
}

/** Detect the browser-preferred UI locale by ordered zh* / en* matching, else en. */
export function detectBrowserLocale(nav?: BrowserNavigatorLike): UiLocale {
  const source = nav ?? (typeof navigator !== 'undefined' ? navigator as unknown as BrowserNavigatorLike : undefined)
  if (source === undefined) return 'en'
  const languages = Array.isArray(source.languages) && source.languages.length > 0
    ? source.languages
    : (typeof source.language === 'string' && source.language !== '' ? [source.language] : [])
  for (const tag of languages) {
    if (typeof tag !== 'string') continue
    const normalized = tag.trim().toLowerCase()
    if (normalized.startsWith('zh')) return 'zh'
    if (normalized.startsWith('en')) return 'en'
  }
  return 'en'
}

/** Create the shell locale state: browser fallback until synced from dsh. */
export function createUiLocaleController(nav?: BrowserNavigatorLike): UiLocaleController {
  let current = detectBrowserLocale(nav)
  const listeners = new Set<(locale: UiLocale) => void>()
  return {
    getLocale(): UiLocale {
      return current
    },
    sync(activeLocale: string): void {
      const next = normalizeUiLocale(activeLocale)
      if (next === current) return
      current = next
      for (const listener of [...listeners]) listener(current)
    },
    subscribe(listener: (locale: UiLocale) => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function formatLockConflictBanner(locale: UiLocale): string {
  return locale === 'zh'
    ? '检测到另一个标签页正在运行 miuAgent，为防止本地数据冲突已暂停加载，请关闭其他标签页后刷新。'
    : 'Another tab is already running miuAgent. Loading is paused to prevent local data conflicts. Close the other tab and reload.'
}

export function formatEphemeralModeBanner(locale: UiLocale): string {
  return locale === 'zh'
    ? '当前浏览器环境不支持 OPFS（如无痕模式或锁定模式），已降级为临时内存运行，刷新后数据不会保留。'
    : 'Browser storage (OPFS) is unavailable in this window (e.g. private browsing or Lockdown Mode). Running in temporary memory; data will not persist after reload.'
}

export function formatQuotaExhaustedBanner(locale: UiLocale): string {
  return locale === 'zh'
    ? '免费额度已用完，请点击 Settings → Models 填入你自己的 DeepSeek API Key 继续使用。'
    : 'Daily free quota exhausted. Open Settings → Models and enter your own DeepSeek API key to continue.'
}

export function formatQuotaExhaustedEarlyAccessLabel(locale: UiLocale): string {
  return locale === 'zh' ? '预约多模型额度包 →' : 'Join early access for managed credits →'
}

export function formatMcpCorsBanner(origin: string, locale: UiLocale = detectBrowserLocale()): string {
  return locale === 'zh'
    ? `远程 MCP（${origin}）未开放浏览器 CORS，无法直连。请安装并启用 miuAgent 伴生扩展后刷新页面（支持 CORS 的 MCP 无需扩展）。`
    : `Remote MCP (${origin}) does not allow browser CORS. Install and enable the miuAgent Companion extension, then reload (CORS-enabled MCP servers need no extension).`
}

export function formatMcpCorsGuideLabel(locale: UiLocale): string {
  return locale === 'zh' ? '安装指南 →' : 'Setup guide →'
}

export function formatDismissNoticeLabel(locale: UiLocale): string {
  return locale === 'zh' ? '关闭提示' : 'Dismiss notice'
}

export function formatLocalMountUnmountedWarning(locale: UiLocale, root?: string): string {
  if (root === undefined || root === '') {
    return locale === 'zh'
      ? '本地目录未绑定本机硬盘。'
      : 'Local folder is not bound to your local disk.'
  }
  return locale === 'zh'
    ? `目录 ${root} 当前未绑定本机硬盘（刷新页面后会释放本地目录授权），本次写入仅保存在浏览器内存中；请点击侧边栏 Add workspace 重新选择原目录以恢复同步。`
    : `Directory ${root} is not bound to your local disk (local folder permission resets after reload). This write is kept only in browser memory; click Add workspace in the sidebar and re-select the folder to resume syncing.`
}

export function formatLocalMountRootReadError(locale: UiLocale, errorName: string, errorMessage: string): string {
  return locale === 'zh'
    ? `无法读取所选本地目录（${errorName}: ${errorMessage}）。请重新点击侧边栏 Add workspace 授权后重试。`
    : `Could not read the selected local folder (${errorName}: ${errorMessage}). Click Add workspace in the sidebar to grant access and try again.`
}

const DISK_ACTION_LABELS: Record<LocalMountDiskAction, { readonly en: string; readonly zh: string }> = {
  'create-parent': { en: 'create parent directory for', zh: '创建父目录' },
  'stat-file': { en: 'inspect', zh: '探测文件' },
  'stat-parent': { en: 'inspect parent directory for', zh: '探测父目录' },
  'stat-dir': { en: 'inspect directory', zh: '探测目录' },
  'sync-disk': { en: 'sync to disk', zh: '同步到磁盘' },
}

export function formatLocalMountDiskFailure(
  locale: UiLocale,
  relPath: string,
  action: LocalMountDiskAction,
  errorName: string,
  errorMessage: string,
): string {
  const labels = DISK_ACTION_LABELS[action]
  return locale === 'zh'
    ? `本地文件 ${relPath} ${labels.zh}失败（${errorName}: ${errorMessage}）。请重新点击侧边栏 Add workspace 授权后重试。`
    : `Failed to ${labels.en} local file ${relPath} (${errorName}: ${errorMessage}). Click Add workspace in the sidebar to grant access and try again.`
}

export function formatLocalMountStaleFile(locale: UiLocale, relPath: string): string {
  return locale === 'zh'
    ? `本地文件 ${relPath} 已被外部修改，已跳过覆盖并同步磁盘最新版本。`
    : `Local file ${relPath} was modified externally; skipped overwrite and synced the latest disk version.`
}

export function formatLocalMountUnsafeDirDelete(locale: UiLocale, relPath: string): string {
  return locale === 'zh'
    ? `本地目录 ${relPath} 包含外部修改或未挂载文件，已跳过删除并同步磁盘最新状态。`
    : `Local directory ${relPath} contains externally modified or unmounted files; skipped deletion and synced the latest disk state.`
}
