import { Type } from 'typebox'
import { z } from 'zod'
import { redactText } from '../../common/redact'
import type { McpRuntime, McpToolResult } from './pi-mcp-client'
import { classifyBrowserNavigation } from './pi-playwright-mcp'
import { readPublicBrowserPage, type PublicBrowserPageResult } from './pi-public-browser-reader'

const toolName = 'browser_read_public_pages'
export const BROWSER_READ_PUBLIC_PAGES = `mcp__playwright__${toolName}`

const maxUrls = 8
const maxUrlLength = 4096
const publicPagesInput = z.object({ urls: z.array(z.string().min(1).max(maxUrlLength)).min(1).max(maxUrls) }).strict()

type RateLimited = Extract<PublicBrowserPageResult, { status: 'rate-limited' }>
export type PublicBrowserReadResult = { url: string } & (PublicBrowserPageResult | { status: 'cancelled'; reason: string })

type PageReader = (url: string, signal: AbortSignal, allowRedirect: (from: URL, to: URL) => boolean) => Promise<PublicBrowserPageResult>
type SchedulerOptions = { globalLimit?: number; conversationLimit?: number; timeoutMs?: number; defaultCooldownMs?: number; now?: () => number }

interface WaitingPage {
  url: string
  origin: string
  host: string
  conversation: string
  signal: AbortSignal
  finish: (result: PublicBrowserReadResult) => void
  onCancel: () => void
}

const siteKey = (url: URL): string => url.hostname.replace(/\.$/, '').replace(/^www\./, '')
const cancelled = (url: string): PublicBrowserReadResult => ({ url, status: 'cancelled', reason: '网页读取已取消。' })

export class PublicBrowserReadScheduler {
  private readonly waiting = new Map<string, WaitingPage[]>()
  private readonly activeByConversation = new Map<string, number>()
  private readonly activeHosts = new Set<string>()
  private readonly cooldowns = new Map<string, number>()
  private active = 0
  private readonly globalLimit: number
  private readonly conversationLimit: number
  private readonly timeoutMs: number
  private readonly defaultCooldownMs: number
  private readonly now: () => number

  constructor(private readonly readPage: PageReader, options: SchedulerOptions = {}) {
    this.globalLimit = options.globalLimit ?? 4
    this.conversationLimit = options.conversationLimit ?? 2
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.defaultCooldownMs = options.defaultCooldownMs ?? 5 * 60_000
    this.now = options.now ?? Date.now
  }

  readBatch(conversation: string, urls: readonly string[], signal: AbortSignal): Promise<PublicBrowserReadResult[]> {
    const results = urls.map(url => this.enqueue(conversation, url, signal))
    this.pump()
    return Promise.all(results)
  }

  private enqueue(conversation: string, url: string, signal: AbortSignal): Promise<PublicBrowserReadResult> {
    if (signal.aborted) return Promise.resolve(cancelled(url))
    if (classifyBrowserNavigation({ url }) !== 'routine') {
      return Promise.resolve({ url, status: 'blocked', reason: '该网址不在公开网页的读取范围内。' })
    }
    const target = new URL(url)
    const host = siteKey(target)
    const limited = this.cooldown(host, target.origin)
    if (limited) return Promise.resolve({ url, ...limited })
    return new Promise(finish => {
      const queue = this.waiting.get(conversation) ?? []
      const entry: WaitingPage = { url, origin: target.origin, host, conversation, signal, finish,
        onCancel: () => {
          const pending = this.waiting.get(conversation)
          const index = pending?.indexOf(entry) ?? -1
          if (!pending || index < 0) return
          pending.splice(index, 1)
          if (!pending.length) this.waiting.delete(conversation)
          finish(cancelled(url))
        },
      }
      queue.push(entry)
      this.waiting.set(conversation, queue)
      signal.addEventListener('abort', entry.onCancel, { once: true })
    })
  }

  private next(): WaitingPage | undefined {
    for (const [conversation, queue] of this.waiting) {
      if ((this.activeByConversation.get(conversation) ?? 0) >= this.conversationLimit) continue
      const index = queue.findIndex(entry => !this.activeHosts.has(entry.host))
      if (index < 0) continue

      const [entry] = queue.splice(index, 1)
      entry.signal.removeEventListener('abort', entry.onCancel)
      // A conversation with more pending URLs rejoins the end after receiving a slot.
      this.waiting.delete(conversation)
      if (queue.length) this.waiting.set(conversation, queue)
      return entry
    }
  }

  private cooldown(host: string, origin: string): RateLimited | undefined {
    const retryAfterMs = (this.cooldowns.get(host) ?? 0) - this.now()
    if (retryAfterMs > 0) return { status: 'rate-limited', origin, retryAfterMs }
  }

