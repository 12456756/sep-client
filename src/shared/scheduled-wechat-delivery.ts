import { z } from 'zod'

export const scheduledWechatIntentSchema = z.object({
  text: z.union([z.literal('summary'), z.object({ literal: z.string().trim().min(1).max(4000) }).strict()]).optional(),
  file: z.object({ extensions: z.array(z.string().regex(/^[a-z0-9]{1,12}$/u)).max(24).optional(),
    name: z.string().min(1).max(255).regex(/^[^\\/:\p{Cc}\p{Bidi_Control}]+$/u).optional(),
    single: z.literal(true).optional() }).strict().optional(),
}).strict().refine(value => !!value.text || !!value.file)
export type ScheduledWechatIntent = z.infer<typeof scheduledWechatIntentSchema>
export const scheduledWechatTarget = 'bound-wechat'
export const scheduledWechatSubmittedCode = 'SCHEDULED_WECHAT_SUBMITTED'

const channel = /微信|\bwechat\b/iu
const negative = /(?:不要|不用|无需|不必|不能|不可以|不应|不允许|禁止|别|避免|不)\s*(?:(?:再|自动|实际|通过微信|用微信|对外)\s*)*(?:(?:把|将)\s*.{0,100}?)?(?:发|交付|投递|推送|传|通知)|\b(?:do not|don't|never|without)\s+(?:automatically\s+)?(?:send|forward|deliver|push)\b/iu
const other = /如何|怎么|怎样|是否|能否|解释|教程|示例|测试语句|不实际|企业微信|微信群|群聊|\b(?:how (?:do|can|to)|whether|example|group chat|wecom)\b/iu
const personalWechat = String.raw`(?:(?:我的?|自己(?:的)?|本人(?:的)?)\s*)?(?:(?:(?:用户(?:的)?|当前|目前|已经|已)\s*)?绑定的?\s*)?微信(?:账号|上|里)?`
const sendVerb = '(?:发送?|转发|交付|投递|推送|传)'
const literalToken = String.raw`\[~(\d+)~\]`
const fileObject = String.raw`(?:(?:这|该|本次(?:生成的)?|(?:刚)?生成的)\s*)?(?:[一两](?:个|份|张|段)\s*)?(?:成果文件|文件|附件|文档|报告|日报|周报|成果|产物|图片|视频)`
const destination = String.raw`${personalWechat}(?=\s*(?:$|[、）)]|并|即可|就行))`
const sendTo = new RegExp(String.raw`${sendVerb}\s*(?:(?:${literalToken}\s*(?:和成果文件\s*)?)?(?:到|至|给)?|${fileObject}\s*(?:到|至|给))\s*${destination}|(?:给|向)\s*${personalWechat}\s*${sendVerb}\s*(?:${literalToken})?`, 'u')
const sendVia = /微信\s*(?:发(?:送)?|转发|投递|推送|传|通知)给?我(?=\s*$|\s*(?:一份|一下|即可|就行)\s*$)|(?:用|通过)\s*微信[^。；]{0,120}(?:发(?:送)?|转发|投递|推送|传|通知)给?我(?=\s*$|\s*(?:一份|一下|即可|就行)\s*$)/iu
const englishSend = new RegExp(String.raw`\b(?:send|forward|deliver|push)\b(?:\s+${literalToken}\s+|[^!?]{0,160})\b(?:to|via|on)\s+(?:(?:my|the)\s+)?(?:bound\s+)?wechat\s*\.?\s*$`, 'iu')
const chineseFrontedLiteral = new RegExp(String.raw`(?:把|将)\s*${literalToken}\s*(?:文件|附件)?\s*${sendVerb}\s*(?:到|至|给)?\s*${destination}`, 'u')
const formats = [
  [/Excel|电子表格|工作簿|\bxlsx?\b/iu, ['xlsx', 'xls']], [/Word|\bdocx?\b/iu, ['docx', 'doc']], [/\bpdf\b/iu, ['pdf']],
  [/Markdown|\bmd\b/iu, ['md']], [/\bcsv\b/iu, ['csv']], [/图片|图像|照片|截图|\bimages?\b/iu, ['png', 'jpg', 'jpeg', 'gif', 'webp']],
  [/视频|\bvideos?\b/iu, ['mp4', 'mov', 'webm', 'mkv', 'avi']], [/\bpptx?\b|幻灯片/iu, ['pptx', 'ppt']],
] as const

// Used when previewing or saving a schedule and labeling its results, never to authorize a runtime send.
export function previewScheduledWechatIntent(goal: string): { intent?: ScheduledWechatIntent; ambiguous?: true } {
  const literals: string[] = []
  const text = goal.replace(/```[\s\S]*?(?:```|$)|^\s*>.*$|\[~\d+~\]/gm, ' ').replace(/“([^”]*)”|‘([^’]*)’|「([^」]*)」|『([^』]*)』|"([^"\r\n]*)"|`([^`]*)`/gu,
    (...parts: string[]) => { literals.push(parts.slice(1, 7).find(value => value !== undefined) ?? ''); return ` [~${literals.length - 1}~] ` })
  const clauses = text.split(/[。！？!?；;，,\r\n]+|\.(?=\s|$)/u)
  if (clauses.some(clause => channel.test(clause) && negative.test(clause))) return {}
  const requests = clauses.flatMap(clause => {
    if (!channel.test(clause) || other.test(clause)) return []
    const direct = sendTo.exec(clause), english = englishSend.exec(clause)
    if (!direct && !english && !sendVia.test(clause)) return []
    const token = direct?.[1] ?? direct?.[2] ?? chineseFrontedLiteral.exec(clause)?.[1] ?? english?.[1]
    return [{ clause, literal: token === undefined ? undefined : literals[Number(token)] }]
  })
  if (!requests.length) return {}
  const combined = requests.map(request => request.clause).join('\n')
  const literalTokens = [...new Set(requests.flatMap(request => request.literal ? [request.literal] : []))]
  const labeledNames = [...combined.matchAll(/(?:文件名(?:为|是)?|命名为|名为|保存为)\s*\[~(\d+)~\]/gu)].map(match => literals[Number(match[1])] ?? '')
  const quotedNames = [...literalTokens, ...labeledNames].filter(value => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,100}\.[a-zA-Z][a-zA-Z0-9]{0,11}$/u.test(value))
  const unquotedNames = [...combined.matchAll(/(?:^|[\s、/\\]|把|将|发|份|为|成|的)([\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,100}\.[a-zA-Z][a-zA-Z0-9]{0,11})(?=$|[\s、。；;，,]|发|交|传|推)/gu)]
    .map(match => match[1]!.replace(/^(?:请)?(?:把|将)/u, ''))
  const names = [...new Set([...quotedNames, ...unquotedNames])]
  const textLiterals = literalTokens.filter(value => !quotedNames.includes(value))
  if (names.length > 1 || textLiterals.length > 1) return { ambiguous: true }
  const summary = /摘要|总结|简报|文案|提醒|通知|文字|文本消息|\b(?:summary|message|reminder|notification)\b/iu
  const withoutNames = names.reduce((part, name) => part.replaceAll(name, ''), combined)
  const wantsSummary = summary.test(withoutNames)
  const extensions = [...new Set(formats.flatMap(([pattern, values]) => {
    const explicit = values.filter(value => new RegExp(`\\b${value}\\b`, 'iu').test(combined))
    return explicit.length ? explicit : pattern.test(combined) ? [...values] : []
  }))]
  const file = !!names.length || /文件|附件|文档|\b(?:file|attachment)\b/iu.test(combined)
    || (!wantsSummary && (!!extensions.length || /报告|日报|周报|成果|产物|\b(?:report|document)\b/iu.test(combined)
      || /(?:微信\s*(?:发|传)(?:给)?我|发(?:到|给)微信)\s*一份/u.test(combined)))
  const single = !!names.length || /(?:该|这|一)(?:个|份)?(?:文件|附件|文档)|一份|\b(?:the|this|one) (?:file|attachment|report|document)\b/iu.test(combined)
  const [literal] = textLiterals
  const parsed = scheduledWechatIntentSchema.safeParse({
    ...(file ? { file: { ...(names[0] ? { name: names[0] } : extensions.length ? { extensions } : {}), ...(single ? { single: true } : {}) } } : {}),
    ...(literal ? { text: { literal } } : wantsSummary ? { text: 'summary' } : {}),
  })
  return parsed.success ? { intent: parsed.data } : { ambiguous: true }
}

export function scheduledWechatRequestText(messages: ReadonlyArray<{ content: string }>, supplement?: string): string {
  return [...messages.map(message => message.content), supplement].filter(Boolean).join('\n')
}

export function describeScheduledWechatIntent(intent: ScheduledWechatIntent): string {
  const file = intent.file && (intent.file.name || `${intent.file.single ? '一份' : '本次'}${intent.file.extensions?.length ? `${intent.file.extensions.map(ext => `.${ext}`).join(' / ')} ` : ''}成果文件`)
  const text = intent.text === 'summary' ? '任务摘要或通知' : intent.text && `「${intent.text.literal}」`
  return `发送到绑定微信：${[text, file].filter(Boolean).join('、')}`
}

export function describeScheduledWechatDelivery({ intent, ambiguous }: ReturnType<typeof previewScheduledWechatIntent>): string | undefined {
  return intent ? describeScheduledWechatIntent(intent) : ambiguous ? '微信投递待明确：请补充要发送的正文或文件。' : undefined
}

export function scheduledWechatDeliveryPreview(goal: string): string | undefined {
  return describeScheduledWechatDelivery(previewScheduledWechatIntent(goal))
}
