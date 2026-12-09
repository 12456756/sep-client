import * as assert from 'node:assert/strict'
import { it } from 'node:test'
import { PublicBrowserReadScheduler } from './pi-public-browser-tool'

type ReadPage = ConstructorParameters<typeof PublicBrowserReadScheduler>[0]
type PageResult = Awaited<ReturnType<ReadPage>>

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function successfulPage(url: string): PageResult {
  return { status: 'ok', title: 'Fixture', text: 'Public page text', finalUrl: url }
}

function controlledReader() {
  type PageRead = { signal: AbortSignal; complete: (result?: PageResult) => void }
  const visits: string[] = []
  const pages = new Map<string, ReturnType<typeof deferred<PageRead>>>()
  const page = (url: string) => {
    let started = pages.get(url)
    if (!started) {
      started = deferred<PageRead>()
      pages.set(url, started)
    }
    return started
  }
  const readPage: ReadPage = (url, signal) => {
    visits.push(url)
    return new Promise<PageResult>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      page(url).resolve({ signal, complete: (result = successfulPage(url)) => {
        signal.removeEventListener('abort', abort)
        resolve(result)
      } })
      if (signal.aborted) abort()
    })
  }
  return { readPage, visits, started: (url: string) => page(url).promise }
}

it('runs two pages per conversation concurrently within the shared limit', { timeout: 3_000 }, async t => {
  const reader = controlledReader()
  const scheduler = new PublicBrowserReadScheduler(reader.readPage)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const urlsA = ['https://a-one.test/', 'https://a-two.test/', 'https://a-three.test/']
  const urlsB = ['https://b-one.test/', 'https://b-two.test/']
  const urlC = 'https://c-one.test/'
  const batchA = scheduler.readBatch('a', urlsA, controller.signal)
  const batchB = scheduler.readBatch('b', urlsB, controller.signal)
  const batchC = scheduler.readBatch('c', [urlC], controller.signal)

  const [firstA, secondA, firstB, secondB] = await Promise.all(
    [...urlsA.slice(0, 2), ...urlsB].map(reader.started),
  )
  assert.deepEqual(new Set(reader.visits), new Set([...urlsA.slice(0, 2), ...urlsB]))
  assert.equal(reader.visits.length, 4)

  secondB.complete()
  const firstC = await reader.started(urlC)
  assert.equal(reader.visits.includes(urlsA[2]), false, 'A still has both its slots occupied')
  firstC.complete()
  firstA.complete()
  const lastA = await reader.started(urlsA[2])
  lastA.complete()
  secondA.complete()
  firstB.complete()

  const results = await Promise.all([batchA, batchB, batchC])
  assert.deepEqual(results.map(batch => batch.map(({ url, status }) => [url, status])),
    [urlsA, urlsB, [urlC]].map(batch => batch.map(url => [url, 'ok'])))
})

it('returns a successful sibling when a page times out', { timeout: 3_000 }, async t => {
  const reader = controlledReader()
  const timeoutMs = 100
  const scheduler = new PublicBrowserReadScheduler(reader.readPage, { timeoutMs })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const slowUrl = 'https://slow.test/'
  const fastUrl = 'https://fast.test/'
  const pending = scheduler.readBatch('chat', [slowUrl, fastUrl], controller.signal)

  const [slow, fast] = await Promise.all([reader.started(slowUrl), reader.started(fastUrl)])
  fast.complete()

  const results = await pending
  assert.deepEqual(results.map(({ url, status }) => [url, status]), [[slowUrl, 'timeout'], [fastUrl, 'ok']])
  assert.equal(slow.signal.aborted, true)
  assert.equal(fast.signal.aborted, false)
})

it('cancels only the active and queued pages of the requesting conversation', { timeout: 3_000 }, async t => {
  const reader = controlledReader()
  const scheduler = new PublicBrowserReadScheduler(reader.readPage)
  const controllerA = new AbortController()
  const controllerB = new AbortController()
  t.after(() => {
    controllerA.abort()
    controllerB.abort()
  })
  const urlsA = ['https://a-one.test/', 'https://a-two.test/', 'https://a-queued.test/']
  const urlsB = ['https://b-one.test/', 'https://b-two.test/']
  const batchA = scheduler.readBatch('a', urlsA, controllerA.signal)
  const batchB = scheduler.readBatch('b', urlsB, controllerB.signal)
  const [firstA, secondA, firstB, secondB] = await Promise.all(
    [...urlsA.slice(0, 2), ...urlsB].map(reader.started),
  )

  controllerA.abort()
  assert.deepEqual((await batchA).map(({ url, status }) => [url, status]),
    urlsA.map(url => [url, 'cancelled']))
  assert.equal(reader.visits.includes(urlsA[2]), false)
  assert.equal(firstA.signal.aborted, true)
  assert.equal(secondA.signal.aborted, true)
  assert.equal(firstB.signal.aborted, false)
  assert.equal(secondB.signal.aborted, false)

  firstB.complete()
  secondB.complete()
  assert.deepEqual((await batchB).map(({ status }) => status), ['ok', 'ok'])
})

it('serializes a site across conversations and shares its Retry-After cooldown', { timeout: 3_000 }, async t => {
  const reader = controlledReader()
  let now = 1_000
  const scheduler = new PublicBrowserReadScheduler(reader.readPage, { now: () => now, defaultCooldownMs: 1_000 })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const initialUrl = 'https://shared.test/first'
  const queuedUrl = 'https://www.shared.test/second'
  const independentUrl = 'https://independent.test/'
  const probeUrl = 'https://www.shared.test/probe'
  const batchA = scheduler.readBatch('a', [initialUrl], controller.signal)
  const first = await reader.started(initialUrl)
  const batchB = scheduler.readBatch('b', [queuedUrl, independentUrl], controller.signal)
  const independent = await reader.started(independentUrl)
  assert.deepEqual(reader.visits, [initialUrl, independentUrl])

  first.complete({ status: 'rate-limited', origin: 'https://shared.test', retryAfterMs: 5_000 })
  independent.complete()
  assert.equal((await batchA)[0].status, 'rate-limited')
  assert.deepEqual((await batchB).map(({ status }) => status), ['rate-limited', 'ok'])

  now += 4_999
  assert.equal((await scheduler.readBatch('c', [probeUrl], controller.signal))[0].status, 'rate-limited')
  assert.deepEqual(reader.visits, [initialUrl, independentUrl])

  now++
  const recovered = scheduler.readBatch('c', [probeUrl], controller.signal)
  const probe = await reader.started(probeUrl)
  probe.complete()
  assert.equal((await recovered)[0].status, 'ok')
})
