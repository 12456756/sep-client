import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectorIdSchema, type ConnectorId, yutongCredentialsSchema } from '../../src/shared/connectors'
import { ConnectorStore } from '../data/connector-store'
import { ScopePath, type TaskOwnerScope } from '../data/scope-path'
import { createMcpRuntime } from '../pi/sdk/pi-mcp-client'
import { parseMcpServers } from '../pi/sdk/pi-mcp-config'
import { ConnectorService } from '../service/connector-service'
import { ConnectorRegistry } from './connector-registry'
import type { ConnectorRuntimePort } from '../domain/connectors'
import { queryDepartments, YUTONG_ENDPOINT, yutongMcpFetch } from './yutong-api'
import { YutongWorkspaceRuntime } from './yutong-workspace'

const owner = { enterpriseId: 'e', memberId: 'm' }
const credentials = { apiKey: 'ytos_fixture_only' }
const data = { success: true, count: 1, departments: [{ department_id: 1, department_name: '缝制', parent_id: null, head: 9 }] }
const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

function fixture() {
  const state = { scope: owner as TaskOwnerScope | null, status: 0, missing: false, server: 'yutong-open', result: text(data) as unknown, sse: false }
  const calls: { method?: string; params?: unknown; id?: number; result?: unknown }[] = []
  let stored: unknown
  const store = { read: async () => stored, write: async (_: TaskOwnerScope, value: unknown) => { stored = value } }
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), YUTONG_ENDPOINT)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('X-API-Key'), credentials.apiKey)
    assert.equal(headers.has('Cookie') || headers.has('Authorization'), false)
    assert.equal(init?.redirect, 'error'); assert.equal(init?.credentials, 'omit')
    if (state.status) return new Response(credentials.apiKey, { status: state.status, headers: { 'Retry-After': '17' } })
    if (init?.method !== 'POST') return new Response(null, { status: 405 })
    const rpc = JSON.parse(String(init.body))
    calls.push(rpc)
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: rpc.id, result })
    if (rpc.method === 'initialize') return Response.json(reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: state.server, version: '0.2.0' } }))
    if (rpc.method === 'tools/list') {
      const names = state.missing ? ['other'] : ['queryDepartments', 'other']
      return Response.json(reply({ tools: names.map(name => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })) }))
    }
    if (rpc.method === 'tools/call') {
      if (!state.sse) return Response.json(reply(state.result))
      const ping = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })
      return new Response(`data: ${ping}\n\ndata: ${JSON.stringify(reply(state.result))}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response(null, { status: 202 })
  }
  const currentScope = () => state.scope
  const runtime = new YutongWorkspaceRuntime({ currentScope, store, request })
  const other = async () => { throw new Error('not installed') }
  const factories = {} as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>
  for (const id of connectorIdSchema.options) factories[id] = id === 'yutong' ? async () => runtime : other
  const registry = new ConnectorRegistry(factories)
  const service = new ConnectorService({ currentScope }, async () => registry)
  return { state, request, runtime, registry, service, calls, store }
}

test('Yutong uses scoped interactive approval, not scheduled discovery, and passes SSE ping to the SDK', async t => {
  const f = fixture()
  let warmed = false
  f.registry.warmCatalog = () => { warmed = true }
  await assert.rejects(f.service.connect('yutong'))
  await f.service.connectYutong(credentials)
  assert.equal(warmed, false)
  assert.deepEqual((await f.registry.scheduledCatalog(owner, '.')).catalog.connectors, [])
  assert.deepEqual(f.calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list'])
  const binding = await f.registry.binding(owner)
  assert.ok(binding)
  assert.doesNotMatch(JSON.stringify([binding, await f.runtime.state(owner)]), /ytos_|apiKey/)
  const bridge = await createMcpRuntime(binding.servers, '.', new Map([['yutong', binding]]))
  t.after(() => bridge.dispose())
  assert.deepEqual(bridge.tools.map(tool => tool.name), ['mcp__yutong__queryDepartments'])
  const tool = bridge.tools[0]!
  assert.equal(bridge.permissions.get(tool.name), 'confirm-each')
  for (const input of [{ keyword: 42 }, { tenant_id: 3 }]) assert.equal((await tool.execute('bad', input, undefined)).details.notExecuted, true)
  f.state.sse = true
  f.state.result = text({ success: true, data: { count: data.count, departments: data.departments } })
  const all = await tool.execute('all', {}, undefined)
  assert.equal(all.details.isError, false)
  assert.deepEqual(JSON.parse(all.content[0]!.text), data)
  f.state.result = { content: [], structuredContent: { ...data, extra: credentials.apiKey } }
  const filtered = await tool.execute('filter', { keyword: '缝制' }, undefined)
  assert.deepEqual(JSON.parse(filtered.content[0]!.text), data)
  // SDK handles the server's ping independently of the tools/call response.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(f.calls.some(call => call.id === 99 && call.result))
  assert.deepEqual(f.calls.filter(call => call.method === 'tools/call').map(call => call.params), [
    { name: 'queryDepartments', arguments: {} }, { name: 'queryDepartments', arguments: { keyword: '缝制' } },
  ])
  f.state.sse = false
  for (const [code, message] of [['TENANT_REQUIRED', /租户/], ['FORBIDDEN', /读取权限/], ['QUERY_DEPARTMENTS_FAILED', /查询失败/]] as const) {
    f.state.result = text({ success: false, code, message: credentials.apiKey })
    const result = await tool.execute('failure', {}, undefined)
    assert.equal(result.details.isError, true)
    assert.match(result.content[0]!.text, message)
    assert.doesNotMatch(JSON.stringify(result), /ytos_/)
  }
  f.state.result = text({ ...data, count: 2 })
  assert.equal((await tool.execute('malformed', {}, undefined)).details.isError, true)
})

test('Yutong validates and normalizes nested department responses', () => {
  const departments = Array.from({ length: 159 }, (_, index) => ({
    department_id: index + 1, department_name: `部门${index + 1}`, parent_id: null, head: null,
  }))
  const payload = { success: true, data: { count: departments.length, departments } }
  for (const envelope of [text(payload), { structuredContent: payload }]) {
    const result = queryDepartments.result(envelope)
    assert.equal(result.isError, false)
    assert.deepEqual(JSON.parse(result.text), { success: true, count: departments.length, departments })
  }
  const empty = { count: 0, departments: [] }
  assert.deepEqual(queryDepartments.result(text({ success: true, data: empty })), {
    isError: false, text: JSON.stringify({ success: true, ...empty }),
  })
  for (const envelope of [
    text({ ...payload, data: { ...payload.data, count: 1 } }),
    text({ ...payload, data: { count: 1, departments: [{ ...departments[0], department_id: '1' }] } }),
    { ...text(payload), isError: true },
  ]) assert.equal(queryDepartments.result(envelope).isError, true)
})

test('Yutong only permits its exact public HTTP endpoint through the built-in connector binding', async () => {
  assert.equal(YUTONG_ENDPOINT, 'http://dev.yuutong.cloud/ai/mcp/open')
  const f = fixture()
  await f.runtime.connect(owner, credentials)
  const binding = (await f.registry.binding(owner))!
  const server = binding.servers[0]!
  const requests = f.calls.length
  assert.throws(() => parseMcpServers([server]), /Invalid MCP configuration/)
  await assert.rejects(createMcpRuntime([server], '.'), /Invalid MCP configuration/)
  await assert.rejects(createMcpRuntime([server], '.', new Map([['yutong', binding.fetch]])), /Invalid MCP configuration/)
  const trusted = new Map([['yutong', binding]])
  for (const denied of [
    { ...server, name: 'other' },
    { ...server, autoApproveTools: ['queryDepartments'] },
    { ...server, enabledTools: ['differentTool'] },
    ...['http://other.invalid/ai/mcp/open', `${YUTONG_ENDPOINT}/`, `${YUTONG_ENDPOINT}?x`, `${YUTONG_ENDPOINT}#x`]
      .map(url => ({ ...server, transport: { ...server.transport, url } })),
  ]) await assert.rejects(createMcpRuntime([denied], '.', trusted), /Invalid MCP configuration/)
  assert.equal(f.calls.length, requests)
})

