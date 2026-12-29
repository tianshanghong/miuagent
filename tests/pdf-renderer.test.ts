import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { PDFJS_INTEGRITY } from '../src/generated/vfs-integrity.ts'
import { dispatchWorkerControlFrame } from '../src/worker/control-router.ts'
import {
  WorkerReadable, WorkerWritable, createChildProcessModule,
  type PdfExecRequest, type PdfExecResult,
} from '../src/worker/shell-supervisor.ts'
import { createPdfPageRenderer, type PdfCanvas, type PdfJsModule } from '../src/web/pdf-renderer.ts'

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 5))
}

describe('binary stdio streams', () => {
  it('preserves arbitrary bytes through pushBytes and async iteration with lifecycle getters', async () => {
    const source = new Uint8Array(120_000)
    for (let index = 0; index < source.length; index++) source[index] = (index * 131 + 0x89) & 0xff
    source.set([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3, 0x28], 0)

    const readable = new WorkerReadable()
    const chunks: Uint8Array[] = []
    const consuming = (async () => {
      for await (const chunk of readable) {
        chunks.push(Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : Buffer.from(String(chunk)))
      }
    })()
    readable.pushBytes(source.subarray(0, 47_123))
    readable.pushBytes(source.subarray(47_123, 100_001))
    readable.pushBytes(source.subarray(100_001))
    expect(readable.readableEnded).toBe(false)
    expect(readable.destroyed).toBe(false)
    readable.finish()
    await consuming
    expect(readable.readableEnded).toBe(true)
    expect(concat(chunks)).toEqual(source)

    const destroyed = new WorkerReadable()
    destroyed.pushBytes(source.subarray(0, 1024))
    destroyed.destroy()
    expect(destroyed.destroyed).toBe(true)
    expect(destroyed.readableEnded).toBe(true)
  })

  it('collects binary writable bytes losslessly and resolves readBytes on end, destroy, or abort', async () => {
    const writable = new WorkerWritable()
    const first = new Uint8Array(65_536)
    for (let index = 0; index < first.length; index++) first[index] = (index * 17 + 3) & 0xff
    const second = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe])
    const waiting = writable.readBytes()
    writable.write(first)
    writable.write('text-')
    writable.write(second)
    writable.end()
    const merged = await waiting
    expect(merged).toBeInstanceOf(Uint8Array)
    expect(merged).toEqual(concat([first, new TextEncoder().encode('text-'), second]))
    expect(writable.contents()).toContain('text-')
    expect(await writable.readBytes()).toEqual(merged)

    const destroyed = new WorkerWritable()
    const destroyWait = destroyed.readBytes()
    destroyed.write(second)
    destroyed.destroy()
    destroyed.destroy()
    expect(await destroyWait).toEqual(second)

    const controller = new AbortController()
    const aborted = new WorkerWritable()
    const pending = aborted.readBytes(controller.signal)
    controller.abort(new Error('cancelled'))
    await expect(pending).rejects.toThrow('cancelled')
  })
})

