import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseTar } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/tar.ts'
import { VFS_INTEGRITY } from '../src/generated/vfs-integrity.ts'
import {
  createUiLocaleController, detectBrowserLocale, formatDismissNoticeLabel, formatEphemeralModeBanner,
  formatLocalMountDiskFailure, formatLocalMountRootReadError, formatLocalMountStaleFile,
  formatLocalMountUnmountedWarning, formatLocalMountUnsafeDirDelete, formatLockConflictBanner,
  formatMcpCorsBanner, formatMcpCorsGuideLabel, formatQuotaExhaustedBanner,
  formatQuotaExhaustedEarlyAccessLabel, normalizeUiLocale,
  type LocalMountDiskAction, type UiLocale,
} from '../src/web/i18n.ts'
import { buildEarlyAccessUrl, buildFeedbackUrl, FEEDBACK_FORM_BASE_URLS, isSafeFeedbackUrl } from '../src/shared/early-access.ts'

type Child = unknown
interface VNode {
  type: unknown
  props: Record<string, unknown>
  children: Child[]
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node !== null && typeof node === 'object') return textOf((node as VNode).children)
  return ''
}

function findAll(node: unknown, predicate: (node: VNode) => boolean): VNode[] {
  const out: VNode[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode
    if (typeof vnode.type === 'string' && predicate(vnode)) out.push(vnode)
    for (const child of vnode.children ?? []) visit(child)
  }
  visit(node)
  return out
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
}

function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  const lighter = Math.max(first, second)
  const darker = Math.min(first, second)
  return (lighter + 0.05) / (darker + 0.05)
}

function extractRootTokens(css: string): Record<string, string> {
  const start = css.indexOf(':root')
  if (start < 0) return {}
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  if (open < 0 || close < 0) return {}
  const tokens: Record<string, string> = {}
  for (const match of css.slice(open + 1, close).matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9A-Fa-f]{6})\b/gu)) {
    tokens[match[1]!] = match[2]!
  }
  return tokens
}

describe('host shell bilingual i18n', () => {
  it('normalizes UI locale tags and detects the first zh*/en* browser preference', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-TW', 'ZH-Hans', ' zh-HK ']) {
      expect(normalizeUiLocale(tag), tag).toBe('zh')
    }
    for (const tag of ['en', 'en-US', 'ja', 'fr', undefined, '']) {
      expect(normalizeUiLocale(tag), String(tag)).toBe('en')
    }
    expect(detectBrowserLocale({ languages: ['zh-CN', 'en-US'] })).toBe('zh')
    expect(detectBrowserLocale({ languages: ['en-US', 'zh-CN'] })).toBe('en')
    expect(detectBrowserLocale({ languages: ['ja-JP', 'zh-TW'] })).toBe('zh')
    expect(detectBrowserLocale({ languages: ['ja-JP', 'fr-FR'] })).toBe('en')
    expect(detectBrowserLocale({ languages: [], language: 'zh-CN' })).toBe('zh')
    expect(detectBrowserLocale({})).toBe('en')
    expect(detectBrowserLocale({ language: 'en-GB' })).toBe('en')
    expect(detectBrowserLocale({ languages: ['ja-JP'] })).toBe('en')
  })

  it('tracks browser fallback until dsh sync, only notifies real changes, and unsubscribes', () => {
    const nav = { languages: ['zh-CN', 'en-US'] }
    const controller = createUiLocaleController(nav)
    expect(controller.getLocale()).toBe('zh')
    const seen: UiLocale[] = []
    const unsubscribe = controller.subscribe(locale => { seen.push(locale) })

    // Chinese browser + Settings -> English must become authoritative English.
    controller.sync('en-US')
    expect(controller.getLocale()).toBe('en')
    expect(seen).toEqual(['en'])

    controller.sync('en')
    expect(seen).toEqual(['en'])

    controller.sync('zh-Hans')
    expect(controller.getLocale()).toBe('zh')
    expect(seen).toEqual(['en', 'zh'])

    unsubscribe()
    controller.sync('en')
    expect(controller.getLocale()).toBe('en')
    expect(seen).toEqual(['en', 'zh'])
  })

  it('formats every shell banner and local-mount notice in English and Chinese', () => {
    expect(formatLockConflictBanner('en')).toBe('Another tab is already running miuAgent. Loading is paused to prevent local data conflicts. Close the other tab and reload.')
    expect(formatLockConflictBanner('zh')).toBe('检测到另一个标签页正在运行 miuAgent，为防止本地数据冲突已暂停加载，请关闭其他标签页后刷新。')
    expect(formatEphemeralModeBanner('en')).toBe('Browser storage (OPFS) is unavailable in this window (e.g. private browsing or Lockdown Mode). Running in temporary memory; data will not persist after reload.')
    expect(formatEphemeralModeBanner('zh')).toBe('当前浏览器环境不支持 OPFS（如无痕模式或锁定模式），已降级为临时内存运行，刷新后数据不会保留。')
    expect(formatQuotaExhaustedBanner('en')).toBe('Daily free quota exhausted. Open Settings → Models and enter your own DeepSeek API key to continue.')
    expect(formatQuotaExhaustedBanner('zh')).toBe('免费额度已用完，请点击 Settings → Models 填入你自己的 DeepSeek API Key 继续使用。')
    expect(formatQuotaExhaustedEarlyAccessLabel('en')).toBe('Join early access for managed credits →')
    expect(formatQuotaExhaustedEarlyAccessLabel('zh')).toBe('预约多模型额度包 →')
    expect(buildEarlyAccessUrl('managed_credits', 'en')).toBe('https://tally.so/r/zEeaJg?interest=managed_credits')
    expect(buildEarlyAccessUrl('managed_credits', 'zh')).toBe('https://tally.so/r/M159dl?interest=managed_credits')
    expect(formatMcpCorsBanner('https://mcp.example', 'en')).toBe('Remote MCP (https://mcp.example) does not allow browser CORS. Install and enable the miuAgent Companion extension, then reload (CORS-enabled MCP servers need no extension).')
    expect(formatMcpCorsBanner('https://mcp.example', 'zh')).toBe('远程 MCP（https://mcp.example）未开放浏览器 CORS，无法直连。请安装并启用 miuAgent 伴生扩展后刷新页面（支持 CORS 的 MCP 无需扩展）。')
    expect(formatMcpCorsGuideLabel('en')).toBe('Setup guide →')
    expect(formatMcpCorsGuideLabel('zh')).toBe('安装指南 →')
    expect(formatDismissNoticeLabel('en')).toBe('Dismiss notice')
    expect(formatDismissNoticeLabel('zh')).toBe('关闭提示')

    expect(formatLocalMountUnmountedWarning('en', '/dsh/local/proj')).toBe('Directory /dsh/local/proj is not bound to your local disk (local folder permission resets after reload). This write is kept only in browser memory; click Add workspace in the sidebar and re-select the folder to resume syncing.')
    expect(formatLocalMountUnmountedWarning('zh', '/dsh/local/proj')).toBe('目录 /dsh/local/proj 当前未绑定本机硬盘（刷新页面后会释放本地目录授权），本次写入仅保存在浏览器内存中；请点击侧边栏 Add workspace 重新选择原目录以恢复同步。')
    expect(formatLocalMountUnmountedWarning('en')).toBe('Local folder is not bound to your local disk.')
    expect(formatLocalMountUnmountedWarning('zh')).toBe('本地目录未绑定本机硬盘。')
    expect(formatLocalMountRootReadError('en', 'NotAllowedError', 'denied')).toBe('Could not read the selected local folder (NotAllowedError: denied). Click Add workspace in the sidebar to grant access and try again.')
    expect(formatLocalMountRootReadError('zh', 'NotAllowedError', 'denied')).toBe('无法读取所选本地目录（NotAllowedError: denied）。请重新点击侧边栏 Add workspace 授权后重试。')
    expect(formatLocalMountStaleFile('en', 'readme.txt')).toBe('Local file readme.txt was modified externally; skipped overwrite and synced the latest disk version.')
    expect(formatLocalMountStaleFile('zh', 'readme.txt')).toBe('本地文件 readme.txt 已被外部修改，已跳过覆盖并同步磁盘最新版本。')
    expect(formatLocalMountUnsafeDirDelete('en', 'sub')).toBe('Local directory sub contains externally modified or unmounted files; skipped deletion and synced the latest disk state.')
    expect(formatLocalMountUnsafeDirDelete('zh', 'sub')).toBe('本地目录 sub 包含外部修改或未挂载文件，已跳过删除并同步磁盘最新状态。')

    const actions: Record<LocalMountDiskAction, { en: string; zh: string }> = {
      'create-parent': { en: 'create parent directory for', zh: '创建父目录' },
      'stat-file': { en: 'inspect', zh: '探测文件' },
      'stat-parent': { en: 'inspect parent directory for', zh: '探测父目录' },
      'stat-dir': { en: 'inspect directory', zh: '探测目录' },
      'sync-disk': { en: 'sync to disk', zh: '同步到磁盘' },
    }
    for (const [action, wording] of Object.entries(actions) as Array<[LocalMountDiskAction, { en: string; zh: string }]>) {
      expect(formatLocalMountDiskFailure('en', 'sub/a.txt', action, 'NotAllowedError', 'denied'))
        .toBe(`Failed to ${wording.en} local file sub/a.txt (NotAllowedError: denied). Click Add workspace in the sidebar to grant access and try again.`)
      expect(formatLocalMountDiskFailure('zh', 'sub/a.txt', action, 'NotAllowedError', 'denied'))
        .toBe(`本地文件 sub/a.txt ${wording.zh}失败（NotAllowedError: denied）。请重新点击侧边栏 Add workspace 授权后重试。`)
    }
  })
})

