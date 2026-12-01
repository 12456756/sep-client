import { describe, it, type TestContext } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { SepRealMediaGateway } from './sep-real-media-gateway'
import { AppError } from '../errors/app-error'
import { mediaToolFailureFrom } from '../errors/media-tool-error'
import { toLocalMediaCapabilities } from '../common/platform/sep-media-runtime-contract'
import { realMediaSemanticHash } from '../common/platform/real-media-semantics'
import { pngWithByteLength, referenceImages } from './media-reference.test-helper'

const token = 'fixture-employment-token-not-real'
const request = { profileId: 'image-prod', configVersion: 'cfg-v1', operation: 'generate' as const, referenceIds: [], referenceHashes: [],
  requestHash: 'a'.repeat(64), creativeBrief: 'a red kite', parameters: { aspectRatio: '1:1', size: '1024x1024', count: 1, quality: 'high' } }
const receipt = { mock: false, receiptId: 'receipt-1', clientRequestId: 'request-1', profileId: 'image-prod', configVersion: 'cfg-v1',
  executionMode: 'sync-response', status: 'SUBMISSION_UNKNOWN', pollAfterMs: 1000, outputs: [], billingStatus: 'RECONCILING', errorCode: 'SUBMISSION_UNKNOWN',
  outputErrors: [], recovery: { canQuery: true, canCancel: false, canDownload: false } }

function create(fetcher: typeof fetch) {
  const calls: { url: string; method: string; auth: string | null; body: string }[] = []
  const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.example/api/', token: async () => token,
    fetch: async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('Authorization'), body: typeof init?.body === 'string' ? init.body : '' })
      return fetcher(input, init)
    } })
  return { gateway, calls }
}
const signal = () => new AbortController().signal
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const jsonBudget = 64 * 1024
const contentBudget = 25 * 1024 * 1024
it('accepts a matching 12 MiB reference upload receipt and blocks images over 16 MiB before fetch', async () => {
  const bytes = pngWithByteLength(12 * 1024 * 1024)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const { gateway, calls } = create(async (_url, init) => {
    assert.ok(init?.body instanceof FormData)
    const file = init.body.get('file')
    assert.ok(file instanceof Blob)
    assert.equal(file.size, bytes.length)
    return json({ mock: false, referenceId: 'large-reference', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      mimeType: 'image/png', byteLength: bytes.length, sha256, width: 1, height: 1 })
  })
  assert.equal((await gateway.uploadReference('sub-1', { bytes, mime: 'image/png', sha256 }, signal())).referenceId, 'large-reference')
  const oversized = pngWithByteLength(16 * 1024 * 1024 + 1)
  await assert.rejects(gateway.uploadReference('sub-1', { bytes: oversized, mime: 'image/png',
    sha256: createHash('sha256').update(oversized).digest('hex') }, signal()), { code: 'INVALID_ARGUMENT' })
  assert.equal(calls.length, 1)
})

it('reports the platform upload limit to the image tool without treating it as a submission failure', async () => {
  const { bytes, mime } = referenceImages[0]
  const message = '生图参考图片不能超过 16 MiB（单张原始文件大小）'
  const body = { message: '上传失败', code: 'FILE_TOO_LARGE', field: 'file', maxBytes: 16777216, requestId: 'image-limit',
    error: { message, code: 'FILE_TOO_LARGE', source: 'platform', param: 'file' } }
  const { gateway, calls } = create(async () => json(body, 413))
  await assert.rejects(gateway.uploadReference('sub-1', { bytes, mime, sha256: createHash('sha256').update(bytes).digest('hex') }, signal()), error => {
    const result = mediaToolFailureFrom(error).error
    assert.equal(result.code, 'INVALID_ARGUMENT')
    assert.equal(result.message, message)
    assert.equal(result.businessCode, 'FILE_TOO_LARGE')
    assert.equal(result.httpStatus, 413)
    assert.equal(result.maxBytes, 16777216)
    assert.equal(result.field, 'file')
    assert.equal(result.requestId, 'image-limit')
    assert.equal(result.stage, 'image-reference')
    assert.equal(result.submissionState, undefined)
    assert.equal(result.billingState, undefined)
    return true
  })
  assert.equal(calls.length, 1)
  await assert.rejects(gateway.submit('sub-1', { ...request, quoteId: 'quote-1', clientRequestId: 'request-1' }, signal()), error => {
    assert.ok(error instanceof AppError)
    assert.equal(error.details?.stage, 'image-submit')
    assert.equal(error.code, 'SERVICE_UNAVAILABLE')
    assert.equal(mediaToolFailureFrom(error).error.maxBytes, undefined)
    return true
  })
})

