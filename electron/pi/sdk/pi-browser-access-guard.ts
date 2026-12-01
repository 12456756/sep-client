import type { BrowserContext, Page, Response } from 'playwright-core'

const rateLimitText = /^(?:(?:抱歉\s*[,，]?\s*)?由于访问频繁\s*(?:导致|[,，])\s*无法搜索(?:\s*[,，]\s*请稍后再试)?|访问过于频繁(?:\s*[,，]\s*请稍后重试)?|(?:请求|操作)过于频繁\s*[,，]\s*请稍后重试|too many requests)[。.!！]?$/i
export type BrowserRateLimit = { origin: string; trigger: 'http-429' | 'page-message' }
const defaultCooldownMs = 5 * 60_000

function retryAfterDeadline(value: string | undefined, now: number): number {
  const header = value?.trim()
  if (!header) return now
  const deadline = /^\d+$/.test(header) ? now + Number(header) * 1_000 : Date.parse(header)
  return Number.isSafeInteger(deadline) ? deadline : now
}

function httpOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin
  } catch { /* Non-web URL. */ }
}

function rateLimitedOrigin(response: Response): string | undefined {
  if (response.status() !== 429) return undefined
  try {
    const request = response.request()
    const frame = request.frame()
    const origin = httpOrigin(response.url())
    if (frame !== frame.page().mainFrame() || !origin) return undefined
    const kind = request.resourceType()
    if (kind === 'document') return origin
    // Ignore third-party metrics and asset throttling.
    if ((kind === 'fetch' || kind === 'xhr') && origin === httpOrigin(frame.url())) return origin
  } catch { /* Request has no accessible frame. */ }
}

export class BrowserAccessGuard {
  private readonly limits = new Map<string, { limit: BrowserRateLimit; until: number }>()

  constructor(private readonly now = () => Date.now()) {}

  beginLease(): void {
    const now = this.now()
    for (const [origin, { until }] of this.limits) if (until <= now) this.limits.delete(origin)
  }

  private record(limit: BrowserRateLimit, retryAfter?: string): BrowserRateLimit {
    const previous = this.limits.get(limit.origin)
    const now = this.now()
    const current = previous?.limit.trigger === limit.trigger ? previous.limit : limit
    this.limits.set(limit.origin, { limit: current, until: Math.max(now + defaultCooldownMs, retryAfterDeadline(retryAfter, now), previous?.until ?? 0) })
    return current
  }

  observe(context: BrowserContext): void {
    context.on('response', response => {
      const origin = rateLimitedOrigin(response)
      if (origin) this.record({ origin, trigger: 'http-429' }, response.headers()['retry-after'])
    })
  }

  limitForUrl(url: string): BrowserRateLimit | undefined {
    const origin = httpOrigin(url)
    return origin ? this.limits.get(origin)?.limit : undefined
  }

  snapshot(): ReadonlyMap<string, BrowserRateLimit> {
    return new Map([...this.limits].map(([origin, { limit }]) => [origin, limit]))
  }

  async inspect(page?: Page): Promise<BrowserRateLimit | undefined> {
    if (!page) return undefined
    const url = page.url()
    const known = this.limitForUrl(url)
    if (known) return known
    const origin = httpOrigin(url)
    if (origin && await page.getByText(rateLimitText).filter({ visible: true }).first().isVisible().catch(() => false) && page.url() === url) {
      return this.limits.get(origin)?.limit ?? this.record({ origin, trigger: 'page-message' })
    }
  }
}
