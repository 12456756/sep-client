import { createHash } from 'node:crypto'
import { uploadedVideoReferenceSchema, MAX_VIDEO_REFERENCE_BYTES, type UploadedVideoReference } from '../../src/shared/video-references'
import { MAX_REFERENCE_IMAGE_UPLOAD_BYTES } from '../../src/shared/media-references'
import type { z } from 'zod'
import { z as schema } from 'zod'
import {
  videoProfilesResponseSchema, videoQuoteResponseSchema, videoReceiptSchema, videoReferenceSchema,
  videoRequestSchema, videoRequestWithIdentitySchema,
  type VideoGatewayPort, type VideoQuote, type VideoReceipt, type VideoRequest,
} from '../../src/shared/video-media'
import * as fixture from '../../src/shared/fixtures/media-video-v1.json'
import { SEP_MEDIA_MOCK_PNG_BASE64, SEP_MEDIA_MOCK_PNG_SHA256 } from '../common/platform/sep-media-gateway-contract'
import { VideoRequestError, type VideoErrorSource, type VideoRequestStage } from '../errors/video-request-error'
import { mediaSubmissionEvidence, type MediaSubmissionEvidence } from '../common/platform/media-submission-evidence'
import { AppError } from '../errors/app-error'
import { inspectMediaImage } from './media-image'
import { config } from '../common/config'
import { platformSourceHeaders } from '../common/platform/platform-source-headers'
import { mediaFailureCodeSchema } from '../../src/shared/media-failure'
import { mediaToolFailureFrom } from '../errors/media-tool-error'
import type { ErrorCode } from '../errors/error-codes'
import { isMediaSpecError, mediaSpecsEqual } from '../../src/shared/media-spec-contract'
import { safeMediaUpstreamError, safeMediaUpstreamMessage } from '../common/media-upstream-error'
import { readApiDiagnostic, safeApiDiagnostic, transportApiDiagnostic } from '../common/platform/api-diagnostic'
import { logger } from '../common/logger'
import { UploadLimitError } from '../errors/upload-limit-error'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { AuthApiError } from '../common/platform/platform-api'
import { safeMediaExecutionFields } from '../common/media-execution'

const id = schema.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const JSON_BUDGET = 256 * 1024
const log = logger.child('sep-video-gateway')
const diagnosticMimeTypes = new Set(['application/json', 'application/problem+json', 'text/html', 'text/plain', 'application/octet-stream'])
type JsonResponseFailure = 'unexpected-content-type' | 'missing-body' | 'body-read-failed' | 'response-too-large' | 'length-mismatch' | 'invalid-json' | 'schema-mismatch' | 'mode-mismatch'
const referenceBytes = Buffer.from(SEP_MEDIA_MOCK_PNG_BASE64, 'base64')
const videoBytes = Buffer.from(fixture.mediaFixture.base64, 'base64')
export class SepVideoGatewayError extends VideoRequestError {
  readonly gatewayCode: string
  constructor(gatewayCode: string, statusCode = 0, stage?: VideoRequestStage, details?: { businessCode?: string | null; source?: VideoErrorSource; requestId?: string | null; message?: string; diagnostic?: ApiDiagnostic; submissionEvidence?: MediaSubmissionEvidence }) {
    super({ gatewayCode, statusCode, stage, ...details })
    this.gatewayCode = gatewayCode
    this.name = gatewayCode === 'VIDEO_ABORTED' ? 'AbortError' : 'SepVideoGatewayError'
  }
}

export interface SepMockVideoGatewayOptions {
  mock: true
  /** SEP API root, e.g. http://127.0.0.1:3001/api. Never a provider URL. */
  baseUrl: string
  webOrigin?: string
  subscriptionId: string
  token: (subscriptionId: string, signal: AbortSignal) => Promise<string>
  fetch?: typeof fetch
}
export type SepRealVideoGatewayOptions = Omit<SepMockVideoGatewayOptions, 'mock'> & { mock: false }
type GatewayOptions = SepMockVideoGatewayOptions | SepRealVideoGatewayOptions
const MAX_REAL_VIDEO_BYTES = 256 * 1024 * 1024