it('uses explicit SEP non-submission evidence for every non-2xx class, not a business-code whitelist', async () => {
  for (const status of [400, 401, 402, 403, 404, 409, 410, 422, 429, 500, 502, 503, 504]) {
    const { gateway } = create(async () => json({ error: { code: 'NEW_PLATFORM_REJECTION', source: 'platform', requestId: 'sep-rejected',
      submissionState: 'not_submitted', billingState: 'unknown', message: 'Original rejection detail' } }, status))
    await assert.rejects(gateway.submit('sub-1', { ...request, quoteId: 'quote-1', clientRequestId: 'request-1' }, signal()), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.details?.submissionState, 'not_submitted')
      assert.equal(error.details?.billingState, 'unknown')
      assert.equal(error.details?.statusCode, status)
      assert.equal(error.details?.businessCode, 'NEW_PLATFORM_REJECTION')
      return true
    })
  }
})

it('never turns query errors or untrusted non-2xx bodies into non-submission proof', async () => {
  const body = { error: { code: 'INVALID_PARAMETER', source: 'platform', requestId: 'sep-query',
    submissionState: 'not_submitted', billingState: 'not_reserved' } }
  const { gateway } = create(async () => json(body, 422))
  await assert.rejects(gateway.getReceipt('sub-1', 'receipt-1', signal()), error => {
    assert.ok(error instanceof AppError)
    assert.equal(error.details?.stage, 'image-query')
    return true
  })
  for (const source of ['upstream', 'provider']) {
    const f = create(async () => json({ error: { ...body.error, source } }, 422))
    await assert.rejects(f.gateway.submit('sub-1', { ...request, quoteId: 'q', clientRequestId: 'r' }, signal()), error => {
      assert.ok(error instanceof AppError)
      assert.notEqual(error.details?.submissionConfirmedNotSent, true)
      return true
    })
  }
})

it('proves a credential failure before POST was not submitted without reclassifying GET failures', async () => {
  const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.invalid/api', token: async () => { throw new AppError('AUTH_REQUIRED') },
    fetch: async () => assert.fail('No HTTP request should be sent') })
  await assert.rejects(gateway.submit('sub-1', { ...request, quoteId: 'q', clientRequestId: 'r' }, signal()), error => {
    assert.ok(error instanceof AppError); assert.equal(error.details?.submissionState, 'not_submitted'); return true
  })
  await assert.rejects(gateway.getReceipt('sub-1', 'receipt-1', signal()), error => {
    assert.ok(error instanceof AppError); assert.equal(error.details?.submissionState, undefined); return true
  })
})
it('accepts receipt v2 without losing independent execution, delivery and billing evidence', async () => {
  const value = { ...receipt, executionMode: 'async-query', protocolVersion: 3, semanticHashVersion: 3, specRevision: 1,
    effectiveSpec: { count: 1 }, acceptance: { status: 'unknown', mismatchedFields: [], unknownFields: [] }, receiptVersion: 2, billingStatus: 'NOT_RESERVED',
    execution: { requestId: 'upstream-1', taskId: null, submissionStatus: 'protocol_error', generationStatus: null,
      isFinal: null, observedAt: null, statusSource: null, billing: { status: 'not_charged', actualCostUsd: '0' } },
    fileStatus: 'unavailable', billingError: { status: 402, body: { message: 'Insufficient funds' } },
    clientActions: { submissionFinished: true, generationFinished: true, shouldPoll: false, pollPurpose: 'none', canStartNewRequest: true, canRetryDownload: false } }
  const { gateway } = create(async () => json(value, 202))
  const result = await gateway.getReceipt('sub-1', 'receipt-1', signal())
  assert.equal(result.receiptVersion, 2)
  assert.deepEqual(result.execution, value.execution)
  assert.deepEqual(result.clientActions, value.clientActions)
  assert.deepEqual(result.billingError, value.billingError)
  assert.equal(result.fileStatus, 'unavailable')
})
const privateDetail = `${token} https://private.example/storage?credential=private-secret`
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQ2FIBAAJEAU2Vdyv6AAAAAElFTkSuQmCC', 'base64')
const pngHeaders = { 'Content-Type': 'image/png', 'Content-Length': String(png.length),
  'X-SHA256': createHash('sha256').update(png).digest('hex'), 'X-SEP-Media-Mock': 'false' }

