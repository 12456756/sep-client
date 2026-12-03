import type { ResolvedAttachmentInput } from './attachment-input'
import type { VideoHostTools } from './video-tools'
import type { MediaHostTools } from './media-tools'
import type { BoundLocalMedia } from './local-media-tools'

/** Connect conversation inputs to task-owned image and video hosts independently. */
export interface ConversationMediaPort {
  prepareRun(input: {
    taskId: string
    runId: string
    subscriptionId?: string
    attachments: readonly ResolvedAttachmentInput[]
    historicalAttachments?: readonly ResolvedAttachmentInput[]
    signal: AbortSignal
    media?: MediaHostTools
    video?: VideoHostTools
    localMedia?: BoundLocalMedia
    resolveAttachment?: (input: ResolvedAttachmentInput) => Promise<ResolvedAttachmentInput | undefined>
  }): Promise<{ media?: MediaHostTools; video?: VideoHostTools }>
}
