import { createHash } from 'node:crypto'
import { z, type ZodType } from 'zod'
import type { ImageMime, MediaGatewayPort, MediaQuote, MediaRequest } from '../domain/media'
import { realMediaParameters, realMediaSemanticHash } from '../common/platform/real-media-semantics'
import { config } from '../common/config'
import { platformSourceHeaders } from '../common/platform/platform-source-headers'
import { AppError } from '../errors/app-error'
import { isErrorCode, type ErrorCode } from '../errors/error-codes'
import { inspectMediaImage } from './media-image'
import { MAX_REFERENCE_IMAGE_UPLOAD_BYTES } from '../../src/shared/media-references'
import { imageEffectiveSpecMatches, imageRequestedSpecSchema, type ImageRequestedSpec } from '../../src/shared/media-spec-contract'
import { mediaUpstreamErrorSchema } from '../../src/shared/media-upstream-error'
import { safeMediaUpstreamError, safeMediaUpstreamMessage } from '../common/media-upstream-error'
import { readApiDiagnostic, transportApiDiagnostic } from '../common/platform/api-diagnostic'
import { UploadLimitError } from '../errors/upload-limit-error'
import { AuthApiError } from '../common/platform/platform-api'
import { mediaExecutionFields, refineMediaExecution } from '../../src/shared/media-execution'
import { safeMediaExecutionFields } from '../common/media-execution'
import { mediaSubmissionEvidence } from '../common/platform/media-submission-evidence'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const v3ProfileId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const v3ConfigVersion = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const date = z.string().datetime({ offset: true })
const profileSchema = z.object({ profileId: id, kind: z.literal('image'), displayName: z.string().min(1).max(80),
  configVersion: id, operations: z.array(z.enum(['generate', 'edit'])).min(1).max(2), executionMode: z.literal('sync-response'),
  capabilities: z.object({ supportsReferenceImage: z.boolean(), maxOutputs: z.number().int().min(1).max(8),
    sizes: z.array(z.enum(['1024x1024', '1536x1024', '1024x1536'])).min(1).max(3), maxWidth: z.number().int().positive(), maxHeight: z.number().int().positive() }).strict() }).strict()
const profilesSchema = z.object({ mock: z.literal(false), protocolVersion: z.literal(1), persistence: z.literal('database'), profiles: z.array(profileSchema).max(64) }).strict()
const referenceSchema = z.object({ mock: z.literal(false), referenceId: id, expiresAt: date, mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  byteLength: z.number().int().positive().max(MAX_REFERENCE_IMAGE_UPLOAD_BYTES), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().max(4096), height: z.number().int().positive().max(4096) }).strict()
const money = z.string().regex(/^\d+\.\d{6}$/)
// The image V3 DTO has no outputFormat. Keep the shared dimension refinements
// while rejecting that adapter-only field instead of silently dropping it.
const imageSepSpecSchema = z.preprocess((value, context) => {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'outputFormat' in value) {
    context.addIssue({ code: 'custom', message: 'outputFormat is not part of the SEP image V3 DTO.' })
    return z.NEVER
  }
  return value
}, imageRequestedSpecSchema)
const acceptanceSchema = z.object({ status: z.enum(['matched', 'mismatched', 'unknown']), mismatchedFields: z.array(z.string().min(1).max(128)).max(32), unknownFields: z.array(z.string().min(1).max(128)).max(32) }).strict()
const quoteBaseSchema = z.object({ mock: z.literal(false), quoteId: id, expiresAt: date, semanticSha256: z.string().regex(/^[a-f0-9]{64}$/),
  pricingStatus: z.literal('quoted'), amountCny: money, pricingVersion: z.string().min(1).max(128), billingStatus: z.literal('NOT_RESERVED'),
  funding: z.object({ creditCny: money, memberWalletCny: money, personalCny: money }).strict() }).strict()
const quoteV3Schema = quoteBaseSchema.extend({ protocolVersion: z.literal(3), semanticHashVersion: z.literal(3), specRevision: z.number().int().positive(),
  profileId: v3ProfileId, configVersion: v3ConfigVersion, modelId: z.string().min(1).max(160), adapterVersion: z.string().min(1).max(128),
  amountUsd: z.string().regex(/^\d+(?:\.\d{1,12})?$/).nullable(), connectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/), effectiveSpec: imageSepSpecSchema,
  billingDimensions: z.object({ size: z.string().min(1).max(128), count: z.number().int().positive(), quality: z.string().min(1).max(128) }).strict(),
  normalizationNotes: z.array(z.string().min(1).max(240)).max(16) }).strict()
