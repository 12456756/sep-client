import { z } from 'zod'
import type { TaskExecutionEvent, ToolAuthorizationRequest } from './types'

export const MEDIA_QUOTE_CONFIRMATION = 'media_confirm_quote'

export const mediaQuotePreferenceAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('get') }).strict(),
  z.object({ type: z.literal('set'), enabled: z.boolean() }).strict(),
])
export type MediaQuotePreferenceAction = z.infer<typeof mediaQuotePreferenceAction>

const price = { amount: z.string().max(100).regex(/^\d+(?:\.\d+)?$/).refine(amount => /[1-9]/.test(amount)), currency: z.literal('CNY') }
export const mediaQuoteConfirmation = z.discriminatedUnion('kind', [
  z.object({ ...price, kind: z.literal('image'), count: z.number().int().positive().optional() }).strict(),
  z.object({ ...price, kind: z.literal('video'), durationSeconds: z.number().int().positive().optional(),
    personalCny: z.string().max(100).regex(/^\d+\.\d{6}$/).optional() }).strict(),
])
export type MediaQuoteConfirmation = z.infer<typeof mediaQuoteConfirmation>

export function quotePrompt(quote: MediaQuoteConfirmation) {
  const detail = quote.kind === 'image' ? (quote.count ? `图片数量：${quote.count} 张。\n` : '')
    : (quote.durationSeconds ? `视频时长：${quote.durationSeconds} 秒。\n` : '')
  const personal = quote.kind === 'video' && quote.personalCny !== undefined ? `\n个人钱包预计承担：¥${quote.personalCny}。` : ''
  return { title: quote.kind === 'image' ? '确认图片生成费用？' : '确认视频生成费用？',
    message: `${detail}预估报价：¥${quote.amount}（人民币）。${personal}\n实际费用以平台回执为准。`, actionLabel: '确认并生成', cancelLabel: '取消' }
}

export function removeResolvedMediaQuote(requests: ToolAuthorizationRequest[], event: TaskExecutionEvent) {
  const { data } = event
  if (event.type !== 'approval_resolved' || !data || typeof data !== 'object' || !('requestId' in data)) return requests
  return requests.filter(request => request.toolName !== MEDIA_QUOTE_CONFIRMATION || request.requestId !== data.requestId ||
    request.taskId !== event.taskId || request.runId !== event.runId || request.subscriptionId !== event.subscriptionId)
}
