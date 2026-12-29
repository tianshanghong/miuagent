import '../shared/runtime-polyfills.ts'
/** Minimal page shell: mounts the original dsh web UI and shows at most one of three abnormal banners. */
import { AppWebEntry } from '@deepseek-ai/dsh-client-web'
import { connectWorkerHost } from '@deepseek-ai/dsh-experimental-webworker-runtime/client'
import DshWorker from '../worker/index.ts?worker'
import { VFS_INTEGRITY } from '../generated/vfs-integrity.ts'
import { isDshWebControlFrame, type PageToWorkerFrame, type WorkerToPageFrame } from '../shared/protocol.ts'
import { buildEarlyAccessUrl, buildFeedbackUrl, isSafeFeedbackUrl, type EarlyAccessInterest, type EarlyAccessLocale, type FeedbackSource } from '../shared/early-access.ts'
import type { SkillRunnerController } from './skill-runner.ts'
import { LocalMountManager } from './local-mount.ts'
import { PyodideSandbox } from './pyodide-sandbox.ts'
import { createPdfPageRenderer } from './pdf-renderer.ts'
import { installTunnelBridge, type TunnelBridgeEnv } from './tunnel-bridge.ts'
import { installOAuthCallbackBridge } from './oauth-callback-bridge.ts'
import { McpPageBridge, type BridgeWindow } from './mcp-bridge.ts'
import { LocalBackupClient, type LocalBackupBridge } from './local-backup.ts'
import {
  createUiLocaleController, formatDismissNoticeLabel, formatEphemeralModeBanner,
  formatLockConflictBanner, formatLocalMountUnmountedWarning, formatMcpCorsBanner,
  formatMcpCorsGuideLabel, formatQuotaExhaustedBanner, formatQuotaExhaustedEarlyAccessLabel,
  type UiLocale, type UiLocaleBridge,
} from './i18n.ts'

interface BannerContent {
  readonly message: string
  readonly link?: { readonly label: string; readonly href: string }
}

interface BannerOptions {
  readonly dismissible?: boolean
  readonly origin?: string
  readonly onDismiss?: () => void
}

type BannerRenderer = (locale: UiLocale) => BannerContent

interface ActiveBanner {
  readonly kind: string
  readonly render: BannerRenderer
  readonly dismissible: boolean
  readonly onDismiss?: () => void
}

const uiLocale = createUiLocaleController()
;(window as Window & { __DSH_UI_LOCALE__?: UiLocaleBridge }).__DSH_UI_LOCALE__ = {
  sync: (activeLocale: string) => { uiLocale.sync(activeLocale) },
}

interface SkillRunnerWindowBridge {
  hasPendingLaunch(): boolean
  earlyAccessUrl(interest: EarlyAccessInterest, locale?: EarlyAccessLocale): string
  feedbackUrl(source?: FeedbackSource, locale?: EarlyAccessLocale): string
  registerSessionOpener(opener: (prompt: string) => void | Promise<void>): () => void
}

const initialGhRaw = new URLSearchParams(window.location.search).get('gh')?.trim() ?? ''
let skillLaunchPending = initialGhRaw !== ''
let sessionOpener: ((prompt: string) => void | Promise<void>) | undefined
const sessionOpenerListeners = new Set<() => void>()
let skillController: SkillRunnerController | undefined
let workerConnected = false
const notifySessionOpenerListeners = (): void => {
  for (const listener of [...sessionOpenerListeners]) listener()
}
;(window as Window & { __DSH_SKILL_RUNNER__?: SkillRunnerWindowBridge }).__DSH_SKILL_RUNNER__ = {
  hasPendingLaunch: () => skillLaunchPending,
  earlyAccessUrl: (interest, locale) => buildEarlyAccessUrl(interest, locale ?? uiLocale.getLocale()),
  feedbackUrl: (source, locale) => {
    if (source !== undefined && source !== 'sidebar_menu') return ''
    const resolvedSource: FeedbackSource = source ?? 'sidebar_menu'
    const resolvedLocale = locale ?? uiLocale.getLocale()
    if (resolvedLocale !== 'en' && resolvedLocale !== 'zh') return ''
    const url = buildFeedbackUrl(resolvedSource, resolvedLocale)
    return isSafeFeedbackUrl(url) ? url : ''
  },
  registerSessionOpener: (opener) => {
    sessionOpener = opener
    notifySessionOpenerListeners()
    return () => {
      if (sessionOpener !== opener) return
      sessionOpener = undefined
      notifySessionOpenerListeners()
    }
  },
}
let activeBanner: ActiveBanner | undefined