for (const image of referenceImages) it(`image reference upload preserves ${image.mime} bytes and accepts matching metadata`, async () => {
  const sha256 = createHash('sha256').update(image.bytes).digest('hex')
  let wrongMime = false
  const { gateway } = create(async (_url, init) => {
    assert.ok(init?.body instanceof FormData)
    const file = init.body.get('file') as Blob & { name: string }
    assert.equal(file.type, image.mime)
    assert.equal(file.name, `reference.${image.extension}`)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), image.bytes)
    return json({ mock: false, referenceId: 'reference-real', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      mimeType: wrongMime ? (image.mime === 'image/png' ? 'image/jpeg' : 'image/png') : image.mime,
      byteLength: image.bytes.length, sha256, width: 1, height: 1 })
  })
  assert.equal((await gateway.uploadReference('sub-1', { bytes: image.bytes, mime: image.mime, sha256 }, signal())).referenceId, 'reference-real')
  wrongMime = true
  await assert.rejects(gateway.uploadReference('sub-1', { bytes: image.bytes, mime: image.mime, sha256 }, signal()), { code: 'SERVICE_UNAVAILABLE' })
})

it('keeps token authorization errors distinct from network failures before fetch', async () => {
  let calls = 0
  const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.example/api', token: async () => { throw new AppError('AUTH_REQUIRED') },
    fetch: async () => { calls++; throw new Error('must not fetch') } })
  await assert.rejects(gateway.getReceipt('sub-1', 'receipt-1', signal()), (error: unknown) => {
    assert.ok(error instanceof AppError)
    assert.equal(error.code, 'AUTH_REQUIRED')
    assert.equal(error.details?.stage, 'image-authorization')
    return true
  })
  assert.equal(calls, 0)
})

it('retains unregistered image business codes, request ID and HTTP status', async () => {
  const { gateway } = create(async () => json({ error: { code: 'UPSTREAM_TIMEOUT', requestId: 'req-image', source: 'upstream', message: privateDetail } }, 503))
  await assert.rejects(gateway.submit('sub-1', { ...request, quoteId: 'quote-1', clientRequestId: 'request-1' }, signal()), (error: unknown) => {
    assert.ok(error instanceof AppError)
    assert.equal(error.details?.businessCode, 'UPSTREAM_TIMEOUT')
    assert.equal(error.details?.requestId, 'req-image')
    assert.equal(error.details?.statusCode, 503)
    assert.equal(error.details?.stage, 'image-submit')
    assert.doesNotMatch(JSON.stringify(error), /private-secret/)
    return true
  })
})

it('distinguishes invalid image responses and blocked redirects from network failures', async () => {
  for (const [response, gatewayCode] of [
    [json({ unexpected: 'private response' }), 'IMAGE_INVALID_RESPONSE'],
    [new Response(null, { status: 302, headers: { Location: 'https://private.invalid' } }), 'IMAGE_REDIRECT_BLOCKED'],
  ] as const) {
    const { gateway } = create(async () => response)
    await assert.rejects(gateway.getReceipt('sub-1', 'receipt-1', signal()), (error: unknown) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'SERVICE_UNAVAILABLE')
      assert.equal(error.details?.gatewayCode, gatewayCode)
      assert.equal(error.details?.statusCode, response.status)
      assert.doesNotMatch(JSON.stringify(error), /private response|private.invalid/)
      return true
    })
  }
})

function safeError(expected: string) {
  return (error: unknown) => {
    assert.ok(error instanceof AppError)
    assert.equal(error.code, expected)
    assert.doesNotMatch(`${error.message} ${JSON.stringify(error)}`, /fixture-employment-token|private\.example|private-secret/)
    return true
  }
}

function streamed(context: TestContext, parts: (Uint8Array | Error)[], init: ResponseInit, cancelFails = false) {
  const events: string[] = []
  let reads = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[reads++]
      if (part instanceof Error) controller.error(part)
      else if (part) controller.enqueue(part)
      else controller.close()
    },
    cancel() {
      events.push('body.cancel')
      if (cancelFails) throw new Error(privateDetail)
    },
  }, { highWaterMark: 0 })
  const response = new Response(body, init)
  const getReader = body.getReader.bind(body)
  context.mock.method(body, 'getReader', () => {
    const reader = getReader()
    const cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader)
    context.mock.method(reader, 'cancel', async () => { events.push('reader.cancel'); await cancel() })
    context.mock.method(reader, 'releaseLock', () => { events.push('reader.release'); release() })
    return reader
  })
  return { response, events, reads: () => reads, body }
}

async function drain(stream: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const _chunk of stream) { /* verify the entire stream */ }
}

