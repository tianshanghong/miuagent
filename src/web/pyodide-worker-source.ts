/**
 * Classic blob-Worker source for the Pyodide sandbox. It is a plain JS string
 * (no bundler/imports) so the iframe can start it via a blob: URL, bridge
 * Pyodide's local URLs to the verified blob assets during bootstrap, then
 * revoke every blob URL and disable all network APIs.
 */


import { PYODIDE_FONT_FILES } from '../generated/vfs-integrity.ts'

export const PYODIDE_WASM_UNAVAILABLE_MESSAGE = 'WebAssembly is disabled in this browser (for example Safari Lockdown Mode). Disable Lockdown Mode for this site in Safari or use a browser with WebAssembly enabled. 当前浏览器禁用了 WebAssembly（例如 Apple 锁定模式）；可在 Safari 为本站单独关闭锁定模式，或换用启用 WebAssembly 的浏览器。'


export type PyodideReplayRule = 'user' | 'library' | 'none'

export interface PyodideReplayState {
  readonly exitCode: number
  readonly excType?: string
  readonly excMsg?: string
  readonly userMissed?: readonly string[]
  readonly libMissed?: readonly string[]
  readonly persistedOptional?: readonly string[]
  readonly loadedImports?: readonly string[]
  readonly packageByImport?: Readonly<Record<string, string>>
}

export interface PyodideReplayDecision {
  readonly targets: string[]
  readonly rule: PyodideReplayRule
}

export const PYODIDE_MAX_REPLAYS = 2

/**
 * Pure replay classifier. Keep this function self-contained: its exact source
 * is embedded into the classic blob Worker by function.toString(), so the Page
 * tests and the Worker execute one single copy and cannot drift.
 */
export function classifyPyodideReplay(state: PyodideReplayState): PyodideReplayDecision {
  const missingExceptions = new Set(['ModuleNotFoundError', 'ImportError', 'CompressionError', 'FeatureNotFound'])
  const loaded = new Set(Array.isArray(state.loadedImports) ? state.loadedImports : [])
  const userMissed: string[] = []
  const userSeen = new Set<string>()
  if (Array.isArray(state.userMissed)) {
    for (const value of state.userMissed) {
      if (typeof value !== 'string' || value === '' || loaded.has(value) || userSeen.has(value)) continue
      userSeen.add(value)
      userMissed.push(value)
    }
  }
  if (userMissed.length > 0) return { targets: userMissed, rule: 'user' }
  const exitCode = Number.isFinite(state.exitCode) ? state.exitCode : 1
  if (exitCode === 0) return { targets: [], rule: 'none' }
  const excType = typeof state.excType === 'string' ? state.excType : ''
  if (excType === '') return { targets: [], rule: 'none' }

  const libMissed: string[] = []
  const libSeen = new Set<string>()
  if (Array.isArray(state.libMissed)) {
    for (const value of state.libMissed) {
      if (typeof value !== 'string' || value === '' || loaded.has(value) || libSeen.has(value)) continue
      libSeen.add(value)
      libMissed.push(value)
    }
  }
  const candidates: string[] = [...libMissed]
  const candidateSeen = new Set<string>(libMissed)
  if (Array.isArray(state.persistedOptional)) {
    for (const value of state.persistedOptional) {
      if (typeof value !== 'string' || value === '' || loaded.has(value) || candidateSeen.has(value)) continue
      candidateSeen.add(value)
      candidates.push(value)
    }
  }
  const excMsg = typeof state.excMsg === 'string' ? state.excMsg : ''
  if (candidates.length > 0 && excMsg !== '') {
    const matched: string[] = []
    for (const candidate of candidates) {
      const terms: string[] = []
      let term = candidate
      if (term !== '' && terms.indexOf(term) < 0) terms.push(term)
      const underscoreTerm = candidate.replace(/_/gu, '-')
      if (underscoreTerm !== '' && terms.indexOf(underscoreTerm) < 0) terms.push(underscoreTerm)
      const hyphenTerm = candidate.replace(/-/gu, '_')
      if (hyphenTerm !== '' && terms.indexOf(hyphenTerm) < 0) terms.push(hyphenTerm)
      const pkg = state.packageByImport?.[candidate]
      if (typeof pkg === 'string' && pkg !== '' && terms.indexOf(pkg) < 0) terms.push(pkg)
      const pkgHyphen = typeof pkg === 'string' ? pkg.replace(/_/gu, '-') : ''
      if (pkgHyphen !== '' && terms.indexOf(pkgHyphen) < 0) terms.push(pkgHyphen)
      const pkgUnderscore = typeof pkg === 'string' ? pkg.replace(/-/gu, '_') : ''
      if (pkgUnderscore !== '' && terms.indexOf(pkgUnderscore) < 0) terms.push(pkgUnderscore)
      if (candidate === 'python_calamine' || candidate === 'python-calamine') {
        if (terms.indexOf('calamine') < 0) terms.push('calamine')
      }
      if (candidate.startsWith('python_') && candidate.length > 7) {
        const short = candidate.slice(7)
        if (terms.indexOf(short) < 0) terms.push(short)
      }
      let hit = false
      for (const word of terms) {
        if (word === '') continue
        const escaped = word.replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&')
        if (new RegExp('(?:^|[^A-Za-z0-9_])' + escaped + '(?:$|[^A-Za-z0-9_])', 'iu').test(excMsg)) {
          hit = true
          break
        }
      }
      if (hit) matched.push(candidate)
    }
    if (matched.length > 0) return { targets: matched, rule: 'library' }
  }
  if (missingExceptions.has(excType) && libMissed.length > 0) {
    return { targets: libMissed, rule: 'library' }
  }
  return { targets: [], rule: 'none' }
}

export function decidePyodideReplay(state: PyodideReplayState): string[] {
  return classifyPyodideReplay(state).targets
}

export const PYODIDE_FONT_LOGICAL_NAMES = [
  'NotoSansSC-Regular.ttf',
  'NotoSansSC-Bold.ttf',
  'NotoSerifSC-Regular.ttf',
  'NotoSerifSC-Bold.ttf',
  'LXGWWenKaiLite-Regular.ttf',
  'NotoSansJP-Regular.ttf',
  'NotoSansKR-Regular.ttf',
] as const

/**
 * Pure font-need classifier. Keep this function self-contained: its exact
 * source is embedded into the classic blob Worker by function.toString(), so
 * the Page tests and the Worker execute one single copy and cannot drift.
 */
