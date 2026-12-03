import { z } from 'zod'

export const WECHAT_CONNECTOR_NAME = '个人微信 ClawBot'
export const WECHAT_SEND_TOOL = 'wechat_send'
export const WECHAT_SEND_FILE_TOOL = 'wechat_send_file'
export const WECHAT_MEDIA_MAX_BYTES = { image: 8 * 1024 * 1024, file: 32 * 1024 * 1024, video: 32 * 1024 * 1024 } as const
export type WechatMediaKind = keyof typeof WECHAT_MEDIA_MAX_BYTES
export const wechatMediaId = z.string().regex(/^wechat-[a-f0-9]{64}$/)
export const wechatMediaInfo = z.strictObject({ id: wechatMediaId, kind: z.enum(['image', 'file', 'video']),
  name: z.string().min(1).max(255), mimeType: z.string().min(1).max(128), byteLength: z.number().int().positive().max(WECHAT_MEDIA_MAX_BYTES.file),
  receivedAt: z.number().int().nonnegative() })
export type WechatMediaInfo = z.infer<typeof wechatMediaInfo>
export const wechatMediaListRequest = z.strictObject({ taskId: z.uuid() })
export const wechatMediaSendRequest = wechatMediaListRequest.extend({ kind: z.enum(['image', 'file', 'video']) })
export const wechatMediaSaveRequest = wechatMediaListRequest.extend({ id: wechatMediaId })

export const wechatScanRequest = z.strictObject({ scanId: z.uuid() })
export const wechatPollRequest = wechatScanRequest.extend({ pin: z.string().regex(/^\d{1,12}$/).optional() })
export const wechatPermissionPreset = z.enum(['read-only', 'workspace-edit', 'full-local'])
export type WechatPermissionPreset = z.infer<typeof wechatPermissionPreset>
export const DEFAULT_WECHAT_PERMISSION: WechatPermissionPreset = 'workspace-edit'
export const wechatConfirmRequest = wechatScanRequest.extend({ modelId: z.string().trim().min(1).max(256), allowScannedAccount: z.literal(true),
  permissionPreset: wechatPermissionPreset.default(DEFAULT_WECHAT_PERMISSION), allowFullFileAccess: z.literal(true).optional(),
}).refine(input => input.permissionPreset !== 'full-local' || input.allowFullFileAccess === true, {
  path: ['allowFullFileAccess'], message: '请确认允许绑定的微信账号完全访问本机文件。',
})

export interface WechatConnectorState {
  status: 'loading' | 'unbound' | 'starting' | 'online' | 'retrying' | 'rebind' | 'capacity' | 'error' | 'unavailable'
  taskId?: string
  workspacePath?: string
  sharedConversation?: true
}
export const wechatWorkspaceRequest = wechatMediaListRequest.extend({ enable: z.boolean() })

export interface WechatScanDisplay {
  scanId: string
  expiresAt: number
  qrPayload: string
  hasBackupLink: boolean
}

export type WechatScanProgress = { state: 'waiting' | 'scanned' | 'need_pin' | 'expired' | 'unsupported_region' | 'already_bound' }
  | { state: 'awaiting_consent' }
