import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { WechatIlink, WechatIlinkError, WechatIlinkScan, type WechatIlinkErrorCode } from './wechat-ilink'

const binding = { botToken: 'synthetic-token', senderId: 'approved-peer', botId: 'my-bot', channelVersion: '3.0.1' }
const inbound = { message_id: '17', message_type: 1, from_user_id: binding.senderId, to_user_id: binding.botId,
  context_token: 'test-context', item_list: [{ type: 1, text_item: { text: 'Hello' } }] }
const signal = () => new AbortController().signal

function isError(code: WechatIlinkErrorCode) {
  return (error: unknown) => error instanceof WechatIlinkError && error.code === code
}

test('self binding uses the opaque display payload and only sends an explicitly requested PIN', async () => {
  const polls: Array<{ qrcode: string | null; pin: string | null }> = []
  const scan = await WechatIlinkScan.begin('3.0.1', signal(), async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://ilinkai.weixin.qq.com')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), null)
    assert.equal(headers.get('ilink-app-clientversion'), '196609')
    if (url.pathname.endsWith('/get_bot_qrcode')) {
      assert.equal(init?.method, 'POST')
      assert.equal(url.searchParams.get('bot_type'), '3')
      assert.equal(headers.get('authorizationtype'), 'ilink_bot_token')
      assert.deepEqual(JSON.parse(String(init?.body)), { local_token_list: [] })
      return Response.json({ qrcode: 'opaque+ticket', qrcode_img_content: 'https://weixin.qq.com/example' })
    }
    assert.equal(init?.method, 'GET')
    assert.equal(headers.get('authorizationtype'), null)
    assert.equal(headers.get('x-wechat-uin'), null)
    assert.equal(headers.get('cache-control'), 'no-store')
    polls.push({ qrcode: url.searchParams.get('qrcode'), pin: url.searchParams.get('verify_code') })
    if (polls.length === 1) return Response.json({ status: 'confirmed_but_need_verifycode' })
    if (polls.length === 2) return Response.json({ status: 'scaned' })
    return Response.json({ status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'scanned-peer', bot_token: 'bot-fixture-token', baseurl: url.origin })
  })
  assert.deepEqual(scan.display(), { qrPayload: 'https://weixin.qq.com/example', backupUrl: 'https://weixin.qq.com/example' })
  await assert.rejects(scan.poll(signal(), '1234'), isError('invalid_input'))
  assert.deepEqual(await scan.poll(signal()), { state: 'need_pin' })
  await assert.rejects(scan.poll(signal()), isError('invalid_input'))
  assert.deepEqual(await scan.poll(signal(), '0123'), { state: 'scanned' })
  assert.deepEqual(await scan.poll(signal()), { state: 'confirmed', scannedPeer: 'scanned-peer',
    credentials: { botId: 'bot', botToken: 'bot-fixture-token', channelVersion: '3.0.1' } })
  assert.deepEqual(polls, [{ qrcode: 'opaque+ticket', pin: null }, { qrcode: 'opaque+ticket', pin: '0123' }, { qrcode: 'opaque+ticket', pin: null }])
  assert.equal(scan.display(), null)
  await assert.rejects(scan.poll(signal()), isError('invalid_input'))
})

test('does not open unverified links or follow a region supplied by a QR response', async () => {
  for (const outcome of [{ status: 'verify_code_blocked' }, { status: 'scaned_but_redirect', redirect_host: 'untrusted.invalid' },
    { status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'peer', bot_token: 'synthetic', baseurl: 'https://untrusted.invalid' }]) {
    let calls = 0
    const scan = await WechatIlinkScan.begin('3.0.1', signal(), async url => {
      assert.equal(new URL(String(url)).hostname, 'ilinkai.weixin.qq.com')
      return Response.json(++calls === 1 ? { qrcode: 'ticket', qrcode_img_content: 'https://weixin.qq.com.untrusted.invalid/a' } : outcome)
    })
    assert.equal(scan.display()?.backupUrl, undefined)
    assert.deepEqual(await scan.poll(signal()), { state: outcome.status === 'verify_code_blocked' ? 'expired' : 'unsupported_region' })
    assert.equal(calls, 2)
    assert.equal(scan.display(), null)
  }
})

