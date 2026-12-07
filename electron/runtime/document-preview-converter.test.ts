import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { createRequire } from 'node:module'
import { convertDocumentPreview } from './document-preview-converter'
import { DocumentPreviewError } from '../errors/document-preview-error'
const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')

test('conversion failures carry bounded reasons instead of raw parser diagnostics', async () => {
  await assert.rejects(convertDocumentPreview('xlsx', zipSync({ 'xl/workbook.xml': strToU8('<workbook><sheets>') })), error => {
    assert.ok(error instanceof DocumentPreviewError)
    assert.equal(error.reason, 'SPREADSHEET_PARSE_FAILED')
    assert.match(error.message, /Excel 文件无法解析/)
    return true
  })
  const entries = Object.fromEntries(Array.from({ length: 2049 }, (_, index) => [`part${index}.xml`, strToU8('<part/>')]))
  await assert.rejects(convertDocumentPreview('docx', zipSync(entries)), error => {
    assert.ok(error instanceof DocumentPreviewError)
    assert.equal(error.reason, 'OFFICE_TOO_LARGE')
    return true
  })
  await assert.rejects(convertDocumentPreview('pptx', zipSync({ 'ppt/presentation.xml': strToU8('<presentation/>') })), error => {
    assert.ok(error instanceof DocumentPreviewError)
    assert.equal(error.reason, 'PRESENTATION_EMPTY')
    return true
  })
})

test('text and markdown are returned as content, not executable HTML', async () => {
  assert.deepEqual(await convertDocumentPreview('md', Buffer.from('# Heading')), { kind: 'markdown', text: '# Heading' })
  assert.deepEqual(await convertDocumentPreview('html', Buffer.from('<script>bad()</script>')), { kind: 'text', text: '<script>bad()</script>' })
})

test('Word preview includes paragraphs, headings and tables without external file access', async () => {
  const bytes = zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Accepted report</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'),
  })
  const result = await convertDocumentPreview('docx', bytes)
  assert.equal(result.kind, 'html')
  if (result.kind !== 'html') return
  assert.match(result.sections[0].html, /Accepted report/)
  assert.match(result.sections[0].html, /<table>/)
})

test('Excel preview has sheet names, escaped values, cached results and explicit missing formula values', async () => {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Sales')
  sheet.addRow(['<script>not executable</script>', 7, { formula: 'B1*2', result: 14 }, { formula: 'B1*3' }])
  book.addWorksheet('Summary').addRow(['Second sheet'])
  const result = await convertDocumentPreview('xlsx', new Uint8Array(await book.xlsx.writeBuffer()))
  assert.equal(result.kind, 'html')
  if (result.kind !== 'html') return
  assert.equal(result.sections[0].title, 'Sales')
  assert.match(result.sections[0].html, /&lt;script&gt;/)
  assert.match(result.sections[0].html, />14</)
  assert.match(result.sections[0].html, /公式结果未缓存/)
  assert.equal(result.sections[1].title, 'Summary')
})

test('big XLSX previews read only a bounded prefix of visible sheets without evaluating formulas', async () => {
  const fillerXml = new Uint8Array(65 * 1024 * 1024).fill(32)
  const bytes = zipSync({
    'xl/workbook.xml': strToU8('<x:workbook xmlns:x="urn:spreadsheet" xmlns:r="urn:relations"><x:sheets><x:sheet name="Hidden" state="veryHidden" r:id="hidden"/><x:sheet name="Sales" r:id="big"/></x:sheets></x:workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="hidden" Type="urn:test/worksheet" Target="worksheets/hidden.xml"/><Relationship Id="big" Type="urn:test/worksheet" Target="/xl/worksheets/big.xml"/><Relationship Id="strings" Type="urn:test/sharedStrings" Target="strings.xml"/></Relationships>'),
    'xl/worksheets/hidden.xml': strToU8('<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>Hidden value</t></is></c></row></sheetData></worksheet>'),
    'xl/worksheets/big.xml': strToU8(`<x:worksheet xmlns:x="urn:spreadsheet"><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1"><x:f>cached</x:f><x:v>42</x:v></x:c><x:c r="C1"><x:f>not executed</x:f></x:c><x:c r="Y1" t="inlineStr"><x:is><x:t>Outside column range</x:t></x:is></x:c></x:row><x:row r="100"><x:c t="inlineStr"><x:is><x:t>${'x'.repeat(200)}</x:t></x:is></x:c></x:row><x:row r="101"><x:c><x:v>Outside row range</x:v></x:c></x:row></x:sheetData></x:worksheet>`),
    'xl/strings.xml': strToU8('<sst><si><r><t>&lt;script&gt;</t></r><r><t> &amp; text</t></r></si></sst>'),
    'xl/bulk.xml': fillerXml,
  }, { level: 1 })
  assert.ok(bytes.byteLength < 32 * 1024 * 1024)
  const result = await convertDocumentPreview('xlsx', bytes)
  assert.equal(result.kind, 'html')
  if (result.kind !== 'html') return
  assert.deepEqual(result.sections.map(section => section.title), ['Sales'])
  const html = result.sections[0].html
  assert.match(html, /&lt;script&gt; &amp; text/)
  assert.match(html, /<td>42<\/td><td>公式结果未缓存<\/td>/)
  assert.match(html, /<th>100<\/th><td>x{120}…<\/td>/)
  assert.doesNotMatch(html, /Outside|not executed|Hidden value|<script>/)
  assert.match(result.notices.join(' '), /前 100 行、24 列/)
})

