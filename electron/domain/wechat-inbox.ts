import { z } from 'zod'
import { wechatPermissionPreset } from '../../src/shared/wechat-connector'

export const wechatMessageId = z.string().refine(id => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= (1n << 64n) - 1n)
export const wechatText = z.string().trim().min(1).max(4000)
export const wechatCursor = z.string().max(128 * 1024)
export const wechatPeerId = z.string().min(1).max(256).regex(/^\S+$/u)
export const wechatContextToken = z.string().min(1).max(16_384).regex(/^\S+$/u)
export const wechatLocalId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const wechatChannelVersion = z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/)
export const wechatBotToken = z.string().min(1).max(16_384).regex(/^[\x21-\x7E]+$/)
export const wechatIlinkCredentials = z.strictObject({ botToken: wechatBotToken, botId: wechatPeerId, senderId: wechatPeerId, channelVersion: wechatChannelVersion })
const workspaceLocation = z.strictObject({ path: z.string().min(1).max(1024), identity: z.string().regex(/^\d+:\d+:-?\d+$/u) })
export type WechatWorkspaceLocation = z.infer<typeof workspaceLocation>
export const wechatWorkspaceGrant = workspaceLocation.extend({ revision: z.uuid() })
export type WechatWorkspaceGrant = z.infer<typeof wechatWorkspaceGrant>
export type ActiveWechatWorkspace = WechatWorkspaceGrant & { signal: AbortSignal }
export const wechatBindingSchema = z.strictObject({ version: z.literal(1), bindingId: wechatLocalId, taskId: wechatLocalId,
  credentials: wechatIlinkCredentials, modelId: z.string().min(1).max(256), subscriptionId: z.string().min(1).max(256), workspace: wechatWorkspaceGrant.optional(),
  conversation: z.strictObject({ taskId: wechatLocalId, workspace: wechatWorkspaceGrant, fullFileAccess: z.literal(true).optional() }).optional(),
  pendingConversationId: z.uuid().optional(), pendingPermissionPreset: wechatPermissionPreset.optional(), pendingFullFileAccess: z.literal(true).optional() })
export type WechatBinding = z.infer<typeof wechatBindingSchema>
export const wechatConversationInput = z.strictObject({ bindingId: wechatLocalId, revision: z.uuid(), image: z.literal(true).optional() })
export type WechatConversationInput = z.infer<typeof wechatConversationInput>
export type WechatConversationTurn = {
  workspace: ActiveWechatWorkspace
  fullFileAccess?: true
  image?: { data: string; mimeType: string }
  assertCurrent(): void
  approve(summary: string, signal: AbortSignal): Promise<boolean>
}
export const wechatTaskOrigin = z.strictObject({ bindingId: wechatLocalId, modelId: z.string().min(1).max(256) })
export const wechatRunId = z.string().regex(/^wechat-[0-9a-f]{64}$/)
export const wechatReplyContext = z.strictObject({ id: wechatMessageId, botId: wechatPeerId, senderId: wechatPeerId, token: wechatContextToken })
export type WechatReplyContext = z.infer<typeof wechatReplyContext>
export const wechatMediaReference = z.strictObject({ kind: z.enum(['image', 'file', 'video']),
  key: z.string().min(1).max(64).regex(/^[A-Za-z0-9+/]+={0,2}$/), param: z.string().min(1).max(8192).optional(),
  fullUrl: z.string().min(1).max(8192).optional(), name: z.string().min(1).max(255).optional(),
  rawSize: z.number().int().positive().optional(), md5: z.string().regex(/^[a-f0-9]{32}$/).optional(),
}).refine(value => Boolean(value.param || value.fullUrl))
export type WechatMediaReference = z.infer<typeof wechatMediaReference>

export const WECHAT_INBOX_MAX_PENDING = 200
export const WECHAT_INBOX_MAX_ENTRIES = 4096

const entry = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('received'), id: wechatMessageId, text: wechatText, context: wechatReplyContext, workspaceRevision: z.uuid().optional() }),
  z.strictObject({ state: z.enum(['unsupported_image', 'invalid_media']), id: wechatMessageId, context: wechatReplyContext }),
  z.strictObject({ state: z.literal('media'), id: wechatMessageId, context: wechatReplyContext, media: wechatMediaReference }),
  z.strictObject({ state: z.literal('queued'), id: wechatMessageId, context: wechatReplyContext, image: z.literal(true).optional() }),
  z.strictObject({ state: z.enum(['sending', 'sent', 'uncertain', 'dropped']), id: wechatMessageId }),
])
export type WechatInboxEntry = z.infer<typeof entry>

export const wechatJournalSchema = z.strictObject({
  version: z.literal(1), bindingId: wechatLocalId, taskId: wechatLocalId, cursor: wechatCursor,
  status: z.enum(['active', 'rebind', 'disconnected']), entries: z.array(entry).max(WECHAT_INBOX_MAX_ENTRIES), lastContext: wechatReplyContext.optional(),
}).superRefine((journal, ctx) => {
  const ids = new Set<string>()
  let pending = 0
  for (const e of journal.entries) {
    if (ids.has(e.id) || ('context' in e && e.context.id !== e.id)) ctx.addIssue({ code: 'custom', message: 'Invalid inbox identity' })
    ids.add(e.id)
    if ('context' in e || e.state === 'sending') pending++
  }
  if (pending > WECHAT_INBOX_MAX_PENDING || (journal.status === 'disconnected' && (journal.entries.length || journal.cursor || journal.lastContext))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid inbox state' })
  }
})
export type WechatJournal = z.infer<typeof wechatJournalSchema>
