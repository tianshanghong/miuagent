/**
 * Pure view layer for GitHub Skill collection review: one DOM mount per
 * (collection, locale) with in-place sync for selection, search, conflicts,
 * lazy file expansion, progress, and retry states. No network or worker calls.
 */
import type { EarlyAccessInterest, EarlyAccessLocale } from '../shared/early-access.ts'
import {
  SKILL_COLLECTION_DEFAULT_SELECT_MAX,
  SKILL_COLLECTION_MAX_SKILLS,
} from '../shared/skill-validation.ts'

export interface SkillCollectionFile {
  readonly path: string
  readonly content: string
  readonly bytes: number
}

export interface SkillCollectionAvailableSkill {
  readonly relDir: string
  readonly name: string
  readonly description: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  readonly files: readonly string[]
  readonly skippedFiles: readonly string[]
  readonly knownBytes: number
  readonly skillMd: string
  readonly skillMdBytes: number
}

export type SkillCollectionUnavailableReason =
  | 'skill_md_too_large'
  | 'too_many_files'
  | 'too_large'
  | 'invalid_skill'
  | 'fetch_failed'
  | 'duplicate_name'

export interface SkillCollectionUnavailableSkill {
  readonly relDir: string
  readonly name?: string
  readonly reason: SkillCollectionUnavailableReason
  readonly fileCount?: number
  readonly knownBytes: number
}

export interface SkillCollectionBundle {
  readonly owner: string
  readonly repo: string
  readonly ref: string
  readonly dirPath: string
  readonly totalFound: number
  readonly truncated: boolean
  readonly available: readonly SkillCollectionAvailableSkill[]
  readonly unavailable: readonly SkillCollectionUnavailableSkill[]
}

export interface SkillCollectionRowView {
  readonly relDir: string
  readonly kind: 'available' | 'unavailable'
  readonly name: string
  readonly description: string
  readonly userInvocable: boolean
  readonly files: readonly string[]
  readonly skippedFiles: readonly string[]
  readonly knownBytes: number
  readonly reason?: SkillCollectionUnavailableReason
  readonly fileCount?: number
  readonly selected: boolean
  readonly disabled: boolean
  readonly exists: boolean
  readonly existingFiles: readonly string[]
  readonly checkPending: boolean
  readonly checkError?: string
  readonly installed: boolean
  readonly installing: boolean
  readonly failedMessage?: string
  readonly filesLoaded: boolean
  readonly loadingFiles: boolean
  readonly filesError?: string
  readonly loadedFiles: readonly SkillCollectionFile[]
  readonly loadedSkippedFiles: readonly string[]
  readonly expanded: boolean
  readonly hidden: boolean
}

export interface SkillCollectionViewState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly collection?: SkillCollectionBundle
  readonly error?: { readonly code: string; readonly message?: string }
  readonly rows: readonly SkillCollectionRowView[]
  readonly selectedCount: number
  readonly selectedKnownBytes: number
  readonly oversize: boolean
  readonly visibleAvailableCount: number
  readonly allVisibleSelected: boolean
  readonly showSearch: boolean
  readonly searchQuery: string
  readonly hasConflictsSelected: boolean
  readonly conflictCheckPending: boolean
  readonly conflictCheckFailed: boolean
  readonly overwriteChecked: boolean
  readonly installing: boolean
  readonly installProgress?: { readonly current: number; readonly total: number; readonly name: string }
  readonly installedNames: readonly string[]
  readonly installedCount: number
  readonly failedCount: number
  readonly canInstall: boolean
  readonly preparing: boolean
  readonly lockConflict?: boolean
  readonly hasMountedFolders: boolean
  readonly ephemeral: boolean
  readonly unavailableExpanded: boolean
}

export interface SkillCollectionModalOptions {
  readonly document?: Document
  readonly getLocale: () => EarlyAccessLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly earlyAccessUrl: (interest: EarlyAccessInterest, locale?: EarlyAccessLocale) => string
  readonly getState: () => SkillCollectionViewState
  readonly onCancel: () => void
  readonly onRetry: () => void
  readonly onSearch: (query: string) => void
  readonly onToggleSelect: (relDir: string, selected: boolean) => void
  readonly onSelectVisible: (select: boolean) => void
  readonly onToggleOverwrite: (checked: boolean) => void
  readonly onToggleDetails: (relDir: string, open: boolean) => void
  readonly onToggleUnavailable: (open: boolean) => void
  readonly onInstall: () => void
  readonly onRetryFailed: () => void
  readonly onOpenWorkspace: () => void
  readonly onCopyBadge?: () => void
}

export interface SkillCollectionModalHandle {
  readonly element: HTMLElement
  sync(): void
  close(): void
}

