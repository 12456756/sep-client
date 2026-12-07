import { z } from 'zod'

export const kdocsDocumentUrl = z.url().max(2048).refine(value => {
  const url = new URL(value)
  return url.protocol === 'https:' && ['kdocs.cn', 'www.kdocs.cn', '365.kdocs.cn'].includes(url.hostname)
    && !url.username && !url.password && !url.port && /^\/l\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) && !url.search && !url.hash
})

export const cloudDocumentResultSchema = z.object({
  provider: z.literal('kdocs'),
  fileId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  name: z.string().min(1).max(261).refine(value => !/\p{Cc}/u.test(value)),
  url: kdocsDocumentUrl,
}).strict()

export type CloudDocumentResult = z.infer<typeof cloudDocumentResultSchema>
