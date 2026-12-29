import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '@deepseek-ai/dsh-experimental-webworker-runtime/src/storage/memory.ts'
import { HTML_CSP, WORKER_CSP } from '../src/gateway/app.ts'
import { buildEarlyAccessUrl, buildFeedbackUrl, EARLY_ACCESS_FORM_BASE_URLS, FEEDBACK_FORM_BASE_URLS, isSafeFeedbackUrl } from '../src/shared/early-access.ts'
import { buildSkillStarterPrompt } from '../src/shared/mcp-launch.ts'
import {
  GITHUB_OWNER_PATTERN, GITHUB_REF_PATTERN, GITHUB_REPO_PATTERN,
  SKILL_BINARY_EXTS, SKILL_MAX_DEPTH, SKILL_MAX_FILES, SKILL_MAX_SUBREQUESTS, SKILL_MAX_TOTAL_BYTES,
  SKILL_MAX_TREE_SUBREQUESTS, SKILL_MD_MAX_BYTES, SKILL_TREE_PATH,
  decodeUtf8TextStrict, encodeGitHubRepoPath, isValidSkillName, validateGitHubTreeQuery,
  validateSkillInstallPayload, validateSkillRelativePath,
  type SkillFilePayload,
} from '../src/shared/skill-validation.ts'
import {
  SkillRunnerController, SkillRunnerError, buildSkillBadgeMarkdown, fetchGitHubSkillBundle, mountSkillLaunchModal,
  parseAndValidateSkillMd, parseGitHubSkillSpec,
  type SkillBundle, type SkillLaunchViewState, type SkillRunnerEnvironment,
} from '../src/web/skill-runner.ts'
import { checkSkillExists, installSkillToVfs } from '../src/worker/skill-installer.ts'
import { dispatchWorkerControlFrame } from '../src/worker/control-router.ts'

// ── Fake DOM for launch-card tests ──────────────────────────────────────────

interface FakeEvent {
  type: string
  key?: string
  target?: unknown
  preventDefault?: () => void
}

class FakeElement {
  readonly tagName: string
  readonly attributes: Record<string, string> = {}
  readonly children: FakeElement[] = []
  parent: FakeElement | null = null
  readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>()
  private text = ''
  disabled = false
  checked = false
  inert = false
  id = ''
  className = ''
  href = ''
  removed = false

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text
    return this.text + this.children.map(child => child.textContent).join('')
  }

  set textContent(value: string) {
    this.text = String(value)
    for (const child of this.children) child.parent = null
    this.children.length = 0
  }

  set innerHTML(_value: string) {
    throw new Error('innerHTML must never be assigned')
  }

  get innerHTML(): string {
    throw new Error('innerHTML must never be read')
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parent !== null) {
      const index = child.parent.children.indexOf(child)
      if (index >= 0) child.parent.children.splice(index, 1)
    }
    child.parent = this
    this.children.push(child)
    return child
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = null
    this.children.length = 0
    this.text = ''
    for (const node of nodes) this.appendChild(node)
  }

  remove(): void {
    this.removed = true
    if (this.parent !== null) {
      const index = this.parent.children.indexOf(this)
      if (index >= 0) this.parent.children.splice(index, 1)
      this.parent = null
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'href') this.href = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  removeAttribute(name: string): void {
    delete this.attributes[name]
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }

  dispatchEvent(event: FakeEvent): void {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event)
  }

  click(): void {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click', target: this, preventDefault() {} })
  }
}

class FakeDocument {
  readonly root = new FakeElement('div')
  readonly head = new FakeElement('head')
  readonly body = new FakeElement('body')
  readonly created: FakeElement[] = []
  readonly keydownListeners = new Set<(event: FakeEvent) => void>()

  constructor() {
    this.root.id = 'root'
    this.root.setAttribute('id', 'root')
    this.body.parent = this as unknown as FakeElement
  }

  createElement(tag: string): FakeElement {
    const element = new FakeElement(tag)
    this.created.push(element)
    return element
  }

  getElementById(id: string): FakeElement | null {
    if (id === 'root') return this.root
    const find = (node: FakeElement): FakeElement | null => {
      if (node.id === id || node.attributes.id === id) return node
      for (const child of node.children) {
        const found = find(child)
        if (found !== null) return found
      }
      return null
    }
    return find(this.head) ?? find(this.body)
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    if (type === 'keydown') this.keydownListeners.add(listener)
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void): void {
    if (type === 'keydown') this.keydownListeners.delete(listener)
  }

  dispatchKeydown(key: string): void {
    for (const listener of [...this.keydownListeners]) {
      listener({ type: 'keydown', key, preventDefault() {} })
    }
  }

  asDocument(): Document {
    return this as unknown as Document
  }
}

function walk(node: FakeElement, visit: (element: FakeElement) => void): void {
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function findAll(root: FakeElement, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = []
  walk(root, element => { if (predicate(element)) out.push(element) })
  return out
}

function findByLaunch(root: FakeElement, value: string): FakeElement[] {
  return findAll(root, element => element.attributes['data-miuagent-skill-launch'] === value)
}

function findOneByLaunch(root: FakeElement, value: string): FakeElement {
  const matches = findByLaunch(root, value)
  if (matches.length === 0) throw new Error(`missing data-miuagent-skill-launch="${value}"`)
  return matches[0] as FakeElement
}

// ── Fetch mock helper ────────────────────────────────────────────────────────

interface FetchCall {
  url: string
  init: RequestInit
}

type FetchHandler = (url: string, init: RequestInit) => Response

function mockFetch(handler: FetchHandler): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const requestInit = init ?? {}
    calls.push({ url, init: requestInit })
    return handler(url, requestInit)
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, calls }
}

function response(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const merged = new Headers(headers)
  if (body instanceof Uint8Array) {
    return new Response(body as unknown as BodyInit, { status, headers: merged })
  }
  if (typeof body === 'string') return new Response(body, { status, headers: merged })
  merged.set('content-type', 'application/json')
  return new Response(JSON.stringify(body), { status, headers: merged })
}

const ENTRY_SKILL_MD = '---\nname: invoice-demo\ndescription: Demo invoice helper\n---\n# Demo invoice skill\nFollow the steps.\n'

function demoTreePayload(ref = 'main'): Record<string, unknown> {
  return {
    owner: 'demo',
    repo: 'repo',
    ref,
    dirPath: 'skills/invoice-demo',
    files: ['SKILL.md', 'helper.py', 'templates/out.j2'],
    skippedFiles: ['preview.png'],
  }
}

function demoBundle(overrides: Partial<SkillBundle> = {}): SkillBundle {
  const files = [
    { path: 'SKILL.md', content: ENTRY_SKILL_MD, bytes: ENTRY_SKILL_MD.length },
    { path: 'helper.py', content: 'print("helper")\n', bytes: 16 },
  ]
  return {
    name: 'invoice-demo',
    description: 'Demo invoice helper',
    modelInvocable: true,
    userInvocable: true,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    owner: 'demo',
    repo: 'repo',
    ref: 'main',
    dirPath: 'skills/invoice-demo',
    sourceUrl: 'https://github.com/demo/repo/tree/main/skills/invoice-demo',
    partial: false,
    skippedFiles: ['preview.png'],
    ...overrides,
  }
}

// ── CSP, early access, and gateway invariants ───────────────────────────────

describe('V2.9 gateway, CSP and early-access constants', () => {
  it('tightens HTML_CSP connect-src to same-origin discovery plus raw data and leaves WORKER_CSP unchanged', () => {
    expect(HTML_CSP).toContain("connect-src 'self' https://api.deepseek.com https://raw.githubusercontent.com blob:")
    expect(HTML_CSP).not.toContain('api.github.com')
    expect(WORKER_CSP).not.toContain('api.github.com')
    expect(WORKER_CSP).not.toContain('raw.githubusercontent.com')
    expect(WORKER_CSP).toBe([
      "default-src 'self'",
      "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
      "connect-src 'self' https: http://127.0.0.1:* http://localhost:* blob:",
      "worker-src 'self' blob:",
      "object-src 'none'",
    ].join('; '))
    const root = resolve(process.cwd())
    const appSource = readFileSync(resolve(root, 'src', 'gateway', 'app.ts'), 'utf8')
    expect(appSource).not.toContain('/_skill/*')
    expect(appSource).toContain('app.get(SKILL_TREE_PATH, handleSkillTree)')
    expect(readFileSync(resolve(root, 'src', 'gateway', 'entry-cf.ts'), 'utf8')).toContain("pathname === '/_skill/tree'")
    expect(readFileSync(resolve(root, 'src', 'gateway', 'entry-node.ts'), 'utf8')).not.toContain('/_skill')
    const pyodideSandbox = readFileSync(resolve(root, 'src', 'web', 'pyodide-sandbox.ts'), 'utf8')
    expect(pyodideSandbox).toContain("connect-src blob:")
  })

  it('builds the four official bilingual early-access URLs and feedback URLs while keeping Tally literals out of client and index', () => {
    expect(EARLY_ACCESS_FORM_BASE_URLS).toEqual({
      en: 'https://tally.so/r/zEeaJg',
      zh: 'https://tally.so/r/M159dl',
    })
    expect(buildEarlyAccessUrl('managed_credits', 'en')).toBe('https://tally.so/r/zEeaJg?interest=managed_credits')
    expect(buildEarlyAccessUrl('managed_credits', 'zh')).toBe('https://tally.so/r/M159dl?interest=managed_credits')
    expect(buildEarlyAccessUrl('cloud_sandbox', 'en')).toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox')
    expect(buildEarlyAccessUrl('cloud_sandbox', 'zh')).toBe('https://tally.so/r/M159dl?interest=cloud_sandbox')
    expect(buildEarlyAccessUrl('cloud_sandbox')).toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox')
    expect(buildEarlyAccessUrl('cloud_sandbox', 'en', 'mcp_launch_card'))
      .toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox&source=mcp_launch_card')
    expect(buildEarlyAccessUrl('cloud_sandbox', 'zh', 'mcp_launch_card'))
      .toBe('https://tally.so/r/M159dl?interest=cloud_sandbox&source=mcp_launch_card')
    expect(buildEarlyAccessUrl('cloud_sandbox', 'en', 'other' as 'mcp_launch_card'))
      .toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox')
    expect(FEEDBACK_FORM_BASE_URLS).toEqual({
      en: 'https://tally.so/r/kb55Wo',
      zh: 'https://tally.so/r/LDXXYl',
    })
    expect(buildFeedbackUrl('sidebar_menu', 'en')).toBe('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
    expect(buildFeedbackUrl('sidebar_menu', 'zh')).toBe('https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh')
    expect(buildFeedbackUrl('sidebar_menu')).toBe('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')
    expect(buildFeedbackUrl('unsupported' as 'sidebar_menu', 'en')).toBe('')
    expect(isSafeFeedbackUrl('https://tally.so/r/kb55Wo?source=sidebar_menu&lang=en')).toBe(true)
    expect(isSafeFeedbackUrl('https://tally.so/r/LDXXYl?source=sidebar_menu&lang=zh')).toBe(true)
    for (const unsafe of [
      'http://tally.so/r/kb55Wo', 'javascript:alert(1)', 'https://evil.example/r/kb55Wo',
      'https://tally.so/r/other', 'https://user:pass@tally.so/r/kb55Wo', '',
    ]) {
      expect(isSafeFeedbackUrl(unsafe), unsafe).toBe(false)
    }
    const clientSource = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'client.js'), 'utf8')
    const pluginIndex = readFileSync(resolve(process.cwd(), 'packages', 'miuagent-branding', 'lib', 'index.js'), 'utf8')
    for (const forbidden of ['tally.so', 'kb55Wo', 'LDXXYl', 'zEeaJg', 'M159dl', 'feedbackUi']) {
      expect(clientSource, `client.js must not contain ${forbidden}`).not.toContain(forbidden)
      expect(pluginIndex, `index.js must not contain ${forbidden}`).not.toContain(forbidden)
    }
    expect(clientSource).toContain('feedbackUrl')
    expect(clientSource).toContain('/^https:\\/\\//i')
    const mainSource = readFileSync(resolve(process.cwd(), 'src', 'web', 'main.ts'), 'utf8')
    expect(mainSource).toContain('feedbackUrl:')
    expect(mainSource).toContain('isSafeFeedbackUrl')
    expect(mainSource).toContain("source !== 'sidebar_menu'")
  })
})

