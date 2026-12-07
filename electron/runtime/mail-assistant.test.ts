import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:net'
import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { ConnectorStore } from '../data/connector-store'
import { ScopePath } from '../data/scope-path'
import { attachConnectorTools } from '../pi/sdk/pi-connector-tools'
import { toolApprovalSummaryMessage } from '../../src/shared/tool-approval'
import { MailApi } from './mail-assistant-api'
import { mailRequest } from './mail-assistant-command'
import { MailAssistantWorkspaceRuntime } from './mail-assistant-workspace'

const owner = { enterpriseId: 'e', memberId: 'm' }
const credentials = { email: 'test@163.com', authorizationCode: 'fixture-private-code' }
const send = { args: ['message', 'send', '--json', JSON.stringify({ to: ['recipient@example.com'], subject: 'Hello', text: 'Message body' })] }

test('verification reports the failed protocol and reason without exposing server details', async () => {
  for (const [stage, flags, expected] of [
    ['IMAP', { code: 'SELF_SIGNED_CERT_IN_CHAIN' }, /IMAP 收件服务器的证书不受信任/],
    ['SMTP', { code: 'ECONNECTION', originalCode: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }, /SMTP 发件服务器的证书不受信任/],
    ['IMAP', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, /IMAP 收件服务器的证书与主机名不匹配/],
    ['IMAP', { code: 'CONNECT_TIMEOUT' }, /连接 IMAP 收件服务器超时/],
    ['SMTP', { code: 'EAUTH' }, /SMTP 发件服务验证未通过/],
    ['IMAP', { code: 'ENOTFOUND' }, /无法连接 IMAP 收件服务器/],
  ] as const) {
    const fail = async () => { throw Object.assign(new Error(credentials.authorizationCode), flags) }
    const smtp = nodemailer.createTransport({ host: 'smtp.example.com' })
    const api = new MailApi({
      imap: () => Object.assign(new ImapFlow({ logger: false }), {
        connect: stage === 'IMAP' ? fail : async () => {},
        mailboxOpen: async () => ({ path: 'INBOX', readOnly: true }),
      }),
      smtp: () => Object.assign(smtp, { verify: fail }),
    })
    await assert.rejects(api.verify(credentials, AbortSignal.timeout(5000)), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /fixture-private-code/)
      return true
    })
  }
})

test('validates read-only inbox access during setup and reports a provider rejection during queries', async () => {
  const calls: unknown[] = []
  const account = { email: 'fixture@163.com', authorizationCode: 'fixture-private-code' }
  let opened = false
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => { calls.push('IMAP login') },
      mailboxOpen: async (path: string, options: unknown) => {
        calls.push([path, options])
        if (!opened) throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'EXAMINE Unsafe Login. fixture-private-code' })
        return { path, readOnly: true, uidNext: 1, uidValidity: 7n, exists: 0 }
      },
    }),
    smtp: () => Object.assign(nodemailer.createTransport({ host: 'smtp.example.com' }), {
      verify: async () => { calls.push('SMTP login'); return true },
    }),
  })
  const signal = AbortSignal.timeout(5000)
  const rejected = (error: unknown): boolean => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /邮箱服务拒绝打开文件夹/)
    assert.doesNotMatch(error.message, /fixture-private-code/)
    return true
  }
  await assert.rejects(api.verify(account, signal), rejected)
  assert.deepEqual(calls, ['IMAP login', ['INBOX', { readOnly: true }]])
  const request = { method: 'message.list', data: { folder: 'INBOX', limit: 5 } } as const
  await assert.rejects(api.execute(account, request, signal), rejected)
  opened = true
  await api.verify(account, signal)
  assert.deepEqual(await api.execute(account, request, signal), { folder: 'INBOX', uid_validity: '7', messages: [], next_before_uid: null })
  assert.equal(calls.filter(call => call === 'SMTP login').length, 1)
})

test('lists and searches unread mail when an inbox omits UIDNEXT', async () => {
  const lookup: unknown[] = []
  const searches: unknown[] = []
  let exists = 3
  const api = new MailApi({
    imap: () => Object.assign(new ImapFlow({ logger: false }), {
      connect: async () => {},
      mailboxOpen: async () => ({ uidValidity: 7n, exists }),
      fetchOne: async (range: string, fields: unknown) => { lookup.push([range, fields]); return { uid: 500 } },
      search: async (query: { uid: string }, options: unknown) => {
        searches.push([query, options])
        if (query.uid === '299:498') return [498]
        return searches.length === 2 ? [498, 500] : [498, 499, 500]
      },
      fetchAll: async (range: string) => range.split(',').map(uid => ({ uid: Number(uid), flags: new Set<string>() })),
    }),
    smtp: () => assert.fail('inbox queries use IMAP'),
  })
  const signal = AbortSignal.timeout(5000)
  const list = await api.execute(credentials, mailRequest(['message', 'list', '--json', '{"limit":2}']), signal)
  assert.deepEqual(lookup, [['*', { uid: true }]])
  assert.match(JSON.stringify(list), /"uid":500.*"uid":499.*"next_before_uid":499/)
  const unseen = await api.execute(credentials, mailRequest(['message', 'search', '--json', '{"unread":true}']), signal)
  assert.match(JSON.stringify(unseen), /"uid":500.*"uid":498/)
  await api.execute(credentials, mailRequest(['message', 'list', '--json', '{"before_uid":499,"uid_validity":"7"}']), signal)
  assert.deepEqual(searches, [
    [{ uid: '301:500' }, { uid: true }],
    [{ uid: '301:500', seen: false }, { uid: true }],
    [{ uid: '299:498' }, { uid: true }],
  ])
  assert.equal(lookup.length, 2, 'a valid cursor already provides the upper bound')
  exists = 0
  assert.deepEqual(await api.execute(credentials, mailRequest(['message', 'list', '--json', '{}']), signal),
    { folder: 'INBOX', uid_validity: '7', messages: [], next_before_uid: null })
  assert.equal(lookup.length, 2)
})

