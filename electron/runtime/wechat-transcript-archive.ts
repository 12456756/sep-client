import type { Readable } from 'node:stream'
import { fromBuffer, type Entry, type ZipFile } from 'yauzl'
import { attachmentImportLimits, WECHAT_SHARE_FILE_LIMIT, WECHAT_TRANSCRIPT_TEXT_LIMIT } from '../../src/shared/attachment-contracts'

const maxTextBytes = 4 * 1024 * 1024
const maxEntries = 2048
const invalid = () => new Error('WECHAT_TRANSCRIPT_INVALID')
const tooLarge = () => new Error('WECHAT_TRANSCRIPT_TOO_LARGE')
const emptyAttachment = () => new Error('WECHAT_TRANSCRIPT_EMPTY_ATTACHMENT')
// The bundled Electron Node does not provide zlib.crc32.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

export interface ParsedWechatTranscript {
  displayName: string
  text: string
  truncated: boolean
  files: Array<{ displayName: string; bytes: Buffer }>
}

function scanEntries(zip: ZipFile): Promise<{ transcript: Entry; files: Entry[] }> {
  if (zip.entryCount > maxEntries) throw tooLarge()
  return new Promise((resolve, reject) => {
    let total = 0
    let transcript: Entry | undefined
    const files: Entry[] = []
    zip.once('error', reject)
    zip.once('end', () => transcript ? resolve({ transcript, files }) : reject(new Error('WECHAT_TRANSCRIPT_MISSING')))
    zip.on('entry', (entry: Entry) => {
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000
      if (entry.fileName.endsWith('/')) {
        if (entry.uncompressedSize || (mode !== 0 && mode !== 0x4000)) { reject(invalid()); return }
        zip.readEntry()
        return
      }
      if ((mode !== 0 && mode !== 0x8000) || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) || (entry.generalPurposeBitFlag & 1)) { reject(invalid()); return }
      total += entry.uncompressedSize
      if (total > attachmentImportLimits.maxTotalBytes || entry.uncompressedSize > attachmentImportLimits.maxFileBytes) { reject(tooLarge()); return }
      if (entry.fileName.split('/').at(-1) === '聊天记录.txt') {
        if (transcript) { reject(invalid()); return }
        if (entry.uncompressedSize > maxTextBytes) { reject(tooLarge()); return }
        transcript = entry
      } else if (entry.uncompressedSize === 0) {
        reject(emptyAttachment()); return
      } else {
        if (files.length >= WECHAT_SHARE_FILE_LIMIT) { reject(tooLarge()); return }
        files.push(entry)
      }
      zip.readEntry()
    })
    zip.readEntry()
  })
}

async function readEntryBytes(zip: ZipFile, entry: Entry, signal?: AbortSignal): Promise<Buffer> {
  const stream = await new Promise<Readable>((resolve, reject) => {
    zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value))
  })
  let count = 0
  let checksum = 0xffffffff
  const bytes = Buffer.alloc(entry.uncompressedSize)
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    signal?.throwIfAborted()
    if (chunk.length > bytes.length - count) throw invalid()
    for (const byte of chunk) checksum = (checksum >>> 8) ^ crcTable[(checksum ^ byte) & 255]!
    count += chunk.copy(bytes, count)
  }
  if (count !== entry.uncompressedSize || ((checksum ^ 0xffffffff) >>> 0) !== entry.crc32) throw invalid()
  return bytes
}

function attachmentName(entry: Entry): string {
  const name = entry.fileName.split('/').at(-1)!
  if (name.length > 255 || !name.trim() || /[\p{Cc}\u202a-\u202e\u2066-\u2069<>:"|?*]|[. ]$/u.test(name)) throw invalid()
  return name
}

function uniqueAttachmentNames(entries: Entry[]): string[] {
  const used = new Set<string>()
  return entries.map(entry => {
    const name = attachmentName(entry)
    const extensionAt = name.lastIndexOf('.')
    const stem = extensionAt > 0 ? name.slice(0, extensionAt) : name
    const extension = extensionAt > 0 ? name.slice(extensionAt) : ''
    let candidate = name
    for (let suffix = 2; used.has(candidate.normalize('NFC').toLowerCase()); suffix++) {
      const marker = ` (${suffix})`
      candidate = `${stem.slice(0, Math.max(1, 255 - marker.length - extension.length))}${marker}${extension}`
    }
    used.add(candidate.normalize('NFC').toLowerCase())
    return candidate
  })
}

/** An archive must contain the WeChat transcript marker before any attachments are decoded. */
export async function parseWechatTranscriptArchive(bytes: Buffer, displayName: string, signal?: AbortSignal): Promise<ParsedWechatTranscript> {
  if (bytes.length > attachmentImportLimits.maxFileBytes) throw tooLarge()
  let zip: ZipFile | undefined
  try {
    zip = await new Promise<ZipFile>((resolve, reject) => {
      fromBuffer(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, value) => error ? reject(error) : resolve(value))
    })
    const entries = await scanEntries(zip)
    signal?.throwIfAborted()
    const body = new TextDecoder('utf-8', { fatal: true }).decode(await readEntryBytes(zip, entries.transcript, signal)).replace(/\r\n?/g, '\n')
    if (body.includes('\0') || (!body.trim() && !entries.files.length)) throw invalid()
    const truncated = body.length > WECHAT_TRANSCRIPT_TEXT_LIMIT
    const text = body.slice(0, WECHAT_TRANSCRIPT_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, '')
    const files: ParsedWechatTranscript['files'] = []
    const names = uniqueAttachmentNames(entries.files)
    for (const [index, entry] of entries.files.entries()) {
      signal?.throwIfAborted()
      files.push({ displayName: names[index], bytes: await readEntryBytes(zip, entry, signal) })
    }
    return { displayName, text: body.trim() ? text : '', truncated, files }
  } catch (error) {
    if (error instanceof Error && /^WECHAT_TRANSCRIPT_(INVALID|TOO_LARGE|MISSING|EMPTY_ATTACHMENT)$/.test(error.message)) throw error
    throw invalid()
  } finally { zip?.close() }
}
