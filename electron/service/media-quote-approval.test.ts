import * as assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MEDIA_QUOTE_CONFIRMATION } from '../../src/shared/media-quote-confirmation'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import { ScopePath } from '../data/scope-path'
import { MediaQuotePreferenceStore } from '../data/media-quote-preference-store'
import { MediaQuoteApproval, MediaQuoteDeclined } from './media-quote-approval'

test('quote preference defaults off, persists across service restarts and is isolated by enterprise member', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-quote-pref-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const owner = { enterpriseId: 'org', memberId: 'user' }
  let scope = owner
  const open = () => new MediaQuoteApproval({ source: { currentScope: () => scope }, revision: () => 1,
    store: new MediaQuotePreferenceStore(new ScopePath(dir)), request: async () => assert.fail('No approval expected') })
  assert.equal(await open().preference({ type: 'get' }), false)
  assert.equal(await open().preference({ type: 'set', enabled: true }), true)
  assert.equal(await open().preference({ type: 'get' }), true)
  for (const other of [{ ...owner, memberId: 'other' }, { ...owner, enterpriseId: 'other' }]) {
    scope = other
    assert.equal(await open().preference({ type: 'get' }), false)
  }
  scope = owner
  assert.equal(await open().preference({ type: 'set', enabled: false }), false)
  assert.equal(await open().preference({ type: 'get' }), false)
})

test('only enabled nonzero quotes request confirmation, and denial, expiry, abort or account changes cannot authorize', async () => {
  const scope = { enterpriseId: 'org', memberId: 'user' }
  const ids = { taskId: 'task', runId: 'run', subscriptionId: 'sub' }
  const signal = new AbortController().signal
  const quote = { kind: 'image' as const, amount: '0.900000', currency: 'CNY', count: 2, expiresAt: Date.now() + 60_000 }
  const requests: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>[] = []
  let enabled = false, approve = true, revision = 0, reason = 'user_response'
  let duringApproval = () => {}
  const service = new MediaQuoteApproval({ source: { currentScope: () => scope }, revision: () => revision,
    store: { read: async () => enabled, write: async () => {} }, request: async request => {
      requests.push(request)
      duringApproval()
      return { approved: approve, reason }
    } })
  assert.equal(await service.confirm(scope, ids, quote, signal), false)
  enabled = true
  assert.equal(await service.confirm(scope, ids, { ...quote, amount: '0.000000' }, signal), false)
  assert.equal(await service.confirm(scope, ids, { ...quote, currency: 'MOCK' }, signal), false)
  await assert.rejects(service.confirm(scope, ids, { ...quote, expiresAt: Date.now() - 1 }, signal), { code: 'QUOTE_EXPIRED' })
  assert.deepEqual(requests, [])
  assert.equal(await service.confirm(scope, ids, quote, signal), true)
  assert.deepEqual(requests[0], { ...ids, toolName: MEDIA_QUOTE_CONFIRMATION, registeredTool: true, expiresAt: quote.expiresAt,
    input: { kind: 'image', amount: '0.900000', currency: 'CNY', count: 2 } })
  approve = false
  await assert.rejects(service.confirm(scope, ids, quote, signal), MediaQuoteDeclined)
  reason = 'timeout'
  await assert.rejects(service.confirm(scope, ids, quote, signal), { code: 'MEDIA_QUOTE_APPROVAL_TIMEOUT' })
  reason = 'request_delivery_failed'
  await assert.rejects(service.confirm(scope, ids, quote, signal), { code: 'MEDIA_QUOTE_APPROVAL_UNAVAILABLE' })
  approve = true
  duringApproval = () => { revision++ }
  await assert.rejects(service.confirm(scope, ids, quote, signal), { code: 'AUTH_REQUIRED' })
  const abort = new AbortController()
  duringApproval = () => { abort.abort() }
  await assert.rejects(service.confirm(scope, ids, quote, abort.signal), { name: 'AbortError' })
})