describe('pdfinfo and pdftoppm shell-supervisor bridge', () => {
  const dummyPython = async () => ({ exitCode: 0, stdout: '', stderr: '', changes: [], blockedPaths: [] })

  function runCommand(
    program: string,
    args: readonly string[],
    runPdf: (request: PdfExecRequest) => Promise<PdfExecResult>,
    input: Uint8Array,
    hooks?: { beginBusy?: () => () => void },
  ): Promise<{ stdout: Uint8Array; stderr: string; exitCode: number | null; signalCode: NodeJS.Signals | null }> {
    return new Promise((resolvePromise) => {
      const module = createChildProcessModule({ runPython: dummyPython, runPdf, ...hooks })
      const child = module.spawn(program, args, { stdio: 'pipe' })
      const stdout: Uint8Array[] = []
      let stderr = ''
      child.stdout?.on('data', (chunk: unknown) => {
        stdout.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk as Uint8Array))
      })
      child.stderr?.on('data', (chunk: unknown) => {
        stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8')
      })
      child.once('close', (...args: unknown[]) => {
        resolvePromise({
          stdout: concat(stdout),
          stderr,
          exitCode: args[0] as number | null,
          signalCode: args[1] as NodeJS.Signals | null,
        })
      })
      child.stdin?.write(input)
      child.stdin?.end()
    })
  }

  it('pdfinfo succeeds with Pages output and releases busy guard', async () => {
    let release = 0
    const requests: PdfExecRequest[] = []
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255])
    const result = await runCommand('pdfinfo', ['-'], async (request) => {
      requests.push(request)
      return { ok: true, pageCount: 3 }
    }, pdf, { beginBusy: () => () => { release += 1 } })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.op).toBe('info')
    expect(requests[0]?.pdf).toEqual(pdf)
    expect(new TextDecoder().decode(result.stdout)).toBe('Pages: 3\n')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(release).toBe(1)
  })

  it('pdftoppm validates options and emits lossless concatenated PNG bytes', async () => {
    const requests: PdfExecRequest[] = []
    const pngs = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 255]),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 2, 254]),
    ]
    const result = await runCommand(
      '/dsh/bin/pdftoppm',
      ['-png', '-cropbox', '-r', '144', '-f', '1', '-l', '2', '-'],
      async (request) => {
        requests.push(request)
        return { ok: true, pageCount: 2, pngs }
      },
      new Uint8Array([1, 2, 3]),
    )
    expect(requests[0]).toMatchObject({ op: 'render', dpi: 144, firstPage: 1, lastPage: 2, useCropBox: true })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toEqual(concat(pngs))
  })

  it('maps invalidDocument to exit 1 and other failures to exit 2', async () => {
    const invalid = await runCommand('pdfinfo', ['-'], async () => ({
      ok: false, invalidDocument: true, error: 'Poppler could not open the PDF.',
    }), new Uint8Array([1]))
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr).toContain('Poppler could not open the PDF.')

    const failed = await runCommand('pdfinfo', ['-'], async () => ({
      ok: false, invalidDocument: false, error: 'renderer exploded',
    }), new Uint8Array([1]))
    expect(failed.exitCode).toBe(2)
    expect(failed.stderr).toContain('renderer exploded')
  })

  it('rejects malformed pdfinfo and pdftoppm arguments with exit 2 without calling runPdf', async () => {
    let calls = 0
    const runPdf = async (): Promise<PdfExecResult> => { calls += 1; return { ok: true, pageCount: 1 } }
    const badCases: Array<[string, readonly string[]]> = [
      ['pdfinfo', ['--bad']],
      ['pdfinfo', []],
      ['pdftoppm', ['-r', '144', '-']],
      ['pdftoppm', ['-png', '-r', '0', '-']],
      ['pdftoppm', ['-png', '-f', 'nope', '-']],
      ['pdftoppm', ['-png', '-unknown', '-']],
      ['pdftoppm', ['-png']],
    ]
    for (const [program, args] of badCases) {
      const result = await runCommand(program, args, runPdf, new Uint8Array([1]))
      expect(result.exitCode, `${program} ${args.join(' ')}`).toBe(2)
      expect(result.stderr, `${program} ${args.join(' ')}`).not.toBe('')
    }
    expect(calls).toBe(0)
  })

  it('aborts the active runPdf request immediately on SIGTERM and settles the child', async () => {
    let observedSignal: AbortSignal | undefined
    let aborted = false
    let releases = 0
    const module = createChildProcessModule({
      runPython: dummyPython,
      beginBusy: () => () => { releases += 1 },
      runPdf: async (request) => {
        observedSignal = request.signal
        return await new Promise<PdfExecResult>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            aborted = true
            reject(request.signal.reason)
          }, { once: true })
        })
      },
    })
    const child = module.spawn('pdfinfo', ['-'], { stdio: 'pipe' })
    const closed = new Promise<void>(resolvePromise => { child.once('close', () => resolvePromise()) })
    child.stdin?.end(new Uint8Array([1, 2, 3]))
    await expect.poll(() => observedSignal !== undefined).toBe(true)
    expect(child.kill('SIGTERM')).toBe(true)
    await closed
    expect(observedSignal?.aborted).toBe(true)
    expect(aborted).toBe(true)
    expect(releases).toBe(1)
    expect(child.signalCode).toBe('SIGTERM')
  })
})