test('Yutong rejects credential overrides, other destinations, incomplete discovery and HTTP failures before saving', async () => {
  const f = fixture()
  for (const value of [{ ...credentials, url: YUTONG_ENDPOINT }, { apiKey: 'bad' }, { apiKey: credentials.apiKey + '\r\nHeader: x' }]) {
    assert.equal(yutongCredentialsSchema.safeParse(value).success, false)
  }
  const authenticated = yutongMcpFetch(credentials, new AbortController().signal, f.request)
  for (const url of ['https://dev.yuutong.cloud/ai/mcp/open', YUTONG_ENDPOINT.replace('/open', ''), 'https://other.invalid/', `${YUTONG_ENDPOINT}?x`]) {
    await assert.rejects(authenticated(url), /地址无效/)
  }
  await authenticated(YUTONG_ENDPOINT, { headers: { Authorization: 'other', Cookie: 'other' } })
  f.state.server = 'unexpected'
  await assert.rejects(f.runtime.connect(owner, credentials))
  f.state.server = 'yutong-open'; f.state.missing = true
  await assert.rejects(f.runtime.connect(owner, credentials))
  f.state.missing = false
  for (const [status, message] of [[401, /吊销/], [429, /17 秒/], [302, /服务暂时不可用/]] as const) {
    f.state.status = status
    await assert.rejects(f.runtime.connect(owner, credentials), message)
  }
  assert.equal(await f.store.read(), undefined)
})

