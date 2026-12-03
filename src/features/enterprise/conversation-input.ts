import type { AttachmentRef } from '../../shared/attachment-contracts'

// Older clients persisted this placeholder as the user's text.
export const LEGACY_ATTACHMENT_ONLY_PROMPT = '（仅发送附件，未附文字说明）'

export function conversationDisplayText(text: string, hasAttachments: boolean): string {
  return hasAttachments && text === LEGACY_ATTACHMENT_ONLY_PROMPT ? '' : text
}

export function hasConversationInput(text: string, attachments: readonly AttachmentRef[] = [], attachmentSessionId?: string): boolean {
  if (attachments.length) return Boolean(attachmentSessionId)
  return Boolean(text.trim())
}
