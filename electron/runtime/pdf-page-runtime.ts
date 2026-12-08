import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import { pdfPageErrorSchema, pdfPageNumberSchema, pdfPageResultSchema, type PdfPageResult, type RunPdfPage } from '../domain/pdf-page'
import type { DocumentPreviewWorker } from './document-preview-runtime'

const pageErrors = {
  PDF_PAGE_OUT_OF_RANGE: 'PDF page does not exist. Read page 1 to get the page count.',
  PDF_PAGE_RENDER_FAILED: 'The PDF page could not be rendered. Try the document preview or use the extracted text.',
  PDF_PASSWORD_REQUIRED: 'This PDF requires a password to open.',
}

export class PdfPageRuntime {
  private tail: Promise<void> = Promise.resolve()
  private lifecycle = new AbortController()

  constructor(private readonly createWorker: () => DocumentPreviewWorker, private readonly timeoutMs = 30_000) {}

  run: RunPdfPage = async (bytes, page, signal) => {
    const control = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal
    control.throwIfAborted()
    if (!pdfPageNumberSchema.safeParse(page).success) throw new Error('Specify a positive PDF page number.')
    if (bytes.byteLength > ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES) throw new Error('This PDF exceeds the 20 MiB page rendering limit.')
    return new Promise<PdfPageResult>((resolve, reject) => {
      let worker: DocumentPreviewWorker | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let releaseWorker: (() => void) | undefined
      let settled = false
      const finish = (error?: unknown, result?: PdfPageResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        control.removeEventListener('abort', abort)
        try { worker?.kill() } catch { /* Already exited. */ }
        if (result) resolve(result)
        else reject(error)
        releaseWorker?.()
      }
      const abort = () => finish(control.reason)
      control.addEventListener('abort', abort, { once: true })
      this.tail = this.tail.then(() => new Promise<void>(done => {
        if (settled) { done(); return }
        releaseWorker = done
        const fail = () => finish(new Error(pageErrors.PDF_PAGE_RENDER_FAILED))
        try {
          worker = this.createWorker()
          timer = setTimeout(() => finish(new Error('PDF page rendering timed out.')), this.timeoutMs)
          worker.on('message', raw => {
            if (settled) return
            const response = raw as { pdfPage?: unknown; pdfPageError?: unknown } | null
            const result = pdfPageResultSchema.safeParse(response?.pdfPage)
            const error = pdfPageErrorSchema.safeParse(response?.pdfPageError)
            if (result.success && result.data.page === page && page <= result.data.pageCount) finish(undefined, result.data)
            else if (error.success) finish(new Error(pageErrors[error.data]))
            else fail()
          })
          worker.once('exit', fail)
          worker.postMessage({ renderPdfPage: page, bytes })
        } catch { fail() }
      }))
    })
  }

  stop(): void {
    this.lifecycle.abort()
    this.lifecycle = new AbortController()
  }
}