test('mail assistant keeps independent scoped credentials and exposes dedicated commands only while connected', async t => {
  const dir = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'mail-assistant-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const encryption = { available: () => true, encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() }
  const store = new ConnectorStore(dir, encryption, 'mail-assistant')
  const qqstore = new ConnectorStore(dir, encryption, 'qqmail')
  await qqstore.write(owner, { saved: 'other connection' })
  const requests: string[] = []
  const runtime = new MailAssistantWorkspaceRuntime({ store, currentScope: () => owner, api: {
    verify: async input => { assert.deepEqual(input, credentials); requests.push('verify') },
    execute: async (_input, request) => { requests.push(request.method); return { text: credentials.authorizationCode } },
  } })
  t.after(() => runtime.cancel())
  await assert.rejects(runtime.connect(owner, { ...credentials, email: 'test@example.com' }))
  await runtime.connect(owner, credentials)
  assert.equal((await runtime.state(owner)).accountLabel, credentials.email)
  assert.equal(await store.read({ ...owner, memberId: 'other' }), undefined)
  const disk = await readFile(join(new ScopePath(dir).ownerRoot(owner), 'connectors', 'mail-assistant.json'), 'utf8')
  assert.doesNotMatch(disk, /test@163.com|fixture-private-code|authorizationCode/)
  const binding = await runtime.binding(owner)
  const tools = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, binding, '.')
  assert.deepEqual(tools.tools.map(tool => tool.name), ['mail_assistant_reference', 'mail_assistant_schema', 'mail_assistant_execute'])
  const decision = tools.evaluateConnectorCommand?.('mail_assistant_execute', send)
  assert.equal(decision?.kind, 'approval')
  assert.match(toolApprovalSummaryMessage({ registeredTool: true, toolName: 'mail_assistant_execute', summary: decision?.kind === 'approval' ? decision.summary : undefined }) ?? '',
    /test@163.com[\s\S]*recipient@example.com[\s\S]*Message body/)
  const list = { args: ['message', 'list', '--json', '{}'] }
  assert.equal(tools.evaluateConnectorCommand?.('mail_assistant_execute', list)?.kind, 'read')
  const execute = tools.tools.find(tool => tool.name === 'mail_assistant_execute')!
  assert.doesNotMatch(JSON.stringify(await execute.execute('read', list, undefined)), /fixture-private-code/)
  const invalid = { args: ['message', 'send', '--json', JSON.stringify({ to: ['one@example.com\r\nBcc: two@example.com'], subject: 'Hello', text: 'Body' })] }
  assert.equal((await execute.execute('invalid', invalid, undefined)).details.isError, true)
  await runtime.disconnect(owner)
  assert.equal((await execute.execute('stale', send, undefined)).details.isError, true)
  assert.equal(await runtime.binding(owner), undefined)
  assert.deepEqual(await qqstore.read(owner), { saved: 'other connection' })
  assert.deepEqual(requests, ['verify', 'message.list'])
})

test('redacts authorization codes from string values without changing the result shape', async () => {
  let record: unknown
  const runtime = new MailAssistantWorkspaceRuntime({
    currentScope: () => owner,
    store: { read: async () => record, write: async (_scope, value) => { record = value } },
    api: { verify: async () => {}, execute: async () => ({ messages: [{ uid: 7, subject: 'code 7' }] }) },
  })
  try {
    await runtime.connect(owner, { ...credentials, authorizationCode: '7' })
    const binding = await runtime.binding(owner)
    const result = await binding!.commands![0].execute(['message', 'list', '--json', '{}'], '.')
    assert.deepEqual(JSON.parse(result.text), { messages: [{ uid: 7, subject: 'code [redacted]' }] })
  } finally { runtime.cancel() }
})

test('custom IMAP and SMTP endpoints refuse authentication without the required STARTTLS upgrade', async t => {
  const commands: string[] = []
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR] fixture\r\n')
    socket.on('data', bytes => {
      const command = bytes.toString()
      commands.push(command)
      socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\n${command.split(' ')[0]} OK done\r\n`)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = { host: '127.0.0.1', port: address.port, security: 'starttls' } as const
  const account = { ...credentials, email: 'test@example.com', servers: { imap: endpoint, smtp: endpoint } }
  const api = new MailApi()
  await assert.rejects(api.verify(account, AbortSignal.timeout(5000)), /无法与 IMAP 收件服务器建立加密连接/)
  assert.doesNotMatch(commands.join(''), /AUTHENTICATE|LOGIN/)
  server.removeAllListeners('connection')
  server.on('connection', socket => {
    socket.on('error', () => {})
    socket.write('220 fixture ESMTP\r\n')
    socket.on('data', bytes => {
      const command = bytes.toString()
      commands.push(command)
      socket.write(command.startsWith('EHLO') ? '250 fixture\r\n' : '502 Unsupported\r\n')
    })
  })
  await assert.rejects(api.execute(account, { method: 'message.send', data: { to: ['recipient@example.com'], subject: 'Test', text: 'Body' } }, AbortSignal.timeout(5000)))
  assert.match(commands.join(''), /STARTTLS/)
  assert.doesNotMatch(commands.join(''), /AUTH PLAIN|AUTH LOGIN|MAIL FROM/)
})