function ensureBannerStyle(): void {
  if (document.getElementById('dsh-web-banner-style') !== null) return
  const style = document.createElement('style')
  style.id = 'dsh-web-banner-style'
  style.textContent = [
    '#dsh-web-banner{background:#F9EAE3;color:#7C2D12;border-bottom:1px solid #E8C5B5;flex:0 0 auto;}',
    '#dsh-web-banner a{color:inherit;font-weight:600;margin-left:8px;}',
    'body.dsh-has-banner{display:flex;flex-direction:column;height:100%;}',
    'body.dsh-has-banner>#root{flex:1 1 auto;min-height:0;height:auto;}',
    '@media (prefers-color-scheme:dark){#dsh-web-banner{background:#2D1E18;color:#F5D0BC;border-bottom-color:#523428;}}',
  ].join('')
  document.head.appendChild(style)
}

function paintBanner(banner: HTMLDivElement, active: ActiveBanner): void {
  const locale = uiLocale.getLocale()
  const content = active.render(locale)
  const messageSpan = document.createElement('span')
  messageSpan.dataset.bannerMessage = ''
  messageSpan.textContent = content.message
  const children: Node[] = [messageSpan]
  if (content.link !== undefined) {
    const link = document.createElement('a')
    link.href = content.link.href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = content.link.label
    children.push(link)
  }
  if (active.dismissible) {
    const dismiss = document.createElement('button')
    dismiss.type = 'button'
    dismiss.setAttribute('aria-label', formatDismissNoticeLabel(locale))
    dismiss.textContent = '×'
    dismiss.style.cssText = [
      'margin-left:12px', 'border:1px solid currentColor', 'border-radius:4px',
      'background:transparent', 'color:inherit', 'font:inherit', 'line-height:1', 'cursor:pointer',
      'padding:2px 8px',
    ].join(';')
    dismiss.addEventListener('click', () => {
      active.onDismiss?.()
      removeBannerElement(banner)
      if (activeBanner === active) activeBanner = undefined
    })
    children.push(dismiss)
  }
  banner.replaceChildren(...children)
}

function removeBannerElement(banner: HTMLElement): void {
  banner.remove()
  if (document.getElementById('dsh-web-banner') === null) document.body.classList.remove('dsh-has-banner')
}

function showBanner(kind: string, render: BannerRenderer, options?: BannerOptions): void {
  const existing = document.getElementById('dsh-web-banner')
  if (existing !== null && existing.dataset.kind === 'lock-conflict' && kind !== 'lock-conflict') return
  ensureBannerStyle()
  let banner: HTMLDivElement
  if (existing === null) {
    banner = document.createElement('div')
    banner.id = 'dsh-web-banner'
    banner.setAttribute('role', 'status')
    banner.style.cssText = [
      'position:relative', 'z-index:2147483647', 'flex:0 0 auto',
      'padding:8px 14px',
      'font:14px/1.5 \'Inter\',system-ui,-apple-system,"Segoe UI",sans-serif', 'text-align:center',
    ].join(';')
    document.body.prepend(banner)
  } else {
    banner = existing as HTMLDivElement
  }
  banner.dataset.kind = kind
  if (options?.origin === undefined) delete banner.dataset.origin
  else banner.dataset.origin = options.origin
  const active: ActiveBanner = {
    kind,
    render,
    dismissible: options?.dismissible === true,
    ...(options?.onDismiss === undefined ? {} : { onDismiss: options.onDismiss }),
  }
  activeBanner = active
  paintBanner(banner, active)
  document.body.classList.add('dsh-has-banner')
  banner.style.display = 'block'
}

