import * as assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { test } from 'node:test'
import { WECHAT_MEDIA_MAX_BYTES } from '../../src/shared/wechat-connector'
import { WechatIlink } from './wechat-ilink'
import { downloadWechatMedia, inspectWechatMedia, prepareWechatUpload } from './wechat-ilink-media'

const signal = new AbortController().signal
const binding = { botToken: 'fixture-token', senderId: 'approved-peer', botId: 'bot', channelVersion: '3.0.1' }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yV94AAAAASUVORK5CYII=', 'base64')
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex')

test('round trips image, file and video through the pinned CDN without forwarding bot auth', async () => {
  const fixtures = [inspectWechatMedia('image', png), inspectWechatMedia('file', Buffer.from('a document'), 'document.txt'), inspectWechatMedia('video', mp4)]
  const toMessageType = { image: 2, file: 4, video: 5 }
  for (const file of fixtures) {
    const inbound = prepareWechatUpload(file, binding.senderId)
    const media = { encrypt_query_param: 'mock/download', aes_key: Buffer.from(inbound.request.aeskey, 'ascii').toString('base64') }
    let draft: { aeskey: string; filesize: number; rawsize: number; media_type: number; to_user_id: string } | undefined
    const calls: string[] = []
    const client = new WechatIlink(binding, async (input, init) => {
      const url = new URL(String(input)), headers = new Headers(init?.headers)
      const path = url.pathname.split('/').at(-1)!
      calls.push(path)
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      if (['download', 'upload'].includes(path)) {
        assert.equal(url.origin, 'https://novac2c.cdn.weixin.qq.com')
        assert.equal(headers.has('authorization'), false)
      } else assert.equal(headers.get('authorization'), `Bearer ${binding.botToken}`)
      if (path === 'getupdates') return Response.json({ ret: 0, msgs: [{ message_id: '21', message_type: 1,
        from_user_id: binding.senderId, to_user_id: binding.botId, context_token: 'image-context',
        item_list: [{ type: toMessageType[file.kind], [`${file.kind}_item`]: { media, file_name: file.name, len: String(file.bytes.length) } }],
      }] })
      if (path === 'download') return new Response(new Uint8Array(inbound.ciphertext))
      const body = path === 'upload' ? undefined : JSON.parse(String(init?.body))
      if (path === 'getuploadurl') {
        draft = body
        assert.equal(draft?.rawsize, file.bytes.length)
        assert.equal(draft?.media_type, { image: 1, video: 2, file: 3 }[file.kind])
        assert.equal(draft?.to_user_id, binding.senderId)
        return Response.json({ upload_param: 'mock-upload' })
      }
      if (path === 'upload') {
        assert.ok(draft)
        assert.equal(headers.get('content-type'), 'application/octet-stream')
        const decipher = createDecipheriv('aes-128-ecb', Buffer.from(draft.aeskey, 'hex'), null)
        assert.deepEqual(Buffer.concat([decipher.update(init?.body as Uint8Array), decipher.final()]), file.bytes)
        return new Response(null, { headers: { 'x-encrypted-param': 'acknowledged' } })
      }
      assert.equal(path, 'sendmessage')
      assert.equal(body.msg.to_user_id, binding.senderId)
      assert.equal(body.msg.context_token, 'image-context')
      assert.equal(body.msg.client_id, 'desktop-selection')
      const item = body.msg.item_list[0]
      assert.equal(item.type, toMessageType[file.kind])
      assert.equal(item[`${file.kind}_item`].media.encrypt_query_param, 'acknowledged')
      return Response.json({ ret: 0 })
    })
    const [message] = (await client.getUpdates('', signal)).messages
    assert.deepEqual(message, { id: '21', kind: 'media' })
    const ref = client.mediaReference(message)!
    const downloaded = await client.downloadMedia(ref, signal)
    assert.deepEqual(downloaded.bytes, file.bytes)
    assert.equal(downloaded.mimeType, file.mimeType)
    await client.sendMedia(client.replyContext(message), downloaded, 'desktop-selection', signal)
    assert.deepEqual(calls, ['getupdates', 'download', 'getuploadurl', 'upload', 'sendmessage'])
  }
})

test('rejects untrusted origins, redirects, oversized responses and malformed media without leaking details', async () => {
  const key = Buffer.alloc(16).toString('base64')
  const ref = { kind: 'image' as const, key, param: 'private-media-token' }
  for (const fullUrl of ['https://evil.invalid/c2c/download', 'http://novac2c.cdn.weixin.qq.com/c2c/download',
    'https://user@novac2c.cdn.weixin.qq.com/c2c/download', 'https://novac2c.cdn.weixin.qq.com/c2c/upload']) {
    await assert.rejects(downloadWechatMedia(async () => assert.fail('unsafe URL was requested'), { ...ref, fullUrl }, signal), { code: 'download' })
  }
  await assert.rejects(downloadWechatMedia(async (_url, init) => {
    assert.equal(init?.redirect, 'error')
    return Response.redirect('https://example.invalid/', 302)
  }, ref, signal), { code: 'download' })
  await assert.rejects(downloadWechatMedia(async () => new Response(new Uint8Array(WECHAT_MEDIA_MAX_BYTES.image + 17)), ref, signal), { code: 'size' })
  await assert.rejects(downloadWechatMedia(async () => new Response('invalid ciphertext'), ref, signal), { code: 'download' })
  assert.throws(() => inspectWechatMedia('image', Buffer.from('<svg></svg>')), { code: 'format' })
  assert.throws(() => inspectWechatMedia('video', png), { code: 'format' })
  const controller = new AbortController(); controller.abort()
  await assert.rejects(downloadWechatMedia(async () => assert.fail('aborted URL was requested'), ref, controller.signal), { name: 'AbortError' })
})
