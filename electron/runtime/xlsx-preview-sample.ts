import { posix } from 'node:path'
import { fromBuffer, type Entry, type ZipFile } from 'yauzl'
import { SaxesParser, type SaxesTagPlain } from 'saxes'
import { DocumentPreviewError } from '../errors/document-preview-error'

const rowsLimit = 100, columnsLimit = 24, sheetsLimit = 16, textLimit = 120
const metadataBytes = 1024 * 1024, sheetBytes = 4 * 1024 * 1024, stringsBytes = 8 * 1024 * 1024
const local = (name: string) => name.slice(name.lastIndexOf(':') + 1)
const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
const clip = (text: string) => text.length > textLimit ? text.slice(0, textLimit) + '…' : text
type Cell = { column: number; value: string; shared?: number }
type Row = { number: number; cells: Cell[] }

async function directory(zip: ZipFile): Promise<Map<string, Entry>> {
  if (zip.entryCount > 2048) throw new DocumentPreviewError('OFFICE_TOO_LARGE')
  return new Promise((resolve, reject) => {
    const entries = new Map<string, Entry>()
    zip.once('error', reject)
    zip.once('end', () => resolve(entries))
    zip.on('entry', (entry: Entry) => {
      if (entries.has(entry.fileName)) { reject(new Error('Duplicate workbook part')); return }
      entries.set(entry.fileName, entry)
      zip.readEntry()
    })
    zip.readEntry()
  })
}

async function scan(zip: ZipFile, entry: Entry, root: string, budget: number, handlers: {
  open?(name: string, tag: SaxesTagPlain, path: readonly string[]): void
  close?(name: string, path: readonly string[]): void
  text?(value: string, path: readonly string[]): void
  done?(): boolean
}): Promise<boolean> {
  const stream = await new Promise<import('node:stream').Readable>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream))
  })
  const parser = new SaxesParser({ xmlns: false })
  const path: string[] = []
  let seenRoot = false
  parser.on('doctype', () => { throw new DocumentPreviewError('UNSUPPORTED_XML') })
  parser.on('opentag', tag => {
    const name = local(tag.name)
    if (!path.length) {
      if (name !== root) throw new Error('Unexpected workbook XML part')
      seenRoot = true
    }
    if (path.length >= 64) throw new Error('Workbook XML is too deeply nested')
    path.push(name)
    if (!handlers.done?.()) handlers.open?.(name, tag, path)
  })
  parser.on('closetag', tag => {
    if (!handlers.done?.()) handlers.close?.(local(tag.name), path)
    path.pop()
  })
  const text = (value: string) => { if (!handlers.done?.()) handlers.text?.(value, path) }
  parser.on('text', text)
  parser.on('cdata', text)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    // Count decoded bytes, not the ZIP's declared sizes, and only retain closed rows.
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const used = Math.min(budget, chunk.byteLength)
      parser.write(decoder.decode(chunk.subarray(0, used), { stream: true }))
      budget -= used
      if (handlers.done?.() || !budget) return false
    }
    parser.write(decoder.decode()).close()
    if (!seenRoot) throw new Error('Empty workbook part')
    return true
  } finally { stream.destroy() }
}

function partPath(target: string): string {
  if (target.includes('\\') || target.includes(':') || target.startsWith('//')) return ''
  const normalized = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('xl', target))
  return normalized.startsWith('xl/') ? normalized : ''
}

function cellColumn(address: string | undefined, fallback: number): number {
  if (!address) return fallback
  const letters = /^([A-Z]{1,3})[1-9][0-9]{0,6}$/.exec(address)?.[1]
  return letters ? [...letters].reduce((column, char) => column * 26 + char.charCodeAt(0) - 64, 0) : 0
}

async function sheetPrefix(zip: ZipFile, entry: Entry) {
  const rows: Row[] = []
  let row: Row | undefined, cell: Cell | undefined, type = '', formula = false, missingFormula = false
  let previousRow = 0, previousColumn = 0, done = false
  const complete = await scan(zip, entry, 'worksheet', sheetBytes, {
    done: () => done,
    open(name, { attributes }, path) {
      if (name === 'row' && path.join('/') === 'worksheet/sheetData/row') {
        const number = attributes.r ? Number(attributes.r) : previousRow + 1
        if (!Number.isSafeInteger(number) || number <= previousRow) throw new Error('Invalid worksheet row number')
        if (number > rowsLimit) { done = true; return }
        row = { number, cells: [] }; previousRow = number; previousColumn = 0
      } else if (name === 'c' && row && path.length === 4) {
        const column = cellColumn(attributes.r, previousColumn + 1)
        previousColumn = column
        if (column < 1 || column > columnsLimit) return
        if (row.cells.some(item => item.column === column)) throw new Error('Duplicate worksheet cell')
        cell = { column, value: '' }; type = attributes.t ?? ''; formula = false
      } else if (name === 'f' && cell && path.length === 5) formula = true
    },
    text(value, path) {
      if (!cell || cell.value.length > textLimit) return
      const name = path.at(-1)
      if ((name === 'v' && path.length === 5) || (name === 't' && type === 'inlineStr' && path[4] === 'is' && !path.includes('rPh'))) {
        cell.value += value.slice(0, textLimit + 1 - cell.value.length)
      }
    },
    close(name, path) {
      if (name === 'c' && cell && row && path.length === 4) {
        if (formula && cell.value === '') { cell.value = '公式结果未缓存'; missingFormula = true }
        else if (type === 'b') cell.value = cell.value === '1' ? 'TRUE' : cell.value === '0' ? 'FALSE' : cell.value
        else if (type === 's') cell.shared = /^\d{1,10}$/.test(cell.value) ? Number(cell.value) : -1
        row.cells.push(cell); cell = undefined
      } else if (name === 'row' && row && path.length === 3) { rows.push(row); row = undefined }
    },
  })
  return { rows, missingFormula, byteLimited: !complete && !done }
}

