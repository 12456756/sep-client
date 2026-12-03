import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { logger } from '../common/logger'
import { wechatBotToken as botToken, wechatChannelVersion as channelVersion, wechatContextToken as contextToken, wechatCursor as cursor,
  wechatIlinkCredentials as binding, wechatLocalId as clientMessageId, wechatMessageId as messageId,
  wechatPeerId as peerId, wechatMediaReference, wechatReplyContext, wechatText as text, type WechatMediaReference, type WechatReplyContext } from '../domain/wechat-inbox'
import { downloadWechatMedia, inspectWechatMedia, prepareWechatUpload, uploadWechatMedia, type WechatMediaFile } from './wechat-ilink-media'

const ORIGIN = 'https://ilinkai.weixin.qq.com'
const MAX_RESPONSE_BYTES = 512 * 1024
const MAX_POLL_MS = 60_000
const MIN_POLL_MS = 5_000
const log = logger.child('wechat-ilink')

const apiStatus = z.object({ ret: z.number().int().optional(), errcode: z.number().int().optional() })
const updates = apiStatus.extend({
  msgs: z.array(z.unknown()).max(200).default([]),
  get_updates_buf: cursor.optional(),
  longpolling_timeout_ms: z.number().int().positive().optional(),
})
const sent = apiStatus.extend({ message_id: messageId.optional() })
const directItem = z.object({
  ref_msg: z.never().optional(),
  voice_item: z.never().optional(),
  tool_call_start_item: z.never().optional(),
  tool_call_result_item: z.never().optional(),
})
const inbound = z.object({
  message_id: messageId,
  message_type: z.literal(1),
  message_state: z.union([z.literal(0), z.literal(2)]).optional(),
  delete_time_ms: z.literal(0).optional(),
  group_id: z.literal('').optional(),
  from_user_id: peerId,
  to_user_id: peerId.optional(),
  context_token: contextToken,
  item_list: z.tuple([z.discriminatedUnion('type', [directItem.extend({
    type: z.literal(1),
    text_item: z.object({ text }).strict(),
    image_item: z.never().optional(), file_item: z.never().optional(), video_item: z.never().optional(),
  }), directItem.extend({
    type: z.literal(2),
    text_item: z.never().optional(), file_item: z.never().optional(), video_item: z.never().optional(),
    image_item: z.object({ media: z.unknown().optional(), aeskey: z.unknown().optional() }),
  }), directItem.extend({
    type: z.literal(4),
    text_item: z.never().optional(), image_item: z.never().optional(), video_item: z.never().optional(),
    file_item: z.object({ media: z.unknown().optional(), file_name: z.unknown().optional(), len: z.unknown().optional(), md5: z.unknown().optional() }),
  }), directItem.extend({
    type: z.literal(5),
    text_item: z.never().optional(), image_item: z.never().optional(), file_item: z.never().optional(),
    video_item: z.object({ media: z.unknown().optional(), video_md5: z.unknown().optional() }),
  })])]),
})
const cdnReference = z.object({ encrypt_query_param: z.unknown().optional(), full_url: z.unknown().optional(), aes_key: z.unknown().optional() })
const uploadTicket = apiStatus.extend({ upload_full_url: z.string().min(1).max(8192).optional(), upload_param: z.string().min(1).max(8192).optional() })

function mediaReference(item: Exclude<z.infer<typeof inbound>['item_list'][0], { type: 1 }>): WechatMediaReference | undefined {
  const raw = cdnReference.safeParse(item.type === 2 ? item.image_item.media : item.type === 4 ? item.file_item.media : item.video_item.media)
  if (!raw.success) return undefined
  const hex = item.type === 2 ? item.image_item.aeskey : undefined
  const len = item.type === 4 ? item.file_item.len : undefined
  const md5 = item.type === 4 ? item.file_item.md5 : item.type === 5 ? item.video_item.video_md5 : undefined
  const result = wechatMediaReference.safeParse({ kind: item.type === 2 ? 'image' : item.type === 4 ? 'file' : 'video',
    key: typeof hex === 'string' && /^[a-f0-9]{32}$/i.test(hex) ? Buffer.from(hex, 'hex').toString('base64') : raw.data.aes_key,
    fullUrl: raw.data.full_url || undefined, param: raw.data.encrypt_query_param || undefined,
    name: item.type === 4 ? item.file_item.file_name || undefined : undefined,
    rawSize: typeof len === 'string' && /^\d{1,15}$/.test(len) ? Number(len) : undefined,
    md5: typeof md5 === 'string' && md5 ? md5.toLowerCase() : undefined,
  })
  return result.success ? result.data : undefined
}