export function collectNeededFonts(
  sources: readonly string[],
  imports: readonly string[],
  materialized: readonly string[],
): string[] {
  const fontNames = [
    'NotoSansSC-Regular.ttf',
    'NotoSansSC-Bold.ttf',
    'NotoSerifSC-Regular.ttf',
    'NotoSerifSC-Bold.ttf',
    'LXGWWenKaiLite-Regular.ttf',
    'NotoSansJP-Regular.ttf',
    'NotoSansKR-Regular.ttf',
  ]
  const done = new Set(Array.isArray(materialized) ? materialized : [])
  const sourceList = Array.isArray(sources) ? sources : []
  const result: string[] = []
  let explicitMentioned = false
  for (let i = 0; i < fontNames.length; i++) {
    const name = fontNames[i]
    let found = false
    for (let j = 0; j < sourceList.length; j++) {
      const text = sourceList[j]
      if (typeof text === 'string' && text.indexOf(name) !== -1) {
        found = true
        break
      }
    }
    if (found) {
      explicitMentioned = true
      if (!done.has(name)) result.push(name)
    }
  }
  if (explicitMentioned) return result
  const importList = Array.isArray(imports) ? imports : []
  let hasMatplotlib = false
  for (let i = 0; i < importList.length; i++) {
    if (importList[i] === 'matplotlib') {
      hasMatplotlib = true
      break
    }
  }
  if (!hasMatplotlib) return result
  let hasHan = false
  let hasKana = false
  let hasHangul = false
  for (let i = 0; i < sourceList.length; i++) {
    const text = sourceList[i]
    if (typeof text !== 'string') continue
    for (let j = 0; j < text.length; j++) {
      const code = text.charCodeAt(j)
      if (code >= 0x3400 && code <= 0x9fff) hasHan = true
      else if (code >= 0x3040 && code <= 0x30ff) hasKana = true
      else if (code >= 0xac00 && code <= 0xd7af) hasHangul = true
    }
  }
  if (!hasHan && !hasKana && !hasHangul) return result
  let pick = ''
  if (hasHangul && !hasHan && !hasKana) pick = 'NotoSansKR-Regular.ttf'
  else if (hasKana) pick = 'NotoSansJP-Regular.ttf'
  else if (hasHan) pick = 'NotoSansSC-Regular.ttf'
  if (pick !== '' && !done.has(pick)) result.push(pick)
  return result
}

/** Pure classifier for dynamic font paths named in a failed run's exception message. */
export function collectMissingFontsFromError(
  excMsg: string,
  materialized: readonly string[],
): string[] {
  if (typeof excMsg !== 'string' || excMsg === '') return []
  const fontNames = [
    'NotoSansSC-Regular.ttf',
    'NotoSansSC-Bold.ttf',
    'NotoSerifSC-Regular.ttf',
    'NotoSerifSC-Bold.ttf',
    'LXGWWenKaiLite-Regular.ttf',
    'NotoSansJP-Regular.ttf',
    'NotoSansKR-Regular.ttf',
  ]
  const done = new Set(Array.isArray(materialized) ? materialized : [])
  const result: string[] = []
  for (let i = 0; i < fontNames.length; i++) {
    const name = fontNames[i]
    if (done.has(name)) continue
    if (excMsg.indexOf('/usr/share/fonts/cjk/' + name) !== -1) result.push(name)
  }
  return result
}

const PYTHON_RUNNER = String.raw`
import sys, os, types, traceback, runpy, json, importlib

def __dsh_cleanup_imports():
    try:
        __dsh_plt = sys.modules.get('matplotlib.pyplot')
        if __dsh_plt is not None:
            try:
                __dsh_plt.close('all')
            except BaseException:
                pass
    except BaseException:
        pass
    sys.path[:] = list(__dsh_base_sys_path)
    for name, module in list(sys.modules.items()):
        if module is None:
            continue
        file = getattr(module, '__file__', None)
        hit = isinstance(file, str) and file.startswith('/dsh/')
        if not hit:
            paths = getattr(module, '__path__', None)
            if paths is not None:
                try:
                    for entry in paths:
                        if isinstance(entry, str) and entry.startswith('/dsh/'):
                            hit = True
                            break
                except BaseException:
                    pass
        if hit:
            sys.modules.pop(name, None)
    importlib.invalidate_caches()

def __dsh_main():
    global __dsh_exc_type, __dsh_exc_msg
    __dsh_cleanup_imports()
    __dsh_reset_probe_run()
    try:
        spec = json.loads(__dsh_spec_json)
        env = json.loads(__dsh_env_json)
        cwd = __dsh_cwd
        version = __dsh_version
        os.environ.clear()
        os.environ.update({str(k): str(v) for k, v in env.items()})
        try:
            os.chdir(cwd)
        except Exception:
            pass
        main_mod = types.ModuleType('__main__')
        main_mod.__dict__['__builtins__'] = __builtins__
        main_mod.__dict__['__doc__'] = None
        main_mod.__dict__['__package__'] = None
        main_mod.__dict__['__spec__'] = None
        sys.modules['__main__'] = main_mod
        sys.executable = 'python3'
        kind = spec.get('kind')
        py_args = list(spec.get('pyArgs') or [])
        if kind == 'version':
            sys.stdout.write('Python ' + version + '\n')
            return 0
        if kind == 'error':
            sys.stderr.write(str(spec.get('message') or 'python3: invalid arguments') + '\n')
            return 2
        try:
            if kind == 'code':
                code = spec.get('code') or ''
                sys.argv = ['-c'] + py_args
                sys.path.insert(0, '')
                exec(compile(code, '<string>', 'exec'), main_mod.__dict__)
                return 0
            if kind == 'stdin':
                source = spec.get('source') or ''
                sys.argv = ['-'] + py_args
                sys.path.insert(0, '')
                exec(compile(source, '<stdin>', 'exec'), main_mod.__dict__)
                return 0
            if kind == 'script':
                script = spec.get('script') or ''
                try:
                    with open(script, 'rb') as f:
                        source = f.read()
                except OSError as exc:
                    sys.stderr.write("python3: can't open file '" + script + "': [Errno " + str(exc.errno or 2) + "] " + str(exc.strerror or 'No such file or directory') + '\n')
                    return 2
                sys.argv = [script] + py_args
                script_abs = os.path.abspath(script)
                main_mod.__dict__['__file__'] = script_abs
                sys.path.insert(0, os.path.dirname(script_abs) or cwd)
                exec(compile(source, script_abs, 'exec'), main_mod.__dict__)
                return 0
            if kind == 'module':
                module = spec.get('module') or ''
                sys.argv = [module] + py_args
                sys.path.insert(0, '')
                runpy.run_module(module, run_name='__main__', alter_sys=True)
                return 0
            sys.stderr.write('python3: unsupported invocation\n')
            return 2
        except SystemExit as exc:
            __dsh_exc_type = ''
            __dsh_exc_msg = ''
            code = exc.code
            if code is None:
                return 0
            if isinstance(code, int):
                return code
            sys.stderr.write(str(code) + '\n')
            return 1
        except BaseException as exc:
            __dsh_exc_type = type(exc).__name__
            __dsh_exc_msg = str(exc)[:512]
            traceback.print_exc()
            return 1
    finally:
        try:
            sys.stdout.flush()
        except BaseException:
            pass
        try:
            sys.stderr.flush()
        except BaseException:
            pass
        __dsh_cleanup_imports()

__dsh_exit_code = __dsh_main()
`

const PYTHON_PREFLIGHT = String.raw`
import ast as __dsh_ast, json as __dsh_json

def __dsh_scan_imports(sources_json):
    sources = __dsh_json.loads(sources_json)
    out = []
    seen = set()
    for source in sources:
        try:
            tree = __dsh_ast.parse(source)
        except BaseException:
            continue
        for node in __dsh_ast.walk(tree):
            names = []
            if isinstance(node, __dsh_ast.Import):
                names = [alias.name.split('.')[0] for alias in node.names]
            elif isinstance(node, __dsh_ast.ImportFrom):
                if node.level == 0 and node.module:
                    names = [node.module.split('.')[0]]
            for name in names:
                if name and name not in seen:
                    seen.add(name)
                    out.append(name)
    return __dsh_json.dumps(out)
`

