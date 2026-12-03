import { Type } from 'typebox'
import { z } from 'zod'
import { localMotionLayers } from '../../domain/local-motion-layers'
import { localMotionWorkflowRequest } from '../../domain/local-motion-workflow'
import { brandMotionAccentPattern, brandMotionPlacements, brandMotionTemplate, brandMotionTitleLimit,
  LOCAL_MEDIA_TOOL, localMediaAnalysisModes, localMediaAudioFormats, localMediaCanvases, localMediaCorners, localMediaExportDimensions, localMediaFits,
  localMediaFreezeMax, localMediaMaxBytes, localMediaMaxClips, localMediaMotions, localMediaOverlaySize, localMediaPhotoSeconds, localMediaResolutions,
  localMediaNarration, localMediaPathLimit, localMediaRotations, localMediaSpeed, type LocalMediaTool } from '../../domain/local-media-tools'
import type { PiToolDefinition } from './pi-coding-agent-adapter'

export function localMediaTool(host: LocalMediaTool): PiToolDefinition {
  const id = Type.String({ minLength: 1, maxLength: 128 })
  const timestamp = Type.Number({ minimum: 0, maximum: 86400 })
  const gain = Type.Number({ minimum: 0, maximum: 1 })
  const fade = Type.Number({ minimum: 0.1, maximum: 5 })
  const framing = { fit: Type.Optional(Type.Union(localMediaFits.map(fit => Type.Literal(fit)))),
    rotation: Type.Optional(Type.Union(localMediaRotations.map(angle => Type.Literal(angle)))) }
  const clip = Type.Union([
    Type.Object({ kind: Type.Literal('image'), attachmentId: id, ...framing,
      duration: Type.Number({ minimum: localMediaPhotoSeconds.min, maximum: localMediaPhotoSeconds.max }),
      motion: Type.Optional(Type.Union(localMediaMotions.map(motion => Type.Literal(motion)))),
    }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('video'), attachmentId: id, ...framing,
      start: Type.Optional(timestamp), end: Type.Optional(timestamp), volume: Type.Optional(gain),
      speed: Type.Optional(Type.Number({ minimum: localMediaSpeed.min, maximum: localMediaSpeed.max })),
      freeze: Type.Optional(Type.Number({ minimum: 0.1, maximum: localMediaFreezeMax })),
    }, { additionalProperties: false }),
  ])
  const overlay = { attachmentId: id, position: Type.Optional(Type.Union(localMediaCorners.map(value => Type.Literal(value)))),
    size: Type.Optional(Type.Number({ minimum: localMediaOverlaySize.min, maximum: localMediaOverlaySize.max })) }
  return {
    name: LOCAL_MEDIA_TOOL,
    label: '本地音视频处理',
    executionMode: 'sequential',
    description: 'Use this local, no-upload tool for editing existing media without generating new content, including a push-in or pan on a static photo. Use list to find attachment IDs and saved video output IDs; pass a returned assetId as attachmentId for subsequent steps. For trim, frame or compose, intermediate:true saves a reusable asset for this turn without delivering a file. Do not read raw bytes. Editing operations use IDs, not paths. ' +
      (host.pathImport ? 'When the user explicitly specifies a local file in this turn, use import_path with path and use its returned attachmentId under the current turn rules. Existing file permissions apply. Do not ask for an attachment first. This operation does not accept URLs or grant access to other files. ' : '') +
      'compose creates one MP4 from ordered clips, including optional intro/outro, up to 8 total. Images (JPG/PNG/WebP) need duration and support still/zoom-in/pan-left/pan-right. Video clips accept source start/end, volume 0–1, speed 0.5–2, and freeze. Repeat a video ID with different ranges to keep multiple parts. Clips accept clockwise rotation and fit pad/crop. Output defaults to 16:9 and 720p. Omit transitions for hard cuts, or pass one cut or crossfade in seconds per gap. fadeIn/fadeOut apply to the result. watermark is a still image with optional size and opacity. pip is a silent video inset with source start/end and at in output seconds. music is local audio with volume (default 0.2), without looping. audio optionally enables denoise, normalize toward -16 LUFS, and duckMusic. Report measured loudness if available. compose dryRun:true returns a plan without writing. analyze returns candidate silence ranges and scene cuts; present candidates and confirm before editing from them. join directly joins compatible MP4s. transcode and batch_transcode make H.264 MP4, accept maxBytes and maxDimension. probe checks duration, bitrate, picture and audio tracks. extract_audio exports the first audio track as m4a/MP3/WAV. frame makes a PNG at optional at; thumbnail_grid makes a 3×3 PNG; gif makes a silent looping GIF (0.25–15 s). All times are seconds; trim and gif require start/end. Link only verified final files. ' +
      'Use compose.narration, not music, for an uploaded voice recording. Its atMs is an integer offset on the finished timeline, default 0; volume defaults to 1. Original clip volumes are independent; set them to 0 only when the user wants to mute the original. The entire recording must fit; do not silently cut, speed up or generate speech from text. subtitle recognizes the first audio track of one attachment (up to 60 minutes) locally and saves an editable UTF-8 SRT. No burning into video or translation. Remind the user to review the text and timing before use. Do not read or send the generated subtitle text unless the user asks.' +
      (host.brandMotion ? ' For a branded title animation use brand_motion with brandMotion.template=brand-title-v1, placement=intro (2 seconds) or outro (1 second), a short title, a #RRGGBB accent, optional aspect and optional logoAttachmentId from the conversation. For a finished edit, set intermediate:true and use the returned IDs in compose intro/outro, with the existing video as the body and its sound retained. Use the same aspect for all steps. Do not use this operation for ordinary editing or switch to cloud generation if it fails.' : '') +
      (host.motionLayers ? ' Use compose.motionLayers for a timed title, card or sentence caption over the existing picture, without replacing the original sound. Times startMs/endMs are integer milliseconds on the final timeline including any intro. A title and cards share the upper position; subtitles use the lower position. Do not overlap items in the same position. Up to 24 items, 36 characters each, 30 seconds per output. Use text and timings supplied or confirmed by the user; scene cuts alone do not identify captions or title timing. Dry run reports snapped timecodes. Never send media or switch to video generation if a local overlay fails.' : '') +
      (host.motionWorkflow ? ' For a reference-based draft, local batch or revision use motion_workflow with workflow.action. Analyze the reference video by attachmentId; evidence is scene/silence candidates only. Draft a template with locally provided or user-confirmed timings and text. Preview it with a separate uploaded body image or video and optional uploaded narration (atMs, volume), then return the verified preview file. On a later turn after the user accepts it, approve_preview asks for desktop confirmation. render_variants uses that previewId with up to eight distinct uppercase labels and optional layer text edits. Omit variant narration to inherit the preview recording; null removes it. Video body.originalVolume sets original sound, defaulting to the preview setting for batch variants. get_job returns original and latest versions; patch_variant accepts text edits, narration replacement or removal, or originalVolume, only for the selected current version, preserving the old output. For a narration swap, omitted timing and volume retain the current variant settings. Use stable requestKey per intended output request. Never auto-retry a failed, interrupted or uncertain submission. No media is uploaded by this workflow.' : ''),
    parameters: Type.Object({
      operation: Type.Union(['list', 'probe', 'analyze', 'subtitle', 'trim', 'join', 'compose', 'extract_audio', 'transcode', 'batch_transcode', 'frame', 'thumbnail_grid', 'gif',
        ...(host.brandMotion ? ['brand_motion'] : []), ...(host.pathImport ? ['import_path'] : []),
        ...(host.motionWorkflow ? ['motion_workflow'] : [])].map(value => Type.Literal(value))),
      ...(host.pathImport && { path: Type.Optional(Type.String({ minLength: 1, maxLength: localMediaPathLimit })) }),
      ...(host.brandMotion && { brandMotion: Type.Optional(Type.Object({
        template: Type.Literal(brandMotionTemplate), placement: Type.Union(brandMotionPlacements.map(value => Type.Literal(value))),
        title: Type.String({ minLength: 1, maxLength: brandMotionTitleLimit }), accent: Type.String({ minLength: 7, maxLength: 7, pattern: brandMotionAccentPattern }),
        logoAttachmentId: Type.Optional(id), aspect: Type.Optional(Type.Union(localMediaCanvases.map(value => Type.Literal(value)))),
      }, { additionalProperties: false })) }),
      mode: Type.Optional(Type.Union(localMediaAnalysisModes.map(value => Type.Literal(value)))),
      attachmentId: Type.Optional(id),
      attachmentIds: Type.Optional(Type.Array(id, { minItems: 1, maxItems: localMediaMaxClips })),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: localMediaMaxBytes })),
      maxDimension: Type.Optional(Type.Union(localMediaExportDimensions.map(value => Type.Literal(value)))),
      format: Type.Optional(Type.Union(localMediaAudioFormats.map(value => Type.Literal(value)))),
      at: Type.Optional(timestamp),
      clips: Type.Optional(Type.Array(clip, { minItems: 1, maxItems: localMediaMaxClips })),
      intro: Type.Optional(clip), outro: Type.Optional(clip),
      watermark: Type.Optional(Type.Object({ ...overlay, opacity: Type.Optional(Type.Number({ minimum: 0.1, maximum: 1 })) }, { additionalProperties: false })),
      pip: Type.Optional(Type.Object({ ...overlay, at: Type.Optional(timestamp), start: Type.Optional(timestamp), end: Type.Optional(timestamp) }, { additionalProperties: false })),
      audio: Type.Optional(Type.Object({ denoise: Type.Optional(Type.Boolean()), normalize: Type.Optional(Type.Boolean()), duckMusic: Type.Optional(Type.Boolean()) },
        { additionalProperties: false })),
      ...(host.motionLayers && { motionLayers: Type.Optional(Type.Unsafe(z.toJSONSchema(localMotionLayers, { io: 'input' }))) }),
      narration: Type.Optional(Type.Unsafe(z.toJSONSchema(localMediaNarration, { io: 'input' }))),
      ...(host.motionWorkflow && { workflow: Type.Optional(Type.Unsafe(z.toJSONSchema(localMotionWorkflowRequest, { io: 'input' }))) }),
      aspect: Type.Optional(Type.Union(localMediaCanvases.map(aspect => Type.Literal(aspect)))),
      resolution: Type.Optional(Type.Union(localMediaResolutions.map(resolution => Type.Literal(resolution)))),
      transitions: Type.Optional(Type.Array(Type.Union([Type.Literal('cut'), fade]), { maxItems: localMediaMaxClips - 1 })),
      fadeIn: Type.Optional(fade), fadeOut: Type.Optional(fade),
      music: Type.Optional(Type.Object({ attachmentId: id, volume: Type.Optional(gain) }, { additionalProperties: false })),
      dryRun: Type.Optional(Type.Boolean()),
      intermediate: Type.Optional(Type.Boolean()),
      start: Type.Optional(timestamp), end: Type.Optional(timestamp),
    }, { additionalProperties: false }),
    async execute(_id, input, signal, onUpdate) {
      return { content: [{ type: 'text', text: JSON.stringify(await host.execute(input, signal, progress =>
        onUpdate?.({ content: [], details: { localMediaProgress: progress } }))) }], details: {} }
    },
  }
}
