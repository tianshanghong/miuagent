/**
 * Page-side lazy PDF.js renderer for the virtual Poppler bridge.
 * The PDF.js module is imported only when the first PDF request arrives, all
 * assets come from same-origin content-addressed /pdfjs/ paths, and requests
 * run serially to avoid concurrent canvas allocations on iOS/WebKit.
 */
import { PDFJS_INTEGRITY } from '../generated/vfs-integrity.ts'
import type { PageToWorkerFrame, WorkerToPageFrame } from '../shared/protocol.ts'

export const MAX_CANVAS_DIMENSION = 8192
export const MAX_CANVAS_PIXELS = 16_777_216

export interface PdfCanvasContext {
  fillStyle: string
  fillRect(x: number, y: number, width: number, height: number): void
}

export interface PdfCanvas {
  width: number
  height: number
  getContext(contextId: '2d'): PdfCanvasContext | null
  toBlob(callback: (blob: Blob | null) => void, type?: string): void
}

export interface PdfRenderTask {
  readonly promise: Promise<void>
  cancel?(): void
}

export interface PdfPage {
  getViewport(params: { scale: number }): { width: number; height: number }
  render(params: { canvasContext: PdfCanvasContext; viewport: unknown; intent?: 'display' | 'print' }): PdfRenderTask
  cleanup(): void
}

export interface PdfDocument {
  readonly numPages: number
  getPage(pageNumber: number): Promise<PdfPage>
  destroy(): Promise<void> | void
}

export interface PdfLoadingTask {
  readonly promise: Promise<PdfDocument>
  destroy?(): Promise<void> | void
}

export interface PdfJsModule {
  readonly GlobalWorkerOptions: { workerSrc: string }
  getDocument(options: Record<string, unknown>): PdfLoadingTask
}

export type PdfRequestFrame = Extract<WorkerToPageFrame, { t: 'dsh-web:pdf-request' }>
export type PdfCancelFrame = Extract<WorkerToPageFrame, { t: 'dsh-web:pdf-cancel' }>

export interface PdfPageRendererOptions {
  readonly origin: string
  readonly postToWorker: (frame: PageToWorkerFrame | WorkerToPageFrame, transfer?: Transferable[]) => void
  readonly loadPdfJs?: () => Promise<PdfJsModule>
  readonly createCanvas?: () => PdfCanvas
}

export interface PdfPageRenderer {
  handleRequest(frame: PdfRequestFrame): void
  handleCancel(reqId: number): void
  handleFrame(frame: WorkerToPageFrame): void
}

interface ActiveTask {
  readonly reqId: number
  readonly cancel: () => void
}

const INVALID_PDF_ERROR_NAMES = new Set([
  'InvalidPDFException',
  'PasswordException',
  'FormatError',
  'MissingPDFException',
])

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isInvalidPdfError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name?: unknown }).name)
    : ''
  if (INVALID_PDF_ERROR_NAMES.has(name)) return true
  return /InvalidPDFException|PasswordException|FormatError|MissingPDFException/iu.test(errorMessage(error))
}

function canvasToPng(canvas: PdfCanvas): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolvePromise, rejectPromise) => {
    canvas.toBlob((blob) => {
      if (blob === null) {
        rejectPromise(new Error('PDF page PNG encoding failed'))
        return
      }
      void blob.arrayBuffer().then(resolvePromise, rejectPromise)
    }, 'image/png')
  })
}

let defaultPdfJsPromise: Promise<PdfJsModule> | undefined

function loadDefaultPdfJs(): Promise<PdfJsModule> {
  defaultPdfJsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then(
    module => module as unknown as PdfJsModule,
  ).catch((error: unknown) => {
    defaultPdfJsPromise = undefined
    throw error
  })
  return defaultPdfJsPromise
}