const legacyReceiptSchema = z.object({ mock: z.literal(false), receiptId: id, clientRequestId: id, profileId: id, configVersion: id,
  ...mediaExecutionFields,
  upstreamError: mediaUpstreamErrorSchema.optional(),
  executionMode: z.literal('sync-response'), status: z.enum(['SUBMITTING','QUEUED','RUNNING','SUBMISSION_UNKNOWN','SUCCEEDED','PARTIAL_SUCCEEDED','FAILED','CANCELLED','RESULT_EXPIRED']),
    pollAfterMs: z.number().int().nonnegative().nullable(), outputs: z.array(z.object({ outputId: id, kind: z.literal('image'), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    byteLength: z.number().int().positive().max(25 * 1024 * 1024), width: z.number().int().positive(), height: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: date.nullable() }).strict()).max(4),
  billingStatus: z.enum(['NOT_RESERVED','RESERVED','SETTLED','RELEASED','RECONCILING']), errorCode: z.string().nullable(),
  outputErrors: z.array(z.object({ index: z.number().int().min(0).max(3), code: z.string() }).strict()).max(4),
  recovery: z.object({ canQuery: z.boolean(), canCancel: z.boolean(), canDownload: z.boolean() }).strict() }).strict()
const receiptV3Schema = legacyReceiptSchema.extend({ profileId: v3ProfileId, configVersion: v3ConfigVersion, executionMode: z.enum(['sync-response', 'async-query']),
  outputs: z.array(legacyReceiptSchema.shape.outputs.element).max(32),
  outputErrors: z.array(z.object({ index: z.number().int().nonnegative(), code: z.string() }).strict()).max(32),
  protocolVersion: z.literal(3), semanticHashVersion: z.literal(3), specRevision: z.number().int().positive(),
  effectiveSpec: imageSepSpecSchema, actualSpec: imageSepSpecSchema.optional(), acceptance: acceptanceSchema })
const receiptSchema = z.union([receiptV3Schema, legacyReceiptSchema]).superRefine(refineMediaExecution)
const MAX_JSON = 64 * 1024
const MIN_OUTPUT_METADATA_BYTES = Buffer.byteLength(JSON.stringify({ outputId: 'x', kind: 'image', mimeType: 'image/png',
  byteLength: 1, width: 1, height: 1, sha256: '0'.repeat(64), expiresAt: null }), 'utf8') + 1
const MAX_CONTENT = 25 * 1024 * 1024
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,95}$/
const SAFE_ERROR_FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const SAFE_ERROR_RECOVERY = /^[a-z][a-z0-9_-]{0,63}$/
const publicErrorMetadataSchema = z.object({
  source: z.enum(['user', 'model', 'request', 'client', 'sep', 'platform', 'adapter', 'pricing', 'sub2api', 'provider', 'upstream', 'authorization']).optional(),
  requestedValue: z.union([z.string().max(96).regex(/^(?:[A-Za-z0-9][A-Za-z0-9_.:-]*|image\/[A-Za-z0-9][A-Za-z0-9.+-]*)$/), z.number().finite(), z.boolean()]).optional(),
  reasonCode: z.string().regex(SAFE_ERROR_CODE).optional(),
  submissionState: z.enum(['not_submitted', 'submitted', 'unknown']).optional(),
  billingState: z.enum(['not_reserved', 'reserved', 'settled', 'released', 'reconciling', 'unknown']).optional(),
  retryable: z.boolean().optional(), alternatives: z.array(imageRequestedSpecSchema.refine(spec => Object.keys(spec).length > 0)).max(8).optional(),
})
const SAFE_ERROR_STAGES = new Set(['image-authorization', 'image-reference', 'image-quote', 'image-submit', 'image-query', 'image-save'])

export interface SepRealMediaGatewayOptions {
  baseUrl: string
  webOrigin?: string
  token: (subscriptionId: string, signal: AbortSignal) => Promise<string>
  fetch?: typeof fetch
}

export class SepRealMediaGateway implements MediaGatewayPort {
  readonly quoteRequiresUploadedReferences = true
  private readonly root: string
  private readonly fetcher: typeof fetch
  private readonly sourceHeaders: { Origin: string; Referer: string }

