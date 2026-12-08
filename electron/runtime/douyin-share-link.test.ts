import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveDouyinShortLink } from './douyin-share-link'

const short = 'https://v.douyin.com/Y5HaBO6hocY/'
const id = '7715655394504314127'
const location = `https://www.iesdouyin.com/share/video/${id}/?tracking=fixture`

test('requests only the exact official short link anonymously and cancels the unused body', async () => {
  let cancelled = false
  let requests = 0
  const request: typeof fetch = async (url, init) => {
    requests++
    assert.equal(url, short)
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.referrerPolicy, 'no-referrer')
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(init?.headers, undefined)
    return new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 302, headers: { location } })
  }
  assert.equal(await resolveDouyinShortLink(short, request), id)
  assert.equal(requests, 1)
  assert.equal(cancelled, true)
  for (const input of [`${short}?tracking=fixture`, short.replace('v.douyin.com/', 'v.douyin.com.evil/'), 'https://v.douyin.com/../']) {
    await assert.rejects(resolveDouyinShortLink(input, request))
  }
  assert.equal(requests, 1)
})

test('rejects non-video destinations, arbitrary redirects and injected or missing IDs', async () => {
  for (const target of [
    `https://www.iesdouyin.com.evil/share/video/${id}/`,
    `https://www.iesdouyin.com@evil.test/share/video/${id}/`,
    `https://www.douyin.com/?recommend=1&modal_id=${id}`,
    `https://www.douyin.com/jingxuan?modal_id=${id}`,
    `https://www.iesdouyin.com/share/note/${id}/`,
    '/share/video/123/',
    'https://www.iesdouyin.com/share/video/9223372036854775808/',
    short,
  ]) assert.equal(await resolveDouyinShortLink(short, async () => new Response(null, { status: 302, headers: { location: target } })), undefined)
  for (const response of [new Response(null, { status: 302 }), new Response(null, { status: 200, headers: { location } })]) {
    assert.equal(await resolveDouyinShortLink(short, async () => response), undefined)
  }
  await assert.rejects(resolveDouyinShortLink(short, async () => { throw new Error('network error') }), /network error/)
})
