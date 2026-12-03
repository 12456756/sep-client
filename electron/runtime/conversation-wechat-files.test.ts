import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { bindConversationWechatFiles, requestsWechatFileSend, type ConversationWechatFiles } from './conversation-wechat-files'
import { runtimeFileToolPolicy } from './file-tool-policy'
import { bindWechatSend } from './wechat-outbound'
import type { WechatMediaFile } from './wechat-ilink-media'

test('WeChat send intent is based on the live user message and supports either input surface', () => {
  assert.equal(requestsWechatFileSend('把工作区的报告.pdf发到微信', false), true)
  assert.equal(requestsWechatFileSend('微信发我刚才那份', false), true)
  assert.equal(requestsWechatFileSend('能不能把刚才的表格发给我？', true), true)
  assert.equal(requestsWechatFileSend('把『生成黄金图片及国际金价日报』上次成功运行的成果发给我。', true), true)
  assert.equal(requestsWechatFileSend('把每日简报昨天成功的定时任务成果发给我', true), true)
  assert.equal(requestsWechatFileSend('安排每天把定时任务的成果发给我', true), false)
  assert.equal(requestsWechatFileSend('定时把日报发给我', true), false)
  assert.equal(requestsWechatFileSend('等定时任务完成后把成果发给我', true), false)
  assert.equal(requestsWechatFileSend('把报告发给我', false), false)
  assert.equal(requestsWechatFileSend('如何把报告发到微信？', true), false)
  assert.equal(requestsWechatFileSend('不要把报告发到微信', false), false)
  assert.equal(requestsWechatFileSend('每天把报告发到微信', false), false)
  assert.equal(requestsWechatFileSend('把报告发给我邮箱', true), false)
  assert.equal(requestsWechatFileSend('分析下面的例子：\n> 把报告发到微信', false), false)
  assert.equal(requestsWechatFileSend('请分析“把报告发到微信”这句话', true), false)
})

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-wechat-file-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace'), appData = join(root, 'app-data')
  await mkdir(workspace); await mkdir(appData)
  const controller = new AbortController(), uploads: WechatMediaFile[] = []
  const assertActive = (signal?: AbortSignal) => { signal?.throwIfAborted(); controller.signal.throwIfAborted() }
  const port: ConversationWechatFiles = { async send(load, signal) {
    const file = await load(signal ?? controller.signal)
    assertActive(signal)
    uploads.push(file)
    return true
  } }
  return { root, workspace, appData, uploads, port, controller, assertActive }
}

test('existing and newly written files follow all three permission tiers, intersected with the binding grant', async t => {
  const f = await fixture(t)
  const external = join(f.root, 'external.txt'), secret = join(f.workspace, '.env')
  const appPrivate = join(f.appData, 'internal.txt')
  await writeFile(external, 'local'); await writeFile(secret, 'secret'); await writeFile(appPrivate, 'private')
  await writeFile(join(f.workspace, 'existing.txt'), 'existing')
  for (const [preset, fullTurn, fullBinding, local] of [
    ['read-only', false, false, false], ['workspace-edit', false, false, false],
    ['full-local', true, false, false], ['full-local', false, true, false], ['full-local', true, true, true],
  ] as const) {
    const policy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset }), f.workspace,
      { fullFileAccess: fullTurn, applicationDataRoot: f.appData })
    const send = bindConversationWechatFiles({ ...f, policy, attachments: [], port: { ...f.port, fullFileAccess: fullBinding ? true : undefined } })
    await writeFile(join(f.workspace, 'new.txt'), 'new')
    assert.deepEqual(await send({ path: 'existing.txt' }), { sent: true, name: 'existing.txt' })
    assert.deepEqual(await send({ path: 'new.txt' }), { sent: true, name: 'new.txt' })
    await assert.rejects(send({ path: join(f.workspace, 'existing.txt') }), /本轮已经尝试/)
    if (local) assert.equal((await send({ path: external })).sent, true)
    else await assert.rejects(send({ path: external }), /不在本轮/)
    await assert.rejects(send({ path: secret }), /不在本轮/)
    await assert.rejects(send({ path: appPrivate }), /不在本轮/)
    await assert.rejects(send({ path: f.workspace }), /不在本轮/)
  }
  const linkedDirectory = join(f.workspace, 'linked')
  await symlink(f.appData, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir')
  const send = bindConversationWechatFiles({ ...f, policy: runtimeFileToolPolicy(undefined, f.workspace), attachments: [] })
  await assert.rejects(send({ path: join(linkedDirectory, 'internal.txt') }), /不在本轮/)
  assert.equal(f.uploads.length, 11)
})

test('account sends use distinct media types for supported images, videos, and generic files', async t => {
  const f = await fixture(t)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR8sAAAAASUVORK5CYII=', 'base64')
  const mp4Header = Buffer.from('000000106674797069736f6d00000000', 'hex')
  const port = { ...f.port, async sendText() { return assert.fail('no text expected') } }
  const file = bindConversationWechatFiles({ ...f, policy: runtimeFileToolPolicy(undefined, f.workspace), attachments: [] })
  const send = bindWechatSend({ port, file, assertActive: f.assertActive })
  for (const [path, bytes] of [['image.png', png], ['video.mp4', mp4Header], ['report.txt', Buffer.from('report')]] as const) {
    await writeFile(join(f.workspace, path), bytes)
    assert.deepEqual(await send({ path }), { sent: true, name: path })
  }
  assert.deepEqual(f.uploads.map(item => item.kind), ['image', 'video', 'file'])
})

test('outbound attachments are exact conversation snapshots and tampering or cancellation prevents upload', async t => {
  const f = await fixture(t)
  const readPath = join(f.appData, 'snapshot.bin'), bytes = Buffer.from('conversation snapshot')
  await writeFile(readPath, bytes)
  const policy = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), f.workspace, { applicationDataRoot: f.appData })
  const file = { attachmentId: 'test-ref', displayName: 'report.pdf', readPath, byteLength: bytes.length, extractionStatus: 'ready',
    mediaType: 'application/pdf', sha256: createHash('sha256').update(bytes).digest('hex') }
  const bind = () => bindConversationWechatFiles({ ...f, policy, attachments: [file] })
  await assert.rejects(bind()({ path: readPath }), /不在本轮/)
  await assert.rejects(bind()({ attachmentId: 'other-conversation-ref' }), /不在本轮/)
  assert.deepEqual(await bind()({ attachmentId: file.attachmentId }), { sent: true, name: 'report.pdf' })
  assert.deepEqual(f.uploads[0]?.bytes, bytes)
  await writeFile(readPath, 'replaced')
  await assert.rejects(bind()({ attachmentId: file.attachmentId }), /发生变化/)
  f.controller.abort()
  await assert.rejects(bind()({ attachmentId: file.attachmentId }), { name: 'AbortError' })
  assert.equal(f.uploads.length, 1)
})