  constructor(private readonly options: SepRealMediaGatewayOptions) {
    try {
      const url = new URL(options.baseUrl)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
      this.root = `${url.href.replace(/\/+$/, '')}/gateway/v1/media/real`
      const web = new URL(options.webOrigin ?? config.SEP_WEB_ORIGIN)
      if (!['http:', 'https:'].includes(web.protocol) || web.username || web.password) throw new Error()
      this.sourceHeaders = platformSourceHeaders(web.origin)
    } catch { throw new AppError('INVALID_ARGUMENT', { message: 'Media service URL is invalid.' }) }
    this.fetcher = options.fetch ?? fetch
  }

  async uploadReference(subscriptionId: string, input: { bytes: Uint8Array; mime: ImageMime; sha256: string }, signal: AbortSignal) {
    if (input.bytes.byteLength > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) throw new AppError('INVALID_ARGUMENT')
    let inspected: ReturnType<typeof inspectMediaImage>
    try { inspected = inspectMediaImage(input.bytes) } catch { throw new AppError('INVALID_ARGUMENT') }
    if (input.bytes.byteLength === 0 || createHash('sha256').update(input.bytes).digest('hex') !== input.sha256 || inspected.mime !== input.mime) {
      throw new AppError('INVALID_ARGUMENT')
    }
    const form = new FormData()
    const extension = input.mime === 'image/jpeg' ? 'jpg' : input.mime === 'image/webp' ? 'webp' : 'png'
    form.set('file', new Blob([input.bytes], { type: input.mime }), `reference.${extension}`)
    const raw = await this.json(subscriptionId, '/references', 'POST', form, referenceSchema, signal)
    if (raw.mimeType !== inspected.mime) throw new AppError('SERVICE_UNAVAILABLE', { details: { resource: 'image', stage: 'image-reference', gatewayCode: 'IMAGE_INTEGRITY_MISMATCH' } })
    return { referenceId: raw.referenceId, sha256: raw.sha256, expiresAt: Date.parse(raw.expiresAt) }
  }

  async profiles(subscriptionId: string, signal: AbortSignal) {
    return this.json(subscriptionId, '/profiles', 'GET', undefined, profilesSchema, signal)
  }

  async quote(subscriptionId: string, request: Omit<MediaRequest, 'clientRequestId' | 'quoteId'>, signal: AbortSignal): Promise<MediaQuote> {
    if (request.protocolVersion === 3) this.validateV3Spec(request.requestedSpec, 'image-quote')
    const requestHash = realMediaSemanticHash(request)
    if (request.protocolVersion === 3) {
      const raw = await this.json(subscriptionId, '/quotes', 'POST', this.body(request), quoteV3Schema, signal)
      // SEP's V3 digest includes server-only scope. Verify the public quote bindings here;
      // persist this local requestHash with quoteId so SEP can verify the full digest on submit.
      if (raw.protocolVersion !== 3 || raw.semanticHashVersion !== 3 || raw.specRevision !== request.specRevision
        || raw.profileId !== request.profileId || raw.configVersion !== request.configVersion || !raw.effectiveSpec
        || !imageEffectiveSpecMatches(request.requestedSpec!, raw.effectiveSpec)
        || raw.billingDimensions.size !== (raw.effectiveSpec.size ?? (raw.effectiveSpec.width && raw.effectiveSpec.height ? `${raw.effectiveSpec.width}x${raw.effectiveSpec.height}` : undefined))
        || raw.billingDimensions.count !== raw.effectiveSpec.count || raw.billingDimensions.quality !== raw.effectiveSpec.quality) throw new AppError('SPEC_CONFLICT')
      const expiresAt = Date.parse(raw.expiresAt)
      if (expiresAt <= Date.now()) throw new AppError('PERMISSION_DENIED', { message: 'Media quote has expired.' })
      return { ...(raw.effectiveSpec ? { effectiveSpec: raw.effectiveSpec } : {}), quoteId: raw.quoteId, requestHash, expiresAt, status: 'quoted', amount: raw.amountCny,
        currency: 'CNY', authorized: true, budgetAuthorized: true, allowUnknownCost: false }
    }
    const raw = await this.json(subscriptionId, '/quotes', 'POST', this.body(request), quoteBaseSchema, signal)
    if (raw.semanticSha256 !== requestHash) throw new AppError('PERMISSION_DENIED', { message: '图片报价与本次模型、输入或规格不匹配，请重新报价。' })
    const expiresAt = Date.parse(raw.expiresAt)
    if (expiresAt <= Date.now()) throw new AppError('PERMISSION_DENIED', { message: 'Media quote has expired.' })
    return { quoteId: raw.quoteId, requestHash, expiresAt, status: 'quoted', amount: raw.amountCny,
      currency: 'CNY', authorized: true, budgetAuthorized: true, allowUnknownCost: false }
  }