export function createPdfPageRenderer(options: PdfPageRendererOptions): PdfPageRenderer {
  const origin = options.origin.replace(/\/+$/u, '')
  const post = options.postToWorker
  const loadPdfJs = options.loadPdfJs ?? loadDefaultPdfJs
  const createCanvas = options.createCanvas ?? ((): PdfCanvas => {
    const canvas = document.createElement('canvas')
    return canvas as unknown as PdfCanvas
  })
  const pendingIds = new Set<number>()
  const cancelledIds = new Set<number>()
  let activeTask: ActiveTask | undefined
  let queue: Promise<void> = Promise.resolve()

  const postResult = (frame: Extract<PageToWorkerFrame, { t: 'dsh-web:pdf-result' }>, transfer?: Transferable[]): void => {
    post(frame, transfer)
  }

  const processRequest = async (frame: PdfRequestFrame): Promise<void> => {
    if (frame.pdf.byteLength === 0) {
      postResult({
        t: 'dsh-web:pdf-result', reqId: frame.reqId, ok: false, invalidDocument: true, error: 'Empty PDF input',
      })
      return
    }
    let loadingTask: PdfLoadingTask | undefined
    let document: PdfDocument | undefined
    let currentRenderTask: PdfRenderTask | undefined
    try {
      const pdfjs = await loadPdfJs()
      if (cancelledIds.has(frame.reqId)) return
      pdfjs.GlobalWorkerOptions.workerSrc = `${origin}/pdfjs/${PDFJS_INTEGRITY.workerFile}`
      const data = new Uint8Array(frame.pdf)
      loadingTask = pdfjs.getDocument({
        data,
        isEvalSupported: false,
        useSystemFonts: true,
        disableRange: true,
        disableStream: true,
        disableAutoFetch: true,
        cMapUrl: `${origin}/pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${origin}/pdfjs/standard_fonts/`,
      })
      activeTask = {
        reqId: frame.reqId,
        cancel: () => {
          try { currentRenderTask?.cancel?.() } catch { /* already cancelled */ }
          try { void Promise.resolve(loadingTask?.destroy?.()).catch(() => {}) } catch { /* already destroyed */ }
        },
      }
      document = await loadingTask.promise
      if (cancelledIds.has(frame.reqId)) return
      const pageCount = document.numPages
      if (frame.op === 'info') {
        postResult({ t: 'dsh-web:pdf-result', reqId: frame.reqId, ok: true, pageCount })
        return
      }
      const firstPage = frame.firstPage ?? 1
      const lastPage = frame.lastPage ?? pageCount
      if (firstPage < 1 || lastPage < firstPage || lastPage > pageCount) {
        throw new Error(`Invalid page range ${String(firstPage)}-${String(lastPage)} for a ${String(pageCount)}-page document`)
      }
      const scale = (frame.dpi ?? 144) / 72
      const pngs: ArrayBuffer[] = []
      for (let pageNumber = firstPage; pageNumber <= lastPage; pageNumber++) {
        if (cancelledIds.has(frame.reqId)) return
        const page = await document.getPage(pageNumber)
        let canvas: PdfCanvas | undefined
        try {
          const viewport = page.getViewport({ scale })
          const width = Math.max(1, Math.ceil(viewport.width))
          const height = Math.max(1, Math.ceil(viewport.height))
          if (width > MAX_CANVAS_DIMENSION || height > MAX_CANVAS_DIMENSION || width * height > MAX_CANVAS_PIXELS) {
            throw new Error(`Rendered PDF page ${String(pageNumber)} exceeds canvas limits (${String(width)}x${String(height)})`)
          }
          canvas = createCanvas()
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext('2d')
          if (context === null) throw new Error('Could not acquire 2D canvas context for PDF rendering')
          context.fillStyle = '#FFFFFF'
          context.fillRect(0, 0, width, height)
          const renderTask = page.render({ canvasContext: context, viewport, intent: 'print' })
          currentRenderTask = renderTask
          await renderTask.promise
          if (cancelledIds.has(frame.reqId)) return
          const png = await canvasToPng(canvas)
          if (cancelledIds.has(frame.reqId)) return
          pngs.push(png)
        } finally {
          try { page.cleanup() } catch { /* already cleaned */ }
          if (canvas !== undefined) {
            canvas.width = 0
            canvas.height = 0
          }
        }
      }
      if (cancelledIds.has(frame.reqId)) return
      postResult({ t: 'dsh-web:pdf-result', reqId: frame.reqId, ok: true, pageCount, pngs }, pngs)
    } catch (error) {
      if (cancelledIds.has(frame.reqId)) return
      const invalidDocument = isInvalidPdfError(error)
      postResult({
        t: 'dsh-web:pdf-result',
        reqId: frame.reqId,
        ok: false,
        ...(invalidDocument ? { invalidDocument: true } : {}),
        error: errorMessage(error),
      })
    } finally {
      if (document !== undefined) {
        try { await document.destroy() } catch { /* already destroyed */ }
      } else if (loadingTask?.destroy !== undefined) {
        try { await loadingTask.destroy() } catch { /* already destroyed */ }
      }
      if (activeTask?.reqId === frame.reqId) activeTask = undefined
    }
  }

  const runQueued = async (frame: PdfRequestFrame): Promise<void> => {
    if (cancelledIds.has(frame.reqId)) {
      pendingIds.delete(frame.reqId)
      cancelledIds.delete(frame.reqId)
      return
    }
    try {
      await processRequest(frame)
    } finally {
      pendingIds.delete(frame.reqId)
      cancelledIds.delete(frame.reqId)
    }
  }

  return {
    handleFrame(frame: WorkerToPageFrame): void {
      if (frame.t === 'dsh-web:pdf-request') {
        this.handleRequest(frame)
        return
      }
      if (frame.t === 'dsh-web:pdf-cancel') this.handleCancel(frame.reqId)
    },
    handleRequest(frame: PdfRequestFrame): void {
      pendingIds.add(frame.reqId)
      queue = queue.then(() => runQueued(frame)).catch((error: unknown) => {
        console.error('dsh-web pdf renderer: unexpected queue failure', error)
      })
    },
    handleCancel(reqId: number): void {
      if (!pendingIds.has(reqId)) return
      cancelledIds.add(reqId)
      if (activeTask?.reqId === reqId) activeTask.cancel()
    },
  }
}
