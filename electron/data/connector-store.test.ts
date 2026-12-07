import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { ConnectorStore } from './connector-store'
import { ConnectorStorageError } from '../errors/connector-storage-error'
import { ScopePath } from './scope-path'

test('connector storage encrypts credentials, isolates owner and clears without plaintext backups', async () => {
  const base = process.env.CSEP_TEST_TEMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'oauth-store-'))
  const key = randomBytes(32)
  const store = new ConnectorStore(dir, {
    available: () => true,
    encrypt: value => { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64') },
    decrypt: value => { const data = Buffer.from(value, 'base64'); const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); cipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8') },
  })
  const owner = { enterpriseId: 'a', memberId: 'member' }
  const value = { access_token: 'fixture-sensitive-token' }
  await store.write(owner, value)
  assert.deepEqual(await store.read(owner), value)
  assert.equal(await store.read({ ...owner, memberId: 'other' }), undefined)
  assert.equal(await store.read({ ...owner, enterpriseId: 'other' }), undefined)
  const path = join(new ScopePath(dir).ownerRoot(owner), 'connectors', 'dingtalk.json')
  const before = await readFile(path, 'utf8')
  assert.doesNotMatch(before, /fixture-sensitive-token|access_token/)
  const wrongKey = new ConnectorStore(dir, {
    available: () => true, encrypt: () => '',
    decrypt: () => { throw new Error('fixture-sensitive-token') },
  })
  await assert.rejects(wrongKey.read(owner), error => {
    assert.ok(error instanceof ConnectorStorageError)
    assert.equal(error.reason, 'decrypt')
    assert.doesNotMatch(String(error), /fixture-sensitive-token/)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal(await readFile(path, 'utf8'), before)
  const badPayload = new ConnectorStore(dir, { available: () => true, encrypt: () => '', decrypt: () => '{broken' })
  await assert.rejects(badPayload.read(owner), error => error instanceof ConnectorStorageError && error.reason === 'payload')
  const encryptFails = new ConnectorStore(dir, {
    available: () => true, decrypt: () => '',
    encrypt: () => { throw new Error('encryption failed') },
  })
  await assert.rejects(encryptFails.write(owner, value), error => error instanceof ConnectorStorageError && error.reason === 'encrypt')
  assert.equal(await readFile(path, 'utf8'), before)
  const blockedOwner = { ...owner, memberId: 'blocked' }
  const blockedFile = join(new ScopePath(dir).ownerRoot(blockedOwner), 'connectors', 'dingtalk.json')
  await mkdir(blockedFile, { recursive: true })
  await assert.rejects(store.read(blockedOwner), error => error instanceof ConnectorStorageError && error.reason === 'read')
  await assert.rejects(store.write(blockedOwner, value), error => error instanceof ConnectorStorageError && error.reason === 'write')
  await store.write(owner, null)
  assert.equal(await store.read(owner), null)
  await assert.rejects(readFile(path + '.bak'))
  await writeFile(path, '{broken')
  await assert.rejects(store.read(owner), error => error instanceof ConnectorStorageError && error.reason === 'envelope')
  const unavailable = new ConnectorStore(dir, { available: () => false, encrypt: () => '', decrypt: () => '' })
  await assert.rejects(unavailable.write(owner, value), error => error instanceof ConnectorStorageError && error.reason === 'unavailable')
  await assert.rejects(unavailable.read(owner), error => error instanceof ConnectorStorageError && error.reason === 'unavailable')
})
