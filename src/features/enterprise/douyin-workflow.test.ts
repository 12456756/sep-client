import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DOUYIN_SHARE_TEXT_LIMIT, parseDouyinShareInput } from '../../shared/douyin-links'
import { douyinResearchPrompt } from './douyin-workflow'

test('preserves long video IDs and allows only known original Douyin pages', () => {
  const id = '7449386472185023467'
  const target = { kind: 'video', id, url: `https://www.douyin.com/video/${id}` }
  assert.deepEqual(parseDouyinShareInput(`${target.url}/?share=1`), target)
  assert.deepEqual(parseDouyinShareInput(id), target)
  assert.deepEqual(parseDouyinShareInput(`《标题》【https://www.iesdouyin.com/share/video/${id}/?tracking=1】`), target)
  assert.deepEqual(parseDouyinShareInput('https://v.douyin.com/A_b-9/?share=1'), { kind: 'short', url: 'https://v.douyin.com/A_b-9/' })
  for (const input of [`https://www.douyin.com.evil.test/video/${id}`, `https://www.douyin.com@evil.test/video/${id}`, '9223372036854775808', 'file:///video/123', 'https://v.douyin.com/../../video/123']) {
    assert.equal(parseDouyinShareInput(input).kind, 'invalid')
  }
  assert.ok(douyinResearchPrompt(id).includes(id))
})

test('normalizes a selected video on Douyin Featured without guessing or truncating IDs', () => {
  const id = '7710845137894601234'
  const selected = `https://www.douyin.com/jingxuan?from=featured&modal_id=${id}#top`
  assert.deepEqual(parseDouyinShareInput(selected), { kind: 'video', id, url: `https://www.douyin.com/video/${id}` })
  for (const input of [
    `https://www.douyin.com/jingxuan?modal_id=${id}&modal_id=123`,
    `https://www.douyin.com/jingxuan?modal_id=9223372036854775808`,
    'https://www.douyin.com/jingxuan?modal_id=abc',
    `https://www.douyin.com/jingxuan#modal_id=${id}`,
    `https://www.douyin.com.evil.test/jingxuan?modal_id=${id}`,
    `https://www.douyin.com/other?modal_id=${id}`,
  ]) assert.equal(parseDouyinShareInput(input).kind, 'invalid')
})

test('accepts the complete Douyin clipboard message, including an escaped scheme', () => {
  const share = String.raw`9.41 07/13 a@N.Ji JIv:/ :8pm 盘点喜人们的免死金牌 # 喜人奇妙夜 # 一年一度喜剧大赛 # 喜人奇妙夜3  https\://v.douyin.com/Y5HaBO6hocY/ 复制此链接，打开Dou音搜索，直接观看视频！`
  const target = { kind: 'short', url: 'https://v.douyin.com/Y5HaBO6hocY/' }
  for (const input of [share, share.replace('https\\:', 'https:'), `${'作品介绍'.repeat(150)}\n${share}`, `${share}\n（${target.url}?tracking=1）`]) {
    assert.deepEqual(parseDouyinShareInput(input), target)
  }
  assert.equal(parseDouyinShareInput(`${share}\nhttps://v.douyin.com/another/`).kind, 'ambiguous')
  assert.equal(parseDouyinShareInput(`${share}${' '.repeat(DOUYIN_SHARE_TEXT_LIMIT)}`).kind, 'invalid')
  assert.equal(parseDouyinShareInput(`https://other.example/?next=${target.url}`).kind, 'invalid')
  assert.equal(parseDouyinShareInput('https://v.douyin.com.evil.example/Y5HaBO6hocY/').kind, 'invalid')
  assert.equal(parseDouyinShareInput('https://www.douyin.com/?recommend=1&modal_id=7715655394504314127').kind, 'feed')
  assert.equal(parseDouyinShareInput('9.41 07/13 一段没有链接的作品标题 7715655394504314127').kind, 'invalid')
})
