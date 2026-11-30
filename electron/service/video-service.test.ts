import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { MockVideoMediaGateway, MOCK_VIDEO_BYTES, MOCK_VIDEO_SHA256, type MockVideoScenario } from '../data/mock-video-media-gateway'
import { VideoStore } from '../data/video-store'
import { VideoFiles } from '../data/video-files'
import { VideoService } from './video-service'
import type { LocalVideoJob, VideoScope } from '../domain/video-media'
import { videoDefaultRecoveryExclusions, videoSubmissionRejected } from '../domain/video-media'
import type { VideoGatewayPort, VideoReceipt } from '../../src/shared/video-media'
import { ScopePath, encodeTaskScopeSegment } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { SepRealVideoGateway } from '../data/sep-video-media-gateway'
import { mediaGenerationState } from '../../src/shared/media-execution'

const scope: VideoScope = { enterpriseId: 'enterprise-a', memberId: 'member-a', subscriptionId: 'subscription-a' }
const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
function input() {
  return { profileId: 'mock-video-from-image', configVersion: 'mock-video-v1', operation: 'image-to-video' as const, referenceIds: ['reference-a'],
    creativeBrief: 'Product animation', parameters: { durationSeconds: 5, aspectRatio: '9:16', resolution: '720p' as const, frameRate: 24, audio: false, outputFormat: 'video/mp4' as const } }
}
async function fixture(scenario: MockVideoScenario = 'success', now?: () => number) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'sep-video-service-'))
  directories.push(directory)
  const root = join(directory, 'user-data')
  const store = new VideoStore(root)
  const gateway = new MockVideoMediaGateway(scenario)
  const service = new VideoService({ scope, store, gateway, now })
  const rebuilt = (port: VideoGatewayPort = gateway) => new VideoService({ scope, store: new VideoStore(root), gateway: port, now })
  const task = join(new ScopePath(root).ownerRoot(scope), 'video', 'v1', encodeTaskScopeSegment(scope.subscriptionId, 'subscriptionId'), 'tasks', 'task-a')
  return { directory, root, task, store, gateway, service, rebuilt }
}

async function finish(service: VideoService, job: LocalVideoJob): Promise<LocalVideoJob> {
  for (let poll = 0; poll < 4 && job.receipt && ['QUEUED', 'RUNNING'].includes(job.receipt.status); poll++) {
    job = await service.resume(job.taskId, job.jobId)
  }
  assert.equal(job.receipt?.status, 'SUCCEEDED')
  return job
}

