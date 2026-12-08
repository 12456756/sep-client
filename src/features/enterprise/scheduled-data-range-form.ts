import { scheduledDataRangeSchema, type ScheduledDataRange } from '../../shared/scheduled-data-range'

type InferredRange = { kind: 'none' } | { kind: 'ambiguous' } | { kind: 'range'; range: ScheduledDataRange }

const calendar = {
  前一天: ['day', -1], 昨天: ['day', -1], 昨日: ['day', -1],
  当天: ['day', 0], 当日: ['day', 0], 今天: ['day', 0], 今日: ['day', 0],
  上周: ['week', -1], 上一周: ['week', -1], 本周: ['week', 0],
  上月: ['month', -1], 上个月: ['month', -1], 本月: ['month', 0], 这个月: ['month', 0],
} as const
const fullDate = String.raw`(?:[1-9]\d{3}-\d{2}-\d{2}|[1-9]\d{3}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号])`
const partialDate = String.raw`\d{1,2}\s*月\s*\d{1,2}\s*[日号]`
const dateJoin = String.raw`\s*(?:到|至|~|—)\s*`
const hours = /^(?:过去|最近|近)\s*(\d+)\s*(?:个\s*)?小时$/u
const dateExpressions = new RegExp([
  `${fullDate}(?:${dateJoin}(?:${fullDate}|${partialDate}|\\d{1,2}\\s*[日号]))?`,
  partialDate,
  String.raw`(?:过去|最近|近)\s*\d+\s*(?:个\s*)?小时`,
  String.raw`(?:过去|最近|近)\s*\d+\s*(?:天|日|周|个月)|最近一期|最新一期|上一个工作日`,
  ...Object.keys(calendar),
].join('|'), 'gu')
const dataAction = /(?:调研|调查|查询|查|分析|统计|汇总|整理|对比|比较|检查|核对|检索|查看|跟踪|监控|回顾|复盘)(?:一下)?\s*(?:从\s*)?$/u
const dataLabel = /(?:数据(?:日期|范围)|统计(?:日期|范围|区间))\s*[:=]\s*$/u
const dataSubject = /^\s*(?:内\s*)?(?:的\s*)?(?:(?:新增|所有|全部|实际|福彩|中国福利彩票|双色球|大乐透|福彩双色球|平台|业务|财务|运营|系统|服务|访问|错误|用户|客户)\s*(?:的\s*)?){0,3}(?:开奖|数据|销售|销量|营收|收入|订单|成交|交易|流水|库存|访问量|流量|日志|指标|业绩|告警|消息|新闻|投诉|工单|行情|报表数据)/u
const connector = /^\s*(?:和|与|及|或|到|至|、|~|—)\s*$/u
const dateQualifier = /^\s*(?:上午|下午|早上|晚上|凌晨|中午|星期[一二三四五六日天]|周[一二三四五六日天]|[一二三四五六日天](?=\s|的|$)|\d{1,2}\s*[:点时号日]|[Tt]\d|\.(?=\w)|至今|以前|之后|以来)/u
const fileDate = /^(?:的\s*)?(?:文件名|文件路径|文件夹|目录名|命名|后缀)|^[^\s/\\，。;]{0,48}\.[a-z\d]{1,8}(?=$|[\s，。;"'）)])/iu

function isoDate(text: string): string {
  const chinese = text.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]$/u)
  return chinese ? `${chinese[1]}-${chinese[2].padStart(2, '0')}-${chinese[3].padStart(2, '0')}` : text
}

/** Only promote clear data selectors; all other wording remains in the original goal. */
export function inferScheduledDataRange(goal: string): InferredRange {
  const text = goal.normalize('NFKC')
  const basis = /(?:按|以)(?:照)?(?:本轮)?(?:实际启动|实际开始准备|开始准备)时间(?:为准|计算数据(?:日期|范围))/u.test(text) ? 'started' : 'reference'
  const selected: Array<ScheduledDataRange | null> = []
  for (const clause of text.split(/[\n,。;!?]/u)) {
    const matches = Array.from(clause.matchAll(dateExpressions))
    for (let first = 0; first < matches.length;) {
      const start = first++
      let last = start
      const end = (i: number) => matches[i].index + matches[i][0].length
      while (last + 1 < matches.length && connector.test(clause.slice(end(last), matches[last + 1].index))) last++
      const before = clause.slice(0, matches[start].index)
      const after = clause.slice(end(last))
      const attached = dataLabel.test(before) || (dataSubject.test(after) && (dataAction.test(before) || !before.trim()))
      first = last + 1
      if (!attached || fileDate.test(after.trim()) || dateQualifier.test(after) || /(?:不|不要|无需|不用)(?:查询|查|统计|分析)\s*$/u.test(before)) continue
      if (last > start) { selected.push(null); continue }
      const phrase = matches[start][0]
      const relative = Object.hasOwn(calendar, phrase) ? calendar[phrase as keyof typeof calendar] : undefined
      const rolling = phrase.match(hours)
      const dates = phrase.split(new RegExp(dateJoin, 'u'))
      const candidate = relative ? { kind: 'calendar', unit: relative[0], offset: relative[1], basis }
        : rolling ? { kind: 'rolling', hours: Number(rolling[1]), basis }
          : /^\d/u.test(phrase) ? { kind: 'fixed', from: isoDate(dates[0]), through: isoDate(dates[1] ?? dates[0]) } : undefined
      // A clear but unsupported range (including "latest draw") stays as text.
      if (!candidate) continue
      const parsed = scheduledDataRangeSchema.safeParse(candidate)
      selected.push(parsed.success ? parsed.data : null)
    }
  }
  const [range] = selected
  if (selected.length === 0) return { kind: 'none' }
  if (!range || selected.some(value => JSON.stringify(value) !== JSON.stringify(range))) return { kind: 'ambiguous' }
  return { kind: 'range', range }
}

export function initialScheduledRangeFields(range?: ScheduledDataRange) {
  const kind: ScheduledDataRange['kind'] | '' = range?.kind ?? ''
  return {
    kind,
    from: range?.kind === 'fixed' ? range.from : '',
    through: range?.kind === 'fixed' ? range.through : '',
    basis: range && range.kind !== 'fixed' ? range.basis : 'reference' as const,
    unit: range?.kind === 'calendar' ? range.unit : 'day' as const,
    periods: range?.kind === 'calendar' ? String(-range.offset) : '1',
    hours: range?.kind === 'rolling' ? String(range.hours) : '24',
  }
}

export function parseScheduledRangeFields(fields: ReturnType<typeof initialScheduledRangeFields>) {
  const { kind, from, through, basis, unit, periods, hours } = fields
  return scheduledDataRangeSchema.optional().safeParse(kind === 'fixed' ? { kind, from, through }
    : kind === 'calendar' ? { kind, basis, unit, offset: periods === '' ? NaN : 0 - Number(periods) }
      : kind === 'rolling' ? { kind, basis, hours: Number(hours) } : undefined)
}