const PYTHON_PROBE = String.raw`
import sys as __dsh_sys, os as __dsh_os, importlib as __dsh_importlib, json as __dsh_json

try:
    import http.client as _dsh_http_client
    if not hasattr(_dsh_http_client, 'HTTPSConnection'):
        class _DshSandboxHTTPSConnection(_dsh_http_client.HTTPConnection):
            def connect(self):
                raise RuntimeError('HTTPS is disabled in the Pyodide sandbox')
        _dsh_http_client.HTTPSConnection = _DshSandboxHTTPSConnection
    import urllib.request as _dsh_urllib_request
    if not hasattr(_dsh_urllib_request, 'HTTPSHandler'):
        class _DshSandboxHTTPSHandler(_dsh_urllib_request.HTTPHandler):
            def https_open(self, req):
                raise RuntimeError('HTTPS is disabled in the Pyodide sandbox')
        _dsh_urllib_request.HTTPSHandler = _DshSandboxHTTPSHandler
except BaseException:
    pass

__dsh_known_imports = set(__dsh_json.loads(__dsh_known_imports_json))
__dsh_loaded_imports = set()
__dsh_optional_probes = {}
__dsh_optional_probe_modules = {}
__dsh_user_missed = set()
__dsh_lib_missed = set()
__dsh_run_lib_callers = {}
__dsh_exc_type = ''
__dsh_exc_msg = ''

def __dsh_reset_probe_run():
    global __dsh_user_missed, __dsh_lib_missed, __dsh_run_lib_callers, __dsh_exc_type, __dsh_exc_msg
    __dsh_user_missed = set()
    __dsh_lib_missed = set()
    __dsh_run_lib_callers = {}
    __dsh_exc_type = ''
    __dsh_exc_msg = ''

class __DshMissingWheelProbe:
    def find_spec(self, fullname, path=None, target=None):
        try:
            _g = globals()
            _sys = _g['__dsh_sys']
            top = fullname.split('.')[0]
            if top not in _g['__dsh_known_imports']:
                return None
            if top in _g['__dsh_loaded_imports']:
                return None
            if top in _sys.modules:
                return None
            caller = None
            frame = _sys._getframe(1)
            while frame is not None:
                code = frame.f_code
                filename = code.co_filename or ''
                if filename.startswith('<frozen importlib'):
                    frame = frame.f_back
                    continue
                if '/importlib/' in filename or filename.endswith('/importlib.py'):
                    frame = frame.f_back
                    continue
                if code.co_name.startswith('__dsh_'):
                    frame = frame.f_back
                    continue
                caller = frame
                break
            if caller is None:
                return None
            filename = caller.f_code.co_filename or ''
            if filename == '<string>' or filename == '<stdin>' or filename.startswith('/dsh/'):
                _g['__dsh_user_missed'].add(top)
            else:
                _g['__dsh_lib_missed'].add(top)
                caller_name = caller.f_globals.get('__name__') or ''
                caller_pkg = str(caller_name).split('.')[0]
                if caller_pkg and caller_pkg != '__main__':
                    _g['__dsh_run_lib_callers'].setdefault(top, set()).add(caller_pkg)
                    _g['__dsh_optional_probes'].setdefault(caller_pkg, set()).add(top)
                    caller_full = str(caller_name)
                    if caller_full and caller_full != '__main__':
                        _g['__dsh_optional_probe_modules'].setdefault(caller_pkg, set()).add(caller_full)
        except BaseException:
            pass
        return None

def __dsh_install_missing_probe():
    existing = [p for p in __dsh_sys.meta_path if type(p).__name__ == '__DshMissingWheelProbe']
    if existing:
        for extra in existing[1:]:
            try:
                __dsh_sys.meta_path.remove(extra)
            except BaseException:
                pass
        probe = existing[0]
        try:
            __dsh_sys.meta_path.remove(probe)
        except BaseException:
            pass
    else:
        probe = __DshMissingWheelProbe()
    __dsh_sys.meta_path.append(probe)

def __dsh_module_is_so(module):
    try:
        filename = getattr(module, '__file__', None)
    except BaseException:
        return False
    if not isinstance(filename, str):
        return False
    base = __dsh_os.path.basename(filename).lower()
    return base.endswith('.so') or '.so.' in base

def __dsh_pkg_is_pure(caller_pkg):
    if not caller_pkg or caller_pkg == '__main__':
        return False
    if caller_pkg in __dsh_sys.builtin_module_names:
        return False
    found = False
    for name, module in list(__dsh_sys.modules.items()):
        if module is None:
            continue
        if name == caller_pkg or name.startswith(caller_pkg + '.'):
            found = True
            if __dsh_module_is_so(module):
                return False
    return found

def __dsh_collect_probe_report():
    persisted = set()
    for caller_pkg, misses in list(__dsh_optional_probes.items()):
        try:
            # Persist swallowed optional probes for both pure-Python and mixed
            # C-extension packages while the caller package remains resident.
            if not any(name == caller_pkg or name.startswith(caller_pkg + '.') for name in __dsh_sys.modules):
                continue
            for import_name in misses:
                if import_name in __dsh_loaded_imports:
                    continue
                if import_name in __dsh_sys.modules:
                    continue
                persisted.add(import_name)
        except BaseException:
            pass
    return __dsh_json.dumps({
        'userMissed': sorted(__dsh_user_missed),
        'libMissed': sorted(__dsh_lib_missed),
        'persistedOptional': sorted(persisted),
        'loadedImports': sorted(__dsh_loaded_imports),
        'excType': __dsh_exc_type,
        'excMsg': __dsh_exc_msg,
    })

def __dsh_reload_mixed_callers(caller_pkg):
    names = set()
    for full_name in __dsh_optional_probe_modules.get(caller_pkg, set()):
        full = str(full_name)
        if full.startswith(caller_pkg + '.'):
            names.add(full)
        parts = full.split('.')
        for index in range(len(parts) - 1, 0, -1):
            prefix = '.'.join(parts[:index])
            if prefix != caller_pkg and prefix.startswith(caller_pkg + '.'):
                names.add(prefix)
    for name in sorted(names, key=lambda item: (-item.count('.'), item)):
        module = __dsh_sys.modules.get(name)
        if module is None or __dsh_module_is_so(module):
            continue
        try:
            __dsh_importlib.reload(module)
        except BaseException:
            pass

def __dsh_evict_pure_python_callers(loaded_imports_json):
    global __dsh_optional_probes
    imported = set(__dsh_json.loads(loaded_imports_json))
    callers = set()
    for caller_pkg, misses in list(__dsh_optional_probes.items()):
        if misses & imported:
            callers.add(caller_pkg)
    for missed, pkgs in list(__dsh_run_lib_callers.items()):
        if missed in imported:
            for pkg in pkgs:
                callers.add(pkg)
    evicted = []
    for caller_pkg in sorted(callers):
        if not caller_pkg or caller_pkg == '__main__':
            continue
        if not __dsh_pkg_is_pure(caller_pkg):
            __dsh_reload_mixed_callers(caller_pkg)
            if caller_pkg in __dsh_optional_probes:
                __dsh_optional_probes[caller_pkg] = {m for m in __dsh_optional_probes[caller_pkg] if m not in imported}
            continue
        module_names = [name for name in list(__dsh_sys.modules.keys())
                        if name == caller_pkg or name.startswith(caller_pkg + '.')]
        for name in module_names:
            __dsh_sys.modules.pop(name, None)
        if module_names:
            evicted.append(caller_pkg)
        if caller_pkg in __dsh_optional_probes:
            __dsh_optional_probes[caller_pkg] = {m for m in __dsh_optional_probes[caller_pkg] if m not in imported}
    __dsh_importlib.invalidate_caches()
    return __dsh_json.dumps(evicted)

__dsh_install_missing_probe()
`