describe('SepRealMediaGateway response lifecycle', () => {
  for (const [status, expected] of [[401, 'AUTH_REQUIRED'], [403, 'PERMISSION_DENIED'], [429, 'RATE_LIMITED'], [500, 'SERVICE_UNAVAILABLE']] as const) {
    for (const cancelFails of [false, true]) {
      it(`maps content HTTP ${status} and cancels its body even if cancellation ${cancelFails ? 'fails' : 'succeeds'}`, async context => {
        const source = streamed(context, [Buffer.from(privateDetail)], { status }, cancelFails)
        const { gateway } = create(async () => source.response)
        await assert.rejects(gateway.content('subscription-1', 'receipt-1', 'output-1', signal()), safeError(expected))
        assert.deepEqual(source.events, ['reader.cancel', 'reader.release'])
        assert.equal(source.reads(), 2)
        assert.equal(source.body.locked, false)
      })
    }
  }

  for (const headers of [{ ...pngHeaders, 'Content-Type': 'text/html' }, { ...pngHeaders, 'Content-Length': String(contentBudget + 1) },
    { ...pngHeaders, 'X-SHA256': 'invalid' }, { ...pngHeaders, 'X-SEP-Media-Mock': 'true' }]) {
    it(`cancels invalid content headers ${JSON.stringify(headers)} before consuming bytes`, async context => {
      const source = streamed(context, [png], { headers }, true)
      const { gateway } = create(async () => source.response)
      await assert.rejects(gateway.content('subscription-1', 'receipt-1', 'output-1', signal()), safeError('SERVICE_UNAVAILABLE'))
      assert.deepEqual(source.events, ['body.cancel'])
      assert.equal(source.reads(), 0)
    })
  }

  for (const failure of ['read', 'length', 'budget', 'hash'] as const) {
    it(`cancels then releases content reader after ${failure} failure`, async context => {
      const parts = failure === 'read' ? [new Error(privateDetail)] : failure === 'budget'
        ? [Buffer.alloc(contentBudget + 1)] : [png]
      const headers = { ...pngHeaders, ...(failure === 'length' ? { 'Content-Length': String(png.length - 1) } : {}),
        ...(failure === 'budget' ? { 'Content-Length': String(contentBudget) } : {}), ...(failure === 'hash' ? { 'X-SHA256': '0'.repeat(64) } : {}) }
      const source = streamed(context, parts, { headers }, true)
      const { gateway } = create(async () => source.response)
      await assert.rejects(async () => drain(await gateway.content('subscription-1', 'receipt-1', 'output-1', signal())), safeError('SERVICE_UNAVAILABLE'))
      assert.ok(source.events.includes('reader.cancel'))
      assert.ok(source.events.indexOf('reader.cancel') < source.events.indexOf('reader.release'))
      assert.equal(source.body.locked, false)
      if (failure === 'budget' || failure === 'length') assert.equal(source.reads(), 1)
    })
  }

  it('cancels and unlocks content when its consumer stops early', async context => {
    const source = streamed(context, [png, Buffer.from(privateDetail)], { headers: pngHeaders }, true)
    const { gateway } = create(async () => source.response)
    for await (const chunk of await gateway.content('subscription-1', 'receipt-1', 'output-1', signal())) {
      assert.deepEqual(chunk, png)
      break
    }
    assert.deepEqual(source.events, ['reader.cancel', 'body.cancel', 'reader.release'])
    assert.equal(source.reads(), 1)
    assert.equal(source.body.locked, false)
  })

  for (const length of [undefined, '1']) {
    it(`enforces actual JSON bytes with ${length ? 'a false' : 'no'} Content-Length`, async context => {
      const source = streamed(context, [Buffer.alloc(jsonBudget, 0x20), Buffer.from('x'), Buffer.from(privateDetail)], {
        headers: { 'Content-Type': 'application/json', ...(length ? { 'Content-Length': length } : {}) },
      }, true)
      const { gateway } = create(async () => source.response)
      await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError('SERVICE_UNAVAILABLE'))
      assert.equal(source.reads(), 2, 'Stop at the first byte over budget without reading the rest.')
      assert.deepEqual(source.events, ['reader.cancel', 'body.cancel', 'reader.release'])
      assert.equal(source.body.locked, false)
    })
  }

  for (const contentType of [undefined, 'text/html', 'text/plain', 'application/octet-stream']) {
    it(`rejects JSON Content-Type ${contentType ?? 'missing'} without reading the response`, async context => {
      const source = streamed(context, [Buffer.from(privateDetail)], { headers: contentType ? { 'Content-Type': contentType } : {} }, true)
      const { gateway } = create(async () => source.response)
      await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError('SERVICE_UNAVAILABLE'))
      assert.equal(source.reads(), 0)
      assert.deepEqual(source.events, ['body.cancel'])
    })
  }

  it('cancels oversized advertised JSON before reading its body', async context => {
    const source = streamed(context, [Buffer.from(privateDetail)], {
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(jsonBudget + 1) },
    }, true)
    const { gateway } = create(async () => source.response)
    await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError('SERVICE_UNAVAILABLE'))
    assert.equal(source.reads(), 0)
    assert.deepEqual(source.events, ['body.cancel'])
  })

  it('accepts exactly 64KiB of chunked JSON without calling response.text()', async context => {
    const encoded = Buffer.from(JSON.stringify(receipt))
    const source = streamed(context, [encoded.subarray(0, 3), encoded.subarray(3), Buffer.alloc(jsonBudget - encoded.length, 0x20)], {
      headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
    })
    context.mock.method(source.response, 'text', async () => { assert.fail('JSON must be read with a bounded reader.') })
    const { gateway } = create(async () => source.response)
    assert.equal((await gateway.getReceipt('subscription-1', 'receipt-1', signal())).receiptId, receipt.receiptId)
    assert.deepEqual(source.events, ['reader.release'])
    assert.equal(source.body.locked, false)
  })

  for (const failure of ['read', 'parse', 'schema'] as const) {
    it(`sanitizes JSON ${failure} failure and cancels before unlocking`, async context => {
      const source = streamed(context, [failure === 'read' ? new Error(privateDetail)
        : Buffer.from(failure === 'parse' ? privateDetail : JSON.stringify({ secret: privateDetail }))], { headers: { 'Content-Type': 'application/json' } })
      const { gateway } = create(async () => source.response)
      await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError('SERVICE_UNAVAILABLE'))
      assert.ok(source.events.indexOf('reader.cancel') >= 0)
      assert.ok(source.events.indexOf('reader.cancel') < source.events.indexOf('reader.release'))
      assert.equal(source.body.locked, false)
    })
  }

  for (const [status, expected] of [[401, 'AUTH_REQUIRED'], [403, 'PERMISSION_DENIED'], [429, 'RATE_LIMITED'], [404, 'NOT_FOUND']] as const) {
    it(`retains JSON HTTP ${status} mapping while reading error evidence`, async context => {
      const source = streamed(context, [Buffer.from(privateDetail)], { status }, true)
      const { gateway } = create(async () => source.response)
      await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError(expected))
      assert.deepEqual(source.events, ['reader.cancel', 'reader.release'])
      assert.equal(source.reads(), 2)
    })
  }
})

