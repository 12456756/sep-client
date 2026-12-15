import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { WANGDIANTONG_NAME, WANGDIANTONG_CREDENTIALS_INVALID, wangdiantongCredentialsSchema, type ConnectorCredentials, type ConnectorState } from '../../src/shared/connectors'
import type { ConnectorStore } from '../data/connector-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { WriteChain } from '../data/write-chain'
import { ConnectorInputError, type ConnectorBinding, type ConnectorCommandBinding, type LocalConnectorAuthorization, type ConnectorRuntimePort } from '../domain/connectors'
import { connectorStorageMessage, ConnectorStorageError } from '../errors/connector-storage-error'
import { wangdiantongCall, verifyWangdiantong, WangdiantongRequestError, wangdiantongReference } from './wangdiantong-api'
import { collectWangdiantong, isWangdiantongRead, type WangdiantongInvoke } from './wangdiantong-query'
import { buildWangdiantongReport, reportTypes } from './wangdiantong-reports'

const id = 'wangdiantong' as const
const name = WANGDIANTONG_NAME
const key = (scope: TaskOwnerScope): string => JSON.stringify([scope.enterpriseId, scope.memberId])
const recordSchema = z.object({ revision: z.uuid(), connectedAt: z.number(), credentials: wangdiantongCredentialsSchema })
const filterSchema = z.record(z.string(), z.unknown())
const pageLimit = z.number().int().min(1).max(1000)
const pageSize = z.number().int().min(1).max(1000)
export const wangdiantongApiSchema = z.strictObject({ method: z.string().regex(/^[A-Za-z0-9_.-]{1,160}$/), body: z.json(),
  pager: z.strictObject({ pageNo: z.number().int().nonnegative(), pageSize, calcTotal: z.boolean().default(true) }).optional() })
const collectSchema = z.strictObject({ method: wangdiantongApiSchema.shape.method, filter: filterSchema, pageSize: pageSize.default(100), maxPages: pageLimit.default(100) })
const reportSchema = z.strictObject({ type: z.enum(reportTypes), filter: filterSchema.default({}),
  receiptWindow: z.strictObject({ start_time: z.string(), end_time: z.string() }).optional(),
  asOf: z.string().optional(), overdueHours: z.number().positive().optional(),
  filename: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,63}$/u).optional(), deliverableId: z.string().min(1).max(128).optional(), maxPages: pageLimit.default(100) })
const instructions = {
  reference: '旺店通旗舰版 OpenAPI：path=catalog 查看完整接口表，path=接口名称 查看官方文档，path=workflow 查看调用约定。',
  schema: '查看 api、collect、report 的参数，path=api。',
  execute: '调用旺店通旗舰版 OpenAPI。args=["api"（任意官方接口）|"collect"（已适配查询）|"report"（内置报表）, JSON 字符串]。',
}
const workflow = [
  '使用 reference(path="catalog") 获取完整旗舰版接口目录；使用 reference(path="接口名称") 获取字段、请求示例及响应说明。仅使用旗舰版接口，不混用企业版或奇门接口。',
  'api 示例：args=["api", "{\\"method\\":\\"setting.Warehouse.queryWarehouse\\",\\"body\\":[{}],\\"pager\\":{\\"pageNo\\":0,\\"pageSize\\":100}}"]。非分页接口不传 pager。',
  'collect 支持 wms.StockSpec.search2、sales.TradeQuery.queryWithDetail、wms.stockout.Sales.queryWithDetail、purchase.PurchaseOrder.queryWithDetail、wms.stockin.Purchase.queryWithDetail。用官方查询字段，时间为北京时间。',
  'report 支持库存预警 inventory-alert、发货日报 shipping-daily、采购进度 purchase-progress、限付款窗口的履约预警 fulfillment-alert（可传 overdueHours，默认 48）。对话使用 filename（不含扩展名），定时任务使用计划中的 Excel deliverableId。两项均省略时返回汇总和明细预览。partial 表示数据不完整。',
  '仓库查询按官方请求传 start_time、end_time。按 ERP 单号查销售出库用 src_order_no；按出库单分别保留拆单及运单。',
  '采购创建 purchase.PurchaseOrder.createOrder、采购入库 wms.stockin.Purchase.upload、调拨创建 wms.stocktransfer.Edit.createOrder、客服备注修改 sales.TradeEdit.modifyRemark、物流同步回传 sales.LogisticsSync.update 均通过 api。按各接口的官方字段操作，支持外部编号时为同一次提交保留稳定编号。',
  '写入前核对单号及要求；调用结果未知时，先通过官方查询按业务单号核对，不要自动重试。status=0 只表示外层调用成功，还需要核对 data 中的操作状态和单据号。',
].join('\n')