function clearBannerIfKind(kind: string, origin?: string): void {
  const banner = document.getElementById('dsh-web-banner')
  if (banner === null || banner.dataset.kind !== kind) return
  if (origin !== undefined && banner.dataset.origin !== origin) return
  removeBannerElement(banner)
  if (activeBanner?.kind === kind) activeBanner = undefined
}

uiLocale.subscribe(() => {
  if (activeBanner === undefined) return
  const banner = document.getElementById('dsh-web-banner') as HTMLDivElement | null
  if (banner === null || banner.dataset.kind !== activeBanner.kind) {
    activeBanner = undefined
    return
  }
  paintBanner(banner, activeBanner)
})

const dismissedCorsOrigins = new Set<string>()

let unloadGuardActive = false
let reloadBypass = false
const onBeforeUnload = (event: BeforeUnloadEvent): void => {
  event.preventDefault()
  event.returnValue = ''
}
function setBusyGuard(busy: boolean): void {
  if (busy && !reloadBypass) {
    if (!unloadGuardActive) {
      window.addEventListener('beforeunload', onBeforeUnload)
      unloadGuardActive = true
    }
    return
  }
  if (unloadGuardActive) {
    window.removeEventListener('beforeunload', onBeforeUnload)
    unloadGuardActive = false
  }
}

const worker = new DshWorker({ name: 'dsh-host' })
const pyodideSandbox = new PyodideSandbox({
  postToWorker: (frame: PageToWorkerFrame) => { worker.postMessage(frame) },
})
const pdfRenderer = createPdfPageRenderer({
  origin: window.location.origin,
  postToWorker: (frame, transfer) => {
    if (transfer === undefined) worker.postMessage(frame)
    else worker.postMessage(frame, transfer)
  },
})
const localMount = new LocalMountManager({
  postToWorker: (frame: PageToWorkerFrame, transfer?: Transferable[]) => {
    if (transfer === undefined) worker.postMessage(frame)
    else worker.postMessage(frame, transfer)
  },
  onConflict: message => {
    showBanner('local-mount', () => ({ message }), { dismissible: true })
  },
  getLocale: () => uiLocale.getLocale(),
})
const mcpBridge = new McpPageBridge({
  window: window as unknown as BridgeWindow,
  postToWorker: (frame: PageToWorkerFrame) => { worker.postMessage(frame) },
})
const localBackup = new LocalBackupClient({
  postToWorker: (frame: PageToWorkerFrame, transfer?: Transferable[]) => {
    if (transfer === undefined) worker.postMessage(frame)
    else worker.postMessage(frame, transfer)
  },
  reload: () => {
    reloadBypass = true
    setBusyGuard(false)
    window.location.reload()
  },
})

if (initialGhRaw !== '') {
  void import('./skill-runner.ts').then(({ SkillRunnerController: Controller }) => {
    if (skillController !== undefined) return
    const controller = new Controller({
      rawGh: initialGhRaw,
      env: {
        getLocale: () => uiLocale.getLocale(),
        subscribeLocale: listener => uiLocale.subscribe(listener),
        hasMountedFolders: () => localMount.hasMountedFolders(),
        isEphemeral: () => localBackup.isEphemeral(),
        earlyAccessUrl: (interest, locale) => buildEarlyAccessUrl(interest, locale ?? uiLocale.getLocale()),
        postToWorker: frame => { worker.postMessage(frame) },
        clearGhFromUrl: () => {
          const url = new URL(window.location.href)
          url.searchParams.delete('gh')
          window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
        },
        hasSessionOpener: () => sessionOpener !== undefined,
        subscribeSessionOpener: listener => {
          sessionOpenerListeners.add(listener)
          return () => { sessionOpenerListeners.delete(listener) }
        },
        openSkillSession: async (prompt: string) => {
          if (sessionOpener === undefined) throw new Error('Skill session opener is not registered')
          await sessionOpener(prompt)
        },
        onPendingChange: pending => { skillLaunchPending = pending },
      },
    })
    skillController = controller
    controller.mount()
    if (workerConnected) controller.markWorkerReady()
  }).catch((error: unknown) => {
    console.error('dsh-web: failed to load the skill runner', error)
  })
}