// ── Shared validation ────────────────────────────────────────────────────────

describe('shared skill validation invariants', () => {
  it('validates names, relative paths, strict UTF-8 and install payloads', () => {
    expect(isValidSkillName('invoice-pdf-extractor')).toBe(true)
    expect(isValidSkillName('a')).toBe(true)
    expect(isValidSkillName('Bad-Name')).toBe(false)
    expect(isValidSkillName('a--b')).toBe(false)
    expect(isValidSkillName('../x')).toBe(false)
    expect(validateSkillRelativePath('SKILL.md')).toBe('SKILL.md')
    expect(validateSkillRelativePath('scripts/run.py')).toBe('scripts/run.py')
    expect(validateSkillRelativePath('a/b/c/d.txt')).toBe('a/b/c/d.txt')
    expect(validateSkillRelativePath('a/b/c/d/e.txt')).toBeNull()
    expect(validateSkillRelativePath('')).toBeNull()
    expect(validateSkillRelativePath('/abs.txt')).toBeNull()
    expect(validateSkillRelativePath('trail/')).toBeNull()
    expect(validateSkillRelativePath('back\\slash.txt')).toBeNull()
    expect(validateSkillRelativePath('a//b.txt')).toBeNull()
    expect(validateSkillRelativePath('./a.txt')).toBeNull()
    expect(validateSkillRelativePath('../a.txt')).toBeNull()
    expect(validateSkillRelativePath('.hidden/a.txt')).toBeNull()
    expect(validateSkillRelativePath('node_modules/a.js')).toBeNull()
    expect(validateSkillRelativePath('dist/a.js')).toBeNull()
    expect(validateSkillRelativePath('a\u0001b.txt')).toBeNull()
    expect(SKILL_MAX_FILES).toBe(20)
    expect(SKILL_MD_MAX_BYTES).toBe(65_536)
    expect(SKILL_MAX_TOTAL_BYTES).toBe(524_288)
    expect(SKILL_MAX_DEPTH).toBe(3)
    expect(SKILL_MAX_SUBREQUESTS).toBe(20)
    expect(SKILL_MAX_TREE_SUBREQUESTS).toBe(10)
    expect(SKILL_TREE_PATH).toBe('/_skill/tree')
    expect(SKILL_BINARY_EXTS.has('.png')).toBe(true)
    expect(GITHUB_OWNER_PATTERN.test('octo')).toBe(true)
    expect(GITHUB_REPO_PATTERN.test('my.repo')).toBe(true)
    expect(GITHUB_REF_PATTERN.test('release-1.2')).toBe(true)
    expect(encodeGitHubRepoPath('skills/a b/c')).toBe('skills/a%20b/c')
    expect(encodeGitHubRepoPath('')).toBe('')
    expect(validateGitHubTreeQuery({ owner: 'octo', repo: 'my.repo' }))
      .toEqual({ ok: true, owner: 'octo', repo: 'my.repo', ref: undefined, dirPath: '' })
    expect(validateGitHubTreeQuery({ owner: 'octo', repo: 'my.repo', ref: '', path: '' }))
      .toEqual({ ok: true, owner: 'octo', repo: 'my.repo', ref: undefined, dirPath: '' })
    expect(validateGitHubTreeQuery({ owner: 'octo', repo: 'repo', ref: 'main', path: 'skills/demo' }))
      .toEqual({ ok: true, owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo' })
    for (const invalid of [
      { owner: '', repo: 'repo' },
      { owner: '..', repo: 'repo' },
      { owner: 'a'.repeat(40), repo: 'repo' },
      { owner: 'octo', repo: 'a'.repeat(101) },
      { owner: 'octo', repo: 'repo', ref: 'a'.repeat(129) },
      { owner: 'octo', repo: 'repo', path: '..' },
      { owner: 'octo', repo: 'repo', path: '../secret' },
      { owner: 'octo', repo: 'repo', path: '%2e%2e%2fsecret' },
      { owner: 'octo', repo: 'repo', path: '.git/config' },
      { owner: 'octo', repo: 'repo', path: 'a\\b' },
      { owner: 'octo', repo: 'repo', path: 'a\u0001b' },
      { owner: 'octo', repo: 'repo', path: 'a'.repeat(513) },
      { owner: 'octo', repo: 'repo', path: Array.from({ length: 17 }, () => 'a').join('/') },
    ]) {
      expect(validateGitHubTreeQuery(invalid), JSON.stringify(invalid)).toMatchObject({ ok: false })
    }

    expect(decodeUtf8TextStrict(new TextEncoder().encode('ok'))).toBe('ok')
    expect(decodeUtf8TextStrict(new Uint8Array([0x6f, 0x00, 0x6b]))).toBeNull()
    expect(decodeUtf8TextStrict(new Uint8Array([0xff, 0xfe]))).toBeNull()

    const skillFiles: SkillFilePayload[] = [
      { path: 'SKILL.md', content: '---\nname: demo\ndescription: d\n---\n' },
      { path: 'scripts/run.py', content: 'print(1)\n' },
    ]
    expect(validateSkillInstallPayload('demo', skillFiles)).toEqual({
      ok: true, totalBytes: skillFiles[0]!.content.length + skillFiles[1]!.content.length,
    })
    expect(validateSkillInstallPayload('Bad', skillFiles)).toMatchObject({ ok: false, code: 'invalid_name' })
    expect(validateSkillInstallPayload('demo', [])).toMatchObject({ ok: false, code: 'invalid_files' })
    expect(validateSkillInstallPayload('demo', [{ path: 'README.md', content: 'x' }]))
      .toMatchObject({ ok: false, code: 'missing_skill_md' })
    expect(validateSkillInstallPayload('demo', [
      { path: 'SKILL.md', content: 'x' }, { path: 'SKILL.md', content: 'y' },
    ])).toMatchObject({ ok: false, code: 'duplicate_path' })
    expect(validateSkillInstallPayload('demo', [{ path: '../x', content: 'x' }]))
      .toMatchObject({ ok: false, code: 'invalid_path' })
    expect(validateSkillInstallPayload('demo', [{ path: 'SKILL.md', content: 'a\0b' }]))
      .toMatchObject({ ok: false, code: 'invalid_content' })
    expect(validateSkillInstallPayload('demo', Array.from({ length: 20 }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `f${index}.txt`, content: 'x',
    })))).toMatchObject({ ok: true })
    expect(validateSkillInstallPayload('demo', Array.from({ length: 21 }, (_, index) => ({
      path: index === 0 ? 'SKILL.md' : `f${index}.txt`, content: 'x',
    })))).toMatchObject({ ok: false, code: 'too_many_files' })
    expect(validateSkillInstallPayload('demo', [
      { path: 'SKILL.md', content: 'a'.repeat(SKILL_MD_MAX_BYTES) },
    ])).toMatchObject({ ok: true })
    expect(validateSkillInstallPayload('demo', [
      { path: 'SKILL.md', content: 'a'.repeat(SKILL_MD_MAX_BYTES + 1) },
    ])).toEqual({ ok: false, code: 'too_large', message: 'SKILL.md exceeds 65536 bytes' })
    expect(validateSkillInstallPayload('demo', [
      { path: 'SKILL.md', content: 'x' }, { path: 'big.txt', content: 'a'.repeat(SKILL_MAX_TOTAL_BYTES) },
    ])).toMatchObject({ ok: false, code: 'too_large' })
    expect(validateSkillInstallPayload('demo', [
      { path: 'SKILL.md', content: 'x' }, { path: 'medium.txt', content: 'a'.repeat(200_000) },
    ])).toMatchObject({ ok: true })
  })
})

// ── GitHub spec parsing ──────────────────────────────────────────────────────