test('iLink posts to the pinned HTTPS origin and preserves uint64 IDs without rounding', async () => {
  const client = new WechatIlink(binding, async (url, init) => {
    assert.equal(url, 'https://ilinkai.weixin.qq.com/ilink/bot/getupdates')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), 'Bearer synthetic-token')
    assert.equal(headers.get('authorizationtype'), 'ilink_bot_token')
    assert.equal(headers.get('ilink-app-id'), 'bot')
    assert.equal(headers.get('ilink-app-clientversion'), '196609')
    assert.match(Buffer.from(headers.get('x-wechat-uin') ?? '', 'base64').toString(), /^\d+$/)
    assert.deepEqual(JSON.parse(String(init?.body)), { get_updates_buf: 'cursor-1', base_info: { channel_version: '3.0.1', bot_agent: 'CSEP' } })
    const first = JSON.stringify(inbound).replace('"17"', '18446744073709551614')
    const second = JSON.stringify(inbound).replace('"17"', '18446744073709551615')
    return new Response(`{"ret":0,"get_updates_buf":"cursor-2","longpolling_timeout_ms":90000,"msgs":[${first},${second},${first}]}`)
  })
  const page = await client.getUpdates('cursor-1', signal())
  assert.equal(page.cursor, 'cursor-2')
  assert.equal(page.nextPollMs, 60_000)
  assert.deepEqual(page.messages, [{ id: '18446744073709551614', text: 'Hello' }, { id: '18446744073709551615', text: 'Hello' }])
})

test('rejects invalid text envelopes and does not expose the reply context', async () => {
  const messages = [
    { ...inbound, from_user_id: 'stranger' },
    { ...inbound, to_user_id: 'other-bot' },
    { ...inbound, group_id: 'group' },
    { ...inbound, message_type: 2 },
    { ...inbound, message_state: 1 },
    { ...inbound, delete_time_ms: 100 },
    { ...inbound, context_token: '' },
    { ...inbound, message_id: 'not-a-number' },
    { ...inbound, message_id: '18446744073709551616' },
    { ...inbound, item_list: [{ type: 1, text_item: { text: 'quoted' }, ref_msg: {} }] },
    { ...inbound, item_list: [{ type: 3, voice_item: { text: 'transcript' } }] },
    { ...inbound, item_list: [...inbound.item_list, { type: 2, image_item: {} }] },
    { ...inbound, item_list: [{ type: 1, text_item: { text: 'x'.repeat(4001) } }] },
    inbound,
  ]
  const client = new WechatIlink(binding, async () => Response.json({ ret: 0, msgs: messages }))
  const page = await client.getUpdates('keep-cursor', signal())
  assert.deepEqual(page, { cursor: 'keep-cursor', messages: [{ id: '17', text: 'Hello' }], nextPollMs: undefined })
  assert.ok(Object.isFrozen(page.messages[0]))
})

test('recognizes direct images without retaining media metadata or accepting other peers', async () => {
  const image = { ...inbound, message_id: '18', item_list: [{ type: 2, image_item: { media: { aes_key: 'mock-image-key' } } }] }
  let requests = 0
  const client = new WechatIlink(binding, async () => {
    requests++
    return Response.json({ ret: 0, msgs: [
      { ...image, from_user_id: 'stranger' }, { ...image, to_user_id: 'other-bot' }, { ...image, group_id: 'group' },
      { ...image, item_list: [{ ...image.item_list[0], ref_msg: {} }] },
      image, image, inbound,
    ] })
  })
  const page = await client.getUpdates('', signal())
  assert.deepEqual(page.messages, [{ id: '18', kind: 'unsupported_image' }, { id: '17', text: 'Hello' }])
  assert.equal(client.replyContext(page.messages[0]).token, inbound.context_token)
  assert.equal(requests, 1)
})