describe('feedback and early-access URL helpers', () => {
  it('builds locale-specific official feedback URLs and rejects unsafe or unsupported values', () => {
    expect(FEEDBACK_FORM_BASE_URLS).toEqual({
      en: 'https://tally.so/r/kb55Wo',
      zh: 'https://tally.so/r/LDXXYl',
    })
    expect(buildFeedbackUrl('sidebar_menu', 'en')).toBe('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
    expect(buildFeedbackUrl('sidebar_menu', 'zh')).toBe('https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh')
    expect(buildFeedbackUrl('sidebar_menu')).toBe('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
    expect(buildFeedbackUrl('other' as 'sidebar_menu', 'en')).toBe('')
    expect(buildFeedbackUrl('sidebar_menu', 'fr' as 'en')).toBe('')
    for (const url of [
      'https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en',
      'https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh',
    ]) {
      expect(isSafeFeedbackUrl(url), url).toBe(true)
    }
    for (const url of [
      '',
      'http://tally.so/r/kb55Wo?source=sidebar_menu',
      'javascript:alert(1)',
      'data:text/html,hi',
      'https://evil.example/r/kb55Wo',
      'https://tally.so.evil.example/r/kb55Wo',
      'https://user:pass@tally.so/r/kb55Wo',
      'https://tally.so/r/other',
      'https://tally.so/r/kb55Wo#frag',
      'not a url',
      42,
      `https://tally.so/r/kb55Wo?source=${'a'.repeat(600)}`,
    ]) {
      expect(isSafeFeedbackUrl(url), String(url)).toBe(false)
    }
  })
})

describe('miuagent-branding local client plugin', () => {
  it('registers the Warm Editorial Paper tokens, 5 public slots, brand DOM and style cleanup', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'package.json'), 'utf8')) as { dsh?: { client?: { inject?: string[] } } }
    expect(manifest.dsh?.client?.inject).toContain('@deepseek-ai/dsh-client-locale')
    expect(manifest.dsh?.client?.inject).toContain('@deepseek-ai/dsh-client-ui-workspace')
    const source = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    expect(source).not.toMatch(/^\s*(?:import|export)\s/mu)
    const pluginIndexSource = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'index.js'), 'utf8')
    for (const forbidden of ['tally.so', 'kb55Wo', 'LDXXYl', 'zEeaJg', 'M159dl', 'feedbackUi']) {
      expect(source, `client.js must not contain ${forbidden}`).not.toContain(forbidden)
      expect(pluginIndexSource, `index.js must not contain ${forbidden}`).not.toContain(forbidden)
    }

    let registration: { id?: string; factory?: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
    const styles: Array<{
      attributes: Record<string, string>
      textContent: string
      removed: boolean
      setAttribute(name: string, value: string): void
      getAttribute(name: string): string | undefined
      remove(): void
    }> = []
    const parentChildren: unknown[] = []
    const windowMock: {
      __ModuleLoader__: { load(entry: typeof registration): void }
      __DSH_LOCAL_BACKUP__?: {
        isEphemeral(): boolean
        exportBackup(): Promise<{ filename: string; byteLength: number }>
        importBackup(file: File): Promise<{ fileCount: number; dirCount: number }>
      }
      __DSH_UI_LOCALE__?: { sync(activeLocale: string): void }
      localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void }
    } = { __ModuleLoader__: { load(entry: typeof registration) { registration = entry } } }
    const rootElement = { inert: false }
    const documentMock = {
      body: { tagName: 'BODY' },
      head: {
        appendChild(node: (typeof styles)[number]) {
          parentChildren.push(node)
          return node
        },
      },
      getElementById(id: string) {
        return id === 'root' ? rootElement : null
      },
      createElement(tag: string) {
        const node = {
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          textContent: '',
          removed: false,
          setAttribute(name: string, value: string) { node.attributes[name] = value },
          getAttribute(name: string) { return node.attributes[name] },
          remove() { node.removed = true },
        }
        if (tag === 'style') styles.push(node)
        return node
      },
    }
    new Function('window', 'document', source)(windowMock, documentMock)
    expect(registration?.id).toBe('miuagent-branding')
    expect(typeof registration?.factory).toBe('function')

    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: Child[]): VNode => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    })
    const reactEffectCleanups: Array<() => void | (() => void)> = []
    const React = {
      createElement,
      Fragment: 'Fragment',
      useState(initial: unknown) {
        return [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]
      },
      useRef(initial: unknown) {
        return { current: initial }
      },
      useEffect(effect: () => void | (() => void)) {
        const cleanup = effect()
        if (typeof cleanup === 'function') reactEffectCleanups.push(cleanup)
      },
    }
    const plugin = registration!.factory!((id: string) => {
      if (id === 'react') return React
      throw new Error(`unexpected require: ${id}`)
    })
    expect(plugin.inject).toEqual(['slots', 'theme', 'locale'])

    const overrideCalls: Array<{ source: string; tokens: Record<string, { light: string; dark: string }> }> = []
    const localeCalls: Array<{ namespace: string; dictionaries: Record<string, Record<string, string>> }> = []
    const effects: Array<() => void> = []
    const syncedLocales: string[] = []
    const localeListeners = new Set<() => void>()
    let activeLocale = 'en'
    windowMock.__DSH_UI_LOCALE__ = { sync: value => { syncedLocales.push(value) } }
    const slots = new Map<string, { options: Record<string, unknown>; component: (props: Record<string, unknown>) => unknown }>()
    const ctx = {
      theme: {
        overrideTokens(source: string, tokens: Record<string, { light: string; dark: string }>) {
          overrideCalls.push({ source, tokens })
          return () => {}
        },
      },
      locale: {
        register(namespace: string, dictionaries: Record<string, Record<string, string>>) {
          localeCalls.push({ namespace, dictionaries })
          return () => {}
        },
        getLocale() { return { active: activeLocale } },
        getSnapshot() { return { active: activeLocale } },
        subscribe(listener: () => void) {
          localeListeners.add(listener)
          return () => { localeListeners.delete(listener) }
        },
      },
      effect(callback: () => void | (() => void)) {
        const cleanup = callback()
        if (typeof cleanup === 'function') effects.push(cleanup)
        return () => { cleanup?.() }
      },
      slots: {
        inject(_name: string, callback: () => unknown) { return callback() },
        register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) {
          slots.set(String(options.name), { options, component })
          return () => {}
        },
      },
    }
    plugin.apply(ctx)
    expect(syncedLocales).toEqual(['en'])
    expect(localeListeners.size).toBe(1)
    activeLocale = 'zh'
    for (const listener of [...localeListeners]) listener()
    expect(syncedLocales).toEqual(['en', 'zh'])

    expect(overrideCalls).toHaveLength(1)
    const { source: overrideSource, tokens } = overrideCalls[0]!
    expect(overrideSource).toBe('miuagent-branding')
    expect(localeCalls).toHaveLength(1)
    expect(localeCalls[0]?.namespace).toBe('miuagent.branding')
    const enDictionary = localeCalls[0]!.dictionaries.en
    const zhDictionary = localeCalls[0]!.dictionaries.zh
    expect(enDictionary.heroHeadline).toBe('Your workspace, right in the browser.')
    expect(zhDictionary.heroHeadline).toBe('就在浏览器里的本地工作台')
    expect(enDictionary['backup.title']).toBe('Local backup')
    expect(zhDictionary['backup.title']).toBe('本地备份')
    expect(enDictionary['backup.export']).toBe('Export backup')
    expect(enDictionary['backup.import']).toBe('Import backup')
    expect(enDictionary['backup.importConfirm']).toContain('overwrite all current sessions')
    expect(zhDictionary['backup.importConfirm']).toContain('覆盖当前全部会话')
    expect(enDictionary['backup.description']).toContain('/dsh/local')
    expect(zhDictionary['backup.description']).toContain('/dsh/local')
    expect(enDictionary['footer.tagline']).toBe('Local-first in your browser')
    expect(enDictionary['footer.about']).toBe('About')
    expect(enDictionary['footer.extension']).toBe('Companion Extension')
    expect(zhDictionary['footer.tagline']).toBe('浏览器本地运行')
    expect(zhDictionary['footer.about']).toBe('关于')
    expect(zhDictionary['footer.extension']).toBe('伴生扩展')
    expect(enDictionary['launcher.menu']).toBe('More menu')
    expect(enDictionary['launcher.more']).toBe('More')
    expect(enDictionary['launcher.settings']).toBe('Settings')
    expect(enDictionary['launcher.feedback']).toBe('Feedback')
    expect(zhDictionary['launcher.menu']).toBe('更多菜单')
    expect(zhDictionary['launcher.more']).toBe('更多')
    expect(zhDictionary['launcher.settings']).toBe('设置')
    expect(zhDictionary['launcher.feedback']).toBe('意见反馈')
    expect(enDictionary['welcome.title']).toBe('Welcome to miuAgent')
    expect(zhDictionary['welcome.title']).toBe('欢迎使用 miuAgent')
    expect(enDictionary['welcome.subtitle']).toBe('Your local-first AI workspace running directly in the browser — no account required.')
    expect(zhDictionary['welcome.subtitle']).toBe('无需注册登录，直接在浏览器本地运行的 AI 工作台。')
    expect(enDictionary['welcome.continue']).toBe('Continue')
    expect(zhDictionary['welcome.continue']).toBe('开始使用')
    expect(enDictionary.aboutHref).toBe('/')
    expect(enDictionary.extensionHref).toBe('/#extension')
    expect(zhDictionary.aboutHref).toBe('/zh')
    expect(zhDictionary.extensionHref).toBe('/zh#extension')
    expect(JSON.stringify(enDictionary)).not.toContain('DeepSeek Harness 0.2')
    expect(JSON.stringify(zhDictionary)).not.toContain('DeepSeek Harness 0.2')
    for (const [name, entry] of Object.entries(tokens)) {
      expect(name).toMatch(/^--(?:dsw|dsh|miu)-/u)
      expect(Object.keys(entry).sort()).toEqual(['dark', 'light'])
      expect(typeof entry.light).toBe('string')
      expect(typeof entry.dark).toBe('string')
      expect(entry.light.length).toBeGreaterThan(0)
      expect(entry.dark.length).toBeGreaterThan(0)
    }
    expect(tokens['--dsw-alias-bg-base']).toEqual({ light: '#FAF8F4', dark: '#151311' })
    expect(tokens['--dsw-alias-brand-primary']).toEqual({ light: '#C4532A', dark: '#E89B73' })
    expect(tokens['--dsw-alias-label-primary-foreground']).toEqual({ light: '#FFFFFF', dark: '#151311' })
    expect(tokens['--dsw-alias-brand-primary-new-colorprimary-new-color']).toEqual({ light: '#C4532A', dark: '#E89B73' })
    expect(tokens['--miu-primary']).toEqual({ light: '#C4532A', dark: '#E89B73' })
    expect(tokens['--dsh-font-family-text-default']?.light).toContain("'Inter'")
    expect(tokens['--dsh-font-family-text-default']?.dark).toContain("'Inter'")
    expect(tokens['--dsw-font-family-brand']?.light).toContain("'Microsoft YaHei'")
    expect(tokens['--dsw-font-family-brand']?.dark).toContain("'Microsoft YaHei'")
    expect(tokens['--dsw-font-family-brand']?.light).not.toMatch(/SimSun/u)
    for (const required of [
      '--dsw-alias-brand-text', '--dsw-alias-button-primary-fill', '--dsw-alias-button-primary-hover',
      '--dsw-alias-button-primary-dimmed', '--dsw-alias-button-info-fill', '--dsw-alias-button-info-hover',
      '--dsw-alias-label-primary', '--dsw-alias-label-primary-bluish', '--dsw-alias-label-primary-dimmed',
      '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary', '--dsw-alias-label-caption',
      '--dsw-alias-link', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3',
      '--dsw-alias-bg-overlay', '--dsw-alias-bg-module-platform', '--dsw-alias-bg-multi-select',
      '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-border-l3', '--dsw-alias-border-l4',
      '--dsw-alias-settings-card-fill', '--dsw-alias-settings-card-stroke',
      '--dsw-alias-button-elevated-fill', '--dsw-alias-button-floating-fill', '--dsw-alias-button-floating-hover',
      '--dsw-alias-button-ghost-active-fill', '--dsw-alias-button-ghost-active-hover', '--dsw-alias-button-ghost-active-border',
      '--dsw-alias-interactive-bg-active', '--dsw-alias-interactive-bg-hover', '--dsw-alias-interactive-bg-hover-solid',
      '--dsw-alias-interactive-bg-hover-accent', '--dsw-alias-interactive-bg-hover-danger',
      '--dsw-alias-state-business-primary', '--dsw-alias-state-business-tertiary',
      '--dsw-alias-state-success-primary', '--dsw-alias-state-success-secondary', '--dsw-alias-state-success-tertiary',
      '--dsw-alias-state-error-primary', '--dsw-alias-state-error-secondary',
      '--dsw-alias-state-warn-label', '--dsw-alias-state-warn-primary', '--dsw-alias-state-warn-secondary',
      '--dsw-alias-state-warn-tertiary', '--dsw-specific-sidebar-fill',
      '--dsw-specific-sidebar-nav-item-active', '--dsw-specific-sidebar-nav-item-active-accent',
      '--dsw-specific-input-major', '--dsw-specific-bubble', '--dsw-specific-bubble-highlight',
      '--dsw-specific-selector', '--dsw-alias-markdown-code-block', '--dsw-alias-markdown-code-block-banner',
      '--dsw-alias-markdown-inline-code', '--dsw-alias-markdown-tag', '--dsw-alias-menu-icon',
      '--dsw-alias-menu-group-header-fill', '--dsw-menu-surface-fill', '--dsw-specific-menu',
      '--dsw-focus-ring-color', '--dsw-font-family-brand', '--dsh-font-family-text-default',
      '--miu-primary-hover', '--miu-primary-tint', '--miu-on-primary', '--miu-background', '--miu-sidebar',
      '--miu-surface', '--miu-elevated', '--miu-text', '--miu-text-secondary', '--miu-text-muted',
      '--miu-border', '--miu-success', '--miu-success-bg', '--miu-warning', '--miu-warning-bg',
      '--miu-error', '--miu-error-bg',
    ]) {
      expect(tokens[required], required).toBeDefined()
    }

    expect([...slots.keys()].sort()).toEqual([
      'conversation.hero.brand.mark', 'conversation.hero.frame', 'settings.general.group.data.item',
      'settings.launcher', 'settings.onboarding', 'sidebar.brand.mark', 'sidebar.brand.name',
    ])
    expect(slots.get('settings.launcher')?.options).toMatchObject({
      id: 'miuagent-launcher',
      locale: 'miuagent.branding',
    })
    const mark = slots.get('sidebar.brand.mark')!.component({ size: 20 })
    expect(findAll(mark, node => node.props['data-miuagent-brand'] === 'mark')).toHaveLength(1)
    const path = findAll(mark, node => node.type === 'path')[0]
    const sealPath = 'M9.5 3 H22.5 A6.5 6.5 0 0 1 29 9.5 V22.5 A6.5 6.5 0 0 1 22.5 29 H9.5 A6.5 6.5 0 0 1 3 22.5 V9.5 A6.5 6.5 0 0 1 9.5 3 Z M8.8 11.2 L15 8.8 L15 20.8 L8.8 23.2 Z M17 8.8 L23.2 11.2 L23.2 23.2 L17 20.8 Z'
    expect(path?.props.d).toBe(sealPath)
    expect(path?.props.fill).toBe('currentColor')
    expect(path?.props.fillRule).toBe('evenodd')
    expect(path?.props.stroke).toBeUndefined()
    expect(findAll(mark, node => node.type === 'svg')[0]?.props.width).toBe(20)
    const wordmark = slots.get('sidebar.brand.name')!.component({})
    expect(textOf(wordmark)).toBe('miuAgent')
    expect(findAll(wordmark, node => node.props['data-miuagent-brand'] === 'wordmark')).toHaveLength(1)
    expect(slots.get('conversation.hero.brand.mark')?.options.locale).toBe('miuagent.branding')
    const heroMark = slots.get('conversation.hero.brand.mark')!.component({})
    const heroLockup = findAll(heroMark, node => node.props['data-miuagent-brand'] === 'hero-mark')
    expect(heroLockup).toHaveLength(1)
    expect(heroLockup[0]?.type).toBe('span')
    expect(heroLockup[0]?.props.className).toBe('miu-hero-lockup')
    expect(findAll(heroMark, node => node.type === 'svg')[0]?.props.width).toBe(30)
    expect(findAll(heroMark, node => node.props['data-miuagent-brand'] === 'hero-icon')).toHaveLength(1)
    const heroHeadline = findAll(heroMark, node => node.props['data-miuagent-brand'] === 'hero-headline')
    expect(heroHeadline).toHaveLength(1)
    expect(heroHeadline[0]?.props.className).toBe('miu-hero-headline')
    expect(textOf(heroHeadline[0])).toBe('Your workspace, right in the browser.')
    const zhHeroMark = slots.get('conversation.hero.brand.mark')!.component({
      t: (key: string) => key === 'heroHeadline' ? '就在浏览器里的本地工作台' : key,
    })
    expect(textOf(findAll(zhHeroMark, node => node.props['data-miuagent-brand'] === 'hero-headline')[0])).toBe('就在浏览器里的本地工作台')

    expect(slots.get('conversation.hero.frame')?.options.locale).toBe('miuagent.branding')
    const frame = slots.get('conversation.hero.frame')!.component
    const heroTree = frame({ hero: true, children: 'HERO-CHILD' }) as VNode
    const heroText = textOf(heroTree)
    expect(heroText).toContain('miuAgent · Local-first in your browser ·')
    expect(heroText).toContain('About')
    expect(heroText).toContain('Companion Extension')
    const links = findAll(heroTree, node => node.type === 'a')
    expect(links.map(link => link.props.href)).toEqual(['/', '/#extension'])
    expect(links.map(link => textOf(link))).toEqual(['About', 'Companion Extension'])
    expect(links.every(link => link.props.target === '_blank' && link.props.rel === 'noopener noreferrer')).toBe(true)
    expect(findAll(heroTree, node => node.props['data-miuagent-brand'] === 'hero-footer')).toHaveLength(1)
    expect(findAll(heroTree, node => node.props.className === 'miu-hero-glow')).toHaveLength(1)
    expect(heroTree.type).toBe('div')
    expect(heroTree.props.className).toBe('miu-hero-frame')
    expect(heroTree.props['data-miuagent-brand']).toBe('hero-frame')

    // Leaving the hero must keep the exact same top-level div and fixed child slots
    // so React never unmounts/remounts scrollBody + composer on the first message.
    const nonHeroTree = frame({ hero: false, children: 'PLAIN-CHILD' }) as VNode
    expect(nonHeroTree.type).toBe('div')
    expect(nonHeroTree.type).toBe(heroTree.type)
    expect(nonHeroTree.props.className).toBe('miu-hero-frame')
    expect(nonHeroTree.props['data-miuagent-brand']).toBe('hero-frame')
    expect(nonHeroTree.children).toHaveLength(3)
    expect(nonHeroTree.children[1]).toBe('PLAIN-CHILD')
    expect(findAll(nonHeroTree, node => node.props['data-miuagent-brand'] === 'hero-footer')).toHaveLength(0)
    expect(findAll(nonHeroTree, node => node.props.className === 'miu-hero-glow')).toHaveLength(0)
    expect(textOf(nonHeroTree)).toBe('PLAIN-CHILD')
    expect(textOf(nonHeroTree)).not.toContain('/about')

    const zhHeroTree = frame({
      hero: true,
      children: 'ZH-HERO-CHILD',
      t: (key: string) => zhDictionary[key] ?? key,
    }) as VNode
    const zhHeroText = textOf(zhHeroTree)
    expect(zhHeroText).toContain('miuAgent · 浏览器本地运行 · ')
    expect(zhHeroText).toContain('关于')
    expect(zhHeroText).toContain('伴生扩展')
    const zhLinks = findAll(zhHeroTree, node => node.type === 'a')
    expect(zhLinks.map(link => textOf(link))).toEqual(['关于', '伴生扩展'])
    expect(zhLinks.map(link => link.props.href)).toEqual(['/zh', '/zh#extension'])
    const missingKeyHero = frame({
      hero: true,
      children: 'MISS',
      t: (key: string) => key,
    }) as VNode
    expect(textOf(missingKeyHero)).toContain('miuAgent · Local-first in your browser · ')

    const backupSlot = slots.get('settings.general.group.data.item')!
    expect(backupSlot.options).toMatchObject({
      id: 'miuagent-local-backup',
      order: 10,
      locale: 'miuagent.branding',
    })
    windowMock.__DSH_LOCAL_BACKUP__ = {
      isEphemeral: () => false,
      exportBackup: async () => ({ filename: 'miuagent-backup-20260102-030405.tar.gz', byteLength: 1 }),
      importBackup: async () => ({ fileCount: 1, dirCount: 1 }),
    }
    const backupRow = backupSlot.component({ t: (key: string) => enDictionary[key] ?? key })
    expect(findAll(backupRow, node => node.props.className === 'miu-backup-row')).toHaveLength(1)
    const backupText = textOf(backupRow)
    expect(backupText).toContain('Local backup')
    expect(backupText).toContain('Export or restore all sessions, workspaces, and settings')
    expect(backupText).toContain('API keys, MCP secrets, and mounted /dsh/local folders are not included')
    const backupButtons = findAll(backupRow, node => node.type === 'button')
    expect(backupButtons.map(button => textOf(button))).toEqual(['Export backup', 'Import backup'])
    expect(backupButtons.every(button => button.props.type === 'button' && button.props.disabled !== true)).toBe(true)
    const fileInput = findAll(backupRow, node => node.type === 'input')[0]
    expect(fileInput?.props.type).toBe('file')
    expect(String(fileInput?.props.accept)).toContain('.tar.gz')
    expect((fileInput?.props.style as { display?: string } | undefined)?.display).toBe('none')

    const zhBackupRow = backupSlot.component({ t: (key: string) => zhDictionary[key] ?? key })
    const zhBackupText = textOf(zhBackupRow)
    expect(zhBackupText).toContain('本地备份')
    expect(zhBackupText).toContain('导出备份')
    expect(zhBackupText).toContain('导入备份')
    expect(findAll(zhBackupRow, node => node.type === 'button').map(button => textOf(button)))
      .toEqual(['导出备份', '导入备份'])

    windowMock.__DSH_LOCAL_BACKUP__ = {
      isEphemeral: () => true,
      exportBackup: async () => ({ filename: 'miuagent-backup-20260102-030405.tar.gz', byteLength: 1 }),
      importBackup: async () => ({ fileCount: 1, dirCount: 1 }),
    }
    const ephemeralRow = backupSlot.component({ t: (key: string) => enDictionary[key] ?? key })
    const ephemeralButtons = findAll(ephemeralRow, node => node.type === 'button')
    expect(ephemeralButtons[0]?.props.disabled).toBe(false)
    expect(ephemeralButtons[1]?.props.disabled).toBe(true)
    expect(textOf(ephemeralRow)).toContain('Restore is unavailable in private/ephemeral mode.')

    const welcomeSlot = slots.get('settings.onboarding')!
    expect(welcomeSlot.options).toMatchObject({
      id: 'miuagent-welcome',
      order: -110,
      locale: 'miuagent.branding',
    })
    const storageValues = new Map<string, string>()
    windowMock.localStorage = {
      getItem: key => storageValues.get(key) ?? null,
      setItem: (key, value) => { storageValues.set(key, value) },
    }
    rootElement.inert = false
    const welcomeCompletions: string[] = []
    const welcomeTree = welcomeSlot.component({
      t: (key: string) => enDictionary[key] ?? key,
      complete: () => { welcomeCompletions.push('en') },
    })
    expect(findAll(welcomeTree, node => node.props['data-miuagent-welcome'] === 'dialog')).toHaveLength(1)
    const welcomeText = textOf(welcomeTree)
    expect(welcomeText).toContain('Welcome to miuAgent')
    expect(welcomeText).toContain('Your local-first AI workspace running directly in the browser — no account required.')
    expect(welcomeText).toContain('Settings → Models')
    expect(welcomeText).toContain('Plugins → Connectors')
    expect(welcomeText).toContain('Local backup')
    expect(welcomeText).not.toContain('DeepSeek Harness 0.2')
    expect(rootElement.inert).toBe(true)

    const zhWelcomeTree = welcomeSlot.component({
      t: (key: string) => zhDictionary[key] ?? key,
      complete: () => { welcomeCompletions.push('zh') },
    })
    const zhWelcomeText = textOf(zhWelcomeTree)
    expect(zhWelcomeText).toContain('欢迎使用 miuAgent')
    expect(zhWelcomeText).toContain('无需注册登录，直接在浏览器本地运行的 AI 工作台。')
    expect(zhWelcomeText).toContain('开始使用')
    expect(zhWelcomeText).not.toContain('DeepSeek Harness 0.2')
    expect(findAll(welcomeTree, node => node.type === 'a')[0]?.props.href).toBe('/')
    expect(findAll(zhWelcomeTree, node => node.type === 'a')[0]?.props.href).toBe('/zh')

    const welcomeContinue = findAll(welcomeTree, node => node.props['data-miuagent-welcome'] === 'continue')
    expect(welcomeContinue).toHaveLength(1)
    expect(welcomeContinue[0]?.type).toBe('button')
    expect(textOf(welcomeContinue[0])).toBe('Continue')
    ;(welcomeContinue[0]?.props.onClick as (() => void))()
    expect(storageValues.get('miuagent.welcomeVersion')).toBe('2026-12-25.1')
    expect(welcomeCompletions).toEqual(['en'])
    expect(rootElement.inert).toBe(false)

    const acknowledgedWelcome = welcomeSlot.component({
      t: (key: string) => enDictionary[key] ?? key,
      complete: () => { welcomeCompletions.push('ack') },
    })
    expect(acknowledgedWelcome).toBeNull()
    expect(welcomeCompletions).toEqual(['en', 'ack'])
    expect(rootElement.inert).toBe(false)

    expect(styles).toHaveLength(1)
    expect(styles[0]?.getAttribute('data-plugin')).toBe('miuagent-branding')
    expect(styles[0]?.textContent).toContain('@font-face')
    expect(styles[0]?.textContent).toContain('/fonts/newsreader-latin-500-v1.woff2')
    expect(styles[0]?.textContent).toContain('/fonts/inter-latin-wght-v1.woff2')
    expect(styles[0]?.textContent).toContain('font-weight:100 900')
    expect(styles[0]?.textContent).toContain('.miu-brand-wordmark')
    expect(styles[0]?.textContent).toContain('.miu-hero-frame{display:contents;}')
    expect(styles[0]?.textContent).toContain('.miu-hero-lockup{display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:11px;max-width:100%;}')
    expect(styles[0]?.textContent).toContain('.miu-hero-headline{')
    expect(styles[0]?.textContent).toContain('[data-conversation-content] span:has([data-miuagent-brand="hero-mark"]){flex:0 1 auto;max-width:100%;min-width:0;}')
    expect(styles[0]?.textContent).toContain('[data-conversation-content] span:has([data-miuagent-brand="hero-mark"]) + span{display:none;}')
    expect(styles[0]?.textContent).toContain('.miu-hero-glow')
    expect(styles[0]?.textContent).toContain('prefers-reduced-motion: reduce')
    expect(styles[0]?.textContent).toContain('.miu-backup-row{')
    expect(styles[0]?.textContent).toContain('.miu-launcher-trigger{')
    expect(styles[0]?.textContent).toContain('.miu-launcher-trigger[data-collapsed="true"]')
    expect(styles[0]?.textContent).toContain('.miu-launcher-menu{')
    expect(styles[0]?.textContent).toContain('.miu-launcher-item:focus-visible')
    expect(styles[0]?.textContent).toContain('.miu-backup-button{')
    expect(styles[0]?.textContent).toContain('.miu-backup-button:focus-visible')
    expect(styles[0]?.textContent).not.toMatch(/\.miu-backup-row\{[^}]*border-bottom/u)
    expect(styles[0]?.textContent).toContain('@supports not (top: anchor(bottom))')
    expect(styles[0]?.textContent).toContain('body > [data-menu-material="translucent"][role="menu"], body > [data-menu-material="translucent"][data-menu-popup]')
    expect(styles[0]?.textContent).toContain('top:auto;bottom:16px;left:12px;right:12px;margin-inline:auto;max-width:min(360px,calc(100vw - 24px));')
    expect(styles[0]?.textContent).toContain('max-height: calc(100dvh - 32px)')
    expect(styles[0]?.textContent).toContain('flex-direction: column')
    expect(styles[0]?.textContent).toContain('flex: 1 1 auto; min-height: 0; overflow-y: auto;')
    expect(styles[0]?.textContent).toContain('flex: none')
    expect(styles[0]?.textContent).toMatch(/\.miu-welcome-continue\{[^}]*color:var\(--miu-on-primary\);/u)
    const cssText = styles[0]?.textContent ?? ''
    for (const match of cssText.matchAll(/var\((--[a-z0-9-]+)\)/gu)) {
      const cssVar = match[1]!
      expect(tokens[cssVar], `undefined CSS token ${cssVar}`).toBeDefined()
    }
    for (const cleanup of effects) cleanup()
    for (const cleanup of reactEffectCleanups) cleanup?.()
    expect(styles[0]?.removed).toBe(true)
    expect(localeListeners.size).toBe(0)
  })
  it('keeps the welcome modal acknowledged for the session when localStorage throws and portals when available', () => {
    const source = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    let registration: { factory?: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
    const rootElement = { inert: false }
    const body = { tagName: 'BODY' }
    const portalCalls: Array<{ node: unknown; container: unknown }> = []
    const windowMock = {
      __ModuleLoader__: { load(entry: typeof registration) { registration = entry } },
      localStorage: {
        getItem(): string | null { throw new Error('storage blocked') },
        setItem(): void { throw new Error('storage blocked') },
      },
    }
    const documentMock = {
      body,
      head: { appendChild() {} },
      getElementById(id: string) { return id === 'root' ? rootElement : null },
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          textContent: '',
          setAttribute(name: string, value: string) { this.attributes[name] = value },
          getAttribute(name: string) { return this.attributes[name] },
          remove() {},
        }
      },
    }
    new Function('window', 'document', source)(windowMock, documentMock)
    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: Child[]): VNode => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    })
    const React = {
      createElement,
      Fragment: 'Fragment',
      useState(initial: unknown) {
        return [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]
      },
      useRef(initial: unknown) { return { current: initial } },
      useEffect(effect: () => void | (() => void)) { effect() },
    }
    const ReactDOM = {
      createPortal(node: unknown, container: unknown) {
        portalCalls.push({ node, container })
        return node
      },
    }
    const plugin = registration!.factory!((id: string) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      throw new Error(`unexpected require: ${id}`)
    })
    const slots = new Map<string, { component: (props: Record<string, unknown>) => unknown }>()
    const ctx = {
      theme: { overrideTokens() { return () => {} } },
      locale: {
        register() { return () => {} },
        getLocale() { return { active: 'en' } },
        subscribe() { return () => {} },
      },
      effect(callback: () => void | (() => void)) { return callback() },
      slots: {
        inject(_name: string, callback: () => unknown) { return callback() },
        register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) {
          slots.set(String(options.name), { component })
          return () => {}
        },
      },
    }
    plugin.apply(ctx)
    const welcome = slots.get('settings.onboarding')!.component
    const completions: string[] = []
    const first = welcome({ complete: () => { completions.push('first') } })
    expect(portalCalls).toHaveLength(1)
    expect(portalCalls[0]?.container).toBe(body)
    expect(findAll(first, node => node.props['data-miuagent-welcome'] === 'dialog')).toHaveLength(1)
    expect(rootElement.inert).toBe(true)
    const continueButton = findAll(first, node => node.props['data-miuagent-welcome'] === 'continue')[0]
    ;(continueButton?.props.onClick as (() => void))()
    expect(completions).toEqual(['first'])
    expect(rootElement.inert).toBe(false)

    // Even with localStorage throwing, the module-level session flag suppresses re-opening.
    const second = welcome({ complete: () => { completions.push('second') } })
    expect(second).toBeNull()
    expect(completions).toEqual(['first', 'second'])
    expect(rootElement.inert).toBe(false)
  })
})

  it('renders the self-contained sidebar launcher with two items, fixed portal geometry, bilingual labels, and fail-closed feedback states', () => {
    const source = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    let registration: { factory?: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
    const listeners = new Map<string, Array<{ listener: (event: unknown) => void; capture: boolean }>>()
    const body = { tagName: 'BODY' }
    const documentMock = {
      body,
      head: { appendChild() {} },
      getElementById() { return null },
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          textContent: '',
          setAttribute(name: string, value: string) { this.attributes[name] = value },
          getAttribute(name: string) { return this.attributes[name] },
          remove() {},
        }
      },
      addEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) {
        const capture = typeof options === 'boolean' ? options : options?.capture === true
        const list = listeners.get(type) ?? []
        list.push({ listener, capture })
        listeners.set(type, list)
      },
      removeEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) {
        const capture = typeof options === 'boolean' ? options : options?.capture === true
        const list = listeners.get(type) ?? []
        listeners.set(type, list.filter(entry => !(entry.listener === listener && entry.capture === capture)))
      },
      dispatch(type: string, event: unknown) {
        for (const entry of [...(listeners.get(type) ?? [])]) entry.listener(event)
      },
      listenerCount() {
        let count = 0
        for (const list of listeners.values()) count += list.length
        return count
      },
    }
    const windowMock: {
      __ModuleLoader__: { load(entry: typeof registration): void }
      innerWidth: number
      innerHeight: number
      __DSH_SKILL_RUNNER__?: {
        feedbackUrl?: (source?: string) => unknown
        hasPendingLaunch?: () => boolean
        earlyAccessUrl?: (interest: string, locale?: string) => string
        registerSessionOpener?: (fn: unknown) => () => void
      }
    } = {
      __ModuleLoader__: { load(entry: typeof registration) { registration = entry } },
      innerWidth: 1024,
      innerHeight: 800,
    }
    new Function('window', 'document', source)(windowMock, documentMock)

    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: Child[]): VNode => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    })
    interface FakeElement {
      contains(target: unknown): boolean
      focus(): void
      getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number }
    }
    const elements = new WeakMap<object, FakeElement>()
    const focusCalls: FakeElement[] = []
    const elementOf = (vnode: VNode): FakeElement => {
      const cached = elements.get(vnode)
      if (cached !== undefined) return cached
      const containsVNode = (node: unknown, target: unknown): boolean => {
        if (Array.isArray(node)) return node.some(child => containsVNode(child, target))
        if (node === null || typeof node !== 'object') return false
        const current = node as VNode
        if (elementOf(current) === target) return true
        return (current.children ?? []).some(child => containsVNode(child, target))
      }
      const element: FakeElement = {
        contains(target: unknown) { return containsVNode(vnode, target) },
        focus() { focusCalls.push(element) },
        getBoundingClientRect() { return { left: 24, top: 700, right: 224, bottom: 732, width: 200, height: 32 } },
      }
      elements.set(vnode, element)
      return element
    }
    const resolveRefs = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(resolveRefs); return }
      if (node === null || typeof node !== 'object') return
      const vnode = node as VNode
      const ref = vnode.props.ref
      if (ref !== null && typeof ref === 'object' && 'current' in ref) {
        ;(ref as { current: unknown }).current = elementOf(vnode)
      }
      for (const child of vnode.children ?? []) resolveRefs(child)
    }

    let component: ((props: Record<string, unknown>) => unknown) | undefined
    let currentProps: Record<string, unknown> = {}
    let currentTree: unknown = null
    const stateValues: unknown[] = []
    const refValues: unknown[] = []
    const effectRecords: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
    let stateIndex = 0
    let refIndex = 0
    let pendingEffects: Array<{ effect: () => void | (() => void); deps?: readonly unknown[] }> = []
    let rendering = false
    let dirty = false
    let unmounted = false
    const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]): boolean =>
      a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
    const rerender = (): void => {
      if (unmounted || component === undefined) return
      if (rendering) { dirty = true; return }
      rendering = true
      try {
        do {
          dirty = false
          stateIndex = 0
          refIndex = 0
          pendingEffects = []
          const tree = component(currentProps)
          currentTree = tree
          resolveRefs(tree)
          let effectIndex = 0
          for (const pending of pendingEffects) {
            const record = effectRecords[effectIndex] ?? {}
            effectIndex += 1
            if (sameDeps(record.deps, pending.deps)) continue
            if (typeof record.cleanup === 'function') record.cleanup()
            record.deps = pending.deps
            const cleanup = pending.effect()
            record.cleanup = typeof cleanup === 'function' ? cleanup : undefined
            effectRecords[effectIndex - 1] = record
          }
        } while (dirty)
      } finally {
        rendering = false
      }
    }
    const React = {
      createElement,
      Fragment: 'Fragment',
      useState(initial: unknown) {
        const index = stateIndex
        stateIndex += 1
        if (!(index in stateValues)) {
          stateValues[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        }
        const setState = (next: unknown): void => {
          const previous = stateValues[index]
          const value = typeof next === 'function' ? (next as (current: unknown) => unknown)(previous) : next
          if (Object.is(value, previous)) return
          stateValues[index] = value
          rerender()
        }
        return [stateValues[index], setState]
      },
      useRef(initial: unknown) {
        const index = refIndex
        refIndex += 1
        if (!(index in refValues)) refValues[index] = { current: initial }
        return refValues[index]
      },
      useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
        pendingEffects.push({ effect, deps })
      },
    }
    const portalCalls: Array<{ node: unknown; container: unknown }> = []
    const ReactDOM = {
      createPortal(node: unknown, container: unknown) {
        portalCalls.push({ node, container })
        return node
      },
    }
    const plugin = registration!.factory!((id: string) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      throw new Error(`unexpected require: ${id}`)
    })
    const localeCalls: Array<{ namespace: string; dictionaries: Record<string, Record<string, string>> }> = []
    const slots = new Map<string, { options: Record<string, unknown>; component: (props: Record<string, unknown>) => unknown }>()
    const ctx = {
      theme: { overrideTokens() { return () => {} } },
      locale: {
        register(namespace: string, dictionaries: Record<string, Record<string, string>>) {
          localeCalls.push({ namespace, dictionaries })
          return () => {}
        },
        getLocale() { return { active: 'en' } },
        getSnapshot() { return { active: 'en' } },
        subscribe() { return () => {} },
      },
      effect(callback: () => void | (() => void)) { return callback() },
      slots: {
        inject(_name: string, callback: () => unknown) { return callback() },
        register(options: Record<string, unknown>, entry: (props: Record<string, unknown>) => unknown) {
          slots.set(String(options.name), { options, component: entry })
          return () => {}
        },
      },
    }
    plugin.apply(ctx)
    const launcherSlot = slots.get('settings.launcher')!
    expect(launcherSlot.options).toMatchObject({ id: 'miuagent-launcher', locale: 'miuagent.branding' })
    component = launcherSlot.component
    const en = localeCalls[0]!.dictionaries.en
    const zh = localeCalls[0]!.dictionaries.zh
    const tEn = (key: string): string => en[key] ?? key
    const tZh = (key: string): string => zh[key] ?? key
    const render = (props: Record<string, unknown>): unknown => {
      currentProps = props
      rerender()
      return currentTree
    }
    const triggerOf = (tree: unknown): VNode => findAll(tree, node => node.props['data-miuagent-launcher'] === 'trigger')[0]!
    const menuOf = (tree: unknown): VNode | undefined => findAll(tree, node => node.props['data-miuagent-launcher'] === 'menu')[0]
    const feedbackOf = (tree: unknown): VNode => findAll(tree, node => node.props['data-miuagent-launcher'] === 'feedback')[0]!
    const settingsOf = (tree: unknown): VNode => findAll(tree, node => node.props['data-miuagent-launcher'] === 'settings')[0]!

    const calls: string[] = []
    windowMock.__DSH_SKILL_RUNNER__ = {
      feedbackUrl: (source?: string) => {
        calls.push(`feedback:${String(source)}`)
        return source === 'sidebar_menu' ? 'https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en' : ''
      },
    }
    let tree = render({
      wide: true,
      settingsOpen: false,
      openSettings: () => { calls.push('openSettings') },
      t: tEn,
    })
    let trigger = triggerOf(tree)
    expect(trigger.type).toBe('button')
    expect(trigger.props['aria-label']).toBe('More menu')
    expect(trigger.props['aria-expanded']).toBe(false)
    expect(trigger.props['data-collapsed']).toBe('false')
    expect(textOf(trigger)).toBe('More')
    expect(menuOf(tree)).toBeUndefined()
    expect(documentMock.listenerCount()).toBe(0)

    // Open: portaled menu sits fixed above the trigger and exposes only Settings and Feedback.
    ;(trigger.props.onClick as () => void)()
    tree = currentTree
    trigger = triggerOf(tree)
    expect(trigger.props['aria-expanded']).toBe(true)
    expect(portalCalls).toHaveLength(1)
    expect(portalCalls[0]?.container).toBe(body)
    const menu = menuOf(tree)!
    expect(menu.props.role).toBe('menu')
    expect(menu.props.style).toMatchObject({ position: 'fixed', left: '24px', bottom: '106px' })
    expect(menu.props['aria-label']).toBe('More menu')
    const menuItems = findAll(menu, node => node.props.role === 'menuitem')
    expect(menuItems).toHaveLength(2)
    expect(menuItems.map(item => textOf(item))).toEqual(['Settings', 'Feedback'])
    expect(settingsOf(tree).type).toBe('button')
    const feedbackLink = feedbackOf(tree)
    expect(feedbackLink.type).toBe('a')
    expect(feedbackLink.props.href).toBe('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
    expect(feedbackLink.props.target).toBe('_blank')
    expect(feedbackLink.props.rel).toBe('noopener noreferrer')
    expect(calls).toContain('feedback:sidebar_menu')
    expect(documentMock.listenerCount()).toBe(2)

    // Settings closes, focuses the trigger, and opens Settings.
    ;(settingsOf(tree).props.onClick as () => void)()
    tree = currentTree
    expect(calls[calls.length - 1]).toBe('openSettings')
    expect(focusCalls).toHaveLength(1)
    expect(focusCalls[0]).toBe(elementOf(triggerOf(tree)))
    expect(triggerOf(tree).props['aria-expanded']).toBe(false)
    expect(menuOf(tree)).toBeUndefined()
    expect(documentMock.listenerCount()).toBe(0)

    // Outside pointerdown closes the menu.
    ;(triggerOf(tree).props.onClick as () => void)()
    expect(documentMock.listenerCount()).toBe(2)
    documentMock.dispatch('pointerdown', { target: {} })
    tree = currentTree
    expect(menuOf(tree)).toBeUndefined()
    expect(documentMock.listenerCount()).toBe(0)

    // Escape closes the menu and returns focus to the trigger.
    ;(triggerOf(tree).props.onClick as () => void)()
    let prevented = false
    documentMock.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true } })
    tree = currentTree
    expect(prevented).toBe(true)
    expect(menuOf(tree)).toBeUndefined()
    expect(focusCalls).toHaveLength(2)
    expect(documentMock.listenerCount()).toBe(0)

    // Opening Settings externally closes an open launcher menu.
    ;(triggerOf(tree).props.onClick as () => void)()
    expect(menuOf(currentTree)).toBeDefined()
    tree = render({
      wide: true,
      settingsOpen: true,
      openSettings: () => { calls.push('openSettings') },
      t: tEn,
    })
    expect(triggerOf(tree).props['aria-expanded']).toBe(false)
    expect(menuOf(tree)).toBeUndefined()
    expect(documentMock.listenerCount()).toBe(0)

    // Missing or invalid feedback bridges render a disabled button rather than a link.
    for (const bridge of [
      undefined,
      { feedbackUrl: () => 'http://tally.so/r/kb55Wo?source=sidebar_menu' },
      { feedbackUrl: () => 'javascript:alert(1)' },
      { feedbackUrl: () => '' },
      { feedbackUrl: () => { throw new Error('bridge unavailable') } },
    ]) {
      if (bridge === undefined) delete windowMock.__DSH_SKILL_RUNNER__
      else windowMock.__DSH_SKILL_RUNNER__ = bridge
      tree = render({ wide: true, settingsOpen: false, openSettings: () => {}, t: tEn })
      ;(triggerOf(tree).props.onClick as () => void)()
      tree = currentTree
      const disabledFeedback = feedbackOf(tree)
      expect(disabledFeedback.type).toBe('button')
      expect(disabledFeedback.props.disabled).toBe(true)
      expect(disabledFeedback.props['aria-disabled']).toBe('true')
      expect(disabledFeedback.props.href).toBeUndefined()
      expect(findAll(menuOf(tree)!, node => node.props.role === 'menuitem')).toHaveLength(2)
      ;(triggerOf(tree).props.onClick as () => void)()
    }

    // Narrow/collapsed trigger hides the label; Chinese labels follow the locale.
    windowMock.__DSH_SKILL_RUNNER__ = {
      feedbackUrl: (source?: string) => source === 'sidebar_menu' ? 'https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh' : '',
    }
    tree = render({ wide: false, settingsOpen: false, openSettings: () => {}, t: tZh })
    const collapsedTrigger = triggerOf(tree)
    expect(collapsedTrigger.props['data-collapsed']).toBe('true')
    expect(collapsedTrigger.props['aria-label']).toBe('更多菜单')
    expect(textOf(collapsedTrigger)).toBe('')
    ;(collapsedTrigger.props.onClick as () => void)()
    tree = currentTree
    expect(findAll(menuOf(tree)!, node => node.props.role === 'menuitem').map(item => textOf(item)))
      .toEqual(['设置', '意见反馈'])
    expect(feedbackOf(tree).props.href).toBe('https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh')

    // Unmount cleans any pending listeners.
    ;(triggerOf(tree).props.onClick as () => void)()
    for (const record of effectRecords) {
      if (typeof record.cleanup === 'function') record.cleanup()
    }
    unmounted = true
    expect(documentMock.listenerCount()).toBe(0)
  })

