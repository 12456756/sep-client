import * as assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ClientTask } from '../../src/shared/types'
import { ConversationQueueStore } from '../data/conversation-queue-store'
import { ScopePath, type TaskOwnerScope } from '../data/scope-path'
import { TaskRunStore } from '../data/task-run-store'
import { WechatInboxStore } from '../data/wechat-inbox-store'
import { WechatMediaStore } from '../data/wechat-media-store'
import { ConversationContextStore } from '../domain/conversation-context'
import type { WechatJournal } from '../domain/wechat-inbox'
import { WechatIlink } from '../runtime/wechat-ilink'
import { inspectWechatMedia, prepareWechatUpload } from '../runtime/wechat-ilink-media'
import { wechatToolApprovalMessage } from '../runtime/wechat-approval-message'
import { ConversationQueueService } from './conversation-queue-service'
import { WechatInboxService } from './wechat-inbox-service'
import { WechatConversation } from './wechat-conversation'

const owner = { enterpriseId: 'ent', memberId: 'mem' }
const binding = { botToken: 'integrated-example-bot-token', botId: 'bot-example', senderId: 'approved-example', channelVersion: '3.0.1' }
const incoming = { message_id: '42', from_user_id: binding.senderId, to_user_id: binding.botId,
  message_type: 1, context_token: 'integrated-example-context-token', item_list: [{ type: 1, text_item: { text: 'Inbound task text' } }] }