export type WechatIlinkBinding = z.input<typeof binding>
export type WechatIlinkErrorCode = 'invalid_input' | 'aborted' | 'timeout' | 'network' | 'http'
  | 'response_invalid' | 'response_too_large' | 'rebind_required' | 'upstream_rejected'

export class WechatIlinkError extends Error {
  constructor(readonly code: WechatIlinkErrorCode, readonly httpStatus?: number) {
    super(`WeChat iLink: ${code}`)
    this.name = 'WechatIlinkError'
  }
}

export type WechatIlinkMessage =
  | { readonly id: string; readonly text: string }
  | { readonly id: string; readonly kind: 'unsupported_image' }
  | { readonly id: string; readonly kind: 'invalid_media' | 'media' }

export interface WechatIlinkUpdates {
  cursor: string
  messages: readonly WechatIlinkMessage[]
  nextPollMs?: number
}

function validate<T>(schema: z.ZodType<T>, raw: unknown, code: WechatIlinkErrorCode): T {
  const result = schema.safeParse(raw)
  if (!result.success) throw new WechatIlinkError(code)
  return result.data
}

function checkStatus(raw: unknown): void {
  const { ret, errcode } = validate(apiStatus, raw, 'response_invalid')
  if (ret === -14 || errcode === -14) throw new WechatIlinkError('rebind_required')
  if ((ret ?? 0) !== 0 || (errcode ?? 0) !== 0) throw new WechatIlinkError('upstream_rejected')
}

function pollMs(ms: number): number {
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, ms))
}

function appHeaders(version: string): Record<string, string> {
  const parts = validate(channelVersion, version, 'invalid_input').split('.').map(Number)
  if (parts.some(part => part > 255)) throw new WechatIlinkError('invalid_input')
  return { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String((parts[0] << 16) | (parts[1] << 8) | parts[2]) }
}

function jsonHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64') }
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new WechatIlinkError('response_invalid')
  let size = 0
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new WechatIlinkError('response_too_large')
      chunks.push(next.value)
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)),
      (key: string, value: unknown, context?: { source?: string }): unknown => {
        if (key !== 'message_id' || typeof value !== 'number') return value
        // Never use rounded IDs for deduplication on engines without the reviver source.
        return context?.source ?? (Number.isSafeInteger(value) ? String(value) : undefined)
      }) as unknown
  } catch {
    throw new WechatIlinkError('response_invalid')
  }
}

async function requestJson(request: typeof fetch, url: string | URL, init: RequestInit, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const control = AbortSignal.any([signal, timeout])
  try {
    control.throwIfAborted()
    const response = await request(url, { ...init, signal: control, redirect: 'error', credentials: 'omit' })
    control.throwIfAborted()
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {})
      throw response.status === 401 ? new WechatIlinkError('rebind_required') : new WechatIlinkError('http', response.status)
    }
    const result = await readJson(response)
    control.throwIfAborted()
    return result
  } catch (err) {
    if (signal.aborted) throw new WechatIlinkError('aborted')
    if (timeout.aborted) throw new WechatIlinkError('timeout')
    if (err instanceof WechatIlinkError) throw err
    throw new WechatIlinkError('network')
  }
}

/** Transport for a single authorized peer. The caller owns scheduling, persistence and lifecycle. */
export class WechatIlink {
  readonly #binding: WechatIlinkBinding
  readonly #appHeaders: Record<string, string>
  readonly #contexts = new WeakMap<WechatIlinkMessage, string>()
  readonly #media = new WeakMap<WechatIlinkMessage, WechatMediaReference>()

  constructor(config: WechatIlinkBinding, private readonly request: typeof fetch = fetch) {
    this.#binding = validate(binding, config, 'invalid_input')
    this.#appHeaders = appHeaders(this.#binding.channelVersion)
  }