test('Yutong invalidates stale leases on replacement, sign-out, disconnect and 401, but not 429', async () => {
  const f = fixture()
  await f.runtime.connect(owner, credentials)
  const old = (await f.runtime.binding(owner))!
  await f.runtime.connect(owner, credentials)
  await assert.rejects(old.fetch(YUTONG_ENDPOINT))
  const current = (await f.runtime.binding(owner))!
  f.state.scope = { ...owner, memberId: 'other' }
  await assert.rejects(current.fetch(YUTONG_ENDPOINT))
  f.runtime.cancel(); f.state.scope = owner
  await assert.rejects(current.fetch(YUTONG_ENDPOINT))
  const active = (await f.runtime.binding(owner))!
  f.state.status = 429
  await assert.rejects(active.fetch(YUTONG_ENDPOINT), /17 秒/)
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  f.state.status = 401
  await assert.rejects(active.fetch(YUTONG_ENDPOINT), /吊销/)
  assert.equal(await f.runtime.binding(owner), undefined)
  f.state.status = 0
  await f.runtime.connect(owner, credentials)
  const last = (await f.runtime.binding(owner))!
  await f.runtime.disconnect(owner)
  await assert.rejects(last.fetch(YUTONG_ENDPOINT))
  assert.equal(await f.store.read(), null)
})

test('Yutong uses the encrypted connector store partitioned by enterprise and member', async () => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'yutong-'))
  const store = new ConnectorStore(root, { available: () => true, encrypt: s => Buffer.from(s).toString('base64'), decrypt: s => Buffer.from(s, 'base64').toString() }, 'yutong')
  const runtime = new YutongWorkspaceRuntime({ currentScope: () => owner, request: fixture().request, store })
  await runtime.connect(owner, credentials)
  assert.doesNotMatch(await readFile(join(new ScopePath(root).ownerRoot(owner), 'connectors/yutong.json'), 'utf8'), /ytos_/)
  assert.equal(await store.read({ ...owner, enterpriseId: 'other' }), undefined)
  assert.equal(await store.read({ ...owner, memberId: 'other' }), undefined)
  assert.equal((await runtime.state(owner)).status, 'connected')
})