async function fixture(t: TestContext) {
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'csep-wechat-inbox-'))
  assert.equal(dirname(resolve(root)), temp)
  t.after(() => rm(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  const journal = new WechatInboxStore(root, {
    available: () => true,
    encrypt(text) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
    },
    decrypt(raw) {
      const data = Buffer.from(raw, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
    },
  })
  const reads: string[] = []
  const sends: unknown[] = []
  const media = new WechatMediaStore(root)
  let download: (() => Response) | undefined
  let polled: () => Promise<Response> = async () => Response.json({ ret: 0, get_updates_buf: 'cursor-test', msgs: [incoming] })
  let send: () => Promise<Response> = async () => Response.json({ ret: 0 })
  const client = () => new WechatIlink(binding, async (url, init) => {
    if (new URL(String(url)).pathname.endsWith('/download')) return download?.() ?? new Response(null, { status: 404 })
    const body = JSON.parse(String(init?.body))
    if (String(url).endsWith('/getupdates')) { reads.push(body.get_updates_buf); return polled() }
    sends.push(body.msg)
    return send()
  })
  let current: TaskOwnerScope | null = owner
  let generation = 'binding-1'
  const scope = { currentScope: () => current }
  const task = { id: 'wechat-test-task', ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId, subscriptionId: 'sub',
    status: 'completed', lastRunId: 'prior', activeRunId: null } as ClientTask
  const store = new ConversationQueueStore(root)
  const runs = new TaskRunStore(root)
  const context = new ConversationContextStore(runs.getTaskDir(owner, task.id))
  const started: string[] = []
  let rejectStart = false
  const message = (runId: string, role: 'user' | 'assistant', content: string) => ({ id: `${runId}-${role}`, taskId: task.id,
    turnId: runId, runId, role, content, subscriptionId: 'sub', modelId: 'model', createdAt: Date.now() })
  const queue = new ConversationQueueService({ scope, store, getTask: async id => id === task.id ? { ...task } : null,
    start: async (id, entry, signal) => {
      signal.throwIfAborted()
      if (rejectStart) throw new Error('Synthetic start failure')
      assert.equal(entry.knowledge?.mode, 'none')
      assert.equal(entry.attachmentRefs, undefined)
      assert.equal(entry.mode, 'strict')
      await runs.create(owner, { taskId: id, runId: entry.runId, prompt: entry.prompt, subscriptionId: 'sub',
        modelId: 'model', runtimeKey: 'isolated-test-worker', workspaceDir: root, executionKind: 'conversation' })
      await context.appendMessage(message(entry.runId, 'user', entry.prompt))
      task.activeRunId = entry.runId; task.status = 'running'; started.push(entry.runId)
    }, retry: async () => { throw new Error('Unexpected automatic execution retry') } })
  t.after(() => queue.stop())
  const conversation = new WechatConversation({ owner, bindingId: 'binding-1', taskId: task.id, runs, context, queueStore: store,
    isCurrent: () => generation === 'binding-1' && current?.memberId === owner.memberId && current.enterpriseId === owner.enterpriseId,
    textOnlyQueue: { async enqueue(...args) { const result = await queue.enqueue(...args); await queue.view(task.id); return result } },
  })
  const newService = (overrides: Partial<ConstructorParameters<typeof WechatInboxService>[0]> = {}) => new WechatInboxService({
    scope, owner, bindingId: 'binding-1', taskId: task.id, isBindingCurrent: () => generation === 'binding-1',
    journal, transport: client(), conversation, ...overrides,
  })
  const finish = async (outcome: 'completed' | 'failed', response?: string) => {
    const id = task.activeRunId!
    assert.ok(id)
    if (response) await context.appendMessage(message(id, 'assistant', response))
    await runs.finish(owner, task.id, id, outcome)
    task.activeRunId = null; task.lastRunId = id; task.status = outcome
    await queue.settled(task.id, id, owner)
  }
  return { newService, finish, journal, reads, sends, started, context, conversation, client, media, taskId: task.id,
    journalPath: join(new ScopePath(root).ownerRoot(owner), 'connectors', 'wechat-inbox.json'),
    setPoll(fn: typeof polled) { polled = fn }, setSend(fn: typeof send) { send = fn },
    setDownload(fn: () => Response) { download = fn },
    setOwner(next: typeof current) { current = next }, setGeneration(next: string) { generation = next },
    failNextStart() { rejectStart = true } }
}

test('account text requires the first inbound context, uses the bound recipient, and expires on -14', async t => {
  const f = await fixture(t)
  const signal = new AbortController().signal
  const initial = f.newService()
  await assert.rejects(initial.sendText('hello', signal), { reason: 'wechat-no-context' })
  assert.equal(f.sends.length, 0)
  assert.equal(await initial.step(), 'received')
  initial.stop()
  const service = f.newService()
  assert.equal(await service.sendText('hello', signal), true)
  assert.deepEqual(f.sends.map(value => (value as { to_user_id: string }).to_user_id), [binding.senderId])
  assert.match(JSON.stringify(f.sends[0]), /integrated-example-context-token/)
  f.setSend(async () => Response.json({ ret: -14 }))
  await assert.rejects(service.sendText('expired', signal), /重新扫码/)
  await assert.rejects(service.sendText('again', signal), /重新扫码/)
  assert.equal(f.sends.length, 2)
  assert.equal((await f.journal.read(owner))?.status, 'rebind')
})

test('encrypted inbox, real conversation queue and persisted final reply survive channel restart and redelivery', async t => {
  const f = await fixture(t)
  let service = f.newService()
  assert.equal(await service.step(), 'received')
  assert.equal(await f.journal.read({ ...owner, enterpriseId: 'other' }), undefined)
  assert.doesNotMatch(await readFile(f.journalPath, 'utf8'), /Inbound task text|cursor-test|integrated-example-context-token/)
  assert.equal(await service.step(), 'queued')
  const runId = f.started[0]
  assert.match(runId, /^wechat-[a-f0-9]{64}$/)
  assert.equal(await service.step(), 'waiting')
  assert.deepEqual(f.sends, [])
  assert.deepEqual((await f.context.listMessages()).map(({ role, content }) => [role, content]), [['user', 'Inbound task text']])
  await f.finish('completed', 'Final result')
  service.stop(); service = f.newService()
  assert.equal(await service.step(), 'sent')
  assert.deepEqual(f.sends, [{ from_user_id: '', to_user_id: binding.senderId, client_id: runId, message_type: 2, message_state: 2,
    context_token: incoming.context_token, item_list: [{ type: 1, text_item: { text: 'Final result' } }] }])
  assert.deepEqual((await f.context.listMessages()).map(({ role, content }) => [role, content]), [['user', 'Inbound task text'], ['assistant', 'Final result']])
  assert.deepEqual((await f.journal.read(owner))?.entries, [{ id: '42', state: 'sent' }])
  assert.equal(await service.step(), 'idle')
  assert.deepEqual(f.reads, ['', 'cursor-test'])
  assert.deepEqual(f.started, [runId]); assert.equal(f.sends.length, 1)
})

test('image notices use the original context after restart without starting a model task', async t => {
  const f = await fixture(t)
  const image = { ...incoming, message_id: '43', context_token: 'image-context',
    item_list: [{ type: 2, image_item: { media: { aes_key: 'mock-image-key' } } }] }
  f.setPoll(async () => Response.json({ ret: 0, get_updates_buf: 'image-cursor', msgs: [image, image] }))
  let service = f.newService()
  assert.equal(await service.step(), 'received')
  assert.deepEqual((await f.journal.read(owner))?.entries, [{ id: '43', state: 'unsupported_image',
    context: { id: '43', botId: binding.botId, senderId: binding.senderId, token: 'image-context' } }])
  service.stop(); service = f.newService()
  assert.equal(await service.step(), 'sent')
  assert.equal(await service.step(), 'idle')
  assert.equal(f.sends.length, 1)
  const { client_id, ...reply } = f.sends[0] as Record<string, unknown>
  assert.match(String(client_id), /^wechat-[a-f0-9]{64}$/)
  assert.deepEqual(reply, { from_user_id: '', to_user_id: binding.senderId,
    message_type: 2, message_state: 2, context_token: 'image-context', item_list: [{ type: 1, text_item: {
      text: '收到一条图片消息，但缺少可读取的图片附件。请在微信里重新发送原图。',
    } }] })
  assert.deepEqual(f.started, [])
  assert.deepEqual(await f.context.listMessages(), [])
})

test('downloaded files survive channel restart, are scope-isolated, and are not sent to the model', async t => {
  const f = await fixture(t)
  const file = inspectWechatMedia('file', Buffer.from('fixture text file'), 'fixture.txt')
  const transfer = prepareWechatUpload(file, binding.senderId)
  const envelope = { ...incoming, message_id: '44', context_token: 'attachment-context', item_list: [{ type: 4, file_item: {
    file_name: file.name, len: String(file.bytes.length), md5: transfer.request.rawfilemd5,
    media: { encrypt_query_param: 'private-media-url-param', aes_key: Buffer.from(transfer.request.aeskey, 'hex').toString('base64') },
  } }] }
  f.setPoll(async () => Response.json({ ret: 0, msgs: [envelope, envelope] }))
  let downloads = 0
  f.setDownload(() => { downloads++; return new Response(new Uint8Array(transfer.ciphertext)) })
  const service = f.newService({ media: f.media })
  assert.equal(await service.step(), 'received')
  assert.doesNotMatch(await readFile(f.journalPath, 'utf8'), /private-media-url-param|attachment-context/)
  service.stop()
  const resumed = f.newService({ media: f.media })
  assert.equal(await resumed.step(), 'sent')
  assert.equal(await resumed.step(), 'idle')
  assert.equal(downloads, 1)
  assert.equal(f.sends.length, 1)
  assert.match(JSON.stringify(f.sends[0]), /attachment-context/)
  assert.deepEqual(f.started, [])
  const [stored] = await f.media.list(owner, f.taskId)
  assert.equal(stored.name, file.name)
  assert.deepEqual((await f.media.read(owner, f.taskId, stored.id, new AbortController().signal))?.bytes, file.bytes)
  assert.deepEqual(await f.media.list({ ...owner, enterpriseId: 'other' }, f.taskId), [])
})

test('desktop send uploads directly with the bound context and is fenced by binding changes', async t => {
  const f = await fixture(t)
  const client = f.client()
  const calls: unknown[] = []
  const service = f.newService({ transport: {
    getUpdates: client.getUpdates.bind(client), replyContext: client.replyContext.bind(client), replyFromJournal: client.replyFromJournal.bind(client),
    mediaReference: client.mediaReference.bind(client), downloadMedia: client.downloadMedia.bind(client),
    async sendMedia(ctx, file, _clientId, signal) { signal.throwIfAborted(); calls.push({ ctx, file }) },
  } })
  const file = inspectWechatMedia('file', Buffer.from('fixture'), 'fixture.txt')
  await assert.rejects(service.sendMedia(async () => { assert.fail('must establish context first') }), { reason: 'wechat-no-context' })
  assert.equal(await service.step(), 'received')
  assert.equal(await service.sendMedia(async () => file), true)
  const expected = [{ ctx: { id: incoming.message_id, botId: binding.botId, senderId: binding.senderId, token: incoming.context_token }, file }]
  assert.deepEqual(calls, expected)
  const journal = (await f.journal.read(owner))!
  await f.journal.write(owner, { ...journal, lastContext: { ...journal.lastContext!, id: '43', token: 'different-context' } })
  const runId = `wechat-${createHash('sha256').update(JSON.stringify([owner.enterpriseId, owner.memberId, journal.bindingId, incoming.message_id])).digest('hex')}`
  const run = new AbortController()
  assert.equal(await service.sendMedia(async () => file, run.signal, runId), true)
  assert.deepEqual(calls, [...expected, ...expected])
  await assert.rejects(service.sendMedia(async () => { assert.fail('wrong run must not read file') }, run.signal, 'other-run'), /回复上下文已失效/)
  await assert.rejects(service.sendMedia(async () => { run.abort(); return file }, run.signal, runId), { name: 'AbortError' })
  await assert.rejects(service.sendMedia(async () => { f.setGeneration('binding-2'); return file }), /Inactive/)
  assert.deepEqual(calls, [...expected, ...expected])
  assert.deepEqual(f.sends, [])
})

async function approvalFixture(t: TestContext, beforeWrite?: (value: WechatJournal) => void) {
  const f = await fixture(t)
  const service = f.newService({ journal: {
    read: scope => f.journal.read(scope),
    write: (scope, value) => { beforeWrite?.(value); return f.journal.write(scope, value) },
  } })
  t.after(() => service.stop())
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'queued')
  let received!: () => void
  const notice = new Promise<void>(resolve => { received = resolve })
  f.setSend(async () => { received(); return Response.json({ ret: 0 }) })
  const prompt = wechatToolApprovalMessage({ toolName: 'update_scheduled_task', registeredTool: true,
    input: { id: 'internal-task-id', title: '生成并发送“测试”文档', timezone: 'Asia/Shanghai', enabled: false, nextRunAt: null,
      newTime: { firstRunAt: 1796352360000, recurrence: { frequency: 'once', interval: 1 } } } })
  assert.ok(prompt)
  const decision = service.approveRun(f.started[0], prompt, new AbortController().signal)
  await notice
  const [message] = f.sends as Array<{ context_token: string; item_list: { text_item: { text: string } }[] }>
  const summary = message.item_list[0].text_item.text
  assert.match(summary, /^CSEP 操作确认\n修改定时任务「生成并发送“测试”文档」？\n新的计划时间：2026年12月4日 10:46（北京时间）。\n重复规则：仅执行一次。\n此任务当前未启用，修改不会启用它。/u)
  assert.doesNotMatch(summary, /update_scheduled_task|internal-task-id|1796352360000|nextRunAt/u)
  assert.equal(message.context_token, incoming.context_token)
  const code = /确认 ([1-9][0-9]{2})」/u.exec(summary)?.[1]
  assert.ok(code)
  assert.ok(summary.endsWith(`回复「确认 ${code}」执行，或回复「取消 ${code}」。2 分钟内有效。`))
  const reply = (id: number, text: string, overrides = {}) => ({ ...incoming, message_id: String(id), context_token: `context-${id}`,
    item_list: [{ type: 1, text_item: { text } }], ...overrides })
  const poll = (...msgs: ReturnType<typeof reply>[]) => f.setPoll(async () => Response.json({ ret: 0, get_updates_buf: 'confirmation-cursor', msgs }))
  return { f, service, decision, code, reply, poll }
}

