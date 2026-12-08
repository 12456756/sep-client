import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { PDFDocument } from 'pdf-lib'

const maxPdfBytes = 20 * 1024 * 1024

export async function renderMarkdownPdf(markdown: string, title: string, signal?: AbortSignal) {
  const lifetime = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
  lifetime.throwIfAborted()
  const { BrowserWindow } = await import('electron')
  lifetime.throwIfAborted()
  const heading = renderToStaticMarkup(createElement('title', null, title))
  const body = renderToStaticMarkup(createElement(Markdown, {
    children: markdown, skipHtml: true, remarkPlugins: [remarkGfm],
    components: { img: ({ alt }) => createElement('span', null, alt) },
  }))
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
  ${heading}<style>
    @page { size: A4; margin: 19mm 18mm; }
    body { margin: 0; color: #202124; font: 11pt/1.55 system-ui, "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif; overflow-wrap: anywhere; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.3; break-after: avoid; }
    h1 { margin-top: 0; }
    p, li { orphans: 3; widows: 3; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { padding: 4pt 6pt; border: 0.5pt solid #9aa0a6; text-align: start; vertical-align: top; }
    th { background: #edf0f3; }
    pre { padding: 8pt; background: #f3f4f5; white-space: pre-wrap; }
    blockquote { margin-inline: 0; padding-inline-start: 10pt; border-inline-start: 2pt solid #9aa0a6; }
    a { color: #184999; }
  </style></head><body>${body}</body></html>`
  lifetime.throwIfAborted()
  const window = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false,
  } })
  const close = () => { if (!window.isDestroyed()) window.destroy() }
  lifetime.addEventListener('abort', close, { once: true })
  try {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    await window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`)
    const bytes = await window.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true, generateTaggedPDF: true })
    lifetime.throwIfAborted()
    if (bytes.length > maxPdfBytes) throw new Error('Generated PDF exceeds 20 MiB.')
    const pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount()
    if (!pages) throw new Error('PDF export produced no pages.')
    lifetime.throwIfAborted()
    return { bytes, pages }
  } catch (error) {
    lifetime.throwIfAborted()
    throw error
  } finally {
    lifetime.removeEventListener('abort', close)
    close()
  }
}