describe('VideoService mock submission, disk recovery and original delivery', () => {
  it('persists and recovers a CNY-only V3 video job without resubmitting', async () => {
    const f = await fixture()
    const requestedSpec = { durationSeconds: 4, resolution: '480p', aspectRatio: '16:9' }
    const generation = { ...input(), profileId: 'seedance-2-0', protocolVersion: 3 as const, specRevision: 1, requestedSpec, parameters: requestedSpec,
      parameterSources: { durationSeconds: 'user', resolution: 'user', aspectRatio: 'model' } as const }
    const billingDimensions = { model: 'seedance-2-0', operation: generation.operation, durationSeconds: 4, resolution: '480p' }
    const funding = { paymentMode: 'ENTERPRISE_ONLY', creditCny: '1.000000', memberWalletCny: '0.000000', personalCny: '0.000000' }
    const spec = { protocolVersion: 3, semanticHashVersion: 3, specRevision: 1, effectiveSpec: requestedSpec, billingDimensions }
    const requests: string[] = []
    let clientRequestId: string | undefined
    const gateway = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
      token: async () => 'test-token', fetch: async (url, init) => {
        const path = new URL(String(url)).pathname
        const endpoint = path.split('/video-real/')[1]
        requests.push(`${init?.method} ${endpoint}`)
        const json = (value: unknown, status: number) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
        if (endpoint === 'quotes') {
          return json({ ...spec, mock: false, quoteId: 'cny-quote', expiresAt: new Date(Date.now() + 60_000).toISOString(),
            semanticSha256: 'a'.repeat(64), pricingStatus: 'quoted', pricingVersion: 'cny-v1',
            amountCny: '1.000000', amountUsd: null, usdToCnyRate: null, billingStatus: 'NOT_RESERVED', funding }, 201)
        }
        if (endpoint === 'requests') {
          const body = JSON.parse(String(init?.body))
          assert.equal(body.quoteId, 'cny-quote')
          clientRequestId = body.clientRequestId
        } else {
          assert.equal(endpoint, 'requests/cny-receipt')
        }
        assert.ok(clientRequestId)
        return json({ ...spec, mock: false, receiptId: 'cny-receipt', clientRequestId,
          profileId: generation.profileId, configVersion: generation.configVersion, operation: generation.operation,
          status: 'RUNNING', pollAfterMs: 2000, outputs: [], deliveryStatus: 'unknown', errorCode: null,
          paymentMode: funding.paymentMode, amountCny: '1.000000', amountUsd: null, billingStatus: 'RESERVED',
          receiptVersion: 2, fileStatus: 'pending',
          execution: { requestId: 'cny-request', taskId: 'cny-task', submissionStatus: 'accepted', generationStatus: 'in_progress',
            isFinal: false, observedAt: Date.now(), statusSource: 'upstream', billing: { status: 'pending', actualCostCny: null } },
          clientActions: { submissionFinished: true, generationFinished: false, shouldPoll: true, pollPurpose: 'generation',
            canStartNewRequest: false, canRetryDownload: false },
          recovery: { canQuery: true, canCancel: false, canDownload: false } }, endpoint === 'requests' ? 202 : 200)
      } })
    const service = new VideoService({ scope, store: f.store, gateway, executionMode: 'real' })
    const job = await service.generate('task-a', generation)
    assert.equal(job.submission, 'RECEIPTED')
    assert.equal(job.quote.amount, '1.000000')
    assert.equal(job.quote.currency, 'CNY')
    assert.equal(job.quote.amountUsd, undefined)
    assert.equal(job.quote.usdToCnyRate, undefined)
    assert.deepEqual(job.quote.funding, funding)
    assert.equal(job.receipt?.mock, false)
    assert.deepEqual(job.receipt && !job.receipt.mock && [job.receipt.amountUsd, job.receipt.paymentMode], [undefined, funding.paymentMode])

    const reopened = new VideoService({ scope, store: new VideoStore(f.root), gateway, executionMode: 'real' })
    const resumed = await reopened.resume('task-a', job.jobId)
    assert.equal(resumed.submission, 'RECEIPTED')
    assert.equal(resumed.receipt?.receiptId, job.receipt?.receiptId)
    assert.equal(resumed.receipt?.status, 'RUNNING')
    assert.deepEqual(requests, ['POST quotes', 'POST requests', 'GET requests/cny-receipt'])
  })

  it('honors the initial receipt polling deadline after restart before its first GET', async context => {
    const f = await fixture()
    const submit = f.gateway.submit.bind(f.gateway), get = f.gateway.getReceipt.bind(f.gateway)
    let notBefore = 0, gets = 0
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      const receipt = await submit(...args)
      notBefore = Date.now() + 1000
      return { ...receipt, pollAfterMs: 1000 }
    })
    context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
      gets++
      assert.ok(Date.now() >= notBefore, 'Initial polling must not bypass the platform wait')
      return get(...args)
    })
    const created = await f.service.generate('task-a', input())
    assert.equal(gets, 0)
    assert.ok(created.nextPollAt! >= notBefore)
    f.service.close()
    const reopened = f.rebuilt()
    context.after(() => reopened.close())
    await reopened.resume('task-a', created.jobId)
    assert.equal(gets, 1)
  })
  for (const status of [400, 401, 403, 409, 422, 429, 500, 502, 503]) it(`restores a stored video HTTP ${status} after restart without replaying creation`, async context => {
    const f = await fixture()
    const submit = f.gateway.submit.bind(f.gateway), get = f.gateway.getReceipt.bind(f.gateway)
    let posts = 0, queries = 0, notBefore = 0
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      assert.equal(++posts, 1, 'A stored request must only recover through GET')
      const receipt = await submit(...args)
      notBefore = Date.now() + (status === 429 ? 80 : 0)
      throw new AppError('SERVICE_UNAVAILABLE', { diagnostic: { httpStatus: status, source: 'upstream',
        sepReceiptId: receipt.receiptId, clientRequestId: receipt.clientRequestId,
        headers: { 'x-sep-receipt-id': receipt.receiptId, 'x-sep-client-request-id': receipt.clientRequestId,
          ...(status === 429 ? { 'retry-after': '0.08' } : {}) }, body: { error: { message: 'Original failure' } } } })
    })
    context.mock.method(f.gateway, 'findReceipt', async () => assert.fail('Use the correlated SEP receipt ID'))
    context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
      queries++
      assert.ok(Date.now() >= notBefore)
      return get(...args)
    })
    const job = await f.service.generate('task-a', input())
    assert.equal(job.trackingStatus, 'ACTIVE')
    f.service.close()
    const reopened = f.rebuilt()
    context.after(() => reopened.close())
    const saved = await finish(reopened, await reopened.resume('task-a', job.jobId))
    assert.equal(saved.saveStatus, 'SAVED')
    assert.equal(saved.rateLimitRetryAt, undefined)
    assert.equal(posts, 1)
    assert.ok(queries > 0)
  })
  it('clears recovered video query errors without losing the original generation failure', async context => {
    const f = await fixture()
    const submit = f.gateway.submit.bind(f.gateway)
    let original: VideoReceipt
    const taskError = { message: 'Original generation failure' }
    const operationError = { status: 429, headers: { 'retry-after': '600' }, body: 'Old query failure' }
    const receipt = (recovered: boolean): VideoReceipt => ({ ...original, mock: false, receiptVersion: 2,
      status: 'FAILED', outputs: [], fileStatus: 'unavailable', billingStatus: recovered ? 'RELEASED' : 'RECONCILING',
      execution: { requestId: 'upstream-original', taskId: 'task-original', submissionStatus: 'accepted', generationStatus: 'failed',
        isFinal: true, observedAt: 1, statusSource: 'upstream', operation: 'query', taskError,
        billing: { status: 'not_charged', actualCostUsd: '0' }, ...(recovered ? {} : { operationError }) },
      clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: !recovered,
        pollPurpose: recovered ? 'none' : 'billing', canStartNewRequest: true, canRetryDownload: false },
      pollAfterMs: recovered ? null : 1, recovery: { canQuery: true, canDownload: false, canCancel: false },
      ...(recovered ? {} : { upstreamError: operationError }) })
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      original = await submit(...args)
      return receipt(false)
    })
    context.mock.method(f.gateway, 'getReceipt', async () => receipt(true))
    const service = new VideoService({ scope, store: f.store, executionMode: 'real', gateway: {
      quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), amount: '0.900000', currency: 'CNY' }),
      submit: f.gateway.submit.bind(f.gateway), getReceipt: f.gateway.getReceipt.bind(f.gateway),
      findReceipt: f.gateway.findReceipt.bind(f.gateway), content: f.gateway.content.bind(f.gateway),
    } })
    context.after(() => service.close())
    const created = await service.generate('task-a', input())
    assert.equal(created.rateLimitRetryAt, undefined)
    const recovered = await service.resume('task-a', created.jobId)
    assert.equal(recovered.receipt?.status, 'FAILED')
    assert.equal(recovered.trackingStatus, 'STOPPED')
    assert.equal(recovered.receipt?.upstreamError, undefined)
    assert.equal(recovered.receipt?.execution?.operationError, undefined)
    assert.deepEqual(recovered.receipt?.execution?.taskError, taskError)
  })

  it('waits through HTTP 429 on video submit and download without changing request identity', async context => {
    const f = await fixture()
    const submit = f.gateway.submit.bind(f.gateway), content = f.gateway.content.bind(f.gateway)
    const identities: string[] = []
    let downloads = 0
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      identities.push(args[0].clientRequestId)
      if (identities.length <= 2) throw new AppError('RATE_LIMITED', { diagnostic: { httpStatus: 429, headers: { 'retry-after': '0.05' } } })
      return submit(...args)
    })
    context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
      if (++downloads <= 2) throw new AppError('RATE_LIMITED', { diagnostic: { httpStatus: 429, body: { retryAfterSeconds: 0.05 } } })
      return content(...args)
    })
    const job = await f.service.generate('task-a', input())
    let saved = await finish(f.service, job)
    for (let attempt = 0; saved.downloadRateLimit?.automatic && attempt < 3; attempt++) {
      await new Promise(resolve => setTimeout(resolve, Math.max(1, saved.downloadRateLimit!.retryAt - Date.now())))
      saved = await f.service.retrySave(saved.taskId, saved.jobId)
    }
    assert.equal(saved.saveStatus, 'SAVED')
    assert.equal(saved.rateLimitRetryAt, undefined)
    assert.equal(new Set(identities).size, 1)
    assert.equal(identities.length, 3)
    assert.equal(downloads, 3)
    assert.equal(f.gateway.calls.quote, 1)
  })
  it('preserves proven video non-submission when a billing lookup returns an unknown receipt', async context => {
    const f = await fixture()
    context.mock.method(f.gateway, 'submit', async () => { throw new AppError('SERVICE_UNAVAILABLE', { details: {
      stage: 'video-submit', submissionState: 'not_submitted', billingState: 'unknown', submissionConfirmedNotSent: true } }) })
    const job = await f.service.generate('task-a', input())
    context.mock.method(f.gateway, 'findReceipt', async () => ({ mock: true, receiptId: 'unconfirmed-receipt',
      clientRequestId: job.request.clientRequestId, profileId: job.request.profileId, configVersion: job.request.configVersion,
      operation: job.request.operation, status: 'SUBMISSION_UNKNOWN', outputs: [], pollAfterMs: 1000, billingStatus: 'MOCK_NOT_CHARGED',
      errorCode: null, recovery: { canQuery: true, canDownload: false, canCancel: false } }))
    const restored = await f.service.resume('task-a', job.jobId)
    assert.equal(videoSubmissionRejected(restored), true)
    assert.equal(restored.submissionFailure?.billingState, 'unknown')
    assert.equal(restored.receipt, null)
  })
  for (const status of [400, 401, 403, 409, 422, 500, 502, 503]) it(`ends a proven video HTTP ${status} rejection across restarts`, async () => {
    const f = await fixture()
    const real = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
      token: async () => 'test-token', fetch: async () => new Response(JSON.stringify({ error: { code: 'INVALID_PARAMETER', source: 'platform',
        requestId: 'sep-rejected', submissionState: 'not_submitted', billingState: 'not_reserved', message: 'Original rejection' } }),
      { status, headers: { 'Content-Type': 'application/json' } }) })
    const gateway: VideoGatewayPort = { quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), amount: '1.000000', currency: 'CNY' }),
      submit: real.submit.bind(real), getReceipt: async () => assert.fail('Must not query a rejected request'),
      findReceipt: async () => assert.fail('Must not recover a rejected request'), content: f.gateway.content.bind(f.gateway) }
    const service = new VideoService({ scope, executionMode: 'real', store: f.store, gateway })
    const job = await service.generate('task-a', input())
    assert.equal(job.trackingStatus, 'STOPPED')
    assert.equal(job.submissionFailure?.submissionState, 'not_submitted')
    assert.equal(job.failure?.httpStatus, status)
    assert.equal(videoSubmissionRejected(job), true)
    const reopened = new VideoService({ scope, executionMode: 'real', store: new VideoStore(f.root), gateway })
    const [restored] = await reopened.recover()
    assert.equal(videoSubmissionRejected(restored), true)
    assert.equal(restored.submissionFailure?.billingState, 'not_reserved')
    service.close(); reopened.close()
  })
  it('restores receipt v2 completed generation, retries original delivery and settles billing independently', async () => {
    const f = await fixture()
    let original: VideoReceipt
    let queries = 0
    const receipt = (available: boolean, settled = false): VideoReceipt => ({ ...original, mock: false,
      status: available ? 'SUCCEEDED' : 'RUNNING', outputs: available ? original.outputs : [],
      billingStatus: settled ? 'SETTLED' : 'RECONCILING', receiptVersion: 2,
      execution: { requestId: 'upstream-original', taskId: 'original-task', submissionStatus: 'accepted',
        generationStatus: 'completed', isFinal: true, observedAt: 100, statusSource: 'upstream',
        billing: { status: settled ? 'settled' : 'unknown', actualCostUsd: settled ? '0.12' : null } },
      fileStatus: available ? 'available' : 'download_failed',
      clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: !settled,
        pollPurpose: settled ? 'none' : available ? 'billing' : 'delivery', canStartNewRequest: true, canRetryDownload: !available },
      pollAfterMs: settled ? null : 15, recovery: { canQuery: !settled, canDownload: available, canCancel: false } })
    const gateway: VideoGatewayPort = {
      quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), amount: '0.900000', currency: 'CNY' }),
      submit: async (value, signal) => {
        original = await f.gateway.submit(value, signal)
        original = await f.gateway.getReceipt(original.receiptId, signal)
        original = await f.gateway.getReceipt(original.receiptId, signal)
        return receipt(false)
      },
      getReceipt: async () => { queries++; return receipt(true, queries > 1) },
      findReceipt: async () => receipt(false), content: f.gateway.content.bind(f.gateway),
    }
    const service = new VideoService({ scope, store: f.store, gateway, executionMode: 'real' })
    const created = await service.generate('task-a', input())
    assert.equal(created.receipt?.status, 'RUNNING')
    assert.equal(mediaGenerationState(created.receipt!.status, created.receipt!), 'SUCCEEDED')
    assert.equal(created.saveStatus, 'PENDING')
    service.close()
    const reopened = new VideoService({ scope, store: new VideoStore(f.root), gateway, executionMode: 'real' })
    const saved = await reopened.resume('task-a', created.jobId)
    assert.equal(saved.saveStatus, 'SAVED')
    assert.equal(saved.receipt?.billingStatus, 'RECONCILING')
    assert.equal(saved.receipt?.execution?.billing.actualCostUsd, null)
    const settled = await reopened.resume('task-a', created.jobId)
    assert.equal(settled.trackingStatus, 'STOPPED')
    assert.equal(settled.receipt?.billingStatus, 'SETTLED')
    assert.equal(f.gateway.calls.submit, 1)
    assert.equal(f.gateway.calls.quote, 1)
    assert.equal(f.gateway.calls.content, 1)
    reopened.close()
  })
  it('freezes independent-request predecessors without excluding recovery before submission', async () => {
    const f = await fixture()
    const job = await f.service.prepare('task-a', input(), undefined, 'new-run', ['original-job'])
    const reopened = new VideoStore(f.root)
    assert.deepEqual((await reopened.getJob(scope, 'task-a', job.jobId))?.previousUnconfirmedJobIds, ['original-job'])
    assert.equal(videoDefaultRecoveryExclusions(await reopened.listJobs(scope)).size, 0)
    await assert.rejects(reopened.updateJob(scope, 'task-a', job.jobId, previous => ({ ...previous, previousUnconfirmedJobIds: [] })), /identity/)
    await f.service.submit('task-a', job.jobId)
    assert.deepEqual([...videoDefaultRecoveryExclusions(await reopened.listJobs(scope))], ['original-job'])
  })

  it('persists unregistered submit diagnostics across missing-receipt recovery and clears them on confirmation', async context => {
    const f = await fixture()
    const diagnostic = { httpStatus: 502, source: 'upstream', code: 123, body: { error: { code: 123, message: 'Specific rejection',
      details: [{ width: 1300 }] }, sepDiagnostics: [{ stage: 'billing', message: 'Lookup failed' }] }, computeRequestId: 'compute-id' }
    const submit = f.gateway.submit.bind(f.gateway)
    let posts = 0
    context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => {
      posts++
      await submit(...args)
      throw new AppError('SERVICE_UNAVAILABLE', { diagnostic, details: { stage: 'video-submit', businessCode: 'UPSTREAM_TIMEOUT',
        statusCode: 503, requestId: 'req-persisted', source: 'upstream', upstreamMessage: 'Supplier account disabled', rawResponse: 'private raw body' } })
    })
    const missing = context.mock.method(f.gateway, 'findReceipt', async () => null)
    const job = await f.service.generate('task-a', input())
    const reopened = f.rebuilt()
    const [restored] = await reopened.recover()
    assert.equal(restored.error, 'SERVICE_UNAVAILABLE')
    assert.deepEqual(restored.failure, job.failure)
    assert.equal(restored.failure?.businessCode, 'UPSTREAM_TIMEOUT')
    assert.equal(restored.failure?.requestId, 'req-persisted')
    assert.equal(restored.failure?.httpStatus, 503)
    assert.equal(restored.failure?.message, 'Supplier account disabled')
    assert.deepEqual(restored.failure?.diagnostic, diagnostic)
    assert.doesNotMatch(JSON.stringify(restored.failure), /private|rawResponse/)
    await assert.rejects(reopened.submit('task-a', job.jobId), /already/)
    missing.mock.restore()
    const timeout = context.mock.method(f.gateway, 'findReceipt', async () => { throw new DOMException('Query timed out', 'TimeoutError') })
    const queried = await reopened.resume('task-a', job.jobId)
    assert.equal(queried.submission, 'MAYBE_SENT')
    assert.equal(queried.failure?.stage, 'video-query')
    assert.equal(queried.failure?.code, 'NETWORK_TIMEOUT')
    assert.deepEqual((await new VideoStore(f.root).getJob(scope, 'task-a', job.jobId))?.submissionFailure, job.failure)
    timeout.mock.restore()
    const confirmed = await reopened.resume('task-a', job.jobId)
    assert.equal(confirmed.submission, 'RECEIPTED')
    assert.equal(confirmed.failure, undefined)
    assert.equal(confirmed.submissionFailure, undefined)
    assert.deepEqual(confirmed.diagnosticErrors?.entries.map(entry => entry.stage), ['video-submit', 'video-query'])
    assert.equal(confirmed.diagnosticErrors?.entries[0]?.exception.entries[0]?.diagnostic?.computeRequestId, 'compute-id')
    assert.equal(posts, 1)
  })
  for (const [code, status] of [['INSUFFICIENT_FUNDS', 402], ['VIDEO_BUDGET_EXCEEDED', 402], ['QUOTE_EXPIRED', 409], ['VIDEO_CONCURRENCY_LIMIT', 409]] as const) {
    it(`persists definitive ${code} across restarts without querying or resubmitting`, async () => {
      const f = await fixture()
      let submissions = 0
      const rejected = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
        token: async () => 'test-token', fetch: async () => {
          submissions++
          return new Response(JSON.stringify({ error: { code, source: 'platform', requestId: 'req-rejected-1', message: 'private response must not persist' } }),
            { status, headers: { 'Content-Type': 'application/json' } })
        } })
      const gateway: VideoGatewayPort = {
        quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), currency: 'CNY', amount: '28.800000' }),
        submit: rejected.submit.bind(rejected), findReceipt: f.gateway.findReceipt.bind(f.gateway),
        getReceipt: f.gateway.getReceipt.bind(f.gateway), content: f.gateway.content.bind(f.gateway),
      }
      const reopen = () => new VideoService({ scope, executionMode: 'real', store: new VideoStore(f.root), gateway })
      const first = await reopen().generate('task-a', input())
      assert.equal(first.error, code)
      assert.equal(first.trackingStatus, 'STOPPED')
      assert.equal(first.submission, 'MAYBE_SENT')
      assert.equal(first.receipt, null)
      const restored = reopen()
      const [recovered] = await restored.recover()
      assert.deepEqual(recovered, first)
      assert.deepEqual(await restored.resume('task-a', first.jobId), first)
      await assert.rejects(restored.submit('task-a', first.jobId), /already/)
      assert.equal(submissions, 1)
      assert.equal(f.gateway.calls.quote, 1)
      assert.equal(f.gateway.calls.findReceipt, 0)
      assert.equal(f.gateway.calls.getReceipt, 0)
      assert.doesNotMatch(JSON.stringify(first.error), /private/)
    })
  }

  it('preserves a legacy rejection code but keeps querying when the response cannot prove platform rejection', async () => {
    const f = await fixture()
    let submissions = 0
    const rejected = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
      token: async () => 'test-token', fetch: async () => {
        submissions++
        return new Response(JSON.stringify({ error: { code: 'VIDEO_BUDGET_EXCEEDED' } }),
          { status: 402, headers: { 'Content-Type': 'application/json' } })
      } })
    const gateway: VideoGatewayPort = {
      quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), currency: 'CNY', amount: '28.800000' }),
      submit: rejected.submit.bind(rejected), findReceipt: f.gateway.findReceipt.bind(f.gateway),
      getReceipt: f.gateway.getReceipt.bind(f.gateway), content: f.gateway.content.bind(f.gateway),
    }
    const service = new VideoService({ scope, executionMode: 'real', store: f.store, gateway })
    const first = await service.generate('task-a', input())
    assert.equal(first.error, 'VIDEO_BUDGET_EXCEEDED')
    assert.equal(first.trackingStatus, 'INTERRUPTED')
    const restored = new VideoService({ scope, executionMode: 'real', store: new VideoStore(f.root), gateway })
    const [job] = await restored.recover()
    assert.equal(job.error, 'VIDEO_BUDGET_EXCEEDED')
    assert.equal(job.trackingStatus, 'INTERRUPTED')
    assert.equal(job.submission, 'MAYBE_SENT')
    assert.equal(f.gateway.calls.findReceipt, 1)
    assert.equal(submissions, 1)
  })

  it('keeps authorization denial recoverable because funds may already be reserved', async () => {
    const f = await fixture()
    const denied = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
      token: async () => 'test-token', fetch: async () => new Response(JSON.stringify({ error: { code: 'MEDIA_FORBIDDEN', source: 'platform' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }) })
    const real = (value: VideoReceipt): VideoReceipt => ({ ...value, mock: false, billingStatus: 'RESERVED' })
    const gateway: VideoGatewayPort = {
      quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), currency: 'CNY', amount: '28.800000' }),
      submit: async (value, signal) => { await f.gateway.submit(value, signal); return denied.submit(value, signal) },
      findReceipt: async (id, signal) => { const receipt = await f.gateway.findReceipt(id, signal); return receipt && real(receipt) },
      getReceipt: async (id, signal) => real(await f.gateway.getReceipt(id, signal)), content: f.gateway.content.bind(f.gateway),
    }
    const service = new VideoService({ scope, executionMode: 'real', store: f.store, gateway })
    const first = await service.generate('task-a', input())
    assert.equal(first.error, 'MEDIA_FORBIDDEN')
    assert.equal(first.trackingStatus, 'INTERRUPTED')
    await service.recover()
    assert.equal(f.gateway.calls.findReceipt, 1, 'post-reservation authorization errors must reconcile the original receipt')
    const found = await service.resume('task-a', first.jobId)
    assert.equal(found.submission, 'RECEIPTED')
    assert.equal(found.receipt?.billingStatus, 'RESERVED')
    assert.equal(f.gateway.calls.findReceipt, 1)
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('reopens a saved real output and reconciles RESERVED then RECONCILING without regeneration or redownload', async () => {
    const f = await fixture()
    let terminalQueries = 0
    const real = (receipt: VideoReceipt): VideoReceipt => {
      const delivered = receipt.status === 'SUCCEEDED'
      const billingStatus = !delivered || terminalQueries === 1 ? 'RESERVED' : terminalQueries === 2 ? 'RECONCILING' : 'SETTLED'
      return { ...receipt, mock: false, billingStatus, outputs: receipt.outputs.map(output => ({ ...output, width: 1344, height: 768, durationSeconds: 4.458333, frameRate: 24 })),
        recovery: { ...receipt.recovery, canQuery: billingStatus !== 'SETTLED' }, amountCny: '0.900000', amountUsd: '0.12', ...(billingStatus === 'SETTLED' ? { actualCostCny: '0.800000' } : {}) }
    }
    const gateway: VideoGatewayPort = {
      quote: async (request, signal) => ({ ...await f.gateway.quote(request, signal), amount: '0.900000', currency: 'CNY' }),
      submit: async (request, signal) => real(await f.gateway.submit(request, signal)),
      findReceipt: async (id, signal) => { const receipt = await f.gateway.findReceipt(id, signal); return receipt ? real(receipt) : null },
      getReceipt: async (id, signal) => { const receipt = await f.gateway.getReceipt(id, signal); if (receipt.status === 'SUCCEEDED') terminalQueries++; return real(receipt) },
      content: f.gateway.content.bind(f.gateway),
    }
    const reopen = () => new VideoService({ scope, executionMode: 'real', store: new VideoStore(f.root), gateway })
    const service = reopen()
    const original = await service.generate('task-a', input())
    await service.resume('task-a', original.jobId)
    const saved = await service.resume('task-a', original.jobId)
    assert.equal(saved.receipt?.status, 'SUCCEEDED'); assert.equal(saved.receipt?.billingStatus, 'RESERVED')
    assert.equal(saved.saveStatus, 'SAVED'); assert.equal(saved.trackingStatus, 'ACTIVE')
    assert.equal(typeof saved.providerWaitMs, 'number')
    const firstProviderWaitMs = saved.providerWaitMs
    service.close()
    const restored = reopen()
    const [pending] = await restored.recover()
    assert.equal(pending.receipt?.billingStatus, 'RECONCILING'); assert.equal(pending.trackingStatus, 'ACTIVE')
    assert.equal(pending.receipt?.receiptId, saved.receipt?.receiptId)
    const settled = await restored.resume('task-a', original.jobId)
    assert.equal(settled.receipt?.billingStatus, 'SETTLED'); assert.equal(settled.trackingStatus, 'STOPPED')
    assert.equal(settled.providerWaitMs, firstProviderWaitMs)
    assert.equal(settled.receipt?.outputs[0].durationSeconds, 4.458333)
    assert.equal(settled.receipt?.outputs[0].width, 1344); assert.equal(settled.receipt?.outputs[0].height, 768)
    assert.equal(settled.request.parameters.durationSeconds, 5)
    const queries = f.gateway.calls.getReceipt
    await restored.recover()
    assert.equal(f.gateway.calls.getReceipt, queries)
    assert.equal(f.gateway.calls.submit, 1); assert.equal(f.gateway.calls.quote, 1); assert.equal(f.gateway.calls.content, 1)
    restored.close()
  })

  it('ignores a stale RUNNING receipt after success without losing the saved output', async () => {
    const f = await fixture()
    let raced = false
    const real = (receipt: VideoReceipt): VideoReceipt => ({ ...receipt, mock: false, billingStatus: 'RESERVED',
      recovery: { ...receipt.recovery, canQuery: true } })
    const gateway: VideoGatewayPort = {
      quote: async (value, signal) => ({ ...await f.gateway.quote(value, signal), amount: '0.900000', currency: 'CNY' }),
      submit: async (value, signal) => real(await f.gateway.submit(value, signal)),
      findReceipt: async (id, signal) => { const receipt = await f.gateway.findReceipt(id, signal); return receipt && real(receipt) },
      getReceipt: async (id, signal) => {
        const stale = await f.gateway.getReceipt(id, signal)
        if (stale.status === 'RUNNING' && !raced) {
          raced = true
          const succeeded = real(await f.gateway.getReceipt(id, signal))
          assert.equal(succeeded.status, 'SUCCEEDED')
          const [job] = (await f.store.listJobs(scope)).filter(item => item.request.clientRequestId === succeeded.clientRequestId)
          assert.ok(job)
          await f.store.updateJob(scope, job.taskId, job.jobId, previous => ({ ...previous, receipt: succeeded,
            trackingStatus: 'ACTIVE', error: succeeded.errorCode, updatedAt: Date.now() }))
          const bytes = await f.gateway.content(succeeded.receiptId, succeeded.outputs[0]!.outputId, signal)
          await f.store.saveOutput(scope, job.taskId, job.jobId, succeeded.outputs[0]!, bytes, signal)
          await f.store.updateJob(scope, job.taskId, job.jobId, previous => ({ ...previous, saveStatus: 'SAVED', updatedAt: Date.now() }))
        }
        return real(stale)
      },
      content: f.gateway.content.bind(f.gateway),
    }
    const service = new VideoService({ scope, executionMode: 'real', store: f.store, gateway })
    const created = await service.generate('task-a', input())
    const afterStalePoll = await service.resume('task-a', created.jobId)
    assert.equal(raced, true)
    assert.equal(afterStalePoll.receipt?.status, 'SUCCEEDED')
    assert.equal(afterStalePoll.saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.quote, 1)
    assert.equal(f.gateway.calls.submit, 1)
    service.close()
  })

  for (const scenario of ['failed', 'partial', 'submission-unknown', 'expired', 'rejected', 'corrupt-download'] as const) {
    it(`restores the ${scenario} gateway scenario from disk without another submission`, async () => {
      const f = await fixture(scenario)
      const first = await f.service.generate('task-a', input())
      const reopened = f.rebuilt()
      let [job] = await reopened.recover()
      for (let poll = 0; poll < 4 && (!job.receipt || ['QUEUED', 'RUNNING', 'SUBMISSION_UNKNOWN'].includes(job.receipt.status)); poll++) {
        job = await reopened.resume('task-a', job.jobId)
      }
      assert.equal(job.request.clientRequestId, first.request.clientRequestId)
      assert.equal(f.gateway.calls.submit, 1)
      assert.equal(f.gateway.calls.quote, 1)
      if (scenario === 'failed') { assert.equal(job.receipt?.status, 'FAILED'); assert.notEqual(job.saveStatus, 'SAVED'); assert.equal(f.gateway.calls.content, 0) }
      if (scenario === 'partial') { assert.equal(job.receipt?.status, 'PARTIAL_SUCCEEDED'); assert.equal(job.saveStatus, 'SAVED') }
      if (scenario === 'submission-unknown') { assert.equal(job.receipt?.status, 'SUCCEEDED'); assert.equal(job.saveStatus, 'SAVED'); assert.equal(f.gateway.calls.findReceipt, 1) }
      if (scenario === 'expired') { assert.equal(job.receipt?.status, 'RESULT_EXPIRED'); assert.equal(job.saveStatus, 'SAVE_FAILED'); assert.equal(f.gateway.calls.content, 0) }
      if (scenario === 'rejected') { assert.equal(job.receipt, null); assert.equal(job.submission, 'MAYBE_SENT'); assert.notEqual(job.saveStatus, 'SAVED') }
      if (scenario === 'corrupt-download') { assert.equal(job.receipt?.status, 'SUCCEEDED'); assert.equal(job.saveStatus, 'SAVE_FAILED'); assert.deepEqual(await reopened.listAssets('task-a'), []) }
    })
  }

  for (const code of ['AUTH_REQUIRED', 'PERMISSION_DENIED', 'RATE_LIMITED', 'NETWORK_ERROR'] as const) {
    it(`persists safe ${code} query state without losing the original receipt`, async context => {
      let now = Date.now()
      const f = await fixture('success', () => now)
      const initial = await f.service.generate('task-a', input())
      const unavailable = context.mock.method(f.gateway, 'getReceipt', async () => { throw new AppError(code, { message: 'sensitive upstream detail must not persist' }) })
      const job = await f.service.resume('task-a', initial.jobId)
      assert.equal(job.error, code)
      assert.deepEqual(job.receipt, initial.receipt)
      assert.equal(job.trackingStatus, code === 'AUTH_REQUIRED' || code === 'PERMISSION_DENIED' ? 'AUTH_REQUIRED' : 'INTERRUPTED')
      const before = unavailable.mock.callCount()
      await f.rebuilt().recover()
      if (job.trackingStatus === 'AUTH_REQUIRED' || code === 'RATE_LIMITED') assert.equal(unavailable.mock.callCount(), before)
      if (code === 'RATE_LIMITED') {
        await assert.rejects(f.rebuilt().resume('task-a', initial.jobId), { code: 'RATE_LIMITED' })
        now += 1_000
      }
      unavailable.mock.restore()
      // Explicit resume can retry queries after authorization has been restored.
      assert.equal((await finish(f.rebuilt(), await f.rebuilt().resume('task-a', initial.jobId))).saveStatus, 'SAVED')
      assert.equal(f.gateway.calls.submit, 1)
    })
  }

  it('reopens original video jobs without querying or downloading before their persisted cooldowns', async context => {
    let now = Date.now()
    const f = await fixture('success', () => now)
    const original = await f.service.generate('task-a', input())
    const getReceipt = f.gateway.getReceipt.bind(f.gateway)
    const rate = (header: string) => new AppError('SERVICE_UNAVAILABLE', { diagnostic: { httpStatus: 429, headers: { 'retry-after': header } } })
    const query = context.mock.method(f.gateway, 'getReceipt', async () => { throw rate('60') })
    await f.service.resume('task-a', original.jobId)
    const reopened = f.rebuilt()
    now += 59_999
    await reopened.recover()
    await assert.rejects(reopened.resume('task-a', original.jobId), { code: 'RATE_LIMITED' })
    assert.equal(query.mock.callCount(), 1)
    now++
    query.mock.mockImplementation(getReceipt)
    const content = f.gateway.content.bind(f.gateway)
    const download = context.mock.method(f.gateway, 'content', async () => { throw rate(new Date(now + 90_000).toUTCString()) })
    const generated = await finish(reopened, original)
    assert.equal(generated.saveStatus, 'SAVE_FAILED')
    assert.ok(generated.downloadRateLimit)
    now = generated.downloadRateLimit.retryAt - 1
    await f.rebuilt().recover()
    await assert.rejects(f.rebuilt().retrySave('task-a', original.jobId), { code: 'RATE_LIMITED' })
    assert.equal(download.mock.callCount(), 1)
    now++
    download.mock.mockImplementation(content)
    assert.equal((await f.rebuilt().retrySave('task-a', original.jobId)).saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.submit, 1)
  })

  for (const [error, code] of [[new Error('Request timed out.'), 'NETWORK_TIMEOUT'], [Object.assign(new Error('private network diagnostics'), { code: 'ECONNRESET' }), 'NETWORK_ERROR']] as const) {
    it(`preserves typed transport ${code} while keeping the original receipt`, async context => {
      const f = await fixture()
      const initial = await f.service.generate('task-a', input())
      context.mock.method(f.gateway, 'getReceipt', async () => { throw error })
      const job = await f.service.resume('task-a', initial.jobId)
      assert.equal(job.error, code)
      assert.equal(job.trackingStatus, 'INTERRUPTED')
      assert.deepEqual(job.receipt, initial.receipt)
      assert.equal(f.gateway.calls.submit, 1)
    })
  }

  it('requires explicit save retry after download authorization is lost and recovers only original bytes', async context => {
    const f = await fixture()
    const denied = context.mock.method(f.gateway, 'content', async () => { throw new AppError('AUTH_REQUIRED') })
    const job = await finish(f.service, await f.service.generate('task-a', input()))
    assert.equal(job.saveStatus, 'SAVE_FAILED')
    assert.equal(job.trackingStatus, 'AUTH_REQUIRED')
    const before = denied.mock.callCount()
    await f.rebuilt().recover()
    assert.equal(denied.mock.callCount(), before)
    denied.mock.restore()
    const restored = await f.rebuilt().retrySave('task-a', job.jobId)
    assert.equal(restored.saveStatus, 'SAVED')
    assert.equal(restored.trackingStatus, 'STOPPED')
    assert.deepEqual(restored.receipt, job.receipt)
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('rechecks AUTH_REQUIRED under the lock when automatic recoveries overlap', async context => {
    const f = await fixture()
    await f.service.generate('task-a', input())
    const denied = context.mock.method(f.gateway, 'getReceipt', async () => { throw new AppError('AUTH_REQUIRED') })
    const restored = await Promise.all([f.rebuilt().recover(), f.rebuilt().recover()])
    assert.equal(denied.mock.callCount(), 1)
    assert.equal(restored[0][0].trackingStatus, 'AUTH_REQUIRED')
    assert.equal(restored[1][0].trackingStatus, 'AUTH_REQUIRED')
  })

  it('quotes -> persists -> submits -> polls -> saves -> reconstructs without generating or downloading twice', async () => {
    const f = await fixture()
    const submitted = await f.service.generate('task-a', input())
    assert.equal(submitted.submission, 'RECEIPTED')
    assert.equal(submitted.receipt?.status, 'QUEUED')
    const done = await finish(f.service, submitted)
    assert.equal(done.saveStatus, 'SAVED')
    const asset = (await f.service.listAssets('task-a'))[0]
    assert.equal(asset.output.sha256, MOCK_VIDEO_SHA256)
    assert.equal(asset.output.byteLength, MOCK_VIDEO_BYTES.length)
    assert.deepEqual(await f.store.readAsset(scope, 'task-a', done.jobId, asset.output.outputId), MOCK_VIDEO_BYTES)
    f.service.close()
    const calls = { ...f.gateway.calls }
    const reopened = f.rebuilt()
    const [restored] = await reopened.recover()
    assert.deepEqual(restored.request, done.request)
    assert.deepEqual(restored.receipt, done.receipt)
    assert.equal(restored.saveStatus, 'SAVED')
    assert.deepEqual(f.gateway.calls, calls)
    assert.deepEqual(await reopened.listAssets('task-a'), [asset])
  })

  for (const code of ['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const) {
    it(`pauses the whole scope after ${code} without querying sibling jobs on recovery`, async context => {
      const f = await fixture()
      await f.service.generate('task-a', input())
      await f.service.generate('task-b', input())
      const denied = context.mock.method(f.gateway, 'getReceipt', async () => { throw new AppError(code) })
      const results = await Promise.all([f.rebuilt().recover(), f.rebuilt().recover()])
      assert.equal(denied.mock.callCount(), 1)
      for (const jobs of results) assert.ok(jobs.every(job => job.trackingStatus === 'AUTH_REQUIRED'))
      await f.rebuilt().recover()
      assert.equal(denied.mock.callCount(), 1)
      denied.mock.restore()
      for (const job of results[0]) await f.rebuilt().resume(job.taskId, job.jobId)
      const restored = await f.rebuilt().recover()
      assert.ok(restored.every(job => job.saveStatus === 'SAVED'))
      assert.equal(f.gateway.calls.submit, 2)
    })
  }

  it('freezes inputs before quote/submit and accepts an opaque server semantic hash', async context => {
    const f = await fixture()
    const quote = f.gateway.quote.bind(f.gateway)
    context.mock.method(f.gateway, 'quote', async (...args: Parameters<typeof quote>) => ({ ...await quote(...args), requestHash: 'a'.repeat(64) }))
    const mutable = input()
    const job = await f.service.prepare('task-a', mutable)
    assert.notEqual(job.quote.requestHash, createHash('sha256').update(JSON.stringify(mutable)).digest('hex'))
    mutable.creativeBrief = 'Changed after confirmation'; mutable.parameters.durationSeconds = 10; mutable.referenceIds.push('other')
    job.request.creativeBrief = 'Changed returned object'
    const originalSubmit = f.gateway.submit.bind(f.gateway)
    context.mock.method(f.gateway, 'submit', async (request: Parameters<typeof originalSubmit>[0], signal: AbortSignal) => {
      const persisted = await new VideoStore(f.root).getJob(scope, 'task-a', job.jobId)
      assert.equal(persisted?.submission, 'MAYBE_SENT')
      assert.deepEqual(persisted?.request, request)
      assert.equal(request.creativeBrief, 'Product animation')
      assert.equal(request.parameters.durationSeconds, 5)
      assert.deepEqual(request.referenceIds, ['reference-a'])
      return originalSubmit(request, signal)
    })
    assert.equal((await f.service.submit('task-a', job.jobId)).submission, 'RECEIPTED')
  })

  it('does not submit when initial persistence or MAYBE_SENT persistence fails', async context => {
    const f = await fixture()
    const create = context.mock.method(f.store, 'createJob', async () => { throw new Error('disk full') })
    await assert.rejects(f.service.generate('task-a', input()), /disk full/)
    assert.equal(f.gateway.calls.submit, 0)
    create.mock.restore()
    const job = await f.service.prepare('task-a', input())
    const update = context.mock.method(f.store, 'updateJob', async () => { throw new Error('marker not durable') })
    try { await assert.rejects(f.service.submit('task-a', job.jobId), /not durable/) } finally { update.mock.restore() }
    assert.equal(f.gateway.calls.submit, 0)
    assert.equal((await f.store.getJob(scope, 'task-a', job.jobId))?.submission, 'NOT_SENT')
  })

  it('queries original client ID after a lost submit response and never submits it again', async context => {
    const f = await fixture()
    const submit = f.gateway.submit.bind(f.gateway)
    const losing = context.mock.method(f.gateway, 'submit', async (...args: Parameters<typeof submit>) => { await submit(...args); throw new Error('response lost') })
    const unknown = await f.service.generate('task-a', input())
    assert.equal(unknown.submission, 'MAYBE_SENT')
    assert.equal(unknown.error, 'SUBMISSION_UNKNOWN')
    losing.mock.restore()
    f.service.close()
    const reopened = f.rebuilt()
    const [found] = await reopened.recover()
    assert.equal(found.request.clientRequestId, unknown.request.clientRequestId)
    assert.equal(found.submission, 'RECEIPTED')
    await finish(reopened, found)
    assert.equal(f.gateway.calls.findReceipt, 1)
    assert.equal(f.gateway.calls.submit, 1)
    assert.equal(f.gateway.calls.quote, 1)
    await assert.rejects(reopened.submit(found.taskId, found.jobId), /already/)
  })

  it('keeps an unfindable submission unknown across restarts with no automatic POST', async context => {
    const f = await fixture()
    const job = await f.service.prepare('task-a', input())
    context.mock.method(f.gateway, 'submit', async () => { throw new Error('no response') })
    const unknown = await f.service.submit('task-a', job.jobId)
    assert.equal(unknown.receipt, null)
    for (let restart = 0; restart < 3; restart++) {
      const [restored] = await f.rebuilt().recover()
      assert.equal(restored.submission, 'MAYBE_SENT')
      assert.equal(restored.error, 'SUBMISSION_UNKNOWN')
      assert.equal(restored.receipt, null)
    }
    assert.equal(f.gateway.calls.quote, 1)
    assert.equal(f.gateway.calls.findReceipt, 3)
    assert.equal(f.gateway.calls.content, 0)
  })

  it('does not auto-submit NOT_SENT jobs after a restart', async () => {
    const f = await fixture()
    const prepared = await f.service.prepare('task-a', input())
    const [recovered] = await f.rebuilt().recover()
    assert.deepEqual(recovered.request, prepared.request)
    assert.equal(recovered.submission, 'NOT_SENT')
    assert.equal(recovered.trackingStatus, 'STOPPED')
    assert.equal(recovered.error, 'NOT_SUBMITTED')
    assert.equal(f.gateway.calls.submit, 0)
    assert.equal(f.gateway.calls.findReceipt, 0)
  })

  it('recovers a failed receipt write by lookup without losing the original server identity', async context => {
    const f = await fixture()
    const job = await f.service.prepare('task-a', input())
    const update = f.store.updateJob.bind(f.store)
    const failing = context.mock.method(f.store, 'updateJob', async (...args: Parameters<typeof update>) => {
      const current = await f.store.getJob(scope, args[1], args[2])
      if (current?.submission === 'MAYBE_SENT') throw new Error('receipt write failed')
      return update(...args)
    })
    try { await assert.rejects(f.service.submit('task-a', job.jobId), /receipt write/) } finally { failing.mock.restore() }
    assert.equal((await f.store.getJob(scope, 'task-a', job.jobId))?.submission, 'MAYBE_SENT')
    const [recovered] = await f.rebuilt().recover()
    assert.equal(recovered.receipt?.clientRequestId, job.request.clientRequestId)
    assert.equal(f.gateway.calls.submit, 1)
    assert.equal(f.gateway.calls.findReceipt, 1)
  })

  it('restarts queued/running tasks by original receipt ID without another quote or submit', async () => {
    const f = await fixture()
    const job = await f.service.generate('task-a', input())
    f.service.close()
    const reopened = f.rebuilt()
    const [running] = await reopened.recover()
    assert.equal(running.receipt?.status, 'RUNNING')
    assert.equal(running.receipt?.receiptId, job.receipt?.receiptId)
    assert.equal((await finish(reopened, running)).saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.submit, 1)
    assert.equal(f.gateway.calls.findReceipt, 0)
  })

  it('persists SAVE_FAILED and retries only content after interrupted local saving', async context => {
    const f = await fixture()
    const original = f.gateway.content.bind(f.gateway)
    const failing = context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof original>) => {
      await original(...args)
      return (async function* () { yield MOCK_VIDEO_BYTES.subarray(0, 5); throw new Error('download interrupted') })()
    })
    const done = await finish(f.service, await f.service.generate('task-a', input()))
    assert.equal(done.saveStatus, 'SAVE_FAILED')
    assert.equal((await new VideoStore(f.root).getJob(scope, 'task-a', done.jobId))?.saveStatus, 'SAVE_FAILED')
    failing.mock.restore()
    const before = { ...f.gateway.calls }
    const saved = await f.rebuilt().retrySave('task-a', done.jobId)
    assert.equal(saved.saveStatus, 'SAVED')
    assert.deepEqual(saved.receipt, done.receipt)
    assert.equal(f.gateway.calls.content, before.content + 1)
    assert.equal(f.gateway.calls.submit, before.submit)
    assert.equal(f.gateway.calls.quote, before.quote)
    assert.equal(f.gateway.calls.getReceipt, before.getReceipt)
  })

  it('handles PARTIAL_SUCCEEDED as original deliverable outputs without regenerating absent ones', async context => {
    const f = await fixture()
    const get = f.gateway.getReceipt.bind(f.gateway)
    context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
      const receipt = await get(...args)
      return receipt.status === 'SUCCEEDED' ? { ...receipt, status: 'PARTIAL_SUCCEEDED' as const, errorCode: 'ONE_OUTPUT_FAILED' } : receipt
    })
    let job = await f.service.generate('task-a', input())
    job = await f.service.resume('task-a', job.jobId)
    job = await f.service.resume('task-a', job.jobId)
    assert.equal(job.receipt?.status, 'PARTIAL_SUCCEEDED')
    assert.equal(job.saveStatus, 'SAVED')
    assert.equal(job.error, 'ONE_OUTPUT_FAILED')
    const before = { ...f.gateway.calls }
    const [restored] = await f.rebuilt().recover()
    assert.deepEqual(restored.receipt, job.receipt)
    assert.deepEqual(f.gateway.calls, before)
  })

  it('saves partial output sets independently and retries only missing outputs', async context => {
    const f = await fixture()
    const get = f.gateway.getReceipt.bind(f.gateway)
    context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
      const receipt = await get(...args)
      if (receipt.status === 'SUCCEEDED') receipt.outputs.push({ ...receipt.outputs[0], outputId: 'second-output' })
      return receipt
    })
    const content = f.gateway.content.bind(f.gateway)
    const failing = context.mock.method(f.gateway, 'content', async (...args: Parameters<typeof content>) => {
      if (args[1] === 'second-output') throw new Error('second output download failed')
      return content(...args)
    })
    const done = await finish(f.service, await f.service.generate('task-a', input()))
    assert.equal(done.saveStatus, 'SAVE_FAILED')
    assert.equal((await f.service.listAssets('task-a')).length, 1)
    failing.mock.restore()
    let downloads = 0
    context.mock.method(f.gateway, 'content', async (receiptId: string, outputId: string, signal: AbortSignal) => {
      assert.equal(outputId, 'second-output'); assert.equal(receiptId, done.receipt?.receiptId); signal.throwIfAborted(); downloads++
      return (async function* () { yield MOCK_VIDEO_BYTES })()
    })
    assert.equal((await f.rebuilt().retrySave('task-a', done.jobId)).saveStatus, 'SAVED')
    assert.equal(downloads, 1)
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('delivers the available sibling when another original output expired', async () => {
    const f = await fixture('partial-expired')
    let job = await f.service.generate('task-a', input())
    job = await f.service.resume('task-a', job.jobId)
    job = await f.service.resume('task-a', job.jobId)
    assert.equal(job.receipt?.status, 'PARTIAL_SUCCEEDED')
    assert.equal(job.saveStatus, 'SAVE_FAILED')
    const assets = await f.service.listAssets('task-a')
    assert.equal(assets.length, 1)
    assert.equal(assets[0].output.outputId, job.receipt?.outputs[1].outputId)
    const before = { ...f.gateway.calls }
    await f.rebuilt().retrySave('task-a', job.jobId)
    assert.deepEqual(f.gateway.calls, before)
  })

  it('surfaces missing local bytes durably and redownloads the original output only', async () => {
    const f = await fixture()
    const done = await finish(f.service, await f.service.generate('task-a', input()))
    const asset = (await f.service.listAssets('task-a'))[0]
    await rm(join(f.task, asset.relativePath))
    const reopened = f.rebuilt()
    assert.equal((await reopened.listJobs())[0].saveStatus, 'MISSING')
    assert.equal((await f.store.getJob(scope, 'task-a', done.jobId))?.saveStatus, 'MISSING')
    const before = { ...f.gateway.calls }
    assert.equal((await reopened.retrySave('task-a', done.jobId)).saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.content, before.content + 1)
    assert.equal(f.gateway.calls.submit, before.submit)
    assert.equal(f.gateway.calls.getReceipt, before.getReceipt)
  })

  it('never reports a final saved status when its job manifest write fails', async context => {
    const f = await fixture()
    const write = VideoFiles.prototype.writeJson
    const failing = context.mock.method(VideoFiles.prototype, 'writeJson', async function(this: VideoFiles, file: string, value: unknown) {
      if (value && typeof value === 'object' && 'saveStatus' in value && value.saveStatus === 'SAVED') throw new Error('final state not durable')
      return write.call(this, file, value)
    })
    let job = await f.service.generate('task-a', input())
    job = await f.service.resume('task-a', job.jobId)
    try { await assert.rejects(f.service.resume('task-a', job.jobId), /not durable/) } finally { failing.mock.restore() }
    assert.equal((await f.store.getJob(scope, 'task-a', job.jobId))?.saveStatus, 'SAVING')
    const before = { ...f.gateway.calls }
    const [restored] = await f.rebuilt().recover()
    assert.equal(restored.saveStatus, 'SAVED')
    assert.deepEqual(f.gateway.calls, before)
  })

  it('explicitly repairs corrupt local bytes from the same receipt and preserves quarantine evidence', async () => {
    const f = await fixture()
    const done = await finish(f.service, await f.service.generate('task-a', input()))
    const asset = (await f.service.listAssets('task-a'))[0]
    const corrupt = Buffer.from(MOCK_VIDEO_BYTES)
    corrupt[corrupt.length - 1] ^= 0xff
    await writeFile(join(f.task, asset.relativePath), corrupt)
    assert.equal((await f.rebuilt().listJobs())[0].saveStatus, 'SAVE_FAILED')
    const before = { ...f.gateway.calls }
    const restored = await f.rebuilt().retrySave('task-a', done.jobId)
    assert.equal(restored.saveStatus, 'SAVED')
    assert.deepEqual(restored.receipt, done.receipt)
    assert.equal(f.gateway.calls.content, before.content + 1)
    assert.equal(f.gateway.calls.submit, before.submit)
    assert.equal(f.gateway.calls.quote, before.quote)
    const quarantine = await readdir(join(f.task, 'quarantine'))
    assert.equal(quarantine.length, 1)
    assert.deepEqual(await readFile(join(f.task, 'quarantine', quarantine[0], 'corrupt.video')), corrupt)
    assert.deepEqual(await f.store.readAsset(scope, 'task-a', done.jobId, asset.output.outputId), MOCK_VIDEO_BYTES)
  })

  it('refuses scope and receipt identity mismatches without downloading or changing identity', async context => {
    const f = await fixture()
    const job = await f.service.generate('task-a', input())
    const wrongScope = new VideoService({ scope: { ...scope, subscriptionId: 'other' }, gateway: f.gateway, store: f.store })
    assert.deepEqual(await wrongScope.recover(), [])
    await assert.rejects(wrongScope.resume('task-a', job.jobId), /scope/)
    const receipt = job.receipt!
    const get = context.mock.method(f.gateway, 'getReceipt', async () => ({ ...receipt, receiptId: 'replacement' }))
    try { await assert.rejects(f.service.resume('task-a', job.jobId), /original/) } finally { get.mock.restore() }
    assert.deepEqual((await f.store.getJob(scope, 'task-a', job.jobId))?.receipt, receipt)
    assert.equal(f.gateway.calls.content, 0)
  })

  it('does not download expired/unavailable results or reclassify them as generation success', async context => {
    const f = await fixture()
    const get = f.gateway.getReceipt.bind(f.gateway)
    context.mock.method(f.gateway, 'getReceipt', async (...args: Parameters<typeof get>) => {
      const receipt = await get(...args)
      if (receipt.status === 'SUCCEEDED') return { ...receipt, status: 'RESULT_EXPIRED' as const, recovery: { ...receipt.recovery, canDownload: false }, errorCode: 'RESULT_EXPIRED' }
      return receipt
    })
    let job = await f.service.generate('task-a', input())
    job = await f.service.resume('task-a', job.jobId)
    job = await f.service.resume('task-a', job.jobId)
    assert.equal(job.receipt?.status, 'RESULT_EXPIRED')
    assert.equal(job.saveStatus, 'SAVE_FAILED')
    await f.rebuilt().retrySave('task-a', job.jobId)
    assert.equal(f.gateway.calls.content, 0)
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('rejects expired quotes and arbitrary input paths before sending anything', async context => {
    const f = await fixture()
    const quote = f.gateway.quote.bind(f.gateway)
    context.mock.method(f.gateway, 'quote', async (...args: Parameters<typeof quote>) => ({ ...await quote(...args), expiresAt: 1 }))
    await assert.rejects(f.service.prepare('task-a', input()), /expired/)
    await assert.rejects(f.service.prepare('../elsewhere', input()))
    await assert.rejects(f.service.prepare('task-a', { ...input(), referenceIds: ['/tmp/private.png'] }))
    assert.equal(f.gateway.calls.submit, 0)
    assert.deepEqual(await f.service.listJobs(), [])
  })

  it('serializes submissions across service instances and never posts twice', async () => {
    const f = await fixture()
    const job = await f.service.prepare('task-a', input())
    const results = await Promise.allSettled([f.service.submit('task-a', job.jobId), f.rebuilt().submit('task-a', job.jobId)])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    assert.equal(results.filter(item => item.status === 'rejected').length, 1)
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('close aborts a stalled download, persists failure and permits original save after restart', async context => {
    const f = await fixture()
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const stalled = context.mock.method(f.gateway, 'content', async () => {
      entered()
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined) }) }
    })
    let job = await f.service.generate('task-a', input())
    job = await f.service.resume('task-a', job.jobId)
    const pending = f.service.resume('task-a', job.jobId)
    await started
    f.service.close()
    assert.equal((await pending).saveStatus, 'SAVE_FAILED')
    stalled.mock.restore()
    const [restored] = await f.rebuilt().recover()
    assert.equal(restored.saveStatus, 'SAVED')
    assert.equal(f.gateway.calls.submit, 1)
  })

  it('reconstruction uses persisted jobs even when all service-local state is lost', async () => {
    const f = await fixture()
    await f.service.generate('task-a', input())
    const original = JSON.parse(await readFile(join(f.task, 'jobs', (await f.store.listJobs(scope))[0].jobId + '.json'), 'utf8')) as LocalVideoJob
    const receipt = original.receipt!
    const terminal: VideoReceipt = { ...receipt, status: 'SUCCEEDED', pollAfterMs: null, outputs: [{ outputId: 'restored-output', kind: 'video', mimeType: 'video/mp4',
      byteLength: MOCK_VIDEO_BYTES.length, sha256: MOCK_VIDEO_SHA256, durationSeconds: 5, width: 720, height: 1280, frameRate: 24, thumbnailOutputId: null, expiresAt: null }],
      recovery: { canQuery: false, canCancel: false, canDownload: true } }
    let get = 0
    const gateway: VideoGatewayPort = {
      quote: async () => { throw new Error('no new quote') }, submit: async () => { throw new Error('no new submit') },
      findReceipt: async () => { throw new Error('must use known receipt') }, getReceipt: async id => { assert.equal(id, receipt.receiptId); get++; return terminal },
      content: async (id, outputId) => { assert.equal(id, receipt.receiptId); assert.equal(outputId, 'restored-output'); return (async function* () { yield MOCK_VIDEO_BYTES })() },
    }
    const [restored] = await f.rebuilt(gateway).recover()
    assert.equal(restored.saveStatus, 'SAVED')
    assert.equal(restored.receipt?.receiptId, receipt.receiptId)
    assert.equal(get, 1)
  })

  it('does not hide corrupted disk state as an empty successful recovery', async () => {
    const f = await fixture()
    const job = await f.service.generate('task-a', input())
    await writeFile(join(f.task, 'jobs', `${job.jobId}.json`), 'corrupt evidence')
    await assert.rejects(f.rebuilt().recover(), /preserved/)
    assert.equal(f.gateway.calls.submit, 1)
    assert.equal(f.gateway.calls.getReceipt, 0)
  })
})