test('only an exact confirmation from the bound peer approves a task; controls bypass pending model turns', async t => {
  const { f, service, decision, code, reply, poll } = await approvalFixture(t)
  let decisions = 0
  void decision.then(() => { decisions++ })
  const wrongCode = `${code[0] === '0' ? '1' : '0'}${code.slice(1)}`
  const confirmation = reply(46, `确认${code}`)
  poll(reply(43, `确认 ${code}`, { from_user_id: 'different-peer' }), reply(44, '同意'), reply(45, `确认 ${wrongCode}`), confirmation)
  assert.equal(await service.step(), 'received')
  assert.equal(decisions, 0)
  assert.equal(await service.step(), 'sent')
  assert.equal(decisions, 0)
  assert.equal(await service.step(), 'received')
  assert.equal(await decision, true)
  assert.equal(f.started.length, 1)
  await f.finish('completed', 'finished')
  assert.equal(await service.step(), 'sent')
  assert.equal(await service.step(), 'queued')
  await f.finish('completed', 'finished')
  assert.equal(await service.step(), 'sent')
  poll(confirmation, reply(47, `确认 ${code}`), reply(48, '确认 abcdef123456'))
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'sent')
  assert.match(JSON.stringify(f.sends.at(-1)), /已处理或已过期/u)
  assert.equal(await service.step(), 'sent')
  assert.match(JSON.stringify(f.sends.at(-1)), /已处理或已过期/u)
  assert.equal(decisions, 1)
  assert.equal(f.started.length, 2)
})

