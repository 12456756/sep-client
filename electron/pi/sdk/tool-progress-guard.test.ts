import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ToolProgressGuard, UncertainToolWrites, toolOperationKey } from './tool-progress-guard'

test('repeat detection canonicalizes object keys and lets recoverable batches continue', () => {
  const a = toolOperationKey('read', { path: 'a', flags: { x: true, y: 1 } })
  const same = toolOperationKey('read', { flags: { y: 1, x: true }, path: 'a' })
  const different = toolOperationKey('read', { path: 'b' })
  assert.equal(a, same)
  const guard = new ToolProgressGuard()
  assert.equal(guard.observe([a]), false)
  assert.equal(guard.observe([same]), true)
  guard.reset()
  assert.equal(guard.observe([a]), false)
  assert.equal(guard.observe([different]), false)
  assert.equal(guard.observe([different, undefined]), false)
  assert.equal(guard.observe([different, undefined]), false)
})

test('blocks a second connector write while pending or unconfirmed, not after a definite result', async () => {
  const writes = new UncertainToolWrites()
  const key = toolOperationKey('write', { a: 1, b: 2 })
  const same = toolOperationKey('write', { b: 2, a: 1 })
  let finish!: (result: string) => void
  const deferred = new Promise<string>(resolve => { finish = resolve })
  const uncertain = (result: string) => result === 'uncertain'
  const blocked = () => 'blocked'
  const pending = writes.run(key, blocked, () => deferred, uncertain)
  const mustNotCall = async () => assert.fail('duplicate dispatch')
  assert.equal(await writes.run(same, blocked, mustNotCall, uncertain), 'blocked')
  finish('uncertain')
  assert.equal(await pending, 'uncertain')
  assert.equal(await writes.run(same, blocked, mustNotCall, uncertain), 'blocked')
  const different = toolOperationKey('write', { a: 1, b: 3 })
  assert.equal(await writes.run(different, blocked, async () => 'not-executed', uncertain), 'not-executed')
  assert.equal(await writes.run(different, blocked, async () => 'receipt', uncertain), 'receipt')
})