interface CopyEntry { readonly en: string; readonly zh: string }
const COPY: Record<string, CopyEntry> = {
  loadingTitle: { en: 'Loading skill collection…', zh: '正在加载 Skill 合集…' },
  loadingBody: {
    en: 'Fetching collection metadata and each skill\'s SKILL.md directly from GitHub. Nothing is written until you click Install.',
    zh: '正在从 GitHub 直连获取合集目录与各 Skill 的 SKILL.md；点击安装前不会写入任何数据。',
  },
  errorTitle: { en: 'Skill collection load failed', zh: 'Skill 合集加载失败' },
  kicker: { en: 'GitHub Skill collection', zh: 'GitHub Skill 合集' },
  title: { en: '{repo} Skill collection', zh: '{repo} Skill 合集' },
  copyBadge: { en: 'Copy README badge', zh: '复制 README 徽章' },
  copiedBadge: { en: 'Copied Markdown', zh: '已复制 Markdown' },
  copyBadgeTitle: { en: 'Copy Markdown badge for your README', zh: '复制可用于 README 的 Markdown 徽章代码' },
  thirdParty: {
    en: 'Third-party code reminder: review each skill before installing. Installation only writes plain text files under /dsh/home/skills/<name>/.',
    zh: '第三方代码提醒：安装前请先审查每个 Skill 源码。安装只会将纯文本文件写入 /dsh/home/skills/<name>/。',
  },
  localMount: {
    en: 'Risk reminder: mounted /dsh/local folders will be accessible to workspace tools after installation.',
    zh: '风险提醒：安装后工作区工具可访问已挂载的 /dsh/local 本地目录。',
  },
  ephemeral: {
    en: 'Temporary mode: browser storage is unavailable. This install lasts only for this tab and will not survive a reload.',
    zh: '临时态提示：当前浏览器存储不可用，安装仅在本次标签页内有效，刷新后不会保留。',
  },
  truncated: {
    en: 'Showing first {shown} of {total} skills; link a subfolder to narrow down.',
    zh: '仅展示前 {shown} / 共 {total} 个 Skill，可指向子目录缩小范围。',
  },
  truncatedTree: {
    en: 'GitHub truncated this large repository tree; showing {shown} discovered skill(s). Link a subfolder to view all.',
    zh: 'GitHub 截断了该大型仓库目录树，当前展示已发现的 {shown} 个 Skill，请指向子目录查看全部。',
  },
  searchPlaceholder: { en: 'Search skills…', zh: '搜索 Skill…' },
  selectAll: { en: 'Select all ({count})', zh: '全选（{count}）' },
  deselectAll: { en: 'Deselect all', zh: '取消全选' },
  selectedSummary: { en: '{selected} selected · {bytes}', zh: '已选 {selected} 个 · {bytes}' },
  oversize: {
    en: 'Selected skills exceed the 4 MiB collection limit. Deselect some skills to continue.',
    zh: '所选 Skill 超过合集 4 MiB 上限，请取消部分勾选后继续。',
  },
  checking: { en: 'Checking existing skills…', zh: '正在检查同名 Skill…' },
  checkFailed: {
    en: 'Could not verify existing skills. Retry or reload before installing.',
    zh: '无法确认本地是否已存在 Skill，请重试或刷新后再安装。',
  },
  conflict: {
    en: 'Selected skills already exist: {names}. Overwrite will delete stale files from the previous version.',
    zh: '已存在同名 Skill：{names}。覆盖会先删除旧版残留文件。',
  },
  overwrite: { en: 'I understand and want to overwrite the existing skills', zh: '我了解并确认覆盖现有 Skill' },
  conflictTag: { en: 'Already installed', zh: '已存在' },
  installedTag: { en: '✓ Installed', zh: '✓ 已安装' },
  unavailableSummary: { en: 'Unavailable skills ({count})', zh: '不可用 Skill（{count}）' },
  'unavailableReason.skill_md_too_large': { en: 'SKILL.md exceeds 64 KiB', zh: 'SKILL.md 超过 64 KiB' },
  'unavailableReason.too_many_files': { en: 'Too many files (max 60)', zh: '文件数过多（上限 60）' },
  'unavailableReason.too_large': { en: 'Skill exceeds 512 KiB', zh: 'Skill 超过 512 KiB' },
  'unavailableReason.invalid_skill': { en: 'Invalid SKILL.md frontmatter', zh: 'SKILL.md frontmatter 无效' },
  'unavailableReason.fetch_failed': { en: 'Could not fetch SKILL.md from GitHub', zh: '无法从 GitHub 获取 SKILL.md' },
  'unavailableReason.duplicate_name': { en: 'Duplicate skill name in this collection', zh: '合集内存在同名 Skill' },
  filesToggle: { en: 'Files ({count})', zh: '文件（{count}）' },
  loadingFiles: { en: 'Loading files…', zh: '正在加载文件…' },
  skippedNotice: { en: 'Skipped {count} unsupported or oversized file(s): {names}', zh: '已跳过 {count} 个不支持或超限文件：{names}' },
  progress: { en: 'Installing {current} / {total}: {name}…', zh: '正在安装 {current} / {total}：{name}…' },
  preparing: { en: 'Preparing workspace…', zh: '正在初始化本地工作区…' },
  lockConflict: {
    en: 'Another tab is already running miuAgent. Close the other tab and reload, or close this card.',
    zh: '检测到另一个标签页正在运行 miuAgent，请关闭旧标签页后刷新重试，或关闭此卡片。',
  },
  installing: { en: 'Installing…', zh: '正在安装…' },
  install: { en: 'Install selected ({count})', zh: '安装所选（{count}）' },
  retryFailed: { en: 'Retry failed ({count})', zh: '重试失败项（{count}）' },
  openWorkspace: { en: 'Open workspace ({count} installed)', zh: '打开工作区（已安装 {count} 个）' },
  cancel: { en: 'Cancel', zh: '取消' },
  retry: { en: 'Retry', zh: '重试' },
  close: { en: 'Close', zh: '关闭' },
  footerGuide: { en: 'Runs locally · Daily free allowance · Private key isolation', zh: '本地运行 · 每日免费额度 · 私密 Key 隔离' },
  cloudSandbox: { en: 'Cloud Sandbox Pro', zh: 'Cloud Sandbox Pro' },
  badgeOriginFallback: { en: '', zh: '' },
}

function tr(locale: EarlyAccessLocale, key: string, vars?: Record<string, string>): string {
  const entry = COPY[key] ?? COPY.badgeOriginFallback!
  let text = locale === 'zh' ? entry.zh : entry.en
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(value)
  }
  return text
}

