import * as assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import type { ScheduledOutputRequirement } from '../../src/shared/scheduled-output-requirements'
import { inspectScheduledOutputRequirements, scheduledOutputRequirementsPrompt } from './scheduled-output-requirements'

const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')
const textFile = { id: 'report', path: 'deliverables/report.md', format: 'md' }
const workbookFile = { ...textFile, path: 'deliverables/report.xlsx', format: 'xlsx' }
const target = { nodeId: 'employee-work', deliverableId: textFile.id }

test('checks only the submitted file bytes and preserves literal content in the worker prompt', async () => {
  const rule: ScheduledOutputRequirement = { ...target, kind: 'text-contains', value: '有效结论' }
  const unrelated: ScheduledOutputRequirement = { ...rule, deliverableId: 'other-file', value: 'Should not be checked' }

  assert.deepEqual(await inspectScheduledOutputRequirements([rule, unrelated], textFile, Buffer.from('有效结论')), [])
  assert.deepEqual(await inspectScheduledOutputRequirements([unrelated], textFile, Buffer.from([0xff])), [])
  const issues = await inspectScheduledOutputRequirements([rule], textFile, Buffer.from('结论缺失'))
  assert.deepEqual(issues.map(issue => [issue.code, issue.deliverableId, issue.path]), [
    ['SCHEDULED_OUTPUT_REQUIREMENT_UNMET', textFile.id, textFile.path],
  ])
  assert.match(issues[0]?.message ?? '', /有效结论/)
  assert.match((await inspectScheduledOutputRequirements([rule], textFile, Buffer.from([0xff])))[0]?.message ?? '', /UTF-8/)

  assert.equal(scheduledOutputRequirementsPrompt([]), '')
  const literal = 'Using quotes " and brackets 【test】'
  const prompt = scheduledOutputRequirementsPrompt([{ ...rule, value: literal }])
  assert.ok(prompt.includes(JSON.stringify(literal)))
  assert.match(prompt, /只用于修改本次文件内容/)
  assert.match(prompt, /提交前检查并修正/)
})

test('checks visible worksheet names and headers in the first visible populated row', async () => {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Private', { state: 'veryHidden' }).addRow(['同比'])
  const totals = workbook.addWorksheet('总计')
  totals.addRow(['只在隐藏行']).hidden = true
  totals.addRow(['地区', '隐藏列'])
  totals.getColumn(2).hidden = true
  totals.addRow(['以后才出现'])
  const region = workbook.addWorksheet('华东')
  region.addRow(['地区', '同比'])
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())

  const valid: ScheduledOutputRequirement[] = [
    { ...target, kind: 'xlsx-sheet', value: '华东' },
    { ...target, kind: 'xlsx-header', value: '地区' },
    { ...target, kind: 'xlsx-header', sheet: '华东', value: '同比' },
  ]
  assert.deepEqual(await inspectScheduledOutputRequirements(valid, workbookFile, bytes), [])

  const invalid: ScheduledOutputRequirement[] = [
    { ...target, kind: 'xlsx-sheet', value: 'Private' },
    ...['只在隐藏行', '隐藏列', '以后才出现', '同比'].map(value => ({ ...target, kind: 'xlsx-header' as const, value })),
  ]
  const issues = await inspectScheduledOutputRequirements(invalid, workbookFile, bytes)
  assert.equal(issues.length, invalid.length)
  assert.ok(issues.every((issue, index) => issue.code === 'SCHEDULED_OUTPUT_REQUIREMENT_UNMET' && issue.message.includes(invalid[index]!.value)))
  assert.match((await inspectScheduledOutputRequirements(valid, workbookFile, Buffer.from('invalid container')))[0]?.message ?? '', /可读取的 XLSX/)
})
