import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ConnectorRegistry } from './connector-registry'
import type { ConnectorRuntimePort } from '../domain/connectors'
import type { ConnectorId } from '../../src/shared/connectors'
import { CadgenWorkspaceRuntime } from './cadgen-workspace'

test('CAD connector replaces a legacy enablement only after checking the fixed upstream version', async () => {
  const scope = { enterpriseId: 'e', memberId: 'm' }
  const executable = process.execPath
  let record: unknown = { revision: '90ca85c4-419c-46f7-bb0d-2bcf9200ccda', connectedAt: 1 }
  let validated = false
  const runtime = new CadgenWorkspaceRuntime({ read: async () => record, write: async (_scope, value) => { record = value } },
    () => scope, async () => executable, async (config, _directory, version) => {
      assert.equal(version, '0.7.21')
      assert.equal(config.transport.type, 'stdio')
      assert.equal(config.transport.command, executable)
      assert.deepEqual(config.enabledTools, ['cad_show'])
      assert.deepEqual(config.transport.args?.slice(-4), ['--from', 'cadgen==0.7.21', 'cadgen', 'mcp'])
      if (!validated) throw new Error('Runtime unavailable')
    })
  assert.equal((await runtime.state(scope)).status, 'disconnected')
  assert.equal(await runtime.binding(scope), undefined)
  await assert.rejects(runtime.connect(scope), /无法启动 cadgen MCP 0.7.21/)
  assert.equal(await runtime.binding(scope), undefined)
  validated = true
  await runtime.connect(scope)
  const binding = await runtime.binding(scope)
  assert.equal((await runtime.state(scope)).status, 'connected')
  assert.deepEqual(binding?.servers, [])
  assert.equal(binding?.commands?.[0]?.id, 'cad-toolbox')
  await runtime.disconnect(scope)
  assert.equal(await runtime.binding(scope), undefined)
})

test('registry dispatches independent providers and refreshes a deterministic aggregate revision', async () => {
  const connected = new Set<ConnectorId>(['dingtalk'])
  const cancelled: string[] = []
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({ state: async () => ({ id, status: connected.has(id) ? 'connected' : 'disconnected' }), connect: async () => { connected.add(id) }, disconnect: async () => { connected.delete(id) }, cancel: () => { cancelled.push(id) }, binding: async () => connected.has(id) ? ({ revision: `${id}-1`, servers: [], fetch, commands: [{ id, name: id, instructions: { reference: '', schema: '', execute: '' }, reference: async () => '', schema: async () => ({ text: '', isError: false }), execute: async () => ({ text: '', isError: false }) }] }) : undefined })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'), wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'), qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'), github: async () => provider('github'), 'cad-toolbox': async () => provider('cad-toolbox') })
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const before = await registry.binding(owner)
  await (await registry.provider('feishu')).connect(owner)
  const both = await registry.binding(owner)
  assert.deepEqual(both?.commands?.map(command => command.id), ['dingtalk', 'feishu'])
  assert.notEqual(both?.revision, before?.revision)
  assert.equal((await registry.binding(owner))?.revision, both?.revision)
  await (await registry.provider('dingtalk')).disconnect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu'])
  await (await registry.provider('wecom')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'wecom'])
  await (await registry.provider('qqmail')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'qqmail', 'wecom'])
  await (await registry.provider('kdocs')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'kdocs', 'qqmail', 'wecom'])
  await (await registry.provider('github')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'github', 'kdocs', 'qqmail', 'wecom'])
  await (await registry.provider('mail-assistant')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['feishu', 'github', 'kdocs', 'mail-assistant', 'qqmail', 'wecom'])
  await (await registry.provider('mail-assistant')).disconnect(owner)
  assert.equal((await (await registry.provider('qqmail')).state(owner)).status, 'connected')
  await (await registry.provider('douyin')).connect(owner)
  assert.deepEqual((await registry.binding(owner))?.commands?.map(command => command.id), ['douyin', 'feishu', 'github', 'kdocs', 'qqmail', 'wecom'])
  registry.cancel(); assert.deepEqual(cancelled.sort(), ['cad-toolbox', 'dingtalk', 'douyin', 'feishu', 'github', 'kdocs', 'mail-assistant', 'qqmail', 'tmeet', 'wecom'])
})

test('an unavailable provider does not hide another provider binding and can retry loading', async () => {
  let loads = 0
  const runtime: ConnectorRuntimePort = { state: async () => ({ id: 'dingtalk', status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel: () => {}, binding: async () => ({ revision: 'legacy', servers: [], fetch }) }
  const registry = new ConnectorRegistry({ dingtalk: async () => runtime, feishu: async () => { loads++; throw new Error('missing runtime') }, wecom: async () => { throw new Error('missing WeCom runtime') }, douyin: async () => { throw new Error('missing Douyin runtime') }, tmeet: async () => { throw new Error('missing Tencent Meeting runtime') }, qqmail: async () => { throw new Error('missing QQ Mail runtime') }, 'mail-assistant': async () => runtime, kdocs: async () => { throw new Error('missing Kdocs runtime') }, github: async () => { throw new Error('missing GitHub runtime') }, 'cad-toolbox': async () => { throw new Error('missing CAD runtime') } })
  const scope = { enterpriseId: 'e', memberId: 'm' }
  assert.ok(await registry.binding(scope)); assert.ok(await registry.binding(scope)); assert.equal(loads, 2)
})

test('aggregate MCP fetch routes credentials only to the provider owning that endpoint', async () => {
  const routed: string[] = []
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({ state: async () => ({ id, status: 'connected' }), connect: async () => {}, disconnect: async () => {}, cancel: () => {},
    binding: async () => ({ revision: id, servers: [{ name: id, transport: { type: 'streamable-http', url: `https://${id}.example/mcp` }, enabledTools: [] }], fetch: async () => { routed.push(id); return new Response('ok') } }),
  })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'), wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'), qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'), github: async () => provider('github'), 'cad-toolbox': async () => provider('cad-toolbox') })
  const binding = await registry.binding({ enterpriseId: 'e', memberId: 'm' })
  assert.ok(binding)
  await binding.fetch('https://feishu.example/mcp')
  await binding.fetch(new Request('https://dingtalk.example/mcp'))
  await binding.fetch('https://github.example/mcp')
  await assert.rejects(binding.fetch('https://foreign.example/mcp'))
  assert.deepEqual(routed, ['feishu', 'dingtalk', 'github'])
})