  async getUpdates(previousCursor: string, signal: AbortSignal, timeoutMs = 35_000): Promise<WechatIlinkUpdates> {
    const current = validate(cursor, previousCursor, 'invalid_input')
    if (!Number.isSafeInteger(timeoutMs)) throw new WechatIlinkError('invalid_input')
    const raw = await this.post('getupdates', { get_updates_buf: current }, signal, pollMs(timeoutMs))
    checkStatus(raw)
    const page = validate(updates, raw, 'response_invalid')
    if (page.ret === undefined && page.errcode === undefined && page.get_updates_buf === undefined) {
      throw new WechatIlinkError('response_invalid')
    }
    const messages: WechatIlinkMessage[] = []
    const seen = new Set<string>()
    for (const item of page.msgs) {
      const parsed = inbound.safeParse(item)
      if (!parsed.success) continue
      const data = parsed.data
      if (data.from_user_id !== this.#binding.senderId ||
          (data.to_user_id !== undefined && data.to_user_id !== this.#binding.botId) || seen.has(data.message_id)) continue
      seen.add(data.message_id)
      const content = data.item_list[0]
      const media = content.type === 1 ? undefined : mediaReference(content)
      const message: WechatIlinkMessage = Object.freeze(content.type === 1
        ? { id: data.message_id, text: content.text_item.text }
        : { id: data.message_id, kind: media ? 'media' : content.type === 2 ? 'unsupported_image' : 'invalid_media' })
      this.#contexts.set(message, data.context_token)
      if (media) this.#media.set(message, media)
      messages.push(message)
    }
    return { cursor: page.get_updates_buf ?? current, messages,
      nextPollMs: page.longpolling_timeout_ms === undefined ? undefined : pollMs(page.longpolling_timeout_ms) }
  }

  async reply(message: WechatIlinkMessage, body: string, clientId: string, signal: AbortSignal): Promise<string | undefined> {
    return this.replyFromJournal(this.replyContext(message), body, clientId, signal)
  }

  /** Main-process only. The returned secret belongs in the encrypted inbox, never in a task. */
  replyContext(message: WechatIlinkMessage): WechatReplyContext {
    const token = this.#contexts.get(message)
    if (!token) throw new WechatIlinkError('invalid_input')
    return { id: message.id, token, botId: this.#binding.botId, senderId: this.#binding.senderId }
  }

  /** For a context recovered from the trusted, scoped inbox. Never expose this path over IPC. */
  async replyFromJournal(saved: WechatReplyContext, body: string, clientId: string, signal: AbortSignal): Promise<string | undefined> {
    return this.sendItem(saved, { type: 1, text_item: { text: validate(text, body, 'invalid_input') } }, clientId, signal)
  }

  mediaReference(message: WechatIlinkMessage): WechatMediaReference | undefined { return this.#media.get(message) }

  downloadMedia(ref: WechatMediaReference, signal: AbortSignal): Promise<WechatMediaFile> {
    return downloadWechatMedia(this.request, validate(wechatMediaReference, ref, 'invalid_input'), signal)
  }

  async sendMedia(saved: WechatReplyContext, input: WechatMediaFile, clientId: string, signal: AbortSignal): Promise<void> {
    this.validateContext(saved)
    validate(clientMessageId, clientId, 'invalid_input')
    const file = inspectWechatMedia(input.kind, input.bytes, input.name)
    const prepared = prepareWechatUpload(file, this.#binding.senderId)
    const raw = await this.post('getuploadurl', prepared.request, signal, 15_000)
    checkStatus(raw)
    const ticket = validate(uploadTicket, raw, 'response_invalid')
    const item = await uploadWechatMedia(this.request, prepared, file, { fullUrl: ticket.upload_full_url, param: ticket.upload_param }, signal)
    await this.sendItem(saved, item, clientId, signal)
  }

  private validateContext(saved: WechatReplyContext): WechatReplyContext {
    const context = validate(wechatReplyContext, saved, 'invalid_input')
    if (context.botId !== this.#binding.botId || context.senderId !== this.#binding.senderId) throw new WechatIlinkError('invalid_input')
    return context
  }

  private async sendItem(saved: WechatReplyContext, item: object, clientId: string, signal: AbortSignal): Promise<string | undefined> {
    const context = this.validateContext(saved)
    const safeId = validate(clientMessageId, clientId, 'invalid_input')
    const raw = await this.post('sendmessage', { msg: {
      from_user_id: '', to_user_id: this.#binding.senderId, client_id: safeId, message_type: 2,
      message_state: 2, context_token: context.token, item_list: [item],
    } }, signal, 15_000)
    checkStatus(raw)
    const ack = validate(sent, raw, 'response_invalid')
    if (ack.ret !== 0 && ack.message_id === undefined) throw new WechatIlinkError('response_invalid')
    log.info('WeChat send request accepted', { itemType: 'type' in item && typeof item.type === 'number' ? item.type : undefined,
      serverMessageIdReturned: ack.message_id !== undefined })
    return ack.message_id
  }

  private async post(endpoint: 'getupdates' | 'sendmessage' | 'getuploadurl', data: object, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
    return requestJson(this.request, `${ORIGIN}/ilink/bot/${endpoint}`, {
      method: 'POST', headers: { ...jsonHeaders(), ...this.#appHeaders, Authorization: `Bearer ${this.#binding.botToken}` },
      body: JSON.stringify({ ...data, base_info: { channel_version: this.#binding.channelVersion, bot_agent: 'CSEP' } }),
    }, signal, timeoutMs)
  }
}

const qrResponse = apiStatus.extend({ qrcode: z.string().min(1).max(4096), qrcode_img_content: z.string().min(1).max(2048) })
const qrStatus = apiStatus.extend({ status: z.string().min(1).max(64) })
const qrConfirmed = qrStatus.extend({ bot_token: botToken, ilink_bot_id: peerId, ilink_user_id: peerId, baseurl: z.string().max(512) })
type ScanState = { state: 'waiting' | 'scanned' | 'need_pin' | 'expired' | 'unsupported_region' | 'already_bound' }
  | { state: 'confirmed'; credentials: Omit<WechatIlinkBinding, 'senderId'>; scannedPeer: string }

function displayLink(payload: string, allowVendorLink = false): string | undefined {
  try {
    const url = new URL(payload)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined
    if (allowVendorLink && !['weixin.qq.com', 'ilinkai.weixin.qq.com'].includes(url.hostname) && !url.hostname.endsWith('.weixin.qq.com')) return undefined
    return url.href
  } catch { return undefined }
}

/** Short-lived, main-process-only self-binding. A successful scan does not grant sender access. */
export class WechatIlinkScan {
  #ticket: string
  #payload: string
  #pending = false
  #needPin = false
  readonly #controller = new AbortController()
  readonly #expiry = AbortSignal.timeout(5 * 60_000)

  private constructor(qr: z.infer<typeof qrResponse>, private readonly version: string, private readonly request: typeof fetch) {
    this.#ticket = qr.qrcode
    this.#payload = qr.qrcode_img_content
  }

  static async begin(version: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<WechatIlinkScan> {
    const raw = await requestJson(request, `${ORIGIN}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: 'POST', headers: { ...appHeaders(version), ...jsonHeaders() }, body: JSON.stringify({ local_token_list: [] }),
    }, signal, 15_000)
    checkStatus(raw)
    return new WechatIlinkScan(validate(qrResponse, raw, 'response_invalid'), version, request)
  }

  display(): { qrPayload: string; backupUrl?: string } | null {
    if (this.#expiry.aborted) this.close()
    return this.#payload ? { qrPayload: this.#payload, backupUrl: displayLink(this.#payload, true) } : null
  }

  close(): void {
    this.#controller.abort()
    this.#ticket = ''; this.#payload = ''
  }

  async poll(signal: AbortSignal, pin?: string): Promise<ScanState> {
    if (this.#expiry.aborted) { this.close(); return { state: 'expired' } }
    if (!this.#ticket || this.#pending || (this.#needPin ? !pin || !/^\d{1,12}$/.test(pin) : pin !== undefined)) {
      throw new WechatIlinkError('invalid_input')
    }
    const control = AbortSignal.any([signal, this.#controller.signal, this.#expiry])
    this.#pending = true
    try {
      const url = new URL(`${ORIGIN}/ilink/bot/get_qrcode_status`)
      url.searchParams.set('qrcode', this.#ticket)
      if (pin) url.searchParams.set('verify_code', pin)
      const raw = await requestJson(this.request, url, { method: 'GET', headers: { ...appHeaders(this.version), 'Cache-Control': 'no-store' } }, control, 35_000)
      checkStatus(raw)
      const { status } = validate(qrStatus, raw, 'response_invalid')
      if (status.includes('need_verifycode')) { this.#needPin = true; return { state: 'need_pin' } }
      if (status === 'wait') return { state: this.#needPin ? 'need_pin' : 'waiting' }
      if (status === 'scaned') { this.#needPin = false; return { state: 'scanned' } }
      this.close()
      if (status === 'expired' || status === 'verify_code_blocked') return { state: 'expired' }
      if (status === 'scaned_but_redirect') return { state: 'unsupported_region' }
      if (status === 'binded_redirect') return { state: 'already_bound' }
      if (status !== 'confirmed') throw new WechatIlinkError('response_invalid')
      const confirmed = validate(qrConfirmed, raw, 'response_invalid')
      if (displayLink(confirmed.baseurl) !== `${ORIGIN}/`) return { state: 'unsupported_region' }
      return { state: 'confirmed', credentials: { botId: confirmed.ilink_bot_id, botToken: confirmed.bot_token, channelVersion: this.version },
        scannedPeer: confirmed.ilink_user_id }
    } catch (error) {
      if (!this.#expiry.aborted) throw error
      this.close()
      return { state: 'expired' }
    } finally { this.#pending = false }
  }
}
