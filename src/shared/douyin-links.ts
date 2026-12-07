import { z } from 'zod'

export const DOUYIN_SHARE_TEXT_LIMIT = 4096
const douyinVideoIdSchema = z.string().refine(id => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n)
export const douyinShortLinkSchema = z.string().regex(/^https:\/\/v\.douyin\.com\/[A-Za-z0-9_-]{1,64}\/$/)
export const douyinShareResultSchema = z.object({ id: douyinVideoIdSchema })

type DouyinTarget = { kind: 'video'; id: string; url: string } | { kind: 'short'; url: string }
export type DouyinShareInput = DouyinTarget | { kind: 'empty' | 'invalid' | 'ambiguous' | 'feed' }

export function douyinVideoUrl(id: string): string { return `https://www.douyin.com/video/${id}` }

function videoTarget(value: unknown): DouyinTarget | undefined {
  const id = douyinVideoIdSchema.safeParse(value)
  if (id.success) return { kind: 'video', id: id.data, url: douyinVideoUrl(id.data) }
}

function directVideoTarget(text: string): DouyinTarget | undefined {
  const path = /^https:\/\/(?:www\.douyin\.com\/video|www\.iesdouyin\.com\/share\/video)\/([1-9]\d{0,18})\/?(?:[?#][^\s]*)?$/.exec(text)
  if (path) return videoTarget(path[1])
}

function parseDouyinUrl(text: string): DouyinTarget | undefined {
  const short = /^https:\/\/v\.douyin\.com\/([A-Za-z0-9_-]{1,64})\/?(?:[?#][^\s]*)?$/.exec(text)
  if (short) return { kind: 'short', url: `https://v.douyin.com/${short[1]}/` }

  const direct = directVideoTarget(text)
  if (direct) return direct

  if (/^https:\/\/www\.douyin\.com\/jingxuan\/?\?[^\s]*$/.test(text)) {
    const ids = new URL(text).searchParams.getAll('modal_id')
    if (ids.length === 1) return videoTarget(ids[0])
  }
}

export function parseDouyinShareInput(input: string): DouyinShareInput {
  if (input.length > DOUYIN_SHARE_TEXT_LIMIT) return { kind: 'invalid' }
  const text = input.trim().replaceAll('https\\://', 'https://')
  if (!text) return { kind: 'empty' }
  const bareId = videoTarget(text)
  if (bareId) return bareId

  let found: DouyinTarget | undefined
  let feed = false
  // Match whole URL tokens rather than looking for a trusted host anywhere inside a URL.
  for (const [, url] of text.matchAll(/(?:^|[\s([{<"'「『【（：，。；、])(https?:\/\/[^\s\])}>"'」』】），。；、！？]+)/g)) {
    const target = parseDouyinUrl(url)
    if (!target) {
      feed ||= /^https:\/\/www\.douyin\.com\/\?[^\s]*$/.test(url) && new URL(url).searchParams.has('recommend')
      continue
    }
    if (found && found.url !== target.url) return { kind: 'ambiguous' }
    found = target
  }
  return found ?? { kind: feed ? 'feed' : 'invalid' }
}

export function douyinRedirectVideoId(location: string | null): string | undefined {
  if (!location || location.length > DOUYIN_SHARE_TEXT_LIMIT) return undefined
  const target = directVideoTarget(location)
  return target?.kind === 'video' ? target.id : undefined
}