worker.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as { t?: unknown; ok?: unknown; message?: unknown; origin?: unknown; root?: unknown; busy?: unknown } | null
  if (data === null || typeof data !== 'object' || typeof data.t !== 'string') return
  if (skillController !== undefined && skillController.handleWorkerFrame(data)) return
  if (data.t === 'dsh-web:ephemeral-mode') {
    localBackup.markEphemeral()
    skillController?.refresh()
    showBanner('ephemeral-mode', locale => ({ message: formatEphemeralModeBanner(locale) }), { dismissible: true })
    return
  }
  if (data.t === 'dsh-web:busy-state') {
    setBusyGuard(data.busy === true)
    return
  }
  if (data.t === 'dsh-web:backup-export-result' || data.t === 'dsh-web:backup-import-result') {
    localBackup.handleWorkerFrame(data as WorkerToPageFrame)
    return
  }
  if (data.t === 'dsh-web:local-mount-warning') {
    const root = typeof data.root === 'string' ? data.root : undefined
    showBanner('local-mount', locale => ({ message: formatLocalMountUnmountedWarning(locale, root) }), { dismissible: true })
    return
  }
  if (data.t === 'dsh-web:mcp-cors-blocked') {
    const origin = typeof data.origin === 'string' ? data.origin : ''
    if (origin !== '' && !dismissedCorsOrigins.has(origin)) {
      showBanner('mcp-cors', locale => ({
        message: formatMcpCorsBanner(origin, locale),
        link: { label: formatMcpCorsGuideLabel(locale), href: locale === 'zh' ? '/zh#extension' : '/#extension' },
      }), {
        dismissible: true,
        origin,
        onDismiss: () => { dismissedCorsOrigins.add(origin) },
      })
    }
    return
  }
  if (data.t === 'dsh-web:mcp-cors-cleared') {
    const origin = typeof data.origin === 'string' && data.origin !== '' ? data.origin : undefined
    if (origin === undefined) dismissedCorsOrigins.clear()
    else dismissedCorsOrigins.delete(origin)
    clearBannerIfKind('mcp-cors', origin)
    return
  }
  if (data.t === 'dsh-web:local-mount-ack') {
    if (data.ok !== false) clearBannerIfKind('local-mount')
    void localMount.handleWorkerFrame(data as WorkerToPageFrame).catch((error: unknown) => {
      console.warn('dsh-web local mount: worker frame failed', error)
    })
    return
  }
  if (data.t === 'dsh-web:local-mount-mutate') {
    void localMount.handleWorkerFrame(data as WorkerToPageFrame).catch((error: unknown) => {
      console.warn('dsh-web local mount: worker frame failed', error)
    })
    return
  }
  if (data.t === 'dsh-web:pyodide-exec' || data.t === 'dsh-web:pyodide-assets'
    || data.t === 'dsh-web:pyodide-kill' || data.t === 'dsh-web:pyodide-error'
    || data.t === 'dsh-web:pyodide-wheels' || data.t === 'dsh-web:pyodide-wheels-error') {
    pyodideSandbox.handleWorkerFrame(data as WorkerToPageFrame)
    return
  }
  if (data.t === 'dsh-web:pdf-request' || data.t === 'dsh-web:pdf-cancel') {
    pdfRenderer.handleFrame(data as WorkerToPageFrame)
    return
  }
  if (data.t === 'dsh-web:mcp-fetch-start' || data.t === 'dsh-web:mcp-fetch-abort') {
    mcpBridge.handleWorkerFrame(data as WorkerToPageFrame)
    return
  }
  if (data.t === 'dsh-web:quota-restored') {
    clearBannerIfKind('quota-exhausted')
    return
  }
  if (data.t === 'dsh-web:quota-exhausted') {
    showBanner('quota-exhausted', locale => ({
      message: formatQuotaExhaustedBanner(locale),
      link: {
        label: formatQuotaExhaustedEarlyAccessLabel(locale),
        href: buildEarlyAccessUrl('managed_credits', locale),
      },
    }), { dismissible: true })
    return
  }
  if (data.t === 'dsh-web:lock-conflict') {
    showBanner('lock-conflict', locale => ({ message: formatLockConflictBanner(locale) }))
  }
})

