import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { WechatChannel, type WechatChannelStatus } from './wechat-channel'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('backs off with a cap, resets after recovery and halts on credential expiry', async () => {
  let calls = 0, conversationStops = 0
  const waits: number[] = [], statuses: WechatChannelStatus[] = []
  const expiry = deferred<void>()
  const channel = new WechatChannel({ inbox: {
    async step() {
      if (++calls <= 9 || calls === 11) throw new Error('transient')
      return calls === 10 ? 'idle' : 'rebind'
    }, stop() {}, async disconnect() {},
  }, stopConversation() { conversationStops++ }, jitter: () => 1,
  wait: async delay => { waits.push(delay) },
  onStatus(status) { statuses.push(status); if (status === 'rebind') expiry.resolve() } })
  channel.start(); channel.start()
  await expiry.promise
  assert.equal(calls, 12)
  assert.equal(conversationStops, 1)
  assert.deepEqual(waits, [1250, 2500, 5000, 10000, 20000, 40000, 60000, 60000, 60000, 250, 1250])
  assert.deepEqual(statuses, ['retrying', 'online', 'retrying', 'rebind'])
  channel.start()
  assert.equal(calls, 12)
  await channel.stop()
})

test('disconnect waits for the old poll and journal cleanup before reporting stopped', async () => {
  const poll = deferred<'inactive'>(), cleanup = deferred<void>()
  let started = 0, stopped = 0, disconnects = 0
  const channel = new WechatChannel({ inbox: {
    step() { started++; return poll.promise },
    stop() { assert.fail('disconnect owns inbox cancellation') },
    disconnect() { disconnects++; return cleanup.promise },
  }, stopConversation() { stopped++ } })
  channel.start()
  let completed = false
  const closing = channel.disconnect()
  assert.equal(channel.disconnect(), closing)
  void closing.then(() => { completed = true })
  cleanup.resolve()
  await Promise.resolve()
  assert.equal(completed, false)
  assert.deepEqual([started, stopped, disconnects], [1, 1, 1])
  poll.resolve('inactive')
  await closing
  assert.equal(completed, true)
  channel.start()
  assert.equal(started, 1)
})