function jsonInput(args: string[]): unknown {
  if (args.length !== 2) throw new ConnectorInputError('旺店通工具需要操作名和 JSON 参数各一项。')
  try { return JSON.parse(args[1]) } catch { throw new ConnectorInputError('旺店通操作参数不是有效 JSON。') }
}
function argument<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new ConnectorInputError('旺店通操作参数不符合 schema。')
  return parsed.data
}
function readOnly(args: string[]): boolean {
  try {
    const input = jsonInput(args)
    if (args[0] === 'report') return reportSchema.safeParse(input).success
    if (args[0] === 'collect') return collectSchema.safeParse(input).success
    return args[0] === 'api' && isWangdiantongRead(wangdiantongApiSchema.parse(input).method)
  } catch { return false }
}

export class WangdiantongWorkspace implements ConnectorRuntimePort {
  private readonly attempts = new Map<string, AbortController>()
  private readonly leases = new Map<string, AbortController>()
  private readonly versions = new Map<string, string | null>()
  private readonly writes = new WriteChain()
  private epoch = 0
  constructor(private readonly options: { store: Pick<ConnectorStore, 'read' | 'write'>; currentScope(): TaskOwnerScope | null; request?: typeof fetch; endpoint?: string }) {}
  private current(scope: TaskOwnerScope): boolean { const owner = this.options.currentScope(); return !!owner && key(owner) === key(scope) }
  private async read(scope: TaskOwnerScope) { const value = await this.options.store.read(scope); return value == null ? undefined : recordSchema.parse(value) }
  private invalidate(slot: string, revision: string | null): void {
    this.leases.get(slot)?.abort()
    this.leases.delete(slot)
    this.versions.set(slot, revision)
  }
  private async record(scope: TaskOwnerScope) {
    const slot = key(scope), epoch = this.epoch
    if (!this.current(scope) || this.attempts.has(slot)) return
    const record = await this.read(scope)
    if (record && epoch === this.epoch && this.current(scope) && !this.attempts.has(slot)) return record
  }
  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const slot = key(scope)
    if (!this.current(scope)) return { id, status: 'disconnected' }
    if (this.attempts.has(slot)) return { id, status: 'authorizing', phase: 'authorization', notice: '正在验证旺店通连接。' }
    try {
      const record = await this.record(scope)
      if (!record) return { id, status: 'disconnected' }
      if (this.authorizationInvalid(scope, record.revision)) return { id, status: 'error', canDisconnect: true, error: '旺店通连接已失效，请重新连接。' }
      return { id, status: 'connected', coverage: 'workspace', connectedAt: record.connectedAt, accountLabel: record.credentials.sid,
        notice: record.credentials.environment === 'test' ? '当前连接到测试环境。' : undefined }
    } catch (error) { return { id, status: 'error', error: connectorStorageMessage(error, '本地旺店通连接数据异常，请重新连接。') } }
  }
  async connect(scope: TaskOwnerScope, credentials?: ConnectorCredentials): Promise<void> {
    const parsed = wangdiantongCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw new ConnectorInputError(WANGDIANTONG_CREDENTIALS_INVALID)
    if (!this.current(scope)) throw new ConnectorInputError('登录身份已变化，请重新连接旺店通。')
    const slot = key(scope), epoch = this.epoch
    if (this.attempts.has(slot)) throw new ConnectorInputError('正在验证旺店通，请稍候。')
    const controller = new AbortController()
    this.attempts.set(slot, controller)
    const valid = () => !controller.signal.aborted && epoch === this.epoch && this.current(scope) && this.attempts.get(slot) === controller
    const check = () => { if (!valid()) throw new ConnectorInputError('旺店通连接已取消。') }
    try {
      await this.writes.run(slot, async () => {
        check()
        const previous = await this.read(scope).catch(error => {
          if (error instanceof z.ZodError || (error instanceof ConnectorStorageError && ['decrypt', 'envelope', 'payload'].includes(error.reason))) return undefined
          throw error
        })
        check()
        await verifyWangdiantong(parsed.data, controller.signal, this.options.request ?? fetch, this.options.endpoint)
        check()
        const revision = randomUUID()
        await this.options.store.write(scope, { revision, connectedAt: Date.now(), credentials: parsed.data })
        if (!valid()) { await this.options.store.write(scope, previous ?? null); check() }
        this.invalidate(slot, revision)
      })
    } catch (error) {
      if (!valid()) check()
      if (error instanceof WangdiantongRequestError) throw new ConnectorInputError(error.message.replace(/（-?\d+）/, ''))
      if (error instanceof ConnectorInputError) throw error
      throw new ConnectorInputError(connectorStorageMessage(error, '旺店通连接未完成，请检查连接配置和安全存储。'))
    } finally { if (this.attempts.get(slot) === controller) this.attempts.delete(slot) }
  }
  async disconnect(scope: TaskOwnerScope): Promise<void> {
    const slot = key(scope)
    this.attempts.get(slot)?.abort()
    this.attempts.delete(slot)
    this.invalidate(slot, null)
    await this.writes.run(slot, () => this.options.store.write(scope, null))
  }
  cancel(): void {
    this.epoch++
    for (const controller of this.attempts.values()) controller.abort()
    for (const controller of this.leases.values()) controller.abort()
    this.attempts.clear()
    this.leases.clear()
  }
  authorizationInvalid(scope: TaskOwnerScope, revision: string): boolean {
    const slot = key(scope)
    return this.versions.has(slot) && this.versions.get(slot) !== revision
  }
  async localAuthorization(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined> {
    const record = await this.record(scope).catch(() => undefined)
    if (!record || this.authorizationInvalid(scope, record.revision)) return
    return { revision: record.revision, account: JSON.stringify([record.credentials.environment, record.credentials.sid]), command: { id, name, instructions } }
  }
  async binding(scope: TaskOwnerScope, preparation?: AbortSignal): Promise<ConnectorBinding | undefined> {
    const slot = key(scope), epoch = this.epoch
    const record = await this.record(scope)
    if (!record || preparation?.aborted || this.authorizationInvalid(scope, record.revision)) return
    let lease = this.leases.get(slot)
    if (!lease) { lease = new AbortController(); this.leases.set(slot, lease) }
    const lifetime = lease.signal
    const valid = () => !lifetime.aborted && epoch === this.epoch && this.current(scope) && !this.authorizationInvalid(scope, record.revision) && !this.attempts.has(slot)
    const execute: ConnectorCommandBinding['execute'] = async (args, _workspace, signal, _scheduled, output) => {
      if (!valid() || signal?.aborted) throw new ConnectorInputError('旺店通连接不可用或调用已停止。')
      const input = jsonInput(args)
      const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      const read = readOnly(args)
      const invoke: WangdiantongInvoke = async (method, body, pager) => {
        if (!valid() || active.aborted) throw new ConnectorInputError('旺店通连接不可用或调用已停止。')
        const result = await wangdiantongCall(record.credentials, method, body, active, this.options.request ?? fetch, pager, this.options.endpoint)
        if (!valid() || active.aborted) throw new WangdiantongRequestError('调用已停止，未能确认旺店通结果。', 'uncertain')
        return result
      }
      try {
        if (args[0] === 'api') {
          const action = argument(wangdiantongApiSchema, input)
          const result = await invoke(action.method, action.body, action.pager)
          const nested = filterSchema.safeParse(result.data).data
          const isError = !read && typeof nested?.status === 'number' && nested.status !== 0
          if (!read && (result.data === null || result.data === undefined)) {
            return { text: '旺店通接收了请求，但没有返回业务回执。请先核对单据，不要重复提交。', isError: true, executionUncertain: true }
          }
          return { text: JSON.stringify(result), isError }
        }
        if (args[0] === 'collect') {
          const action = argument(collectSchema, input)
          const result = await collectWangdiantong(invoke, action.method, action.filter, action.pageSize, action.maxPages)
          return { text: JSON.stringify({ status: result.complete ? 'ok' : 'partial', ...result }), isError: !result.complete }
        }
        if (args[0] === 'report') {
          const result = await buildWangdiantongReport(invoke, argument(reportSchema, input), active, output)
          return { text: JSON.stringify(result), isError: result.status !== 'ok' || ('registered' in result && !result.registered) }
        }
        throw new ConnectorInputError('请使用 api、collect 或 report。')
      } catch (error) {
        if (!(error instanceof WangdiantongRequestError)) throw error
        if (error.kind === 'authorization' && valid()) this.invalidate(slot, null)
        const uncertain = !read && error.kind === 'uncertain'
        return { text: uncertain ? `${error.message} 请先查询对应单据，不要重复提交。` : error.message, isError: true, ...(uncertain ? { executionUncertain: true } : {}) }
      }
    }
    return { revision: record.revision, servers: [], fetch: async () => { throw new ConnectorInputError('旺店通使用本地 API 工具。') },
      commands: [{ id, name, instructions, execute, optionalWorkspaceOutput: true,
        isScheduledReadOnly: readOnly, evaluateCommand: args => readOnly(args) ? { kind: 'read' } : undefined,
        reference: async (path, signal) => {
          if (!valid() || signal?.aborted) throw new ConnectorInputError('旺店通连接不可用或调用已停止。')
          return path === 'workflow' ? workflow : wangdiantongReference(path, this.options.request ?? fetch, signal ? AbortSignal.any([lifetime, signal]) : lifetime)
        },
        schema: async path => {
          if (path !== 'api') throw new ConnectorInputError('path 必须是 api。')
          return { text: JSON.stringify({ api: z.toJSONSchema(wangdiantongApiSchema), collect: z.toJSONSchema(collectSchema), report: z.toJSONSchema(reportSchema) }), isError: false }
        },
      }] }
  }
}
