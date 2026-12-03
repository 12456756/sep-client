import { z } from 'zod'
import { localMotionLayers, localMotionMaxLayers, localMotionMaxMs, localMotionText } from './local-motion-layers'
import { localMediaCanvases, localMediaNarration } from './local-media-tools'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const positiveMs = z.number().int().min(1).max(localMotionMaxMs)
const timeMs = z.number().int().min(0).max(localMotionMaxMs)
const originalVolume = z.number().min(0).max(1)
const body = z.object({ attachmentId: id, startMs: timeMs.optional(), originalVolume: originalVolume.optional() }).strict()
const narration = localMediaNarration.extend({ atMs: timeMs.optional() })
const edits = z.array(z.object({ layerId: id, text: localMotionText }).strict()).min(1).max(localMotionMaxLayers)
const versionName = z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/)
const variant = z.object({ label: versionName, body, edits: edits.optional(), narration: narration.nullable().optional() }).strict()
const newTemplate = z.object({ analysisId: id, aspect: z.enum(localMediaCanvases), durationMs: positiveMs, layers: localMotionLayers }).strict()

export const localMotionMaxVariants = 8
export const localMotionWorkflowRequest = z.union([
  z.object({ action: z.literal('analyze_reference'), attachmentId: id }).strict(),
  z.object({ action: z.literal('draft_template'), template: newTemplate }).strict(),
  z.object({ action: z.literal('preview'), templateVersionId: id, body, narration: narration.optional(), requestKey: id }).strict(),
  z.object({ action: z.literal('approve_preview'), previewId: id }).strict(),
  z.object({ action: z.literal('render_variants'), previewId: id, variants: z.array(variant).min(1).max(localMotionMaxVariants), requestKey: id }).strict(),
  z.object({ action: z.literal('patch_variant'), batchId: id, variantVersionId: id, edits: edits.optional(),
    narration: narration.nullable().optional(), originalVolume: originalVolume.optional(), requestKey: id }).strict(),
  z.object({ action: z.literal('retry_variant'), batchId: id, variantVersionId: id, requestKey: id }).strict(),
  z.object({ action: z.literal('get_job'), jobId: id }).strict(),
])
export const localMotionWorkflowOperation = z.object({ operation: z.literal('motion_workflow'), workflow: localMotionWorkflowRequest }).strict()
export type LocalMotionWorkflowRequest = z.infer<typeof localMotionWorkflowRequest>

export const motionAsset = z.object({ attachmentId: id, sha256: hash }).strict()
const analysis = z.object({ id, source: motionAsset, analyzer: z.literal('scene-silence-v1'), durationMs: positiveMs,
  width: z.number().int().positive(), height: z.number().int().positive(), audio: z.boolean(), sceneCutsMs: z.array(timeMs).max(100),
  silence: z.array(z.object({ startMs: timeMs, endMs: timeMs }).strict()).max(100), truncated: z.boolean(),
}).strict()
const template = newTemplate.extend({ id, engine: z.literal('csep-overlay-v1'), frames: z.number().int().min(1).max(900) })
const frozenBody = body.extend({ sha256: hash, kind: z.enum(['image', 'video']) })
const frozenNarration = narration.extend({ sha256: hash })
export const motionReceipt = z.object({ filename: z.string().regex(/^motion-(?:preview|[a-z][a-z0-9]{0,7})-[a-f0-9]{8}-[a-f0-9]{3}\.mp4$/),
  sha256: hash, bytes: z.number().int().min(1).max(1024 ** 3), durationSeconds: z.number().positive().max(30.075),
}).strict()
const output = z.discriminatedUnion('state', [
  z.object({ state: z.literal('queued') }).strict(),
  z.object({ state: z.literal('running') }).strict(),
  z.object({ state: z.literal('succeeded'), receipt: motionReceipt }).strict(),
  z.object({ state: z.literal('failed'), error: z.string().min(1).max(240) }).strict(),
  z.object({ state: z.literal('cancelled') }).strict(),
])
const version = z.object({ id, label: versionName, parentVersionId: id.optional(), body: frozenBody,
  edits: edits.optional(), narration: frozenNarration.optional(), output }).strict()
const jobBase = { id, requestKey: id, requestHash: hash, templateVersionId: id }
const job = z.discriminatedUnion('kind', [
  z.object({ ...jobBase, kind: z.literal('preview'), body: frozenBody, narration: frozenNarration.optional(), output, approved: z.boolean() }).strict(),
  z.object({ ...jobBase, kind: z.literal('batch'), previewId: id, variants: z.array(version).min(1).max(localMotionMaxVariants) }).strict(),
  z.object({ ...jobBase, kind: z.literal('revision'), batchId: id, variant: version }).strict(),
])
export const motionWorkflowState = z.object({ schema: z.literal(1), analyses: z.array(analysis).max(32),
  templates: z.array(template).max(64), jobs: z.array(job).max(128) }).strict()
export type MotionWorkflowState = z.infer<typeof motionWorkflowState>
export type MotionAnalysis = z.infer<typeof analysis>
export type MotionAsset = z.infer<typeof motionAsset>
export type MotionTemplate = z.infer<typeof template>
export type MotionBody = z.infer<typeof frozenBody>
export type MotionNarration = z.infer<typeof frozenNarration>
export type MotionJob = z.infer<typeof job>
export type MotionVariant = z.infer<typeof version>
export type MotionOutput = z.infer<typeof output>
export type MotionReceipt = z.infer<typeof motionReceipt>
export interface MotionWorkflowStore {
  read(): Promise<MotionWorkflowState>
  write(state: MotionWorkflowState): Promise<void>
}