describe('control-router pdf-result isolation', () => {
  it('explicitly consumes dsh-web:pdf-result and never falls into other handlers', () => {
    const seen: unknown[] = []
    const handled = dispatchWorkerControlFrame(
      { t: 'dsh-web:pdf-result', reqId: 7, ok: true, pageCount: 2 },
      { onPdfResult: frame => { seen.push(frame) }, onFlush: () => { throw new Error('wrong handler') } },
    )
    expect(handled).toBe(true)
    expect(seen).toEqual([{ t: 'dsh-web:pdf-result', reqId: 7, ok: true, pageCount: 2 }])
    expect(dispatchWorkerControlFrame({ t: 'dsh-web:pdf-result', reqId: 8, ok: false }, {})).toBe(true)
    expect(dispatchWorkerControlFrame({ t: 'not-dsh-web' }, {})).toBe(false)
  })
})

interface MockCanvas {
  width: number
  height: number
  context: { fillStyle: string; fillRect: ReturnType<typeof vi.fn> }
  getContext: ReturnType<typeof vi.fn>
  toBlob: ReturnType<typeof vi.fn>
}

function makeCanvas(pngBytes: Uint8Array): MockCanvas {
  const context = { fillStyle: '', fillRect: vi.fn() }
  const canvas: MockCanvas = {
    width: 0,
    height: 0,
    context,
    getContext: vi.fn(() => context),
    toBlob: vi.fn((callback: (blob: Blob | null) => void, type?: string) => {
      expect(type).toBe('image/png')
      callback(new Blob([pngBytes.slice().buffer as ArrayBuffer], { type: 'image/png' }))
    }),
  }
  return canvas
}

function makePdfJs(options: {
  pageCount?: number
  width?: number
  height?: number
  renderDeferred?: Promise<void>
  cancel?: ReturnType<typeof vi.fn>
  cleanup?: ReturnType<typeof vi.fn>
  docDestroy?: ReturnType<typeof vi.fn>
} = {}): {
  module: PdfJsModule
  getDocument: ReturnType<typeof vi.fn>
  render: ReturnType<typeof vi.fn>
  getPage: ReturnType<typeof vi.fn>
  page: Record<string, unknown>
  doc: Record<string, unknown>
  loadingTask: Record<string, unknown>
} {
  const pageCount = options.pageCount ?? 1
  const cleanup = options.cleanup ?? vi.fn()
  const docDestroy = options.docDestroy ?? vi.fn(async () => {})
  const render = vi.fn((_params: unknown) => ({
    promise: options.renderDeferred ?? Promise.resolve(),
    cancel: options.cancel ?? vi.fn(),
  }))
  const page = {
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: (options.width ?? 612) * scale,
      height: (options.height ?? 792) * scale,
    })),
    render,
    cleanup,
  }
  const getPage = vi.fn(async () => page)
  const doc = { numPages: pageCount, getPage, destroy: docDestroy }
  const loadingTask = { promise: Promise.resolve(doc), destroy: vi.fn(async () => {}) }
  const getDocument = vi.fn(() => loadingTask)
  const module: PdfJsModule = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: getDocument as unknown as PdfJsModule['getDocument'],
  }
  return { module, getDocument, render, getPage, page, doc, loadingTask }
}

const origin = 'https://app.example'

