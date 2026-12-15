import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { wangdiantongRequestUrl, wangdiantongSign, wangdiantongCall, wangdiantongReference, WangdiantongRequestError } from './wangdiantong-api'
import type { WangdiantongCredentials } from '../../src/shared/connectors'
import { wangdiantongApiSchema } from './wangdiantong-workspace'

const credentials: WangdiantongCredentials = { environment: 'test', sid: 'fixture-sid', appKey: 'fixture-key', appSecret: 'fixture-secret:fixture-salt' }

test('旺店通签名包含 body 但 URL 不重复 body', () => {
  const body = '["fixture-order","",1.2,0,false]'
  const parameters = { body, key: 'fixture-key', method: 'wms.stockout.Sales.weighingExt', salt: 'fixture-salt', sid: 'fixture-sid', timestamp: 232623153, v: '1.0' }
  assert.equal(wangdiantongSign(parameters, 'fixture-secret'), '57d438e4832e0e6cf7692179a4cf86af')
  const url = wangdiantongRequestUrl(credentials, parameters.method, body, undefined, (1325347200 + 232623153) * 1000)
  assert.doesNotMatch(url, /[?&]body=/)
  assert.match(url, /sign=57d438e4832e0e6cf7692179a4cf86af/)
})

test('旺店通请求区分业务拒绝、HTTP不确定和取消', async () => {
  const signal = new AbortController().signal
  const rejected = async () => wangdiantongCall(credentials, 'setting.Warehouse.queryWarehouse', [{}], signal, async () => new Response(JSON.stringify({ status: 100, message: 'invalid' }), { status: 200 }))
  await assert.rejects(rejected, (error: unknown) => error instanceof WangdiantongRequestError && error.kind === 'rejected')
  const uncertain = async () => wangdiantongCall(credentials, 'setting.Warehouse.queryWarehouse', [{}], signal, async () => new Response('', { status: 502 }))
  await assert.rejects(uncertain, (error: unknown) => error instanceof WangdiantongRequestError && error.kind === 'uncertain')
  const controller = new AbortController(); controller.abort()
  await assert.rejects(wangdiantongCall(credentials, 'setting.Warehouse.queryWarehouse', [{}], controller.signal, fetch), /已停止/)
})

test('旗舰版目录和接口详情从官方文档入口加载', async () => {
  const request = async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/qjb/open/apidoc')) return new Response('<table><tr><td><a href="apidoc/doc?path=goods.Goods.queryWithSpec">goods.Goods.queryWithSpec</a></td><td>货品档案查询</td></tr></table>')
    return new Response('<div id="content"><p>setting.Warehouse.queryWarehouse 仓库查询</p><pre class="brush:json;toolbar:false">[{}]</pre></div><div id="cygj">导航</div>')
  }
  const catalog = JSON.parse(await wangdiantongReference('catalog', request as typeof fetch)) as { count: number; methods: { method: string }[] }
  assert.equal(catalog.count, 1)
  assert.equal(catalog.methods[0]?.method, 'goods.Goods.queryWithSpec')
  const detail = await wangdiantongReference('setting.Warehouse.queryWarehouse', request as typeof fetch)
  assert.match(detail, /仓库查询/)
  assert.match(detail, /\[\{\}\]/)
  assert.doesNotMatch(detail, /导航/)
})

test('旗舰版通用接口允许任意 JSON 请求体', async () => {
  for (const body of [{ spec_no: 'SKU-01' }, ['a', 'b'], 'serial-01', 0, null]) {
    assert.equal(wangdiantongApiSchema.safeParse({ method: 'goods.Goods.queryWithSpec', body }).success, true)
  }
  let sentBody = ''
  await wangdiantongCall(credentials, 'goods.Goods.queryWithSpec', { spec_no: 'SKU-01', page_size: 50 }, new AbortController().signal,
    async (_input, init) => { sentBody = String(init?.body); return new Response(JSON.stringify({ status: 0, data: {} }), { status: 200 }) })
  assert.equal(sentBody, '{"spec_no":"SKU-01","page_size":50}')
})