for (const states of [
  { submissionState: 'not_submitted', billingState: 'not_reserved' },
  { submissionState: 'unknown', billingState: 'unknown' },
  {},
]) {
  it(`persists safe V3 submit diagnostics without treating reported ${JSON.stringify(states)} as trusted rejection`, async () => {
    const f = await fixture()
    const requestedSpec = { resolution: '8k', audio: false }
    const request = { ...input(), protocolVersion: 3 as const, specRevision: 2,
      requestedSpec, parameters: requestedSpec, parameterSources: { resolution: 'user' as const, audio: 'user' as const } }
    let submissions = 0, quotes = 0, queries = 0
    let recoveredReceipt: VideoReceipt | null = null
    const remote = new SepRealVideoGateway({ mock: false, baseUrl: 'https://sep.invalid/api', subscriptionId: scope.subscriptionId,
      token: async () => 'test-token', fetch: async () => {
        submissions++
        return new Response(JSON.stringify({ error: { code: 'UPSTREAM_SPEC_UNSUPPORTED', source: 'provider', field: 'resolution', requestedValue: '8k',
          reasonCode: 'UNSUPPORTED_RESOLUTION', alternatives: [{ resolution: '1080p' }], retryable: false, ...states,
          message: 'Bearer private-secret', reason: 'https://private.invalid', body: { apiKey: 'private-secret' } } }),
        { status: 422, headers: { 'Content-Type': 'application/json' } })
      } })
    const gateway: VideoGatewayPort = {
      quote: async () => { quotes++; return { protocolVersion: 3, specRevision: 2, effectiveSpec: requestedSpec,
        quoteId: 'v3-quote', requestHash: 'a'.repeat(64), expiresAt: Date.now() + 60_000, status: 'quoted', currency: 'CNY', amount: '0.900000' } },
      submit: remote.submit.bind(remote), findReceipt: async () => { queries++; return recoveredReceipt },
      getReceipt: f.gateway.getReceipt.bind(f.gateway), content: f.gateway.content.bind(f.gateway),
    }
    const reopen = () => new VideoService({ scope, executionMode: 'real', store: new VideoStore(f.root), gateway })
    const service = reopen()
    const first = await service.generate('task-a', request)
    assert.equal(first.submission, 'MAYBE_SENT'); assert.equal(first.trackingStatus, 'INTERRUPTED'); assert.equal(first.receipt, null)
    assert.deepEqual(first.specFailure, { code: 'UPSTREAM_SPEC_UNSUPPORTED', source: 'provider', field: 'resolution', requestedValue: '8k', reasonCode: 'UNSUPPORTED_RESOLUTION', alternatives: [{ resolution: '1080p' }], retryable: false, ...states })
    const restored = reopen()
    const [recovered] = await restored.recover()
    assert.deepEqual(recovered.specFailure, first.specFailure)
    assert.deepEqual(recovered.request, first.request); assert.deepEqual(recovered.quote, first.quote)
    await assert.rejects(restored.submit('task-a', first.jobId), /already/)
    assert.equal(quotes, 1); assert.equal(submissions, 1); assert.equal(queries, 1)
    assert.doesNotMatch(JSON.stringify(recovered), /private-secret|private\.invalid/)
    assert.match(JSON.stringify(recovered.failure?.diagnostic), /\[redacted\]/)
    recoveredReceipt = { mock: false, receiptId: 'recovered-v3-receipt', clientRequestId: first.request.clientRequestId,
      profileId: first.request.profileId, configVersion: first.request.configVersion, operation: first.request.operation,
      protocolVersion: 3, semanticHashVersion: 3, specRevision: 2, effectiveSpec: requestedSpec,
      billingDimensions: { model: 'provider-video-v1', operation: first.request.operation, durationSeconds: 1, resolution: requestedSpec.resolution ?? '8k' }, deliveryStatus: 'matched', status: 'QUEUED', pollAfterMs: 1000,
      outputs: [], billingStatus: 'RESERVED', amountCny: '0.900000', errorCode: null,
      recovery: { canQuery: true, canCancel: false, canDownload: false } }
    const confirmed = await restored.resume('task-a', first.jobId)
    assert.equal(confirmed.specFailure, undefined, 'An authoritative receipt supersedes the earlier submission diagnostic.')
    assert.equal(confirmed.submission, 'RECEIPTED'); assert.equal(confirmed.receipt?.billingStatus, 'RESERVED')
    assert.deepEqual(confirmed.request, first.request); assert.deepEqual(confirmed.quote, first.quote)
    assert.equal(submissions, 1); assert.equal(quotes, 1)
  })
}
