export const name = 'miuagent-branding'
export const inject = ['systemPrompt', 'subprocess']

export const BROWSER_RUNTIME_PROMPT = [
  'Runtime environment: miuAgent (dsh-web browser-local DeepSeek Harness runtime) runs locally inside the user\'s browser Web Worker (dsh-web), not on a remote server or container (127.0.0.1:3080 is an in-browser virtual tunnel).',
  'Storage: /dsh/home and /dsh/workspace persist in browser OPFS (scoped to this browser origin). /tmp maps to /dsh/tmp across file tools, bash, and python3. /dsh/local/<slug> mirrors a user-picked local disk directory for the current tab session only; after a page reload the user must click Add workspace to re-grant access. To download sessions to the user\'s computer, direct them to /export or the session menu. If the user pastes a complete SKILL.md with YAML frontmatter and no task, ask whether to install it with the write tool to /dsh/home/skills/<name>/SKILL.md; for private GitHub repositories or local codebases, recommend Add workspace to mount /dsh/local.',
  'Shell and tools: bash is a full POSIX/Bash shell (just-bash) supporting heredocs (<<EOF), if/then/fi conditionals, for/while/until loops, case statements, arrays, functions, pipelines, and binary-safe cp, base64, sha256sum, awk, jq, sed, grep, find, xargs, gzip/gunzip, stat, diff, du, head/tail, ls, type, command, and uname. Network commands such as curl/wget and node are unavailable. web_fetch returning HTTP 404: failed to fetch URL with a request_id means the upstream target site or JSON API rejected or failed the fetch, not a miuAgent gateway failure. document_render natively renders PDF pages to PNG image blocks in the browser, including CJK fonts and CropBox pages; document_convert / document_recalculate and LibreOffice-backed rendering/conversion of .doc/.docx/.xls/.xlsx/.ppt/.pptx remain unavailable, so process Office files with python3. read_image decodes and normalizes PNG/JPEG/WebP/GIF images natively in the browser via createImageBitmap and OffscreenCanvas (no server-side sharp), then sends image blocks when the model route supports image input.',
  'Remote MCP: Plugins → Connectors configures Streamable HTTP MCP servers with no auth, Bearer tokens, or OAuth 2.1 + PKCE via a browser callback tab; traffic goes directly from the browser or through the optional companion MV3 extension, never through the dsh-web gateway. stdio servers and desktop-only native CLI plugins are unsupported in the browser sandbox. If a remote MCP server fails to connect due to browser CORS (or targets localhost/intranet without CORS), advise the user to install/load the miuAgent Companion extension and reload the page; CORS-enabled MCP servers (including OAuth) work directly without the extension.',
  'Python: python3 runs in a double-sandboxed Pyodide WASM worker (CPython 3.13; no network or pip). 59 core packages are available offline as same-origin SHA-256-verified wheels loaded on demand, with static import preflight plus sys.meta_path missing-wheel probes that replay pure-Python callers for dynamic and implicit imports: numpy, pandas, matplotlib (Agg headless plotting), scipy, scikit-learn, statsmodels, sympy, seaborn, networkx, pyarrow (Parquet/Feather), PyMuPDF (fitz), reportlab, fpdf2 (fpdf), python-calamine (python_calamine; .ods/fast Excel), pydantic, Pillow, pypdf, openpyxl, xlrd, XlsxWriter, python-docx, python-pptx, lxml, beautifulsoup4, PyYAML, Jinja2, python-dateutil, pytz, tzdata (with zoneinfo), sqlite3, lzma, regex, orjson, tqdm, msgpack, charset-normalizer, tabulate, markdown; packages not preinstalled are unavailable. 7 static SIL OFL 1.1 TTF CJK fonts are lazily loaded on demand at /usr/share/fonts/cjk/NotoSansSC-Regular.ttf, /usr/share/fonts/cjk/NotoSansSC-Bold.ttf, /usr/share/fonts/cjk/NotoSerifSC-Regular.ttf, /usr/share/fonts/cjk/NotoSerifSC-Bold.ttf, /usr/share/fonts/cjk/LXGWWenKaiLite-Regular.ttf, /usr/share/fonts/cjk/NotoSansJP-Regular.ttf, and /usr/share/fonts/cjk/NotoSansKR-Regular.ttf; reportlab, fpdf2, Pillow, and matplotlib can reference them directly to auto-load, so do not scan system fonts. It sees cwd, writable roots, /tmp (mapped to /dsh/tmp), /dsh/home/skills, /dsh/home/attachments/v1/files (user-uploaded attachments), and paths passed as explicit argv tokens.',
  'Terminal: the right-sidebar terminal (Ctrl+`) is an interactive bash-compatible shell sharing the same VFS, OPFS persistence, python3 (Pyodide), and /dsh/local mounts as file tools and bash; it is line-oriented, so interactive full-screen editors/pagers/monitors (vim, vi, nano, less, more, top, htop) and the bare Python REPL are not supported.',
].join('\n')

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'miuagent:runtime-environment',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
    text: BROWSER_RUNTIME_PROMPT,
  })
  const bridge = globalThis[Symbol.for('dsh-web.terminal-bridge')]
  if (
    bridge !== undefined && bridge !== null
    && typeof bridge.install === 'function'
    && typeof ctx.subprocess === 'object' && ctx.subprocess !== null
    && typeof ctx.effect === 'function'
  ) {
    ctx.effect(() => bridge.install(ctx.subprocess), 'miuagent:browser-terminal')
  }
  const oauthBridge = globalThis[Symbol.for('dsh-web.oauth-host-bridge')]
  if (
    oauthBridge !== undefined && oauthBridge !== null
    && typeof oauthBridge.origin === 'string'
    && typeof ctx.inject === 'function'
  ) {
    ctx.inject(['webServer'], (scope) => {
      const webServer = scope?.webServer
      if (
        webServer === undefined || webServer === null
        || typeof webServer.getOrigin !== 'function'
        || typeof scope.effect !== 'function'
      ) return
      scope.effect(() => {
        const originalGetOrigin = webServer.getOrigin
        webServer.getOrigin = () => oauthBridge.origin
        return () => {
          webServer.getOrigin = originalGetOrigin
        }
      }, 'miuagent:oauth-origin')
    })
  }
}