const PYTHON_FONT_CONFIG = String.raw`
import json as __dsh_fonts_json
try:
    import matplotlib
    try:
        matplotlib.use('Agg')
    except BaseException:
        pass
    import matplotlib.font_manager
    __dsh_font_paths = __dsh_fonts_json.loads(__dsh_font_paths_json)
    for __dsh_font_path in __dsh_font_paths:
        try:
            matplotlib.font_manager.fontManager.addfont(__dsh_font_path)
            __dsh_font_name = matplotlib.font_manager.FontProperties(fname=__dsh_font_path).get_name()
            __dsh_font_sans = list(matplotlib.rcParams.get('font.sans-serif', []))
            if __dsh_font_name in __dsh_font_sans:
                __dsh_font_sans.remove(__dsh_font_name)
            __dsh_font_sans.insert(0, __dsh_font_name)
            matplotlib.rcParams['font.sans-serif'] = __dsh_font_sans
            matplotlib.rcParams['axes.unicode_minus'] = False
        except BaseException:
            pass
except BaseException:
    pass
`

const WORKER_SOURCE = String.raw`'use strict';
const PYTHON_RUNNER = __PYTHON_RUNNER_JSON__;
const PYTHON_PREFLIGHT = __PYTHON_PREFLIGHT_JSON__;
const PYTHON_PROBE = __PYTHON_PROBE_JSON__;
const PYTHON_FONT_CONFIG = __PYTHON_FONT_CONFIG_JSON__;
const PYODIDE_FONT_FILES = __PYODIDE_FONT_FILES_JSON__;
const collectNeededFonts = (__COLLECT_NEEDED_FONTS_JS__);
const collectMissingFontsFromError = (__COLLECT_MISSING_FONTS_JS__);
let pyodide = null;
let pythonVersion = '';
let stdout = '';
let stderr = '';
let stdoutDecoder = new TextDecoder();
let stderrDecoder = new TextDecoder();
let stdinBytes = new Uint8Array(0);
let stdinOffset = 0;
let chain = Promise.resolve();
let wheelFetchAllowed = false;
const pendingWheelBytes = new Map();
let lockPackages = null;
let importToPkg = new Map();
let importToPkgObject = {};
let wheelReqSeq = 0;
const pendingWheelWaiters = new Map();
const FONT_DIR = '/usr/share/fonts/cjk';
const loadedFonts = new Set();


const MAX_REPLAYS = __PYODIDE_MAX_REPLAYS__;
const classifyPyodideReplay = (__REPLAY_CLASSIFIER_JS__);
function decidePyodideReplay(state) {
  return classifyPyodideReplay(state).targets;
}

function post(message) { self.postMessage(message); }
function errorMessage(error) { return error && error.message ? error.message : String(error); }
function dirname(path) { const i = path.lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i); }
function depth(path) { return path.split('/').filter(Boolean).length; }
function addAncestors(set, path) {
  let dir = dirname(path);
  while (dir && dir !== '/' && dir !== '/dsh') { set.add(dir); dir = dirname(dir); }
}
function writeStdout(buffer) {
  stdout += stdoutDecoder.decode(buffer, { stream: true });
  return buffer.length;
}
function writeStderr(buffer) {
  stderr += stderrDecoder.decode(buffer, { stream: true });
  return buffer.length;
}
function readStdin(buffer) {
  if (stdinOffset >= stdinBytes.length) return 0;
  const count = Math.min(buffer.length, stdinBytes.length - stdinOffset);
  buffer.set(stdinBytes.subarray(stdinOffset, stdinOffset + count));
  stdinOffset += count;
  return count;
}
function lockGlobal(name, value) {
  try {
    Object.defineProperty(globalThis, name, { value: value, writable: false, configurable: false });
  } catch (e) {
    try { globalThis[name] = value; } catch (e2) {}
  }
}
function requestUrl(input) {
  return typeof input === 'string' ? input : (input && input.url ? input.url : String(input && input.href ? input.href : input));
}
function lockedSandboxFetch(input) {
  const url = requestUrl(input);
  if (wheelFetchAllowed && pendingWheelBytes.has(url)) {
    return Promise.resolve(new Response(pendingWheelBytes.get(url).slice(), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
  }
  // Python's synchronous JS bridge observes a throw at the call boundary;
  // Promise-based JS callers still receive a rejected promise.
  if (typeof input !== 'string') {
    return Promise.reject(new TypeError('Network access is disabled in the Pyodide sandbox'));
  }
  throw new TypeError('Network access is disabled in the Pyodide sandbox');
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function parsePythonArgs(argv) {
  const args = argv.slice(1);
  let i = 0;
  let stdinMode = false;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (a === '-') { stdinMode = true; i++; break; }
    if (!a.startsWith('-') || a === '') break;
    if (a === '-V' || a === '--version' || a === '-VV' || a.startsWith('--version')) {
      return { kind: 'version', pyArgs: [] };
    }
    if (a === '-c') {
      if (args[i + 1] === undefined) return { kind: 'error', message: 'python3: argument expected for the -c option' };
      return { kind: 'code', code: args[i + 1], pyArgs: args.slice(i + 2) };
    }
    if (a.startsWith('-c') && a.length > 2) {
      return { kind: 'code', code: a.slice(2), pyArgs: args.slice(i + 1) };
    }
    if (a === '-m') {
      if (args[i + 1] === undefined) return { kind: 'error', message: 'python3: argument expected for the -m option' };
      return { kind: 'module', module: args[i + 1], pyArgs: args.slice(i + 2) };
    }
    if (a.startsWith('-m') && a.length > 2) {
      return { kind: 'module', module: a.slice(2), pyArgs: args.slice(i + 1) };
    }
    if (a === '-W' || a === '-X') {
      if (args[i + 1] === undefined) return { kind: 'error', message: 'python3: argument expected for the ' + a + ' option' };
      i += 2;
      continue;
    }
    if (a.startsWith('-W') || a.startsWith('-X')) { i++; continue; }
    if (/^-[uBsSEIOq]+$/.test(a)) { i++; continue; }
    return { kind: 'error', message: 'python3: unknown option ' + a };
  }
  if (stdinMode) return { kind: 'stdin', scriptFromStdin: true, pyArgs: args.slice(i) };
  if (i >= args.length) return { kind: 'stdin', scriptFromStdin: true, pyArgs: [] };
  if (args[i] === '-') return { kind: 'stdin', scriptFromStdin: true, pyArgs: args.slice(i + 1) };
  return { kind: 'script', script: args[i], pyArgs: args.slice(i + 1) };
}

async function initialize(assets) {
  if (typeof WebAssembly === 'undefined') throw new Error(__PYODIDE_WASM_UNAVAILABLE_JSON__);
  const wasmBytes = new Uint8Array(assets.pyodideAsmWasm);
  const stdlibBytes = new Uint8Array(assets.pythonStdlibZip);
  const asmJsSource = new TextDecoder().decode(new Uint8Array(assets.pyodideAsmJs));
  const pyodideJsSource = new TextDecoder().decode(new Uint8Array(assets.pyodideJs));
  const lockText = new TextDecoder().decode(assets.pyodideLockJson);
  const parsedLock = JSON.parse(lockText);
  lockPackages = parsedLock && parsedLock.packages ? parsedLock.packages : {};
  importToPkg = new Map();
  Object.keys(lockPackages).forEach(function (pkgName) {
    const entry = lockPackages[pkgName] || {};
    const imports = Array.isArray(entry.imports) ? entry.imports : [];
    for (let i = 0; i < imports.length; i++) {
      if (!importToPkg.has(imports[i])) importToPkg.set(imports[i], pkgName);
    }
  });
  importToPkgObject = {};
  importToPkg.forEach(function (pkgName, importName) { importToPkgObject[importName] = pkgName; });
  const nativeInstantiateStreaming = typeof WebAssembly !== 'undefined' && typeof WebAssembly.instantiateStreaming === 'function'
    ? WebAssembly.instantiateStreaming.bind(WebAssembly)
    : null;
  let booting = true;
  try {
    globalThis.fetch = function sandboxFetch(input) {
      const url = requestUrl(input);
      if (booting) {
        if (url === 'https://pyodide.local/pyodide.asm.wasm') {
          return Promise.resolve(new Response(wasmBytes.slice(), { status: 200, headers: { 'Content-Type': 'application/wasm' } }));
        }
        if (url === 'https://pyodide.local/python_stdlib.zip') {
          return Promise.resolve(new Response(stdlibBytes.slice(), { status: 200, headers: { 'Content-Type': 'application/zip' } }));
        }
      }
      if (wheelFetchAllowed && pendingWheelBytes.has(url)) return lockedSandboxFetch(input);
      return Promise.reject(new TypeError('Network access is disabled in the Pyodide sandbox'));
    };
    if (nativeInstantiateStreaming) {
      WebAssembly.instantiateStreaming = async function sandboxInstantiateStreaming(source, importObject) {
        const response = await source;
        if (booting && response && typeof response.clone === 'function') {
          try {
            return await nativeInstantiateStreaming(response.clone(), importObject);
          } catch (e) {
            return await WebAssembly.instantiate(await response.arrayBuffer(), importObject);
          }
        }
        return nativeInstantiateStreaming(response, importObject);
      };
    }
    (0, eval)(asmJsSource);
    (0, eval)(pyodideJsSource);
    const init = globalThis.loadPyodide;
    if (typeof init !== 'function') throw new Error('Pyodide loadPyodide global is missing');
    pyodide = await init({
      indexURL: 'https://pyodide.local/',
      packageBaseUrl: 'https://pyodide.local/',
      lockFileContents: lockText,
      stdout: function (text) { stdout += text; },
      stderr: function (text) { stderr += text; },
      stdin: function () { return null; },
    });
    pyodide.FS.mkdirTree('/home/pyodide/.config/matplotlib');
    pyodide.FS.mkdirTree(FONT_DIR);
    const fontReadmePaths = Object.keys(PYODIDE_FONT_FILES).sort().map(function (name) { return FONT_DIR + '/' + name; });
    const fontReadmeText = [
      'Bundled static CJK TrueType fonts (SIL OFL 1.1).',
      'Fonts are mounted here on demand; only fonts referenced by your script are fetched.',
      'Pass these exact paths directly to reportlab, fpdf2, Pillow, or matplotlib; do not scan system fonts.',
      '',
    ].concat(fontReadmePaths).join('\n') + '\n';
    pyodide.FS.writeFile(FONT_DIR + '/README.txt', new TextEncoder().encode(fontReadmeText));
    try { pyodide.FS.chmod(FONT_DIR + '/README.txt', 0o444); } catch (e) {}
  } finally {
    booting = false;
    if (nativeInstantiateStreaming) {
      WebAssembly.instantiateStreaming = nativeInstantiateStreaming;
    }
  }
  lockGlobal('fetch', lockedSandboxFetch);
  lockGlobal('XMLHttpRequest', function BlockedXHR() { throw new TypeError('XMLHttpRequest is disabled in the Pyodide sandbox'); });
  lockGlobal('WebSocket', function BlockedWebSocket() { throw new TypeError('WebSocket is disabled in the Pyodide sandbox'); });
  lockGlobal('EventSource', function BlockedEventSource() { throw new TypeError('EventSource is disabled in the Pyodide sandbox'); });
  lockGlobal('importScripts', function blockedImportScripts() { throw new TypeError('importScripts is disabled in the Pyodide sandbox'); });
  stdoutDecoder = new TextDecoder();
  stderrDecoder = new TextDecoder();
  pyodide.setStdout({ write: writeStdout });
  pyodide.setStderr({ write: writeStderr });
  pyodide.setStdin({ read: readStdin });
  pythonVersion = String(pyodide.runPython("import sys; sys.version.split()[0]"));
  pyodide.runPython("import sys as __dsh_sys\n__dsh_base_sys_path = list(__dsh_sys.path)");
  pyodide.runPython(PYTHON_PREFLIGHT);
  pyodide.globals.set('__dsh_known_imports_json', JSON.stringify(Array.from(importToPkg.keys())));
  try {
    pyodide.runPython(PYTHON_PROBE);
  } finally {
    try { pyodide.globals.delete('__dsh_known_imports_json'); } catch (e) {}
  }
  syncLoadedImports();
}

function linkTmpToDsh(FS) {
  try {
    const stat = FS.lstat('/tmp');
    if (FS.isLink(stat.mode) && FS.readlink('/tmp') === '/dsh/tmp') return;
    if (FS.isLink(stat.mode)) {
      FS.unlink('/tmp');
    } else if (FS.isDir(stat.mode)) {
      const clearDir = function (path) {
        let names = [];
        try { names = FS.readdir(path); } catch (e) { return; }
        for (let i = 0; i < names.length; i++) {
          const name = names[i];
          if (name === '.' || name === '..') continue;
          const child = path + '/' + name;
          let childStat;
          try { childStat = FS.lstat(child); } catch (e) { continue; }
          if (FS.isDir(childStat.mode)) {
            clearDir(child);
            try { FS.rmdir(child); } catch (e) {}
          } else {
            try { FS.unlink(child); } catch (e) {}
          }
        }
      };
      clearDir('/tmp');
      FS.rmdir('/tmp');
    } else {
      FS.unlink('/tmp');
    }
  } catch (e) {
    // /tmp may not exist yet; symlink creation below handles that case.
  }
  try {
    FS.symlink('/dsh/tmp', '/tmp');
  } catch (e) {
    // A concurrent/retried link creation may have already succeeded.
  }
}

function resetWorkspace(task) {
  pyodide.runPython("import shutil\nshutil.rmtree('/dsh', ignore_errors=True)");
  const FS = pyodide.FS;
  FS.mkdirTree('/dsh/home');
  FS.mkdirTree('/dsh/tmp');
  linkTmpToDsh(FS);
  FS.mkdirTree('/dsh/workspace');
  FS.mkdirTree(task.cwd || '/dsh');
  const baseline = new Map();
  const baselineDirs = new Set(['/dsh', '/dsh/home', '/dsh/tmp', '/dsh/workspace']);
  if (task.cwd && task.cwd.startsWith('/dsh')) addAncestors(baselineDirs, task.cwd);
  if (task.cwd && task.cwd.startsWith('/dsh')) baselineDirs.add(task.cwd);
  const snapshot = Array.isArray(task.snapshot) ? task.snapshot : [];
  for (let i = 0; i < snapshot.length; i++) {
    const file = snapshot[i];
    if (!file || typeof file.path !== 'string' || !file.path.startsWith('/dsh/')) continue;
    const dir = dirname(file.path);
    if (dir !== '/') FS.mkdirTree(dir);
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    FS.writeFile(file.path, bytes);
    baseline.set(file.path, bytes.slice());
    addAncestors(baselineDirs, file.path);
  }
  return { baseline: baseline, baselineDirs: baselineDirs, cwd: task.cwd || '/dsh' };
}

function collectWorkspace() {
  const FS = pyodide.FS;
  const files = new Map();
  const dirs = new Set();
  function walk(path) {
    let stat;
    try { stat = FS.stat(path); } catch (e) { return; }
    if (FS.isDir(stat.mode)) {
      if (path !== '/dsh') dirs.add(path);
      let names = [];
      try { names = FS.readdir(path); } catch (e) { return; }
      names.sort();
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name === '.' || name === '..') continue;
        walk(path === '/' ? '/' + name : path + '/' + name);
      }
    } else {
      try {
        const data = FS.readFile(path);
        files.set(path, new Uint8Array(data));
      } catch (e) {}
    }
  }
  walk('/dsh');
  return { files: files, dirs: dirs };
}

function isForbiddenPath(path) {
  return path === '/dsh/home/.credentials.yaml'
    || path.indexOf('/dsh/home/.credentials.yaml.') === 0
    || path === '/dsh/node_modules'
    || path.indexOf('/dsh/node_modules/') === 0
    || path === '/dsh/manifest.json';
}
function isWritablePath(path, roots) {
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    if (root === '/' || path === root || path.indexOf(root + '/') === 0) return true;
  }
  return false;
}

function diffWorkspace(ctx, task) {
  const current = collectWorkspace();
  const roots = Array.isArray(task.writableRoots) ? task.writableRoots : [];
  const changes = [];
  const blockedPaths = [];
  function markBlocked(path) { if (blockedPaths.indexOf(path) === -1) blockedPaths.push(path); }
  const newDirs = [];
  current.dirs.forEach(function (dir) { if (!ctx.baselineDirs.has(dir)) newDirs.push(dir); });
  newDirs.sort(function (a, b) { return depth(a) - depth(b) || a.localeCompare(b); });
  for (let i = 0; i < newDirs.length; i++) {
    const dir = newDirs[i];
    if (dir === '/dsh' || dir === '/dsh/home' || dir === '/dsh/tmp' || dir === '/dsh/workspace') continue;
    changes.push({ kind: 'mkdir', path: dir });
    if (isForbiddenPath(dir) || !isWritablePath(dir, roots)) markBlocked(dir);
  }
  const writePaths = Array.from(current.files.keys()).sort();
  for (let i = 0; i < writePaths.length; i++) {
    const path = writePaths[i];
    const bytes = current.files.get(path);
    const previous = ctx.baseline.get(path);
    if (previous && bytesEqual(previous, bytes)) continue;
    changes.push({ kind: 'write', path: path, bytes: bytes });
    if (isForbiddenPath(path) || !isWritablePath(path, roots)) markBlocked(path);
  }
  const removedFiles = Array.from(ctx.baseline.keys()).filter(function (path) { return !current.files.has(path); }).sort();
  for (let i = 0; i < removedFiles.length; i++) {
    const path = removedFiles[i];
    changes.push({ kind: 'remove', path: path });
    if (isForbiddenPath(path) || !isWritablePath(path, roots)) markBlocked(path);
  }
  const removedDirs = Array.from(ctx.baselineDirs).filter(function (dir) {
    return dir !== '/dsh' && dir !== '/dsh/home' && dir !== '/dsh/tmp' && dir !== '/dsh/workspace'
      && dir !== ctx.cwd && !current.dirs.has(dir);
  }).sort(function (a, b) { return depth(b) - depth(a) || a.localeCompare(b); });
  for (let i = 0; i < removedDirs.length; i++) {
    const dir = removedDirs[i];
    changes.push({ kind: 'remove', path: dir });
    if (isForbiddenPath(dir) || !isWritablePath(dir, roots)) markBlocked(dir);
  }
  return { changes: changes, blockedPaths: blockedPaths };
}

function normalizeWorkerPath(path) {
  const parts = String(path).split('/');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const segment = parts[i];
    if (!segment || segment === '.') continue;
    if (segment === '..') out.pop();
    else out.push(segment);
  }
  return '/' + out.join('/');
}

function resolveWorkerPath(cwd, path) {
  if (String(path).startsWith('/')) return normalizeWorkerPath(path);
  return normalizeWorkerPath(String(cwd).replace(/\/+$/, '') + '/' + String(path));
}

function collectPreflightSources(action, task) {
  const snapshot = Array.isArray(task.snapshot) ? task.snapshot : [];
  const cwd = normalizeWorkerPath(task.cwd || '/dsh');
  const snapshotByPath = new Map();
  for (let i = 0; i < snapshot.length; i++) {
    const file = snapshot[i];
    if (file && typeof file.path === 'string' && file.bytes) {
      snapshotByPath.set(normalizeWorkerPath(file.path), file.bytes);
    }
  }
  const sources = [];
  let totalBytes = 0;
  const entryPaths = new Set();
  const encoder = new TextEncoder();
  function addUnbounded(text) {
    if (typeof text !== 'string' || text.length === 0) return;
    sources.push(text);
    totalBytes += encoder.encode(text).byteLength;
  }
  if (action.kind === 'code') addUnbounded(action.code || '');
  else if (action.kind === 'stdin') addUnbounded(String(task.stdin || ''));
  else if (action.kind === 'script') {
    let resolved = resolveWorkerPath(cwd, action.script || '');
    if (resolved === '/tmp') resolved = '/dsh/tmp';
    else if (resolved.indexOf('/tmp/') === 0) resolved = '/dsh/tmp' + resolved.slice('/tmp'.length);
    entryPaths.add(resolved);
    const bytes = snapshotByPath.get(resolved);
    if (bytes) addUnbounded(new TextDecoder().decode(bytes));
  } else if (action.kind === 'module') {
    const top = String(action.module || '').split('.')[0];
    if (top) addUnbounded('import ' + top);
  }
  const candidates = [];
  snapshot.forEach(function (file) {
    if (!file || typeof file.path !== 'string' || !file.path.endsWith('.py') || !file.bytes) return;
    const path = normalizeWorkerPath(file.path);
    if (entryPaths.has(path)) return;
    const underCwd = cwd === '/' ? path.indexOf('/') === 0 : (path === cwd || path.indexOf(cwd + '/') === 0);
    candidates.push({ priority: underCwd ? 2 : 3, path: path, bytes: file.bytes });
  });
  candidates.sort(function (left, right) {
    return left.priority - right.priority || left.path.localeCompare(right.path);
  });
  const decoder = new TextDecoder();
  const seenPaths = new Set(entryPaths);
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (seenPaths.has(candidate.path)) continue;
    const length = candidate.bytes.byteLength || 0;
    if (sources.length >= 64 || totalBytes + length > 2 * 1024 * 1024) continue;
    seenPaths.add(candidate.path);
    const text = decoder.decode(candidate.bytes);
    if (!text) continue;
    sources.push(text);
    totalBytes += encoder.encode(text).byteLength;
  }
  return { sources: sources, joined: sources.join('\n') };
}

function scanPreflightImports(sources) {
  pyodide.globals.set('__dsh_sources_json', JSON.stringify(sources));
  try {
    const raw = pyodide.runPython('__dsh_scan_imports(__dsh_sources_json)');
    try {
      const parsed = JSON.parse(String(raw));
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  } finally {
    try { pyodide.globals.delete('__dsh_sources_json'); } catch (e) {}
  }
}

function resolveNeededPackages(imports) {
  if (!lockPackages) return [];
  const needed = [];
  const seen = new Set();
  const queue = [];
  for (let i = 0; i < imports.length; i++) {
    const pkg = importToPkg.get(imports[i]);
    if (pkg && Object.prototype.hasOwnProperty.call(lockPackages, pkg) && !seen.has(pkg)) {
      seen.add(pkg);
      queue.push(pkg);
    }
  }
  while (queue.length > 0) {
    const pkg = queue.shift();
    const loaded = pyodide.loadedPackages && Object.prototype.hasOwnProperty.call(pyodide.loadedPackages, pkg);
    if (!loaded) needed.push(pkg);
    const entry = lockPackages[pkg];
    const deps = entry && Array.isArray(entry.depends) ? entry.depends : [];
    for (let i = 0; i < deps.length; i++) {
      const dep = deps[i];
      if (Object.prototype.hasOwnProperty.call(lockPackages, dep) && !seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  return needed;
}

function requestWheelFiles(files) {
  wheelReqSeq += 1;
  const reqId = wheelReqSeq;
  return new Promise(function (resolve, reject) {
    pendingWheelWaiters.set(reqId, { resolve: resolve, reject: reject });
    post({ t: 'dsh-web:pyodide-request-wheels', reqId: reqId, files: files });
  });
}

function fontPathFor(name) { return FONT_DIR + '/' + name; }

function isMatplotlibLoaded() {
  return !!(pyodide && pyodide.loadedPackages
    && Object.prototype.hasOwnProperty.call(pyodide.loadedPackages, 'matplotlib'));
}

function configureMatplotlibFonts(names) {
  if (!pyodide || !Array.isArray(names) || names.length === 0) return;
  const paths = [];
  for (let i = 0; i < names.length; i++) paths.push(fontPathFor(names[i]));
  pyodide.globals.set('__dsh_font_paths_json', JSON.stringify(paths));
  try {
    pyodide.runPython(PYTHON_FONT_CONFIG);
  } catch (e) {
  } finally {
    try { pyodide.globals.delete('__dsh_font_paths_json'); } catch (e) {}
  }
}

async function loadFonts(fontNames, matplotlibExpected) {
  if (!Array.isArray(fontNames)) return;
  const unique = [];
  for (let i = 0; i < fontNames.length; i++) {
    const name = fontNames[i];
    if (typeof name !== 'string') continue;
    if (!Object.prototype.hasOwnProperty.call(PYODIDE_FONT_FILES, name)) continue;
    if (loadedFonts.has(name)) continue;
    if (unique.indexOf(name) === -1) unique.push(name);
  }
  if (unique.length === 0) return;
  const assetKeys = [];
  for (let i = 0; i < unique.length; i++) assetKeys.push(PYODIDE_FONT_FILES[unique[i]]);
  const reply = await requestWheelFiles(assetKeys);
  if (!reply || reply.t === 'dsh-web:pyodide-wheels-error') {
    throw new Error(reply && reply.message ? reply.message : 'Pyodide font request failed');
  }
  const wheels = reply.wheels || {};
  const FS = pyodide.FS;
  FS.mkdirTree(FONT_DIR);
  for (let i = 0; i < unique.length; i++) {
    const name = unique[i];
    const file = PYODIDE_FONT_FILES[name];
    const buffer = wheels[file];
    if (!(buffer instanceof ArrayBuffer)) {
      throw new Error('Missing Pyodide font bytes for ' + name);
    }
    FS.writeFile(fontPathFor(name), new Uint8Array(buffer));
    loadedFonts.add(name);
  }
  if (isMatplotlibLoaded() || matplotlibExpected) configureMatplotlibFonts(unique);
}


function syncLoadedImports() {
  if (!pyodide || !lockPackages) return;
  const loaded = new Set();
  const loadedPackages = pyodide.loadedPackages || {};
  const names = Object.keys(lockPackages);
  for (let i = 0; i < names.length; i++) {
    const pkg = names[i];
    if (!Object.prototype.hasOwnProperty.call(loadedPackages, pkg)) continue;
    const entry = lockPackages[pkg] || {};
    const imports = Array.isArray(entry.imports) ? entry.imports : [];
    for (let j = 0; j < imports.length; j++) loaded.add(imports[j]);
  }
  pyodide.globals.set('__dsh_loaded_imports_json', JSON.stringify(Array.from(loaded)));
  try {
    pyodide.runPython("import json as __dsh_probe_json\n__dsh_loaded_imports = set(__dsh_probe_json.loads(__dsh_loaded_imports_json))");
  } finally {
    try { pyodide.globals.delete('__dsh_loaded_imports_json'); } catch (e) {}
  }
}

function readProbeReport() {
  const empty = { userMissed: [], libMissed: [], persistedOptional: [], loadedImports: [], excType: '', excMsg: '' };
  try {
    const raw = pyodide.runPython('__dsh_collect_probe_report()');
    const parsed = JSON.parse(String(raw));
    function strings(value) {
      return Array.isArray(value) ? value.filter(function (item) { return typeof item === 'string'; }) : [];
    }
    return {
      userMissed: strings(parsed && parsed.userMissed),
      libMissed: strings(parsed && parsed.libMissed),
      persistedOptional: strings(parsed && parsed.persistedOptional),
      loadedImports: strings(parsed && parsed.loadedImports),
      excType: parsed && typeof parsed.excType === 'string' ? parsed.excType : '',
      excMsg: parsed && typeof parsed.excMsg === 'string' ? parsed.excMsg : '',
    };
  } catch (e) {
    return empty;
  }
}

function importsForPackages(packages) {
  const imports = [];
  const seen = new Set();
  for (let i = 0; i < packages.length; i++) {
    const entry = lockPackages[packages[i]];
    const list = entry && Array.isArray(entry.imports) ? entry.imports : [];
    for (let j = 0; j < list.length; j++) {
      if (!seen.has(list[j])) {
        seen.add(list[j]);
        imports.push(list[j]);
      }
    }
  }
  return imports;
}

function evictPurePythonCallers(loadedImports) {
  pyodide.globals.set('__dsh_evict_imports_json', JSON.stringify(loadedImports));
  try {
    pyodide.runPython('__dsh_evict_pure_python_callers(__dsh_evict_imports_json)');
  } finally {
    try { pyodide.globals.delete('__dsh_evict_imports_json'); } catch (e) {}
  }
}

async function loadNeededPackages(needed) {
  const files = [];
  for (let i = 0; i < needed.length; i++) {
    const entry = lockPackages[needed[i]];
    if (!entry || typeof entry.file_name !== 'string') {
      throw new Error('Pyodide lock entry missing for ' + needed[i]);
    }
    if (files.indexOf(entry.file_name) === -1) files.push(entry.file_name);
  }
  if (files.length === 0) return;
  const reply = await requestWheelFiles(files);
  if (!reply || reply.t === 'dsh-web:pyodide-wheels-error') {
    throw new Error(reply && reply.message ? reply.message : 'Pyodide wheel request failed');
  }
  const wheels = reply.wheels || {};
  pendingWheelBytes.clear();
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const buffer = wheels[file];
    if (!(buffer instanceof ArrayBuffer)) {
      pendingWheelBytes.clear();
      throw new Error('Missing Pyodide wheel bytes for ' + file);
    }
    pendingWheelBytes.set('https://pyodide.local/' + file, new Uint8Array(buffer));
  }
  wheelFetchAllowed = true;
  try {
    await pyodide.loadPackage(needed, {
      checkIntegrity: false,
      messageCallback: function () {},
      errorCallback: function () {},
    });
  } finally {
    wheelFetchAllowed = false;
    pendingWheelBytes.clear();
  }
  syncLoadedImports();
}

async function preflightPackages(action, task) {
  const collected = collectPreflightSources(action, task);
  if (collected.sources.length === 0) return;
  const imports = scanPreflightImports(collected.sources);
  const needed = resolveNeededPackages(imports);
  if (needed.length > 0) await loadNeededPackages(needed);
  let matplotlibExpected = false;
  for (let i = 0; i < imports.length; i++) {
    if (imports[i] === 'matplotlib') {
      matplotlibExpected = true;
      break;
    }
  }
  const desiredFonts = collectNeededFonts(collected.sources, imports, []);
  const fonts = collectNeededFonts(collected.sources, imports, Array.from(loadedFonts));
  if (fonts.length > 0) await loadFonts(fonts, matplotlibExpected);
  if (matplotlibExpected && desiredFonts.length > 0) {
    const materializedDesired = [];
    for (let i = 0; i < desiredFonts.length; i++) {
      const name = desiredFonts[i];
      if (loadedFonts.has(name) && fonts.indexOf(name) === -1) materializedDesired.push(name);
    }
    if (materializedDesired.length > 0) configureMatplotlibFonts(materializedDesired);
  }
}

async function runTask(task) {
  if (typeof WebAssembly === 'undefined') throw new Error(__PYODIDE_WASM_UNAVAILABLE_JSON__);
  if (pyodide === null) throw new Error('Pyodide is not initialized');
  const action = parsePythonArgs(task.argv || ['python3']);
  const programStdin = action.kind === 'stdin' ? '' : String(task.stdin || '');
  stdinBytes = new TextEncoder().encode(programStdin);
  stdinOffset = 0;
  stdout = '';
  stderr = '';
  stdoutDecoder = new TextDecoder();
  stderrDecoder = new TextDecoder();
  try {
    await preflightPackages(action, task);
  } catch (error) {
    stderr += 'python3: ' + errorMessage(error) + '\n';
    const failedCtx = resetWorkspace(task);
    const failedDiff = diffWorkspace(failedCtx, task);
    post({
      t: 'dsh-web:pyodide-done',
      id: task.id,
      exitCode: 1,
      stdout: stdout,
      stderr: stderr,
      changes: failedDiff.changes,
      blockedPaths: failedDiff.blockedPaths,
    });
    return;
  }
  for (let attempt = 0; attempt <= MAX_REPLAYS; attempt += 1) {
    stdout = '';
    stderr = '';
    stdoutDecoder = new TextDecoder();
    stderrDecoder = new TextDecoder();
    stdinOffset = 0;
    const ctx = resetWorkspace(task);
    const spec = {
      kind: action.kind,
      pyArgs: action.pyArgs || [],
      argv: task.argv || ['python3'],
    };
    if (action.kind === 'code') spec.code = action.code;
    if (action.kind === 'script') spec.script = action.script;
    if (action.kind === 'module') spec.module = action.module;
    if (action.kind === 'stdin') spec.source = String(task.stdin || '');
    if (action.kind === 'error') spec.message = action.message;
    pyodide.globals.set('__dsh_spec_json', JSON.stringify(spec));
    pyodide.globals.set('__dsh_env_json', JSON.stringify(task.env || {}));
    pyodide.globals.set('__dsh_cwd', String(task.cwd || '/dsh'));
    pyodide.globals.set('__dsh_version', pythonVersion);
    let exitCode = 1;
    try {
      await pyodide.runPythonAsync(PYTHON_RUNNER);
      const raw = pyodide.globals.get('__dsh_exit_code');
      exitCode = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(exitCode)) exitCode = 1;
      try { pyodide.globals.delete('__dsh_exit_code'); } catch (e) {}
    } catch (error) {
      stderr += errorMessage(error) + '\n';
      exitCode = 1;
    } finally {
      stdout += stdoutDecoder.decode();
      stderr += stderrDecoder.decode();
    }
    const report = readProbeReport();
    const decision = classifyPyodideReplay({
      exitCode: exitCode,
      excType: report.excType,
      excMsg: report.excMsg,
      userMissed: report.userMissed,
      libMissed: report.libMissed,
      persistedOptional: report.persistedOptional,
      loadedImports: report.loadedImports,
      packageByImport: importToPkgObject,
    });
    const needed = resolveNeededPackages(decision.targets);
    const missingFonts = exitCode !== 0
      ? collectMissingFontsFromError(report.excMsg, Array.from(loadedFonts))
      : [];
    if ((needed.length === 0 && missingFonts.length === 0) || attempt >= MAX_REPLAYS) {
      const diff = diffWorkspace(ctx, task);
      post({
        t: 'dsh-web:pyodide-done',
        id: task.id,
        exitCode: exitCode,
        stdout: stdout,
        stderr: stderr,
        changes: diff.changes,
        blockedPaths: diff.blockedPaths,
      });
      return;
    }
    if (needed.length > 0) {
      const loadedImports = importsForPackages(needed);
      await loadNeededPackages(needed);
      if (decision.rule === 'library') {
        evictPurePythonCallers(loadedImports);
      }
    }
    if (missingFonts.length > 0) {
      await loadFonts(missingFonts, isMatplotlibLoaded());
    }
  }
}
self.onmessage = function (event) {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.t === 'dsh-web:pyodide-wheels' || message.t === 'dsh-web:pyodide-wheels-error') {
    const waiter = pendingWheelWaiters.get(message.reqId);
    if (waiter) {
      pendingWheelWaiters.delete(message.reqId);
      waiter.resolve(message);
    }
    return;
  }
  if (message.t === 'dsh-web:pyodide-init') {
    chain = chain.then(function () { return initialize(message.assets); }).then(function () {
      post({ t: 'dsh-web:pyodide-ready' });
    }, function (error) {
      post({ t: 'dsh-web:pyodide-init-error', message: errorMessage(error) });
    });
    return;
  }
  if (message.t === 'dsh-web:pyodide-run') {
    chain = chain.then(function () { return runTask(message); }).catch(function (error) {
      post({
        t: 'dsh-web:pyodide-done',
        id: message.id,
        exitCode: 1,
        stdout: '',
        stderr: 'python3: ' + errorMessage(error) + '\n',
        changes: [],
        blockedPaths: [],
      });
    });
  }
};
`