function truncatedNoticeText(collection: SkillCollectionBundle, locale: EarlyAccessLocale): string {
  if (collection.totalFound > SKILL_COLLECTION_MAX_SKILLS) {
    return tr(locale, 'truncated', {
      shown: String(SKILL_COLLECTION_MAX_SKILLS),
      total: String(collection.totalFound),
    })
  }
  return tr(locale, 'truncatedTree', {
    shown: String(collection.available.length + collection.unavailable.length),
  })
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function buildCollectionBadgeMarkdown(collection: SkillCollectionBundle, origin = 'https://miuagent.com'): string {
  const ghPath = collection.dirPath === ''
    ? `${collection.owner}/${collection.repo}/${collection.ref}`
    : `${collection.owner}/${collection.repo}/${collection.ref}/${collection.dirPath}`
  return `[![Run in miuAgent](${origin}/badge-run-skill.svg)](${origin}/app?skill=${ghPath})`
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

const LOOPBACK_FALLBACK = '--dsh-launch-background:#FAF8F4;--dsh-launch-border:#E4DDD3;--dsh-launch-elevated:#FFFFFF;--dsh-launch-error:#B4322B;--dsh-launch-error-bg:#FDECEB;--dsh-launch-on-primary:#FFFFFF;--dsh-launch-primary:#C4532A;--dsh-launch-primary-tint:#F9EAE3;--dsh-launch-sidebar:#F2EFE9;--dsh-launch-success:#266844;--dsh-launch-success-bg:#E8F3EC;--dsh-launch-surface:#ECE7DF;--dsh-launch-text:#1C1917;--dsh-launch-text-muted:#8A8075;--dsh-launch-text-secondary:#5E564E;--dsh-launch-warning:#8E5312;--dsh-launch-warning-bg:#FDF2DC;'
const DARK_FALLBACK = '--dsh-launch-background:#151311;--dsh-launch-border:#332D28;--dsh-launch-elevated:#231F1C;--dsh-launch-error:#F49B94;--dsh-launch-error-bg:#37211F;--dsh-launch-on-primary:#151311;--dsh-launch-primary:#E89B73;--dsh-launch-primary-tint:#33231B;--dsh-launch-sidebar:#1C1917;--dsh-launch-success:#8ED0A5;--dsh-launch-success-bg:#1C2E23;--dsh-launch-surface:#26221E;--dsh-launch-text:#F5F2EC;--dsh-launch-text-muted:#8C8278;--dsh-launch-text-secondary:#BDB4AA;--dsh-launch-warning:#F0C274;--dsh-launch-warning-bg:#342A1B;'

const STYLE_ID = 'dsh-web-skill-collection-style'
const STYLE = [
  '.dsh-collection-backdrop{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;background:rgba(28,25,23,.45);overflow-y:auto;min-height:100dvh;box-sizing:border-box;}',
  '.dsh-collection-backdrop{' + LOOPBACK_FALLBACK + '}',
  'body.dsh-has-banner .dsh-collection-backdrop{padding-top:56px;}',
  '.dsh-collection-card{width:min(720px,100%);max-height:calc(100dvh - 48px);margin:auto 0;display:flex;flex-direction:column;background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:18px;box-shadow:0 24px 64px rgba(28,25,23,.24);overflow:hidden;font-family:"Inter",system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}',
  '.dsh-collection-header{padding:22px 24px 12px;border-bottom:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));flex:none;}',
  '.dsh-collection-kicker{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:700;margin-bottom:6px;}',
  '.dsh-collection-title{margin:0 0 6px;font-family:"Newsreader","Noto Serif CJK SC","Songti SC",Georgia,serif;font-size:24px;font-weight:500;line-height:1.25;color:var(--miu-text, var(--dsh-launch-text, #1C1917));}',
  '.dsh-collection-source-row{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:6px 12px;}',
  '.dsh-collection-source{font-size:12px;color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));word-break:break-all;flex:1 1 auto;min-width:0;}',
  '.dsh-collection-badge-action{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;font-size:12px;font-weight:500;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));cursor:pointer;text-decoration:underline;text-underline-offset:2px;white-space:nowrap;}',
  '.dsh-collection-badge-action:hover,.dsh-collection-badge-action[data-copied="true"]{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));}',
  '.dsh-collection-badge-action:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-collection-body{padding:14px 24px 18px;overflow-y:auto;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:12px;}',
  '.dsh-collection-notices{display:flex;flex-direction:column;gap:10px;}',
  '.dsh-collection-notice{margin:0;padding:9px 12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));font-size:12px;line-height:1.55;}',
  '.dsh-collection-notice[data-kind="warning"]{background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));}',
  '.dsh-collection-error{padding:12px;border-radius:10px;border:1px solid var(--miu-error, var(--dsh-launch-error, #B4322B));background:var(--miu-error-bg, var(--dsh-launch-error-bg, #FDECEB));color:var(--miu-error, var(--dsh-launch-error, #B4322B));font-size:13px;line-height:1.55;}',
  '.dsh-collection-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;}',
  '.dsh-collection-search{box-sizing:border-box;flex:1 1 190px;min-width:0;padding:8px 11px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:10px;background:var(--miu-background, var(--dsh-launch-background, #FAF8F4));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font:inherit;font-size:13px;}',
  '.dsh-collection-search:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:1px;}',
  '.dsh-collection-summary{font-size:12px;font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));margin-left:auto;}',
  '.dsh-collection-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-collection-row{border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:12px;background:var(--miu-background, var(--dsh-launch-background, #FAF8F4));padding:10px 12px;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-collection-row[hidden]{display:none !important;}',
  '.dsh-collection-row-main{display:flex;align-items:flex-start;gap:10px;}',
  '.dsh-collection-row-check{flex:none;margin-top:2px;}',
  '.dsh-collection-row-copy{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px;}',
  '.dsh-collection-row-name{font-size:14px;font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));overflow-wrap:anywhere;}',
  '.dsh-collection-row-rel{font-size:11px;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));overflow-wrap:anywhere;}',
  '.dsh-collection-row-desc{font-size:12px;line-height:1.5;color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));}',
  '.dsh-collection-tags{display:flex;flex-wrap:wrap;gap:6px;}',
  '.dsh-collection-tag{padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:18px;}',
  '.dsh-collection-tag[data-kind="conflict"]{background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));}',
  '.dsh-collection-tag[data-kind="installed"]{background:var(--miu-success-bg, var(--dsh-launch-success-bg, #E8F3EC));color:var(--miu-success, var(--dsh-launch-success, #266844));}',
  '.dsh-collection-tag[data-kind="failed"]{background:var(--miu-error-bg, var(--dsh-launch-error-bg, #FDECEB));color:var(--miu-error, var(--dsh-launch-error, #B4322B));}',
  '.dsh-collection-row-error{font-size:12px;line-height:1.5;color:var(--miu-error, var(--dsh-launch-error, #B4322B));}',
  '.dsh-collection-row-reason{font-size:12px;line-height:1.5;color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));}',
  '.dsh-collection-row details summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));}',
  '.dsh-collection-files{display:flex;flex-direction:column;gap:8px;margin-top:8px;}',
  '.dsh-collection-file{border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));border-radius:10px;background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));overflow:hidden;}',
  '.dsh-collection-file-head{padding:6px 10px;font-size:11px;font-weight:600;color:var(--miu-text, var(--dsh-launch-text, #1C1917));border-bottom:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));}',
  '.dsh-collection-file pre{margin:0;padding:8px 10px;max-height:200px;overflow:auto;background:var(--miu-sidebar, var(--dsh-launch-sidebar, #F2EFE9));font-size:11px;line-height:1.5;}',
  '.dsh-collection-file code{font-family:ui-monospace,"SFMono-Regular",Consolas,monospace;white-space:pre;}',
  '.dsh-collection-conflict{padding:11px 12px;border-radius:10px;border:1px solid var(--miu-warning, var(--dsh-launch-warning, #8E5312));background:var(--miu-warning-bg, var(--dsh-launch-warning-bg, #FDF2DC));color:var(--miu-warning, var(--dsh-launch-warning, #8E5312));font-size:12px;line-height:1.55;display:flex;flex-direction:column;gap:8px;}',
  '.dsh-collection-conflict label{display:flex;align-items:flex-start;gap:8px;font-weight:600;cursor:pointer;}',
  '.dsh-collection-unavailable{padding:2px 0;}',
  '.dsh-collection-unavailable summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--miu-text-secondary, var(--dsh-launch-text-secondary, #5E564E));}',
  '.dsh-collection-unavailable .dsh-collection-list{margin-top:8px;}',
  '.dsh-collection-progress{padding:10px 12px;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-surface, var(--dsh-launch-surface, #ECE7DF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font-size:12px;line-height:1.5;}',
  '.dsh-collection-footer{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:12px 24px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-sidebar, var(--dsh-launch-sidebar, #F2EFE9));}',
  '.dsh-collection-footer a{color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));font-weight:600;font-size:12px;text-decoration:underline;text-underline-offset:2px;}',
  '.dsh-collection-footer-guide{margin:0;font-size:12px;color:var(--miu-text-muted, var(--dsh-launch-text-muted, #8A8075));}',
  '.dsh-collection-actions{flex:none;display:flex;justify-content:flex-end;flex-wrap:wrap;gap:10px;padding:14px 24px 18px;border-top:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));}',
  '.dsh-collection-button{appearance:none;border-radius:10px;border:1px solid var(--miu-border, var(--dsh-launch-border, #E4DDD3));background:var(--miu-elevated, var(--dsh-launch-elevated, #FFFFFF));color:var(--miu-text, var(--dsh-launch-text, #1C1917));font:inherit;font-size:14px;font-weight:600;padding:9px 16px;cursor:pointer;}',
  '.dsh-collection-button:focus-visible{outline:2px solid var(--miu-primary, var(--dsh-launch-primary, #C4532A));outline-offset:2px;}',
  '.dsh-collection-button-primary{background:var(--miu-primary, var(--dsh-launch-primary, #C4532A));border-color:var(--miu-primary, var(--dsh-launch-primary, #C4532A));color:var(--miu-on-primary, var(--dsh-launch-on-primary, #FFFFFF));}',
  '.dsh-collection-button:disabled{opacity:.5;cursor:not-allowed;}',
  '.dsh-collection-button[hidden],.dsh-collection-notice[hidden],.dsh-collection-conflict[hidden],.dsh-collection-progress[hidden],.dsh-collection-toolbar[hidden],.dsh-collection-unavailable[hidden],.dsh-collection-error[hidden]{display:none !important;}',
  '@media (prefers-color-scheme:dark){.dsh-collection-backdrop{' + DARK_FALLBACK + '}.dsh-collection-card{box-shadow:0 24px 64px rgba(0,0,0,.45);}}',
  '@media (max-width:560px){.dsh-collection-backdrop{padding:12px 10px;}.dsh-collection-card{max-height:none;}.dsh-collection-header,.dsh-collection-body,.dsh-collection-actions,.dsh-collection-footer{padding-left:16px;padding-right:16px;}}',
].join('')

type FakeLikeElement = HTMLElement & {
  value?: string
  checked?: boolean
  disabled?: boolean
  open?: boolean
}

function createElement(doc: Document, tag: string, attributes?: Record<string, string>, text?: string): FakeLikeElement {
  const node = doc.createElement(tag) as FakeLikeElement
  if (attributes !== undefined) {
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'id') {
        node.id = value
        node.setAttribute('id', value)
      } else if (key === 'href' || key === 'value' || key === 'type' || key === 'disabled') {
        node.setAttribute(key, value)
        if (key === 'href' && 'href' in node) (node as HTMLAnchorElement).href = value
        if (key === 'value' && 'value' in node) (node as HTMLInputElement).value = value
        if (key === 'disabled') node.disabled = value !== undefined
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

function setHidden(node: HTMLElement, hidden: boolean): void {
  const fake = node as FakeLikeElement
  fake.hidden = hidden
  if (hidden) node.setAttribute('hidden', '')
  else node.removeAttribute('hidden')
}

function setDisabled(button: HTMLButtonElement, disabled: boolean): void {
  button.disabled = disabled
  if (disabled) button.setAttribute('disabled', '')
  else button.removeAttribute('disabled')
}

function setDetailsOpen(details: HTMLDetailsElement, open: boolean): void {
  const fake = details as unknown as FakeLikeElement
  if (fake.open !== open) fake.open = open
  ;(details as HTMLDetailsElement).open = open
}

interface RowRefs {
  readonly relDir: string
  readonly row: FakeLikeElement
  readonly checkbox: FakeLikeElement
  readonly name: HTMLDivElement
  readonly rel: HTMLDivElement
  readonly desc: HTMLDivElement
  readonly conflictTag: HTMLDivElement
  readonly installedTag: HTMLDivElement
  readonly failedTag: HTMLDivElement
  readonly failedText: HTMLDivElement
  readonly reasonText: HTMLDivElement
  readonly details?: HTMLDetailsElement
  readonly detailsSummary?: HTMLElement
  readonly filesStatus: HTMLDivElement
  readonly filesBox: HTMLDivElement
  filesSignature: string
}

interface CardRefs {
  readonly card: HTMLElement
  readonly badge: HTMLButtonElement
  readonly thirdParty: HTMLElement
  readonly localMount: HTMLElement
  readonly ephemeral: HTMLElement
  readonly truncated: HTMLElement
  readonly conflictBox: HTMLElement
  readonly conflictText: HTMLElement
  readonly overwrite: HTMLInputElement
  readonly checking: HTMLElement
  readonly checkFailed: HTMLElement
  readonly toolbar: HTMLElement
  readonly search: HTMLInputElement
  readonly selectAll: HTMLButtonElement
  readonly summary: HTMLElement
  readonly oversize: HTMLElement
  readonly availableList: HTMLElement
  readonly unavailableSection: HTMLDetailsElement
  readonly unavailableSummary: HTMLElement
  readonly unavailableList: HTMLElement
  readonly rows: Map<string, RowRefs>
  readonly progress: HTMLElement
  readonly errorBox: HTMLElement
  readonly cancel: HTMLButtonElement
  readonly retryFailed: HTMLButtonElement
  readonly openWorkspace: HTMLButtonElement
  readonly install: HTMLButtonElement
}

function createRow(
  doc: Document,
  locale: EarlyAccessLocale,
  row: SkillCollectionRowView,
  state: SkillCollectionViewState,
  options: SkillCollectionModalOptions,
): RowRefs {
  const li = createElement(doc, 'li', {
    class: 'dsh-collection-row',
    'data-miuagent-skill-collection': 'row',
    'data-miuagent-skill-launch': 'collection-row',
    'data-rel-dir': row.relDir,
  }) as FakeLikeElement
  const main = createElement(doc, 'div', { class: 'dsh-collection-row-main' })
  const checkbox = createElement(doc, 'input', {
    type: 'checkbox',
    class: 'dsh-collection-row-check',
    'data-miuagent-skill-collection': 'row-checkbox',
    'aria-label': row.name,
  }) as FakeLikeElement
  checkbox.addEventListener('change', () => {
    options.onToggleSelect(row.relDir, checkbox.checked === true)
  })
  const copy = createElement(doc, 'div', { class: 'dsh-collection-row-copy' })
  const name = createElement(doc, 'div', {
    class: 'dsh-collection-row-name', 'data-miuagent-skill-collection': 'row-name',
  }, row.name) as HTMLDivElement
  const rel = createElement(doc, 'div', {
    class: 'dsh-collection-row-rel', 'data-miuagent-skill-collection': 'row-rel',
  }, row.relDir) as HTMLDivElement
  const desc = createElement(doc, 'div', {
    class: 'dsh-collection-row-desc', 'data-miuagent-skill-collection': 'row-desc',
  }, row.description) as HTMLDivElement
  const tags = createElement(doc, 'div', { class: 'dsh-collection-tags' })
  const conflictTag = createElement(doc, 'span', {
    class: 'dsh-collection-tag', 'data-kind': 'conflict', 'data-miuagent-skill-collection': 'row-conflict-tag',
  }, tr(locale, 'conflictTag')) as HTMLDivElement
  const installedTag = createElement(doc, 'span', {
    class: 'dsh-collection-tag', 'data-kind': 'installed', 'data-miuagent-skill-collection': 'row-installed-tag',
  }, tr(locale, 'installedTag')) as HTMLDivElement
  const failedTag = createElement(doc, 'span', {
    class: 'dsh-collection-tag', 'data-kind': 'failed', 'data-miuagent-skill-collection': 'row-failed-tag',
  }, locale === 'zh' ? '安装失败' : 'Failed') as HTMLDivElement
  appendAll(tags, [conflictTag, installedTag, failedTag])
  const failedText = createElement(doc, 'div', {
    class: 'dsh-collection-row-error', role: 'alert', 'data-miuagent-skill-collection': 'row-error',
  }) as HTMLDivElement
  const reasonText = createElement(doc, 'div', {
    class: 'dsh-collection-row-reason', 'data-miuagent-skill-collection': 'row-unavailable-reason',
  }) as HTMLDivElement
  appendAll(copy, [name, rel, desc, tags, failedText, reasonText])
  appendAll(main, [checkbox, copy])
  li.appendChild(main)

  let details: HTMLDetailsElement | undefined
  let detailsSummary: HTMLElement | undefined
  const filesStatus = createElement(doc, 'div', {
    class: 'dsh-collection-row-rel', 'data-miuagent-skill-collection': 'row-files-status',
  }) as HTMLDivElement
  const filesBox = createElement(doc, 'div', {
    class: 'dsh-collection-files', 'data-miuagent-skill-collection': 'row-files',
  }) as HTMLDivElement
  if (row.kind === 'available') {
    details = createElement(doc, 'details', {
      'data-miuagent-skill-collection': 'row-details',
    }) as HTMLDetailsElement
    detailsSummary = createElement(doc, 'summary', undefined, tr(locale, 'filesToggle', { count: String(row.files.length) }))
    details.appendChild(detailsSummary)
    details.appendChild(filesStatus)
    details.appendChild(filesBox)
    details.addEventListener('toggle', () => {
      const open = (details as HTMLDetailsElement).open === true
      options.onToggleDetails(row.relDir, open)
    })
    li.appendChild(details)
  }
  setHidden(conflictTag, true)
  setHidden(installedTag, true)
  setHidden(failedTag, true)
  setHidden(failedText, true)
  setHidden(reasonText, true)
  void state
  return {
    relDir: row.relDir,
    row: li,
    checkbox,
    name,
    rel,
    desc,
    conflictTag,
    installedTag,
    failedTag,
    failedText,
    reasonText,
    ...(details === undefined ? {} : { details }),
    ...(detailsSummary === undefined ? {} : { detailsSummary }),
    filesStatus,
    filesBox,
    filesSignature: '',
  }
}

function renderLoadedFiles(doc: Document, refs: RowRefs, files: readonly SkillCollectionFile[], skipped: readonly string[], locale: EarlyAccessLocale): void {
  const signature = JSON.stringify([
    files.map(file => [file.path, file.bytes, file.content.length]),
    skipped,
  ])
  if (refs.filesSignature === signature) return
  refs.filesSignature = signature
  refs.filesBox.replaceChildren()
  for (const file of files) {
    const wrap = createElement(doc, 'div', {
      class: 'dsh-collection-file', 'data-miuagent-skill-collection': 'row-file',
    })
    wrap.appendChild(createElement(doc, 'div', {
      class: 'dsh-collection-file-head', 'data-miuagent-skill-collection': 'row-file-head',
    }, `${file.path} · ${formatBytes(file.bytes)}`))
    const pre = createElement(doc, 'pre', { 'data-miuagent-skill-collection': 'row-file-pre' })
    const code = createElement(doc, 'code')
    code.textContent = file.content
    pre.appendChild(code)
    wrap.appendChild(pre)
    refs.filesBox.appendChild(wrap)
  }
  if (skipped.length > 0) {
    refs.filesBox.appendChild(createElement(doc, 'p', {
      class: 'dsh-collection-notice', 'data-miuagent-skill-collection': 'row-skipped',
    }, tr(locale, 'skippedNotice', {
      count: String(skipped.length),
      names: skipped.join(', '),
    })))
  }
}


function buildRefs(
  doc: Document,
  state: SkillCollectionViewState,
  locale: EarlyAccessLocale,
  options: SkillCollectionModalOptions,
  badgeCopied: boolean,
  onCopyBadge: () => void,
): { card: HTMLElement; refs?: CardRefs; root?: HTMLElement } {
  const card = createElement(doc, 'div', {
    class: 'dsh-collection-card', 'data-miuagent-skill-collection': 'card', 'data-miuagent-skill-launch': 'collection-card',
  })
  const header = createElement(doc, 'div', { class: 'dsh-collection-header' })
  if (state.status !== 'ready' || state.collection === undefined) {
    appendAll(header, [
      createElement(doc, 'div', { class: 'dsh-collection-kicker', 'data-miuagent-skill-collection': 'kicker' }, tr(locale, 'kicker')),
      createElement(doc, 'h2', {
        class: 'dsh-collection-title', 'data-miuagent-skill-collection': state.status === 'loading' ? 'loading-title' : 'error-title',
      }, tr(locale, state.status === 'loading' ? 'loadingTitle' : 'errorTitle')),
    ])
    const body = createElement(doc, 'div', { class: 'dsh-collection-body' })
    if (state.status === 'loading') {
      body.appendChild(createElement(doc, 'p', { class: 'dsh-collection-notice' }, tr(locale, 'loadingBody')))
    } else {
      const errorBox = createElement(doc, 'div', {
        class: 'dsh-collection-error', role: 'alert', 'data-miuagent-skill-collection': 'error',
      }, state.error?.message !== undefined && state.error.message !== '' ? state.error.message : (locale === 'zh' ? '合集加载失败' : 'Could not load skill collection'))
      body.appendChild(errorBox)
    }
    const actions = createElement(doc, 'div', { class: 'dsh-collection-actions' })
    const cancel = createElement(doc, 'button', {
      type: 'button', class: 'dsh-collection-button', 'data-miuagent-skill-collection': 'cancel', 'data-miuagent-skill-launch': 'cancel',
    }, tr(locale, state.status === 'loading' ? 'cancel' : 'close')) as HTMLButtonElement
    cancel.addEventListener('click', () => { options.onCancel() })
    actions.appendChild(cancel)
    if (state.status === 'error') {
      const retry = createElement(doc, 'button', {
        type: 'button', class: 'dsh-collection-button dsh-collection-button-primary', 'data-miuagent-skill-collection': 'retry',
      }, tr(locale, 'retry')) as HTMLButtonElement
      retry.addEventListener('click', () => { options.onRetry() })
      actions.appendChild(retry)
    }
    appendAll(card, [header, body, actions])
    return { card }
  }

  const collection = state.collection
  const sourceUrl = collection.dirPath === ''
    ? `https://github.com/${collection.owner}/${collection.repo}/tree/${collection.ref}`
    : `https://github.com/${collection.owner}/${collection.repo}/tree/${collection.ref}/${collection.dirPath}`
  const sourceRow = createElement(doc, 'div', { class: 'dsh-collection-source-row' })
  sourceRow.appendChild(createElement(doc, 'div', {
    class: 'dsh-collection-source', 'data-miuagent-skill-collection': 'source-url',
  }, sourceUrl))
  const badge = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-collection-badge-action',
    'data-miuagent-skill-collection': 'copy-badge',
    title: tr(locale, 'copyBadgeTitle'),
    ...(badgeCopied ? { 'data-copied': 'true' } : {}),
  }, tr(locale, badgeCopied ? 'copiedBadge' : 'copyBadge')) as HTMLButtonElement
  badge.addEventListener('click', () => { onCopyBadge(); options.onCopyBadge?.() })
  sourceRow.appendChild(badge)
  appendAll(header, [
    createElement(doc, 'div', { class: 'dsh-collection-kicker', 'data-miuagent-skill-collection': 'kicker' }, tr(locale, 'kicker')),
    createElement(doc, 'h2', { class: 'dsh-collection-title', 'data-miuagent-skill-collection': 'title' }, tr(locale, 'title', { repo: collection.repo })),
    sourceRow,
  ])

  const body = createElement(doc, 'div', { class: 'dsh-collection-body' })
  const notices = createElement(doc, 'div', { class: 'dsh-collection-notices' })
  const thirdParty = createElement(doc, 'p', {
    class: 'dsh-collection-notice', 'data-miuagent-skill-collection': 'third-party-notice',
  }, tr(locale, 'thirdParty'))
  const localMount = createElement(doc, 'p', {
    class: 'dsh-collection-notice', 'data-miuagent-skill-collection': 'local-mount-notice', 'data-kind': 'warning',
  }, tr(locale, 'localMount'))
  const ephemeral = createElement(doc, 'p', {
    class: 'dsh-collection-notice', 'data-miuagent-skill-collection': 'ephemeral-notice', 'data-kind': 'warning',
  }, tr(locale, 'ephemeral'))
  const truncated = createElement(doc, 'p', {
    class: 'dsh-collection-notice', 'data-kind': 'warning', 'data-miuagent-skill-collection': 'truncated-notice',
  }, truncatedNoticeText(collection, locale))
  appendAll(notices, [thirdParty, localMount, ephemeral, truncated])
  body.appendChild(notices)

  const oversize = createElement(doc, 'div', {
    class: 'dsh-collection-error', role: 'alert', 'data-miuagent-skill-collection': 'oversize-warning',
  }, tr(locale, 'oversize'))

  const conflictBox = createElement(doc, 'div', {
    class: 'dsh-collection-conflict', role: 'alert', 'data-miuagent-skill-collection': 'conflict',
  })
  const conflictText = createElement(doc, 'div', {
    'data-miuagent-skill-collection': 'conflict-message',
  })
  conflictBox.appendChild(conflictText)
  const conflictLabel = createElement(doc, 'label')
  const overwrite = createElement(doc, 'input', {
    type: 'checkbox', 'data-miuagent-skill-collection': 'overwrite-checkbox', 'data-miuagent-skill-launch': 'overwrite-checkbox',
  }) as HTMLInputElement
  overwrite.addEventListener('change', () => { options.onToggleOverwrite(overwrite.checked) })
  conflictLabel.appendChild(overwrite)
  conflictLabel.appendChild(createElement(doc, 'span', undefined, tr(locale, 'overwrite')))
  conflictBox.appendChild(conflictLabel)
  const checking = createElement(doc, 'p', {
    class: 'dsh-collection-notice', 'data-miuagent-skill-collection': 'checking-notice',
  }, tr(locale, 'checking'))
  const checkFailed = createElement(doc, 'div', {
    class: 'dsh-collection-error', role: 'alert', 'data-miuagent-skill-collection': 'check-failed',
  }, tr(locale, 'checkFailed'))

  const showSearch = collection.available.length > SKILL_COLLECTION_DEFAULT_SELECT_MAX
  const showSelectAll = collection.available.length > 1
  const toolbar = createElement(doc, 'div', { class: 'dsh-collection-toolbar' })
  const search = createElement(doc, 'input', {
    type: 'search',
    class: 'dsh-collection-search',
    'data-miuagent-skill-collection': 'search',
    placeholder: tr(locale, 'searchPlaceholder'),
    'aria-label': tr(locale, 'searchPlaceholder'),
    value: state.searchQuery,
    autocomplete: 'off',
  }) as HTMLInputElement
  search.addEventListener('input', () => { options.onSearch(search.value) })
  const selectAll = createElement(doc, 'button', {
    type: 'button', class: 'dsh-collection-button', 'data-miuagent-skill-collection': 'select-all',
  }, tr(locale, 'selectAll', { count: String(state.visibleAvailableCount) })) as HTMLButtonElement
  selectAll.addEventListener('click', () => {
    const current = options.getState()
    options.onSelectVisible(!current.allVisibleSelected)
  })
  const summary = createElement(doc, 'span', {
    class: 'dsh-collection-summary', 'data-miuagent-skill-collection': 'selected-summary',
  })
  appendAll(toolbar, [
    ...(showSearch ? [search] : []),
    ...(showSelectAll ? [selectAll] : []),
    summary,
  ])
  body.appendChild(toolbar)
  body.append(oversize, conflictBox, checking, checkFailed)

  const availableList = createElement(doc, 'ul', {
    class: 'dsh-collection-list', 'data-miuagent-skill-collection': 'available-list',
  })
  const unavailableSection = createElement(doc, 'details', {
    class: 'dsh-collection-unavailable', 'data-miuagent-skill-collection': 'unavailable-details',
  }) as HTMLDetailsElement
  const unavailableSummary = createElement(doc, 'summary', {
    'data-miuagent-skill-collection': 'unavailable-summary',
  })
  unavailableSection.appendChild(unavailableSummary)
  const unavailableList = createElement(doc, 'ul', {
    class: 'dsh-collection-list', 'data-miuagent-skill-collection': 'unavailable-list',
  })
  unavailableSection.appendChild(unavailableList)
  unavailableSection.addEventListener('toggle', () => {
    options.onToggleUnavailable(unavailableSection.open === true)
  })
  const rows = new Map<string, RowRefs>()
  for (const row of state.rows) {
    const refs = createRow(doc, locale, row, state, options)
    rows.set(row.relDir, refs)
    if (row.kind === 'available') availableList.appendChild(refs.row)
    else unavailableList.appendChild(refs.row)
  }
  appendAll(body, [availableList, unavailableSection])

  const progress = createElement(doc, 'div', {
    class: 'dsh-collection-progress', role: 'status', 'data-miuagent-skill-collection': 'progress',
  })
  const errorBox = createElement(doc, 'div', {
    class: 'dsh-collection-error', role: 'alert', 'data-miuagent-skill-collection': 'error',
  })
  body.append(progress, errorBox)

  const footer = createElement(doc, 'div', { class: 'dsh-collection-footer' })
  footer.appendChild(createElement(doc, 'p', {
    class: 'dsh-collection-footer-guide', 'data-miuagent-skill-collection': 'footer-guide',
  }, tr(locale, 'footerGuide')))
  const cloudLink = createElement(doc, 'a', {
    'data-miuagent-skill-collection': 'cloud-sandbox-link',
    href: options.earlyAccessUrl('cloud_sandbox', locale),
    target: '_blank',
    rel: 'noopener noreferrer',
  }, tr(locale, 'cloudSandbox'))
  footer.appendChild(cloudLink)

  const actions = createElement(doc, 'div', { class: 'dsh-collection-actions' })
  const cancel = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-collection-button',
    'data-miuagent-skill-collection': 'cancel',
    'data-miuagent-skill-launch': 'cancel',
  }, tr(locale, 'cancel')) as HTMLButtonElement
  cancel.addEventListener('click', () => { options.onCancel() })
  const retryFailed = createElement(doc, 'button', {
    type: 'button', class: 'dsh-collection-button', 'data-miuagent-skill-collection': 'retry-failed',
  }, tr(locale, 'retryFailed', { count: String(state.failedCount) })) as HTMLButtonElement
  retryFailed.addEventListener('click', () => { options.onRetryFailed() })
  const openWorkspace = createElement(doc, 'button', {
    type: 'button', class: 'dsh-collection-button', 'data-miuagent-skill-collection': 'open-workspace',
  }, tr(locale, 'openWorkspace', { count: String(state.installedCount) })) as HTMLButtonElement
  openWorkspace.addEventListener('click', () => { options.onOpenWorkspace() })
  const install = createElement(doc, 'button', {
    type: 'button',
    class: 'dsh-collection-button dsh-collection-button-primary',
    'data-miuagent-skill-collection': 'install',
    'data-miuagent-skill-launch': 'install',
  }, tr(locale, 'install', { count: String(state.selectedCount) })) as HTMLButtonElement
  install.addEventListener('click', () => {
    if (options.getState().canInstall !== true) return
    options.onInstall()
  })
  appendAll(actions, [cancel, retryFailed, openWorkspace, install])
  appendAll(card, [header, body, footer, actions])

  const refs: CardRefs = {
    card, badge, thirdParty, localMount, ephemeral, truncated, conflictBox, conflictText, overwrite,
    checking, checkFailed, toolbar, search, selectAll, summary, oversize, availableList,
    unavailableSection, unavailableSummary, unavailableList, rows, progress, errorBox,
    cancel, retryFailed, openWorkspace, install,
  }
  return { card, refs }
}

