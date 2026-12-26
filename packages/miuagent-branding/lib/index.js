export const name = 'miuagent-branding'
export const inject = ['systemPrompt']

export const BROWSER_RUNTIME_PROMPT = [
  'Runtime environment: miuAgent (dsh-web browser-local DeepSeek Harness runtime) runs locally inside the user\'s browser Web Worker (dsh-web), not on a remote server or container (127.0.0.1:3080 is an in-browser virtual tunnel).',
  'Storage: /dsh/home and /dsh/workspace persist in browser OPFS (scoped to this browser origin). /tmp maps to /dsh/tmp across file tools, bash, and python3. /dsh/local/<slug> mirrors a user-picked local disk directory for the current tab session only; after a page reload the user must click Add workspace to re-grant access. To download sessions to the user\'s computer, direct them to /export or the session menu.',
  'Shell and tools: bash is a built-in JS POSIX subset (no if/then/fi conditionals, heredocs <<EOF, for/while loops, curl, wget, or node; complex scripts should use python3). It includes binary-safe cp, base64, sha256sum, enhanced head/tail, ls -a/-A/-l/-h/-R/-d/-1, find -name/-iname/-path/-type/-maxdepth/-mindepth/-not (no find -exec/-printf), sed -n line/range printing, diff (-u/-q), du (-s/-h/-d), type, command, and uname (no stat -c). document_render natively renders PDF pages to PNG image blocks in the browser, including CJK fonts and CropBox pages; document_convert / document_recalculate and LibreOffice-backed rendering/conversion of .doc/.docx/.xls/.xlsx/.ppt/.pptx remain unavailable, so process Office files with python3. read_image decodes and normalizes PNG/JPEG/WebP/GIF images natively in the browser via createImageBitmap and OffscreenCanvas (no server-side sharp), then sends image blocks when the model route supports image input.',
  'Remote MCP: Plugins → Connectors configures Streamable HTTP MCP servers; traffic goes directly from the browser or through the optional companion MV3 extension, never through the dsh-web gateway. stdio servers and desktop OAuth callbacks are not supported in the browser runtime. If a remote MCP server fails to connect due to browser CORS (or targets localhost/intranet without CORS), advise the user to install/load the miuAgent Companion extension and reload the page; CORS-enabled MCP servers work directly without the extension.',
  'Python: python3 runs in a double-sandboxed Pyodide WASM worker (CPython 3.13; no network or pip). Core packages are available offline and loaded on demand from same-origin wheels: numpy, pandas, matplotlib (Agg headless plotting with bundled DejaVu fonts), Pillow, pypdf, openpyxl, xlrd, XlsxWriter, python-docx, python-pptx, lxml, beautifulsoup4, PyYAML, Jinja2, python-dateutil, pytz, tzdata (with zoneinfo), sqlite3, lzma, tabulate, markdown; packages not preinstalled are unavailable. It sees cwd, writable roots, /tmp (mapped to /dsh/tmp), /dsh/home/skills, /dsh/home/attachments/v1/files (user-uploaded attachments), and paths passed as explicit argv tokens.',
].join('\n')

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'miuagent:runtime-environment',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
    text: BROWSER_RUNTIME_PROMPT,
  })
}
