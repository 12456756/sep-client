import { z } from 'zod'
import { localDateTime } from './zoned-time'

const dayMs = 86_400_000
const date = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/).refine(value => {
  const timestamp = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value && value < '9999-01-01'
})
export const scheduledDataBasisSchema = z.enum(['reference', 'started'])
export const scheduledDataUnitSchema = z.enum(['day', 'week', 'month'])
export const scheduledDataRangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fixed'), from: date, through: date }).strict(),
  z.object({ kind: z.literal('calendar'), unit: scheduledDataUnitSchema, offset: z.number().int().min(-366).max(0), basis: scheduledDataBasisSchema }).strict(),
  z.object({ kind: z.literal('rolling'), hours: z.number().int().min(1).max(8760), basis: scheduledDataBasisSchema }).strict(),
]).refine(value => value.kind !== 'fixed' || value.from <= value.through, '结束日期不能早于开始日期。')
export type ScheduledDataRange = z.infer<typeof scheduledDataRangeSchema>

const instant = z.number().int().min(-8640000000000000).max(8640000000000000)
export const resolvedScheduledDataRangeSchema = z.object({ from: instant, until: instant }).strict()
  .refine(value => value.from < value.until, '无效的数据时间范围。')
export type ResolvedScheduledDataRange = z.infer<typeof resolvedScheduledDataRangeSchema>

/** Find the first local midnight or, across a forward jump, the first instant after it. */
function calendarBoundary(day: Date, offsetFormat: Intl.DateTimeFormat): number {
  const midnight = day.getTime()
  const offsetAt = (at: number) => {
    const name = offsetFormat.formatToParts(at).find(part => part.type === 'timeZoneName')?.value
    if (name === 'GMT') return 0
    const match = name?.match(/^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/)
    if (!match) throw new Error('Invalid timezone offset.')
    return (match[1] === '-' ? -1 : 1) * (+match[2] * 3600 + +match[3] * 60 + Number(match[4] ?? 0)) * 1000
  }
  let start = midnight - 2 * dayMs
  let offset = offsetAt(start)
  // Local dates can go backwards at an offset change. Search each constant-offset segment in order.
  const step = 3_600_000
  for (let sample = start + step; sample <= midnight + 2 * dayMs; sample += step) {
    const nextOffset = offsetAt(sample)
    let end = sample
    if (nextOffset !== offset) {
      let lo = sample - step
      while (end - lo > 1) {
        const mid = lo + Math.floor((end - lo) / 2)
        if (offsetAt(mid) === offset) lo = mid
        else end = mid
      }
    }
    const candidate = Math.max(start, midnight - offset)
    if (candidate < end) return candidate
    start = end
    offset = nextOffset
  }
  throw new Error('Cannot resolve local midnight.')
}

export function resolveScheduledDataRange(rule: ScheduledDataRange, timezone: string, referenceAt: number, startedAt: number): ResolvedScheduledDataRange {
  const at = rule.kind !== 'fixed' && rule.basis === 'started' ? startedAt : referenceAt
  if (rule.kind === 'rolling') return resolvedScheduledDataRangeSchema.parse({ from: at - rule.hours * 3_600_000, until: at })
  const offsetFormat = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' })
  const range = (from: Date, until: Date) => resolvedScheduledDataRangeSchema.parse({ from: calendarBoundary(from, offsetFormat), until: calendarBoundary(until, offsetFormat) })
  if (rule.kind === 'fixed') {
    const from = new Date(`${rule.from}T00:00:00Z`), through = new Date(`${rule.through}T00:00:00Z`)
    through.setUTCDate(through.getUTCDate() + 1)
    return range(from, through)
  }
  const from = new Date(`${localDateTime(at, timezone).split('T')[0]}T00:00:00Z`)
  if (rule.unit === 'month') from.setUTCMonth(from.getUTCMonth() + rule.offset, 1)
  else if (rule.unit === 'week') from.setUTCDate(from.getUTCDate() - (from.getUTCDay() + 6) % 7 + 7 * rule.offset)
  else from.setUTCDate(from.getUTCDate() + rule.offset)
  const until = new Date(from)
  if (rule.unit === 'month') until.setUTCMonth(until.getUTCMonth() + 1)
  else until.setUTCDate(until.getUTCDate() + (rule.unit === 'week' ? 7 : 1))
  return range(from, until)
}

export function describeScheduledDataRange(rule: ScheduledDataRange): string {
  if (rule.kind === 'fixed') return rule.from === rule.through ? rule.from : `${rule.from} 至 ${rule.through}（含）`
  const basis = rule.basis === 'started' ? '本轮开始准备' : '本轮日期基准'
  if (rule.kind === 'rolling') return `${basis}前 ${rule.hours} 小时`
  const unit = { day: '日', week: '周', month: '月' }[rule.unit]
  if (rule.offset === 0) return `${basis}所在自然${unit}`
  if (rule.offset === -1) return `${basis}的上一自然${unit}`
  return `${basis}往前第 ${-rule.offset} 个自然${unit}`
}
