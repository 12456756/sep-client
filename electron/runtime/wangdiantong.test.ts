import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskOwnerScope } from '../data/scope-path'
import { connectorWorkspaceOutput } from '../pi/sdk/pi-connector-tools'
import { WangdiantongWorkspace } from './wangdiantong-workspace'
import { collectWangdiantong, inventory, shipping, order, type WangdiantongInvoke } from './wangdiantong-query'
import { buildWangdiantongReport } from './wangdiantong-reports'

const credentials = { environment: 'test' as const, sid: 'fixture', appKey: 'fixture', appSecret: 'secret:salt' }
const owner: TaskOwnerScope = { enterpriseId: 'e', memberId: 'm' }
const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')

function fixture() {
  let stored: unknown
  const state = { response: { status: 0, data: { total_count: 0, details: [] } } as unknown, http: 200 }
  const calls: { method: string; body: unknown; url: URL }[] = []
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    calls.push({ method: url.searchParams.get('method')!, body: JSON.parse(String(init?.body)), url })
    return Response.json(state.response, { status: state.http })
  }
  const store = { read: async () => stored, write: async (_scope: TaskOwnerScope, value: unknown) => { stored = value } }
  const runtime = new WangdiantongWorkspace({ currentScope: () => owner, store, request })
  return { state, calls, runtime, store, request }
}

test('旗舰版连接验证、恢复、通用读写和断开沿同一连接器入口执行', async () => {
  const f = fixture()
  await f.runtime.connect(owner, credentials)
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  const probe = f.calls[0]!
  assert.equal(probe.method, 'setting.Warehouse.queryWarehouse')
  assert.equal(probe.url.searchParams.get('page_size'), '1')
  assert.match(JSON.stringify(probe.body), /start_time/)
  const restored = new WangdiantongWorkspace({ currentScope: () => owner, store: f.store, request: f.request })
  assert.equal((await restored.state(owner)).status, 'connected')
  const binding = await f.runtime.binding(owner)
  const command = binding?.commands?.[0]
  assert.ok(command)
  assert.doesNotMatch(JSON.stringify(await f.runtime.state(owner)), /appSecret|secret:salt/)
  f.state.response = { status: 0, data: { status: 0, message: 'CG001' } }
  const args = ['api', JSON.stringify({ method: 'purchase.PurchaseOrder.createOrder', body: [{ provider_no: 'P001' }] })]
  assert.equal((await command.execute(args, '.')).isError, false)
  assert.equal(f.calls.at(-1)?.method, 'purchase.PurchaseOrder.createOrder')
  // Methods outside the small aggregate query set also use the generic gateway.
  const arbitrary = ['api', JSON.stringify({ method: 'wms.GoodsBatch.createByApi', body: [{ batch_no: 'B001' }] })]
  assert.equal((await command.execute(arbitrary, '.')).isError, false)
  f.state.response = { status: 0 }
  assert.equal((await command.execute(args, '.')).executionUncertain, true)
  f.state.response = { status: 0, data: { status: 100, message: 'invalid supplier' } }
  const rejected = await command.execute(args, '.')
  assert.equal(rejected.isError, true)
  assert.equal(rejected.executionUncertain, undefined)
  f.state.http = 502
  assert.equal((await command.execute(args, '.')).executionUncertain, true)
  const read = ['api', JSON.stringify({ method: 'setting.Warehouse.queryWarehouse', body: [{}] })]
  assert.equal((await command.execute(read, '.')).executionUncertain, undefined)
  await f.runtime.disconnect(owner)
  await assert.rejects(command.execute(args, '.'), /不可用/)
  assert.equal((await f.runtime.state(owner)).status, 'disconnected')
})

test('旗舰版分页跨小时逐秒连续分窗并按 ERP ID 去重', async () => {
  const calls: { filter: unknown; page: number }[] = []
  const invoke: WangdiantongInvoke = async (_method, body, pager) => {
    calls.push({ filter: body, page: pager!.pageNo })
    const rows = calls.length === 1 ? [{ stockout_id: 1 }, { stockout_id: 2 }] : calls.length === 2 ? [{ stockout_id: 2 }] : [{ stockout_id: 3 }]
    return { status: 0, data: { total_count: calls.length < 3 ? 3 : 1, order: rows } }
  }
  const result = await collectWangdiantong(invoke, shipping, { start_time: '2026-12-14 00:00:00', end_time: '2026-12-14 02:00:00' }, 2, 10)
  assert.equal(result.complete, true)
  assert.deepEqual(result.rows.map(row => row.stockout_id), [1, 2, 3])
  assert.deepEqual(calls.map(call => call.page), [0, 1, 0])
  assert.deepEqual(calls[2]?.filter, [{ start_time: '2026-12-14 01:00:01', end_time: '2026-12-14 02:00:00' }])
})

