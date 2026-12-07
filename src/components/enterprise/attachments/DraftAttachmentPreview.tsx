import type { ReactNode } from 'react'
import type { AttachmentView } from '../../../shared/attachment-contracts'
import { attachmentPreviewKind } from '../../../shared/attachment-media-formats'
import { attachmentDocumentFormat } from '../../../shared/document-preview'
import { DocumentPreviewButton } from '../../workspace/DocumentPreviewButton'
import { AttachmentMediaPreview } from './AttachmentMediaPreview'

export function DraftAttachmentPreview({ attachment, sessionId, className, fallback = null, omitImage = false }: {
  attachment: AttachmentView
  sessionId?: string
  className: string
  fallback?: ReactNode
  omitImage?: boolean
}) {
  if (!sessionId) return fallback
  const kind = attachmentPreviewKind(attachment.mediaType)
  if (kind) return omitImage && kind === 'image' ? fallback : <AttachmentMediaPreview attachment={attachment} source={{ sessionId }} className={className} />
  const format = attachmentDocumentFormat(attachment.displayName)
  if (!format) return fallback
  return <DocumentPreviewButton sessionId={sessionId} attachmentId={attachment.attachmentId} sha256={attachment.sha256}
    name={attachment.displayName} format={format} className={`${className} is-document`} iconOnly />
}