describe('packed miuAgent brand assets', () => {
  it('packs ui-brand overrides, untransformed client plugin, fonts, favicon, about page and extension icons', () => {
    const image = gunzipSync(readFileSync(resolve(process.cwd(), 'public', 'vfs', VFS_INTEGRITY.imageFile)))
    const entries = new Map(parseTar(new Uint8Array(image)).map(entry => [entry.name, entry.bytes]))
    const homePatch = new TextDecoder().decode(entries.get('home/cordis.patch.yml'))
    expect(homePatch).toMatch(/id:\s*ui-brand-official[\s\S]{0,160}?disabled:\s*true/u)
    expect(homePatch).toContain('ui-brand-miuagent')
    expect(homePatch).toContain('miuagent-branding')
    expect(homePatch).toContain('welcomeNoticeVersion')
    expect(homePatch).toContain('2026-09-28.1')
    expect(homePatch).toMatch(/id:\s*credentials[\s\S]{0,120}?disabled:\s*true/u)
    for (const disabledRow of [
      'deepseek-account', 'ui-settings-account', 'ui-account-notifications',
      'session-log-deepseek', 'ui-settings-session-log', 'ui-message-feedback',
      'message-feedback', 'command-feedback',
      'action-cards', 'client-ui-action-cards',
      'creation-recommendations', 'client-ui-creation-recommendations',
      'plugin-recommendations', 'client-ui-plugin-recommendations',
      'remote-connection',
    ]) {
      expect(homePatch, disabledRow).toMatch(new RegExp(`id:\\s*${disabledRow}[\\s\\S]{0,160}?disabled:\\s*true`, 'u'))
    }
    expect(homePatch).toContain('browser-credentials')
    expect(homePatch).toContain('miuagent-branding/credentials')
    expect(entries.has('node_modules/miuagent-branding/lib/credentials.js')).toBe(true)
    const clientBytes = entries.get('node_modules/miuagent-branding/lib/client.js')
    expect(clientBytes).toBeDefined()
    const clientText = new TextDecoder().decode(clientBytes)
    expect(clientText.startsWith('window.__ModuleLoader__.load(')).toBe(true)
    expect(clientText).toContain("id: 'miuagent-branding'")
    expect(clientText).toContain('span:has(+ [data-presented-files-row])')
    expect(clientText).toContain('[data-connectors] > ul:has(> [data-connector])')
    expect(clientText).toContain('[data-connectors]:has(> ul > [data-connector]) > div:first-child > h3')
    expect(entries.has('node_modules/miuagent-branding/lib/index.js')).toBe(true)
    const officialBundlesSource = new TextDecoder().decode(
      entries.get('node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js'),
    )
    expect(officialBundlesSource).toContain(
      'web: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-client-ui-connectors"] }',
    )
    const sessionSearchManifest = new TextDecoder().decode(
      entries.get('node_modules/@deepseek-ai/dsh-experimental-session-search/package.json'),
    )
    expect(sessionSearchManifest).not.toMatch(/"listedByDefault"\s*:\s*false/u)
    const packVfsSource = readFileSync(resolve(process.cwd(), 'scripts', 'pack-vfs.mjs'), 'utf8')
    expect(packVfsSource).toContain('let sawSessionSearchManifest = false')
    expect(packVfsSource).toContain('let sawOfficialBundles = false')
    expect(packVfsSource).toContain('let patchedOfficialBundles = false')
    expect(packVfsSource).toContain(
      'vfs pack: failed to patch @deepseek-ai/dsh-official-bundles web profile bundles; upstream template format changed',
    )
    expect(packVfsSource).toContain('vfs pack: missing ${sessionSearchManifest} in packed VFS image')
    expect(packVfsSource).toContain('vfs pack: missing ${officialBundles} in packed VFS image')
    expect(packVfsSource).toContain('vfs pack: @deepseek-ai/dsh-official-bundles web profile patch did not apply')

    const fontPath = resolve(process.cwd(), 'public', 'fonts', 'newsreader-latin-500-v1.woff2')
    const licensePath = resolve(process.cwd(), 'public', 'fonts', 'Newsreader-OFL.txt')
    const fontBytes = readFileSync(fontPath)
    expect(fontBytes.byteLength).toBeGreaterThan(10_000)
    expect(fontBytes.byteLength).toBeLessThan(40_000)
    expect(readFileSync(licensePath, 'utf8')).toContain('SIL OPEN FONT LICENSE')
    const interFont = readFileSync(resolve(process.cwd(), 'public', 'fonts', 'inter-latin-wght-v1.woff2'))
    expect(interFont.byteLength).toBeGreaterThan(10_000)
    expect(interFont.byteLength).toBeLessThan(100_000)
    expect(readFileSync(resolve(process.cwd(), 'public', 'fonts', 'Inter-OFL.txt'), 'utf8')).toContain('SIL OPEN FONT LICENSE')

    const sealPath = 'M9.5 3 H22.5 A6.5 6.5 0 0 1 29 9.5 V22.5 A6.5 6.5 0 0 1 22.5 29 H9.5 A6.5 6.5 0 0 1 3 22.5 V9.5 A6.5 6.5 0 0 1 9.5 3 Z M8.8 11.2 L15 8.8 L15 20.8 L8.8 23.2 Z M17 8.8 L23.2 11.2 L23.2 23.2 L17 20.8 Z'
    const favicon = readFileSync(resolve(process.cwd(), 'public', 'favicon.svg'), 'utf8')
    expect(favicon).toContain(sealPath)
    expect(favicon).toContain('fill-rule="evenodd"')
    expect(favicon).toContain('path{fill:#C4532A}')
    expect(favicon).toContain('@media(prefers-color-scheme:dark)')
    expect(favicon).toContain('path{fill:#E89B73}')

    expect(existsSync(resolve(process.cwd(), 'public', 'about'))).toBe(false)
    const landingCss = readFileSync(resolve(process.cwd(), 'public', 'landing.css'), 'utf8')
    expect(landingCss).toContain('@font-face')
    expect(landingCss).toContain("font-family: 'Newsreader'")
    expect(landingCss).toContain("font-family: 'Inter'")
    expect(landingCss).toContain('--primary-text: #B44720')
    expect(landingCss).toContain('--text-muted: #6B6259')
    const darkMediaStart = landingCss.indexOf('@media (prefers-color-scheme: dark)')
    expect(darkMediaStart).toBeGreaterThan(0)
    const modeTokens = {
      light: extractRootTokens(landingCss.slice(0, darkMediaStart)),
      dark: extractRootTokens(landingCss.slice(darkMediaStart)),
    }
    const contrastPairs = [
      ['--text', '--bg'],
      ['--text-secondary', '--bg'],
      ['--text-muted', '--bg'],
      ['--primary-text', '--bg'],
      ['--on-primary', '--primary'],
    ] as const
    for (const [mode, tokens] of Object.entries(modeTokens)) {
      for (const [foreground, background] of contrastPairs) {
        expect(tokens[foreground], `${mode} ${foreground}`).toMatch(/^#[0-9A-Fa-f]{6}$/u)
        expect(tokens[background], `${mode} ${background}`).toMatch(/^#[0-9A-Fa-f]{6}$/u)
        expect(contrastRatio(tokens[foreground]!, tokens[background]!), `${mode} ${foreground} vs ${background}`)
          .toBeGreaterThanOrEqual(4.5)
      }
    }
    const landingPages = [
      {
        path: 'index.html',
        lang: 'en',
        title: 'Run DeepSeek Harness Online in Your Browser — miuAgent',
        description: 'Run DeepSeek Harness (dsh) online in your browser with zero install or login. Local OPFS workspace, Bash, offline Python, PDF, BYOK vault, and GitHub Skills.',
        canonical: 'https://miuagent.com/',
        extra: [
          'Not affiliated with DeepSeek',
          'Local backup',
          '/dsh/local',
          'Open Workspace',
          'Privacy: the companion extension collects, stores, or transmits no personal data, browsing history, or analytics; it only relays user-configured MCP requests from https://miuagent.com with credentials omitted.',
        ],
      },
      {
        path: 'zh/index.html',
        lang: 'zh-Hans',
        title: 'DeepSeek Harness 网页版 — 免安装浏览器本地运行 | miuAgent',
        description: 'DeepSeek Harness 网页版：免安装免登录，浏览器本地运行。支持 OPFS、Bash、离线 Python、BYOK 密钥隔离与一键运行 GitHub Skill。',
        canonical: 'https://miuagent.com/zh',
        extra: [
          '立即打开工作台',
          '本地备份',
          '/dsh/local',
          '隐私说明：伴生扩展不收集、不存储也不上传任何个人数据、浏览历史或统计遥测，仅按用户配置中继来自 https://miuagent.com 的 MCP 请求且不携带 Cookie。',
        ],
      },
    ] as const
    const jsonLdOrganizations = new Map<string, Record<string, unknown>>()
    for (const page of landingPages) {
      const html = readFileSync(resolve(process.cwd(), 'public', page.path), 'utf8')
      const scriptBlocks = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
      expect(scriptBlocks.length, page.path).toBeGreaterThan(0)
      for (const match of scriptBlocks) {
        const attrs = match[1] ?? ''
        expect(attrs.trim(), page.path).toBe('type="application/ld+json"')
        expect(attrs, page.path).not.toMatch(/\bsrc\s*=/iu)
        expect(attrs, page.path).not.toMatch(/\bon[a-z]+\s*=/iu)
      }
      expect(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ''), page.path).not.toMatch(/<script/iu)
      const nodes: Array<Record<string, unknown>> = []
      for (const match of scriptBlocks) {
        const parsed = JSON.parse(match[2] ?? '') as { '@context'?: unknown; '@graph'?: unknown }
        expect(parsed['@context'], page.path).toBe('https://schema.org')
        expect(Array.isArray(parsed['@graph']), page.path).toBe(true)
        for (const node of parsed['@graph'] as Array<Record<string, unknown>>) nodes.push(node)
      }
      const websites = nodes.filter(node => node['@type'] === 'WebSite')
      if (page.path === 'index.html') {
        expect(websites, page.path).toHaveLength(1)
        expect(websites[0], page.path).toMatchObject({ name: 'miuAgent', url: 'https://miuagent.com/' })
      } else {
        expect(websites, page.path).toHaveLength(0)
      }
      const organizations = nodes.filter(node => node['@type'] === 'Organization')
      expect(organizations, page.path).toHaveLength(1)
      const organization = organizations[0]!
      expect(organization).toMatchObject({
        '@id': 'https://miuagent.com/#organization',
        name: 'miuAgent',
        url: 'https://miuagent.com/',
        logo: 'https://miuagent.com/icon-192.png',
      })
      expect(organization['sameAs'], page.path).toEqual([
        'https://github.com/tianshanghong/miuagent',
        'https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea',
        'https://www.youtube.com/@wwangtech',
        'https://www.producthunt.com/products/miuagent',
      ])
      const applications = nodes.filter(node => node['@type'] === 'SoftwareApplication')
      expect(applications, page.path).toHaveLength(1)
      expect(applications[0], page.path).toMatchObject({ applicationCategory: 'DeveloperApplication' })
      jsonLdOrganizations.set(page.path, organization)
      expect(html).toContain(`<html lang="${page.lang}">`)
      const comparisonIndex = html.indexOf('id="comparison"')
      const skillsIndex = html.indexOf('id="skills"')
      expect(comparisonIndex, page.path).toBeGreaterThan(-1)
      expect(skillsIndex, page.path).toBeGreaterThan(comparisonIndex)
      expect(html).toContain(`<title>${page.title}</title>`)
      expect(html).toContain(`<meta name="description" content="${page.description}" />`)
      const metaDescription = /<meta name="description" content="([^"]*)"/u.exec(html)?.[1]
      expect(metaDescription, page.path).toBe(page.description)
      expect(metaDescription!.length, page.path).toBeLessThanOrEqual(page.lang === 'en' ? 160 : 90)
      const navMatch = /<nav class="nav-links"[^>]*>([\s\S]*?)<\/nav>/u.exec(html)
      expect(navMatch, page.path).not.toBeNull()
      const navAnchors = [...(navMatch?.[1] ?? '').matchAll(/href="#([a-z0-9-]+)"/gu)].map(match => match[1] as string)
      expect(navAnchors.length, page.path).toBeGreaterThan(0)
      let previousAnchorIndex = -1
      for (const anchor of navAnchors) {
        const anchorIndex = html.indexOf(`id="${anchor}"`)
        expect(anchorIndex, `${page.path} #${anchor}`).toBeGreaterThan(-1)
        expect(anchorIndex, `${page.path} #${anchor}`).toBeGreaterThan(previousAnchorIndex)
        previousAnchorIndex = anchorIndex
      }
      expect(html).toContain(`<link rel="canonical" href="${page.canonical}" />`)
      expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="48x48" />')
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />')
      expect(html).toContain('<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />')
      expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />')
      expect(html).toContain('<link rel="alternate" hreflang="en" href="https://miuagent.com/" />')
      expect(html).toContain('<link rel="alternate" hreflang="zh-Hans" href="https://miuagent.com/zh" />')
      expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://miuagent.com/" />')
      expect(html).toContain('property="og:image" content="https://miuagent.com/og-card.png"')
      expect(html).toContain('name="twitter:card" content="summary_large_image"')
      expect(html).toContain('href="/app"')
      expect(html).toContain('data-miuagent-cta="open-app"')
      expect(html).toContain('src="/workspace-preview.png"')
      expect(html).toContain('width="1280"')
      expect(html).toContain('height="800"')
      expect(html).toContain('<table')
      expect(html).toContain('miuAgent (Browser-Local)')
      expect(html).toContain('npx @deepseek-ai/dsh web')
      expect(html).toContain('Cloud VM / VPS')
      expect(html).toContain('id="extension"')
      expect(html).toContain('id="faq"')
      expect(html).toContain('id="open-source"')
      expect(html).toContain('https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea')
      expect(html).toContain('class="button-icon"')
      for (const color of ['#EA4335', '#FBBC05', '#34A853', '#4285F4']) {
        expect(html).toContain(color)
      }
      expect(html).toContain('/downloads/miuagent-companion-v0.1.2.zip')
      expect(html).toContain('https://github.com/tianshanghong/miuagent')
      expect(html).toContain(sealPath)
      expect(html).toContain('/fonts/newsreader-latin-500-v1.woff2')
      expect(html).toContain('/fonts/inter-latin-wght-v1.woff2')
      expect(html).toContain('/fonts/Newsreader-OFL.txt')
      expect(html).toContain('/fonts/Inter-OFL.txt')
      expect(html).toContain('<link rel="stylesheet" href="/landing.css" />')
      expect(html).toContain('<a href="/skills/pstack" title="Run Cursor pstack Skills Online in Browser">Cursor pstack Skills</a>')
      expect(html).toContain('<a href="/skills/humanizer" title="Run Blader Humanizer Skill Online in Browser">Blader Humanizer (Humanizer Skill)</a>')
      expect(html).not.toContain('@font-face')
      for (const text of page.extra) expect(html).toContain(text)
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/iu.exec(html)?.[1]?.replace(/<[^>]*>/gu, ' ').trim() ?? ''
      const bodyHtml = /<body[^>]*>([\s\S]*?)<\/body>/iu.exec(html)?.[1] ?? ''
      const visibleText = bodyHtml.replace(/<[^>]*>/gu, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
      if (page.lang === 'en') {
        expect(h1).toContain('Online')
        const onlineCount = (visibleText.match(/\bonline\b/giu) ?? []).length
        expect(onlineCount).toBeGreaterThanOrEqual(2)
        expect(onlineCount).toBeLessThanOrEqual(4)
      } else {
        expect(h1).toContain('网页版')
        const webCount = (visibleText.match(/网页版/gu) ?? []).length
        const onlineCount = (visibleText.match(/在线/gu) ?? []).length
        expect(webCount).toBeGreaterThanOrEqual(2)
        expect(webCount).toBeLessThanOrEqual(4)
        expect(onlineCount).toBeGreaterThanOrEqual(2)
        expect(onlineCount).toBeLessThanOrEqual(4)
      }
      const downloadAnchor = /<a\b[^>]*href="\/downloads\/miuagent-companion-v0\.1\.2\.zip"[^>]*>/iu.exec(html)?.[0] ?? ''
      expect(downloadAnchor).toMatch(/\bdownload\b/iu)
    }
    const enOrganization = jsonLdOrganizations.get('index.html')
    const zhOrganization = jsonLdOrganizations.get('zh/index.html')
    expect(enOrganization).toBeDefined()
    expect(zhOrganization).toEqual(enOrganization)
    expect(JSON.stringify(zhOrganization)).toBe(JSON.stringify(enOrganization))

    const ico = readFileSync(resolve(process.cwd(), 'public', 'favicon.ico'))
    expect([...ico.subarray(0, 4)]).toEqual([0x00, 0x00, 0x01, 0x00])
    expect(ico.readUInt16LE(4)).toBe(3)
    const icoSizes: number[] = []
    for (let index = 0; index < 3; index += 1) {
      const offset = 6 + index * 16
      const width = ico[offset] === 0 ? 256 : ico[offset]!
      const height = ico[offset + 1] === 0 ? 256 : ico[offset + 1]!
      expect(width).toBe(height)
      icoSizes.push(width)
    }
    expect(icoSizes.sort((a, b) => a - b)).toEqual([16, 32, 48])
    for (const [file, size] of [['icon-192.png', 192], ['apple-touch-icon.png', 180]] as const) {
      const png = readFileSync(resolve(process.cwd(), 'public', file))
      expect([...png.subarray(0, 8)], file).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      expect(png.readUInt32BE(16), file).toBe(size)
      expect(png.readUInt32BE(20), file).toBe(size)
    }

    const previewPng = readFileSync(resolve(process.cwd(), 'public', 'workspace-preview.png'))
    expect([...previewPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(previewPng.readUInt32BE(16)).toBe(1280)
    expect(previewPng.readUInt32BE(20)).toBe(800)
    expect(previewPng.byteLength).toBeLessThanOrEqual(350_000)

    const skillPages = [
      {
        path: 'skills/pstack/index.html',
        url: 'https://miuagent.com/skills/pstack',
        title: 'Run pstack Skills Online — Try Cursor pstack | miuAgent',
        description: "Try Lauren Tan's open-source Cursor pstack skills online in your browser with zero install. Run unslop, reframe, sharpen, and technical-writing locally via dsh.",
        category: 'DeveloperApplication',
        isBasedOn: 'https://github.com/cursor/plugins/tree/main/pstack',
        breadcrumb: 'pstack Skills',
        executableScript: false,
      },
      {
        path: 'skills/humanizer/index.html',
        url: 'https://miuagent.com/skills/humanizer',
        title: 'Run Blader Humanizer Online — Humanizer Skill | miuAgent',
        description: 'Run the official MIT-licensed blader/humanizer skill online in your browser. Zero install, no CLI or login—paste AI prose and strip AI writing tells locally.',
        category: 'BrowserApplication',
        isBasedOn: 'https://github.com/blader/humanizer',
        breadcrumb: 'Blader Humanizer',
        executableScript: true,
      },
    ] as const
    for (const page of skillPages) {
      const html = readFileSync(resolve(process.cwd(), 'public', page.path), 'utf8')
      expect(html).toContain('<html lang="en">')
      expect(html).toContain(`<title>${page.title}</title>`)
      expect(html).toContain(`<meta name="description" content="${page.description}" />`)
      expect(html).toContain(`<link rel="canonical" href="${page.url}" />`)
      expect(html).toContain(`<link rel="alternate" hreflang="en" href="${page.url}" />`)
      expect(html).toContain(`<link rel="alternate" hreflang="x-default" href="${page.url}" />`)
      expect(html).not.toContain('hreflang="zh-Hans"')
      expect(html).toContain(`property="og:url" content="${page.url}"`)
      expect(html).toContain(`name="twitter:title" content="${page.title}"`)
      expect(html).toContain('property="og:image" content="https://miuagent.com/og-card.png"')
      expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="48x48" />')
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />')
      expect(html).toContain('<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />')
      expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />')
      expect(html).toContain('<link rel="stylesheet" href="/landing.css" />')
      expect(html).not.toContain('?gh=')
      expect(html).not.toContain('?draft=')
      expect(html).not.toContain('name="draft"')
      expect(html).not.toContain('from=')
      expect(html).not.toMatch(/\bV2\.\d/u)
      expect(html).not.toMatch(/\bdogfood\b/iu)
      const scriptBlocks = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
      const jsonLdScripts = scriptBlocks.filter(match => (match[1] ?? '').trim() === 'type="application/ld+json"')
      const executableScripts = scriptBlocks.filter(match => (match[1] ?? '').trim() !== 'type="application/ld+json"')
      if (page.executableScript) {
        expect(executableScripts).toHaveLength(1)
        expect((executableScripts[0]![1] ?? '').trim()).toBe('src="/skills/humanizer/draft-bridge.js" defer')
        expect((executableScripts[0]![2] ?? '').trim()).toBe('')
      } else {
        expect(executableScripts).toHaveLength(0)
      }
      for (const match of scriptBlocks) {
        expect(match[1] ?? '', page.path).not.toMatch(/\bon[a-z]+\s*=/iu)
      }
      expect(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ''), page.path).not.toMatch(/<script/iu)
      expect(jsonLdScripts).toHaveLength(1)
      const parsed = JSON.parse(jsonLdScripts[0]![2] ?? '') as { '@context'?: unknown; '@graph'?: Array<Record<string, unknown>> }
      expect(parsed['@context']).toBe('https://schema.org')
      expect(Array.isArray(parsed['@graph'])).toBe(true)
      const nodes = parsed['@graph'] as Array<Record<string, unknown>>
      const app = nodes.find(node => node['@type'] === 'SoftwareApplication')
      expect(app).toMatchObject({
        '@id': `${page.url}#app`,
        applicationCategory: page.category,
        license: 'https://opensource.org/licenses/MIT',
        isBasedOn: page.isBasedOn,
        publisher: { '@id': 'https://miuagent.com/#organization' },
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      })
      const breadcrumb = nodes.find(node => node['@type'] === 'BreadcrumbList')
      expect(breadcrumb).toMatchObject({
        itemListElement: [
          { position: 1, name: 'miuAgent', item: 'https://miuagent.com/' },
          { position: 2, name: page.breadcrumb, item: page.url },
        ],
      })
    }

    const pstackHtml = readFileSync(resolve(process.cwd(), 'public', 'skills', 'pstack', 'index.html'), 'utf8')
    expect(pstackHtml).toContain('<h1 id="hero-title">Run pstack Skills Online Without Cursor or CLI Setup</h1>')
    for (const href of [
      '/app?skill=cursor/plugins/main/pstack/skills/unslop',
      '/app?skill=cursor/plugins/main/pstack/skills/reframe',
      '/app?skill=cursor/plugins/main/pstack/skills/sharpen',
      '/app?skill=cursor/plugins/main/pstack/skills/technical-writing',
    ]) expect(pstackHtml).toContain(`href="${href}"`)
    expect(pstackHtml).toContain('disable-model-invocation: true')
    expect(pstackHtml).toContain('Cursor Plugin (/add-plugin pstack)')
    expect(pstackHtml).toContain('npx skills add backnotprop/pstack')
    expect(pstackHtml).toContain('src="/skills/pstack/sharpen-demo.webp"')
    expect(pstackHtml).toContain('Act as a senior PostgreSQL + Node.js performance engineer.')
    expect(pstackHtml).toContain('## 1. What a top performance engineer')
    expect(pstackHtml).toContain('## 4. What would show the result is right')
    expect(pstackHtml).not.toContain('## Rewritten prompt')
    expect(pstackHtml).toContain('https://github.com/cursor/plugins/blob/main/pstack/LICENSE')
    expect(pstackHtml).toContain('v0.15.51')
    expect(pstackHtml).toContain('Copyright (c) 2026 Lauren Tan')
    expect(pstackHtml).toContain('https://github.com/backnotprop/pstack')
    expect(pstackHtml).toContain('/poteto-mode')
    expect(pstackHtml).toContain('/arena')
    expect(pstackHtml).toContain('/swarm')
    expect(pstackHtml).toContain('/setup-pstack')
    expect(pstackHtml).not.toContain('id="boundary"')
    expect(pstackHtml).not.toContain('Honest capability boundary')
    expect(pstackHtml).toContain('Local Git/CLI commands stay in Cursor or local CLI')
    expect(pstackHtml).toContain('<strong>Scope:</strong> Standalone writing skills')

    const humanizerHtml = readFileSync(resolve(process.cwd(), 'public', 'skills', 'humanizer', 'index.html'), 'utf8')
    expect(humanizerHtml).toContain('data-skill-draft-form="blader/humanizer/main/skills/humanizer"')
    expect(humanizerHtml).toContain('<input type="hidden" name="skill" value="blader/humanizer/main/skills/humanizer" />')
    const textareaTag = /<textarea\b[^>]*>/iu.exec(humanizerHtml)?.[0] ?? ''
    expect(textareaTag).toContain('id="humanizer-draft"')
    expect(textareaTag).toContain('rows="5"')
    expect(textareaTag).not.toContain('name=')
    expect(textareaTag).not.toContain('maxlength')
    expect(humanizerHtml).toContain('<script src="/skills/humanizer/draft-bridge.js" defer></script>')
    expect(humanizerHtml).toContain('/app?skill=blader/humanizer/main')
    expect(humanizerHtml).toContain('11 files')
    expect(humanizerHtml).toContain('src="/skills/humanizer/humanizer-demo.webp"')
    expect(humanizerHtml).toContain('miuAgent (Browser-Local Official Skill)')
    expect(humanizerHtml).toContain('npx skills add / Claude Code CLI')
    expect(humanizerHtml).toContain('Unofficial Regex Checkers')
    expect(humanizerHtml).toContain('zero double-charges in 72 hours of replay.')
    expect(humanizerHtml).toContain('March 14')
    expect(humanizerHtml).toContain('420ms')
    expect(humanizerHtml).toContain('115ms')
    expect(humanizerHtml).toContain('1.8%')
    for (const rule of ['§1', '§2', '§6', '§8', '§12/13/18', '§15']) {
      expect(humanizerHtml).toContain(rule)
    }
    expect(humanizerHtml).toContain('<h1 id="hero-title">Run Blader Humanizer Online Directly in Your Browser</h1>')
    expect(humanizerHtml).toContain('Want the full repository? Open <a href="/app?skill=blader/humanizer/main">blader/humanizer</a> (11 files).')
    expect(humanizerHtml).toContain('<h3>After — rewritten draft</h3>')
    expect(humanizerHtml).toContain('<h3>What to protect — hard protection checks</h3>')
    for (const ruleName of [
      'Not X but Y', 'One-line closers &amp; dramatic fragments', 'Forced triads',
      'Dashes as the universal connector', 'Overused AI words / Inflated significance / Avoiding is, are, has',
      'Shallow -ing phrases',
    ]) expect(humanizerHtml).toContain(ruleName)
    expect(humanizerHtml).toContain('v5.0.2')
    expect(humanizerHtml).toContain('Copyright (c) 2025 Siqi Chen')
    expect(humanizerHtml).toContain('https://github.com/blader/humanizer')
    expect(humanizerHtml).toContain('https://github.com/blader/humanizer/blob/main/LICENSE')
    expect(humanizerHtml).toContain('href="/skills/pstack"')
    const draftBridge = readFileSync(resolve(process.cwd(), 'public', 'skills', 'humanizer', 'draft-bridge.js'), 'utf8')
    expect(draftBridge).toContain('miuagent:pending-skill-draft')
    expect(draftBridge).toContain('300_000')
    expect(draftBridge).not.toContain('preventDefault')

    for (const [file, expectedBytes] of [
      ['skills/pstack/sharpen-demo.webp', 81_812],
      ['skills/humanizer/humanizer-demo.webp', 66_220],
    ] as const) {
      const webp = readFileSync(resolve(process.cwd(), 'public', file))
      expect(webp.subarray(0, 4).toString('latin1'), file).toBe('RIFF')
      expect(webp.subarray(8, 12).toString('latin1'), file).toBe('WEBP')
      expect(webp.subarray(12, 16).toString('latin1'), file).toBe('VP8 ')
      expect(webp.byteLength, file).toBe(expectedBytes)
      expect(webp.byteLength, file).toBeLessThan(150_000)
      expect(webp.readUInt16LE(26), file).toBe(1280)
      expect(webp.readUInt16LE(28), file).toBe(800)
    }

    const indexHtml = readFileSync(resolve(process.cwd(), 'src', 'web', 'index.html'), 'utf8')
    expect(indexHtml).toContain('<div id="root"></div>')
    expect(indexHtml).not.toContain('<main')
    expect(indexHtml).toContain('--dsh-boot-bg')
    expect(indexHtml).toContain('<meta name="robots" content="noindex, follow" />')
    expect(indexHtml).toContain('<link rel="canonical" href="https://miuagent.com/app" />')
    expect(indexHtml).toContain('property="og:image" content="https://miuagent.com/og-card.png"')
    expect(indexHtml).toContain('name="twitter:card" content="summary_large_image"')
    expect(indexHtml).not.toContain('application/ld+json')
    expect(indexHtml).toContain('href="/"')
    expect(indexHtml).toContain('href="/zh"')

    const robots = readFileSync(resolve(process.cwd(), 'public', 'robots.txt'), 'utf8')
    expect(robots).toContain('Sitemap: https://miuagent.com/sitemap.xml')
    expect(robots).toContain('Disallow: /_quota/')
    expect(robots).toContain('Disallow: /_skill/')
    expect(robots).not.toContain('Disallow: /app')
    const sitemap = readFileSync(resolve(process.cwd(), 'public', 'sitemap.xml'), 'utf8')
    expect(sitemap).toContain('<loc>https://miuagent.com/</loc>')
    expect(sitemap).toContain('<loc>https://miuagent.com/zh</loc>')
    expect(sitemap).toContain('<loc>https://miuagent.com/skills/pstack</loc>')
    expect(sitemap).toContain('<loc>https://miuagent.com/skills/humanizer</loc>')
    expect(sitemap.match(/<loc>/g)).toHaveLength(4)
    expect(sitemap).not.toContain('/about')
    expect(sitemap).not.toContain('/app')
    expect(sitemap).not.toContain('<lastmod')
    expect(sitemap.match(/hreflang="en"/g)).toHaveLength(4)
    expect(sitemap.match(/hreflang="zh-Hans"/g)).toHaveLength(2)
    expect(sitemap.match(/hreflang="x-default"/g)).toHaveLength(4)
    const indexNowKey = '7c4e9a2b8f1d4063a5c2e8b0d3f7194a'
    const indexNowPath = resolve(process.cwd(), 'public', `${indexNowKey}.txt`)
    expect(existsSync(indexNowPath)).toBe(true)
    expect(readFileSync(indexNowPath, 'utf8').trim()).toBe(indexNowKey)
    const llms = readFileSync(resolve(process.cwd(), 'public', 'llms.txt'), 'utf8')
    expect(llms).toContain('https://miuagent.com/')
    expect(llms).toContain('https://miuagent.com/zh')
    expect(llms).toContain('https://miuagent.com/app')
    expect(llms).toContain('https://github.com/tianshanghong/miuagent')
    expect(llms).toContain('https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea')
    expect(llms).toContain('https://miuagent.com/downloads/miuagent-companion-v0.1.2.zip')
    expect(llms).toMatch(/\[[^\]]+\]\(https:\/\//u)
    expect(llms).toContain('/app?skill=')
    expect(llms).not.toContain('/app?gh=')
    expect(llms).toContain('https://miuagent.com/skills/pstack')
    expect(llms).toContain('https://miuagent.com/skills/humanizer')
    expect(llms).toContain('## Popular Community Skills')
    expect(llms.split('\n').filter(line => line.trim() !== '').length).toBeLessThanOrEqual(20)

    for (const file of ['public/index.html', 'public/zh/index.html', 'public/llms.txt']) {
      const content = readFileSync(resolve(process.cwd(), file), 'utf8')
      expect(content, file).not.toMatch(/\bV2\.\d/u)
      expect(content, file).not.toMatch(/\bdogfood\b/iu)
    }

    for (const [file, other] of [['README.md', './README.zh-CN.md'], ['README.zh-CN.md', './README.md']] as const) {
      const readme = readFileSync(resolve(process.cwd(), file), 'utf8')
      expect(readme, file).toContain(other)
      expect(readme, file).not.toMatch(/\bV2\.\d/u)
      expect(readme, file).not.toMatch(/\bdogfood\b/iu)
      expect(readme, file).not.toMatch(/Tally/iu)
      expect(readme, file).not.toContain('POW_INCREMENT_PER_CLAIM')
      expect(readme, file).toContain('./public/badge-run-skill.svg')
      expect(readme, file).toContain('https://miuagent.com/badge-run-skill.svg')
      expect(readme, file).not.toContain('/app?gh=')
      expect(readme, file).toContain('/app?skill=')
      expect(readme, file).toContain('https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/invoice-pdf-extractor')
      expect(readme, file).toContain('https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/csv-reconcile')
      expect(readme, file).toContain('https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/workspace-organizer')
      expect(readme, file).toContain('skills/')
    }
    const readmeEn = readFileSync(resolve(process.cwd(), 'README.md'), 'utf8')
    const readmeZh = readFileSync(resolve(process.cwd(), 'README.zh-CN.md'), 'utf8')
    for (const [readme, label, homeLink] of [
      [readmeEn, 'README.md', '[miuAgent](https://miuagent.com/)'],
      [readmeZh, 'README.zh-CN.md', '[miuAgent](https://miuagent.com/zh)'],
    ] as const) {
      const homeIndex = readme.indexOf(homeLink)
      expect(homeIndex, label).toBeGreaterThanOrEqual(0)
      expect(homeIndex, label).toBeLessThan(readme.indexOf('https://miuagent.com/app'))
    }
    expect(readmeEn).toContain('- **Overview & Guide:** [miuAgent — Run DeepSeek Harness Online](https://miuagent.com/)')
    expect(readmeEn).toContain('- **Direct Workspace:** [Launch DeepSeek Harness Online (`miuagent.com/app`) →](https://miuagent.com/app)')
    expect(readmeZh).toContain('- **产品主页：** [DeepSeek Harness 网页版主页](https://miuagent.com/zh) · [English Overview](https://miuagent.com/)')
    expect(readmeZh).toContain('- **直接打开工作台：** [立即在线打开工作台（miuagent.com/app）→](https://miuagent.com/app)')
    expect(readmeEn).toContain('# miuAgent — Run DeepSeek Harness Online in Your Browser')
    expect(readmeEn).toMatch(/\bonline\b/iu)
    expect(readmeEn).toContain('zero-install')
    expect(readmeEn).toContain('browser-local')
    expect(readmeEn).toContain('[![miuAgent — DeepSeek Harness online browser workspace](./public/workspace-preview.png)](https://miuagent.com/app)')
    expect(readmeEn).toContain('https://miuagent.com/app')
    expect(readmeEn).toContain('https://github.com/tianshanghong/miuagent')
    expect(readmeEn).toContain('cp wrangler.jsonc wrangler.prod.jsonc')
    expect(readmeEn).toContain('https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea')
    expect(readmeEn).toContain('./public/chrome-web-store-badge.png')
    expect(readmeEn).toContain('width="206" height="58"')
    expect(readmeEn).toContain('npm run deploy:cf:prod')
    expect(readmeZh).toContain('# miuAgent — DeepSeek Harness 网页版（免安装，浏览器本地运行）')
    expect(readmeZh).toContain('网页版')
    expect(readmeZh).toContain('在线')
    expect(readmeZh).toContain('[![miuAgent — DeepSeek Harness 网页版在线工作台](./public/workspace-preview.png)](https://miuagent.com/app)')
    expect(readmeZh).toContain('https://miuagent.com/zh')
    expect(readmeZh).toContain('https://miuagent.com/app')
    expect(readmeZh).toContain('cp wrangler.jsonc wrangler.prod.jsonc')
    expect(readmeZh).toContain('https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea')
    expect(readmeZh).toContain('./public/chrome-web-store-badge.png')
    expect(readmeZh).toContain('width="206" height="58"')
    expect(readmeZh).toContain('npm run deploy:cf:prod')
    expect(readmeEn).toContain('Built-in plain-text SKILL.md examples')
    expect(readmeZh).toContain('内置纯文本 SKILL.md 技能示例')
    expect(readmeEn).toContain('## FAQ')
    expect(readmeZh).toContain('## 常见问题')
    const ogCard = readFileSync(resolve(process.cwd(), 'public', 'og-card.png'))
    expect([...ogCard.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(ogCard.readUInt32BE(16)).toBe(1200)
    expect(ogCard.readUInt32BE(20)).toBe(630)

    const cwsBadge = readFileSync(resolve(process.cwd(), 'public', 'chrome-web-store-badge.png'))
    expect([...cwsBadge.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(cwsBadge.readUInt32BE(16)).toBe(340)
    expect(cwsBadge.readUInt32BE(20)).toBe(96)
    expect(cwsBadge.byteLength).toBeLessThanOrEqual(20_000)

    expect(readFileSync(resolve(process.cwd(), 'LICENSE'), 'utf8')).toContain('MIT License')

    for (const size of [16, 48, 128]) {
      const png = readFileSync(resolve(process.cwd(), 'extension', 'icons', `icon-${String(size)}.png`))
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      expect(png.toString('ascii', 12, 16)).toBe('IHDR')
      expect(png.readUInt32BE(16)).toBe(size)
      expect(png.readUInt32BE(20)).toBe(size)
    }
  })
})

describe('miuagent-branding V2.9 Skill Runner bridge', () => {
  it('documents lazy CJK font paths, web_fetch 404 guidance, SKILL.md paste install and /dsh/local private repo mounting in the runtime prompt', () => {
    const pluginIndex = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'index.js'), 'utf8')
    for (const name of [
      'NotoSansSC-Regular.ttf', 'NotoSansSC-Bold.ttf', 'NotoSerifSC-Regular.ttf', 'NotoSerifSC-Bold.ttf',
      'LXGWWenKaiLite-Regular.ttf', 'NotoSansJP-Regular.ttf', 'NotoSansKR-Regular.ttf',
    ]) {
      expect(pluginIndex, name).toContain(`/usr/share/fonts/cjk/${name}`)
    }
    expect(pluginIndex).toContain('/usr/share/fonts/cjk/')
    expect(pluginIndex).toContain('reportlab, fpdf2, Pillow, and matplotlib')
    expect(pluginIndex).toContain('auto-load')
    expect(pluginIndex).toContain('do not scan system fonts')
    expect(pluginIndex).toContain('web_fetch')
    expect(pluginIndex).toContain('HTTP 404: failed to fetch URL')
    expect(pluginIndex).toContain('request_id')
    expect(pluginIndex).toContain('SKILL.md')
    expect(pluginIndex).toContain('/dsh/home/skills/<name>/SKILL.md')
    expect(pluginIndex).toContain('Add workspace')
    expect(pluginIndex).toContain('/dsh/local')
    expect(pluginIndex).toContain('OAuth 2.1 + PKCE')
    expect(pluginIndex).toContain('browser callback tab')
    expect(pluginIndex).not.toContain('desktop OAuth callbacks are not supported')
    expect(pluginIndex).toContain('webServer')
    expect(pluginIndex).toContain('getOrigin')
    expect(pluginIndex).toContain('dsh-web.oauth-host-bridge')
  })

  it('suppresses WelcomeModal during pending launch, renders bilingual Cloud Sandbox Pro footer link, and registers the session opener', async () => {
    const source = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    expect(source).not.toMatch(/^\s*(?:import|export)\s/mu)
    const pluginIndex = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'index.js'), 'utf8')
    for (const forbidden of ['tally.so', 'kb55Wo', 'LDXXYl', 'zEeaJg', 'M159dl', 'feedbackUi']) {
      expect(source, `client.js must not contain ${forbidden}`).not.toContain(forbidden)
      expect(pluginIndex, `index.js must not contain ${forbidden}`).not.toContain(forbidden)
    }
    expect(pluginIndex).not.toContain('__DSH_SKILL_RUNNER__')
    expect(pluginIndex).not.toContain('buildEarlyAccessUrl')

    let registration: { factory?: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
    let opener: ((prompt: string) => unknown) | undefined
    const storage = new Map<string, string>()
    const rootElement = { inert: false }
    const styleNodes: Array<{ setAttribute(name: string, value: string): void; getAttribute(name: string): string | undefined; remove(): void }> = []
    const windowMock = {
      __ModuleLoader__: { load(entry: typeof registration) { registration = entry } },
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value) },
      },
      __DSH_SKILL_RUNNER__: {
        hasPendingLaunch: () => true,
        earlyAccessUrl: (interest: 'managed_credits' | 'cloud_sandbox', locale?: 'en' | 'zh') =>
          buildEarlyAccessUrl(interest, locale ?? 'en'),
        registerSessionOpener: (fn: (prompt: string) => unknown) => {
          opener = fn
          return () => { opener = undefined }
        },
      },
    }
    const documentMock = {
      body: { tagName: 'BODY' },
      head: { appendChild(node: (typeof styleNodes)[number]) { styleNodes.push(node); return node } },
      getElementById(id: string) { return id === 'root' ? rootElement : null },
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          textContent: '',
          setAttribute(name: string, value: string) { this.attributes[name] = value },
          getAttribute(name: string) { return this.attributes[name] },
          remove() {},
        }
      },
    }
    new Function('window', 'document', source)(windowMock, documentMock)
    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: Child[]): VNode => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    })
    const React = {
      createElement,
      Fragment: 'Fragment',
      useState(initial: unknown) {
        return [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]
      },
      useRef(initial: unknown) { return { current: initial } },
      useEffect(effect: () => void | (() => void)) { effect() },
    }
    const plugin = registration!.factory!((id: string) => {
      if (id === 'react') return React
      throw new Error(`unexpected require: ${id}`)
    })
    const slots = new Map<string, { component: (props: Record<string, unknown>) => unknown }>()
    const injectedCalls: string[][] = []
    const startCalls: unknown[][] = []
    const ctx = {
      theme: { overrideTokens() { return () => {} } },
      locale: {
        register() { return () => {} },
        getLocale() { return { active: 'en' } },
        subscribe() { return () => {} },
      },
      effect(callback: () => void | (() => void)) {
        const cleanup = callback()
        return () => { cleanup?.() }
      },
      slots: {
        inject(_name: string, callback: () => unknown) { return callback() },
        register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) {
          slots.set(String(options.name), { component })
          return () => {}
        },
      },
      inject(deps: string[], callback: (scope: unknown) => void) {
        injectedCalls.push(deps)
        if (deps[0] !== 'uiWorkspace') {
          callback({})
          return
        }
        callback({
          effect(callback2: () => void | (() => void)) {
            const cleanup = callback2()
            return () => { cleanup?.() }
          },
          uiWorkspace: {
            startSession(...args: unknown[]) { startCalls.push(args) },
          },
          workspaces: {
            list: {
              getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'ws-1' }] }),
            },
          },
        })
      },
    }
    plugin.apply(ctx)
    expect(injectedCalls).toEqual([
      ['uiWorkspace', 'workspaces'],
      ['remote', 'remote.connectors', 'remote.mcpManager', 'remote.connectorAccounts'],
    ])
    expect(opener).toBeDefined()
    expect(plugin.inject).toEqual(['slots', 'theme', 'locale'])
    await opener!('/invoice-demo ')
    expect(startCalls).toEqual([['ws-1', { prompt: '/invoice-demo ', whenDraftExists: 'replace' }]])

    const handle = opener!
    await handle('/invoice-demo ')
    expect(startCalls).toHaveLength(2)

    const frame = slots.get('conversation.hero.frame')!.component
    const enTree = frame({ hero: true, children: 'X' }) as VNode
    const enCloud = findAll(enTree, node => node.props['data-miuagent-brand'] === 'hero-cloud-sandbox')
    expect(enCloud).toHaveLength(1)
    expect(enCloud[0]?.props.href).toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox')
    expect(textOf(enCloud[0])).toBe('Cloud Sandbox Pro')
    expect(enCloud[0]?.props.target).toBe('_blank')
    expect(enCloud[0]?.props.rel).toBe('noopener noreferrer')

    const zhTree = frame({
      hero: true,
      children: 'Y',
      t: (key: string) => ({
        'footer.tagline': '浏览器本地运行',
        'footer.about': '关于',
        'footer.extension': '伴生扩展',
        'footer.cloudSandbox': 'Cloud Sandbox Pro',
        aboutHref: '/zh',
        extensionHref: '/zh#extension',
      } as Record<string, string>)[key] ?? key,
    }) as VNode
    const zhCloud = findAll(zhTree, node => node.props['data-miuagent-brand'] === 'hero-cloud-sandbox')
    expect(zhCloud).toHaveLength(1)
    expect(zhCloud[0]?.props.href).toBe('https://tally.so/r/M159dl?interest=cloud_sandbox')

    const welcomeSlot = slots.get('settings.onboarding')!
    let completed = 0
    const welcome = welcomeSlot.component({
      t: (key: string) => key,
      complete: () => { completed += 1 },
    })
    expect(welcome).toBeNull()
    expect(completed).toBe(1)
    expect(storage.get('miuagent.welcomeVersion')).toBe('2026-12-25.1')

    expect(styleNodes).toHaveLength(1)
    expect(styleNodes[0]?.getAttribute('data-plugin')).toBe('miuagent-branding')
  })
})

