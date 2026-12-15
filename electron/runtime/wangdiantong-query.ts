import { z } from 'zod'
import { ConnectorInputError } from '../domain/connectors'
import type { WangdiantongResponse } from './wangdiantong-api'

export const inventory = 'wms.StockSpec.search2'
export const shipping = 'wms.stockout.Sales.queryWithDetail'
export const purchase = 'purchase.PurchaseOrder.queryWithDetail'
export const stockin = 'wms.stockin.Purchase.queryWithDetail'
export const order = 'sales.TradeQuery.queryWithDetail'
const querySpecs = new Map([
  [inventory, { days: 30, rows: 'detail_list', id: 'rec_id' }],
  [shipping, { days: 1 / 24, rows: 'order', id: 'stockout_id', fallback: 'order_no' }],
  [order, { days: 1 / 24, rows: 'order', id: 'trade_id', fallback: 'trade_no' }],
  [purchase, { days: 30, rows: 'order', id: 'purchase_id', fallback: 'purchase_no' }],
  [stockin, { days: 30, rows: 'order', id: 'stockin_id', fallback: 'order_no' }],
])
const basicReads = new Set([
  'setting.Warehouse.queryWarehouse', 'setting.Shop.queryShop', 'setting.Logistics.queryLogistics',
  'setting.PurchaseProvider.queryDetail', 'goods.Goods.queryWithSpec', 'wms.StockSpec.stockDetailSearch',
  'aftersales.refund.Refund.search', 'wms.stocktransfer.Manage.queryWithDetail',
])
export const isWangdiantongRead = (method: string): boolean => querySpecs.has(method) || basicReads.has(method)
const rowSchema = z.record(z.string(), z.unknown())
const pageSchema = z.array(rowSchema)
type Row = z.infer<typeof rowSchema>
export type WangdiantongInvoke = (method: string, body: unknown, pager?: { pageNo: number; pageSize: number; calcTotal: boolean }) => Promise<WangdiantongResponse>

export function parseWangdiantongTime(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return NaN
  const ms = Date.parse(value.replace(' ', 'T') + '+08:00')
  return Number.isFinite(ms) && formatDate(ms) === value ? ms : NaN
}
const formatDate = (ms: number): string => new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')

export async function collectWangdiantong(invoke: WangdiantongInvoke, method: string, filter: Row, pageSize: number, maxPages: number): Promise<{ rows: Row[]; complete: boolean; pages: number }> {
  const spec = querySpecs.get(method)
  if (!spec) throw new ConnectorInputError('该接口请通过 api 的单页参数读取，不支持自动汇集。')
  const timed = filter.start_time !== undefined || filter.end_time !== undefined
  const start = parseWangdiantongTime(filter.start_time), end = parseWangdiantongTime(filter.end_time)
  if (timed && (!Number.isFinite(start) || !Number.isFinite(end) || end < start)) {
    throw new ConnectorInputError('请提供有效的北京时间 start_time 和 end_time（YYYY-MM-DD HH:mm:ss）。')
  }
  const span = spec.days * 86400000
  const unique = new Map<string, Row>()
  let pages = 0
  for (let from = timed ? start : 0; from <= (timed ? end : 0);) {
    const to = timed ? Math.min(end, from + span) : 0
    const params = timed ? { ...filter, start_time: formatDate(from), end_time: formatDate(to) } : filter
    for (let pageNo = 0;; pageNo++) {
      if (pages === maxPages) return { rows: [...unique.values()], complete: false, pages }
      const response = await invoke(method, [params], { pageNo, pageSize, calcTotal: true })
      pages++
      const data = rowSchema.safeParse(response.data)
      const batch = pageSchema.safeParse(data.data?.[spec.rows])
      if (!batch.success) throw new Error('旺店通分页数据格式异常，未生成完整结果。')
      for (const row of batch.data) {
        const value = row[spec.id] ?? (spec.fallback ? row[spec.fallback] : undefined)
        const rowKey = typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value)) ? String(value) : JSON.stringify(row)
        unique.set(rowKey, row)
      }
      const total = data.data?.total_count
      const totalCount = typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : undefined
      const consumed = pageNo * pageSize + batch.data.length
      if (totalCount !== undefined && totalCount > consumed && batch.data.length < pageSize) {
        return { rows: [...unique.values()], complete: false, pages }
      }
      if (!batch.data.length || (totalCount !== undefined ? consumed >= totalCount : batch.data.length < pageSize)) break
    }
    if (to === (timed ? end : 0)) break
    // The documented bounds are inclusive and timestamps have second precision.
    from = to + 1000
  }
  return { rows: [...unique.values()], complete: true, pages }
}