  async submit(subscriptionId: string, request: MediaRequest, signal: AbortSignal) {
    let body: ReturnType<SepRealMediaGateway['body']>
    try {
      this.safeId(subscriptionId)
      signal.throwIfAborted()
      if (request.protocolVersion === 3) this.validateV3Spec(request.requestedSpec, 'image-submit')
      body = this.body(request)
    }
    catch (error) {
      throw new AppError(error instanceof AppError ? error.code : 'INVALID_ARGUMENT', { ...(error instanceof AppError ? { message: error.userMessage } : {}),
        cause: error, details: { ...(error instanceof AppError ? error.details : {}),
        stage: 'image-submit', submissionState: 'not_submitted', billingState: 'not_reserved', submissionConfirmedNotSent: true } })
    }
    return this.normalReceipt(await this.json(subscriptionId, '/requests', 'POST', { ...body, clientRequestId: request.clientRequestId,
      quoteId: request.quoteId }, receiptSchema, signal))
  }

  async findReceipt(subscriptionId: string, clientRequestId: string, signal: AbortSignal) {
    try { return this.normalReceipt(await this.json(subscriptionId, `/requests/by-client-id/${this.safeId(clientRequestId)}`, 'GET', undefined, receiptSchema, signal)) }
    catch (error) { if (error instanceof AppError && error.code === 'NOT_FOUND') return null; throw error }
  }

  async getReceipt(subscriptionId: string, receiptId: string, signal: AbortSignal) {
    return this.normalReceipt(await this.json(subscriptionId, `/requests/${this.safeId(receiptId)}`, 'GET', undefined, receiptSchema, signal))
  }

  async cancel(subscriptionId: string, receiptId: string, signal: AbortSignal) {
    return this.normalReceipt(await this.json(subscriptionId, `/requests/${this.safeId(receiptId)}/cancel`, 'POST', {}, receiptSchema, signal))
  }