describe('pdf-renderer lazy serial page renderer', () => {
  it('configures absolute same-origin PDF.js URLs/security options, white-fills, transfers PNGs, and cleans up', async () => {
    const mock = makePdfJs()
    const canvas = makeCanvas(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
    const posts: Array<{ frame: Record<string, unknown>; transfer?: Transferable[] }> = []
    const renderer = createPdfPageRenderer({
      origin,
      postToWorker: (frame, transfer) => { posts.push({ frame: frame as unknown as Record<string, unknown>, transfer }) },
      loadPdfJs: async () => mock.module,
      createCanvas: () => canvas as unknown as PdfCanvas,
    })
    renderer.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 11, op: 'render',
      pdf: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
      dpi: 144, firstPage: 1, lastPage: 1, useCropBox: true,
    })
    await expect.poll(() => posts.length).toBe(1)
    expect(mock.module.GlobalWorkerOptions.workerSrc).toBe(`${origin}/pdfjs/${PDFJS_INTEGRITY.workerFile}`)
    const options = mock.getDocument.mock.calls[0]?.[0] as Record<string, unknown>
    expect(options.cMapUrl).toBe(`${origin}/pdfjs/cmaps/`)
    expect(options.standardFontDataUrl).toBe(`${origin}/pdfjs/standard_fonts/`)
    expect(options.cMapPacked).toBe(true)
    expect(options.isEvalSupported).toBe(false)
    expect(options.useSystemFonts).toBe(true)
    expect(options.disableRange).toBe(true)
    expect(options.disableStream).toBe(true)
    expect(options.disableAutoFetch).toBe(true)
    expect(options.data).toBeInstanceOf(Uint8Array)
    expect(canvas.context.fillStyle).toBe('#FFFFFF')
    expect(canvas.context.fillRect).toHaveBeenCalledWith(0, 0, 1224, 1584)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(mock.render).toHaveBeenCalledWith({
      canvasContext: canvas.context,
      viewport: { width: 1224, height: 1584 },
      intent: 'print',
    })
    expect((mock.page.cleanup as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
    expect((mock.doc.destroy as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
    const frame = posts[0]?.frame as { t: string; reqId: number; ok: boolean; pageCount?: number; pngs?: ArrayBuffer[] }
    expect(frame).toMatchObject({ t: 'dsh-web:pdf-result', reqId: 11, ok: true, pageCount: 1 })
    expect(new Uint8Array(frame.pngs?.[0] as ArrayBuffer)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
    expect(posts[0]?.transfer).toEqual(frame.pngs)
  })

  it('returns pageCount for info without rendering or allocating a canvas', async () => {
    const mock = makePdfJs({ pageCount: 5 })
    const createCanvas = vi.fn()
    const frames: Record<string, unknown>[] = []
    const renderer = createPdfPageRenderer({
      origin,
      postToWorker: frame => { frames.push(frame as unknown as Record<string, unknown>) },
      loadPdfJs: async () => mock.module,
      createCanvas,
    })
    renderer.handleRequest({ t: 'dsh-web:pdf-request', reqId: 12, op: 'info', pdf: new Uint8Array([1]).buffer })
    await expect.poll(() => frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ t: 'dsh-web:pdf-result', reqId: 12, ok: true, pageCount: 5 })
    expect(createCanvas).not.toHaveBeenCalled()
    expect(mock.getPage).not.toHaveBeenCalled()
    expect((mock.doc.destroy as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
  })

  it('rejects oversized canvases before allocation and still cleans up page and document', async () => {
    const huge = makePdfJs({ width: 10_000, height: 100 })
    const createCanvas = vi.fn(() => makeCanvas(new Uint8Array([1])) as unknown as PdfCanvas)
    const frames: Record<string, unknown>[] = []
    const renderer = createPdfPageRenderer({
      origin,
      postToWorker: frame => { frames.push(frame as unknown as Record<string, unknown>) },
      loadPdfJs: async () => huge.module,
      createCanvas,
    })
    renderer.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 13, op: 'render', pdf: new Uint8Array([1]).buffer, dpi: 144, firstPage: 1, lastPage: 1,
    })
    await expect.poll(() => frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ t: 'dsh-web:pdf-result', reqId: 13, ok: false })
    expect(typeof frames[0]?.error).toBe('string')
    expect(createCanvas).not.toHaveBeenCalled()
    expect((huge.page.cleanup as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
    expect((huge.doc.destroy as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)

    const tooManyPixels = makePdfJs({ width: 5000, height: 5000 })
    const noCanvas = vi.fn(() => makeCanvas(new Uint8Array([1])) as unknown as PdfCanvas)
    const frames2: Record<string, unknown>[] = []
    const renderer2 = createPdfPageRenderer({
      origin,
      postToWorker: frame => { frames2.push(frame as unknown as Record<string, unknown>) },
      loadPdfJs: async () => tooManyPixels.module,
      createCanvas: noCanvas,
    })
    renderer2.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 14, op: 'render', pdf: new Uint8Array([1]).buffer, dpi: 144, firstPage: 1, lastPage: 1,
    })
    await expect.poll(() => frames2.length).toBe(1)
    expect(frames2[0]).toMatchObject({ reqId: 14, ok: false })
    expect(noCanvas).not.toHaveBeenCalled()
  })

  it('classifies empty input and InvalidPDF/Password/Format/MissingPDF errors as invalidDocument', async () => {
    for (const [index, name] of ['InvalidPDFException', 'PasswordException', 'FormatError', 'MissingPDFException'].entries()) {
      const frames: Record<string, unknown>[] = []
      const error = Object.assign(new Error(name), { name })
      const module: PdfJsModule = {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: vi.fn(() => ({
          promise: Promise.reject(error),
          destroy: vi.fn(async () => {}),
        })) as unknown as PdfJsModule['getDocument'],
      }
      const renderer = createPdfPageRenderer({
        origin,
        postToWorker: frame => { frames.push(frame as unknown as Record<string, unknown>) },
        loadPdfJs: async () => module,
      })
      renderer.handleRequest({ t: 'dsh-web:pdf-request', reqId: 20 + index, op: 'info', pdf: new Uint8Array([1]).buffer })
      await expect.poll(() => frames.length).toBe(1)
      expect(frames[0]).toMatchObject({ ok: false, invalidDocument: true })
    }
    const emptyFrames: Record<string, unknown>[] = []
    const loadPdfJs = vi.fn(async () => makePdfJs().module)
    const renderer = createPdfPageRenderer({
      origin,
      postToWorker: frame => { emptyFrames.push(frame as unknown as Record<string, unknown>) },
      loadPdfJs,
    })
    renderer.handleRequest({ t: 'dsh-web:pdf-request', reqId: 30, op: 'render', pdf: new ArrayBuffer(0) })
    await expect.poll(() => emptyFrames.length).toBe(1)
    expect(emptyFrames[0]).toMatchObject({ ok: false, invalidDocument: true })
    expect(loadPdfJs).not.toHaveBeenCalled()
  })

  it('runs requests serially, skips queued cancellations, and cancels active renders', async () => {
    const firstGate = deferred<void>()
    const cancel = vi.fn(() => { firstGate.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })) })
    const first = makePdfJs({ renderDeferred: firstGate.promise, cancel })
    const second = makePdfJs({ pageCount: 2 })
    const module: PdfJsModule = {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: vi.fn()
        .mockReturnValueOnce(first.loadingTask)
        .mockReturnValueOnce(second.loadingTask) as unknown as PdfJsModule['getDocument'],
    }
    const frames: Record<string, unknown>[] = []
    const renderer = createPdfPageRenderer({
      origin,
      postToWorker: frame => { frames.push(frame as unknown as Record<string, unknown>) },
      loadPdfJs: async () => module,
      createCanvas: () => makeCanvas(new Uint8Array([1])) as unknown as PdfCanvas,
    })
    renderer.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 41, op: 'render', pdf: new Uint8Array([1]).buffer, dpi: 144, firstPage: 1, lastPage: 1,
    })
    renderer.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 42, op: 'render', pdf: new Uint8Array([2]).buffer, dpi: 144, firstPage: 1, lastPage: 1,
    })
    renderer.handleRequest({
      t: 'dsh-web:pdf-request', reqId: 43, op: 'info', pdf: new Uint8Array([3]).buffer,
    })
    await flush()
    // Serial: only the first request reached getDocument; cancel the active one.
    expect((module.getDocument as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
    renderer.handleCancel(41)
    expect(cancel).toHaveBeenCalled()
    expect(first.loadingTask.destroy).toHaveBeenCalled()
    // Cancel the queued request 42; request 43 must still run.
    renderer.handleCancel(42)
    await expect.poll(() => frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ reqId: 43, ok: true, pageCount: 2 })
    expect((module.getDocument as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2)
    expect(second.render).not.toHaveBeenCalled()
  })
})