test('WeChat cancellation denies the task and does not become a model turn', async t => {
  const { f, service, decision, code, reply, poll } = await approvalFixture(t)
  const fullWidthCode = code.replace(/\d/gu, digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0))
  poll(reply(43, `取消\u3000${fullWidthCode}`))
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'sent')
  assert.equal(await decision, false)
  assert.match(JSON.stringify(f.sends.at(-1)), /已取消该操作。/u)
  assert.equal(f.started.length, 1)
})

test('a task approval is bound to its own incoming message and aborts on revocation', async t => {
  const f = await fixture(t)
  const service = f.newService()
  t.after(() => service.stop())
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'queued')
  const signal = new AbortController()
  assert.equal(await service.approveRun('wrong-run', '修改文件', signal.signal), false)
  const request = async (summary: string, signal: AbortSignal) => {
    let notified!: () => void
    const notice = new Promise<void>(resolve => { notified = resolve })
    f.setSend(async () => { notified(); return Response.json({ ret: 0 }) })
    const result = service.approveRun(f.started[0], summary, signal)
    await notice
    const message = f.sends.at(-1) as { context_token: string; item_list: { text_item: { text: string } }[] }
    assert.equal(message.context_token, incoming.context_token)
    assert.ok(message.item_list[0].text_item.text.includes(summary))
    const code = /确认 ([1-9][0-9]{2})」/u.exec(message.item_list[0].text_item.text)?.[1]
    assert.ok(code)
    return { result, code }
  }
  const first = await request('修改文件：notes.md', signal.signal)
  const poll = (...messages: [string, string][]) => f.setPoll(async () => Response.json({ ret: 0, get_updates_buf: 'approval-cursor',
    msgs: messages.map(([id, code]) => ({ ...incoming, message_id: id, item_list: [{ type: 1, text_item: { text: `确认 ${code}` } }] })) }))
  poll(['43', first.code])
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'received')
  assert.equal(await first.result, true)
  const second = await request('创建定时任务：日报', signal.signal)
  assert.notEqual(second.code, first.code)
  poll(['44', first.code], ['45', second.code])
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'sent')
  signal.abort()
  assert.equal(await second.result, false)
  assert.equal(await service.step(), 'sent')
  assert.equal(f.started.length, 1)
})