  async content(subscriptionId: string, receiptId: string, outputId: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const { response, token } = await this.request(subscriptionId, `/requests/${this.safeId(receiptId)}/outputs/${this.safeId(outputId)}/content`, 'GET', undefined, signal)
    const expectedHash = response.headers.get('X-SHA256')
    const length = Number(response.headers.get('Content-Length'))
    const body = response.body
    const mime = response.headers.get('Content-Type')?.split(';')[0]
    if (!mime || !['image/png', 'image/jpeg', 'image/webp'].includes(mime) || response.headers.get('X-SEP-Media-Mock') !== 'false'
      || !expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash) || !Number.isSafeInteger(length) || length <= 0 || length > MAX_CONTENT || !body) {
      await body?.cancel().catch(() => undefined)
      throw new AppError('SERVICE_UNAVAILABLE')
    }
    return (async function* () {
      const hash = createHash('sha256'); let size = 0; const chunks: Uint8Array[] = []
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      let verified = false
      try {
        reader = body.getReader()
        while (true) {
          signal.throwIfAborted(); const { done, value } = await reader.read(); if (done) break
          size += value.byteLength; if (size > MAX_CONTENT || size > length) throw new AppError('SERVICE_UNAVAILABLE')
          hash.update(value); chunks.push(value); yield value
        }
        if (size !== length || hash.digest('hex') !== expectedHash) throw new AppError('SERVICE_UNAVAILABLE')
        const all = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
        if (inspectMediaImage(all).mime !== mime) throw new AppError('SERVICE_UNAVAILABLE')
        verified = true
      } catch (error) { throw new AppError('SERVICE_UNAVAILABLE', { message: 'Media result could not be verified.',
        diagnostic: transportApiDiagnostic(error, 'image-save', [token]), details: { stage: 'image-save' } }) }
      finally {
        if (reader) {
          if (!verified) await reader.cancel().catch(() => undefined)
          reader.releaseLock()
        }
      }
    })()
  }

  private body(request: Omit<MediaRequest, 'clientRequestId' | 'quoteId'>) {
    if (request.protocolVersion === 3) {
      return {
      protocolVersion: 3, profileId: v3ProfileId.parse(request.profileId), configVersion: v3ConfigVersion.parse(request.configVersion), operation: request.operation,
      referenceIds: request.referenceIds.map(value => this.safeId(value)), creativeBrief: request.creativeBrief.trim(),
      requestedSpec: imageRequestedSpecSchema.parse(request.requestedSpec), parameterSources: request.parameterSources, specRevision: request.specRevision,
      }
    }
    const parameters = realMediaParameters(request.parameters)
    return { profileId: this.safeId(request.profileId), configVersion: this.safeId(request.configVersion), operation: request.operation,
      referenceIds: request.referenceIds.map(value => this.safeId(value)), creativeBrief: request.creativeBrief.trim(), parameters }
  }
  validateV3Spec(spec: ImageRequestedSpec | undefined, stage: 'input-validation' | 'image-quote' | 'image-submit' = 'input-validation'): void {
    const details = { resource: 'image', stage, submissionState: 'not_submitted', billingState: 'not_reserved' }
    if (spec?.outputFormat !== undefined) {
      throw new AppError('ADAPTER_FIELD_UNMAPPED', { message: '当前图片通道不能指定原生输出格式；普通 PNG 交付不需要填写该字段。',
        details: { ...details, field: 'outputFormat', source: 'adapter', requestedValue: spec.outputFormat, recovery: 'revise_request' } })
    }
    // Even minimum-size output metadata must fit the local response budget.
    if (spec?.count !== undefined && spec.count > Math.floor(MAX_JSON / MIN_OUTPUT_METADATA_BYTES)) {
      throw new AppError('INVALID_ARGUMENT', { message: '请求的图片数量无法容纳在本地回执的 64 KiB 安全预算内，请拆分为多次明确的生成请求。',
        details: { ...details, field: 'count', source: 'client', requestedValue: spec.count, reasonCode: 'LOCAL_RESPONSE_SIZE_LIMIT' } })
    }
    const hasWidth = spec?.width !== undefined, hasHeight = spec?.height !== undefined
    if (hasWidth !== hasHeight) {
      throw new AppError('SPEC_CONFLICT', { message: '图片的像素宽高必须同时填写。',
        details: { ...details, field: hasWidth ? 'requestedSpec.height' : 'requestedSpec.width', source: 'client', recovery: 'revise_request' } })
    }
    const missing = spec?.size === undefined && !hasWidth ? 'size' : spec?.count === undefined ? 'count' : spec.quality === undefined ? 'quality' : undefined
    if (missing) {
      throw new AppError('MISSING_SPEC', { details: { ...details, field: `requestedSpec.${missing}`, source: 'client', recovery: 'revise_request' } })
    }
    const incompatible = spec?.size !== undefined && !/^[1-9]\d*x[1-9]\d*$/.test(spec.size)
      ? (hasWidth ? 'width' : spec.aspectRatio !== undefined ? 'aspectRatio' : undefined)
      : undefined
    if (incompatible) {
      throw new AppError('ADAPTER_FIELD_UNMAPPED', { message: '命名尺寸不能与无法核验的像素宽高或比例一起提交。',
        details: { ...details, field: `requestedSpec.${incompatible}`, source: 'adapter', recovery: 'revise_request' } })
    }
  }
  private safeId(value: string) { const parsed = id.safeParse(value); if (!parsed.success) throw new AppError('INVALID_ARGUMENT'); return parsed.data }
  private normalReceipt(value: z.infer<typeof receiptSchema>) {
    return { ...safeMediaExecutionFields(value), receiptId: value.receiptId, clientRequestId: value.clientRequestId, profileId: value.profileId, configVersion: value.configVersion,
      status: value.status, ...('actualSpec' in value && value.actualSpec ? { actualSpec: value.actualSpec } : {}), pollAfterMs: value.pollAfterMs, outputs: value.outputs.map(output => ({ outputId: output.outputId, mime: output.mimeType,
        size: output.byteLength, width: output.width, height: output.height, sha256: output.sha256, expiresAt: output.expiresAt ? Date.parse(output.expiresAt) : null })),
      billingStatus: value.billingStatus, recovery: value.recovery, errorCode: value.errorCode, outputErrors: value.outputErrors,
      ...(value.upstreamError ? { upstreamError: safeMediaUpstreamError(value.upstreamError) } : {}) }
  }
  private async json<T>(subscriptionId: string, path: string, method: 'GET' | 'POST', body: unknown, schema: ZodType<T>, signal: AbortSignal): Promise<T> {
    const { response, token } = await this.request(subscriptionId, path, method, body, signal)
    const stage = method === 'POST' ? path === '/quotes' ? 'image-quote' : 'image-submit' : 'image-query'
    const details = { stage, statusCode: response.status, gatewayCode: 'IMAGE_INVALID_RESPONSE' }
    const length = Number(response.headers.get('Content-Length'))
    const responseBody = response.body
    if (response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
      || (Number.isFinite(length) && length > MAX_JSON) || !responseBody) {
      await responseBody?.cancel().catch(() => undefined)
      throw new AppError('SERVICE_UNAVAILABLE', { message: 'Media service returned an invalid response.', details })
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let verified = false
    try {
      reader = responseBody.getReader()
      const chunks: Uint8Array[] = []; let size = 0
      while (true) {
        signal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_JSON) throw new Error()
        chunks.push(value)
      }
      const data: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
      const parsed = schema.safeParse(data)
      if (!parsed.success) throw new Error()
      verified = true
      if (parsed.data && typeof parsed.data === 'object' && 'receiptVersion' in parsed.data) {
        const receipt = receiptSchema.parse(parsed.data)
        return { ...parsed.data, ...safeMediaExecutionFields(receipt, [token]),
          ...(receipt.upstreamError ? { upstreamError: safeMediaUpstreamError(receipt.upstreamError, [token]) } : {}) }
      }
      if (parsed.data && typeof parsed.data === 'object' && 'upstreamError' in parsed.data && parsed.data.upstreamError) {
        return { ...parsed.data, upstreamError: safeMediaUpstreamError(parsed.data.upstreamError, [token]) }
      }
      return parsed.data
    }
    catch (error) {
      signal.throwIfAborted()
      throw new AppError('SERVICE_UNAVAILABLE', { message: 'Media service returned an invalid response.', cause: error, details })
    }
    finally {
      if (reader) {
        if (!verified) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }
  }
  private async httpError(response: Response, stage: string, signal: AbortSignal, token: string): Promise<AppError> {
    const status = response.status
    const diagnostic = await readApiDiagnostic(response, stage, { maxBytes: MAX_JSON, signal, secrets: [token] })
    signal.throwIfAborted()
    if (stage === 'image-reference') {
      const uploadLimit = UploadLimitError.fromDiagnostic(diagnostic, stage)
      if (uploadLimit) return uploadLimit
    }
    const payload = diagnostic.body
    const upstream = diagnostic.source === 'upstream'
    const top = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
    const error = top.error && typeof top.error === 'object' && !Array.isArray(top.error) ? top.error : top
    const code = error && typeof error === 'object' && typeof (error as Record<string, unknown>).code === 'string' && SAFE_ERROR_CODE.test((error as Record<string, unknown>).code as string)
      ? (error as Record<string, unknown>).code as string : undefined
    const field = error && typeof error === 'object' && typeof (error as Record<string, unknown>).field === 'string' && SAFE_ERROR_FIELD.test((error as Record<string, unknown>).field as string)
      ? (error as Record<string, unknown>).field as string : undefined
    const recovery = error && typeof error === 'object' && typeof (error as Record<string, unknown>).recovery === 'string' && SAFE_ERROR_RECOVERY.test((error as Record<string, unknown>).recovery as string)
      ? (error as Record<string, unknown>).recovery as string : undefined
    const mapped: ErrorCode = upstream ? 'SERVICE_UNAVAILABLE' : code && isErrorCode(code) ? code : status === 401 ? 'AUTH_REQUIRED' : status === 403 ? 'PERMISSION_DENIED' : status === 404 ? 'NOT_FOUND' : status === 429 ? 'RATE_LIMITED' : status === 400 || status === 422 ? 'INVALID_ARGUMENT' : status === 409 ? 'CONFLICT' : 'SERVICE_UNAVAILABLE'
    const message = mapped === 'AUTH_REQUIRED' ? '图片服务认证已失效，请重新登录。' : mapped === 'PERMISSION_DENIED' ? '图片服务拒绝了当前授权或请求。' : mapped === 'INVALID_ARGUMENT' ? '图片服务拒绝了当前输入或规格。' : mapped === 'NOT_FOUND' ? '未找到对应的图片任务或资源。' : mapped === 'RATE_LIMITED' ? '图片服务请求过于频繁，请稍后重试。' : '图片服务暂时不可用，请查询原请求，不要自动重新生成。'
    const metadata = publicErrorMetadataSchema.safeParse(error)
    const bodyId = error && typeof error === 'object' && 'requestId' in error ? error.requestId : undefined
    const headerId = diagnostic.sepRequestId
    const requestId = headerId ?? bodyId
    const validId = typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(requestId) && (bodyId === undefined || bodyId === requestId)
    const upstreamMessage = upstream ? safeMediaUpstreamMessage(payload) : undefined
    const evidence = stage === 'image-submit' ? mediaSubmissionEvidence(diagnostic) : {}
    const publicMetadata = metadata.success ? metadata.data : {}
    return new AppError(mapped, { message, diagnostic, details: { resource: 'image', stage: SAFE_ERROR_STAGES.has(stage) ? stage : 'image-query', statusCode: status, ...(validId ? { requestId } : {}), ...(code ? { businessCode: code } : {}), ...(field ? { field } : {}), ...(recovery ? { recovery } : {}), ...publicMetadata, ...evidence,
      ...(evidence.submissionState ? { submissionConfirmedNotSent: true } : {}), ...(upstream ? { source: 'upstream', ...(upstreamMessage ? { upstreamMessage } : {}) } : {}) } })
  }
  private async request(subscriptionId: string, path: string, method: 'GET'|'POST', body: unknown, signal: AbortSignal) {
    this.safeId(subscriptionId); signal.throwIfAborted()
    const notSent = path === '/requests' && method === 'POST' ? { submissionState: 'not_submitted', billingState: 'not_reserved', submissionConfirmedNotSent: true } : {}
    let token: string
    try {
      token = await this.options.token(subscriptionId, signal)
    } catch (error) {
      if (error instanceof AuthApiError) {
        const code = error.isUnauthorized ? 'AUTH_REQUIRED' : error.isForbidden ? 'PERMISSION_DENIED'
          : error.statusCode === 429 ? 'RATE_LIMITED' : error.isNetworkError ? 'NETWORK_ERROR' : 'SERVICE_UNAVAILABLE'
        throw new AppError(code, { cause: error, diagnostic: error.error.diagnostic,
          details: { stage: 'image-authorization', source: error.error.diagnostic?.source === 'upstream' ? 'upstream' : 'authorization', ...notSent } })
      }
      if (error instanceof AppError) throw new AppError(error.code, { message: error.userMessage, cause: error,
        diagnostic: error.diagnostic, details: { ...error.details, stage: 'image-authorization', source: error.diagnostic?.source === 'upstream' ? 'upstream' : 'authorization', ...notSent } })
      throw new AppError(signal.aborted ? 'INVALID_STATE' : 'AUTH_REQUIRED', { cause: error, details: { stage: 'image-authorization', source: 'authorization', ...notSent } })
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || token.length > 16_384) throw new AppError('AUTH_REQUIRED', { details: { stage: 'image-authorization', source: 'authorization', ...notSent } })
    try {
      const multipart = body instanceof FormData
      const response = await this.fetcher(`${this.root}${path}`, { method, signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: { ...this.sourceHeaders, Authorization: `Bearer ${token}`, Accept: 'application/json, image/png', ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}) },
        body: body === undefined ? undefined : multipart ? body : JSON.stringify(body) })
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => undefined)
        throw new AppError('SERVICE_UNAVAILABLE', { details: { gatewayCode: 'IMAGE_REDIRECT_BLOCKED', statusCode: response.status } })
      }
      if (!response.ok) {
        const stage = path.endsWith('/content') ? 'image-save' : method === 'POST'
          ? path === '/references' ? 'image-reference' : path === '/quotes' ? 'image-quote' : 'image-submit' : 'image-query'
        throw await this.httpError(response, stage, signal, token)
      }
      return { response, token }
    } catch (error) {
      if (signal.aborted) throw new AppError('INVALID_STATE', { message: 'Media request was cancelled.',
        diagnostic: transportApiDiagnostic(error, 'image-request', [token]) })
      if (error instanceof AppError) throw error
      const diagnostic = transportApiDiagnostic(error, 'image-request', [token])
      throw new AppError('NETWORK_ERROR', { cause: diagnostic.transportError, diagnostic })
    }
  }
}
