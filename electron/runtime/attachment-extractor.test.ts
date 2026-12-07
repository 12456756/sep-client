import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import { beginText, endText, moveText, PDFDocument, PDFHexString, PDFName, PDFString, setFontAndSize, showText, StandardFonts } from 'pdf-lib'
import { createRequire } from 'node:module'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { extractAttachment } from './attachment-extractor'
import { renderPdfPage } from './pdf-page-renderer'

test('extracts bounded text and marks truncation', async () => {
  const result = await extractAttachment('text/plain', strToU8('hello '.repeat(30000)))
  assert.equal(result.status, 'partial')
  assert.equal(result.text.length, 100000)
  assert.ok(result.warnings.includes('TEXT_TRUNCATED'))
})

test('extracts Office paragraphs without treating HTML as document text', async () => {
  const bytes = zipSync({ 'word/document.xml': strToU8('<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>Quarterly report</w:t></w:r></w:p><w:p><w:r><w:t>Revenue 42</w:t></w:r></w:p></w:body></w:document>') })
  const result = await extractAttachment('application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)
  assert.equal(result.status, 'ready')
  assert.match(result.text, /Quarterly report\nRevenue 42/)
})

test('rejects hostile XML and unsupported binaries explicitly', async () => {
  const bytes = zipSync({ 'ppt/slides/slide1.xml': strToU8('<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><p>&x;</p>') })
  assert.equal((await extractAttachment('application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes)).status, 'failed')
  assert.equal((await extractAttachment('application/octet-stream', new Uint8Array([0, 1, 2]))).status, 'unsupported')
})

test('extracts slides in numeric order and rejects oversized archive metadata', async () => {
  const slide = (text: string) => strToU8(`<p:sld xmlns:p="urn:slide" xmlns:a="urn:text"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`)
  const bytes = zipSync({ 'ppt/slides/slide10.xml': slide('Tenth slide'), 'ppt/slides/slide2.xml': slide('Second slide') })
  const result = await extractAttachment('application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes)
  assert.equal(result.status, 'ready')
  assert.ok(result.text.indexOf('Second slide') < result.text.indexOf('Tenth slide'))
  const oversized = zipSync(Object.fromEntries(Array.from({ length: 2049 }, (_, i) => [`word/header${i}.xml`, strToU8('<p>x</p>')])))
  assert.equal((await extractAttachment('application/vnd.openxmlformats-officedocument.wordprocessingml.document', oversized)).status, 'failed')
})

test('extracts workbook values and marks uncached formulas without executing them', async () => {
  const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Budget')
  sheet.addRow(['Revenue', 42])
  sheet.getCell('B2').value = { formula: 'SUM(B1:B1)' }
  const result = await extractAttachment('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', new Uint8Array(await workbook.xlsx.writeBuffer()))
  assert.equal(result.status, 'ready')
  assert.match(result.text, /A1: Revenue.*B1: 42/)
  assert.match(result.text, /FORMULA_RESULT_NOT_CACHED/)
  assert.ok(result.warnings.includes('FORMULAS_NOT_EXECUTED'))
})

test('extracts actual PDF page text and distinguishes image-only input', async () => {
  const pdf = await PDFDocument.create()
  pdf.addPage().drawText('Attachment PDF evidence\nNext line', { y: 700, lineHeight: 18, font: await pdf.embedFont(StandardFonts.Helvetica) })
  const result = await extractAttachment('application/pdf', await pdf.save())
  assert.match(result.text, /\[Page 1\]\nAttachment PDF evidence\nNext line/)
  assert.equal(result.status, 'ready')
  pdf.addPage()
  const mixed = await extractAttachment('application/pdf', await pdf.save())
  assert.equal(mixed.status, 'partial')
  assert.deepEqual(mixed.warnings, ['PDF_PAGES_WITHOUT_TEXT'])
  assert.match(mixed.text, /\[Page 2\]\n\[No extractable text\]/)
  const blank = await PDFDocument.create(); blank.addPage()
  assert.ok((await extractAttachment('application/pdf', await blank.save())).warnings.includes('NO_TEXT_OCR_UNAVAILABLE'))
  assert.equal((await extractAttachment('image/png', new Uint8Array([1]))).status, 'not-required')
})

test('extracts Chinese with a named CMap and no embedded ToUnicode map', async () => {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage()
  const descriptor = pdf.context.register(pdf.context.obj({ Type: 'FontDescriptor', FontName: 'STSong-Light',
    FontBBox: [-25, -254, 1000, 880], Flags: 6, Ascent: 880, Descent: -120, ItalicAngle: 0, CapHeight: 880, StemV: 80,
  }))
  const cidFont = pdf.context.register(pdf.context.obj({ Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'STSong-Light',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('GB1'), Supplement: 4 }, FontDescriptor: descriptor, DW: 1000,
  }))
  const font = pdf.context.register(pdf.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'STSong-Light',
    Encoding: 'UniGB-UCS2-H', DescendantFonts: [cidFont],
  }))
  page.node.setFontDictionary(PDFName.of('F1'), font)
  page.pushOperators(beginText(), setFontAndSize('F1', 12), moveText(40, 700), showText(PDFHexString.of('4E2D6587')), endText())
  const result = await extractAttachment('application/pdf', await pdf.save())
  assert.equal(result.status, 'ready')
  assert.equal(result.text, '[Page 1]\n中文')
})

test('renders embedded images on PDF pages with and without extractable text', async () => {
  const source = createCanvas(20, 20)
  const sourceContext = source.getContext('2d')
  sourceContext.fillStyle = '#135ddb'
  sourceContext.fillRect(0, 0, 20, 20)
  const pdf = await PDFDocument.create()
  const image = await pdf.embedPng(source.toBuffer('image/png'))
  const page = pdf.addPage([200, 300])
  page.drawText('Figure caption', { x: 20, y: 240, font: await pdf.embedFont(StandardFonts.Helvetica) })
  page.drawImage(image, { x: 60, y: 90, width: 80, height: 120 })
  pdf.addPage([200, 300]).drawImage(image, { x: 60, y: 90, width: 80, height: 120 })
  const bytes = await pdf.save()
  for (const index of [1, 2]) {
    const result = await renderPdfPage(bytes, index)
    assert.equal(result.page, index)
    assert.equal(result.pageCount, 2)
    assert.equal(result.text, index === 1 ? 'Figure caption' : '')
    const decoded = await loadImage(Buffer.from(result.bytes))
    const pixels = createCanvas(1, 1).getContext('2d')
    pixels.drawImage(decoded, -Math.floor(result.width / 2), -Math.floor(result.height / 2))
    const [red, , blue] = pixels.getImageData(0, 0, 1, 1).data
    assert.ok(red < 50 && blue > 190, 'the rendered page contains the embedded blue image')
  }
  await assert.rejects(renderPdfPage(bytes, 3), /PDF_PAGE_OUT_OF_RANGE/)
})
