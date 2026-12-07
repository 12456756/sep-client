import { createCanvas, DOMMatrix, ImageData, Path2D, type Canvas } from '@napi-rs/canvas'
import type { RenderParameters } from 'pdfjs-dist/types/src/display/api'
import { PDF_PAGE_IMAGE_MAX_BYTES, PDF_PAGE_IMAGE_MAX_EDGE, type PdfPageResult } from '../domain/pdf-page'
import { openPdf, readPdfPageText } from './pdf-text-extractor'

const maxCanvasPixels = 40_000_000
type CanvasContext = { canvas: Canvas | null; context: ReturnType<Canvas['getContext']> | null }

function checkCanvasSize(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 16384 || height > 16384 || width * height > maxCanvasPixels) throw new Error('PDF canvas exceeds the rendering budget.')
}

class PdfCanvasFactory {
  create(width: number, height: number): CanvasContext {
    checkCanvasSize(width, height)
    const canvas = createCanvas(width, height)
    return { canvas, context: canvas.getContext('2d') }
  }

  reset(target: CanvasContext, width: number, height: number) {
    checkCanvasSize(width, height)
    if (!target.canvas) throw new Error('PDF canvas was disposed.')
    target.canvas.width = width
    target.canvas.height = height
  }

  destroy(target: CanvasContext) {
    if (target.canvas) this.reset(target, 1, 1)
    target.canvas = null
    target.context = null
  }
}

// Match PDF.js's Node filter factory when the Electron utility process selects its DOM defaults.
class PdfFilterFactory {
  addFilter() { return 'none' }
  addHCMFilter() { return 'none' }
  addAlphaFilter() { return 'none' }
  addLuminosityFilter() { return 'none' }
  addHighlightHCMFilter() { return 'none' }
  destroy() {}
}

export async function renderPdfPage(bytes: Uint8Array, pageNumber: number): Promise<PdfPageResult> {
  // PDF.js only installs these canvas primitives automatically when it recognizes Node.
  for (const [name, value] of Object.entries({ DOMMatrix, ImageData, Path2D })) {
    if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  const loading = await openPdf(bytes, { CanvasFactory: PdfCanvasFactory, FilterFactory: PdfFilterFactory, maxImageSize: maxCanvasPixels })
  try {
    const document = await loading.promise
    if (pageNumber > document.numPages) throw new Error('PDF_PAGE_OUT_OF_RANGE')
    const page = await document.getPage(pageNumber)
    const bounds = page.getViewport({ scale: 1 })
    const longest = Math.max(bounds.width, bounds.height)
    if (!Number.isFinite(longest) || longest <= 0) throw new Error('PDF_PAGE_RENDER_FAILED')
    const viewport = page.getViewport({ scale: Math.min(4, PDF_PAGE_IMAGE_MAX_EDGE / longest) })
    const width = Math.min(PDF_PAGE_IMAGE_MAX_EDGE, Math.max(1, Math.ceil(viewport.width)))
    const height = Math.min(PDF_PAGE_IMAGE_MAX_EDGE, Math.max(1, Math.ceil(viewport.height)))
    const canvas = createCanvas(width, height)
    const context = canvas.getContext('2d') as unknown as RenderParameters['canvasContext']
    await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise
    let image = await canvas.encode('jpeg', 89)
    if (image.length > PDF_PAGE_IMAGE_MAX_BYTES) image = await canvas.encode('jpeg', 74)
    if (image.length > PDF_PAGE_IMAGE_MAX_BYTES) throw new Error('PDF_PAGE_RENDER_FAILED')
    const { text, truncated } = await readPdfPageText(page, 4000).catch(() => ({ text: '', truncated: true }))
    return { page: pageNumber, pageCount: document.numPages, width, height, text, textTruncated: truncated, bytes: new Uint8Array(image) }
  } finally { await loading.destroy() }
}