navigator.storage?.persist?.().catch(() => {})

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') worker.postMessage({ t: 'dsh-web:flush' })
})
window.addEventListener('pagehide', () => { worker.postMessage({ t: 'dsh-web:flush' }) })

// The tunnel's client throws on unknown frame types. Give connectWorkerHost a
// filtered view of the same worker so the shell's own dsh-web:* frames reach
// only the banner listener above.
const tunnelWorker = new Proxy(worker, {
  get(target, property, receiver) {
    if (property === 'addEventListener') {
      return (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type !== 'message') {
          target.addEventListener(type, listener, options)
          return
        }
        target.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { t?: unknown } | null
          if (isDshWebControlFrame(data)) return
          if (typeof listener === 'function') listener.call(target, event)
          else listener.handleEvent(event)
        }, options)
      }
    }
    const value = Reflect.get(target, property, receiver) as unknown
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
  },
}) as Worker

const image = `/vfs/${VFS_INTEGRITY.imageFile}`
try {
  // Detect the optional companion MV3 extension (80ms ping/pong) and notify
  // the Host Worker before the boot init frame is sent.
  await mcpBridge.initialize()
  const { tunnel } = await connectWorkerHost(tunnelWorker, { image })
  installOAuthCallbackBridge(tunnel, { origin: window.location.origin })
  workerConnected = true
  skillController?.markWorkerReady()
  // The session export client uses raw window.fetch / <a download>; route only
  // its same-origin export routes through the Worker tunnel.
  installTunnelBridge(tunnel, {
    window: window as unknown as TunnelBridgeEnv['window'],
    document: document as unknown as TunnelBridgeEnv['document'],
    anchorPrototype: HTMLAnchorElement.prototype as unknown as TunnelBridgeEnv['anchorPrototype'],
    urlApi: {
      createObjectURL: blob => URL.createObjectURL(blob),
      revokeObjectURL: url => { URL.revokeObjectURL(url) },
    },
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  })
  const root = document.getElementById('root')
  if (root === null) throw new Error('web app: missing #root')

  // Chrome/Edge File System Access API: advertise the desktop bridge before
  // any client module reads the injected directory-picker backend. Browsers
  // without showDirectoryPicker keep the existing built-in VFS browser.
  const pickerWindow = window as Window & {
    showDirectoryPicker?: unknown
    __DSH_DIRECTORY_PICKER_BACKEND__?: { readonly kind: 'native' }
    __DSH_DIRECTORY_PICKER__?: { readonly pick: () => Promise<string | null> }
  }
  if (typeof pickerWindow.showDirectoryPicker === 'function') {
    pickerWindow.__DSH_DIRECTORY_PICKER_BACKEND__ = { kind: 'native' }
    pickerWindow.__DSH_DIRECTORY_PICKER__ = { pick: () => localMount.pickAndMount() }
    window.addEventListener('focus', () => { void localMount.syncAll() })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void localMount.syncAll()
    })
  }

  ;(window as Window & { __DSH_LOCAL_BACKUP__?: LocalBackupBridge }).__DSH_LOCAL_BACKUP__ = {
    exportBackup: () => localBackup.exportBackup(),
    importBackup: (file: File) => localBackup.importBackup(file),
    isEphemeral: () => localBackup.isEphemeral(),
  }

  const entry = new AppWebEntry(root)
  await entry.run()

  // The upstream layout projects a fixed product title; keep the independent
  // miuAgent brand in the browser tab as sessions change.
  const syncProductTitle = (): void => {
    const next = document.title.replace(/DeepSeek Harness/g, 'miuAgent')
    if (next !== document.title) document.title = next
  }
  syncProductTitle()
  const titleElement = document.querySelector('title')
  if (titleElement !== null && typeof MutationObserver !== 'undefined') {
    new MutationObserver(syncProductTitle).observe(titleElement, { childList: true, characterData: true, subtree: true })
  }
} catch (error) {
  console.error('dsh-web: failed to start the browser harness', error)
  throw error
}