function parse<T>(contract: z.ZodType<T>, value: unknown, code = 'VIDEO_INVALID_RESPONSE'): T {
  const result = contract.safeParse(value)
  if (!result.success) throw new SepVideoGatewayError(code)
  return result.data
}

function requestStage(path: string, method: 'GET' | 'POST'): VideoRequestStage | undefined {
  if (path.endsWith('/content')) return 'video-save'
  if (method === 'GET') return 'video-query'
  if (path === '/quotes') return 'video-quote'
  if (path === '/requests') return 'video-submit'
  if (path.startsWith('/video-references?')) return 'video-reference-upload'
  return undefined
}

function videoBillingDimensionsMatch(request: Pick<VideoRequest, 'requestedSpec' | 'operation'>, billing: NonNullable<VideoReceipt['billingDimensions']>): boolean {
  const spec = request.requestedSpec
  if (!spec) return false
  const resolution = spec.resolution ?? (spec.width !== undefined && spec.height !== undefined ? `${spec.width}x${spec.height}` : undefined)
  return billing.operation === request.operation && billing.durationSeconds === spec.durationSeconds && billing.resolution === resolution
}

function validateV3Receipt(receipt: VideoReceipt, request?: VideoRequest): VideoReceipt {
  if (receipt.protocolVersion !== 3) {
    if (request?.protocolVersion === 3) throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
    return receipt
  }
  const measured = receipt.actualSpec !== undefined && 'source' in receipt.actualSpec && receipt.actualSpec.source === 'measured'
  if (receipt.semanticHashVersion !== 3 || receipt.specRevision === undefined || !receipt.effectiveSpec || !receipt.billingDimensions ||
    receipt.billingDimensions.operation !== receipt.operation || receipt.deliveryStatus === undefined || receipt.acceptance !== receipt.deliveryStatus ||
    (receipt.status === 'SUCCEEDED' || receipt.status === 'PARTIAL_SUCCEEDED') && !measured ||
    receipt.deliveryStatus === 'matched' && !measured ||
    request && (receipt.specRevision !== request.specRevision || !mediaSpecsEqual(request.requestedSpec!, receipt.effectiveSpec) ||
      !videoBillingDimensionsMatch(request, receipt.billingDimensions))) {
    throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
  }
  return receipt
}

async function abortable<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(new SepVideoGatewayError('VIDEO_ABORTED'))
    signal.addEventListener('abort', aborted, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return action() }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', aborted))
  })
}

/** Shared authenticated transport; mode determines the endpoint and every response contract. */
class SepVideoGateway implements VideoGatewayPort {
  private readonly root: string
  private readonly fetcher: typeof fetch
  private readonly sourceHeaders: { Origin: string; Referer: string }

  constructor(private readonly options: GatewayOptions) {
    try {
      const url = new URL(options.baseUrl)
      if (typeof options.mock !== 'boolean' || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || options.baseUrl.includes('?') || options.baseUrl.includes('#')) throw new Error()
      this.root = `${url.href.replace(/\/+$/, '')}/gateway/v1/media/${options.mock ? 'video' : 'video-real'}`
      const web = new URL(options.webOrigin ?? config.SEP_WEB_ORIGIN)
      if (!['http:', 'https:'].includes(web.protocol) || web.username || web.password) throw new Error()
      this.sourceHeaders = platformSourceHeaders(web.origin)
    } catch {
      throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST')
    }
    parse(id, options.subscriptionId, 'VIDEO_INVALID_REQUEST')
    this.fetcher = options.fetch ?? globalThis.fetch
  }

  async profiles(signal: AbortSignal) {
    return this.json('/profiles', 'GET', undefined, videoProfilesResponseSchema, signal)
  }

