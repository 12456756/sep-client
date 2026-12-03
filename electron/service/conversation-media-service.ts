import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { videoToolGenerationInputSchema, videoToolJobInputSchema } from '../../src/shared/video-host'
import { MAX_VIDEO_REFERENCE_BYTES, videoReferenceMimeSchema, videoReferenceViewSchema } from '../../src/shared/video-references'
import { MAX_REFERENCE_IMAGE_UPLOAD_BYTES } from '../../src/shared/media-references'
import { videoAttachmentAssetId, type VideoReferencePort } from '../domain/video-references'
import { videoOutputExtension, videoOutputSchema, videoRuntimeSchema, type VideoOutput } from '../../src/shared/video-media'
import { videoLocalIdSchema, videoOutputAssetId } from '../domain/video-media'
import { mediaToolGenerationInputSchema, mediaUnconfirmedJobsSchema, type MediaReferenceSource } from '../../src/shared/media-host'
import type { ConversationMediaPort } from '../domain/conversation-media'
import type { ArrangementMediaAssetsPort } from '../domain/arrangement-media-runtime'
import type { MediaStorePort } from '../domain/media'
import type { MediaRunPort } from '../domain/media-tools'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import type { VideoStore } from '../data/video-store'
import type { VideoReferenceStore } from '../data/video-reference-store'
import type { MediaStore } from '../data/media-store'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

export interface ConversationMediaServiceOptions {
  scope: ScopeSource
  images: Pick<MediaStorePort, 'listAssets' | 'getAsset'> & Partial<Pick<MediaStore, 'importReference'>>
  videos?: Pick<VideoStore, 'getAsset' | 'verifiedAssetPath'>
  videoReferences?: Pick<VideoReferenceStore, 'importBound'> & Pick<VideoReferencePort, 'bindAttachment'>
  assets: Pick<ArrangementMediaAssetsPort, 'attachmentReference' | 'reference'>
  media: Pick<MediaRunPort, 'waitForRun'>
  getTask(taskId: string): Promise<{ subscriptionId?: string | null } | null>
}

const videoHistorySchema = z.object({ jobs: z.array(z.object({ jobId: videoLocalIdSchema, taskId: videoLocalIdSchema,
  savedOutputIds: z.array(videoLocalIdSchema).max(4).optional(), outputs: z.array(videoOutputSchema).max(4),
  createdAt: z.number().nonnegative() })).optional() })

/** Reference conversion is local; authorization, uploads and billing stay host-owned. */
export class ConversationMediaService implements ConversationMediaPort {
  constructor(private readonly options: ConversationMediaServiceOptions) {}

