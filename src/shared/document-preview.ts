import { z } from 'zod'
import { attachmentPreviewRequestSchema } from './attachment-contracts'

export const DOCUMENT_PREVIEW_FULL_FILE_MIB = 32
export const DOCUMENT_PREVIEW_FULL_FILE_BYTES = DOCUMENT_PREVIEW_FULL_FILE_MIB * 1024 * 1024

const taskId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const resultDocumentRequestSchema = z.union([z.object({
  taskId,
  nodeId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  deliverableId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
}).strict(), z.object({
  taskId,
  fileId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
}).strict()])
export const documentPreviewRequestSchema = z.union([resultDocumentRequestSchema, z.object({
  taskId,
  attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()])
export type DocumentPreviewRequest = z.infer<typeof documentPreviewRequestSchema>
// Draft identities can read a preview, but cannot invoke result file operations.
export const readableDocumentPreviewRequestSchema = z.union([documentPreviewRequestSchema, attachmentPreviewRequestSchema])
export type ReadableDocumentPreviewRequest = z.infer<typeof readableDocumentPreviewRequestSchema>

const sectionSchema = z.object({ title: z.string(), html: z.string() }).strict()
export const documentPreviewContentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pdf'), bytes: z.instanceof(Uint8Array) }).strict(),
  z.object({ kind: z.literal('html'), sections: z.array(sectionSchema).min(1), notices: z.array(z.string()) }).strict(),
  z.object({ kind: z.enum(['text', 'markdown']), text: z.string() }).strict(),
])
export type DocumentPreviewContent = z.infer<typeof documentPreviewContentSchema>
export interface DocumentPreview {
  name: string
  format: string
  version: string
  source: 'snapshot' | 'recovered-snapshot' | 'verified-original' | 'conversation-file' | 'arrangement-output' | 'attachment'
  content: DocumentPreviewContent
}

const formats = new Set(['pdf', 'doc', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'html', 'css', 'js', 'ts', 'py', 'yaml', 'yml', 'sql', 'log'])
export function supportsDocumentPreview(format: string): boolean {
  return formats.has(format.toLowerCase().replace(/^\./, ''))
}

export function attachmentDocumentFormat(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  const format = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return supportsDocumentPreview(format) ? format : undefined
}