test('an uncommitted confirmation cannot approve a task', async t => {
  const { service, decision, code, reply, poll } = await approvalFixture(t, value => {
    if (value.entries.some(entry => entry.id === '43' && entry.state === 'dropped')) throw new Error('Synthetic write failure')
  })
  poll(reply(43, `确认 ${code}`))
  assert.equal(await service.step(), 'received')
  await assert.rejects(service.step(), /Synthetic write failure/)
  service.stop()
  assert.equal(await decision, false)
})

test('a binding change during confirmation consumption denies the task', async t => {
  const { f, service, decision, code, reply, poll } = await approvalFixture(t, value => {
    if (value.entries.some(entry => entry.id === '43' && entry.state === 'dropped')) f.setGeneration('binding-2')
  })
  poll(reply(43, `确认 ${code}`))
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'inactive')
  service.stop()
  assert.equal(await decision, false)
})

test('expired and stopped approvals deny the task even when the user had the correct code', async t => {
  const { f, service, decision, code, reply, poll } = await approvalFixture(t)
  t.mock.method(Date, 'now', () => new Date().getTime() + 121_000)
  poll(reply(43, `确认 ${code}`))
  assert.equal(await service.step(), 'received')
  assert.equal(await service.step(), 'sent')
  service.stop()
  assert.equal(await decision, false)
  assert.equal(f.started.length, 1)
})

test('failed queue acknowledgement and failed send acknowledgement are both safe across restart', async t => {
  const f = await fixture(t)
  let service = f.newService({ journal: {
    read: scope => f.journal.read(scope), write: (scope, value) => value.entries.some(e => e.state === 'queued' || e.state === 'sent')
      ? Promise.reject(new Error('write interrupted')) : f.journal.write(scope, value),
  } })
  assert.equal(await service.step(), 'received')
  await assert.rejects(service.step(), /write interrupted/)
  assert.equal(f.started.length, 1)
  await f.finish('completed', 'Final result')
  await assert.rejects(service.step(), /write interrupted/)
  assert.equal(f.sends.length, 1)
  service.stop(); service = f.newService()
  assert.equal(await service.step(), 'uncertain')
  assert.equal(await service.step(), 'idle')
  assert.equal(f.started.length, 1); assert.equal(f.sends.length, 1)
})