export function buildPyodideWorkerSource(): string {
  return WORKER_SOURCE
    .split('__PYTHON_RUNNER_JSON__').join(JSON.stringify(PYTHON_RUNNER))
    .split('__PYTHON_PREFLIGHT_JSON__').join(JSON.stringify(PYTHON_PREFLIGHT))
    .split('__PYTHON_PROBE_JSON__').join(JSON.stringify(PYTHON_PROBE))
    .split('__PYTHON_FONT_CONFIG_JSON__').join(JSON.stringify(PYTHON_FONT_CONFIG))
    .split('__PYODIDE_FONT_FILES_JSON__').join(JSON.stringify(PYODIDE_FONT_FILES))
    .split('__COLLECT_NEEDED_FONTS_JS__').join(collectNeededFonts.toString())
    .split('__COLLECT_MISSING_FONTS_JS__').join(collectMissingFontsFromError.toString())
    .split('__REPLAY_CLASSIFIER_JS__').join(classifyPyodideReplay.toString())
    .split('__PYODIDE_MAX_REPLAYS__').join(String(PYODIDE_MAX_REPLAYS))
    .split('__PYODIDE_WASM_UNAVAILABLE_JSON__').join(JSON.stringify(PYODIDE_WASM_UNAVAILABLE_MESSAGE))
}
