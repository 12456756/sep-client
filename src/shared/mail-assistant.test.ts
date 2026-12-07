import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailAssistantCredentialsSchema, mailServerPreset } from './mail-assistant'

test('mail assistant supplies encrypted server presets for supported domains', () => {
  for (const [domain, imap, smtp, port] of [
    ['qq.com', 'imap.qq.com', 'smtp.qq.com', 465],
    ['foxmail.com', 'imap.qq.com', 'smtp.qq.com', 465],
    ['163.com', 'imap.163.com', 'smtp.163.com', 465],
    ['126.com', 'imap.126.com', 'smtp.126.com', 465],
    ['gmail.com', 'imap.gmail.com', 'smtp.gmail.com', 465],
    ['icloud.com', 'imap.mail.me.com', 'smtp.mail.me.com', 587],
    ['me.com', 'imap.mail.me.com', 'smtp.mail.me.com', 587],
  ] as const) {
    const preset = mailServerPreset(`User@${domain.toUpperCase()}`)
    assert.deepEqual(preset?.servers, {
      imap: { host: imap, port: 993, security: 'tls' },
      smtp: { host: smtp, port, security: port === 587 ? 'starttls' : 'tls' },
    })
  }
  assert.equal(mailAssistantCredentialsSchema.parse({ email: 'User@gmail.com', authorizationCode: 'abcd efgh ijkl mnop' }).authorizationCode, 'abcdefghijklmnop')
})

test('custom domains require both validated server endpoints and encrypted transport', () => {
  const input = {
    email: 'User@Example.com', authorizationCode: 'sample-code',
    servers: { imap: { host: 'IMAP.example.com', port: 143, security: 'starttls' }, smtp: { host: 'smtp.example.com', port: 465, security: 'tls' } },
  }
  assert.equal(mailAssistantCredentialsSchema.parse(input).servers?.imap.host, 'imap.example.com')
  assert.equal(mailAssistantCredentialsSchema.parse(input).email, 'User@example.com')
  for (const imap of [
    { ...input.servers.imap, host: 'https://imap.example.com' },
    { ...input.servers.imap, port: 65536 },
    { ...input.servers.imap, security: 'plain' },
  ]) assert.equal(mailAssistantCredentialsSchema.safeParse({ ...input, servers: { ...input.servers, imap } }).success, false)
  assert.equal(mailAssistantCredentialsSchema.safeParse({ ...input, servers: undefined }).success, false)
})
