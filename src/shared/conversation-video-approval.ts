import { z } from 'zod'

export const CONVERSATION_VIDEO_UPLOAD = 'conversation_video_upload'
export const CONVERSATION_VIDEO_SUBMIT = 'conversation_video_submit'

const common = {
  durationSeconds: z.number().int().positive(),
}

export const conversationVideoApprovalSchema = z.discriminatedUnion('stage', [
  z.object({ ...common, stage: z.literal('upload'), operation: z.enum(['image-to-video', 'video-to-video']),
    referenceCount: z.number().int().min(1).max(32) }),
  z.object({ ...common, stage: z.literal('submit'), operation: z.enum(['image-to-video', 'video-to-video', 'text-to-video']),
    referenceCount: z.number().int().min(0).max(32), amountCny: z.string().max(64).regex(/^\d+\.\d{6}$/), mock: z.literal(true).optional() }),
])

export type ConversationVideoApproval = z.infer<typeof conversationVideoApprovalSchema>