describe('SepRealMediaGateway', () => {
  it('preserves missing-spec request diagnostics without submitting or retrying generation', async () => {
    const { gateway, calls } = create(async () => json({ error: {
      code: 'MISSING_SPEC', field: 'requestedSpec.size', source: 'request', stage: 'quote',
      recovery: 'revise_request', submissionState: 'not_submitted', billingState: 'not_reserved', retryable: false,
      message: privateDetail,
    } }, 422))
    await assert.rejects(gateway.quote('subscription-1', request, signal()), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'MISSING_SPEC')
      assert.deepEqual(error.details, {
        resource: 'image', stage: 'image-quote', statusCode: 422, businessCode: 'MISSING_SPEC', field: 'requestedSpec.size',
        source: 'request', recovery: 'revise_request', submissionState: 'not_submitted', billingState: 'not_reserved', retryable: false,
      })
      assert.doesNotMatch(JSON.stringify(error), /private-secret|private\.example|fixture-employment-token/)
      return true
    })
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/quotes$/)
  })
  it('sends the configured Web origin on JSON writes, uploads and recovery requests', async () => {
    const calls: string[] = []
    const gateway = new SepRealMediaGateway({ baseUrl: 'https://api.example/api/',
      webOrigin: 'https://WEB.example:443/workspace', token: async () => token,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers)
        assert.equal(headers.get('Origin'), 'https://web.example')
        assert.equal(headers.get('Referer'), 'https://web.example/')
        assert.equal(headers.get('Authorization'), `Bearer ${token}`)
        calls.push(`${init?.method} ${new URL(String(input)).pathname}`)
        return json({}, 403)
      } })
    await assert.rejects(gateway.quote('subscription-1', request, signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(gateway.submit('subscription-1', { ...request, clientRequestId: 'request-1', quoteId: 'quote-1' }, signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(gateway.uploadReference('subscription-1', { bytes: png, mime: 'image/png', sha256: pngHeaders['X-SHA256'] }, signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(gateway.getReceipt('subscription-1', 'receipt-1', signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(gateway.cancel('subscription-1', 'receipt-1', signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(gateway.content('subscription-1', 'receipt-1', 'output-1', signal()), safeError('PERMISSION_DENIED'))
    assert.equal(calls.length, 6)
  })

  it('maps a bounded, structured backend error without exposing its message or URL', async () => {
    const gateway = new SepRealMediaGateway({ baseUrl: 'https://sep.example/api/', token: async () => token,
      fetch: async () => json({ error: { code: 'INVALID_ARGUMENT', field: 'parameters.size', recovery: 'query_original', message: `${privateDetail}` } }, 400) })
    await assert.rejects(gateway.quote('subscription-1', request, signal()), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.equal(error.details?.field, 'parameters.size')
      assert.equal(error.details?.businessCode, 'INVALID_ARGUMENT')
      assert.equal(error.details?.recovery, 'query_original')
      assert.doesNotMatch(error.message, /fixture-employment-token|private\.example|private-secret/)
      return true
    })
  })

  it('posts once and queries the original client request ID after an unknown result', async () => {
    const { gateway, calls } = create(async (_input, init) => init?.method === 'POST' ? json(receipt, 202) : json(receipt))
    const result = await gateway.submit('subscription-1', { ...request, clientRequestId: 'request-1', quoteId: 'quote-1' }, signal())
    assert.equal(result.status, 'SUBMISSION_UNKNOWN')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.url, 'https://sep.example/api/gateway/v1/media/real/requests')
    assert.equal(calls[0]?.auth, `Bearer ${token}`)
    const found = await gateway.findReceipt('subscription-1', 'request-1', signal())
    assert.equal(found?.clientRequestId, 'request-1')
    assert.equal(calls[1]?.url, 'https://sep.example/api/gateway/v1/media/real/requests/by-client-id/request-1')
    assert.equal(calls[1]?.method, 'GET')
  })

  it('preserves safe recovery details from a failed content response', async () => {
    const { gateway } = create(async () => json({ error: {
      code: 'MEDIA_RESULT_EXPIRED', field: 'outputId', recovery: 'query_original', message: privateDetail,
    } }, 410))
    await assert.rejects(gateway.content('subscription-1', 'receipt-1', 'output-1', signal()), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.details?.businessCode, 'MEDIA_RESULT_EXPIRED')
      assert.equal(error.details?.field, 'outputId')
      assert.equal(error.details?.stage, 'image-save')
      assert.equal(error.details?.recovery, 'query_original')
      assert.doesNotMatch(`${error.message} ${JSON.stringify(error)}`, /fixture-employment-token|private\.example|private-secret/)
      return true
    })
  })

  it('rejects fake, unavailable, malformed and expired quote responses', async () => {
    const valid = { mock: false, quoteId: 'quote-1', expiresAt: new Date(Date.now() + 60_000).toISOString(), semanticSha256: realMediaSemanticHash(request),
      pricingStatus: 'quoted', amountCny: '0.120000', pricingVersion: 'price-v1', billingStatus: 'NOT_RESERVED',
      funding: { creditCny: '1.000000', memberWalletCny: '2.000000', personalCny: '3.000000' } }
    const good = create(async () => json(valid))
    const quote = await good.gateway.quote('subscription-1', request, signal())
    assert.equal(quote.amount, '0.120000')
    assert.equal(quote.currency, 'CNY')
    assert.equal(quote.requestHash, valid.semanticSha256)
    const mismatch = create(async () => json({ ...valid, semanticSha256: 'a'.repeat(64) }))
    await assert.rejects(mismatch.gateway.quote('subscription-1', request, signal()), safeError('PERMISSION_DENIED'))
    await assert.rejects(good.gateway.quote('subscription-1', { ...request, parameters: { ...request.parameters, quality: 'low' } }, signal()), safeError('PERMISSION_DENIED'))
    for (const invalid of [{ ...valid, mock: true }, { ...valid, pricingStatus: 'unavailable' }, { ...valid, amountCny: 'unknown' },
      { ...valid, expiresAt: 'not-a-date' }]) {
      const { gateway } = create(async () => json(invalid))
      await assert.rejects(gateway.quote('subscription-1', request, signal()), error => error instanceof AppError && error.code === 'SERVICE_UNAVAILABLE')
    }
  })

  it('maps real runtime tools onto the local media tool contract without changing mock capabilities', () => {
    const mapped = toLocalMediaCapabilities({ mock: false, protocolVersion: 1, persistence: 'database', tools: ['image_generate', 'image_edit'], profiles: [{
      profileId: 'image-prod', kind: 'image', displayName: 'Production image', configVersion: 'cfg-v1', operations: ['generate', 'edit'], executionMode: 'sync-response',
      capabilities: { supportsReferenceImage: true, maxOutputs: 4, sizes: ['1024x1024', '1536x1024'], maxWidth: 1536, maxHeight: 1024 },
    }] })
    assert.ok(mapped.tools.includes('media_generate_image'))
    assert.deepEqual(mapped.profiles[0]?.allowedAspectRatios, ['1:1', '3:2'])
    assert.deepEqual(toLocalMediaCapabilities({ protocolVersion: 1, executionAvailable: false, defaultProfileId: null, tools: [], profiles: [] }),
      { protocolVersion: 1, tools: [], profiles: [] })
  })

  it('returns a verified output stream and sanitizes malformed storage responses', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQ2FIBAAJEAU2Vdyv6AAAAAElFTkSuQmCC', 'base64')
    const hash = createHash('sha256').update(png).digest('hex')
    const { gateway } = create(async () => new Response(png, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length),
      'X-SHA256': hash, 'X-SEP-Media-Mock': 'false' } }))
    const chunks: Buffer[] = []
    for await (const chunk of await gateway.content('subscription-1', 'receipt-1', 'output-1', signal())) chunks.push(Buffer.from(chunk))
    assert.deepEqual(Buffer.concat(chunks), png)
    const { gateway: bad } = create(async () => new Response(png, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length),
      'X-SHA256': '0'.repeat(64), 'X-SEP-Media-Mock': 'false' } }))
    await assert.rejects(async () => { for await (const _chunk of await bad.content('subscription-1', 'receipt-1', 'output-1', signal())) { /* drain */ } },
      error => error instanceof AppError && !error.message.includes(token))
  })
})

