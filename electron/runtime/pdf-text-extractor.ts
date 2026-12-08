import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PDFPageProxy } from 'pdfjs-dist'
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api'
import type { AttachmentExtraction } from '../domain/attachment-extraction'

const pageLimit = 200
const require = createRequire(import.meta.url)

export async function openPdf(bytes: Uint8Array, rendering?: Pick<DocumentInitParameters, 'CanvasFactory' | 'FilterFactory' | 'maxImageSize'>) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const assets = dirname(require.resolve('pdfjs-dist/package.json'))
  // In Electron's utility process PDF.js selects browser defaults. Supply local resources explicitly.
  pdfjs.GlobalWorkerOptions.workerSrc ||= pathToFileURL(join(assets, 'legacy/build/pdf.worker.mjs')).href
  const readAsset = async (folder: string, name: string) => {
    if (!/^[a-z0-9_.-]+$/i.test(name) || name === '.' || name === '..') throw new Error('Invalid PDF resource name.')
    return new Uint8Array(await readFile(join(assets, folder, name)))
  }
  class CMapReader {
    async fetch({ name }: { name: string }) {
      return { cMapData: await readAsset('cmaps', `${name}.bcmap`), isCompressed: true }
    }
  }
  class FontReader {
    fetch({ filename }: { filename: string }) { return readAsset('standard_fonts', filename) }
  }
  return pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, stopAtErrors: true,
    useSystemFonts: false, disableFontFace: true, useWorkerFetch: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    CMapReaderFactory: CMapReader, StandardFontDataFactory: FontReader,
    ...rendering,
  })
}

export async function readPdfPageText(page: PDFPageProxy, limit: number): Promise<{ text: string; truncated: boolean }> {
  const reader = page.streamTextContent().getReader()
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return { text: text.trim(), truncated: false }
      for (const item of chunk.value.items) {
        if (!('str' in item)) continue
        text += item.str.slice(0, limit - text.length + 1)
        if (item.hasEOL) text += '\n'
        if (text.length > limit) {
          await reader.cancel()
          return { text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd(), truncated: true }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export async function extractPdfText(bytes: Uint8Array, maxText: number): Promise<AttachmentExtraction> {
  try {
    const loading = await openPdf(bytes)
    try {
      const document = await loading.promise
      const warnings = new Set<string>()
      if (document.numPages > pageLimit) warnings.add('PAGE_LIMIT_REACHED')
      let text = ''
      let textPages = 0, emptyPages = 0, failedPages = 0
      for (let index = 1; index <= Math.min(document.numPages, pageLimit); index++) {
        const header = `${text ? '\n\n' : ''}[Page ${index}]\n`
        const remaining = maxText - text.length - header.length
        if (remaining <= 0) { warnings.add('TEXT_TRUNCATED'); break }
        const page = await document.getPage(index).then(async page => {
          try { return await readPdfPageText(page, remaining) } finally { page.cleanup() }
        }).catch(() => null)
        if (!page) failedPages++
        else if (page.text) textPages++
        else if (!page.truncated) emptyPages++
        const content = page ? page.text || (page.truncated ? '' : '[No extractable text]') : '[Text extraction failed]'
        if (content.length > remaining) { warnings.add('TEXT_TRUNCATED'); break }
        text += header + content
        if (page?.truncated) { warnings.add('TEXT_TRUNCATED'); break }
      }
      if (failedPages) warnings.add('PDF_PAGE_EXTRACTION_FAILED')
      if (emptyPages) warnings.add(textPages ? 'PDF_PAGES_WITHOUT_TEXT' : 'NO_TEXT_OCR_UNAVAILABLE')
      if (failedPages && !textPages && !emptyPages) return { status: 'failed', text: '', warnings: [...warnings] }
      return { status: warnings.size ? 'partial' : 'ready', text, warnings: [...warnings] }
    } finally { await loading.destroy() }
  } catch (error) {
    return { status: 'failed', text: '', warnings: [error instanceof Error && error.name === 'PasswordException' ? 'PDF_PASSWORD_REQUIRED' : 'EXTRACTION_FAILED'] }
  }
}
