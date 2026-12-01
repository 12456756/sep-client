import { createHash } from 'node:crypto'
import type { VideoScope } from './video-media'
import type { ResolvedAttachmentInput } from './attachment-input'
import type { UploadedVideoReference, VideoReferenceSupport, VideoReferenceView } from '../../src/shared/video-references'

export interface LocalVideoReference extends VideoReferenceView {
  sha256: string
  createdAt?: number
  uploaded?: UploadedVideoReference
}
export type VideoAttachment = Pick<ResolvedAttachmentInput, 'attachmentId' | 'sha256' | 'displayName' | 'mediaType' | 'byteLength'>
export function videoAttachmentAssetId(attachment: Pick<VideoAttachment, 'attachmentId' | 'sha256'>): string {
  return `vref_${createHash('sha256').update(attachment.attachmentId).update('\0').update(attachment.sha256).digest('hex').slice(0, 32)}`
}
export interface VideoReferencePort {
  list(scope: VideoScope, taskId: string): Promise<LocalVideoReference[]>
  import(scope: VideoScope, taskId: string, paths: readonly string[], support: VideoReferenceSupport, signal: AbortSignal, validate: () => void): Promise<LocalVideoReference[]>
  open(scope: VideoScope, taskId: string, id: string): Promise<{ asset: LocalVideoReference; file: Blob }>
  saveUpload(scope: VideoScope, taskId: string, id: string, uploaded: UploadedVideoReference): Promise<void>
  remove(scope: VideoScope, taskId: string, id: string): Promise<void>
  bindAttachment(scope: VideoScope, taskId: string, attachment: VideoAttachment, signal: AbortSignal, validate: () => void): Promise<LocalVideoReference>
}