test('旗舰版不完整分页、达到预算、无效日期均有明确结果', async () => {
  const shortPage: WangdiantongInvoke = async () => ({ status: 0, data: { total_count: 10, detail_list: [{ rec_id: 1 }] } })
  assert.equal((await collectWangdiantong(shortPage, inventory, {}, 100, 5)).complete, false)
  const fullPage: WangdiantongInvoke = async () => ({ status: 0, data: { total_count: 2, detail_list: [{ rec_id: 1 }] } })
  const limited = await collectWangdiantong(fullPage, inventory, {}, 1, 1)
  assert.equal(limited.complete, false)
  assert.equal(limited.pages, 1)
  await assert.rejects(collectWangdiantong(shortPage, inventory, { start_time: '2026-02-30 00:00:00', end_time: '2026-03-01 00:00:00' }, 100, 5), /有效/)
})

test('库存报表可生成并读取 Excel，履约预警按付款时间和未发状态计算', async () => {
  const inventoryCall: WangdiantongInvoke = async () => ({ status: 0, data: { total_count: 2, detail_list: [
    { rec_id: 1, spec_no: 'A', available_send_stock: '2', safe_stock: '3', safe_stock_upper: '10' },
    { rec_id: 2, spec_no: 'B', available_send_stock: '5', safe_stock: '3', safe_stock_upper: '10' },
  ] } })
  let bytes: Uint8Array | undefined
  const result = await buildWangdiantongReport(inventoryCall, { type: 'inventory-alert', filter: {}, maxPages: 5, filename: '库存预警' }, new AbortController().signal,
    { publish: async (filename, contents) => { assert.equal(filename, '库存预警.xlsx'); bytes = contents; return { path: filename, registered: true } } })
  assert.equal(result.status, 'ok')
  assert.equal(result.summary.alerts, 1)
  const workbook = new ExcelJS.Workbook()
  assert.ok(bytes)
  await workbook.xlsx.load(Uint8Array.from(bytes).buffer)
  assert.equal(workbook.getWorksheet('业务明细')?.rowCount, 2)
  const fulfilledCall: WangdiantongInvoke = async (method, body) => {
    assert.equal(method, order)
    assert.equal((body as Record<string, unknown>[])[0]?.time_type, 2)
    return { status: 0, data: { total_count: 3, order: [
      { trade_no: 'JY1', trade_status: 55, pay_time: '2026-12-10 00:00:00' },
      { trade_no: 'JY2', trade_status: 95, pay_time: '2026-12-10 00:00:00' },
      { trade_no: 'JY3', trade_status: 55, pay_time: '2026-12-14 08:00:00' },
    ] } }
  }
  const fulfillment = await buildWangdiantongReport(fulfilledCall, { type: 'fulfillment-alert', filter: { start_time: '2026-12-10 00:00:00', end_time: '2026-12-10 00:00:00' }, asOf: '2026-12-14 12:00:00', overdueHours: 48, maxPages: 2 }, new AbortController().signal)
  assert.equal(fulfillment.summary.overdue, 1)
})

test('计划 Excel 产出写入计划目录并防止覆盖已有成果', async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'wdt-output-'))
  const output = connectorWorkspaceOutput({ workspaceDir,
    toolPolicy: { preset: 'workspace-edit', workspaceDir, fileAccess: 'workspace', allowedTools: ['write'], unattended: true,
      allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled', approvalMode: 'auto-approve' },
    scheduledTools: {} as NonNullable<Parameters<typeof connectorWorkspaceOutput>[0]['scheduledTools']>,
    scheduledConnectorDeliverables: [{ id: 'daily', path: 'reports/daily.xlsx' }],
  })
  assert.ok(output?.publishPlanned)
  const bytes = new Uint8Array([1, 2, 3])
  assert.deepEqual(await output.publishPlanned('daily', bytes, new AbortController().signal), { path: 'reports/daily.xlsx', registered: true })
  assert.deepEqual(new Uint8Array(await readFile(join(workspaceDir, 'reports/daily.xlsx'))), bytes)
  await assert.rejects(output.publishPlanned('daily', bytes, new AbortController().signal), /EEXIST/)
  await assert.rejects(output.publishPlanned('other', bytes, new AbortController().signal), /交付物/)
})
