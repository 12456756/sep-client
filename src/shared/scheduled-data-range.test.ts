import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { resolveScheduledDataRange, scheduledDataRangeSchema, type ScheduledDataRange } from './scheduled-data-range'

const previousDay = { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } as const
const resolve = (rule: ScheduledDataRange, zone: string, reference: string, started = reference) => {
  const range = resolveScheduledDataRange(rule, zone, Date.parse(reference), Date.parse(started))
  return [new Date(range.from).toISOString(), new Date(range.until).toISOString()]
}
const iso = (...times: string[]) => times.map(at => new Date(at).toISOString())

test('the previous local day follows the plan or rerun submission, not the queued start', () => {
  const zone = 'Asia/Shanghai', started = '2026-12-08T00:01:00+08:00'
  assert.deepEqual(resolve(previousDay, zone, '2026-12-06T09:00:00+08:00', started), ['2026-12-04T16:00:00.000Z', '2026-12-05T16:00:00.000Z'])
  assert.deepEqual(resolve(previousDay, zone, '2026-12-07T23:59:00+08:00', started), ['2026-12-05T16:00:00.000Z', '2026-12-06T16:00:00.000Z'])
  assert.deepEqual(resolve({ ...previousDay, basis: 'started' }, zone, '2026-12-07T23:59:00+08:00', started), ['2026-12-06T16:00:00.000Z', '2026-12-07T16:00:00.000Z'])
})

test('fixed dates include the last local day regardless of the run dates', () => {
  const range = { kind: 'fixed', from: '2026-12-05', through: '2026-12-06' } as const
  assert.deepEqual(resolve(range, 'Asia/Shanghai', '2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z'), ['2026-12-04T16:00:00.000Z', '2026-12-06T16:00:00.000Z'])
  assert.equal(scheduledDataRangeSchema.safeParse({ ...range, from: '2026-02-30' }).success, false)
  assert.equal(scheduledDataRangeSchema.safeParse({ ...range, through: '2026-12-04' }).success, false)
  assert.equal(scheduledDataRangeSchema.safeParse({ kind: 'rolling', hours: 0, basis: 'reference' }).success, false)
})

test('week starts on Monday and month offset crosses the year boundary', () => {
  const at = '2027-01-04T00:01:00+08:00'
  assert.deepEqual(resolve({ ...previousDay, unit: 'week' }, 'Asia/Shanghai', at), ['2026-12-27T16:00:00.000Z', '2027-01-03T16:00:00.000Z'])
  assert.deepEqual(resolve({ ...previousDay, unit: 'month' }, 'Asia/Shanghai', at), ['2026-11-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z'])
})

test('day and month ranges stay correct at leap-day and month-end boundaries', () => {
  assert.deepEqual(resolve(previousDay, 'Asia/Shanghai', '2024-03-01T00:05:00+08:00'), iso('2024-02-29T00:00:00+08:00', '2024-03-01T00:00:00+08:00'))
  assert.deepEqual(resolve({ ...previousDay, offset: 0 }, 'Asia/Shanghai', '2024-02-29T23:59:00+08:00'), iso('2024-02-29T00:00:00+08:00', '2024-03-01T00:00:00+08:00'))
  const month = { ...previousDay, unit: 'month', offset: 0 } as const
  assert.deepEqual(resolve(month, 'Asia/Shanghai', '2026-01-31T23:59:00+08:00'), iso('2026-01-01T00:00:00+08:00', '2026-02-01T00:00:00+08:00'))
  assert.deepEqual(resolve(month, 'Asia/Shanghai', '2026-12-31T23:59:00+08:00'), iso('2026-12-01T00:00:00+08:00', '2027-01-01T00:00:00+08:00'))
})

test('Sunday belongs to the ending week while Monday starts the next Monday-based week', () => {
  const current = { kind: 'calendar', unit: 'week', offset: 0, basis: 'reference' } as const
  const previous = { ...current, offset: -1 } as const
  const sunday = '2026-12-06T12:00:00+08:00', monday = '2026-12-07T12:00:00+08:00'
  const endingWeek = iso('2026-11-30T00:00:00+08:00', '2026-12-07T00:00:00+08:00')
  assert.deepEqual(resolve(current, 'Asia/Shanghai', sunday), endingWeek)
  assert.deepEqual(resolve(previous, 'Asia/Shanghai', sunday), iso('2026-11-23T00:00:00+08:00', '2026-11-30T00:00:00+08:00'))
  assert.deepEqual(resolve(current, 'Asia/Shanghai', monday), iso('2026-12-07T00:00:00+08:00', '2026-12-14T00:00:00+08:00'))
  assert.deepEqual(resolve(previous, 'Asia/Shanghai', monday), endingWeek)
})

test('started basis uses the preparation instant and rolling ranges preserve exact hours', () => {
  const rule = { kind: 'rolling', hours: 48, basis: 'started' } as const
  assert.deepEqual(resolve(rule, 'Asia/Shanghai', '2026-12-07T23:59:00+08:00', '2026-12-08T00:01:00+08:00'),
    iso('2026-12-06T00:01:00+08:00', '2026-12-08T00:01:00+08:00'))
  assert.deepEqual(resolve({ kind: 'rolling', hours: 1, basis: 'reference' }, 'UTC', '2026-12-31T23:59:59Z'),
    ['2026-12-31T22:59:59.000Z', '2026-12-31T23:59:59.000Z'])
})

test('calendar time spans 23 or 25 hours across DST, but rolling time spans exactly 24', () => {
  const zone = 'America/New_York'
  assert.deepEqual(resolve(previousDay, zone, '2026-03-09T04:00:00Z'), ['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'])
  assert.deepEqual(resolve(previousDay, zone, '2026-11-02T05:00:00Z'), ['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'])
  assert.deepEqual(resolve({ kind: 'rolling', hours: 24, basis: 'reference' }, zone, '2026-03-09T04:00:00Z'), ['2026-03-08T04:00:00.000Z', '2026-03-09T04:00:00.000Z'])
})

test('a midnight gap starts at the first valid instant; a skipped whole day is not relabeled', () => {
  assert.deepEqual(resolve({ kind: 'fixed', from: '2018-11-04', through: '2018-11-04' }, 'America/Sao_Paulo', '2026-12-07T00:00:00Z'),
    ['2018-11-04T03:00:00.000Z', '2018-11-05T02:00:00.000Z'])
  assert.throws(() => resolve({ kind: 'fixed', from: '2011-12-30', through: '2011-12-30' }, 'Pacific/Apia', '2026-12-07T00:00:00Z'))
})

test('range validation rejects positive calendar offsets and values beyond supported limits', () => {
  for (const value of [
    { kind: 'calendar', unit: 'day', offset: 1, basis: 'reference' },
    { kind: 'calendar', unit: 'day', offset: -367, basis: 'reference' },
    { kind: 'rolling', hours: 8761, basis: 'reference' },
    { kind: 'rolling', hours: 1.5, basis: 'reference' },
    { kind: 'fixed', from: '2026-01-01', through: '2026-01-01T00:00:00' },
  ]) assert.equal(scheduledDataRangeSchema.safeParse(value).success, false, JSON.stringify(value))
})
