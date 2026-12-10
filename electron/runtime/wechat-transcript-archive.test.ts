import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { WECHAT_SHARE_FILE_LIMIT, WECHAT_TRANSCRIPT_TEXT_LIMIT } from '../../src/shared/attachment-contracts'
import { parseWechatTranscriptArchive } from './wechat-transcript-archive'

const transcript = '聊天记录.txt'
const archive = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries))
const parse = (bytes: Buffer) => parseWechatTranscriptArchive(bytes, '项目群.txt')

test('keeps transcript order and returns packaged attachments as separate bytes', async () => {
  const text = '2026-12-07 10:00 甲\n请周四前发报价\n2026-12-07 10:01 乙\n收到'
  assert.deepEqual(await parse(archive({ [`项目群/${transcript}`]: strToU8(`\uFEFF${text.replaceAll('\n', '\r\n')}`), '附件.txt': strToU8('not chat'), 'picture.jpg': new Uint8Array([1, 2]) })),
    { displayName: '项目群.txt', text, truncated: false, files: [
      { displayName: '附件.txt', bytes: Buffer.from('not chat') }, { displayName: 'picture.jpg', bytes: Buffer.from([1, 2]) },
    ] })
})

test('accepts files with an empty transcript marker but never treats a regular ZIP as a chat share', async () => {
  const files = { 'files/document.pdf': strToU8('fixture') }
  const result = await parse(archive({ [transcript]: strToU8(''), ...files }))
  assert.equal(result.text, '')
  assert.deepEqual(result.files, [{ displayName: 'document.pdf', bytes: Buffer.from('fixture') }])
  await assert.rejects(parse(archive(files)), /WECHAT_TRANSCRIPT_MISSING/)
  await assert.rejects(parse(archive({ [transcript]: strToU8('test'), ...Object.fromEntries(
    Array.from({ length: WECHAT_SHARE_FILE_LIMIT + 1 }, (_, i) => [`item-${i}.txt`, strToU8('test')]),
  ) })), /WECHAT_TRANSCRIPT_TOO_LARGE/)
})

test('keeps flattened duplicate attachment names distinct and rejects empty attachment files', async () => {
  const result = await parse(archive({
    [transcript]: strToU8('chat'),
    'first/report.txt': strToU8('first'),
    'second/report.txt': strToU8('second'),
    'third/REPORT.txt': strToU8('third'),
    'fourth/report (2).txt': strToU8('fourth'),
  }))
  assert.deepEqual(result.files.map(file => file.displayName), ['report.txt', 'report (2).txt', 'REPORT (3).txt', 'report (2) (2).txt'])
  await assert.rejects(parse(archive({ [transcript]: strToU8('chat'), 'empty.pdf': new Uint8Array() })), /WECHAT_TRANSCRIPT_EMPTY_ATTACHMENT/)
})

test('reports truncation without leaving half a Unicode character', async () => {
  const prefix = '甲'.repeat(WECHAT_TRANSCRIPT_TEXT_LIMIT - 1)
  const result = await parse(archive({ [transcript]: strToU8(`${prefix}📎后续内容`) }))
  assert.equal(result.truncated, true)
  assert.equal(result.text, prefix)
})

test('rejects missing, ambiguous, invalid, or oversized transcripts', async () => {
  await assert.rejects(parse(archive({ 'note.txt': strToU8('not chat') })), /WECHAT_TRANSCRIPT_MISSING/)
  for (const bytes of [Buffer.from('not a ZIP'), archive({ [transcript]: new Uint8Array([0xff]) }),
    archive({ [transcript]: strToU8(' ')}), archive({ [`../${transcript}`]: strToU8('test') }),
    archive({ [transcript]: strToU8('first'), [`nested/${transcript}`]: strToU8('second') })]) {
    await assert.rejects(parse(bytes), /WECHAT_TRANSCRIPT_INVALID/)
  }
  await assert.rejects(parse(archive({ [transcript]: new Uint8Array(4 * 1024 * 1024 + 1) })), /WECHAT_TRANSCRIPT_TOO_LARGE/)
})

test('checks transcript and attachment integrity even for stored entries', async () => {
  const text = 'crc-check-original'
  const cases: Record<string, Uint8Array>[] = [{ [transcript]: strToU8(text) }, { [transcript]: strToU8('chat'), 'file.txt': strToU8(text) }]
  for (const entries of cases) {
    const bytes = Buffer.from(zipSync(entries, { level: 0 }))
    const at = bytes.indexOf(text)
    assert.ok(at >= 0)
    bytes[at] ^= 1
    await assert.rejects(parse(bytes), /WECHAT_TRANSCRIPT_INVALID/)
  }
})