test('failed run with saved assistant text cannot send a partial reply', async t => {
  const f = await fixture(t)
  const service = f.newService()
  assert.equal(await service.step(), 'received'); assert.equal(await service.step(), 'queued')
  await f.finish('failed', 'Partial output')
  assert.equal(await service.step(), 'dropped'); assert.deepEqual(f.sends, [])
})

test('a terminal queue failure without a run record does not wait forever or send', async t => {
  const f = await fixture(t)
  const service = f.newService()
  assert.equal(await service.step(), 'received')
  f.failNextStart()
  assert.equal(await service.step(), 'queued')
  assert.equal(await service.step(), 'dropped')
  assert.deepEqual(f.started, []); assert.deepEqual(f.sends, [])
})

test('disconnect or account change fences pending work and does not allow old generation to resume', async t => {
  const f = await fixture(t)
  const service = f.newService()
  assert.equal(await service.step(), 'received')
  f.setOwner({ ...owner, enterpriseId: 'other' })
  assert.equal(await service.step(), 'inactive'); assert.deepEqual(f.started, [])
  f.setOwner(owner)
  assert.equal(await service.step(), 'queued')
  await f.finish('completed', 'Do not send after unlink')
  await service.disconnect()
  assert.equal(await f.newService().step(), 'inactive')
  const journal = await f.journal.read(owner)
  assert.equal(journal?.status, 'disconnected'); assert.equal(journal.cursor, ''); assert.deepEqual(journal.entries, [])
  assert.deepEqual(f.sends, [])
})

test('generation change during poll prevents late cursor or message writes', async t => {
  const f = await fixture(t)
  let release!: (response: Response) => void
  let notify!: () => void
  const waiting = new Promise<void>(resolve => { notify = resolve })
  f.setPoll(() => new Promise(resolve => { release = resolve; notify() }))
  const service = f.newService()
  const pending = service.step()
  await waiting
  f.setGeneration('binding-2')
  release(Response.json({ ret: 0, get_updates_buf: 'stale', msgs: [incoming] }))
  assert.equal(await pending, 'inactive')
  assert.equal(await f.journal.read(owner), undefined)
})

test('a failed inbox commit does not advance the external cursor or enqueue uncommitted text', async t => {
  const f = await fixture(t)
  const crashing = f.newService({ journal: {
    read: scope => f.journal.read(scope), write: async () => { throw new Error('commit failed') },
  } })
  await assert.rejects(crashing.step(), /commit failed/)
  assert.equal(await f.journal.read(owner), undefined)
  assert.deepEqual(f.started, [])
  crashing.stop()
  assert.equal(await f.newService().step(), 'received')
  assert.deepEqual(f.reads, ['', ''])
  assert.equal((await f.journal.read(owner))?.cursor, 'cursor-test')
})

test('binding change after the send intent is written prevents the outbound request', async t => {
  const f = await fixture(t)
  const service = f.newService({ journal: {
    read: scope => f.journal.read(scope), write: async (scope, value) => {
      await f.journal.write(scope, value)
      if (value.entries.some(entry => entry.state === 'sending')) f.setGeneration('binding-2')
    },
  } })
  assert.equal(await service.step(), 'received'); assert.equal(await service.step(), 'queued')
  await f.finish('completed', 'Do not send')
  assert.equal(await service.step(), 'inactive')
  assert.deepEqual(f.sends, [])
})

test('unknown send status is not retried; vendor expiry survives the next channel instance', async t => {
  const f = await fixture(t)
  let service = f.newService()
  assert.equal(await service.step(), 'received'); assert.equal(await service.step(), 'queued')
  await f.finish('completed', 'Done')
  f.setSend(async () => new Response(''))
  assert.equal(await service.step(), 'uncertain')
  assert.equal(f.sends.length, 1)
  f.setPoll(async () => Response.json({ errcode: -14 }))
  assert.equal(await service.step(), 'rebind')
  service.stop(); service = f.newService()
  assert.equal(await service.step(), 'rebind')
  assert.equal(f.reads.length, 2); assert.equal(f.sends.length, 1)
})