test('reply uses the exact accepted message context and rejects forged or cross-binding input', async () => {
  let sends = 0
  const client = new WechatIlink(binding, async (url, init) => {
    if (String(url).endsWith('/getupdates')) return Response.json({ ret: 0, msgs: [inbound,
      { ...inbound, message_id: '18', context_token: 'new-context' }] })
    assert.equal(url, 'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage')
    sends++
    assert.deepEqual(JSON.parse(String(init?.body)).msg, { from_user_id: '', to_user_id: binding.senderId,
      client_id: 'fixed-send-id', message_type: 2, message_state: 2, context_token: 'test-context',
      item_list: [{ type: 1, text_item: { text: 'Done' } }] })
    return new Response('{"message_id":18446744073709551615}')
  })
  const { messages: [first] } = await client.getUpdates('', signal())
  await assert.rejects(client.reply({ ...first }, 'Done', 'fixed-send-id', signal()), isError('invalid_input'))
  await assert.rejects(new WechatIlink(binding).reply(first, 'Done', 'fixed-send-id', signal()), isError('invalid_input'))
  const saved = client.replyContext(first)
  await assert.rejects(client.replyFromJournal({ ...saved, botId: 'another-bot' }, 'Done', 'fixed-send-id', signal()), isError('invalid_input'))
  await assert.rejects(client.replyFromJournal({ ...saved, senderId: 'another-peer' }, 'Done', 'fixed-send-id', signal()), isError('invalid_input'))
  await assert.rejects(client.reply(first, '', 'fixed-send-id', signal()), isError('invalid_input'))
  await assert.rejects(client.reply(first, 'Done', 'invalid id', signal()), isError('invalid_input'))
  assert.equal(await client.reply(first, 'Done', 'fixed-send-id', signal()), '18446744073709551615')
  assert.equal(sends, 1)
})

test('expiry is distinguished from upstream rejection and errors do not include vendor data', async () => {
  const errors = [Response.json({ ret: -14 }), Response.json({ ret: 0, errcode: -14 }), new Response(null, { status: 401 }),
    Response.json({ ret: -7, errmsg: 'secret upstream detail' }), new Response(null, { status: 429 })]
  const client = new WechatIlink(binding, async () => errors.shift()!)
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(client.getUpdates('', signal()), isError('rebind_required'))
  await assert.rejects(client.getUpdates('', signal()), (error: unknown) => {
    assert.ok(isError('upstream_rejected')(error))
    assert.doesNotMatch(String(error), /secret upstream detail|synthetic-token/)
    return true
  })
  await assert.rejects(client.getUpdates('', signal()), { code: 'http', httpStatus: 429 })
})

test('malformed or oversized responses fail without advancing a cursor', async () => {
  const responses = [new Response('{"ret":'), Response.json({ error: 'unknown envelope' }),
    Response.json({ ret: 0, msgs: Array.from({ length: 201 }, () => inbound) }),
    new Response(new Uint8Array(512 * 1024 + 1))]
  const client = new WechatIlink(binding, async () => responses.shift()!)
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(client.getUpdates('expected', signal()), isError('response_invalid'))
  await assert.rejects(client.getUpdates('expected', signal()), isError('response_too_large'))
})

test('send with missing acknowledgement is ambiguous and never automatically retried', async () => {
  let attempts = 0
  const client = new WechatIlink(binding, async url => {
    if (String(url).endsWith('/getupdates')) return Response.json({ ret: 0, msgs: [inbound] })
    attempts++
    return new Response('')
  })
  const { messages: [message] } = await client.getUpdates('', signal())
  await assert.rejects(client.reply(message, 'Done', 'fixed-send-id', signal()), isError('response_invalid'))
  assert.equal(attempts, 1)
})

test('pre-aborted requests do not make a network call and active poll receives cancellation', async () => {
  let calls = 0
  const client = new WechatIlink(binding, async (_url, init) => {
    calls++
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
  })
  const controller = new AbortController()
  const pending = client.getUpdates('', controller.signal)
  controller.abort(new Error('do not leak this reason'))
  await assert.rejects(pending, isError('aborted'))
  await assert.rejects(client.getUpdates('', controller.signal), isError('aborted'))
  assert.equal(calls, 1)
})