describe('miuagent-branding MCP runner host bridge', () => {
  it('registers the optional remote bridge, unwraps RemoteResult failures, accepts stream items, and cleans up watchers', async () => {
    const source = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    let registration: { factory?: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
    const windowMock: {
      __ModuleLoader__: { load(entry: typeof registration): void }
      __DSH_MCP_RUNNER__?: { registerHostBridge(bridge: unknown): () => void }
      __DSH_SKILL_RUNNER__?: unknown
      localStorage?: unknown
    } = {
      __ModuleLoader__: { load(entry: typeof registration) { registration = entry } },
    }
    const documentMock = {
      body: { tagName: 'BODY' },
      head: { appendChild() {} },
      getElementById() { return null },
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          textContent: '',
          setAttribute(name: string, value: string) { this.attributes[name] = value },
          getAttribute(name: string) { return this.attributes[name] },
          remove() {},
        }
      },
    }
    new Function('window', 'document', source)(windowMock, documentMock)
    const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: Child[]): VNode => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    })
    const React = {
      createElement,
      Fragment: 'Fragment',
      useState(initial: unknown) { return [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}] },
      useRef(initial: unknown) { return { current: initial } },
      useEffect(effect: () => void | (() => void)) { effect() },
    }
    const plugin = registration!.factory!((id: string) => {
      if (id === 'react') return React
      throw new Error(`unexpected require: ${id}`)
    })

    const registered: Array<Record<string, (...args: unknown[]) => unknown>> = []
    let unregisterCalls = 0
    windowMock.__DSH_MCP_RUNNER__ = {
      registerHostBridge(bridge) {
        registered.push(bridge as Record<string, (...args: unknown[]) => unknown>)
        return () => { unregisterCalls += 1 }
      },
    }

    const acceptCalls: unknown[] = []
    const streamDisposed: boolean[] = []
    const abortedSignals: AbortSignal[] = []
    const streamValues = new Map<string, unknown>([
      ['servers', { available: true, revision: 'r1', servers: [] }],
      ['status', []],
      ['accounts', { accounts: [] }],
    ])
    const streams: Array<{ readonly name: string; dispose(): Promise<void>; disposed: boolean }> = []
    const remote = {
      $stream(options: { name: string; open(signal: AbortSignal): AsyncIterable<unknown> }) {
        const controller = new AbortController()
        const iterable = options.open(controller.signal)
        let index = 0
        const stream = {
          name: options.name,
          disposed: false,
          async *[Symbol.asyncIterator]() {
            for await (const value of iterable) {
              index += 1
              yield { value, accept: () => { acceptCalls.push({ name: options.name, value, index }) } }
            }
          },
          async dispose() {
            stream.disposed = true
            streamDisposed.push(true)
            controller.abort()
          },
        }
        streams.push(stream)
        return stream
      },
      connectors: {
        watchServers(signal: AbortSignal) {
          return (async function* () {
            abortedSignals.push(signal)
            yield streamValues.get('servers')
          })()
        },
        async saveServer(...args: unknown[]) {
          saveArgs.push(args)
          return saveResult
        },
        async removeServer(...args: unknown[]) {
          removeArgs.push(args)
          return { ok: true, value: 'removed' }
        },
        async setServerEnabled(...args: unknown[]) {
          setEnabledArgs.push(args)
          return { ok: true, value: undefined }
        },
      },
      mcpManager: {
        watch(signal: AbortSignal) {
          return (async function* () {
            abortedSignals.push(signal)
            yield streamValues.get('status')
          })()
        },
        async restart(...args: unknown[]) {
          restartArgs.push(args)
          return { ok: true, value: undefined }
        },
      },
      connectorAccounts: {
        watch(signal: AbortSignal) {
          return (async function* () {
            abortedSignals.push(signal)
            yield streamValues.get('accounts')
          })()
        },
        async start(...args: unknown[]) {
          startArgs.push(args)
          return { ok: true, value: 'op-123' }
        },
        async cancel(...args: unknown[]) {
          cancelArgs.push(args)
          return { ok: true, value: undefined }
        },
      },
    }
    const saveArgs: unknown[][] = []
    const removeArgs: unknown[][] = []
    const setEnabledArgs: unknown[][] = []
    const restartArgs: unknown[][] = []
    const startArgs: unknown[][] = []
    const cancelArgs: unknown[][] = []
    let saveResult: unknown = { ok: false, error: { code: 'connectors/refused', message: 'refused test' } }

    const scopeCleanups: Array<() => void> = []
    const pluginInjectCalls: string[][] = []
    const ctx = {
      theme: { overrideTokens() { return () => {} } },
      locale: {
        register() { return () => {} },
        getLocale() { return { active: 'en' } },
        subscribe() { return () => {} },
      },
      effect(callback: () => void | (() => void)) {
        const cleanup = callback()
        return () => { cleanup?.() }
      },
      slots: {
        inject(_name: string, callback: () => unknown) { return callback() },
        register() { return () => {} },
      },
      inject(deps: string[], callback: (scope: unknown) => void) {
        pluginInjectCalls.push(deps)
        if (deps[0] !== 'remote') return
        callback({
          effect(callback2: () => void | (() => void)) {
            const cleanup = callback2()
            if (typeof cleanup === 'function') scopeCleanups.push(cleanup)
            return () => { cleanup?.() }
          },
          remote,
        })
      },
    }
    plugin.apply(ctx)
    expect(pluginInjectCalls).toEqual([
      ['uiWorkspace', 'workspaces'],
      ['remote', 'remote.connectors', 'remote.mcpManager', 'remote.connectorAccounts'],
    ])
    expect(registered).toHaveLength(1)
    const bridge = registered[0] as unknown as {
      watchServers(update: (value: unknown) => void, error: (error: unknown) => void): () => void
      watchStatus(update: (value: unknown) => void, error: (error: unknown) => void): () => void
      watchAccounts(update: (value: unknown) => void, error: (error: unknown) => void): () => void
      saveServer(draft: unknown, revision: string, id?: string): Promise<unknown>
      removeServer(id: string, revision: string): Promise<unknown>
      setServerEnabled(id: string, enabled: boolean, revision: string): Promise<unknown>
      restartServer(name: string): Promise<unknown>
      startOAuth(name: string): Promise<unknown>
      cancelOAuth(name: string, operationId: string): Promise<unknown>
    }
    const seenServers: unknown[] = []
    const seenStatus: unknown[] = []
    const seenAccounts: unknown[] = []
    const stopServers = bridge.watchServers(value => { seenServers.push(value) }, () => {})
    const stopStatus = bridge.watchStatus(value => { seenStatus.push(value) }, () => {})
    const stopAccounts = bridge.watchAccounts(value => { seenAccounts.push(value) }, () => {})
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
    expect(seenServers).toEqual([streamValues.get('servers')])
    expect(seenStatus).toEqual([streamValues.get('status')])
    expect(seenAccounts).toEqual([streamValues.get('accounts')])
    expect(acceptCalls).toHaveLength(3)
    expect(streams).toHaveLength(3)
    expect(new Set(streams.map(stream => stream.name)).size).toBe(3)

    const draft = { name: 'demo', transport: 'streamable-http', url: 'https://mcp.example/mcp' }
    await expect(bridge.saveServer(draft, 'rev-1')).rejects.toMatchObject({
      message: 'refused test',
      code: 'connectors/refused',
    })
    expect(saveArgs).toEqual([[draft, 'rev-1', undefined]])
    saveResult = { ok: true, value: undefined }
    await expect(bridge.saveServer(draft, 'rev-2', 'row-1')).resolves.toBeUndefined()
    expect(saveArgs[1]).toEqual([draft, 'rev-2', 'row-1'])
    await expect(bridge.removeServer('row-1', 'rev-3')).resolves.toBe('removed')
    expect(removeArgs).toEqual([['row-1', 'rev-3']])
    await expect(bridge.setServerEnabled('row-1', true, 'rev-4')).resolves.toBeUndefined()
    expect(setEnabledArgs).toEqual([['row-1', true, 'rev-4']])
    await expect(bridge.restartServer('demo')).resolves.toBeUndefined()
    expect(restartArgs).toEqual([['demo']])
    await expect(bridge.startOAuth('demo')).resolves.toBe('op-123')
    expect(startArgs).toEqual([['mcp:demo', 'connect']])
    await expect(bridge.cancelOAuth('demo', 'op-123')).resolves.toBeUndefined()
    expect(cancelArgs).toEqual([['mcp:demo', 'op-123']])

    stopServers()
    stopStatus()
    stopAccounts()
    expect(streams.every(stream => stream.disposed)).toBe(true)
    expect(streamDisposed).toHaveLength(3)

    // Fallback without $stream uses AbortController + direct iteration and cleanup aborts it.
    const fallbackSignal: AbortSignal[] = []
    remote.$stream = undefined as unknown as typeof remote.$stream
    remote.connectorAccounts.watch = (signal: AbortSignal) => {
      fallbackSignal.push(signal)
      return (async function* () {
        yield { accounts: [{ key: 'mcp:demo' }] }
      })()
    }
    const fallbackSeen: unknown[] = []
    const stopFallback = bridge.watchAccounts(value => { fallbackSeen.push(value) }, () => {})
    await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
    expect(fallbackSeen).toEqual([{ accounts: [{ key: 'mcp:demo' }] }])
    expect(fallbackSignal).toHaveLength(1)
    stopFallback()
    expect(fallbackSignal[0]?.aborted).toBe(true)

    for (const cleanup of scopeCleanups) cleanup()
    expect(unregisterCalls).toBe(1)
  })
})
