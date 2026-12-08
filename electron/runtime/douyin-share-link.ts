import { douyinRedirectVideoId, douyinShortLinkSchema } from '../../src/shared/douyin-links'

const redirectStatus = new Set([301, 302, 303, 307, 308])

/** Resolve the public short link without loading the destination page or using a login session. */
export async function resolveDouyinShortLink(input: string, request: typeof fetch = fetch): Promise<string | undefined> {
  const url = douyinShortLinkSchema.parse(input)
  const response = await request(url, {
    redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000),
  })
  try {
    return redirectStatus.has(response.status) ? douyinRedirectVideoId(response.headers.get('location')) : undefined
  } finally {
    void response.body?.cancel().catch(() => undefined)
  }
}
