import { z } from 'zod'

export const PDF_MEDIA_TYPE = 'application/pdf'
export const PDF_PAGE_IMAGE_MAX_EDGE = 1800
export const PDF_PAGE_IMAGE_MAX_BYTES = 2 * 1024 * 1024
export const pdfPageNumberSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

export const pdfPageResultSchema = z.object({
  page: pdfPageNumberSchema,
  pageCount: pdfPageNumberSchema,
  width: z.number().int().positive().max(PDF_PAGE_IMAGE_MAX_EDGE),
  height: z.number().int().positive().max(PDF_PAGE_IMAGE_MAX_EDGE),
  text: z.string().max(4000),
  textTruncated: z.boolean(),
  bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length >= 4 && bytes.length <= PDF_PAGE_IMAGE_MAX_BYTES &&
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9),
}).strict()

export const pdfPageErrorSchema = z.enum(['PDF_PAGE_OUT_OF_RANGE', 'PDF_PAGE_RENDER_FAILED', 'PDF_PASSWORD_REQUIRED'])
export type PdfPageErrorCode = z.infer<typeof pdfPageErrorSchema>
export type PdfPageResult = z.infer<typeof pdfPageResultSchema>
export type RunPdfPage = (bytes: Uint8Array, page: number, signal?: AbortSignal) => Promise<PdfPageResult>