function syncDom(doc: Document, refs: CardRefs, state: SkillCollectionViewState, locale: EarlyAccessLocale, badgeCopied: boolean): void {
  const collection = state.collection
  if (collection === undefined) return
  setHidden(refs.thirdParty, false)
  setHidden(refs.localMount, !state.hasMountedFolders)
  setHidden(refs.ephemeral, !state.ephemeral)
  setHidden(refs.truncated, !collection.truncated)
  refs.truncated.textContent = truncatedNoticeText(collection, locale)
  refs.badge.textContent = tr(locale, badgeCopied ? 'copiedBadge' : 'copyBadge')
  if (badgeCopied) refs.badge.setAttribute('data-copied', 'true')
  else refs.badge.removeAttribute('data-copied')

  const lockConflict = state.lockConflict === true
  setHidden(refs.oversize, !state.oversize)
  setHidden(refs.checking, lockConflict || !state.conflictCheckPending)
  setHidden(refs.checkFailed, !state.conflictCheckFailed)
  setHidden(refs.conflictBox, !state.hasConflictsSelected)
  if (state.hasConflictsSelected) {
    const names = state.rows.filter(row => row.selected && row.exists).map(row => row.name)
    refs.conflictText.textContent = tr(locale, 'conflict', { names: names.join(', ') })
  }
  refs.overwrite.checked = state.overwriteChecked

  const showSearch = collection.available.length > SKILL_COLLECTION_DEFAULT_SELECT_MAX
  const showSelectAll = collection.available.length > 1
  setHidden(refs.toolbar, false)
  setHidden(refs.search, !showSearch)
  if (showSearch && refs.search.value !== state.searchQuery) refs.search.value = state.searchQuery
  setHidden(refs.selectAll, !showSelectAll)
  if (showSelectAll) {
    const selectAllText = state.allVisibleSelected
      ? tr(locale, 'deselectAll')
      : tr(locale, 'selectAll', { count: String(state.visibleAvailableCount) })
    refs.selectAll.textContent = selectAllText
    setDisabled(refs.selectAll, state.installing || state.visibleAvailableCount === 0)
  }
  refs.summary.textContent = tr(locale, 'selectedSummary', {
    selected: String(state.selectedCount),
    bytes: formatBytes(state.selectedKnownBytes),
  })

  let availableVisible = 0
  let unavailableVisible = 0
  for (const row of state.rows) {
    const refsRow = refs.rows.get(row.relDir)
    if (refsRow === undefined) continue
    setHidden(refsRow.row, row.hidden)
    if (!row.hidden) {
      if (row.kind === 'available') availableVisible += 1
      else unavailableVisible += 1
    }
    const selectable = row.kind === 'available' && !state.installing && !row.disabled && !row.installed
    refsRow.checkbox.checked = row.selected
    refsRow.checkbox.disabled = !selectable
    refsRow.checkbox.setAttribute('aria-label', row.name)
    refsRow.name.textContent = row.name
    refsRow.rel.textContent = row.relDir
    refsRow.desc.textContent = row.description
    setHidden(refsRow.conflictTag, !row.exists)
    setHidden(refsRow.installedTag, !row.installed)
    setHidden(refsRow.failedTag, row.failedMessage === undefined || row.failedMessage === '')
    setHidden(refsRow.failedText, row.failedMessage === undefined || row.failedMessage === '')
    refsRow.failedText.textContent = row.failedMessage ?? ''
    setHidden(refsRow.reasonText, row.kind !== 'unavailable')
    if (row.kind === 'unavailable') {
      refsRow.reasonText.textContent = tr(locale, `unavailableReason.${row.reason ?? 'invalid_skill'}`)
      if (row.fileCount !== undefined) {
        refsRow.reasonText.textContent += locale === 'zh'
          ? ` · ${String(row.fileCount)} 个文件 · ${formatBytes(row.knownBytes)}`
          : ` · ${String(row.fileCount)} files · ${formatBytes(row.knownBytes)}`
      }
    }
    if (row.kind === 'available' && refsRow.details !== undefined && refsRow.detailsSummary !== undefined) {
      setDetailsOpen(refsRow.details, row.expanded)
      refsRow.detailsSummary.textContent = tr(locale, 'filesToggle', { count: String(row.files.length) })
      const hasFilesStatus = row.loadingFiles || (row.filesError !== undefined && row.filesError !== '')
      setHidden(refsRow.filesStatus, !hasFilesStatus)
      refsRow.filesStatus.textContent = row.loadingFiles
        ? tr(locale, 'loadingFiles')
        : (row.filesError ?? '')
      if (row.loadedFiles.length > 0) {
        renderLoadedFiles(doc, refsRow, row.loadedFiles, row.loadedSkippedFiles, locale)
      }
    }
  }
  const unavailableTotal = state.rows.filter(row => row.kind === 'unavailable').length
  setHidden(refs.unavailableSection, unavailableTotal === 0)
  setHidden(refs.unavailableList, unavailableVisible === 0)
  if (unavailableTotal > 0) {
    refs.unavailableSummary.textContent = tr(locale, 'unavailableSummary', { count: String(unavailableTotal) })
    setDetailsOpen(refs.unavailableSection, state.unavailableExpanded)
  }

  setHidden(refs.progress, !state.installing && state.installProgress === undefined)
  if (state.installing) {
    refs.progress.textContent = state.installProgress === undefined
      ? tr(locale, 'installing')
      : tr(locale, 'progress', {
        current: String(state.installProgress.current),
        total: String(state.installProgress.total),
        name: state.installProgress.name,
      })
  }
  const failedSelected = state.rows.filter(row => row.kind === 'available' && row.failedMessage !== undefined)
  if (lockConflict) {
    setHidden(refs.errorBox, false)
    refs.errorBox.setAttribute('data-lock-conflict', 'true')
    refs.errorBox.textContent = tr(locale, 'lockConflict')
  } else {
    refs.errorBox.removeAttribute('data-lock-conflict')
    setHidden(refs.errorBox, failedSelected.length === 0)
    if (failedSelected.length > 0) {
      const lines = failedSelected.map(row => `${row.name}: ${row.failedMessage ?? ''}`)
      refs.errorBox.textContent = lines.join(' · ')
    } else {
      refs.errorBox.textContent = ''
    }
  }

  setDisabled(refs.cancel, state.installing)
  setHidden(refs.retryFailed, state.failedCount === 0 || state.installing)
  refs.retryFailed.textContent = tr(locale, 'retryFailed', { count: String(state.failedCount) })
  setDisabled(
    refs.retryFailed,
    state.installing
      || lockConflict
      || state.conflictCheckPending
      || state.conflictCheckFailed
      || (state.hasConflictsSelected && !state.overwriteChecked),
  )
  setHidden(refs.openWorkspace, !(state.installedCount > 0 && !state.installing))
  refs.openWorkspace.textContent = tr(locale, 'openWorkspace', { count: String(state.installedCount) })
  refs.install.textContent = state.preparing && !lockConflict
    ? tr(locale, 'preparing')
    : state.installing
      ? tr(locale, 'installing')
      : tr(locale, 'install', { count: String(state.selectedCount) })
  setDisabled(refs.install, lockConflict || state.preparing || state.installing || !state.canInstall)
  void availableVisible
}