describe('V3 image quotes', () => {
  it('accepts CNY quotes with null USD while still rejecting invalid monetary values', async () => {
    const spec = { size: '1024x1024', count: 1, quality: 'high' }
    const input = { ...request, protocolVersion: 3 as const, parameters: spec, requestedSpec: spec, specRevision: 1 }
    const quote = { mock: false, protocolVersion: 3, semanticHashVersion: 3, specRevision: 1,
      profileId: input.profileId, configVersion: input.configVersion, modelId: 'image-model', adapterVersion: 'adapter-v1',
      amountUsd: null, connectionFingerprint: 'b'.repeat(64), effectiveSpec: spec,
      billingDimensions: spec, normalizationNotes: [], quoteId: 'quote-cny',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), semanticSha256: 'c'.repeat(64),
      pricingStatus: 'quoted', amountCny: '1.000000', pricingVersion: 'p1', billingStatus: 'NOT_RESERVED',
      funding: { creditCny: '1.000000', memberWalletCny: '0.000000', personalCny: '0.000000' } }
    for (const amountUsd of [null, '0.01']) {
      const { gateway } = create(async () => json({ ...quote, amountUsd }))
      const result = await gateway.quote('sub-1', input, signal())
      assert.equal(result.amount, '1.000000')
      assert.equal(result.currency, 'CNY')
      assert.equal(result.quoteId, 'quote-cny')
      assert.deepEqual(result.effectiveSpec, spec)
    }
    for (const invalid of [
      ...[null, 'unknown', '-1.000000', '1'].map(amountCny => ({ ...quote, amountCny })),
      ...[undefined, '', 'unknown', '-0.01', 0.01].map(amountUsd => ({ ...quote, amountUsd })),
    ]) {
      const { gateway } = create(async () => json(invalid))
      await assert.rejects(gateway.quote('sub-1', input, signal()), safeError('SERVICE_UNAVAILABLE'))
    }
  })

  it('transmits free specifications unchanged and rejects a quote that silently changes them', async () => {
    const spec = { width: 1600, height: 2400, quality: 'ultra', count: 7 }
    const input = { ...request, protocolVersion: 3 as const, parameters: spec, requestedSpec: spec,
      parameterSources: { width: 'user' as const, height: 'user' as const, quality: 'model' as const, count: 'user' as const }, specRevision: 2 }
    const quote = { mock: false, protocolVersion: 3, semanticHashVersion: 3, specRevision: 2, profileId: input.profileId, configVersion: input.configVersion,
      modelId: 'image-model', adapterVersion: 'adapter-v1', amountUsd: '0.01', connectionFingerprint: 'b'.repeat(64),
      billingDimensions: { size: '1600x2400', count: 7, quality: 'ultra' }, normalizationNotes: [],
      quoteId: 'quote-v3', expiresAt: new Date(Date.now() + 60000).toISOString(),
      semanticSha256: 'c'.repeat(64), effectiveSpec: spec, pricingStatus: 'quoted', amountCny: '1.000000', pricingVersion: 'p1',
      billingStatus: 'NOT_RESERVED', funding: { creditCny: '1.000000', memberWalletCny: '0.000000', personalCny: '0.000000' } }
    const { gateway, calls } = create(async url => String(url).endsWith('/quotes') ? json(quote) : json({ ...receipt,
      clientRequestId: 'request-v3', protocolVersion: 3, semanticHashVersion: 3, specRevision: 2, effectiveSpec: spec,
      acceptance: { status: 'matched', mismatchedFields: [], unknownFields: [] } }))
    const result = await gateway.quote('sub-1', input, signal())
    assert.deepEqual(result.effectiveSpec, spec)
    const body = JSON.parse(calls[0].body)
    assert.deepEqual(body.requestedSpec, spec)
    assert.equal('parameters' in body, false)
    assert.equal('aspectRatio' in body.requestedSpec, false)
    assert.equal('outputFormat' in body.requestedSpec, false)
    await gateway.submit('sub-1', { ...input, quoteId: result.quoteId, clientRequestId: 'request-v3' }, signal())
    assert.deepEqual(calls.map(call => new URL(call.url).pathname.split('/').at(-1)), ['quotes', 'requests'])
    assert.deepEqual(JSON.parse(calls[1]!.body).requestedSpec, spec)
    const changed = create(async () => json({ ...quote, effectiveSpec: { ...spec, width: 1024 } }))
    await assert.rejects(changed.gateway.quote('sub-1', input, signal()), safeError('SPEC_CONFLICT'))
    const unmapped = create(async () => assert.fail('Unsupported adapter fields must be rejected before network access.'))
    await assert.rejects(unmapped.gateway.quote('sub-1', { ...input, requestedSpec: { ...spec, outputFormat: 'image/png' } }, signal()),
      error => error instanceof AppError && error.code === 'ADAPTER_FIELD_UNMAPPED')
    await assert.rejects(unmapped.gateway.submit('sub-1', { ...input, quoteId: 'quote-v3', clientRequestId: 'request-v3',
      requestedSpec: { ...spec, outputFormat: 'image/png' } }, signal()), error => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'ADAPTER_FIELD_UNMAPPED')
      assert.equal(error.details?.stage, 'image-submit')
      return true
    })
    assert.equal(unmapped.calls.length, 0)
  })
})