describe('parseGitHubSkillSpec', () => {
  it('normalizes all six supported forms', () => {
    expect(parseGitHubSkillSpec('octo/repo')).toEqual({ owner: 'octo', repo: 'repo', ref: undefined, dirPath: '' })
    expect(parseGitHubSkillSpec(' octo/repo/ ')).toEqual({ owner: 'octo', repo: 'repo', ref: undefined, dirPath: '' })
    expect(parseGitHubSkillSpec('octo/repo/main')).toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: '' })
    expect(parseGitHubSkillSpec('octo/repo/main/skills/demo'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo' })
    expect(parseGitHubSkillSpec('https://github.com/octo/repo/'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: undefined, dirPath: '' })
    expect(parseGitHubSkillSpec('https://github.com/octo/repo/tree/main/skills/demo/'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo' })
    expect(parseGitHubSkillSpec('https://github.com/octo/repo/blob/main/skills/demo/SKILL.md'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo' })
    expect(parseGitHubSkillSpec('https://github.com/octo/repo/blob/main/SKILL.md'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: '' })
    expect(parseGitHubSkillSpec('https://raw.githubusercontent.com/octo/repo/main/skills/demo/SKILL.md'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo' })
    expect(parseGitHubSkillSpec('https://raw.githubusercontent.com/octo/repo/v2/SKILL.md'))
      .toEqual({ owner: 'octo', repo: 'repo', ref: 'v2', dirPath: '' })
    expect(parseGitHubSkillSpec('https://github.com/octo/repo/tree/main')).toEqual({
      owner: 'octo', repo: 'repo', ref: 'main', dirPath: '',
    })
    expect(parseGitHubSkillSpec('octo/repo/main/templates')).toEqual({
      owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'templates',
    })
  })

  it('rejects non-https, other hosts, userinfo, ports, traversal, hidden segments and control chars', () => {
    const invalid = [
      '', '   ', 'onlyowner', 'http://github.com/octo/repo', 'https://gitlab.com/octo/repo',
      'https://user:pass@github.com/octo/repo', 'https://github.com:8443/octo/repo',
      'https://github.com/octo/repo/tree/main/../secret', 'https://github.com/octo/repo/tree/main/.hidden',
      'https://github.com/octo/repo/tree/main/%2e%2e/secret', 'https://raw.githubusercontent.com/octo/repo/main/../SKILL.md',
      'octo/repo/main/../secret', 'octo/repo/main/.git/config', '../repo', 'octo/repo/main/a\u0001b',
      'https://github.com/octo/repo?x=1', 'https://github.com/octo/repo#frag',
      'https://github.com/octo/repo/blob/main/README.md', 'https://raw.githubusercontent.com/octo/repo/main/README.md',
      'https://github.com/octo/repo/issues/1', 'github.com/octo/repo',
      `octo/repo/main/${'a'.repeat(513)}`,
      `${'a'.repeat(40)}/repo`,
      `octo/${'a'.repeat(101)}`,
      `octo/repo/${'a'.repeat(129)}`,
    ]
    for (const candidate of invalid) {
      expect(() => parseGitHubSkillSpec(candidate), candidate).toThrowError(SkillRunnerError)
      try {
        parseGitHubSkillSpec(candidate)
      } catch (error) {
        expect((error as SkillRunnerError).code, candidate).toBe('invalid_url')
      }
    }
  })
})

// ── SKILL.md frontmatter parsing ────────────────────────────────────────────

describe('parseAndValidateSkillMd', () => {
  it('parses valid frontmatter, strict booleans, and invocation policy', () => {
    expect(parseAndValidateSkillMd(ENTRY_SKILL_MD)).toEqual({
      name: 'invoice-demo',
      description: 'Demo invoice helper',
      modelInvocable: true,
      userInvocable: true,
    })
    expect(parseAndValidateSkillMd('---\r\nname: a-b\r\ndescription: d\r\ndisable-model-invocation: true\r\nuser-invocable: "no"\r\n---\r\nbody'))
      .toEqual({ name: 'a-b', description: 'd', modelInvocable: false, userInvocable: false })
    expect(parseAndValidateSkillMd('---\nname: a\ndescription: d\ndisable-model-invocation: "off"\nuser-invocable: 0\n---\n'))
      .toEqual({ name: 'a', description: 'd', modelInvocable: true, userInvocable: false })
    expect(parseAndValidateSkillMd('---\nname: a\ndescription: d\nuser-invocable: yes\n---\n'))
      .toMatchObject({ modelInvocable: true, userInvocable: true })
  })

  it('rejects missing frontmatter, invalid fields, legacy camelCase keys and bad booleans', () => {
    const invalid = [
      'no frontmatter',
      '---\nname: a\ndescription: d\n',
      '---\nname: Bad\ndescription: d\n---\n',
      '---\nname: a\n---\n',
      '---\ndescription: d\n---\n',
      '---\nname: a\ndescription: ""\n---\n',
      '---\nname: a\ndescription: d\ndisableModelInvocation: true\n---\n',
      '---\nname: a\ndescription: d\nmodelInvocable: false\n---\n',
      '---\nname: a\ndescription: d\nuserInvocable: false\n---\n',
      '---\nname: a\ndescription: d\nuser-invocable: maybe\n---\n',
      '---\n[1, 2]\n---\n',
      '---\n: : bad yaml :\n---\n',
    ]
    for (const content of invalid) {
      try {
        parseAndValidateSkillMd(content)
        throw new Error(`expected rejection for ${content}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SkillRunnerError)
        expect((error as SkillRunnerError).code).toBe('invalid_skill')
      }
    }
  })
})

// ── Direct GitHub bundle fetch (mocked, zero external network) ──────────────

describe('fetchGitHubSkillBundle', () => {
  const treeUrl = (query: string): string => `${SKILL_TREE_PATH}?${query}`

  it('calls /_skill/tree once for discovery, downloads raw data, skips raw non-text files, and verifies fetch init', async () => {
    const badBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x41])
    const handler: FetchHandler = (url) => {
      if (url === treeUrl('owner=octo&repo=repo&ref=main&path=skills%2Fdemo')) {
        return response(200, {
          owner: 'octo', repo: 'repo', ref: 'main', dirPath: 'skills/demo',
          files: ['SKILL.md', 'helper.py', 'templates/out.j2', 'bad.txt'],
          skippedFiles: ['preview.png'],
        })
      }
      if (url === 'https://raw.githubusercontent.com/octo/repo/main/skills/demo/SKILL.md') return response(200, ENTRY_SKILL_MD)
      if (url === 'https://raw.githubusercontent.com/octo/repo/main/skills/demo/helper.py') return response(200, 'print("helper")\n')
      if (url === 'https://raw.githubusercontent.com/octo/repo/main/skills/demo/bad.txt') return response(200, badBytes)
      if (url === 'https://raw.githubusercontent.com/octo/repo/main/skills/demo/templates/out.j2') return response(200, 'Hello {{ name }}\n')
      throw new Error(`unexpected fetch ${url}`)
    }
    const { fetch, calls } = mockFetch(handler)
    const bundle = await fetchGitHubSkillBundle('octo/repo/main/skills/demo', { fetch })
    expect(bundle.name).toBe('invoice-demo')
    expect(bundle.description).toBe('Demo invoice helper')
    expect(bundle.modelInvocable).toBe(true)
    expect(bundle.userInvocable).toBe(true)
    expect(bundle.files.map(file => file.path)).toEqual(['SKILL.md', 'helper.py', 'templates/out.j2'])
    expect(bundle.partial).toBe(false)
    expect(bundle.skippedFiles).toEqual(['preview.png', 'bad.txt'])
    expect(bundle.sourceUrl).toBe('https://github.com/octo/repo/tree/main/skills/demo')

    expect(calls[0]?.url).toBe(treeUrl('owner=octo&repo=repo&ref=main&path=skills%2Fdemo'))
    expect(calls.filter(call => call.url.startsWith('/_skill/tree'))).toHaveLength(1)
    expect(calls.some(call => call.url.includes('api.github.com'))).toBe(false)
    expect(calls.some(call => call.url.includes('download_url'))).toBe(false)
    expect(calls.some(call => call.url.includes('evil.example'))).toBe(false)
    const rawCalls = calls.filter(call => call.url.startsWith('https://raw.githubusercontent.com/'))
    expect(rawCalls).toHaveLength(4)
    expect(rawCalls[0]?.url).toBe('https://raw.githubusercontent.com/octo/repo/main/skills/demo/SKILL.md')
    for (const call of calls) {
      expect(call.init.method).toBe('GET')
      expect(call.init.credentials).toBe('omit')
      expect(call.init.referrerPolicy).toBe('no-referrer')
      expect(call.init.redirect).toBe('error')
      expect(call.init.cache).toBe('default')
      expect(call.init.headers).toBeUndefined()
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    }
    const reloadMock = mockFetch(handler)
    await fetchGitHubSkillBundle('octo/repo/main/skills/demo', { fetch: reloadMock.fetch, reload: true })
    expect(reloadMock.calls.every(call => call.init.cache === 'reload')).toBe(true)
  })

  it('uses reload cache mode and takes the server-resolved ref when the link omits ref', async () => {
    const handler: FetchHandler = (url) => {
      if (url === treeUrl('owner=octo&repo=repo')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'trunk', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      if (url === treeUrl('owner=octo&repo=repo&ref=feature')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'feature', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      if (url === 'https://raw.githubusercontent.com/octo/repo/trunk/SKILL.md') return response(200, ENTRY_SKILL_MD)
      if (url === 'https://raw.githubusercontent.com/octo/repo/feature/SKILL.md') return response(200, ENTRY_SKILL_MD)
      throw new Error(`unexpected fetch ${url}`)
    }
    const { fetch, calls } = mockFetch(handler)
    const bundle = await fetchGitHubSkillBundle('octo/repo', { fetch, reload: true })
    expect(bundle.ref).toBe('trunk')
    expect(bundle.sourceUrl).toBe('https://github.com/octo/repo/tree/trunk')
    expect(calls.every(call => call.init.cache === 'reload')).toBe(true)
    expect(calls.filter(call => call.url.startsWith('/_skill/tree'))).toHaveLength(1)

    const explicitRef = mockFetch(handler)
    const feature = await fetchGitHubSkillBundle('octo/repo/feature', { fetch: explicitRef.fetch })
    expect(feature.ref).toBe('feature')
    expect(feature.sourceUrl).toBe('https://github.com/octo/repo/tree/feature')
    expect(explicitRef.calls[0]?.url).toBe(treeUrl('owner=octo&repo=repo&ref=feature'))
  })

  it('falls back to raw.githubusercontent.com/.../HEAD/.../SKILL.md on tree 403 rate limit and 429', async () => {
    for (const status of [403, 429] as const) {
      const handler: FetchHandler = (url) => {
        if (url === treeUrl('owner=octo&repo=repo')) {
          return response(status, { error: { code: 'rate_limit' } }, status === 403 ? { 'x-ratelimit-remaining': '0' } : {})
        }
        if (url === 'https://raw.githubusercontent.com/octo/repo/HEAD/SKILL.md') return response(200, ENTRY_SKILL_MD)
        throw new Error(`unexpected fetch ${url}`)
      }
      const { fetch, calls } = mockFetch(handler)
      const bundle = await fetchGitHubSkillBundle('octo/repo', { fetch })
      expect(bundle.partial).toBe(true)
      expect(bundle.partialReason).toBe('rate_limit')
      expect(bundle.files.map(file => file.path)).toEqual(['SKILL.md'])
      expect(bundle.skippedFiles).toEqual([])
      expect(bundle.ref).toBe('HEAD')
      expect(bundle.sourceUrl).toBe('https://github.com/octo/repo/tree/HEAD')
      expect(calls).toHaveLength(2)
      expect(calls[0]?.url).toBe(treeUrl('owner=octo&repo=repo'))
    }
    const { fetch } = mockFetch(() => response(403, { error: { code: 'forbidden' } }))
    await expect(fetchGitHubSkillBundle('octo/repo', { fetch })).rejects.toMatchObject({ code: 'http_error' })

    const oversizedFallback = mockFetch((url) => {
      if (url === treeUrl('owner=octo&repo=repo')) return response(429, { error: { code: 'rate_limit' } })
      if (url === 'https://raw.githubusercontent.com/octo/repo/HEAD/SKILL.md') {
        return response(200, new Uint8Array(SKILL_MD_MAX_BYTES + 1).fill(0x61))
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    await expect(fetchGitHubSkillBundle('octo/repo', { fetch: oversizedFallback.fetch }))
      .rejects.toMatchObject({ code: 'rate_limit' })
  })

  it('maps 404, 400, 422, 5xx, invalid JSON and network failures to SkillRunnerError codes', async () => {
    const rootTree = treeUrl('owner=octo&repo=repo')
    const cases: Array<{ name: string; handler: FetchHandler; code: string }> = [
      { name: '404', handler: () => response(404, { error: { code: 'not_found' } }), code: 'not_found' },
      { name: '400', handler: () => response(400, { error: { code: 'invalid_url' } }), code: 'invalid_url' },
      { name: '422 invalid', handler: () => response(422, { error: { code: 'invalid_skill' } }), code: 'invalid_skill' },
      { name: '422 limit', handler: () => response(422, { error: { code: 'limit_exceeded' } }), code: 'limit_exceeded' },
      { name: '500', handler: () => response(500, { error: { code: 'http_error' } }), code: 'http_error' },
      { name: 'invalid json', handler: () => response(200, 'not json'), code: 'invalid_skill' },
    ]
    for (const entry of cases) {
      const mock = mockFetch(entry.handler)
      await expect(fetchGitHubSkillBundle('octo/repo', { fetch: mock.fetch }), entry.name)
        .rejects.toMatchObject({ code: entry.code })
      expect(mock.calls[0]?.url, entry.name).toBe(rootTree)
    }
    const offline = mockFetch(() => { throw new TypeError('network down') })
    await expect(fetchGitHubSkillBundle('octo/repo', { fetch: offline.fetch }))
      .rejects.toMatchObject({ code: 'network_error' })
  })

  it('rejects malicious /_skill/tree responses and enforces the client-side file limit', async () => {
    const base = { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] }
    const invalidCases: Array<{ name: string; payload: unknown; code: string }> = [
      { name: 'non-object', payload: [], code: 'invalid_skill' },
      { name: 'missing ref', payload: { ...base, ref: '' }, code: 'invalid_skill' },
      { name: 'bad ref', payload: { ...base, ref: '../main' }, code: 'invalid_skill' },
      { name: 'non-array files', payload: { ...base, files: 'SKILL.md' }, code: 'invalid_skill' },
      { name: 'empty files', payload: { ...base, files: [] }, code: 'invalid_skill' },
      { name: 'missing SKILL.md', payload: { ...base, files: ['helper.py'] }, code: 'invalid_skill' },
      { name: 'duplicate files', payload: { ...base, files: ['SKILL.md', 'SKILL.md'] }, code: 'invalid_skill' },
      { name: 'invalid path', payload: { ...base, files: ['SKILL.md', '../evil.py'] }, code: 'invalid_skill' },
      { name: 'hidden path', payload: { ...base, files: ['SKILL.md', '.secret'] }, code: 'invalid_skill' },
      {
        name: 'too many files',
        payload: { ...base, files: ['SKILL.md', ...Array.from({ length: 20 }, (_, index) => `f${index}.txt`)] },
        code: 'limit_exceeded',
      },
      { name: 'non-array skipped', payload: { ...base, skippedFiles: 'preview.png' }, code: 'invalid_skill' },
      { name: 'bad skipped item', payload: { ...base, skippedFiles: [1] }, code: 'invalid_skill' },
    ]
    for (const entry of invalidCases) {
      const mock = mockFetch(() => response(200, entry.payload))
      await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: mock.fetch }), entry.name)
        .rejects.toMatchObject({ code: entry.code })
      expect(mock.calls, entry.name).toHaveLength(1)
    }
  })

  it('reorders SKILL.md first, rejects invalid YAML or legacy frontmatter, and enforces total raw size limits', async () => {
    const reorderHandler: FetchHandler = (url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['helper.py', 'SKILL.md'], skippedFiles: [] })
      }
      if (url.endsWith('/helper.py')) return response(200, 'print("helper")\n')
      if (url.endsWith('/SKILL.md')) return response(200, ENTRY_SKILL_MD)
      throw new Error(`unexpected fetch ${url}`)
    }
    const reordered = mockFetch(reorderHandler)
    const bundle = await fetchGitHubSkillBundle('octo/repo/main', { fetch: reordered.fetch })
    expect(bundle.files.map(file => file.path)).toEqual(['SKILL.md', 'helper.py'])
    const rawCalls = reordered.calls.filter(call => call.url.startsWith('https://raw.githubusercontent.com/'))
    expect(rawCalls[0]?.url).toBe('https://raw.githubusercontent.com/octo/repo/main/SKILL.md')

    const badSkill = '---\nname: demo\ndescription: d\ndisableModelInvocation: true\n---\n'
    const legacy = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      return response(200, badSkill)
    })
    await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: legacy.fetch }))
      .rejects.toMatchObject({ code: 'invalid_skill' })

    const skillMd = `---\nname: demo\ndescription: d\n---\n${'a'.repeat(30_000)}`
    const bigPart = 'b'.repeat(300_000)
    const tooLarge = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, {
          owner: 'octo', repo: 'repo', ref: 'main', dirPath: '',
          files: ['SKILL.md', 'big1.txt', 'big2.txt'], skippedFiles: [],
        })
      }
      if (url.endsWith('/SKILL.md')) return response(200, skillMd)
      if (url.endsWith('/big1.txt') || url.endsWith('/big2.txt')) return response(200, bigPart)
      throw new Error(`unexpected fetch ${url}`)
    })
    await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: tooLarge.fetch }))
      .rejects.toMatchObject({ code: 'limit_exceeded' })

    const skippedHuge = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, {
          owner: 'octo', repo: 'repo', ref: 'main', dirPath: '',
          files: ['SKILL.md', 'huge.txt', 'medium.txt'], skippedFiles: ['preview.png'],
        })
      }
      if (url.endsWith('/SKILL.md')) return response(200, ENTRY_SKILL_MD)
      if (url.endsWith('/huge.txt')) return response(200, new Uint8Array(SKILL_MAX_TOTAL_BYTES + 1).fill(0x61))
      if (url.endsWith('/medium.txt')) return response(200, 'c'.repeat(196 * 1024))
      throw new Error(`unexpected fetch ${url}`)
    })
    const skippedBundle = await fetchGitHubSkillBundle('octo/repo/main', { fetch: skippedHuge.fetch })
    expect(skippedBundle.files.map(file => file.path)).toEqual(['SKILL.md', 'medium.txt'])
    expect(skippedBundle.files.find(file => file.path === 'medium.txt')?.bytes).toBe(196 * 1024)
    expect(skippedBundle.skippedFiles).toEqual(['preview.png', 'huge.txt'])
    expect(skippedBundle.totalBytes).toBe(ENTRY_SKILL_MD.length + 196 * 1024)

    const oversizedSkillBoundary = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      return response(200, new Uint8Array(SKILL_MD_MAX_BYTES).fill(0x61))
    })
    await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: oversizedSkillBoundary.fetch }))
      .rejects.toMatchObject({ code: 'invalid_skill' })

    const invalidUtf8 = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      return response(200, new Uint8Array([0xff, 0xfe, 0xfd]))
    })
    await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: invalidUtf8.fetch }))
      .rejects.toMatchObject({ code: 'invalid_skill' })

    const oversizedSkill = mockFetch((url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'octo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      return response(200, new Uint8Array(65_537).fill(0x61))
    })
    await expect(fetchGitHubSkillBundle('octo/repo/main', { fetch: oversizedSkill.fetch }))
      .rejects.toMatchObject({ code: 'limit_exceeded' })
  })
})

// ── Launch modal DOM tests ───────────────────────────────────────────────────

describe('mountSkillLaunchModal', () => {
  const baseOptions = (doc: FakeDocument, state: SkillLaunchViewState, overrides: Partial<Parameters<typeof mountSkillLaunchModal>[0]> = {}) => {
    let locale: 'en' | 'zh' = 'en'
    const listeners = new Set<() => void>()
    const calls = {
      cancel: 0,
      retry: 0,
      close: 0,
      installs: [] as boolean[],
      overwrite: [] as boolean[],
    }
    const handle = mountSkillLaunchModal({
      document: doc.asDocument(),
      getLocale: () => locale,
      subscribeLocale: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      hasMountedFolders: () => false,
      isEphemeral: () => false,
      earlyAccessUrl: (interest, loc) => buildEarlyAccessUrl(interest, loc),
      getState: () => state,
      onCancel: () => { calls.cancel += 1 },
      onRetry: () => { calls.retry += 1 },
      onClose: () => { calls.close += 1 },
      onInstall: overwrite => { calls.installs.push(overwrite) },
      onOverwriteChange: checked => { calls.overwrite.push(checked) },
      ...overrides,
    })
    return {
      handle,
      calls,
      setLocale(next: 'en' | 'zh') {
        locale = next
        for (const listener of [...listeners]) listener()
      },
    }
  }

  it('renders safe textContent-only launch cards with bilingual live switching, conflict guard, and cleanup', () => {
    const doc = new FakeDocument()
    const bundle = demoBundle({
      description: 'Demo <b>bold</b> & <img src=x>',
      files: [
        { path: 'SKILL.md', content: '---\nname: invoice-demo\ndescription: d\n---\n<script>alert(1)</script>', bytes: 80 },
        { path: 'helper.py', content: 'print("safe")', bytes: 14 },
      ],
      totalBytes: 94,
      skippedFiles: ['preview.png'],
    })
    const state = {
      status: 'ready' as const,
      bundle,
      conflict: { exists: true, existingFiles: ['SKILL.md', 'old.py'], checked: false, checkPending: false },
      canInstall: false,
    }
    const harness = baseOptions(doc, state, {
      hasMountedFolders: () => true,
      earlyAccessUrl: (interest, locale) => buildEarlyAccessUrl(interest, locale),
    })
    const backdrop = harness.handle.element as unknown as FakeElement
    expect(doc.root.inert).toBe(true)
    const style = doc.getElementById('dsh-web-skill-launch-style')
    expect(style).not.toBeNull()
    expect(style?.textContent).toContain('100dvh')
    expect(style?.textContent).toContain('dsh-skill-launch-backdrop')
    expect(backdrop.getAttribute('data-miuagent-skill-launch')).toBe('dialog')
    expect(backdrop.getAttribute('role')).toBe('dialog')
    expect(backdrop.getAttribute('aria-modal')).toBe('true')

    expect(findOneByLaunch(backdrop, 'title').textContent).toBe('invoice-demo')
    expect(findOneByLaunch(backdrop, 'description').textContent).toBe('Demo <b>bold</b> & <img src=x>')
    expect(doc.created.some(element => element.tagName === 'SCRIPT' || element.tagName === 'B' || element.tagName === 'IMG')).toBe(false)
    const sourceLink = findOneByLaunch(backdrop, 'source-link')
    expect(sourceLink.getAttribute('href')).toBe(bundle.sourceUrl)
    expect(sourceLink.getAttribute('target')).toBe('_blank')
    expect(sourceLink.getAttribute('rel')).toBe('noopener noreferrer')
    expect(sourceLink.textContent).toBe('GitHub · demo/repo@main')
    expect(findOneByLaunch(backdrop, 'third-party-notice').textContent).toContain('Third-party code reminder')
    expect(findOneByLaunch(backdrop, 'local-mount-notice').textContent).toContain('/dsh/local')
    expect(findOneByLaunch(backdrop, 'skipped-notice').textContent).toContain('Skipped 1 unsupported or oversized file(s): preview.png')
    expect(findOneByLaunch(backdrop, 'files-summary').textContent).toContain('2 files')
    const pre = findOneByLaunch(backdrop, 'source-pre')
    expect(pre.tagName).toBe('PRE')
    expect(findOneByLaunch(backdrop, 'file-content').textContent).toContain('<script>alert(1)</script>')
    const details = findByLaunch(backdrop, 'source-viewer')
    expect(details.length).toBe(2)
    const conflictText = findOneByLaunch(backdrop, 'conflict').textContent
    expect(conflictText).toContain('A skill named "invoice-demo" already exists (SKILL.md, old.py). Overwrite will delete stale files from the previous version.')
    expect(conflictText.match(/already exists/gu)).toHaveLength(1)
    expect(findOneByLaunch(backdrop, 'conflict').textContent).not.toContain('A skill with this name already exists')
    const checkbox = findOneByLaunch(backdrop, 'overwrite-checkbox') as unknown as FakeElement
    expect(checkbox.getAttribute('type')).toBe('checkbox')
    expect(checkbox.checked).toBe(false)
    const install = findOneByLaunch(backdrop, 'install') as unknown as FakeElement
    expect(install.disabled).toBe(true)
    expect(install.getAttribute('data-miuagent-skill-launch')).toBe('install')
    expect(findOneByLaunch(backdrop, 'footer-guide').textContent)
      .toBe('Runs locally · Daily free allowance · Private key isolation')
    const cloud = findOneByLaunch(backdrop, 'cloud-sandbox-link')
    expect(cloud.getAttribute('href')).toBe('https://tally.so/r/zEeaJg?interest=cloud_sandbox')
    expect(cloud.textContent).toBe('Cloud Sandbox Pro')

    // Live switch to Chinese updates prompt copy and the early-access link.
    harness.setLocale('zh')
    expect(findOneByLaunch(backdrop, 'third-party-notice').textContent).toContain('第三方代码提醒')
    expect(findOneByLaunch(backdrop, 'skipped-notice').textContent).toContain('已跳过 1 个不支持或超限文件')
    expect(findOneByLaunch(backdrop, 'footer-guide').textContent).toBe('本地运行 · 每日免费额度 · 私密 Key 隔离')
    expect(findOneByLaunch(backdrop, 'cloud-sandbox-link').getAttribute('href'))
      .toBe('https://tally.so/r/M159dl?interest=cloud_sandbox')
    expect(findOneByLaunch(backdrop, 'install').textContent).toBe('安装并打开')
    const zhConflictText = findOneByLaunch(backdrop, 'conflict').textContent
    expect(zhConflictText).toContain('已存在同名 Skill "invoice-demo"（SKILL.md, old.py）。覆盖会先删除旧版残留文件。')
    expect(zhConflictText.match(/已存在同名 Skill/gu)).toHaveLength(1)

    // Unlock only after the overwrite checkbox is checked.
    const checkboxZh = findOneByLaunch(backdrop, 'overwrite-checkbox') as unknown as FakeElement
    checkboxZh.checked = true
    checkboxZh.dispatchEvent({ type: 'change', target: checkboxZh })
    expect(harness.calls.overwrite).toEqual([true])
    state.conflict = { exists: true, existingFiles: ['SKILL.md', 'old.py'], checked: true, checkPending: false }
    state.canInstall = true
    harness.handle.render()
    const installZh = findOneByLaunch(backdrop, 'install') as unknown as FakeElement
    expect(installZh.disabled).toBe(false)
    installZh.click()
    expect(harness.calls.installs).toEqual([true])

    findOneByLaunch(backdrop, 'cancel').click()
    expect(harness.calls.cancel).toBe(1)
    doc.dispatchKeydown('Escape')
    expect(harness.calls.cancel).toBe(2)

    harness.handle.close()
    expect(doc.root.inert).toBe(false)
    expect(backdrop.parent).toBeNull()
    expect(doc.keydownListeners.size).toBe(0)
  })

  it('renders partial/ephemeral/user-only notices, safe error fallback without file input, and retry/close actions', () => {
    const doc = new FakeDocument()
    const state: SkillLaunchViewState = {
      status: 'ready',
      bundle: demoBundle({ partial: true, partialReason: 'rate_limit', userInvocable: false, skippedFiles: [] }),
      conflict: { exists: false, existingFiles: [], checked: false, checkPending: false },
      canInstall: true,
    }
    const harness = baseOptions(doc, state, { isEphemeral: () => true })
    const backdrop = harness.handle.element as unknown as FakeElement
    expect(findOneByLaunch(backdrop, 'ephemeral-notice').textContent).toContain('Temporary mode')
    expect(findOneByLaunch(backdrop, 'partial-notice').textContent).toContain('only the main SKILL.md')
    expect(findOneByLaunch(backdrop, 'user-only-notice').textContent).toContain('disabled /<name> slash invocation')
    expect(findOneByLaunch(backdrop, 'user-only-notice').textContent).toContain('natural-language prompt')
    expect(findByLaunch(backdrop, 'overwrite-checkbox')).toHaveLength(0)
    const install = findOneByLaunch(backdrop, 'install') as unknown as FakeElement
    expect(install.disabled).toBe(false)
    harness.handle.close()

    const errorDoc = new FakeDocument()
    const errorState: SkillLaunchViewState = {
      status: 'error',
      error: { code: 'not_found', message: 'GitHub skill folder was not found' },
    }
    const errorHarness = baseOptions(errorDoc, errorState)
    const errorBackdrop = errorHarness.handle.element as unknown as FakeElement
    expect(errorDoc.root.inert).toBe(true)
    expect(findOneByLaunch(errorBackdrop, 'error').textContent).toContain('not found on GitHub')
    expect(findOneByLaunch(errorBackdrop, 'error-fallback').textContent).toContain('drag them into the chat box')
    expect(findAll(errorBackdrop, element => element.tagName === 'INPUT')).toHaveLength(0)
    expect(findAll(errorBackdrop, element => element.getAttribute('type') === 'file')).toHaveLength(0)
    findOneByLaunch(errorBackdrop, 'retry').click()
    expect(errorHarness.calls.retry).toBe(1)
    findOneByLaunch(errorBackdrop, 'close').click()
    expect(errorHarness.calls.close).toBe(1)
    errorHarness.setLocale('zh')
    expect(findOneByLaunch(errorBackdrop, 'error-fallback').textContent).toContain('拖入工作区聊天框')
    expect(findOneByLaunch(errorBackdrop, 'retry').textContent).toBe('重试')
    errorHarness.handle.close()
    expect(errorDoc.root.inert).toBe(false)
  })

  it('renders a loading state with Cancel and no install button', () => {
    const doc = new FakeDocument()
    const state: SkillLaunchViewState = { status: 'loading' }
    const harness = baseOptions(doc, state)
    const backdrop = harness.handle.element as unknown as FakeElement
    expect(findOneByLaunch(backdrop, 'loading-title').textContent).toBe('Loading skill…')
    expect(findByLaunch(backdrop, 'install')).toHaveLength(0)
    findOneByLaunch(backdrop, 'cancel').click()
    expect(harness.calls.cancel).toBe(1)
    harness.handle.close()
  })

  it('copies the badge Markdown with bilingual feedback, silent clipboard failure, and timer cleanup', async () => {
    const writeText = vi.fn((_text: string): Promise<void> => Promise.resolve())
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    vi.useFakeTimers()
    try {
      const doc = new FakeDocument()
      const state = {
        status: 'ready' as const,
        bundle: demoBundle(),
        conflict: { exists: false, existingFiles: [], checked: false, checkPending: false },
        canInstall: true,
      }
      const harness = baseOptions(doc, state)
      const backdrop = harness.handle.element as unknown as FakeElement
      const sourceRow = findOneByLaunch(backdrop, 'source-row')
      expect(findByLaunch(sourceRow, 'source-link')).toHaveLength(1)
      expect(findByLaunch(sourceRow, 'copy-badge')).toHaveLength(1)
      const actions = findOneByLaunch(backdrop, 'actions')
      expect(findByLaunch(actions, 'copy-badge')).toHaveLength(0)
      expect(findAll(actions, node => node.tagName === 'BUTTON').map(node => node.getAttribute('data-miuagent-skill-launch')))
        .toEqual(['cancel', 'install'])
      const copyButton = (): FakeElement => findOneByLaunch(backdrop, 'copy-badge') as unknown as FakeElement
      expect(copyButton().textContent).toBe('Copy README badge')
      expect(copyButton().getAttribute('title')).toBe('Copy Markdown badge for your GitHub README')
      expect(copyButton().getAttribute('data-copied')).toBeNull()
      copyButton().click()
      await Promise.resolve()
      await Promise.resolve()
      expect(writeText).toHaveBeenCalledWith(buildSkillBadgeMarkdown(state.bundle))
      expect(copyButton().textContent).toBe('Copied Markdown')
      expect(copyButton().getAttribute('data-copied')).toBe('true')
      harness.setLocale('zh')
      expect(copyButton().textContent).toBe('已复制 Markdown')
      expect(copyButton().getAttribute('title')).toBe('复制可用于 GitHub README 的 Markdown 徽章代码')
      expect(copyButton().getAttribute('data-copied')).toBe('true')
      harness.setLocale('en')
      expect(copyButton().textContent).toBe('Copied Markdown')
      vi.advanceTimersByTime(1_999)
      expect(copyButton().textContent).toBe('Copied Markdown')
      vi.advanceTimersByTime(1)
      expect(copyButton().textContent).toBe('Copy README badge')
      expect(copyButton().getAttribute('data-copied')).toBeNull()

      harness.setLocale('zh')
      expect(copyButton().textContent).toBe('复制 README 徽章')
      writeText.mockRejectedValueOnce(new Error('clipboard denied'))
      copyButton().click()
      await Promise.resolve()
      await Promise.resolve()
      expect(copyButton().textContent).toBe('复制 README 徽章')
      expect(copyButton().getAttribute('data-copied')).toBeNull()
      expect(vi.getTimerCount()).toBe(0)

      writeText.mockResolvedValueOnce(undefined)
      copyButton().click()
      await Promise.resolve()
      await Promise.resolve()
      expect(copyButton().textContent).toBe('已复制 Markdown')
      expect(copyButton().getAttribute('data-copied')).toBe('true')
      expect(vi.getTimerCount()).toBe(1)
      harness.handle.close()
      expect(vi.getTimerCount()).toBe(0)
      expect(doc.root.inert).toBe(false)

      const doc2 = new FakeDocument()
      vi.stubGlobal('navigator', {})
      const harness2 = baseOptions(doc2, state)
      const backdrop2 = harness2.handle.element as unknown as FakeElement
      const copy2 = findOneByLaunch(backdrop2, 'copy-badge') as unknown as FakeElement
      copy2.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(copy2.textContent).toBe('Copy README badge')
      expect(copy2.getAttribute('data-copied')).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
      harness2.handle.close()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

// ── Controller integration with Worker frames ───────────────────────────────

interface ControllerHarness {
  readonly env: SkillRunnerEnvironment
  readonly doc: FakeDocument
  readonly frames: Array<Record<string, unknown>>
  readonly opened: string[]
  readonly pending: boolean[]
  clearGh: number
  openerRegistered: boolean
  emitLocale(): void
  registerOpener(): void
}

function createControllerHarness(overrides: Partial<SkillRunnerEnvironment> = {}): ControllerHarness {
  const doc = new FakeDocument()
  const localeListeners = new Set<() => void>()
  const openerListeners = new Set<() => void>()
  const frames: Array<Record<string, unknown>> = []
  const opened: string[] = []
  const pending: boolean[] = []
  const harness: ControllerHarness = {
    doc,
    frames,
    opened,
    pending,
    clearGh: 0,
    openerRegistered: false,
    emitLocale() {
      for (const listener of [...localeListeners]) listener()
    },
    registerOpener() {
      harness.openerRegistered = true
      for (const listener of [...openerListeners]) listener()
    },
    env: {
      getLocale: () => 'en',
      subscribeLocale: listener => {
        localeListeners.add(listener)
        return () => { localeListeners.delete(listener) }
      },
      hasMountedFolders: () => false,
      isEphemeral: () => false,
      earlyAccessUrl: (interest, locale) => buildEarlyAccessUrl(interest, locale),
      postToWorker: frame => { frames.push(frame as unknown as Record<string, unknown>) },
      clearGhFromUrl: () => { harness.clearGh += 1 },
      hasSessionOpener: () => harness.openerRegistered,
      subscribeSessionOpener: listener => {
        openerListeners.add(listener)
        return () => { openerListeners.delete(listener) }
      },
      openSkillSession: prompt => { opened.push(prompt) },
      onPendingChange: value => { pending.push(value) },
      document: doc.asDocument(),
      ...overrides,
    },
  }
  return harness
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
}

function demoFetchHandler(): FetchHandler {
  return (url) => {
    if (url === '/_skill/tree?owner=demo&repo=repo&ref=main&path=skills%2Finvoice-demo') {
      return response(200, demoTreePayload())
    }
    if (url === 'https://raw.githubusercontent.com/demo/repo/main/skills/invoice-demo/SKILL.md') {
      return response(200, ENTRY_SKILL_MD)
    }
    if (url === 'https://raw.githubusercontent.com/demo/repo/main/skills/invoice-demo/helper.py') {
      return response(200, 'print("helper")\n')
    }
    if (url === 'https://raw.githubusercontent.com/demo/repo/main/skills/invoice-demo/templates/out.j2') {
      return response(200, 'Hello {{ name }}\n')
    }
    throw new Error(`unexpected fetch ${url}`)
  }
}

describe('SkillRunnerController', () => {
  it('mounts in loading state, gates install on Worker/opener readiness, and never writes before the click', async () => {
    const harness = createControllerHarness()
    const { fetch } = mockFetch(demoFetchHandler())
    const controller = new SkillRunnerController({
      rawGh: 'demo/repo/main/skills/invoice-demo',
      env: harness.env,
      fetch,
    })
    controller.mount()
    expect(controller.hasPendingLaunch()).toBe(true)
    const dialog = findOneByLaunch(harness.doc.body, 'dialog')
    expect(findOneByLaunch(dialog, 'loading-title').textContent).toBe('Loading skill…')
    expect(harness.frames).toHaveLength(0)
    await flush()
    expect(findOneByLaunch(harness.doc.body, 'title').textContent).toBe('invoice-demo')
    expect(findOneByLaunch(harness.doc.body, 'install').disabled).toBe(true)
    expect(harness.frames).toHaveLength(0)

    controller.markWorkerReady()
    expect(harness.frames).toHaveLength(1)
    const existsFrame = harness.frames[0]!
    expect(existsFrame.t).toBe('dsh-web:skill-exists')
    expect(existsFrame.name).toBe('invoice-demo')
    const reqId = existsFrame.reqId as number
    expect(controller.handleWorkerFrame({
      t: 'dsh-web:skill-exists-result', reqId, exists: false, existingFiles: [],
    })).toBe(true)
    // Worker is ready and no conflict exists, but the session opener is still missing.
    expect(findOneByLaunch(harness.doc.body, 'install').disabled).toBe(true)
    expect(harness.frames).toHaveLength(1)

    harness.registerOpener()
    const install = findOneByLaunch(harness.doc.body, 'install') as unknown as FakeElement
    expect(install.disabled).toBe(false)
    // Opening the card has not sent any install/write frame yet.
    expect(harness.frames.filter(frame => frame.t === 'dsh-web:skill-install')).toHaveLength(0)
    install.click()
    const installFrame = harness.frames.find(frame => frame.t === 'dsh-web:skill-install')
    expect(installFrame).toBeDefined()
    expect(installFrame?.overwrite).toBe(false)
    expect((installFrame?.files as Array<{ path: string; content: string }>).map(file => file.path))
      .toEqual(['SKILL.md', 'helper.py', 'templates/out.j2'])
    expect(harness.pending).toEqual([true])

    expect(controller.handleWorkerFrame({
      t: 'dsh-web:skill-install-result', reqId: installFrame?.reqId, ok: true,
    })).toBe(true)
    expect(controller.hasPendingLaunch()).toBe(false)
    expect(harness.pending).toEqual([true, false])
    expect(harness.clearGh).toBe(1)
    expect(harness.opened).toEqual([buildSkillStarterPrompt('invoice-demo', true, 'en')])
    expect(harness.doc.root.inert).toBe(false)
    expect(harness.doc.body.children).toHaveLength(0)
  })

  it('requires the overwrite checkbox for conflicts and installs with overwrite: true', async () => {
    const harness = createControllerHarness()
    const { fetch } = mockFetch(demoFetchHandler())
    const controller = new SkillRunnerController({
      rawGh: 'demo/repo/main/skills/invoice-demo',
      env: harness.env,
      fetch,
    })
    controller.mount()
    await flush()
    controller.markWorkerReady()
    const exists = harness.frames.find(frame => frame.t === 'dsh-web:skill-exists')!
    controller.handleWorkerFrame({
      t: 'dsh-web:skill-exists-result',
      reqId: exists.reqId,
      exists: true,
      existingFiles: ['SKILL.md', 'old.py'],
    })
    harness.registerOpener()
    const conflict = findOneByLaunch(harness.doc.body, 'conflict')
    expect(conflict.textContent).toContain('old.py')
    let install = findOneByLaunch(harness.doc.body, 'install') as unknown as FakeElement
    expect(install.disabled).toBe(true)
    const checkbox = findOneByLaunch(harness.doc.body, 'overwrite-checkbox') as unknown as FakeElement
    checkbox.checked = true
    checkbox.dispatchEvent({ type: 'change', target: checkbox })
    install = findOneByLaunch(harness.doc.body, 'install') as unknown as FakeElement
    expect(install.disabled).toBe(false)
    install.click()
    const installFrame = harness.frames.find(frame => frame.t === 'dsh-web:skill-install')!
    expect(installFrame.overwrite).toBe(true)
  })

  it('Cancel and Escape clear ?gh= with zero Worker writes, and error Retry reloads from GitHub', async () => {
    const cancelHarness = createControllerHarness()
    const cancelMock = mockFetch(demoFetchHandler())
    const cancelController = new SkillRunnerController({
      rawGh: 'demo/repo/main/skills/invoice-demo',
      env: cancelHarness.env,
      fetch: cancelMock.fetch,
    })
    cancelController.mount()
    await flush()
    expect(cancelHarness.frames).toHaveLength(0)
    findOneByLaunch(cancelHarness.doc.body, 'cancel').click()
    expect(cancelController.hasPendingLaunch()).toBe(false)
    expect(cancelHarness.clearGh).toBe(1)
    expect(cancelHarness.frames).toEqual([])
    expect(cancelHarness.doc.root.inert).toBe(false)

    const escapeHarness = createControllerHarness()
    const escapeController = new SkillRunnerController({
      rawGh: 'demo/repo/main/skills/invoice-demo',
      env: escapeHarness.env,
      fetch: mockFetch(demoFetchHandler()).fetch,
    })
    escapeController.mount()
    await flush()
    escapeHarness.doc.dispatchKeydown('Escape')
    expect(escapeController.hasPendingLaunch()).toBe(false)
    expect(escapeHarness.clearGh).toBe(1)
    expect(escapeHarness.frames).toEqual([])

    let attempts = 0
    const retryMock = mockFetch((url, init) => {
      attempts += 1
      if (attempts === 1) throw new TypeError('network down')
      return demoFetchHandler()(url, init)
    })
    const retryHarness = createControllerHarness()
    const retryController = new SkillRunnerController({
      rawGh: 'demo/repo/main/skills/invoice-demo',
      env: retryHarness.env,
      fetch: retryMock.fetch,
    })
    retryController.mount()
    await flush()
    expect(findOneByLaunch(retryHarness.doc.body, 'error').textContent).toContain('Could not reach GitHub')
    expect(retryHarness.frames).toHaveLength(0)
    findOneByLaunch(retryHarness.doc.body, 'retry').click()
    await flush()
    expect(attempts).toBeGreaterThanOrEqual(2)
    expect(retryMock.calls[1]?.init.cache).toBe('reload')
    expect(findOneByLaunch(retryHarness.doc.body, 'title').textContent).toBe('invoice-demo')
    expect(retryHarness.frames).toHaveLength(0)
    findOneByLaunch(retryHarness.doc.body, 'cancel').click()
    expect(retryHarness.clearGh).toBe(1)
    expect(retryHarness.frames).toEqual([])
  })

  it('uses the natural-language prompt for user-invocable: false skills', async () => {
    const nonUserSkill = '---\nname: admin-tool\ndescription: Admin-only helper\nuser-invocable: false\n---\nBody\n'
    const handler: FetchHandler = (url) => {
      if (url.startsWith('/_skill/tree')) {
        return response(200, { owner: 'demo', repo: 'repo', ref: 'main', dirPath: '', files: ['SKILL.md'], skippedFiles: [] })
      }
      if (url.includes('raw.githubusercontent.com')) return response(200, nonUserSkill)
      throw new Error(`unexpected ${url}`)
    }
    const harness = createControllerHarness()
    const controller = new SkillRunnerController({
      rawGh: 'demo/repo/main',
      env: harness.env,
      fetch: mockFetch(handler).fetch,
    })
    controller.mount()
    await flush()
    expect(findOneByLaunch(harness.doc.body, 'user-only-notice').textContent).toContain('disabled /<name> slash invocation')
    controller.markWorkerReady()
    const exists = harness.frames.find(frame => frame.t === 'dsh-web:skill-exists')!
    controller.handleWorkerFrame({ t: 'dsh-web:skill-exists-result', reqId: exists.reqId, exists: false, existingFiles: [] })
    harness.registerOpener()
    ;(findOneByLaunch(harness.doc.body, 'install') as unknown as FakeElement).click()
    const installFrame = harness.frames.find(frame => frame.t === 'dsh-web:skill-install')!
    controller.handleWorkerFrame({ t: 'dsh-web:skill-install-result', reqId: installFrame.reqId, ok: true })
    expect(harness.opened).toEqual([buildSkillStarterPrompt('admin-tool', false, 'en')])
  })
})

// ── Worker installer and control-router isolation ───────────────────────────

describe('Host Worker skill installer', () => {
  const skillFiles: SkillFilePayload[] = [
    { path: 'SKILL.md', content: '---\nname: demo\ndescription: d\n---\nBody\n' },
    { path: 'scripts/run.py', content: 'print(1)\n' },
  ]

  it('installs atomically under /dsh/home/skills/<name>, reports existing files, and refuses unchecked overwrites', () => {
    const vfs = new MemoryVfs()
    vfs.mkdirSync('/dsh/home', { recursive: true })
    expect(checkSkillExists(vfs, 'demo')).toEqual({ exists: false, existingFiles: [] })
    expect(checkSkillExists(vfs, 'Bad')).toEqual({ exists: false, existingFiles: [] })
    const first = installSkillToVfs(vfs, { name: 'demo', files: skillFiles })
    expect(first).toEqual({ ok: true, name: 'demo', installedFiles: ['SKILL.md', 'scripts/run.py'] })
    expect(checkSkillExists(vfs, 'demo')).toEqual({ exists: true, existingFiles: ['SKILL.md', 'scripts/run.py'] })
    expect(vfs.readFileSync('/dsh/home/skills/demo/SKILL.md', 'utf8')).toContain('name: demo')
    expect(vfs.readFileSync('/dsh/home/skills/demo/scripts/run.py', 'utf8')).toBe('print(1)\n')
    expect(vfs.existsSync('/dsh/home/skills/demo/old.py')).toBe(false)

    const again = installSkillToVfs(vfs, { name: 'demo', files: skillFiles })
    expect(again).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' })
  })

  it('overwrite removes stale old files before writing the new version', () => {
    const vfs = new MemoryVfs()
    vfs.mkdirSync('/dsh/home', { recursive: true })
    vfs.mkdirSync('/dsh/home/skills/demo/old/nested', { recursive: true })
    vfs.writeFileSync('/dsh/home/skills/demo/old.py', 'old')
    vfs.writeFileSync('/dsh/home/skills/demo/old/nested/keep.txt', 'stale')
    const result = installSkillToVfs(vfs, {
      name: 'demo',
      overwrite: true,
      files: [{ path: 'SKILL.md', content: '---\nname: demo\ndescription: d\n---\n' }, { path: 'v2.py', content: 'new' }],
    })
    expect(result).toEqual({ ok: true, name: 'demo', installedFiles: ['SKILL.md', 'v2.py'] })
    expect(vfs.existsSync('/dsh/home/skills/demo/old.py')).toBe(false)
    expect(vfs.existsSync('/dsh/home/skills/demo/old')).toBe(false)
    expect(vfs.existsSync('/dsh/home/skills/demo/v2.py')).toBe(true)
    expect(checkSkillExists(vfs, 'demo')).toEqual({ exists: true, existingFiles: ['SKILL.md', 'v2.py'] })
  })

  it('independently validates payloads and rejects protected paths without writing', () => {
    const vfs = new MemoryVfs()
    vfs.mkdirSync('/dsh/home', { recursive: true })
    const writes: string[] = []
    vfs.subscribe(mutation => { if (mutation.kind === 'write' || mutation.kind === 'mkdir') writes.push(mutation.path) })
    expect(installSkillToVfs(vfs, { name: 'Bad', files: skillFiles })).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' })
    expect(installSkillToVfs(vfs, {
      name: 'demo', files: [{ path: '../.credentials.yaml', content: 'secret' }],
    })).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' })
    expect(installSkillToVfs(vfs, {
      name: 'demo', files: [{ path: 'SKILL.md', content: 'x' }, { path: '.credentials.yaml', content: 'secret' }],
    })).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' })
    expect(installSkillToVfs(vfs, {
      name: 'demo', files: [{ path: 'SKILL.md', content: 'x' }],
    }).ok).toBe(true)
    expect(vfs.existsSync('/dsh/home/.credentials.yaml')).toBe(false)
    expect(writes.every(path => path === '/dsh/home/skills' || path.startsWith('/dsh/home/skills/demo'))).toBe(true)
    const installerSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'skill-installer.ts'), 'utf8')
    expect(installerSource).toContain('isCredentialsPath')
    expect(installerSource).toContain('isPlatformConfigPath')
  })

  it('routes skill control frames through the isolated control router', () => {
    const calls: string[] = []
    const handlers = {
      onSkillExists: (frame: { reqId: number; name: string }) => { calls.push(`exists:${String(frame.reqId)}:${frame.name}`) },
      onSkillInstall: (frame: { reqId: number; name: string }) => { calls.push(`install:${String(frame.reqId)}:${frame.name}`) },
    }
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:skill-exists', reqId: 1, name: 'demo' }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:skill-install', reqId: 2, name: 'demo', files: [] }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:future-skill', reqId: 3 }, handlers)).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'init' }, handlers)).toBe(false)
    expect(calls).toEqual(['exists:1:demo', 'install:2:demo'])
    const workerSource = readFileSync(resolve(process.cwd(), 'src', 'worker', 'index.ts'), 'utf8')
    expect(workerSource).toContain('await persistence?.flush()')
    expect(workerSource).toContain('installSkillToVfs')
  })
})

// ── Dogfood skills and landing distribution ─────────────────────────────────

function listFiles(directory: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(directory)) {
    const full = join(directory, name)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

describe('V2.9 dogfood skills and landing distribution', () => {
  it('ships three valid pure-text dogfood skill bundles and runs the Python examples', () => {
    const root = resolve(process.cwd())
    const skillNames = ['invoice-pdf-extractor', 'csv-reconcile', 'workspace-organizer']
    for (const name of skillNames) {
      const directory = resolve(root, 'skills', name)
      expect(existsSync(resolve(directory, 'SKILL.md')), name).toBe(true)
      const absoluteFiles = listFiles(directory)
      expect(absoluteFiles.length, name).toBeLessThanOrEqual(SKILL_MAX_FILES)
      let totalBytes = 0
      const payloads: SkillFilePayload[] = []
      for (const file of absoluteFiles) {
        const rel = file.slice(directory.length + 1).replace(/\\/gu, '/')
        expect(validateSkillRelativePath(rel), `${name}/${rel}`).toBe(rel)
        const lower = file.toLowerCase()
        for (const ext of SKILL_BINARY_EXTS) expect(lower.endsWith(ext), file).toBe(false)
        const bytes = new Uint8Array(readFileSync(file))
        const content = decodeUtf8TextStrict(bytes)
        expect(content, file).not.toBeNull()
        totalBytes += bytes.byteLength
        payloads.push({ path: rel, content: content as string })
      }
      expect(totalBytes).toBeLessThanOrEqual(SKILL_MAX_TOTAL_BYTES)
      const skillMd = payloads.find(file => file.path === 'SKILL.md')!
      const parsed = parseAndValidateSkillMd(skillMd.content)
      expect(parsed.name).toBe(name)
      expect(validateSkillInstallPayload(parsed.name, payloads)).toEqual({ ok: true, totalBytes })
    }

    const reconcile = execFileSync('python3', [resolve(root, 'skills', 'csv-reconcile', 'scripts', 'reconcile.py')], { encoding: 'utf8' })
    expect(reconcile).toContain('Matched: 2')
    expect(reconcile).toContain('Amount mismatches: 1')
    expect(reconcile).toContain('Unmatched bank: 1')
    expect(reconcile).toContain('Unmatched ledger: 1')

    const temp = mkdtempSync(join(tmpdir(), 'miuagent-organizer-'))
    try {
      writeFileSync(join(temp, 'notes.md'), 'notes')
      writeFileSync(join(temp, 'photo.png'), 'png')
      writeFileSync(join(temp, 'data.csv'), 'a,b')
      const plan = execFileSync('python3', [
        resolve(root, 'skills', 'workspace-organizer', 'scripts', 'plan_organize.py'), temp,
      ], { encoding: 'utf8' })
      expect(plan).toContain('Read-only organization plan')
      expect(plan).toContain('Files scanned: 3')
      expect(plan).toContain('[Images]')
      expect(plan).toContain('[Data]')
      expect(plan).toContain('[Documents]')
      expect(readdirSync(temp).sort()).toEqual(['data.csv', 'notes.md', 'photo.png'])
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('reconciles duplicate same-day transactions by ledger row index instead of content tuples', () => {
    const root = resolve(process.cwd())
    const temp = mkdtempSync(join(tmpdir(), 'miuagent-reconcile-'))
    try {
      const bankPath = join(temp, 'bank.csv')
      const ledgerPath = join(temp, 'ledger.csv')
      writeFileSync(bankPath, [
        'date,description,amount',
        '2026-04-01,Coffee,-4.50',
        '2026-04-01,Coffee,-4.50',
        '',
      ].join('\n'))
      writeFileSync(ledgerPath, [
        'date,description,amount',
        '2026-04-01,Coffee,-4.50',
        '2026-04-01,Coffee,-4.50',
        '',
      ].join('\n'))
      const matchedBoth = execFileSync('python3', [
        resolve(root, 'skills', 'csv-reconcile', 'scripts', 'reconcile.py'), bankPath, ledgerPath,
      ], { encoding: 'utf8' })
      expect(matchedBoth).toContain('Matched: 2')
      expect(matchedBoth).toContain('Unmatched bank: 0')
      expect(matchedBoth).toContain('Unmatched ledger: 0')

      writeFileSync(bankPath, 'date,description,amount\n2026-04-01,Coffee,-4.50\n')
      const oneBankTwoLedger = execFileSync('python3', [
        resolve(root, 'skills', 'csv-reconcile', 'scripts', 'reconcile.py'), bankPath, ledgerPath,
      ], { encoding: 'utf8' })
      expect(oneBankTwoLedger).toContain('Matched: 1')
      expect(oneBankTwoLedger).toContain('Unmatched bank: 0')
      expect(oneBankTwoLedger).toContain('Unmatched ledger: 1')
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('ships a valid SVG badge, zero-script bilingual forms, and direct links to the three skills', () => {
    const root = resolve(process.cwd())
    const badge = readFileSync(resolve(root, 'public', 'badge-run-skill.svg'), 'utf8')
    expect(badge).toContain('<svg')
    expect(badge).toContain('</svg>')
    expect(badge).toContain('width="128" height="20"')
    expect(badge).toContain('viewBox="0 0 128 20"')
    expect(badge).toContain('rx="3"')
    expect(badge).toContain('#3C3836')
    expect(badge).toContain('#C4532A')
    expect(badge).toContain('#FAF8F4')
    expect(badge).toContain('Run in miuAgent')
    expect(badge).toContain('transform="translate(5 3) scale(0.4375)"')
    expect(badge).toContain('M8.8 11.2 L15 8.8 L15 20.8 L8.8 23.2 Z M17 8.8 L23.2 11.2 L23.2 23.2 L17 20.8 Z')
    expect(badge).toContain('Verdana,Geneva,DejaVu Sans,sans-serif')
    expect(badge).toContain('textLength="900"')
    expect(badge).not.toContain('Newsreader')
    expect(badge.toLowerCase()).not.toContain('<script')

    for (const [locale, page] of [['en', 'index.html'], ['zh', join('zh', 'index.html')]] as const) {
      const html = readFileSync(resolve(root, 'public', page), 'utf8')
      expect(html.match(/<script/giu) ?? [], locale).toHaveLength(0)
      expect(html, locale).toContain('<form class="skill-form" action="/app" method="get">')
      expect(html, locale).toContain('name="gh"')
      expect(html, locale).toContain('id="skills"')
      for (const name of ['invoice-pdf-extractor', 'csv-reconcile', 'workspace-organizer']) {
        expect(html, `${locale}:${name}`).toContain(`skills/${name}`)
      }
      expect(html, locale).toContain('/badge-run-skill.svg')
      expect(html, locale).toContain('<img src="/badge-run-skill.svg" alt="Run in miuAgent" width="128" height="20" />')
      expect(html, locale).toContain('<code>[![Run in miuAgent](https://miuagent.com/badge-run-skill.svg)](https://miuagent.com/app?gh=owner/repo/main/skills/my-skill)</code>')
      expect(html, locale).toContain('id="skill-gh-input" name="gh"')
      expect(html, locale).toContain('required />')
    }
  })

  it('builds copyable Markdown badges for root and nested skill coordinates', () => {
    expect(buildSkillBadgeMarkdown({ owner: 'demo', repo: 'repo', ref: 'main', dirPath: '' }))
      .toBe('[![Run in miuAgent](https://miuagent.com/badge-run-skill.svg)](https://miuagent.com/app?gh=demo/repo/main)')
    expect(buildSkillBadgeMarkdown(
      { owner: 'demo', repo: 'repo', ref: 'main', dirPath: 'skills/invoice-demo' },
      'https://example.test',
    )).toBe('[![Run in miuAgent](https://example.test/badge-run-skill.svg)](https://example.test/app?gh=demo/repo/main/skills/invoice-demo)')
  })

  it('builds an isolated lazy skill-runner chunk with no GitHub/YAML code in the /app main bundle', () => {
    const root = resolve(process.cwd())
    const appHtml = resolve(root, 'dist', 'public', 'app', 'index.html')
    expect(existsSync(appHtml), 'run npm run build before npm test').toBe(true)
    const html = readFileSync(appHtml, 'utf8')
    const mainMatch = /<script[^>]+src="([^"]+\.js)"/u.exec(html)
    expect(mainMatch).not.toBeNull()
    const mainRel = (mainMatch as RegExpExecArray)[1]!.replace(/^\//u, '')
    const mainSource = readFileSync(resolve(root, 'dist', 'public', mainRel), 'utf8')
    expect(mainSource).not.toContain('api.github.com')
    expect(mainSource).not.toContain('raw.githubusercontent.com')
    expect(mainSource).not.toContain('/_skill/tree')
    expect(mainSource).not.toContain('YAMLParseError')
    const assetsDir = resolve(root, 'dist', 'public', 'assets')
    const assetNames = readdirSync(assetsDir)
    const runnerChunks = assetNames.filter(name => /^skill-runner-.*\.js$/u.test(name))
    expect(runnerChunks.length).toBeGreaterThan(0)
    const runnerSource = readFileSync(resolve(assetsDir, runnerChunks[0]!), 'utf8')
    expect(runnerSource).toContain('/_skill/tree')
    expect(runnerSource).toContain('raw.githubusercontent.com')
    expect(runnerSource).not.toContain('api.github.com')
  })
})
