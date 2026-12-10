import assert from 'node:assert/strict'
import test from 'node:test'
import { inferScheduledDataRange, initialScheduledRangeFields, parseScheduledRangeFields } from './scheduled-data-range-form'

const yesterday = { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } as const
const fixed = { kind: 'fixed', from: '2026-12-06', through: '2026-12-08' } as const

for (const [goal, range] of [
  ['今天上午九点给我调研前一天的双色球开奖情况。', yesterday],
  ['调研昨天的开奖情况并保存文件', yesterday],
  ['调研昨天的开奖数据，另外按今天的日期命名文件', yesterday],
  ['前一天的双色球开奖情况', yesterday],
  ['汇总过去２４小时的日志', { kind: 'rolling', hours: 24, basis: 'reference' }],
  ['汇总过去24小时内新增的告警', { kind: 'rolling', hours: 24, basis: 'reference' }],
  ['统计本周的销售数据', { kind: 'calendar', unit: 'week', offset: 0, basis: 'reference' }],
  ['整理上个月的订单', { kind: 'calendar', unit: 'month', offset: -1, basis: 'reference' }],
  ['以实际启动时间为准，汇总过去48小时的告警', { kind: 'rolling', hours: 48, basis: 'started' }],
  ['统计从2026年12月6日到2026年12月8日的销售额', fixed],
  ['数据范围：2026-12-06~2026-12-08', fixed],
  ['查询2026年12月6日的开奖结果', { ...fixed, through: fixed.from }],
  ['查询 2026 年 12 月 6 日的开奖数据', { ...fixed, through: fixed.from }],
] as const) {
  test(`infers only the data period: ${goal}`, () => assert.deepEqual(inferScheduledDataRange(goal), { kind: 'range', range }))
}

for (const goal of [
  '每天上午九点生成报告', '下周一运行一次', '今天上午九点执行', '2026年12月8日执行一次',
  '调研最近一期的双色球开奖情况', '查询上一个工作日的数据', '统计过去七天的订单',
  '生成报告，以今天的日期命名文件', '整理2026-12-06.xlsx', '查询12月6日报表.xlsx',
  '查询今天上午9点的会议安排', '查询本周三的订单', '整理下周需要用的资料',
  '检查今天要写的材料', '分析昨日生成的文件', '查询昨天的订单.xlsx 并汇总',
]) {
  test(`keeps the goal without a structured range: ${goal}`, () => assert.deepEqual(inferScheduledDataRange(goal), { kind: 'none' }))
}

for (const goal of [
  '分析昨天或上周的销量', '统计昨天的数据，汇总上个月的订单',
  '查12月6日的开奖结果', '查2026年12月6日至8日的开奖结果',
  '查2026-02-29的数据', '查2026-12-08至2026-12-06的数据', '汇总过去0小时的日志',
]) {
  test(`asks for clarification rather than guessing: ${goal}`, () => assert.deepEqual(inferScheduledDataRange(goal), { kind: 'ambiguous' }))
}

test('range fields round-trip stored rules; clearing and validation are explicit', () => {
  for (const rule of [yesterday, fixed, { kind: 'rolling', hours: 48, basis: 'started' }] as const) {
    const fields = initialScheduledRangeFields(rule)
    assert.deepEqual(parseScheduledRangeFields(fields), { success: true, data: rule })
    assert.deepEqual(parseScheduledRangeFields({ ...fields, kind: '' }), { success: true, data: undefined })
  }
  assert.equal(parseScheduledRangeFields({ ...initialScheduledRangeFields(yesterday), periods: '' }).success, false)
  assert.equal(parseScheduledRangeFields({ ...initialScheduledRangeFields(fixed), through: '2026-12-05' }).success, false)
})
