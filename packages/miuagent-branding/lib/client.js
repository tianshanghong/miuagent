window.__ModuleLoader__.load({
  id: 'miuagent-branding',
  factory: function (require) {
    var React = require('react')
    var LIGHT = {
      primary: '#C4532A',
      primaryHover: '#A9431E',
      primaryTint: '#F9EAE3',
      onPrimary: '#FFFFFF',
      background: '#FAF8F4',
      sidebar: '#F2EFE9',
      surface: '#ECE7DF',
      elevated: '#FFFFFF',
      text: '#1C1917',
      textSecondary: '#5E564E',
      textMuted: '#8A8075',
      border: '#E4DDD3',
      success: '#266844',
      successBg: '#E8F3EC',
      warning: '#8E5312',
      warningBg: '#FDF2DC',
      error: '#B4322B',
      errorBg: '#FDECEB'
    }
    var DARK = {
      primary: '#E89B73',
      primaryHover: '#F0AE8B',
      primaryTint: '#33231B',
      onPrimary: '#151311',
      background: '#151311',
      sidebar: '#1C1917',
      surface: '#26221E',
      elevated: '#231F1C',
      text: '#F5F2EC',
      textSecondary: '#BDB4AA',
      textMuted: '#8C8278',
      border: '#332D28',
      success: '#8ED0A5',
      successBg: '#1C2E23',
      warning: '#F0C274',
      warningBg: '#342A1B',
      error: '#F49B94',
      errorBg: '#37211F'
    }
    function pair(name) {
      return { light: LIGHT[name], dark: DARK[name] }
    }
    var THEME_OVERRIDES = {
      '--dsw-alias-brand-primary': pair('primary'),
      '--dsw-alias-brand-primary-new-colorprimary-new-color': pair('primary'),
      '--dsw-alias-brand-text': pair('text'),
      '--dsw-alias-button-primary-fill': pair('primary'),
      '--dsw-alias-button-primary-hover': pair('primaryHover'),
      '--dsw-alias-button-primary-dimmed': pair('primaryTint'),
      '--dsw-alias-button-info-fill': pair('primary'),
      '--dsw-alias-button-info-hover': pair('primaryHover'),
      '--dsw-alias-label-primary-foreground': pair('onPrimary'),
      '--dsw-alias-label-primary': pair('text'),
      '--dsw-alias-label-primary-bluish': pair('text'),
      '--dsw-alias-label-primary-dimmed': pair('textMuted'),
      '--dsw-alias-label-secondary': pair('textSecondary'),
      '--dsw-alias-label-tertiary': pair('textMuted'),
      '--dsw-alias-label-caption': pair('textMuted'),
      '--dsw-alias-link': pair('primary'),
      '--dsw-alias-bg-base': pair('background'),
      '--dsw-alias-bg-layer-1': pair('sidebar'),
      '--dsw-alias-bg-layer-2': pair('surface'),
      '--dsw-alias-bg-layer-3': pair('elevated'),
      '--dsw-alias-bg-overlay': pair('elevated'),
      '--dsw-alias-bg-module-platform': pair('sidebar'),
      '--dsw-alias-bg-multi-select': pair('primaryTint'),
      '--dsw-alias-border-l1': pair('border'),
      '--dsw-alias-border-l2': pair('border'),
      '--dsw-alias-border-l3': pair('border'),
      '--dsw-alias-border-l4': pair('border'),
      '--dsw-alias-settings-card-fill': pair('elevated'),
      '--dsw-alias-settings-card-stroke': pair('border'),
      '--dsw-alias-button-elevated-fill': pair('elevated'),
      '--dsw-alias-button-floating-fill': pair('surface'),
      '--dsw-alias-button-floating-hover': pair('primaryTint'),
      '--dsw-alias-button-ghost-active-fill': pair('primaryTint'),
      '--dsw-alias-button-ghost-active-hover': pair('primaryTint'),
      '--dsw-alias-button-ghost-active-border': pair('primary'),
      '--dsw-alias-interactive-bg-active': pair('primaryTint'),
      '--dsw-alias-interactive-bg-hover': pair('primaryTint'),
      '--dsw-alias-interactive-bg-hover-solid': pair('primaryTint'),
      '--dsw-alias-interactive-bg-hover-accent': pair('primaryTint'),
      '--dsw-alias-interactive-bg-hover-danger': pair('errorBg'),
      '--dsw-alias-state-business-primary': pair('primary'),
      '--dsw-alias-state-business-tertiary': pair('primaryTint'),
      '--dsw-alias-state-success-primary': pair('success'),
      '--dsw-alias-state-success-secondary': pair('success'),
      '--dsw-alias-state-success-tertiary': pair('successBg'),
      '--dsw-alias-state-error-primary': pair('error'),
      '--dsw-alias-state-error-secondary': pair('error'),
      '--dsw-alias-state-error-tertiary': pair('errorBg'),
      '--dsw-alias-state-warn-label': pair('warning'),
      '--dsw-alias-state-warn-primary': pair('warning'),
      '--dsw-alias-state-warn-secondary': pair('warning'),
      '--dsw-alias-state-warn-tertiary': pair('warningBg'),
      '--dsw-specific-sidebar-fill': pair('sidebar'),
      '--dsw-specific-sidebar-nav-item-active': pair('primaryTint'),
      '--dsw-specific-sidebar-nav-item-active-accent': pair('primary'),
      '--dsw-specific-input-major': pair('elevated'),
      '--dsw-specific-bubble': pair('surface'),
      '--dsw-specific-bubble-highlight': pair('primaryTint'),
      '--dsw-specific-selector': pair('surface'),
      '--dsw-alias-markdown-code-block': pair('sidebar'),
      '--dsw-alias-markdown-code-block-banner': pair('surface'),
      '--dsw-alias-markdown-inline-code': pair('surface'),
      '--dsw-alias-markdown-tag': pair('primaryTint'),
      '--dsw-alias-menu-icon': pair('textSecondary'),
      '--dsw-alias-menu-group-header-fill': pair('sidebar'),
      '--dsw-menu-surface-fill': pair('elevated'),
      '--dsw-specific-menu': pair('elevated'),
      '--dsw-focus-ring-color': pair('primary'),
      '--dsh-font-family-text-default': {
        light: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif",
        dark: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif"
      },
      '--dsw-font-family-brand': {
        light: "'Newsreader', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', Georgia, serif",
        dark: "'Newsreader', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', Georgia, serif"
      },
      '--miu-primary': pair('primary'),
      '--miu-primary-hover': pair('primaryHover'),
      '--miu-primary-tint': pair('primaryTint'),
      '--miu-on-primary': pair('onPrimary'),
      '--miu-background': pair('background'),
      '--miu-sidebar': pair('sidebar'),
      '--miu-surface': pair('surface'),
      '--miu-elevated': pair('elevated'),
      '--miu-text': pair('text'),
      '--miu-text-secondary': pair('textSecondary'),
      '--miu-text-muted': pair('textMuted'),
      '--miu-border': pair('border'),
      '--miu-success': pair('success'),
      '--miu-success-bg': pair('successBg'),
      '--miu-warning': pair('warning'),
      '--miu-warning-bg': pair('warningBg'),
      '--miu-error': pair('error'),
      '--miu-error-bg': pair('errorBg')
    }
    var STYLES = [
      "@font-face{font-family:'Newsreader';src:url('/fonts/newsreader-latin-500-v1.woff2') format('woff2');font-weight:500;font-style:normal;font-display:swap;}",
      "@font-face{font-family:'Inter';src:url('/fonts/inter-latin-wght-v1.woff2') format('woff2');font-weight:100 900;font-style:normal;font-display:swap;}",
      ".miu-brand-wordmark{font-family:'Newsreader', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', Georgia, serif;font-size:19px;font-weight:500;line-height:22px;letter-spacing:-0.02em;color:var(--miu-text);white-space:nowrap;overflow:visible;padding-bottom:2px;}",
      '.miu-brand-mark{color:var(--miu-primary);display:block;flex:none;}',
      '.miu-hero-mark{transition:transform .18s ease;}',
      '.miu-hero-mark:hover{transform:translateY(-1.5px);}',
      '[data-conversation-content] span:has([data-miuagent-brand="hero-mark"]){flex:0 1 auto;max-width:100%;min-width:0;}',
      '[data-conversation-content] span:has([data-miuagent-brand="hero-mark"]) + span{display:none;}',
      ':has(> [data-presented-files-row]) > span:has(+ [data-presented-files-row]){display:none;}',
      '[data-connectors] > ul:has(> [data-connector]){display:none;}',
      '[data-connectors]:has(> ul > [data-connector]) > div:first-child > h3{display:none;}',
      '.miu-hero-lockup{display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:11px;max-width:100%;}',
      ".miu-hero-headline{font-family:'Newsreader', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', Georgia, serif;font-size:clamp(22px,3.2vw,28px);font-weight:500;line-height:1.25;letter-spacing:-0.02em;color:var(--miu-text);text-wrap:balance;text-align:center;}",
      '@media (prefers-reduced-motion: reduce){.miu-hero-mark{transition:none;}.miu-hero-mark:hover{transform:none;}}',
      '.miu-hero-frame{display:contents;}',
      '.miu-hero-glow{position:absolute;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(ellipse 68% 42% at 50% 0%,var(--miu-primary-tint) 0%,transparent 72%);opacity:.65;}',
      '.miu-hero-footer{position:absolute;bottom:14px;left:16px;right:16px;z-index:1;text-align:center;font-size:12px;color:var(--miu-text-muted);pointer-events:none;}',
      '.miu-hero-footer a{pointer-events:auto;color:inherit;text-decoration:underline;text-underline-offset:2px;}',
      '@media (max-height:540px){.miu-hero-footer{display:none;}}',
      '.miu-backup-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;}',
      '.miu-backup-text{min-width:0;}',
      '.miu-backup-title{font-size:14px;line-height:20px;color:var(--miu-text);}',
      '.miu-backup-desc{margin-top:4px;color:var(--miu-text-secondary);font-size:12px;line-height:18px;}',
      '.miu-backup-actions{display:flex;align-items:center;justify-content:flex-end;flex:none;flex-wrap:wrap;gap:8px;}',
      '.miu-backup-button{appearance:none;border:1px solid var(--miu-border);border-radius:8px;background:var(--miu-elevated);color:var(--miu-text);font:inherit;font-size:13px;line-height:18px;padding:6px 12px;cursor:pointer;}',
      '.miu-backup-button:hover:not(:disabled){background:var(--miu-primary-tint);border-color:var(--miu-primary);}',
      '.miu-backup-button:focus-visible{outline:2px solid var(--miu-primary);outline-offset:2px;}',
      '.miu-backup-button:disabled{opacity:.5;cursor:not-allowed;}',
      '.miu-backup-button-primary{background:var(--miu-primary);border-color:var(--miu-primary);color:var(--miu-on-primary);}',
      '.miu-backup-button-primary:hover:not(:disabled){background:var(--miu-primary-hover);border-color:var(--miu-primary-hover);}',
      '.miu-backup-ephemeral,.miu-backup-note{margin-top:6px;font-size:12px;line-height:18px;}',
      '.miu-backup-ephemeral{color:var(--miu-warning);}',
      '.miu-backup-note[data-kind="status"]{color:var(--miu-success);}',
      '.miu-backup-note[data-kind="alert"]{color:var(--miu-error);}',
      '@media (max-width:640px){.miu-backup-row{flex-direction:column;align-items:stretch;gap:12px;}.miu-backup-actions{justify-content:flex-start;}}',
      '.miu-launcher-root{flex:1;min-width:0;}',
      '.miu-launcher-trigger{user-select:none;display:flex;align-items:center;width:100%;height:44px;gap:8px;padding:6px 8px;border:0;box-sizing:border-box;border-radius:10px;background:transparent;color:var(--miu-text);font:inherit;font-size:14px;cursor:pointer;}',
      '.miu-launcher-trigger:hover{background-color:var(--miu-primary-tint);}',
      '.miu-launcher-trigger:focus-visible{outline:2px solid var(--miu-primary);outline-offset:2px;}',
      '.miu-launcher-trigger[data-collapsed="true"]{width:36px;height:36px;justify-content:center;gap:0;padding:0;}',
      '.miu-launcher-trigger-icon{display:flex;align-items:center;justify-content:center;flex:none;color:var(--miu-text-secondary);}',
      '.miu-launcher-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.miu-launcher-menu{box-sizing:border-box;min-width:140px;max-width:280px;padding:4px;border:1px solid var(--miu-border);border-radius:10px;background:var(--miu-elevated);color:var(--miu-text);box-shadow:0 12px 32px rgba(28,25,23,.18);}',
      '.miu-launcher-item{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:var(--miu-text);font:inherit;font-size:14px;line-height:22px;text-align:left;text-decoration:none;cursor:pointer;}',
      '.miu-launcher-item:hover:not(:disabled){background-color:var(--miu-primary-tint);}',
      '.miu-launcher-item:focus-visible{outline:2px solid var(--miu-primary);outline-offset:-2px;background-color:var(--miu-primary-tint);}',
      '.miu-launcher-item:disabled{color:var(--miu-text-secondary);opacity:.55;cursor:not-allowed;}',
      '@supports not (top: anchor(bottom)){body > [data-menu-material="translucent"][role="menu"], body > [data-menu-material="translucent"][data-menu-popup]{top:auto;bottom:16px;left:12px;right:12px;margin-inline:auto;max-width:min(360px,calc(100vw - 24px));}}',
      '.miu-welcome-backdrop{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(28,25,23,.42);}',
      '.miu-welcome-card{width:min(600px,100%);max-height: calc(100dvh - 32px); display: flex; flex-direction: column;background:var(--miu-elevated);color:var(--miu-text);border:1px solid var(--miu-border);border-radius:18px;box-shadow:0 24px 64px rgba(28,25,23,.24);overflow:hidden;}',
      '.miu-welcome-header{display:flex;align-items:flex-start;gap:14px;padding:24px 24px 12px;flex:none;}',
      '.miu-welcome-mark{color:var(--miu-primary);margin-top:2px;}',
      ".miu-welcome-title{margin:0;font-family:'Newsreader', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'STSong', 'PingFang SC', 'Microsoft YaHei', Georgia, serif;font-size:26px;font-weight:500;line-height:1.2;letter-spacing:-0.02em;color:var(--miu-text);}",
      '.miu-welcome-subtitle{margin:6px 0 0;color:var(--miu-text-secondary);font-size:14px;line-height:22px;}',
      '.miu-welcome-body{flex: 1 1 auto; min-height: 0; overflow-y: auto;padding:4px 24px 12px;}',
      '.miu-welcome-features{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:12px;}',
      '.miu-welcome-feature{border:1px solid var(--miu-border);background:var(--miu-background);border-radius:12px;padding:12px 14px;}',
      '.miu-welcome-feature-title{margin:0 0 4px;color:var(--miu-text);font-size:14px;font-weight:600;line-height:20px;}',
      '.miu-welcome-feature-body{margin:0;color:var(--miu-text-secondary);font-size:13px;line-height:20px;}',
      '.miu-welcome-feature-body a{color:var(--miu-primary);font-weight:600;text-decoration:underline;text-underline-offset:2px;}',
      '.miu-welcome-actions{flex: none;padding:12px 24px 20px;display:flex;justify-content:flex-end;}',
      '.miu-welcome-continue{appearance:none;border:1px solid var(--miu-primary);border-radius:10px;background:var(--miu-primary);color:var(--miu-on-primary);font:inherit;font-size:14px;font-weight:600;line-height:20px;padding:10px 22px;cursor:pointer;}',
      '.miu-welcome-continue:hover{background:var(--miu-primary-hover);border-color:var(--miu-primary-hover);}',
      '.miu-welcome-continue:focus-visible{outline:2px solid var(--miu-primary);outline-offset:2px;}',
      '@media (max-width:480px){.miu-welcome-header{padding:20px 18px 10px;}.miu-welcome-body{padding:4px 18px 10px;}.miu-welcome-actions{padding:10px 18px 16px;}.miu-welcome-continue{width:100%;}}'
    ].join('\n')
    var BRAND_PATH = 'M9.5 3 H22.5 A6.5 6.5 0 0 1 29 9.5 V22.5 A6.5 6.5 0 0 1 22.5 29 H9.5 A6.5 6.5 0 0 1 3 22.5 V9.5 A6.5 6.5 0 0 1 9.5 3 Z M8.8 11.2 L15 8.8 L15 20.8 L8.8 23.2 Z M17 8.8 L23.2 11.2 L23.2 23.2 L17 20.8 Z'
    function markSvg(size, brand, className) {
      return React.createElement('svg', {
        viewBox: '0 0 32 32',
        width: size,
        height: size,
        className: className,
        'data-miuagent-brand': brand,
        'aria-hidden': 'true',
        focusable: 'false'
      }, React.createElement('path', {
        d: BRAND_PATH,
        fill: 'currentColor',
        fillRule: 'evenodd'
      }))
    }
    function SidebarBrandMark(props) {
      var size = props && typeof props.size === 'number' ? props.size : 20
      return markSvg(size, 'mark', 'miu-brand-mark')
    }
    function SidebarBrandName() {
      return React.createElement('span', {
        className: 'miu-brand-wordmark',
        'data-miuagent-brand': 'wordmark'
      }, 'miuAgent')
    }
    function HeroBrandMark(props) {
      var headline = props && typeof props.t === 'function' ? props.t('heroHeadline') : 'Your workspace, right in the browser.'
      return React.createElement('span', {
        className: 'miu-hero-lockup',
        'data-miuagent-brand': 'hero-mark'
      },
      markSvg(30, 'hero-icon', 'miu-brand-mark miu-hero-mark'),
      React.createElement('span', {
        className: 'miu-hero-headline',
        'data-miuagent-brand': 'hero-headline'
      }, headline))
    }
    var FOOTER_FALLBACK = {
      'footer.tagline': 'Local-first in your browser',
      'footer.about': 'About',
      'footer.extension': 'Companion Extension',
      'footer.cloudSandbox': 'Cloud Sandbox Pro'
    }
    var FOOTER_HREF_FALLBACK = {
      aboutHref: '/',
      extensionHref: '/#extension'
    }
    function footerText(props, key) {
      var value = props && typeof props.t === 'function' ? props.t(key) : key
      return typeof value === 'string' && value !== key ? value : (FOOTER_FALLBACK[key] || key)
    }
    function footerHref(props, key) {
      var value = props && typeof props.t === 'function' ? props.t(key) : key
      return typeof value === 'string' && value !== key ? value : (FOOTER_HREF_FALLBACK[key] || '/')
    }
    function HeroFrame(props) {
      var isHero = props !== null && props !== undefined && props.hero === true
      var tagline = footerText(props, 'footer.tagline')
      var heroLocale = tagline === DICTIONARIES.zh['footer.tagline'] ? 'zh' : 'en'
      var skillBridge = typeof window !== 'undefined' ? window.__DSH_SKILL_RUNNER__ : undefined
      var cloudSandboxUrl = skillBridge && typeof skillBridge.earlyAccessUrl === 'function'
        ? skillBridge.earlyAccessUrl('cloud_sandbox', heroLocale)
        : ''
      return React.createElement('div', {
        className: 'miu-hero-frame',
        'data-miuagent-brand': 'hero-frame'
      },
      isHero ? React.createElement('div', { className: 'miu-hero-glow', 'aria-hidden': 'true' }) : null,
      props ? props.children : null,
      isHero ? React.createElement('div', {
        className: 'miu-hero-footer',
        'data-miuagent-brand': 'hero-footer'
      },
      'miuAgent · ' + tagline + ' · ',
      React.createElement('a', { href: footerHref(props, 'aboutHref'), target: '_blank', rel: 'noopener noreferrer' }, footerText(props, 'footer.about')),
      ' · ',
      React.createElement('a', { href: footerHref(props, 'extensionHref'), target: '_blank', rel: 'noopener noreferrer' }, footerText(props, 'footer.extension')),
      cloudSandboxUrl ? ' · ' : null,
      cloudSandboxUrl ? React.createElement('a', {
        href: cloudSandboxUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-miuagent-brand': 'hero-cloud-sandbox'
      }, footerText(props, 'footer.cloudSandbox')) : null) : null)
    }
    var BACKUP_FALLBACK = {
      'backup.title': 'Local backup',
      'backup.description': 'Export or restore all sessions, workspaces, and settings (.tar.gz). API keys, MCP secrets, and mounted /dsh/local folders are not included.',
      'backup.export': 'Export backup',
      'backup.exporting': 'Exporting…',
      'backup.import': 'Import backup',
      'backup.importing': 'Importing…',
      'backup.importConfirm': 'Importing this backup will overwrite all current sessions, workspaces, and settings, then reload the page. API keys and MCP secrets are not affected. Continue?',
      'backup.downloaded': 'Backup downloaded',
      'backup.ephemeral': 'Restore is unavailable in private/ephemeral mode.'
    }
    function backupErrorText(error) {
      return error && typeof error.message === 'string' ? error.message : String(error)
    }
    function LocalBackupRow(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      function tr(key) {
        var value = t(key)
        return typeof value === 'string' && value !== key ? value : (BACKUP_FALLBACK[key] || key)
      }
      var busyHook = React.useState(null)
      var busy = busyHook[0]
      var setBusy = busyHook[1]
      var noteHook = React.useState(null)
      var note = noteHook[0]
      var setNote = noteHook[1]
      var fileRef = React.useRef(null)
      var bridge = typeof window !== 'undefined' ? window.__DSH_LOCAL_BACKUP__ : undefined
      var ephemeral = Boolean(bridge && typeof bridge.isEphemeral === 'function' && bridge.isEphemeral())

      function runExport() {
        if (busy) return
        var active = typeof window !== 'undefined' ? window.__DSH_LOCAL_BACKUP__ : undefined
        if (!active || typeof active.exportBackup !== 'function') {
          setNote({ kind: 'alert', text: 'Local backup bridge is unavailable' })
          return
        }
        setNote(null)
        setBusy('export')
        Promise.resolve().then(function () {
          return active.exportBackup()
        }).then(function () {
          setNote({ kind: 'status', text: tr('backup.downloaded') })
          setBusy(null)
        }, function (error) {
          setNote({ kind: 'alert', text: backupErrorText(error) })
          setBusy(null)
        })
      }

      function runImportClick() {
        if (busy || ephemeral) return
        var input = fileRef.current
        if (input && typeof input.click === 'function') input.click()
      }

      function runImportChange(event) {
        var input = event && event.target
        var file = input && input.files && input.files[0]
        if (input) input.value = ''
        if (!file || busy) return
        var confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(tr('backup.importConfirm'))
          : false
        if (!confirmed) return
        var active = typeof window !== 'undefined' ? window.__DSH_LOCAL_BACKUP__ : undefined
        if (!active || typeof active.importBackup !== 'function') {
          setNote({ kind: 'alert', text: 'Local backup bridge is unavailable' })
          return
        }
        setNote(null)
        setBusy('import')
        Promise.resolve().then(function () {
          return active.importBackup(file)
        }).then(function () {
          setBusy(null)
        }, function (error) {
          setNote({ kind: 'alert', text: backupErrorText(error) })
          setBusy(null)
        })
      }

      var exportLabel = busy === 'export' ? tr('backup.exporting') : tr('backup.export')
      var importLabel = busy === 'import' ? tr('backup.importing') : tr('backup.import')
      return React.createElement('div', {
        className: 'miu-backup-row',
        'data-miuagent-backup': 'row'
      },
      React.createElement('div', { className: 'miu-backup-text' },
        React.createElement('div', { className: 'miu-backup-title' }, tr('backup.title')),
        React.createElement('div', { className: 'miu-backup-desc' }, tr('backup.description')),
        ephemeral ? React.createElement('div', {
          className: 'miu-backup-ephemeral',
          role: 'status'
        }, tr('backup.ephemeral')) : null,
        note ? React.createElement('div', {
          className: 'miu-backup-note',
          role: note.kind === 'alert' ? 'alert' : 'status',
          'data-kind': note.kind
        }, note.text) : null),
      React.createElement('div', { className: 'miu-backup-actions' },
        React.createElement('button', {
          type: 'button',
          className: 'miu-backup-button miu-backup-button-primary',
          disabled: busy !== null,
          onClick: runExport
        }, exportLabel),
        React.createElement('button', {
          type: 'button',
          className: 'miu-backup-button',
          disabled: busy !== null || ephemeral,
          onClick: runImportClick
        }, importLabel),
        React.createElement('input', {
          ref: fileRef,
          type: 'file',
          accept: '.tar.gz,.tgz,application/gzip,application/x-gzip',
          style: { display: 'none' },
          'aria-hidden': 'true',
          tabIndex: -1,
          onChange: runImportChange
        })))
    }
    var WELCOME_VERSION = '2026-12-25.1'
    var WELCOME_STORAGE_KEY = 'miuagent.welcomeVersion'
    var sessionWelcomeAck = false
    function getWelcomeStorage() {
      try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
        if (typeof localStorage !== 'undefined') return localStorage
      } catch (error) {
        return null
      }
      return null
    }
    function isWelcomeAcknowledged() {
      if (sessionWelcomeAck) return true
      try {
        var storage = getWelcomeStorage()
        if (storage && storage.getItem(WELCOME_STORAGE_KEY) === WELCOME_VERSION) {
          sessionWelcomeAck = true
          return true
        }
      } catch (error) {
        return false
      }
      return false
    }
    function acknowledgeWelcome() {
      sessionWelcomeAck = true
      try {
        var storage = getWelcomeStorage()
        if (storage) storage.setItem(WELCOME_STORAGE_KEY, WELCOME_VERSION)
      } catch (error) {
        // Storage may be blocked in restricted WebViews; the session flag still suppresses re-open.
      }
    }
    function getReactDom() {
      try {
        return require('react-dom')
      } catch (error) {
        return null
      }
    }
    function WelcomeModal(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      function tr(key) {
        var value = t(key)
        return typeof value === 'string' && value !== key ? value : (DICTIONARIES.en[key] || key)
      }
      var skillBridge = typeof window !== 'undefined' ? window.__DSH_SKILL_RUNNER__ : undefined
      var pendingSkillLaunch = Boolean(skillBridge && typeof skillBridge.hasPendingLaunch === 'function' && skillBridge.hasPendingLaunch())
      var ackHook = React.useState(function () { return pendingSkillLaunch || isWelcomeAcknowledged() })
      var acknowledged = ackHook[0]
      var setAcknowledged = ackHook[1]
      var inertRef = React.useRef(null)
      var completedRef = React.useRef(false)
      function completeOnce() {
        if (completedRef.current) return
        completedRef.current = true
        if (props && typeof props.complete === 'function') props.complete()
      }
      function restoreInert() {
        var entry = inertRef.current
        if (entry && entry.root) {
          try { entry.root.inert = entry.previous } catch (error) {}
        }
        inertRef.current = null
      }
      React.useEffect(function () {
        if (acknowledged) {
          if (pendingSkillLaunch) acknowledgeWelcome()
          completeOnce()
          return function () {}
        }
        var root = typeof document !== 'undefined' && typeof document.getElementById === 'function'
          ? document.getElementById('root')
          : null
        if (root) {
          var previous = root.inert
          inertRef.current = { root: root, previous: previous }
          try { root.inert = true } catch (error) {}
        }
        return function () { restoreInert() }
      }, [acknowledged])
      if (acknowledged) return null

      function closeWelcome() {
        acknowledgeWelcome()
        restoreInert()
        setAcknowledged(true)
        completeOnce()
      }

      var featureKeys = [
        ['welcome.feature1.title', 'welcome.feature1.body'],
        ['welcome.feature2.title', 'welcome.feature2.body'],
        ['welcome.feature3.title', 'welcome.feature3.body'],
        ['welcome.feature4.title', 'welcome.feature4.body']
      ]
      var featureNodes = featureKeys.map(function (keys, index) {
        var body = tr(keys[1])
        var bodyChildren = [body]
        if (index === 3) {
          bodyChildren.push(' ', React.createElement('a', {
            href: tr('aboutHref'),
            target: '_blank',
            rel: 'noopener noreferrer'
          }, tr('welcome.about')))
        }
        return React.createElement('li', {
          className: 'miu-welcome-feature',
          key: keys[0]
        },
        React.createElement('div', { className: 'miu-welcome-feature-title' }, tr(keys[0])),
        React.createElement('div', { className: 'miu-welcome-feature-body' }, bodyChildren))
      })
      var dialog = React.createElement('div', {
        className: 'miu-welcome-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'miuagent-welcome-title',
        'data-miuagent-welcome': 'dialog'
      },
      React.createElement('div', { className: 'miu-welcome-card' },
        React.createElement('div', { className: 'miu-welcome-header' },
          markSvg(30, 'welcome-mark', 'miu-brand-mark miu-welcome-mark'),
          React.createElement('div', null,
            React.createElement('h2', {
              id: 'miuagent-welcome-title',
              className: 'miu-welcome-title'
            }, tr('welcome.title')),
            React.createElement('p', { className: 'miu-welcome-subtitle' }, tr('welcome.subtitle')))),
        React.createElement('div', { className: 'miu-welcome-body' },
          React.createElement('ul', { className: 'miu-welcome-features' }, featureNodes)),
        React.createElement('div', { className: 'miu-welcome-actions' },
          React.createElement('button', {
            type: 'button',
            className: 'miu-welcome-continue',
            'data-miuagent-welcome': 'continue',
            onClick: closeWelcome
          }, tr('welcome.continue')))))
      var reactDom = getReactDom()
      if (reactDom && typeof reactDom.createPortal === 'function'
        && typeof document !== 'undefined' && document.body) {
        return reactDom.createPortal(dialog, document.body)
      }
      return dialog
    }
    function launcherIcon() {
      return React.createElement('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 14 14',
        fill: 'none',
        'aria-hidden': 'true'
      },
      React.createElement('circle', { cx: 3, cy: 7, r: 1.15, fill: 'currentColor' }),
      React.createElement('circle', { cx: 7, cy: 7, r: 1.15, fill: 'currentColor' }),
      React.createElement('circle', { cx: 11, cy: 7, r: 1.15, fill: 'currentColor' }))
    }
    function SidebarLauncherMenu(props) {
      var safeProps = props || {}
      var t = typeof safeProps.t === 'function' ? safeProps.t : function (key) { return key }
      function tr(key) {
        var value = t(key)
        if (typeof value === 'string' && value !== key) return value
        var fallback = DICTIONARIES && DICTIONARIES.en ? DICTIONARIES.en[key] : undefined
        return typeof fallback === 'string' ? fallback : key
      }
      var openHook = React.useState(false)
      var open = openHook[0]
      var setOpen = openHook[1]
      var triggerRef = React.useRef(null)
      var menuRef = React.useRef(null)
      var settingsOpen = Boolean(safeProps.settingsOpen)
      var wide = safeProps.wide !== false

      React.useEffect(function () {
        if (settingsOpen) setOpen(false)
      }, [settingsOpen])

      React.useEffect(function () {
        if (!open) return function () {}
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return function () {}
        }
        function handlePointerDown(event) {
          var target = event && event.target
          var triggerEl = triggerRef.current
          var menuEl = menuRef.current
          if (triggerEl && typeof triggerEl.contains === 'function' && triggerEl.contains(target)) return
          if (menuEl && typeof menuEl.contains === 'function' && menuEl.contains(target)) return
          setOpen(false)
        }
        function handleKeyDown(event) {
          if (!event || event.key !== 'Escape') return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          setOpen(false)
          var triggerEl = triggerRef.current
          if (triggerEl && typeof triggerEl.focus === 'function') triggerEl.focus()
        }
        document.addEventListener('pointerdown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown)
        return function () {
          if (typeof document.removeEventListener === 'function') {
            document.removeEventListener('pointerdown', handlePointerDown, true)
            document.removeEventListener('keydown', handleKeyDown)
          }
        }
      }, [open])

      var effectiveOpen = Boolean(open) && !settingsOpen

      function handleTriggerClick() {
        setOpen(function (value) { return settingsOpen ? false : !value })
      }

      function handleSettings() {
        setOpen(false)
        var triggerEl = triggerRef.current
        if (triggerEl && typeof triggerEl.focus === 'function') triggerEl.focus()
        if (typeof safeProps.openSettings === 'function') safeProps.openSettings()
      }

      function readFeedbackUrl() {
        var bridge = typeof window !== 'undefined' ? window.__DSH_SKILL_RUNNER__ : undefined
        if (!bridge || typeof bridge.feedbackUrl !== 'function') return ''
        var url
        try {
          url = bridge.feedbackUrl('sidebar_menu')
        } catch (error) {
          return ''
        }
        if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return ''
        return url
      }

      function menuStyle() {
        var style = {
          position: 'fixed',
          zIndex: 2147483640,
          minWidth: '140px',
          maxWidth: '280px'
        }
        var triggerEl = triggerRef.current
        var rect = null
        if (triggerEl && typeof triggerEl.getBoundingClientRect === 'function') {
          try { rect = triggerEl.getBoundingClientRect() } catch (error) { rect = null }
        }
        var viewportWidth = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0
        var viewportHeight = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0
        if (rect) {
          var maxLeft = viewportWidth > 0 ? Math.max(8, viewportWidth - 288) : rect.left
          style.left = Math.max(8, Math.min(rect.left, maxLeft)) + 'px'
          if (viewportHeight > 0) {
            style.bottom = Math.max(8, viewportHeight - rect.top + 6) + 'px'
          } else {
            style.top = Math.max(8, rect.top - 6) + 'px'
            style.transform = 'translateY(-100%)'
          }
        } else {
          style.left = '12px'
          style.bottom = '60px'
        }
        return style
      }

      var trigger = React.createElement('button', {
        ref: triggerRef,
        type: 'button',
        className: 'miu-launcher-trigger',
        'data-miuagent-launcher': 'trigger',
        'data-collapsed': wide ? 'false' : 'true',
        'aria-label': tr('launcher.menu'),
        'aria-haspopup': 'menu',
        'aria-expanded': effectiveOpen,
        onClick: handleTriggerClick
      },
      React.createElement('span', { className: 'miu-launcher-trigger-icon' }, launcherIcon()),
      wide ? React.createElement('span', { className: 'miu-launcher-trigger-label' }, tr('launcher.more')) : null)

      var root = React.createElement('div', {
        className: 'miu-launcher-root',
        'data-miuagent-launcher': 'root'
      }, trigger)
      if (!effectiveOpen) return root

      var feedbackUrl = readFeedbackUrl()
      var feedbackItem = feedbackUrl
        ? React.createElement('a', {
          className: 'miu-launcher-item',
          role: 'menuitem',
          href: feedbackUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          'data-miuagent-launcher': 'feedback',
          onClick: function () { setOpen(false) }
        }, tr('launcher.feedback'))
        : React.createElement('button', {
          className: 'miu-launcher-item',
          type: 'button',
          role: 'menuitem',
          disabled: true,
          'aria-disabled': 'true',
          'data-miuagent-launcher': 'feedback'
        }, tr('launcher.feedback'))
      var menu = React.createElement('div', {
        ref: menuRef,
        role: 'menu',
        className: 'miu-launcher-menu',
        'data-miuagent-launcher': 'menu',
        'aria-label': tr('launcher.menu'),
        style: menuStyle()
      },
      React.createElement('button', {
        className: 'miu-launcher-item',
        type: 'button',
        role: 'menuitem',
        'data-miuagent-launcher': 'settings',
        onClick: handleSettings
      }, tr('launcher.settings')),
      feedbackItem)
      var reactDom = getReactDom()
      if (reactDom && typeof reactDom.createPortal === 'function'
        && typeof document !== 'undefined' && document.body) {
        return React.createElement(React.Fragment, null, root, reactDom.createPortal(menu, document.body))
      }
      return React.createElement(React.Fragment, null, root, menu)
    }
    var DICTIONARIES = {
      en: {
        heroHeadline: 'Your workspace, right in the browser.',
        'welcome.title': 'Welcome to miuAgent',
        'welcome.subtitle': 'Your local-first AI workspace running directly in the browser — no account required.',
        'welcome.feature1.title': 'Ready to use with private key isolation',
        'welcome.feature1.body': 'Start immediately with the daily free allowance, or enter your own DeepSeek API key in Settings → Models. It stays isolated in this device\'s private vault and the agent cannot read it.',
        'welcome.feature2.title': 'Local files, terminal, and Python sandbox',
        'welcome.feature2.body': 'OPFS local storage, a POSIX terminal, and a Pyodide python3 sandbox; on desktop Chrome/Edge, add a workspace to mount a real local folder.',
        'welcome.feature3.title': 'Remote MCP extensions',
        'welcome.feature3.body': 'Configure Streamable HTTP MCP servers in Plugins → Connectors. CORS-enabled servers connect directly; servers without CORS can use the Companion extension.',
        'welcome.feature4.title': 'Backup and export anytime',
        'welcome.feature4.body': 'Export or restore a .tar.gz in Settings → General → Local backup. Learn more at',
        'welcome.about': 'About',
        'welcome.continue': 'Continue',
        aboutHref: '/',
        extensionHref: '/#extension',
        'footer.tagline': 'Local-first in your browser',
        'footer.about': 'About',
        'footer.extension': 'Companion Extension',
        'footer.cloudSandbox': 'Cloud Sandbox Pro',
        'backup.title': 'Local backup',
        'backup.description': 'Export or restore all sessions, workspaces, and settings (.tar.gz). API keys, MCP secrets, and mounted /dsh/local folders are not included.',
        'backup.export': 'Export backup',
        'backup.exporting': 'Exporting…',
        'backup.import': 'Import backup',
        'backup.importing': 'Importing…',
        'backup.importConfirm': 'Importing this backup will overwrite all current sessions, workspaces, and settings, then reload the page. API keys and MCP secrets are not affected. Continue?',
        'backup.downloaded': 'Backup downloaded',
        'backup.ephemeral': 'Restore is unavailable in private/ephemeral mode.',
        'launcher.menu': 'More menu',
        'launcher.more': 'More',
        'launcher.settings': 'Settings',
        'launcher.feedback': 'Feedback'
      },
      zh: {
        heroHeadline: '就在浏览器里的本地工作台',
        'welcome.title': '欢迎使用 miuAgent',
        'welcome.subtitle': '无需注册登录，直接在浏览器本地运行的 AI 工作台。',
        'welcome.feature1.title': '开箱即用与隐私隔离',
        'welcome.feature1.body': '每日免费体验额度，直接输入即可开始；也可在 Settings → Models 填入自有 DeepSeek API Key，本机 Vault 隔离存储，Agent 无法读取。',
        'welcome.feature2.title': '本地文件、终端与 Python 沙盒',
        'welcome.feature2.body': 'OPFS 本地存储、POSIX 终端、Pyodide python3 沙盒；桌面 Chrome/Edge 添加工作区即可挂载本机目录。',
        'welcome.feature3.title': '远端 MCP 扩展',
        'welcome.feature3.body': '在 Plugins → Connectors 配置 Streamable HTTP MCP；支持 CORS 直连，无 CORS 可配合伴生扩展。',
        'welcome.feature4.title': '随时备份与导出',
        'welcome.feature4.body': '在 Settings → General → Local backup 导出/恢复 .tar.gz。了解更多请查看',
        'welcome.about': '关于',
        'welcome.continue': '开始使用',
        aboutHref: '/zh',
        extensionHref: '/zh#extension',
        'footer.tagline': '浏览器本地运行',
        'footer.about': '关于',
        'footer.extension': '伴生扩展',
        'footer.cloudSandbox': 'Cloud Sandbox Pro',
        'backup.title': '本地备份',
        'backup.description': '导出或恢复全部会话、工作区与设置（.tar.gz）。不包含 API Key、MCP 密钥及本地挂载目录 /dsh/local。',
        'backup.export': '导出备份',
        'backup.exporting': '导出中…',
        'backup.import': '导入备份',
        'backup.importing': '导入中…',
        'backup.importConfirm': '导入备份将覆盖当前全部会话、工作区和设置，完成后自动刷新页面（不影响 API Key 与 MCP 密钥）。确定继续吗？',
        'backup.downloaded': '备份已下载',
        'backup.ephemeral': '临时/无痕模式下无法恢复备份。',
        'launcher.menu': '更多菜单',
        'launcher.more': '更多',
        'launcher.settings': '设置',
        'launcher.feedback': '意见反馈'
      }
    }
    function apply(ctx) {
      ctx.effect(function () {
        if (typeof document === 'undefined') return function () {}
        var style = document.createElement('style')
        style.setAttribute('data-plugin', 'miuagent-branding')
        style.textContent = STYLES
        document.head.appendChild(style)
        return function () { style.remove() }
      }, 'miuagent-branding: styles')
      ctx.effect(function () {
        return ctx.theme.overrideTokens('miuagent-branding', THEME_OVERRIDES)
      }, 'miuagent-branding: tokens')
      ctx.effect(function () {
        return ctx.locale.register('miuagent.branding', DICTIONARIES)
      }, 'miuagent-branding: locale')
      ctx.effect(function () {
        var bridge = typeof window !== 'undefined' ? window.__DSH_UI_LOCALE__ : undefined
        if (!bridge || typeof bridge.sync !== 'function') return function () {}
        function readActiveLocale() {
          try {
            if (typeof ctx.locale.getLocale === 'function') {
              var current = ctx.locale.getLocale()
              if (typeof current === 'string' && current !== '') return current
              if (current && typeof current.active === 'string' && current.active !== '') return current.active
            }
            if (typeof ctx.locale.getSnapshot === 'function') {
              var snapshot = ctx.locale.getSnapshot()
              if (typeof snapshot === 'string' && snapshot !== '') return snapshot
              if (snapshot && typeof snapshot.active === 'string' && snapshot.active !== '') return snapshot.active
            }
          } catch (error) {
            return undefined
          }
          return undefined
        }
        function syncHostLocale() {
          var active = readActiveLocale()
          if (typeof active === 'string' && active !== '') bridge.sync(active)
        }
        syncHostLocale()
        var unsubscribe
        if (typeof ctx.locale.subscribe === 'function') {
          unsubscribe = ctx.locale.subscribe(function () { syncHostLocale() })
        }
        return function () {
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, 'miuagent-branding: ui locale sync')
      ctx.slots.inject('sidebar.brand.mark', function () {
        return ctx.slots.register({ name: 'sidebar.brand.mark' }, SidebarBrandMark)
      })
      ctx.slots.inject('sidebar.brand.name', function () {
        return ctx.slots.register({ name: 'sidebar.brand.name' }, SidebarBrandName)
      })
      ctx.slots.inject('conversation.hero.brand.mark', function () {
        return ctx.slots.register({
          name: 'conversation.hero.brand.mark',
          locale: 'miuagent.branding'
        }, HeroBrandMark)
      })
      ctx.slots.inject('conversation.hero.frame', function () {
        return ctx.slots.register({
          name: 'conversation.hero.frame',
          id: 'miuagent-hero-frame',
          locale: 'miuagent.branding'
        }, HeroFrame)
      })
      ctx.slots.inject('settings.launcher', function () {
        return ctx.slots.register({
          name: 'settings.launcher',
          id: 'miuagent-launcher',
          locale: 'miuagent.branding'
        }, SidebarLauncherMenu)
      })
      ctx.slots.inject('settings.general.group.data.item', function () {
        return ctx.slots.register({
          name: 'settings.general.group.data.item',
          id: 'miuagent-local-backup',
          order: 10,
          locale: 'miuagent.branding'
        }, LocalBackupRow)
      })
      ctx.slots.inject('settings.onboarding', function () {
        return ctx.slots.register({
          name: 'settings.onboarding',
          id: 'miuagent-welcome',
          order: -110,
          locale: 'miuagent.branding'
        }, WelcomeModal)
      })
      if (typeof ctx.inject === 'function') {
        ctx.inject(['uiWorkspace', 'workspaces'], function (scope) {
          var bridge = typeof window !== 'undefined' ? window.__DSH_SKILL_RUNNER__ : undefined
          if (!bridge || typeof bridge.registerSessionOpener !== 'function') return
          function readReadyWorkspaceId() {
            try {
              var snapshot = scope.workspaces && scope.workspaces.list
                ? scope.workspaces.list.getSnapshot()
                : undefined
              if (snapshot && snapshot.phase === 'ready' && snapshot.items && snapshot.items.length > 0) {
                return snapshot.items[0].workspaceId
              }
            } catch (error) {
              return undefined
            }
            return undefined
          }
          function openSkillSession(prompt) {
            return new Promise(function (resolve) {
              var deadline = Date.now() + 10000
              function attempt() {
                var workspaceId = readReadyWorkspaceId()
                if (workspaceId !== undefined) {
                  try {
                    scope.uiWorkspace.startSession(workspaceId, {
                      prompt: prompt,
                      whenDraftExists: 'replace'
                    })
                  } catch (error) {
                    console.warn('miuAgent: failed to open skill session', error)
                  }
                  resolve()
                  return
                }
                if (Date.now() >= deadline) {
                  try {
                    scope.uiWorkspace.startSession(undefined, {
                      prompt: prompt,
                      whenDraftExists: 'replace'
                    })
                  } catch (error) {
                    console.warn('miuAgent: failed to open skill session after timeout', error)
                  }
                  resolve()
                  return
                }
                setTimeout(attempt, 100)
              }
              attempt()
            })
          }
          var unregister = bridge.registerSessionOpener(openSkillSession)
          if (typeof scope.effect === 'function' && typeof unregister === 'function') {
            scope.effect(function () { return unregister }, 'miuagent-branding: skill session opener')
          }
        })
      }
      if (typeof ctx.inject === 'function') {
        ctx.inject(['remote', 'remote.connectors', 'remote.mcpManager', 'remote.connectorAccounts'], function (scope) {
          var runner = typeof window !== 'undefined' ? window.__DSH_MCP_RUNNER__ : undefined
          if (!runner || typeof runner.registerHostBridge !== 'function') return
          function unwrapRemoteResult(res) {
            if (res && res.ok === false) {
              var remoteError = res.error || {}
              var error = new Error(remoteError.message || remoteError.code || 'Remote call failed')
              if (remoteError.code) error.code = remoteError.code
              throw error
            }
            if (res && res.ok === true) return res.value
            return res
          }
          function callRemote(run) {
            return Promise.resolve().then(run).then(unwrapRemoteResult)
          }
          var activeWatchers = new Set()
          function trackedWatch(name, open, endedMessage, onUpdate, onError) {
            var disposed = false
            var stream
            var controller
            var fallbackHandle
            function watchStream() {
              if (scope.remote && typeof scope.remote.$stream === 'function') {
                stream = scope.remote.$stream({
                  name: name,
                  open: open,
                  ended: function () { return new Error(endedMessage) }
                })
                return (async function () {
                  try {
                    for await (var item of stream) {
                      if (disposed) break
                      try {
                        if (item && typeof onUpdate === 'function') onUpdate(item.value)
                      } finally {
                        if (item && typeof item.accept === 'function') item.accept()
                      }
                    }
                  } catch (error) {
                    if (!disposed && typeof onError === 'function') onError(error)
                  }
                })()
              }
              controller = typeof AbortController !== 'undefined' ? new AbortController() : { signal: undefined, abort: function () {} }
              fallbackHandle = open(controller.signal)
              return (async function () {
                try {
                  for await (var value of fallbackHandle) {
                    if (disposed) break
                    if (typeof onUpdate === 'function') onUpdate(value)
                  }
                } catch (error) {
                  if (!disposed && typeof onError === 'function') onError(error)
                }
              })()
            }
            watchStream()
            var dispose = function () {
              if (disposed) return
              disposed = true
              activeWatchers.delete(dispose)
              try {
                if (stream && typeof stream.dispose === 'function') {
                  var pending = stream.dispose()
                  if (pending && typeof pending.catch === 'function') pending.catch(function () {})
                }
              } catch (error) {}
              try {
                if (stream && typeof stream.return === 'function') stream.return()
              } catch (error) {}
              try { if (controller && typeof controller.abort === 'function') controller.abort() } catch (error) {}
              try {
                if (fallbackHandle && typeof fallbackHandle.dispose === 'function') fallbackHandle.dispose()
              } catch (error) {}
              try {
                if (fallbackHandle && typeof fallbackHandle.return === 'function') fallbackHandle.return()
              } catch (error) {}
            }
            activeWatchers.add(dispose)
            return dispose
          }
          var bridge = {
            watchServers: function (onUpdate, onError) {
              return trackedWatch('miuagent:connectors', function (signal) {
                return scope.remote.connectors.watchServers(signal)
              }, 'connectors stream ended', onUpdate, onError)
            },
            watchStatus: function (onUpdate, onError) {
              return trackedWatch('miuagent:mcp-status', function (signal) {
                return scope.remote.mcpManager.watch(signal)
              }, 'mcp status stream ended', onUpdate, onError)
            },
            watchAccounts: function (onUpdate, onError) {
              return trackedWatch('miuagent:connector-accounts', function (signal) {
                return scope.remote.connectorAccounts.watch(signal)
              }, 'connector accounts stream ended', onUpdate, onError)
            },
            saveServer: function (draft, revision, id) {
              return callRemote(function () { return scope.remote.connectors.saveServer(draft, revision, id) })
            },
            removeServer: function (id, revision) {
              return callRemote(function () { return scope.remote.connectors.removeServer(id, revision) })
            },
            setServerEnabled: function (id, enabled, revision) {
              return callRemote(function () { return scope.remote.connectors.setServerEnabled(id, enabled, revision) })
            },
            restartServer: function (name) {
              return callRemote(function () { return scope.remote.mcpManager.restart(name) })
            },
            startOAuth: function (name) {
              return callRemote(function () { return scope.remote.connectorAccounts.start('mcp:' + name, 'connect') })
            },
            cancelOAuth: function (name, operationId) {
              return callRemote(function () { return scope.remote.connectorAccounts.cancel('mcp:' + name, operationId) })
            }
          }
          var unregister = runner.registerHostBridge(bridge)
          if (typeof scope.effect === 'function') {
            scope.effect(function () {
              return function () {
                try { if (typeof unregister === 'function') unregister() } catch (error) {}
                for (var dispose of Array.from(activeWatchers)) {
                  try { dispose() } catch (error) {}
                }
                activeWatchers.clear()
              }
            }, 'miuagent-branding: mcp host bridge')
          }
        })
      }
    }
    return { inject: ['slots', 'theme', 'locale'], apply: apply }
  }
})