/** Mount the collection review card once; `sync()` updates it in place. */
export function mountSkillCollectionModal(options: SkillCollectionModalOptions): SkillCollectionModalHandle {
  const doc = options.document ?? document
  const existingStyle = doc.getElementById(STYLE_ID)
  if (existingStyle === null) {
    const style = createElement(doc, 'style', { id: STYLE_ID })
    style.textContent = STYLE
    doc.head.appendChild(style)
  }
  const root = doc.getElementById('root')
  const previousInert = root === null ? false : (root as HTMLElement & { inert?: boolean }).inert === true
  if (root !== null) {
    try { (root as HTMLElement & { inert?: boolean }).inert = true } catch { /* ignore */ }
  }
  const backdrop = createElement(doc, 'div', {
    class: 'dsh-collection-backdrop',
    'data-miuagent-skill-collection': 'dialog',
    'data-miuagent-skill-launch': 'collection-dialog',
    role: 'dialog',
    'aria-modal': 'true',
  })
  doc.body.appendChild(backdrop)
  let closed = false
  let badgeCopied = false
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  let currentKey = ''
  let refs: CardRefs | undefined
  const collectionIds = new WeakMap<object, number>()
  let nextCollectionId = 0
  const keyFor = (state: SkillCollectionViewState, locale: EarlyAccessLocale): string => {
    if (state.status !== 'ready' || state.collection === undefined) {
      return `${state.status}:${locale}:${state.error?.code ?? ''}:${state.error?.message ?? ''}`
    }
    let id = collectionIds.get(state.collection)
    if (id === undefined) {
      nextCollectionId += 1
      id = nextCollectionId
      collectionIds.set(state.collection, id)
    }
    return `ready:${locale}:${id}`
  }
  const copyBadge = async (): Promise<void> => {
    const state = options.getState()
    if (state.collection === undefined) return
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return
    try {
      await clipboard.writeText(buildCollectionBadgeMarkdown(state.collection))
    } catch {
      return
    }
    if (closed) return
    badgeCopied = true
    if (copyTimer !== undefined) clearTimeout(copyTimer)
    sync()
    copyTimer = setTimeout(() => {
      copyTimer = undefined
      if (closed) return
      badgeCopied = false
      sync()
    }, 2_000)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    if (options.getState().installing) return
    event.preventDefault?.()
    options.onCancel()
  }
  doc.addEventListener?.('keydown', onKeyDown)
  const unsubscribeLocale = options.subscribeLocale(() => { sync() })

  function sync(): void {
    if (closed) return
    const state = options.getState()
    const locale = options.getLocale()
    const key = keyFor(state, locale)
    if (key !== currentKey) {
      currentKey = key
      const built = buildRefs(doc, state, locale, options, badgeCopied, () => { void copyBadge() })
      refs = built.refs
      backdrop.replaceChildren(built.card)
    }
    if (refs !== undefined) syncDom(doc, refs, options.getState(), options.getLocale(), badgeCopied)
  }
  sync()

  return {
    element: backdrop as unknown as HTMLElement,
    sync,
    close(): void {
      if (closed) return
      closed = true
      if (copyTimer !== undefined) clearTimeout(copyTimer)
      copyTimer = undefined
      try { unsubscribeLocale() } catch { /* ignore */ }
      doc.removeEventListener?.('keydown', onKeyDown)
      backdrop.remove()
      if (root !== null) {
        try { (root as HTMLElement & { inert?: boolean }).inert = previousInert } catch { /* ignore */ }
      }
    },
  }
}