  async prepareRun(input: Parameters<ConversationMediaPort['prepareRun']>[0]): ReturnType<ConversationMediaPort['prepareRun']> {
    const scope = structuredClone(requireScope(this.options.scope))
    const validate = () => {
      input.signal.throwIfAborted()
      if (!isDeepStrictEqual(scope, requireScope(this.options.scope))) throw new AppError('AUTH_REQUIRED')
    }
    validate()
    const task = await this.options.getTask(input.taskId)
    validate()
    if (!task) throw new AppError('NOT_FOUND')
    const check = async () => {
      validate()
      const current = await this.options.getTask(input.taskId)
      validate()
      if (!current || current.subscriptionId !== task.subscriptionId) throw new AppError('AUTH_REQUIRED')
    }
    const sources = new Map<string, MediaReferenceSource>()
    const addAttachment = async (attachment: (typeof input.attachments)[number], signal: AbortSignal) => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(attachment.mediaType) || attachment.byteLength > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) return
      await check()
      if (!this.options.assets.attachmentReference) throw new AppError('SERVICE_UNAVAILABLE')
      const reference = await this.options.assets.attachmentReference(scope, input.taskId, attachment, signal, validate)
      signal.throwIfAborted()
      await check()
      sources.set(attachment.attachmentId, { localAssetId: reference.artifactId, source: 'attachment', attachmentId: attachment.attachmentId,
        displayName: attachment.displayName })
    }
    for (const attachment of input.attachments) await addAttachment(attachment, input.signal)
    const discovered = new Set(input.attachments.map(attachment => attachment.attachmentId))
    const discoverAttachments = async (signal: AbortSignal) => {
      for (const attachment of input.historicalAttachments ?? []) {
        if (discovered.has(attachment.attachmentId)) continue
        try { await addAttachment(attachment, signal) }
        catch (error) {
          signal.throwIfAborted()
          await check()
          if (error instanceof AppError) throw error
          // An old missing or damaged snapshot must not hide other usable references.
          continue
        }
        discovered.add(attachment.attachmentId)
      }
    }
    const generated = new Map<string, MediaReferenceSource>()
    const originals = new Map([...(input.historicalAttachments ?? []), ...input.attachments].map(item => [item.attachmentId, item]))
    const subscriptionId = input.subscriptionId ?? task.subscriptionId
    const videoScope = subscriptionId ? { ...scope, subscriptionId } : undefined
    const reference = async (id: string, signal: AbortSignal): Promise<string> => {
      signal.throwIfAborted()
      await check()
      if (id.startsWith('path_') || (id.startsWith('local_') && input.localMedia)) {
        const local = await input.localMedia?.resolveInput(id, signal)
        if (!local?.readPath || !this.options.images.importReference) throw new AppError('NOT_FOUND')
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(local.mediaType) || local.byteLength > MAX_REFERENCE_IMAGE_UPLOAD_BYTES) throw new AppError('INVALID_ARGUMENT')
        const converted = await this.options.images.importReference(scope, input.taskId, local.readPath, signal, validate)
        await check()
        if (converted.sha256 !== local.sha256) throw new AppError('INVALID_STATE')
        return converted.localAssetId
      }
      const asset = await this.options.images.getAsset(scope, input.taskId, id)
      signal.throwIfAborted()
      await check()
      if (!asset || asset.status !== 'SAVED') throw new AppError('NOT_FOUND')
      if (asset.source === 'reference') return asset.localAssetId
      const converted = await this.options.assets.reference(scope, input.taskId, id, signal, validate)
      signal.throwIfAborted()
      await check()
      generated.set(id, { localAssetId: converted.artifactId, source: 'generated', sourceArtifactId: id,
        ...(asset.jobId ? { jobId: asset.jobId } : {}), ...(asset.outputId ? { outputId: asset.outputId } : {}) })
      return converted.artifactId
    }
    const discoverGenerated = async (signal: AbortSignal) => {
      await discoverAttachments(signal)
      // Capability discovery can still use saved outputs when another image failed or remains unconfirmed.
      await this.options.media.waitForRun(input.taskId, input.runId, { allowIncomplete: true, signal })
      signal.throwIfAborted()
      await check()
      const assets = await this.options.images.listAssets(scope, input.taskId)
      signal.throwIfAborted()
      await check()
      for (const asset of assets) {
        if (asset.source === 'output' && asset.status === 'SAVED' && !generated.has(asset.localAssetId)) {
          await reference(asset.localAssetId, signal)
        }
      }
    }
    const media = input.media
    const video = input.video
    const videoAttachments = new Map<string, (typeof input.attachments)[number]>()
    if (video && this.options.videoReferences && videoScope) {
      for (const attachment of [...input.attachments, ...(input.historicalAttachments ?? [])]) {
        if (!videoReferenceMimeSchema.safeParse(attachment.mediaType).success ||
          attachment.byteLength <= 0 || attachment.byteLength > MAX_VIDEO_REFERENCE_BYTES) continue
        const id = videoAttachmentAssetId(attachment)
        if (!videoAttachments.has(id)) videoAttachments.set(id, attachment)
      }
    }
    const store = this.options.videos
    const videoOutputInput = (jobId: string, output: VideoOutput): ResolvedAttachmentInput | undefined => {
      const extension = videoOutputExtension(output.mimeType)
      if (extension !== 'mp4' && extension !== 'webm') return
      const id = videoOutputAssetId(jobId, output.outputId)
      return { attachmentId: id, sha256: output.sha256.toLowerCase(), displayName: `生成片段-${id.slice(-8)}.${extension}`,
        mediaType: output.mimeType, byteLength: output.byteLength, extractionStatus: 'not-required' }
    }
    const savedVideos = (view: unknown) => {
      if (!videoScope || !store || !video?.names.includes('video_from_video')) return []
      // The host's task-scoped snapshot already verified which outputs still exist.
      return (videoHistorySchema.parse(view).jobs ?? []).filter(job => job.taskId === input.taskId)
        .sort((a, b) => b.createdAt - a.createdAt).flatMap(job => job.outputs.flatMap(output => {
          if (!job.savedOutputIds?.includes(output.outputId) || !videoReferenceMimeSchema.safeParse(output.mimeType).success ||
            output.byteLength > MAX_VIDEO_REFERENCE_BYTES) return []
          const source = videoOutputInput(job.jobId, output)
          return source ? [{ source, jobId: job.jobId, outputId: output.outputId }] : []
        }))
    }
    const bindVideoSources = async (raw: unknown, signal: AbortSignal) => {
      const parsed = videoToolGenerationInputSchema.parse(raw)
      if (parsed.protocolVersion !== 3 || parsed.localAssetIds.length || !parsed.localVideoAssetIds?.length ||
        (parsed.operation !== undefined && parsed.operation !== 'video-to-video')) throw new AppError('INVALID_ARGUMENT')
      const ids = parsed.localVideoAssetIds ?? []
      if (videoScope && this.options.videoReferences) {
        for (const id of ids) {
          const attachment = videoAttachments.get(id)
          if (!attachment) continue
          await check()
          await this.options.videoReferences.bindAttachment(videoScope, input.taskId, attachment, signal, validate)
        }
      }
      if (!ids.some(id => !id.startsWith('vref_'))) return parsed
      if (!videoScope || !this.options.videoReferences || !video?.names.includes('video_get_job')) throw new AppError('SERVICE_UNAVAILABLE')
      const snapshot = await video.execute('video_get_job', {}, signal)
      await check()
      const view = z.object({ runtime: videoRuntimeSchema }).parse(snapshot)
      const profiles = view.runtime.profiles.filter(item => item.operations.includes('video-to-video') && item.videoReferenceSupport)
      const profile = parsed.profileId ? profiles.find(item => item.profileId === parsed.profileId)
        : profiles.find(item => item.profileId === view.runtime.defaultProfileId) ?? profiles[0]
      const support = profile?.videoReferenceSupport
      if (!profile || !support) throw new AppError('PERMISSION_DENIED')
      if (ids.length > support.maxCount) throw new AppError('INVALID_ARGUMENT')
      const supported = (item: ResolvedAttachmentInput) => support.mimeTypes.some(mime => mime === item.mediaType) && item.byteLength <= support.maxInputBytes
      const history = ids.some(id => id.startsWith('vout_')) ? savedVideos(snapshot) : []
      const sources: Array<{ path: string; name: string; sha256: string }> = []
      for (const id of ids) {
        if (id.startsWith('vref_')) continue
        const original = originals.get(id)
        let item = await input.localMedia?.resolveInput(id, signal) ?? (original && await input.resolveAttachment?.(original))
        const saved = !item && history.find(asset => asset.source.attachmentId === id)
        if (saved && store) item = { ...saved.source, readPath: await store.verifiedAssetPath(videoScope, input.taskId, saved.jobId, saved.outputId) }
        await check()
        if (!item?.readPath || !supported(item)) {
          throw new AppError('INVALID_ARGUMENT', { message: '参考视频不可用或不符合当前模型的格式、大小限制。' })
        }
        sources.push({ path: item.readPath, name: item.displayName, sha256: item.sha256 })
      }
      const imported = await this.options.videoReferences.importBound(videoScope, input.taskId, sources, support, signal, validate)
      await check()
      let ordinal = 0
      return { ...parsed, profileId: profile.profileId, localVideoAssetIds: ids.map(id => id.startsWith('vref_') ? id : imported[ordinal++]!.localAssetId) }
    }
    const registerVideoOutputs = async (result: unknown, signal: AbortSignal): Promise<unknown> => {
      const local = input.localMedia
      if (!local || !videoScope || !store) return result
      const job = z.object({ jobId: z.string(), taskId: z.string(), savedOutputIds: z.array(z.string()).max(4) }).passthrough().safeParse(result)
      if (!job.success || job.data.taskId !== input.taskId) return result
      const { jobId, savedOutputIds } = job.data
      const chainAssetIds: string[] = []
      for (const outputId of savedOutputIds) {
        const read = async (bounded: AbortSignal): Promise<ResolvedAttachmentInput | undefined> => {
          bounded.throwIfAborted(); await check()
          const asset = await store.getAsset(videoScope, input.taskId, jobId, outputId)
          const output = asset?.status === 'SAVED' && videoOutputInput(jobId, asset.output)
          if (!output) return undefined
          const readPath = await store.verifiedAssetPath(videoScope, input.taskId, jobId, outputId)
          bounded.throwIfAborted(); await check()
          return { ...output, readPath }
        }
        const saved = await read(signal)
        if (saved) { local.addSavedInput(saved, read); chainAssetIds.push(saved.attachmentId) }
      }
      return { ...job.data, chainAssetIds }
    }
    return {
      media: media ? { names: media.names, execute: async (name, raw, parent) => {
        const signal = parent ? AbortSignal.any([input.signal, parent]) : input.signal
        signal.throwIfAborted()
        await check()
        if (!media.names.includes(name)) throw new AppError('PERMISSION_DENIED')
        if (name === 'media_generate_image') {
          const parsed = mediaToolGenerationInputSchema.parse(raw)
          const selected = parsed.localAssetIds ?? []
          const operation = parsed.operation ?? (selected.length ? 'edit' : 'generate')
          if (operation === 'edit' && selected.length === 0) throw new AppError('INVALID_ARGUMENT', {
            message: '图生图请通过 localAssetIds 明确选择参考图片并保留顺序；候选来源不明确时先询问用户。',
          })
          if (operation === 'generate' && selected.length) throw new AppError('INVALID_ARGUMENT', {
            message: '使用参考图修改图片请指定 operation=edit；文生图不应传入参考图。',
          })
          const ids: string[] = []
          for (const id of selected) ids.push(await reference(id, signal))
          await check()
          const result = await media.execute(name, { ...parsed, operation, localAssetIds: ids }, signal)
          signal.throwIfAborted()
          await check()
          return result
        }
        if (name === 'media_get_capabilities') await discoverGenerated(signal)
        const result = await media.execute(name, raw, signal)
        signal.throwIfAborted()
        await check()
        if (name !== 'media_get_capabilities') return result
        const view = z.object({ capabilities: z.unknown(), referenceAssets: z.array(z.object({ localAssetId: z.string() }).passthrough()),
          unconfirmedJobs: mediaUnconfirmedJobsSchema.optional() }).parse(result)
        const mappedSources = [...sources.values(), ...generated.values()]
        const ids = new Set([...view.referenceAssets.map(asset => asset.localAssetId), ...mappedSources.map(source => source.localAssetId)])
        const referenceAssets = []
        for (const id of ids) {
          const asset = await this.options.images.getAsset(scope, input.taskId, id)
          signal.throwIfAborted()
          await check()
          if (asset?.source !== 'reference' || asset.status !== 'SAVED') continue
          referenceAssets.push({ localAssetId: asset.localAssetId, taskId: asset.taskId, jobId: asset.jobId, outputId: asset.outputId,
            source: asset.source, mime: asset.mime, size: asset.size, width: asset.width, height: asset.height, status: asset.status })
        }
        const available = new Set(referenceAssets.map(asset => asset.localAssetId))
        return { ...view, referenceAssets, referenceSources: mappedSources.filter(source => available.has(source.localAssetId)) }
      } } : undefined,
      video: video ? { names: video.names, execute: async (name, raw, parent) => {
        const signal = parent ? AbortSignal.any([input.signal, parent]) : input.signal
        signal.throwIfAborted()
        await check()
        if (!video.names.includes(name)) throw new AppError('PERMISSION_DENIED')
        let args = raw
        const query = name === 'video_get_job' ? videoToolJobInputSchema.parse(raw) : undefined
        if (query && !query.jobId) {
          await discoverGenerated(signal)
        } else if (name === 'video_from_image') {
          const parsed = videoToolGenerationInputSchema.parse(raw)
          const ids: string[] = []
          for (const id of parsed.localAssetIds) ids.push(await reference(id, signal))
          args = { ...parsed, localAssetIds: ids }
        } else if (name === 'video_from_video') args = await bindVideoSources(raw, signal)
        signal.throwIfAborted()
        await check()
        const result = await video.execute(name, args, signal)
        signal.throwIfAborted()
        await check()
        if (!query || query.jobId) return registerVideoOutputs(result, signal)
        const view = z.object({ referenceAssets: z.array(z.object({ localAssetId: z.string(), status: z.string() }).passthrough()).optional(),
          referenceVideos: z.array(videoReferenceViewSchema).optional() }).passthrough().parse(result)
        const available = new Set(view.referenceAssets?.filter(asset => asset.status === 'SAVED').map(asset => asset.localAssetId))
        const referenceVideos: Array<{ localAssetId: string; taskId: string; name: string; mime: string; size: number; status: string;
          sourceJobId?: string; sourceOutputId?: string }> = [...videoAttachments].map(([localAssetId, attachment]) => ({
          localAssetId, taskId: input.taskId, name: attachment.displayName.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 256) || 'video',
          mime: attachment.mediaType, size: attachment.byteLength, status: 'SAVED',
        }))
        for (const { source, jobId, outputId } of savedVideos(result)) {
          referenceVideos.push({ localAssetId: source.attachmentId, taskId: input.taskId, name: source.displayName,
            mime: source.mediaType, size: source.byteLength, status: 'SAVED', sourceJobId: jobId, sourceOutputId: outputId })
        }
        return { ...view, referenceSources: [...sources.values(), ...generated.values()].filter(source => available.has(source.localAssetId)),
          referenceVideos: [...referenceVideos, ...(view.referenceVideos ?? []).filter(asset => !videoAttachments.has(asset.localAssetId))].slice(0, 100) }
      } } : undefined,
    }
  }
}