  private pump(): void {
    const now = this.now()
    for (const [host, deadline] of this.cooldowns) if (deadline <= now) this.cooldowns.delete(host)
    while (this.active < this.globalLimit) {
      const entry = this.next()
      if (!entry) return
      const limited = this.cooldown(entry.host, entry.origin)
      if (limited) entry.finish({ url: entry.url, ...limited })
      else void this.run(entry)
    }
  }

  private async run(entry: WaitingPage): Promise<void> {
    const { url, host, conversation, signal, finish } = entry
    const pageHosts = new Set([host])
    this.activeHosts.add(host)
    this.activeByConversation.set(conversation, (this.activeByConversation.get(conversation) ?? 0) + 1)
    this.active++

    const deadline = new AbortController()
    const operationSignal = AbortSignal.any([signal, deadline.signal])
    const timer = setTimeout(() => deadline.abort(), this.timeoutMs)
    const onAbort = () => finish(signal.aborted ? cancelled(url) : { url, status: 'timeout', reason: '网页读取超时。' })
    operationSignal.addEventListener('abort', onAbort, { once: true })
    let redirectLimit: RateLimited | undefined
    try {
      operationSignal.throwIfAborted()
      const result = await this.readPage(url, operationSignal, (_from, to) => {
        const targetHost = siteKey(to)
        redirectLimit = this.cooldown(targetHost, to.origin)
        if (operationSignal.aborted || redirectLimit) return false
        if (pageHosts.has(targetHost)) return true
        if (this.activeHosts.has(targetHost)) return false
        pageHosts.add(targetHost)
        this.activeHosts.add(targetHost)
        return true
      })
      if (result.status === 'rate-limited' && URL.canParse(result.origin)) {
        const limitedHost = siteKey(new URL(result.origin))
        const retryAfter = result.retryAfterMs ?? 0
        const duration = Number.isFinite(retryAfter) ? Math.max(this.defaultCooldownMs, retryAfter) : this.defaultCooldownMs
        this.cooldowns.set(limitedHost, Math.max(this.cooldowns.get(limitedHost) ?? 0, this.now() + duration))
      }
      if (!operationSignal.aborted) finish({ url, ...(result.status === 'blocked' && redirectLimit ? redirectLimit : result) })
    } catch {
      if (!operationSignal.aborted) finish({ url, status: 'error', reason: '网页读取失败。' })
      else onAbort()
    } finally {
      // Keep slots reserved until the reader has finished closing its page.
      clearTimeout(timer)
      operationSignal.removeEventListener('abort', onAbort)
      for (const visited of pageHosts) this.activeHosts.delete(visited)
      const remaining = (this.activeByConversation.get(conversation) ?? 1) - 1
      if (remaining) this.activeByConversation.set(conversation, remaining)
      else this.activeByConversation.delete(conversation)
      this.active--
      this.pump()
    }
  }
}

const scheduler = new PublicBrowserReadScheduler(readPublicBrowserPage)

function displayUrl(raw: string): string {
  if (!URL.canParse(raw)) return '[invalid URL]'
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[invalid URL]'
  url.username = ''
  url.password = ''
  url.hash = ''
  return redactText(url.href, maxUrlLength)
}

function publicResult(result: PublicBrowserReadResult): PublicBrowserReadResult {
  const url = displayUrl(result.url)
  switch (result.status) {
    case 'ok': return { ...result, url, finalUrl: displayUrl(result.finalUrl), title: redactText(result.title, 400), text: redactText(result.text, 4_000) }
    case 'rate-limited': return { ...result, url }
    default: return { ...result, url, reason: redactText(result.reason, 400) }
  }
}

export function createPublicBrowserReadTool(conversation: string, lifetime: AbortSignal): McpRuntime['tools'][number] {
  return {
    name: BROWSER_READ_PUBLIC_PAGES,
    label: '并行读取公开网页',
    description: '打开并提取多个公开网页的可见文字。每个网址单独返回结果，并保持输入顺序。仅可读取公开网页，无法访问已有登录状态或操作交互页面。',
    promptSnippet: '同时读取多个独立的公开网页时，将网址合并为一次调用。',
    parameters: Type.Unsafe<Record<string, unknown>>(Type.Object({
      urls: Type.Array(Type.String({ minLength: 1, maxLength: maxUrlLength }), { minItems: 1, maxItems: maxUrls }),
    }, { additionalProperties: false })),
    executionMode: 'sequential',
    async execute(_id, input, signal): Promise<McpToolResult> {
      const parsed = publicPagesInput.safeParse(input)
      const reply = (value: unknown, isError: boolean): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }],
        details: { serverName: 'playwright', toolName, isError } })
      if (!parsed.success) return reply({ error: '请提供包含 1 至 8 个公开网址的 urls 数组。' }, true)
      const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      const results = await scheduler.readBatch(conversation, parsed.data.urls, combined)
      return reply({ results: results.map(publicResult) }, results.every(result => result.status !== 'ok'))
    },
  }
}
