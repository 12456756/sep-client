import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { inspectMediaImage } from '../data/media-image'
import { WECHAT_MEDIA_MAX_BYTES, type WechatMediaKind } from '../../src/shared/wechat-connector'
import type { WechatMediaReference } from '../domain/wechat-inbox'

const cdn = 'https://novac2c.cdn.weixin.qq.com'

export class WechatMediaError extends Error {
  constructor(readonly code: 'format' | 'size' | 'download' | 'upload') { super(`WeChat media: ${code}`) }
}

export interface WechatMediaFile {
  kind: WechatMediaKind
  name: string
  mimeType: string
  bytes: Buffer
}

export function wechatFileName(raw: string): string {
  const name = Array.from(raw.normalize('NFC').replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_')).slice(0, 120).join('').trim().replace(/[. ]+$/, '')
  return /^(?:\.|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name) || !name ? '附件.bin' : name
}

export function inspectWechatMedia(kind: WechatMediaKind, bytes: Buffer, name?: string): WechatMediaFile {
  if (!bytes.length || bytes.length > WECHAT_MEDIA_MAX_BYTES[kind]) throw new WechatMediaError('size')
  if (kind === 'image') {
    try {
      const { mime, width, height } = inspectMediaImage(bytes)
      if (!width || !height || width * height > 25_000_000) throw new Error()
      return { kind, name: `微信图片.${mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]}`, mimeType: mime, bytes }
    } catch { throw new WechatMediaError('format') }
  }
  if (kind === 'video') {
    const boxSize = bytes.length >= 16 ? bytes.readUInt32BE(0) : 0
    if (boxSize < 16 || boxSize > bytes.length || bytes.toString('ascii', 4, 8) !== 'ftyp' ||
        !/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|hvc1|hev1)$/.test(bytes.toString('ascii', 8, 12))) {
      throw new WechatMediaError('format')
    }
    return { kind, name: '微信视频.mp4', mimeType: 'video/mp4', bytes }
  }
  return { kind, name: wechatFileName(name ?? '微信附件.bin'), mimeType: 'application/octet-stream', bytes }
}

function mediaUrl(operation: 'upload' | 'download', fullUrl?: string, param?: string, filekey?: string): URL {
  const fail = () => new WechatMediaError(operation)
  if (!fullUrl && !param) throw fail()
  let url: URL
  try { url = new URL(fullUrl ?? `${cdn}/c2c/${operation}`) } catch { throw fail() }
  if (url.origin !== cdn || url.username || url.password || url.hash || url.pathname !== `/c2c/${operation}`) throw fail()
  if (!fullUrl && param) {
    url.searchParams.set('encrypted_query_param', param)
    if (filekey) url.searchParams.set('filekey', filekey)
  }
  return url
}

function decodeKey(encoded: string): Buffer {
  const raw = Buffer.from(encoded, 'base64')
  if (raw.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) throw new WechatMediaError('download')
  if (raw.length === 16) return raw
  const hex = raw.toString('latin1')
  if (/^[\da-f]{32}$/i.test(hex)) return Buffer.from(hex, 'hex')
  throw new WechatMediaError('download')
}

export async function downloadWechatMedia(request: typeof fetch, ref: WechatMediaReference, signal: AbortSignal): Promise<WechatMediaFile> {
  const limit = WECHAT_MEDIA_MAX_BYTES[ref.kind]
  if (ref.rawSize !== undefined && ref.rawSize > limit) throw new WechatMediaError('size')
  const control = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  try {
    control.throwIfAborted()
    const url = mediaUrl('download', ref.fullUrl, ref.param)
    const decipher = createDecipheriv('aes-128-ecb', decodeKey(ref.key), null)
    const response = await request(url, { signal: control, redirect: 'error', credentials: 'omit', headers: { 'Cache-Control': 'no-store' } })
    const reader = response.body?.getReader()
    if (!reader) throw new WechatMediaError('download')
    const chunks: Buffer[] = []
    let size = 0
    try {
      if (response.status !== 200) throw new WechatMediaError('download')
      const paddedLimit = (Math.floor(limit / 16) + 1) * 16
      if (Number(response.headers.get('content-length')) > paddedLimit) throw new WechatMediaError('size')
      for (;;) {
        control.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > paddedLimit) throw new WechatMediaError('size')
        chunks.push(decipher.update(part.value))
      }
      chunks.push(decipher.final())
      control.throwIfAborted()
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const bytes = Buffer.concat(chunks)
    if (ref.rawSize !== undefined && bytes.length !== ref.rawSize) throw new WechatMediaError('download')
    if (ref.md5 && createHash('md5').update(bytes).digest('hex') !== ref.md5) throw new WechatMediaError('download')
    return inspectWechatMedia(ref.kind, bytes, ref.name)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof WechatMediaError) throw error
    throw new WechatMediaError('download')
  }
}

export function prepareWechatUpload(file: WechatMediaFile, toUserId: string) {
  const key = randomBytes(16)
  const filekey = randomBytes(16).toString('hex')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  const ciphertext = Buffer.concat([cipher.update(file.bytes), cipher.final()])
  return { ciphertext, request: { filekey, media_type: { image: 1, video: 2, file: 3 }[file.kind], to_user_id: toUserId,
    rawsize: file.bytes.length, rawfilemd5: createHash('md5').update(file.bytes).digest('hex'),
    filesize: ciphertext.length, no_need_thumb: true, aeskey: key.toString('hex') } }
}

export async function uploadWechatMedia(request: typeof fetch, prepared: ReturnType<typeof prepareWechatUpload>, file: WechatMediaFile,
  ticket: { fullUrl?: string; param?: string }, signal: AbortSignal): Promise<object> {
  const control = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  try {
    control.throwIfAborted()
    const url = mediaUrl('upload', ticket.fullUrl, ticket.param, prepared.request.filekey)
    const response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(prepared.ciphertext), signal: control, redirect: 'error', credentials: 'omit' })
    void response.body?.cancel().catch(() => undefined)
    const param = response.headers.get('x-encrypted-param')
    if (response.status !== 200 || !param || param.length > 8192) throw new WechatMediaError('upload')
    control.throwIfAborted()
    const media = { encrypt_query_param: param, aes_key: Buffer.from(prepared.request.aeskey, 'ascii').toString('base64'), encrypt_type: 1 }
    if (file.kind === 'image') return { type: 2, image_item: { media, mid_size: prepared.ciphertext.length } }
    if (file.kind === 'video') return { type: 5, video_item: { media, video_size: prepared.ciphertext.length } }
    return { type: 4, file_item: { media, file_name: file.name, len: String(file.bytes.length) } }
  } catch {
    signal.throwIfAborted()
    throw new WechatMediaError('upload')
  }
}
