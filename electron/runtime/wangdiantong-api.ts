import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { WangdiantongCredentials } from '../../src/shared/connectors'
import { ConnectorInputError } from '../domain/connectors'

export const WANGDIANTONG_ENDPOINT = 'https://wdt.wangdian.cn/openapi'
export const WANGDIANTONG_TEST_ENDPOINT = 'http://47.92.239.46/openapi'
const EPOCH = 1325347200
const envelopeSchema = z.looseObject({ status: z.number().int(), message: z.string().optional(), data: z.unknown().optional() })
export type WangdiantongResponse = z.infer<typeof envelopeSchema>
export class WangdiantongRequestError extends Error {
  constructor(message: string, readonly kind: 'uncertain' | 'rejected' | 'authorization') { super(message) }
}

function compact(value: unknown): string { return JSON.stringify(value) }
function query(parameters: Record<string, string | number>): string {
  return Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&')
}
export function wangdiantongSign(parameters: Record<string, string | number>, secret: string): string {
  const source = `${secret}${Object.entries(parameters).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}${value}`).join('')}${secret}`
  return createHash('md5').update(source, 'utf8').digest('hex')
}

export async function wangdiantongReference(path: string, request: typeof fetch = fetch, signal?: AbortSignal): Promise<string> {
  const url = path === 'catalog' ? 'https://open.wangdian.cn/qjb/open/apidoc'
    : /^[A-Za-z0-9_.-]{1,160}$/.test(path) ? 'https://open.wangdian.cn/qjb/open/apidoc/doc?path=' + encodeURIComponent(path) : undefined
  if (!url) throw new ConnectorInputError('path 必须是 catalog 或旗舰版接口名称。')
  const timeout = AbortSignal.timeout(20000)
  const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' })
  if (!response.ok) throw new ConnectorInputError('读取旺店通官方接口文档失败。')
  const html = await response.text()
  if (html.length > 2_000_000) throw new ConnectorInputError('旺店通官方接口文档超过大小限制。')
  const decode = (value: string) => value.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim()
  if (path === 'catalog') {
    const entries = new Map<string, string>()
    for (const [, method, title] of html.matchAll(/<a href="apidoc\/doc\?path=([A-Za-z0-9_.-]+)"[^>]*>[^<]*<\/a>\s*<\/td>\s*<td[^>]*>([^<]+)<\/td>/g)) {
      entries.set(method, decode(title))
    }
    if (!entries.size) throw new ConnectorInputError('旺店通官方接口目录格式已变化。')
    return JSON.stringify({ source: url, count: entries.size, methods: [...entries].map(([method, title]) => ({ method, title })) })
  }
  const start = html.search(/<div\b[^>]*\bid="content"[^>]*>/i)
  const end = html.indexOf('id="cygj"', start)
  if (start < 0) throw new ConnectorInputError('找不到该旗舰版接口的公开文档。')
  return html.slice(start, end < 0 ? undefined : end)
    .replace(/<pre\b(?![^>]*brush:json)[^>]*>[\s\S]*?<\/pre\s*>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<\/(p|div|tr|li|h[1-6])\s*>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[\t ]+/g, ' ').replace(/\n\s+/g, '\n').trim().slice(0, 60000)
}
export function wangdiantongRequestUrl(credentials: WangdiantongCredentials, method: string, body: string, pager?: { pageNo: number; pageSize: number; calcTotal: boolean }, now = Date.now(), endpoint = WANGDIANTONG_ENDPOINT): string {
  const [secret, salt] = credentials.appSecret.split(':')
  const parameters: Record<string, string | number> = { body, key: credentials.appKey, method, salt, sid: credentials.sid, timestamp: Math.floor(now / 1000) - EPOCH, v: '1.0' }
  if (pager) { parameters.page_no = pager.pageNo; parameters.page_size = pager.pageSize; parameters.calc_total = pager.calcTotal ? 1 : 0 }
  const { body: _body, ...urlParameters } = parameters
  return `${endpoint}?${query({ ...urlParameters, sign: wangdiantongSign(parameters, secret!) })}`
}

export async function wangdiantongCall(credentials: WangdiantongCredentials, method: string, payload: unknown, signal: AbortSignal, request: typeof fetch, pager?: { pageNo: number; pageSize: number; calcTotal: boolean }, endpoint = credentials.environment === 'test' ? WANGDIANTONG_TEST_ENDPOINT : WANGDIANTONG_ENDPOINT): Promise<z.infer<typeof envelopeSchema>> {
  if (!/^[A-Za-z0-9_.-]{1,160}$/.test(method)) throw new ConnectorInputError('旺店通接口名称格式无效。')
  if (signal.aborted) throw new ConnectorInputError('旺店通调用已停止。')
  const body = compact(payload)
  const url = wangdiantongRequestUrl(credentials, method, body, pager, Date.now(), endpoint)
  let response: Response
  try {
    response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) })
  } catch (error) {
    if (signal.aborted) throw new WangdiantongRequestError('旺店通请求已停止，未能确认结果。', 'uncertain')
    throw new WangdiantongRequestError(error instanceof Error && error.name === 'TimeoutError' ? '旺店通调用超时，未收到回执。' : '未收到旺店通回执，请检查网络和接口白名单。', 'uncertain')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 401) throw new WangdiantongRequestError('旺店通认证失败，请核对凭据。', 'authorization')
    throw new WangdiantongRequestError('旺店通未返回有效回执。', 'uncertain')
  }
  const parsed = envelopeSchema.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success) throw new WangdiantongRequestError('旺店通返回了无法识别的数据。', 'uncertain')
  if (parsed.data.status !== 0) {
    const message = parsed.data.message?.trim().toLowerCase()
    if (message === 'salt incorrect' || message === 'sign incorrect') throw new WangdiantongRequestError('旺店通签名验证失败，请核对凭据和客户端时间。', 'rejected')
    throw new WangdiantongRequestError(`旺店通返回业务失败（${parsed.data.status}），请核对官方接口说明、参数和应用授权。`, 'rejected')
  }
  return parsed.data
}

export async function verifyWangdiantong(credentials: WangdiantongCredentials, signal: AbortSignal, request: typeof fetch, endpoint = credentials.environment === 'test' ? WANGDIANTONG_TEST_ENDPOINT : WANGDIANTONG_ENDPOINT): Promise<void> {
  const end = new Date()
  const start = new Date(end.getTime() - 20 * 86400000)
  const format = (value: Date) => new Date(value.getTime() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
  await wangdiantongCall(credentials, 'setting.Warehouse.queryWarehouse', [{ start_time: format(start), end_time: format(end) }], signal, request, { pageNo: 0, pageSize: 1, calcTotal: false }, endpoint)
}
