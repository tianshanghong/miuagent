/**
 * The immutable set of built-in shell commands exposed by `just-bash/browser`
 * to this deployment. Kept as a dependency-free static list so the Host Worker
 * does not eagerly parse just-bash; unit tests assert exact parity with
 * `getCommandNames()` minus the excluded host-only/browser-incompatible tools.
 */
export const BROWSER_SHELL_EXCLUDED_COMMANDS = Object.freeze([
  'tar', 'yq', 'xan', 'sqlite3', 'python3', 'python',
] as const)

// Sorted literal snapshot of just-bash 3.6.5 `getCommandNames()` minus exclusions.
const BROWSER_SHELL_COMMAND_NAMES = [
  'alias', 'awk', 'base64', 'basename', 'bash', 'cat', 'chmod', 'clear', 'column', 'comm',
  'cp', 'cut', 'date', 'diff', 'dirname', 'du', 'echo', 'egrep', 'env', 'expand', 'expr',
  'false', 'fgrep', 'file', 'find', 'fold', 'grep', 'gunzip', 'gzip', 'head', 'help',
  'history', 'hostname', 'html-to-markdown', 'join', 'jq', 'ln', 'ls', 'md5sum', 'mkdir',
  'mktemp', 'mv', 'nl', 'od', 'paste', 'printenv', 'printf', 'pwd', 'readlink', 'rev',
  'rg', 'rm', 'rmdir', 'sed', 'seq', 'sh', 'sha1sum', 'sha256sum', 'sleep', 'sort', 'split',
  'stat', 'strings', 'tac', 'tail', 'tee', 'time', 'timeout', 'touch', 'tr', 'true', 'tree',
  'unalias', 'unexpand', 'uniq', 'wc', 'which', 'whoami', 'xargs', 'yes', 'zcat',
] as const

class ReadonlyCommandSet extends Set<string> {
  constructor(names: readonly string[]) {
    super()
    for (const name of names) super.add(name)
  }

  override add(_value: string): this {
    throw new TypeError('BROWSER_SHELL_COMMANDS is immutable')
  }

  override delete(_value: string): boolean {
    throw new TypeError('BROWSER_SHELL_COMMANDS is immutable')
  }

  override clear(): void {
    throw new TypeError('BROWSER_SHELL_COMMANDS is immutable')
  }
}

export const BROWSER_SHELL_COMMANDS: ReadonlySet<string> = Object.freeze(
  new ReadonlyCommandSet(BROWSER_SHELL_COMMAND_NAMES.filter(
    name => !(BROWSER_SHELL_EXCLUDED_COMMANDS as readonly string[]).includes(name),
  )),
)