describe('V3 asynchronous image receipts', () => {
  it('accepts an authorized V3 async receipt while preserving the legacy execution-mode contract', async () => {
    const asynchronous = { ...receipt, protocolVersion: 3, semanticHashVersion: 3, specRevision: 1,
      effectiveSpec: { size: '1024x1024', count: 1, quality: 'high' }, acceptance: { status: 'matched', mismatchedFields: [], unknownFields: [] },
      executionMode: 'async-query', status: 'RUNNING' }
    const accepted = create(async () => json(asynchronous))
    assert.equal((await accepted.gateway.getReceipt('sub-1', receipt.receiptId, signal())).status, 'RUNNING')
    const legacy = create(async () => json({ ...receipt, executionMode: 'async-query' }))
    await assert.rejects(legacy.gateway.getReceipt('sub-1', receipt.receiptId, signal()), safeError('SERVICE_UNAVAILABLE'))
  })
})

describe('V3 image output resource boundaries', () => {
  it('reads seventeen outputs and high-index output errors within the response byte budget', async () => {
    const raw = { ...receipt, protocolVersion: 3, semanticHashVersion: 3, specRevision: 1,
      effectiveSpec: { size: '1024x1024', count: 1, quality: 'high' }, acceptance: { status: 'matched', mismatchedFields: [], unknownFields: [] },
      status: 'SUCCEEDED', billingStatus: 'SETTLED',
      outputs: Array.from({ length: 17 }, (_, index) => ({ outputId: `output-${index}`, kind: 'image', mimeType: 'image/png',
        byteLength: png.length, width: 1, height: 1, sha256: pngHeaders['X-SHA256'], expiresAt: null })),
      outputErrors: [{ index: 20, code: 'OUTPUT_FAILED' }] }
    const { gateway } = create(async () => json(raw))
    const result = await gateway.getReceipt('sub-1', receipt.receiptId, signal())
    assert.equal(result.outputs.length, 17)
    assert.deepEqual(result.outputErrors, [{ index: 20, code: 'OUTPUT_FAILED' }])
  })

  it('rejects a count that cannot fit the response safety budget before any network or paid submission', async () => {
    const { gateway, calls } = create(async () => assert.fail('No upstream call is authorized before local safety validation.'))
    const spec = { count: 10000 }
    await assert.rejects(gateway.quote('sub-1', { ...request, protocolVersion: 3, parameters: spec, requestedSpec: spec,
      parameterSources: { count: 'user' }, specRevision: 1 }, signal()), (error: unknown) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.equal(error.details?.source, 'client')
      assert.equal(error.details?.reasonCode, 'LOCAL_RESPONSE_SIZE_LIMIT')
      assert.equal(error.details?.submissionState, 'not_submitted')
      return true
    })
    assert.equal(calls.length, 0)
  })
})