test('large workbook samples reject XML declarations and external worksheet relationships', async () => {
  for (const external of [false, true]) {
    const bytes = zipSync({
      'xl/workbook.xml': strToU8('<workbook xmlns:r="urn:relations"><sheets><sheet name="Sheet" r:id="sheet"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8(`<Relationships><Relationship Id="sheet" Type="urn:test/worksheet" Target="${external ? 'file:///example.xml' : 'worksheets/sheet.xml'}"${external ? ' TargetMode="External"' : ''}/></Relationships>`),
      'xl/worksheets/sheet.xml': strToU8('<!DOCTYPE worksheet><worksheet/>'),
      'xl/padding': new Uint8Array(32 * 1024 * 1024),
    }, { level: 0 })
    await assert.rejects(convertDocumentPreview('xlsx', bytes), { reason: external ? 'SPREADSHEET_PARSE_FAILED' : 'UNSUPPORTED_XML' })
  }
})

test('Excel preview reads prefixed Open XML parts and keeps empty sheets, values and absolute worksheet targets', async () => {
  const spreadsheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const relationNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const bytes = zipSync({
    'xl/workbook.xml': strToU8(`<x:workbook xmlns:x="${spreadsheetNs}" xmlns:r="${relationNs}"><x:sheets><x:sheet name="Empty" sheetId="1" r:id="rId1"/><x:sheet name="Values" sheetId="2" r:id="rId2"/></x:sheets></x:workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationNs}/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relationNs}/worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>`),
    'docProps/app.xml': strToU8('<ap:Properties xmlns:ap="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><ap:Application>Open XML</ap:Application></ap:Properties>'),
    'xl/worksheets/sheet1.xml': strToU8(`<x:worksheet xmlns:x="${spreadsheetNs}"><x:sheetData/></x:worksheet>`),
    'xl/worksheets/sheet2.xml': strToU8(`<s:worksheet xmlns:s="${spreadsheetNs}"><s:sheetData><s:row r="3"><s:c r="A3" t="inlineStr"><s:is><s:t xml:space="preserve">  A &amp; &lt;x:t&gt;  </s:t></s:is></s:c><s:c r="B3"><s:f>1+1</s:f><s:v>2</s:v></s:c></s:row></s:sheetData></s:worksheet>`),
  })
  const result = await convertDocumentPreview('xlsx', bytes)
  assert.ok(result.kind === 'html')
  assert.deepEqual(result.sections.map(section => section.title), ['Empty', 'Values'])
  assert.match(result.sections[0].html, /空工作表/)
  assert.ok(result.sections[1].html.includes('<th>3</th><td>  A &amp; &lt;x:t&gt;  </td><td>2</td>'))
})

test('Excel preview rejects a small sparse workbook before expanding millions of empty cells', async () => {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Sparse')
  for (let row = 1; row <= 1000; row++) sheet.getCell(`XFD${row}`).value = 'value'
  const bytes = new Uint8Array(await book.xlsx.writeBuffer())
  assert.ok(bytes.byteLength < 64 * 1024)
  await assert.rejects(convertDocumentPreview('xlsx', bytes), /超过 10 万单元格.*本地表格软件打开/)
})

test('Excel preview applies the cell budget across all visible sheets', async () => {
  const book = new ExcelJS.Workbook()
  for (const name of ['First', 'Second']) {
    const sheet = book.addWorksheet(name)
    for (let row = 1; row <= 4; row++) sheet.getCell(`XFD${row}`).value = name
  }
  await assert.rejects(convertDocumentPreview('xlsx', new Uint8Array(await book.xlsx.writeBuffer())), /超过 10 万单元格/)
})

test('Excel preview preserves sparse column positions within budget and skips hidden sheets', async () => {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Visible')
  sheet.getCell('A1').value = 'first'
  sheet.getCell('J1').value = 'last'
  const hidden = book.addWorksheet('Hidden', { state: 'hidden' })
  for (let row = 1; row <= 7; row++) hidden.getCell(`XFD${row}`).value = 'hidden'
  const result = await convertDocumentPreview('xlsx', new Uint8Array(await book.xlsx.writeBuffer()))
  assert.equal(result.kind, 'html')
  if (result.kind !== 'html') return
  assert.equal(result.sections.length, 1)
  assert.equal(result.sections[0].title, 'Visible')
  assert.match(result.sections[0].html, /<td>first<\/td>(?:<td><\/td>){8}<td>last<\/td>/)
})

test('PowerPoint follows presentation order instead of numeric slide filenames', async () => {
  const bytes = zipSync({
    'ppt/presentation.xml': strToU8('<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="a"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>'),
    'ppt/slides/slide2.xml': strToU8('<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>First</a:t></a:r></a:p></p:sld>'),
  })
  const result = await convertDocumentPreview('pptx', bytes)
  assert.equal(result.kind, 'html')
  if (result.kind !== 'html') return
  assert.match(result.sections[0].html, /First/)
  assert.match(result.sections[1].html, /Second/)
})