export async function sampleXlsxPreview(bytes: Uint8Array) {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { lazyEntries: true, autoClose: false }, (error, zip) => error ? reject(error) : resolve(zip))
  })
  try {
    const entries = await directory(zip)
    const workbook = entries.get('xl/workbook.xml'), rels = entries.get('xl/_rels/workbook.xml.rels')
    if (!workbook || !rels) throw new Error('Missing workbook metadata')
    const targets = new Map<string, string>()
    let stringsPath: string | undefined
    const visible: { name: string; id: string }[] = []
    const workbookDone = await scan(zip, workbook, 'workbook', metadataBytes, {
      open(name, { attributes }, path) {
        if (name !== 'sheet' || path.join('/') !== 'workbook/sheets/sheet') return
        if (attributes.state === 'hidden' || attributes.state === 'veryHidden') return
        const id = Object.entries(attributes).find(([key]) => key.endsWith(':id'))?.[1]
        if (!id || !attributes.name) throw new Error('Invalid worksheet metadata')
        visible.push({ name: clip(attributes.name), id })
      },
    })
    const relsDone = await scan(zip, rels, 'Relationships', metadataBytes, {
      open(name, { attributes }, path) {
        if (name !== 'Relationship' || path.length !== 2 || attributes.TargetMode === 'External' || !attributes.Target) return
        const target = partPath(attributes.Target)
        if (attributes.Type?.endsWith('/worksheet') && attributes.Id && target) targets.set(attributes.Id, target)
        if (attributes.Type?.endsWith('/sharedStrings') && target) stringsPath = target
      },
    })
    if (!workbookDone || !relsDone) throw new DocumentPreviewError('OFFICE_TOO_LARGE')
    const sheets = []
    const requested = new Set<number>()
    for (const { name, id } of visible.slice(0, sheetsLimit)) {
      const entry = entries.get(targets.get(id) ?? '')
      if (!entry) throw new Error('Missing worksheet')
      const sample = await sheetPrefix(zip, entry)
      for (const row of sample.rows) for (const cell of row.cells) if (cell.shared !== undefined) requested.add(cell.shared)
      sheets.push({ name, ...sample })
    }
    const strings = new Map<number, string>()
    const shared = entries.get(stringsPath ?? 'xl/sharedStrings.xml')
    if (requested.size && shared) {
      let index = -1, value = ''
      await scan(zip, shared, 'sst', stringsBytes, {
        done: () => !requested.size,
        open(name, _tag, path) { if (name === 'si' && path.length === 2) { index++; value = '' } },
        text(text, path) {
          if (requested.has(index) && path[1] === 'si' && path.at(-1) === 't' && !path.includes('rPh')) value += text.slice(0, textLimit + 1 - value.length)
        },
        close(name, path) {
          if (name === 'si' && path.length === 2 && requested.delete(index)) strings.set(index, clip(value))
        },
      })
    }
    const notices = [`大型表格仅预览每个可见工作表的前 ${rowsLimit} 行、${columnsLimit} 列，长文本会截断。完整数据和原始格式请查看原文件。`]
    if (visible.length > sheetsLimit) notices.push(`仅显示前 ${sheetsLimit} 个可见工作表。`)
    if (sheets.some(sheet => sheet.byteLimited)) notices.push('部分工作表内容较长，只显示了已读取的完整行。')
    if (sheets.some(sheet => sheet.missingFormula)) notices.push('部分公式没有缓存结果，未重新计算。')
    if (requested.size) notices.push('部分共享文本未能在预览范围内读取。')
    const sections = sheets.map(sheet => {
      const width = sheet.rows.reduce((max, row) => Math.max(max, ...row.cells.map(cell => cell.column)), 0)
      const rows = sheet.rows.map(row => {
        const values = new Map(row.cells.map(cell => [cell.column, cell.shared === undefined ? clip(cell.value) : strings.get(cell.shared) ?? '［文本未读取］']))
        return `<tr><th>${row.number}</th>${Array.from({ length: width }, (_, index) => `<td>${escape(values.get(index + 1) ?? '')}</td>`).join('')}</tr>`
      })
      return { title: sheet.name, html: rows.length && width ? `<table><tbody>${rows.join('')}</tbody></table>` : '<p>该工作表在预览范围内没有可显示的数据。</p>' }
    })
    return { kind: 'html' as const, sections: sections.length ? sections : [{ title: '工作簿', html: '<p>没有可见工作表。</p>' }], notices }
  } finally { zip.close() }
}
