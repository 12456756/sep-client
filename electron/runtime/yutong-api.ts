import { z } from 'zod'
import type { YutongCredentials } from '../../src/shared/connectors'
import { ConnectorInputError, type ConnectorToolAdapter } from '../domain/connectors'
import { probeMcpServer } from '../pi/sdk/pi-mcp-client'
import { YUTONG_HTTP_ENDPOINT } from '../pi/sdk/pi-mcp-config'

// The integration document specifies plain HTTP. The employee Key is visible to network observers.
export const YUTONG_ENDPOINT = YUTONG_HTTP_ENDPOINT
export function yutongServer() {
  return { name: 'yutong', transport: { type: 'streamable-http' as const, url: YUTONG_ENDPOINT }, enabledTools: ['queryDepartments'] }
}

const argumentsSchema = z.object({ keyword: z.string().optional() }).strict()
const departmentsData = z.object({
  count: z.number().int().nonnegative(),
  departments: z.array(z.object({
    department_id: z.number(), department_name: z.string(), parent_id: z.number().nullish(), head: z.number().nullish(),
  })),
})
const departmentsPayload = z.union([
  departmentsData.extend({ success: z.literal(true) }),
  z.object({ success: z.literal(true), data: departmentsData }).transform(({ success, data }) => ({ success, ...data })),
])
const envelope = z.object({
  isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
})
const failure = z.object({ success: z.literal(false), code: z.string().optional() })

export const queryDepartments: ConnectorToolAdapter = {
  description: '查询宇彤云 OS 当前员工所属租户的部门，可按部门名称关键词筛选。',
  inputSchema: { type: 'object', properties: { keyword: { type: 'string', description: '部门名称关键词，不传则查询全部部门' } }, additionalProperties: false },
  validate: input => argumentsSchema.safeParse(input).success,
  result(value) {
    const response = envelope.safeParse(value)
    const invalid = { isError: true, text: '宇彤云部门查询失败，请联系平台管理员。' }
    if (!response.success) return invalid
    const { isError, structuredContent, content } = response.data
    const payloads: unknown[] = []
    if (structuredContent !== undefined) payloads.push(structuredContent)
    for (const item of content ?? []) {
      if (item.type !== 'text' || !item.text) continue
      try { payloads.push(JSON.parse(item.text)) } catch { /* A text summary can accompany structuredContent. */ }
    }
    for (const payload of payloads) {
      const denied = failure.safeParse(payload)
      if (!denied.success) continue
      if (denied.data.code === 'FORBIDDEN') return { isError: true, text: '宇彤云 API Key 缺少数据读取权限，请联系管理员。' }
      if (denied.data.code === 'TENANT_REQUIRED') return { isError: true, text: '宇彤云员工尚未绑定租户，请联系管理员。' }
      return invalid
    }
    const result = departmentsPayload.safeParse(payloads[0])
    if (isError || !result.success || result.data.count !== result.data.departments.length) return invalid
    return { isError: false, text: JSON.stringify(result.data) }
  },
}

export function yutongHttpFailure(status: number, retryAfter?: string | null): ConnectorInputError {
  const seconds = retryAfter && /^\d{1,5}$/.test(retryAfter) ? Number(retryAfter) : undefined
  return new ConnectorInputError(status === 401 ? '宇彤云 API Key 无效或已吊销，请重新连接。'
    : status === 403 ? '宇彤云拒绝访问，请联系管理员检查员工权限。'
    : status === 429 ? `宇彤云请求过于频繁，请${seconds ? `在 ${seconds} 秒后` : '稍后'}重试。`
    : '宇彤云服务暂时不可用，请联系平台管理员。')
}

export function yutongMcpFetch(credentials: YutongCredentials, signal: AbortSignal, request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href !== YUTONG_ENDPOINT) throw new ConnectorInputError('宇彤云请求地址无效。')
    const source = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const combined = AbortSignal.any([signal, AbortSignal.timeout(60000), ...(source ? [source] : [])])
    combined.throwIfAborted()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
    headers.delete('Cookie'); headers.delete('Authorization'); headers.delete('Proxy-Authorization')
    headers.set('X-API-Key', credentials.apiKey)
    let response: Response
    try { response = await request(input, { ...init, headers, redirect: 'error', credentials: 'omit', signal: combined }) }
    catch { throw new ConnectorInputError('宇彤云 HTTP 请求失败，请检查网络后重试。') }
    if (!response.ok && response.status !== 401 && response.status !== 405) {
      await response.body?.cancel()
      throw yutongHttpFailure(response.status, response.headers.get('Retry-After'))
    }
    return response
  }
}

export async function verifyYutong(credentials: YutongCredentials, signal: AbortSignal, request: typeof fetch): Promise<void> {
  const authenticated = yutongMcpFetch(credentials, signal, request)
  await probeMcpServer(yutongServer(), '.', { name: 'yutong-open', fetch: async (input, init) => {
    const response = await authenticated(input, init)
    if (response.status === 401) { await response.body?.cancel(); throw yutongHttpFailure(401) }
    return response
  } }, signal)
}
