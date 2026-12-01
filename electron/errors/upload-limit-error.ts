import { z } from 'zod'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { AppError } from './app-error'

type UploadStage = 'image-reference' | 'video-reference' | 'video-reference-upload' | 'profile-upload'

const responseFields = z.object({
  code: z.unknown().optional(),
  message: z.unknown().optional(),
  maxBytes: z.unknown().optional(),
  limitScope: z.unknown().optional(),
  requestId: z.unknown().optional(),
  field: z.unknown().optional(),
  param: z.unknown().optional(),
  error: z.unknown().optional(),
})
const messageSchema = z.string().trim().min(1).max(8192)
const maxBytesSchema = z.number().int().positive()
const limitScopeSchema = z.enum(['file', 'request'])
const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const fileFieldSchema = z.literal('file')

interface UploadLimit {
  maxBytes?: number
  limitScope?: z.infer<typeof limitScopeSchema>
  requestId?: string
  field?: 'file'
}

function firstValid<T>(schema: z.ZodType<T>, ...values: unknown[]): T | undefined {
  for (const value of values) {
    const match = schema.safeParse(value)
    if (match.success) return match.data
  }
  return undefined
}

export class UploadLimitError extends AppError {
  readonly statusCode = 413

  private constructor(
    message: string,
    readonly businessCode: 'FILE_TOO_LARGE' | 'VIDEO_REFERENCE_TOO_LARGE',
    readonly stage: UploadStage,
    readonly limit: UploadLimit,
    diagnostic: ApiDiagnostic,
  ) {
    super('INVALID_ARGUMENT', {
      message, diagnostic,
      details: { stage, statusCode: 413, businessCode, ...limit },
    })
    this.name = 'UploadLimitError'
  }

  /** Call only at the matching upload endpoint, using the already redacted HTTP diagnostic. */
  static fromDiagnostic(diagnostic: ApiDiagnostic | undefined, stage: UploadStage): UploadLimitError | undefined {
    if (diagnostic?.httpStatus !== 413 || diagnostic.readError || diagnostic.truncated
      || (diagnostic.source !== undefined && !['platform', 'sep'].includes(diagnostic.source))) return undefined
    const top = responseFields.safeParse(diagnostic.body).data
    const nested = responseFields.safeParse(top?.error).data
    const code = stage === 'video-reference-upload' ? 'VIDEO_REFERENCE_TOO_LARGE' : 'FILE_TOO_LARGE'
    if ((nested?.code ?? top?.code) !== code) return undefined

    const message = firstValid(messageSchema, nested?.message, top?.message) ?? '上传文件超过平台大小限制，请缩小文件后重试。'
    const maxBytes = firstValid(maxBytesSchema, nested?.maxBytes, top?.maxBytes)
    const limitScope = firstValid(limitScopeSchema, nested?.limitScope, top?.limitScope)
    const requestId = firstValid(requestIdSchema, diagnostic.headers?.['x-request-id'], nested?.requestId, top?.requestId, diagnostic.sepRequestId)
    const field = limitScope === 'request' || nested?.param === null ? undefined
      : firstValid(fileFieldSchema, nested?.param, nested?.field, top?.field)
    return new UploadLimitError(message, code, stage, {
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(limitScope === undefined ? {} : { limitScope }),
      ...(requestId === undefined ? {} : { requestId }),
      ...(field === undefined ? {} : { field }),
    }, diagnostic)
  }
}