  async uploadReference(bytes: Uint8Array, signal: AbortSignal) {
    if (this.options.mock ? !referenceBytes.equals(bytes) : bytes.length < 24 || bytes.length > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST')
    let dimensions: { width: number; height: number }
    let mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
    try {
      const image = inspectMediaImage(bytes)
      if (image.width > 4096 || image.height > 4096) throw new Error()
      dimensions = image
      mimeType = image.mime
    } catch { throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST') }
    const hash = createHash('sha256').update(bytes).digest('hex')
    const body = new FormData()
    const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png'
    body.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), `video-reference.${extension}`)
    const result = await this.json('/references', 'POST', body, videoReferenceSchema, signal)
    if (result.sha256.toLowerCase() !== hash || result.byteLength !== bytes.length || result.width !== dimensions.width || result.height !== dimensions.height || result.mimeType !== mimeType || !this.options.mock && Date.parse(result.expiresAt) <= Date.now() || this.options.mock && (result.sha256.toLowerCase() !== SEP_MEDIA_MOCK_PNG_SHA256 || result.width !== 1 || result.height !== 1)) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
    return result
  }

  async quote(input: Omit<VideoRequest, 'clientRequestId' | 'quoteId'>, signal: AbortSignal): Promise<VideoQuote> {
    const request = parse(videoRequestSchema, input, 'VIDEO_INVALID_REQUEST')
    if (request.protocolVersion === 3 && this.options.mock) throw new AppError('UPGRADE_REQUIRED')
    const { parameters: _parameters, ...versioned } = request
    const value = await this.json('/quotes', 'POST', request.protocolVersion === 3 ? versioned : request, videoQuoteResponseSchema, signal)
    if (request.protocolVersion === 3 && (value.mock || value.protocolVersion !== 3 || value.semanticHashVersion !== 3 || value.specRevision !== request.specRevision || !value.effectiveSpec || !mediaSpecsEqual(request.requestedSpec!, value.effectiveSpec) || !value.billingDimensions || !videoBillingDimensionsMatch(request, value.billingDimensions))) {
      throw new AppError('SPEC_CONFLICT', { details: { field: 'effectiveSpec', source: 'platform', stage: 'video-quote' } })
    }
    return { quoteId: value.quoteId, requestHash: value.semanticSha256.toLowerCase(), expiresAt: Date.parse(value.expiresAt), status: value.pricingStatus, amount: value.amountCny, currency: value.mock ? 'MOCK' : 'CNY',
      ...(!value.mock ? { pricingVersion: value.pricingVersion, funding: value.funding,
        ...(value.amountUsd === null ? {} : { amountUsd: value.amountUsd }),
        ...(value.usdToCnyRate === null ? {} : { usdToCnyRate: value.usdToCnyRate }),
        ...(value.protocolVersion === 3 ? { protocolVersion: 3 as const, specRevision: value.specRevision, effectiveSpec: value.effectiveSpec } : {}) } : {}) }
  }

