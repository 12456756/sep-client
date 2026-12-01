import { z } from 'zod'

export const ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES = 20 * 1024 * 1024

export const attachmentExtractionSchema = z.object({
  status: z.enum(['ready', 'partial', 'not-required', 'unsupported', 'failed']),
  text: z.string().max(100000),
  warnings: z.array(z.string().max(512)).max(32),
}).strict()
export type AttachmentExtraction = z.infer<typeof attachmentExtractionSchema>
export type AttachmentExtractor = (mediaType: string, bytes: Uint8Array) => Promise<AttachmentExtraction>
