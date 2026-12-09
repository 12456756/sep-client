import { z } from 'zod'
import { PYTHON_FILE_LIMIT } from './python-tool'

/** Main-process receipt for the exact bytes written by a managed conversation file tool. */
export const externalResultReceiptSchema = z.object({
  identity: z.string().regex(/^\d+:\d+:\d+$/).max(96),
  size: z.number().int().min(0).max(PYTHON_FILE_LIMIT),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type ExternalResultReceipt = z.infer<typeof externalResultReceiptSchema>
import { documentPreviewRequestSchema } from './document-preview'
import { attachmentPreviewRequestSchema } from './attachment-contracts'

const localId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
export const resultFileRequestSchema = z.union([
  documentPreviewRequestSchema,
  z.object({ taskId: localId, assetId: localId }).strict(),
  z.object({ taskId: localId, jobId: localId, outputId: localId }).strict(),
])
export type ResultFileRequest = z.infer<typeof resultFileRequestSchema>
const inlineCadPreviewRequest = z.object({ taskId: localId, fileId: localId, inlineCad: z.literal(true) }).strict()
export const resultMediaPreviewRequestSchema = z.union([resultFileRequestSchema, attachmentPreviewRequestSchema, inlineCadPreviewRequest])
export type ResultMediaPreviewRequest = z.infer<typeof resultMediaPreviewRequestSchema>
export const resultFileActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['open', 'open-with', 'copy-path', 'save-as', 'retry-archive']), file: resultFileRequestSchema }).strict(),
  z.object({ action: z.literal('retry-archive-elsewhere'), file: resultFileRequestSchema, confirmation: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal('attach'), file: resultFileRequestSchema, sessionId: localId }).strict(),
])
export type ResultFileAction = z.infer<typeof resultFileActionSchema>

export interface ResultArchiveSettings {
  mode: 'off' | 'system' | 'custom'
  defaultPath: string
  path: string
  available: boolean
}
export type ResultArchiveStatus =
  | { state: 'none' | 'pending' | 'saved' | 'missing'; message?: never }
  | { state: 'failed'; message: string; alternateConfirmation?: string }

/** Saved with the original result so a missing copy record can be rebuilt. */
export const resultSaveIntentSchema = z.object({
  startedAt: z.number().nonnegative(), when: z.number().nonnegative(), title: z.string(),
  name: z.string().min(1), version: z.string().min(1),
}).strict()
export type ResultSaveIntent = z.infer<typeof resultSaveIntentSchema>

const openableExtensions = new Set('pdf doc docx xls xlsx ppt pptx odt ods odp txt md markdown csv tsv json xml yaml yml log png jpg jpeg webp gif bmp tif tiff avif heic ico mp4 webm mov mp3 wav m4a ogg flac zip 7z step stp'.split(' '))
export function canOpenResultFile(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot > 0 && openableExtensions.has(name.slice(dot + 1).toLowerCase())
}
export const resultFileReleaseSchema = z.object({ url: z.string().regex(/^sep-result:\/\/preview\/[a-f0-9]{64}$/) }).strict()
export const cadPreviewToolRequestSchema = resultFileReleaseSchema.extend({
  name: z.enum(['cad_sync', 'cad_http']),
  arguments: z.record(z.string(), z.unknown()),
})
export type CadPreviewToolRequest = z.infer<typeof cadPreviewToolRequestSchema>
export interface CadPreviewToolResult { content: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean }
export interface CadInlinePreview { url: string; toolResult: CadPreviewToolResult }
export const stepPreviewMime = 'model/step'
export const stepPreviewMaxBytes = 24 * 1024 * 1024
export function isStepFile(name: string): boolean { return /\.(?:step|stp)$/i.test(name) }
export interface ResultFilePreview { url: string; mime: string; kind: 'image' | 'video' | 'audio' | 'cad'; cadApp?: CadInlinePreview }