  async uploadVideoReference(input: { file: Blob; sha256: string; profileId: string; configVersion: string }, signal: AbortSignal, onProgress?: (percent: number) => void): Promise<UploadedVideoReference> {
    if (this.options.mock || !input.file.size || input.file.size > MAX_VIDEO_REFERENCE_BYTES
      || !['video/mp4', 'video/quicktime'].includes(input.file.type) || !/^[a-f0-9]{64}$/.test(input.sha256)) throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST')
    const profileId = parse(schema.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/), input.profileId, 'VIDEO_INVALID_REQUEST')
    const version = parse(schema.string().min(1).max(128), input.configVersion, 'VIDEO_INVALID_REQUEST')
    const form = new FormData()
    form.append('file', input.file, input.file.type === 'video/quicktime' ? 'reference.mov' : 'reference.mp4')
    const encoded = new Request(this.root, { method: 'POST', body: form })
    let sent = 0
    const stream = encoded.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
      signal.throwIfAborted()
      sent += chunk.byteLength
      onProgress?.(Math.min(99, Math.floor(sent / input.file.size * 100)))
      controller.enqueue(chunk)
    } }))
    const body = new Request(this.root, { method: 'POST', headers: encoded.headers, body: stream, duplex: 'half' } as RequestInit)
    const path = `/video-references?${new URLSearchParams({ profileId, configVersion: version })}`
    const result = await this.json(path, 'POST', body, uploadedVideoReferenceSchema, signal)
    if (result.profileId !== profileId || result.configVersion !== version || result.sha256.toLowerCase() !== input.sha256
      || result.byteLength !== input.file.size || result.mimeType !== input.file.type || Date.parse(result.expiresAt) <= Date.now()) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
    onProgress?.(100)
    return result
  }

  async submit(input: VideoRequest, signal: AbortSignal): Promise<VideoReceipt> {
    let request: VideoRequest
    try {
      signal.throwIfAborted()
      request = parse(videoRequestWithIdentitySchema, input, 'VIDEO_INVALID_REQUEST')
      if (request.protocolVersion === 3 && this.options.mock) throw new AppError('UPGRADE_REQUIRED')
    } catch (error) {
      throw new AppError(error instanceof AppError ? error.code : 'INVALID_ARGUMENT', { cause: error,
        details: { stage: 'video-submit', submissionState: 'not_submitted', billingState: 'not_reserved', submissionConfirmedNotSent: true } })
    }
    const { parameters: _parameters, ...versioned } = request
    const receipt = validateV3Receipt(await this.receipt('/requests', 'POST', request.protocolVersion === 3 ? versioned : request, signal), request)
    if (receipt.clientRequestId !== request.clientRequestId || receipt.profileId !== request.profileId || receipt.configVersion !== request.configVersion || receipt.operation !== request.operation) throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
    return receipt
  }

  async findReceipt(clientRequestId: string, signal: AbortSignal): Promise<VideoReceipt | null> {
    const requestId = parse(id, clientRequestId, 'VIDEO_INVALID_REQUEST')
    try {
      const receipt = await this.receipt(`/requests/by-client-id/${requestId}`, 'GET', undefined, signal)
      if (receipt.clientRequestId !== requestId) throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
      return receipt
    } catch (error) {
      if (error instanceof SepVideoGatewayError && error.statusCode === 404 && error.source !== 'upstream') return null
      throw error
    }
  }

  async getReceipt(receiptId: string, signal: AbortSignal): Promise<VideoReceipt> {
    const receipt = await this.receipt(`/requests/${parse(id, receiptId, 'VIDEO_INVALID_REQUEST')}`, 'GET', undefined, signal)
    if (receipt.receiptId !== receiptId) throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
    return receipt
  }

  async cancel(receiptId: string, signal: AbortSignal): Promise<void> {
    if (!this.options.mock) {
      const receipt = await this.receipt(`/requests/${parse(id, receiptId, 'VIDEO_INVALID_REQUEST')}/cancel`, 'POST', {}, signal)
      if (receipt.receiptId !== receiptId) throw new SepVideoGatewayError('VIDEO_RECEIPT_MISMATCH')
      return
    }
    const { response } = await this.request(`/requests/${parse(id, receiptId, 'VIDEO_INVALID_REQUEST')}/cancel`, 'POST', {}, 'application/json', signal)
    this.discard(response)
    throw new SepVideoGatewayError('VIDEO_INVALID_RESPONSE')
  }

  async content(receiptId: string, outputId: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    if (!this.options.mock) return this.realContent(receiptId, outputId, signal)
    const { response, token } = await this.request(`/requests/${parse(id, receiptId, 'VIDEO_INVALID_REQUEST')}/outputs/${parse(id, outputId, 'VIDEO_INVALID_REQUEST')}/content`, 'GET', undefined, 'video/mp4', signal)
    const length = this.length(response, videoBytes.length)
    if (this.mime(response) !== 'video/mp4' || response.headers.get('X-SEP-Media-Mock') !== 'true' || response.headers.get('X-SHA256')?.toLowerCase() !== fixture.mediaFixture.sha256) {
      this.discard(response)
      throw new SepVideoGatewayError('VIDEO_INVALID_RESPONSE')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new SepVideoGatewayError('VIDEO_INVALID_RESPONSE')
    const onAbort = () => { void reader.cancel().catch(() => undefined) }
    signal.addEventListener('abort', onAbort, { once: true })
    return (async function* () {
      let size = 0
      const hash = createHash('sha256')
      try {
        for (;;) {
          const chunk = await abortable(signal, () => reader.read())
          signal.throwIfAborted()
          if (chunk.done) break
          const nextSize = size + chunk.value.byteLength
          if (nextSize > videoBytes.length || !videoBytes.subarray(size, nextSize).equals(chunk.value)) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
          size = nextSize
          hash.update(chunk.value)
          yield chunk.value
        }
        if (size !== videoBytes.length || length !== null && size !== length || hash.digest('hex') !== fixture.mediaFixture.sha256) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
      } catch (error) {
        if (signal.aborted) throw new SepVideoGatewayError('VIDEO_ABORTED')
        if (error instanceof SepVideoGatewayError) throw error
        throw new SepVideoGatewayError('VIDEO_NETWORK_ERROR', 0, 'video-save', { diagnostic: transportApiDiagnostic(error, 'video-save', [token]) })
      } finally {
        signal.removeEventListener('abort', onAbort)
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    })()
  }

  private async receipt(path: string, method: 'GET' | 'POST', body: unknown, signal: AbortSignal): Promise<VideoReceipt> {
    const raw = await this.json(path, method, body, videoReceiptSchema, signal)
    const receipt = raw.upstreamError ? { ...raw, upstreamError: safeMediaUpstreamError(raw.upstreamError) } : raw
    return validateV3Receipt(receipt.deliveryStatus && receipt.acceptance === undefined ? { ...receipt, acceptance: receipt.deliveryStatus } : receipt)
  }

  private async realContent(receiptId: string, outputId: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    parse(id, outputId, 'VIDEO_INVALID_REQUEST')
    const receipt = await this.getReceipt(receiptId, signal)
    const output = receipt.outputs.find(item => item.outputId === outputId)
    if (!output || !receipt.recovery.canDownload || output.byteLength > MAX_REAL_VIDEO_BYTES || output.expiresAt !== null && Date.parse(output.expiresAt) <= Date.now()) throw new SepVideoGatewayError('VIDEO_INVALID_RESPONSE')
    const { response, token } = await this.request(`/requests/${receiptId}/outputs/${outputId}/content`, 'GET', undefined, output.mimeType, signal)
    const length = this.length(response, output.byteLength)
    const expectedHash = output.sha256.toLowerCase()
    const headerHash = response.headers.get('X-SHA256')
    if (this.mime(response) !== output.mimeType || response.headers.get('X-SEP-Media-Mock') === 'true' || length !== null && length !== output.byteLength || headerHash !== null && headerHash.toLowerCase() !== expectedHash) {
      this.discard(response)
      throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new SepVideoGatewayError('VIDEO_INVALID_RESPONSE')
    const onAbort = () => { void reader.cancel().catch(() => undefined) }
    signal.addEventListener('abort', onAbort, { once: true })
    return (async function* () {
      let size = 0
      const hash = createHash('sha256')
      try {
        for (;;) {
          const chunk = await abortable(signal, () => reader.read())
          signal.throwIfAborted()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > output.byteLength) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
          hash.update(chunk.value)
          yield chunk.value
        }
        if (size !== output.byteLength || hash.digest('hex') !== expectedHash) throw new SepVideoGatewayError('VIDEO_INTEGRITY_MISMATCH')
      } catch (error) {
        if (signal.aborted) throw new SepVideoGatewayError('VIDEO_ABORTED')
        if (error instanceof SepVideoGatewayError) throw error
        throw new SepVideoGatewayError('VIDEO_NETWORK_ERROR', 0, 'video-save', { diagnostic: transportApiDiagnostic(error, 'video-save', [token]) })
      } finally {
        signal.removeEventListener('abort', onAbort)
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    })()
  }

  private async request(path: string, method: 'GET' | 'POST', body: unknown, accept: string, signal: AbortSignal): Promise<{ response: Response; token: string }> {
    const stage = requestStage(path, method)
    const submissionEvidence: MediaSubmissionEvidence = path === '/requests' && method === 'POST'
      ? { submissionState: 'not_submitted', billingState: 'not_reserved' } : {}
    let token: string
    try {
      token = await abortable(signal, () => this.options.token(this.options.subscriptionId, signal))
    } catch (error) {
      if (signal.aborted) throw new SepVideoGatewayError('VIDEO_ABORTED', 0, 'video-authorization', { submissionEvidence })
      if (error instanceof AuthApiError) throw new SepVideoGatewayError(error.isNetworkError ? 'VIDEO_NETWORK_ERROR' : 'VIDEO_AUTH_FAILED',
        error.statusCode, 'video-authorization', { diagnostic: error.error.diagnostic, source: error.error.diagnostic?.source === 'upstream' ? 'upstream' : null,
          submissionEvidence })
      if (error instanceof AppError) {
        const diagnostic = { diagnostic: error.diagnostic, submissionEvidence }
        if (error.diagnostic?.source === 'upstream') throw new SepVideoGatewayError('VIDEO_AUTH_UNAVAILABLE', error.diagnostic.httpStatus ?? 0, 'video-authorization', { ...diagnostic, source: 'upstream' })
        if (error.code === 'NETWORK_ERROR') throw new SepVideoGatewayError('VIDEO_NETWORK_ERROR', 0, 'video-authorization', diagnostic)
        if (error.code === 'PERMISSION_DENIED') throw new SepVideoGatewayError('VIDEO_AUTH_FAILED', 403, 'video-authorization', diagnostic)
        if (error.code === 'RATE_LIMITED') throw new SepVideoGatewayError('VIDEO_AUTH_RATE_LIMITED', 429, 'video-authorization', diagnostic)
        if (error.code === 'SERVICE_UNAVAILABLE') throw new SepVideoGatewayError('VIDEO_AUTH_UNAVAILABLE', 503, 'video-authorization', diagnostic)
      }
      throw new SepVideoGatewayError('VIDEO_AUTH_FAILED', 401, 'video-authorization', { submissionEvidence })
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || token.length > 16_384) throw new SepVideoGatewayError('VIDEO_AUTH_FAILED', 401, 'video-authorization', { submissionEvidence })
    const multipart = body instanceof FormData
    const streamed = body instanceof Request
    let response: Response
    try {
      response = await abortable(signal, () => this.fetcher(`${this.root}${path}`, {
        method, signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: { ...this.sourceHeaders, Authorization: `Bearer ${token}`, Accept: accept,
          ...(streamed ? { 'Content-Type': body.headers.get('Content-Type')! } : body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}) },
        body: body === undefined ? undefined : streamed ? body.body : multipart ? body : JSON.stringify(body),
        ...(streamed ? { duplex: 'half' } : {}),
      }))
    } catch (error) {
      throw new SepVideoGatewayError(signal.aborted ? 'VIDEO_ABORTED' : 'VIDEO_NETWORK_ERROR', 0, stage,
        { diagnostic: transportApiDiagnostic(error, 'video-request', [token]) })
    }
    if (response.redirected || response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) {
      this.discard(response)
      throw new SepVideoGatewayError('VIDEO_REDIRECT_BLOCKED', 0, stage)
    }
    if (!response.ok) {
      const details = await this.errorDetails(response, signal, token)
      if (method === 'POST' && !this.options.mock && (path === '/references' || path.startsWith('/video-references?'))) {
        const uploadLimit = UploadLimitError.fromDiagnostic(details.diagnostic, path === '/references' ? 'video-reference' : 'video-reference-upload')
        if (uploadLimit) throw uploadLimit
      }
      const evidence = stage === 'video-submit' ? mediaSubmissionEvidence(details.diagnostic) : {}
      const specDetails = details.specDetails
      if (details.source === 'upstream') throw new SepVideoGatewayError('VIDEO_HTTP_ERROR', response.status, stage, details)
      if (details.businessCode && isMediaSpecError(details.businessCode)) throw new AppError(details.businessCode as ErrorCode, { diagnostic: details.diagnostic, details: { ...specDetails,
        stage, statusCode: response.status, ...(details.requestId ? { requestId: details.requestId } : {}), ...(details.source ? { source: details.source } : {}), businessCode: details.businessCode,
        ...evidence, ...(evidence.submissionState ? { submissionConfirmedNotSent: true } : {}) } })
      throw new SepVideoGatewayError('VIDEO_HTTP_ERROR', response.status, stage, { ...details, submissionEvidence: evidence })
    }
    return { response, token }
  }

  private async json<T>(path: string, method: 'GET' | 'POST', body: unknown, contract: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    const { response, token } = await this.request(path, method, body, 'application/json', signal)
    const stage = requestStage(path, method)
    const mime = this.mime(response)
    const failure = (reason: JsonResponseFailure, field?: string) => {
      const code = reason === 'response-too-large' ? 'VIDEO_RESPONSE_TOO_LARGE' : reason === 'mode-mismatch' ? 'VIDEO_MODE_MISMATCH' : 'VIDEO_INVALID_RESPONSE'
      const diagnostic = safeApiDiagnostic({ operation: stage, httpStatus: response.status,
        contentType: diagnosticMimeTypes.has(mime) ? mime : mime ? 'other' : 'missing', readError: reason, field,
        sepRequestId: response.headers.get('x-request-id') ?? undefined }, [token])
      const error = new SepVideoGatewayError(code, response.status, stage, { requestId: diagnostic?.sepRequestId, diagnostic })
      log.warn('video JSON response rejected', { gatewayCode: code, stage, reason, httpStatus: response.status,
        contentType: diagnostic?.contentType, requestId: error.requestId ?? undefined, field })
      return error
    }
    let length: number | null
    try { length = this.length(response, JSON_BUDGET) }
    catch { throw failure('response-too-large') }
    if (mime !== 'application/json') {
      this.discard(response)
      throw failure('unexpected-content-type')
    }
    const reader = response.body?.getReader()
    if (!reader) throw failure('missing-body')
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const chunk = await abortable(signal, () => reader.read())
        signal.throwIfAborted()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > JSON_BUDGET) throw failure('response-too-large')
        chunks.push(chunk.value)
      }
      // Fetch decodes compressed bodies; Content-Length still measures the encoded bytes.
      if ((!encoding || encoding === 'identity') && length !== null && length !== size) throw failure('length-mismatch')
      let raw: unknown
      try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown }
      catch { throw failure('invalid-json') }
      const parsed = contract.safeParse(raw)
      if (!parsed.success) {
        const keys = stage === 'video-reference-upload' ? uploadedVideoReferenceSchema.shape : {}
        const field = parsed.error.issues.map(issue => issue.path[0]).find(key => typeof key === 'string' && Object.hasOwn(keys, key))
        throw failure('schema-mismatch', typeof field === 'string' ? field : undefined)
      }
      const result = parsed.data
      if (!result || typeof result !== 'object' || !('mock' in result) || result.mock !== this.options.mock) throw failure('mode-mismatch')
      if ('receiptVersion' in result) {
        const receipt = videoReceiptSchema.safeParse(result)
        if (!receipt.success) throw failure('schema-mismatch')
        return { ...result, ...safeMediaExecutionFields(receipt.data, [token]),
          ...(receipt.data.upstreamError ? { upstreamError: safeMediaUpstreamError(receipt.data.upstreamError, [token]) } : {}) }
      }
      if ('upstreamError' in result && result.upstreamError) return { ...result, upstreamError: safeMediaUpstreamError(result.upstreamError, [token]) }
      return result
    } catch (error) {
      if (signal.aborted) throw new SepVideoGatewayError('VIDEO_ABORTED')
      if (error instanceof SepVideoGatewayError) throw error
      throw failure('body-read-failed')
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  private mime(response: Response): string {
    return (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase()
  }

  private async errorDetails(response: Response, signal: AbortSignal, token: string): Promise<{ businessCode: string | null; source: VideoErrorSource; requestId: string | null; specDetails?: Record<string, unknown>; message?: string; diagnostic: ApiDiagnostic }> {
    const diagnostic = await readApiDiagnostic(response, 'video-request', { maxBytes: 64 * 1024, signal, secrets: [token] })
    if (signal.aborted) throw new SepVideoGatewayError('VIDEO_ABORTED')
    const headerRequestId = response.headers.get('x-request-id')
    const requestId = headerRequestId && /^[A-Za-z0-9_-]{1,128}$/.test(headerRequestId) ? headerRequestId : null
    const upstream = diagnostic.source === 'upstream'
    const value = diagnostic.body
    if (this.mime(response) !== 'application/json' || diagnostic.truncated || diagnostic.readError) {
      return { businessCode: null, source: upstream ? 'upstream' : null, requestId: null, diagnostic }
    }
    const top = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    const error = top.error && typeof top.error === 'object' && !Array.isArray(top.error) ? top.error : top
    const rawCode = typeof error.code === 'string' ? error.code : null
    const businessCode = mediaFailureCodeSchema.safeParse(rawCode).success ? rawCode : null
    const source = upstream ? 'upstream' : error.source === 'platform' || error.source === 'upstream' ? error.source : null
    if (error.requestId !== undefined && (typeof error.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(error.requestId))) {
      return { businessCode: null, source, requestId, diagnostic }
    }
    const bodyRequestId = typeof error.requestId === 'string' ? error.requestId : null
    const safeBodyRequestId = bodyRequestId && /^[A-Za-z0-9_-]{1,128}$/.test(bodyRequestId) ? bodyRequestId : null
    if (headerRequestId !== null && (requestId === null || safeBodyRequestId !== null && safeBodyRequestId !== requestId)) {
      return { businessCode: null, source, requestId: null, diagnostic }
    }
    const safe = businessCode && isMediaSpecError(businessCode) ? mediaToolFailureFrom(new AppError(businessCode as ErrorCode, { details: error })).error : undefined
    const specDetails = safe ? Object.fromEntries(Object.entries(safe).filter(([key]) => key !== 'code' && key !== 'message')) : undefined
    return { businessCode, source, requestId: safeBodyRequestId ?? requestId, specDetails, diagnostic,
      ...(source === 'upstream' ? { message: safeMediaUpstreamMessage(value) } : {}) }
  }

  private length(response: Response, budget: number): number | null {
    const raw = response.headers.get('Content-Length')
    if (raw === null) return null
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > budget) {
      this.discard(response)
      throw new SepVideoGatewayError('VIDEO_RESPONSE_TOO_LARGE')
    }
    return Number(raw)
  }

  private discard(response: Response): void {
    void response.body?.cancel().catch(() => undefined)
  }
}

export class SepMockVideoGateway extends SepVideoGateway {
  constructor(options: SepMockVideoGatewayOptions) {
    if (options.mock !== true) throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST')
    super(options)
  }
}
export class SepRealVideoGateway extends SepVideoGateway {
  constructor(options: SepRealVideoGatewayOptions) {
    if (options.mock !== false) throw new SepVideoGatewayError('VIDEO_INVALID_REQUEST')
    super(options)
  }
}
