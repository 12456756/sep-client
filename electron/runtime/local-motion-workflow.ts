import { createHash, randomUUID } from 'node:crypto'
import { localMotionFps, resolveLocalMotionOverlay } from '../domain/local-motion-layers'
import { localMotionMaxVariants, type LocalMotionWorkflowRequest, type MotionAnalysis, type MotionAsset,
  type MotionBody, type MotionJob, type MotionNarration, type MotionOutput, type MotionReceipt, type MotionTemplate,
  type MotionVariant, type MotionWorkflowStore } from '../domain/local-motion-workflow'
import type { LocalMediaCompose, LocalMediaTool } from '../domain/local-media-tools'

type Progress = Parameters<LocalMediaTool['execute']>[2]
type BodyInput = Omit<MotionBody, 'sha256' | 'kind'> & { sha256?: string }
type NarrationInput = NonNullable<LocalMediaCompose['narration']> & { sha256?: string }
type MotionSources = { body: MotionBody; narration?: MotionNarration }
type Edits = NonNullable<MotionVariant['edits']>

interface MotionExecution {
  store: MotionWorkflowStore
  assertActive(): void
  resolve(asset: { attachmentId: string; sha256?: string }): Promise<(MotionAsset & { kind: 'image' | 'video' | 'audio'; name: string }) | undefined>
  analyze(source: MotionAsset): Promise<Omit<MotionAnalysis, 'id' | 'source' | 'analyzer'>>
  validate(op: LocalMediaCompose, sources: MotionSources): Promise<void>
  render(op: LocalMediaCompose, sources: MotionSources, name: string, progress: Progress): Promise<MotionReceipt>
  locate(receipt: MotionReceipt): Promise<string | undefined>
  confirm(input: MotionConfirmation): Promise<boolean>
  failure(error: unknown): string
}

export type MotionConfirmation = { operation: 'motion_confirm_preview'; previewFile: string }

const missing = '在当前会话内找不到该动效记录。'
const invalidAsset = '所选素材不是当前会话中仍可使用的视频或图片附件。'
const newId = (label: string) => `${label}_${randomUUID().replaceAll('-', '')}`
const durationSeconds = (template: MotionTemplate) => template.frames / localMotionFps

function mergeEdits(template: MotionTemplate, existing: Edits | undefined, changed: Edits): Edits {
  const scoped = new Set(template.layers.map(layer => layer.id))
  if (changed.some(edit => !scoped.has(edit.layerId)) || new Set(changed.map(edit => edit.layerId)).size !== changed.length) {
    throw new Error('文案修改必须指向模板中不同的图层 ID。')
  }
  return [...new Map([...(existing ?? []), ...changed].map(edit => [edit.layerId, edit])).values()]
}

function compose(template: MotionTemplate, { body, narration }: MotionSources, edits?: Edits): LocalMediaCompose {
  const text = new Map(edits?.map(edit => [edit.layerId, edit.text]))
  const duration = durationSeconds(template)
  const start = (body.startMs ?? 0) / 1000
  return { operation: 'compose', aspect: template.aspect,
    clips: [body.kind === 'video' ? { kind: 'video', attachmentId: body.attachmentId, start, end: start + duration, volume: body.originalVolume }
      : { kind: 'image', attachmentId: body.attachmentId, duration }],
    ...(narration && { narration: { attachmentId: narration.attachmentId, atMs: narration.atMs, volume: narration.volume } }),
    motionLayers: template.layers.map(layer => ({ ...layer, text: text.get(layer.id) ?? layer.text })) }
}

function viewOutput(output: MotionOutput, file?: string) {
  if (output.state === 'succeeded') return file
    ? { state: 'succeeded' as const, file, durationSeconds: output.receipt.durationSeconds, bytes: output.receipt.bytes }
    : { state: 'unavailable' as const }
  if (output.state === 'running') return { state: 'needs_review' as const }
  if (output.state === 'queued') return { state: 'not_started' as const }
  return output
}

/** The caller holds the single local media execution slot across read, approval, render and write. */
export async function executeLocalMotionWorkflow(input: LocalMotionWorkflowRequest, host: MotionExecution, onProgress: Progress): Promise<unknown> {
  const state = await host.store.read()
  host.assertActive()
  const save = async () => { host.assertActive(); await host.store.write(state); host.assertActive() }
  const locate = (item: MotionOutput) => item.state === 'succeeded' ? host.locate(item.receipt) : undefined
  const describe = async (job: MotionJob) => {
    const meta = { jobId: job.id, kind: job.kind, templateVersionId: job.templateVersionId }
    if (job.kind === 'preview') return { ...meta, approved: job.approved, ...viewOutput(job.output, await locate(job.output)) }
    const describeVersion = async (variant: MotionVariant, revisionJobId: string) => ({ variantVersionId: variant.id, label: variant.label,
      parentVersionId: variant.parentVersionId, revisionJobId, ...viewOutput(variant.output, await locate(variant.output)) })
    if (job.kind === 'revision') return { ...meta, batchId: job.batchId, variant: await describeVersion(job.variant, job.id) }
    const versions = await Promise.all(job.variants.map(variant => describeVersion(variant, job.id)))
    const revisions = state.jobs.filter(jobItem => jobItem.kind === 'revision' && jobItem.batchId === job.id).reverse()
    const latest = await Promise.all(job.variants.map(variant => {
      const revision = revisions.find(jobItem => jobItem.kind === 'revision' && jobItem.variant.label === variant.label)
      return revision?.kind === 'revision' ? describeVersion(revision.variant, revision.id) : versions.find(item => item.label === variant.label)!
    }))
    return { ...meta, previewId: job.previewId, variants: versions, latest }
  }
  const requireAnalysis = (id: string) => {
    const analysis = state.analyses.find(item => item.id === id)
    if (!analysis) throw new Error(missing)
    return analysis
  }
  const requireTemplate = (id: string) => {
    const template = state.templates.find(item => item.id === id)
    if (!template) throw new Error(missing)
    return template
  }
  const requireReference = async (template: MotionTemplate) => {
    const { source } = requireAnalysis(template.analysisId)
    if ((await host.resolve(source))?.kind !== 'video') throw new Error('参考附件已失效，请重新选择参考片。')
    return source
  }
  const requireBody = async (body: BodyInput, reference: MotionAsset) => {
    const received = await host.resolve(body)
    if (!received || received.kind === 'audio' || (body.sha256 !== undefined && body.sha256 !== received.sha256)) throw new Error(invalidAsset)
    if (reference.sha256 === received.sha256 || reference.attachmentId === received.attachmentId) {
      throw new Error('参考片只能用于参考，请另外选择成片正文素材。')
    }
    if (received.kind === 'image' && body.startMs !== undefined) throw new Error('静图正文没有起始时间。')
    if (received.kind === 'image' && body.originalVolume !== undefined) throw new Error('静图正文没有原声。')
    return { attachmentId: received.attachmentId, sha256: received.sha256, kind: received.kind,
      startMs: body.startMs, originalVolume: body.originalVolume } satisfies MotionBody
  }
  const requireNarration = async (narration?: NarrationInput): Promise<MotionNarration | undefined> => {
    if (!narration) return undefined
    const received = await host.resolve(narration)
    if (received?.kind !== 'audio' || (narration.sha256 !== undefined && narration.sha256 !== received.sha256)) {
      throw new Error('旁白必须是当前会话中仍可使用的独立音频附件。')
    }
    return { attachmentId: received.attachmentId, sha256: received.sha256, atMs: narration.atMs, volume: narration.volume }
  }
  const confirm = async (request: MotionConfirmation) => {
    host.assertActive()
    const approved = await host.confirm(request)
    host.assertActive()
    if (!approved) throw new Error('本次本地动效操作未获确认。')
  }
  const run = async (target: MotionSources & { output: MotionOutput }, template: MotionTemplate, op: LocalMediaCompose, name: string, progress: Progress) => {
    target.output = { state: 'running' }
    await save()
    let receipt: MotionReceipt
    try {
      await requireBody(target.body, await requireReference(template))
      await requireNarration(target.narration)
      receipt = await host.render(op, target, name, progress)
    }
    catch (error) {
      // If the binding is lost, keep the durable in-flight record for later inspection.
      host.assertActive()
      target.output = { state: 'failed', error: host.failure(error).slice(0, 240) }
      await save()
      return
    }
    target.output = { state: 'succeeded', receipt }
    await save()
  }

  if (input.action === 'get_job') {
    const job = state.jobs.find(item => item.id === input.jobId)
    if (!job) throw new Error(missing)
    return describe(job)
  }
  if (input.action === 'analyze_reference') {
    const received = await host.resolve(input)
    if (received?.kind !== 'video') throw new Error('请选择当前会话中单独上传的视频参考片。')
    const source = { attachmentId: received.attachmentId, sha256: received.sha256 }
    const prior = state.analyses.find(item => item.source.sha256 === source.sha256 && item.source.attachmentId === source.attachmentId)
    const { source: _source, ...evidence } = prior ?? await (async () => {
      if (state.analyses.length >= 32) throw new Error('本会话的参考分析数量已达上限。')
      const record: MotionAnalysis = { ...await host.analyze(source), id: newId('analysis'), source, analyzer: 'scene-silence-v1' }
      state.analyses.push(record)
      await save()
      return record
    })()
    return { ...evidence, reused: !!prior, note: '画面切点和静音区间是候选证据，不代表标题、卡片、字幕或字词时间；本工具不返回画面或转写。' }
  }
  if (input.action === 'draft_template') {
    const draft = input.template
    const { source } = requireAnalysis(draft.analysisId)
    if ((await host.resolve(source))?.kind !== 'video') throw new Error('参考附件已失效。')
    const frames = Math.round(draft.durationMs * localMotionFps / 1000)
    const checked = resolveLocalMotionOverlay(draft.layers, 360, 360, frames)
    const existing = state.templates.find(item => JSON.stringify(draft) === JSON.stringify({ analysisId: item.analysisId,
      aspect: item.aspect, durationMs: item.durationMs, layers: item.layers }))
    if (!existing) {
      if (state.templates.length >= 64) throw new Error('本会话的动效模板版本数量已达上限。')
      state.templates.push({ ...draft, id: newId('template'), engine: 'csep-overlay-v1', frames })
      await save()
    }
    return { templateVersionId: existing?.id ?? state.templates.at(-1)!.id, frames,
      layers: checked.layers.map(({ id, kind, startFrame, endFrame }) => ({ id, kind, startFrame, endFrame })), approved: false }
  }
  if (input.action === 'approve_preview') {
    const preview = state.jobs.find(item => item.id === input.previewId)
    if (preview?.kind !== 'preview' || preview.output.state !== 'succeeded') throw new Error('需要先生成可播放的样片。')
    const file = await locate(preview.output)
    if (!file) throw new Error('样片已移动或更改，请重新生成样片。')
    const template = requireTemplate(preview.templateVersionId)
    await requireBody(preview.body, await requireReference(template))
    await requireNarration(preview.narration)
    if (!preview.approved) {
      await confirm({ operation: 'motion_confirm_preview', previewFile: preview.output.receipt.filename })
      preview.approved = true
      await save()
    }
    return { previewId: preview.id, templateVersionId: preview.templateVersionId, approved: true }
  }

  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const prior = state.jobs.find(item => item.requestKey === input.requestKey)
  if (prior) {
    if (prior.requestHash !== requestHash) throw new Error('该请求键已绑定不同的出片参数。')
    return describe(prior)
  }
  if (state.jobs.length >= 128) throw new Error('本会话的出片任务数量已达上限。')
  const newJob = { id: newId('motion'), requestKey: input.requestKey, requestHash }
  if (input.action === 'preview') {
    const template = requireTemplate(input.templateVersionId)
    const sources = { body: await requireBody(input.body, await requireReference(template)), narration: await requireNarration(input.narration) }
    const op = compose(template, sources)
    await host.validate(op, sources)
    host.assertActive()
    const job: MotionJob = { ...newJob, ...sources, kind: 'preview', templateVersionId: template.id, approved: false, output: { state: 'queued' } }
    state.jobs.push(job)
    await run(job, template, op, 'motion-preview', onProgress)
    return describe(job)
  }
  if (input.action === 'render_variants') {
    const preview = state.jobs.find(item => item.id === input.previewId)
    if (preview?.kind !== 'preview' || !preview.approved || !await locate(preview.output)) throw new Error('请先确认这份模板的有效样片。')
    if (input.variants.length > localMotionMaxVariants || new Set(input.variants.map(item => item.label)).size !== input.variants.length) {
      throw new Error('同一批次中版名不得重复。')
    }
    const template = requireTemplate(preview.templateVersionId)
    const reference = await requireReference(template)
    const variants: MotionVariant[] = []
    for (const item of input.variants) {
      const body = await requireBody(item.body, reference)
      if (body.kind === 'video') body.originalVolume ??= preview.body.originalVolume
      const narration = await requireNarration(item.narration === null ? undefined : item.narration ?? preview.narration)
      const sources = { body, narration }
      const edits = item.edits && mergeEdits(template, undefined, item.edits)
      await host.validate(compose(template, sources, edits), sources)
      variants.push({ id: newId('version'), label: item.label, ...sources, edits, output: { state: 'queued' } })
    }
    host.assertActive()
    const job: MotionJob = { ...newJob, kind: 'batch', templateVersionId: template.id, previewId: preview.id, variants }
    state.jobs.push(job)
    await save()
    for (const [index, variant] of variants.entries()) {
      await run(variant, template, compose(template, variant, variant.edits), `motion-${variant.label.toLowerCase()}`, onProgress && (progress =>
        onProgress({ ...progress, item: index + 1, total: variants.length })))
    }
    return describe(job)
  }

  const batch = state.jobs.find(item => item.id === input.batchId)
  if (batch?.kind !== 'batch') throw new Error(missing)
  const versions = [...batch.variants, ...state.jobs.flatMap(item => item.kind === 'revision' && item.batchId === batch.id ? [item.variant] : [])]
  const current = versions.find(item => item.id === input.variantVersionId)
  if (!current || versions.reverse().find(item => item.label === current.label) !== current) throw new Error('只可对当前版次进行修改或重试。')
  if (input.action === 'patch_variant' && current.output.state !== 'succeeded') throw new Error('请先重试未完成的版次。')
  if (input.action === 'retry_variant' && !['queued', 'failed', 'cancelled'].includes(current.output.state)) {
    throw new Error('该版次已成功或需要核对已有成果，未重新出片。')
  }
  const template = requireTemplate(batch.templateVersionId)
  const patch = input.action === 'patch_variant' ? input : undefined
  if (patch && !patch.edits && patch.narration === undefined && patch.originalVolume === undefined) throw new Error('请指定要修改的文案、旁白或原声音量。')
  const body = await requireBody({ ...current.body, originalVolume: patch?.originalVolume ?? current.body.originalVolume }, await requireReference(template))
  const requested = patch?.narration
  const narration = await requireNarration(requested === null ? undefined : requested ? { ...requested,
    atMs: requested.atMs ?? current.narration?.atMs, volume: requested.volume ?? current.narration?.volume } : current.narration)
  const sources = { body, narration }
  const edits = patch?.edits ? mergeEdits(template, current.edits, patch.edits) : current.edits
  const op = compose(template, sources, edits)
  await host.validate(op, sources)
  host.assertActive()
  const variant: MotionVariant = { id: newId('version'), label: current.label, parentVersionId: current.id, ...sources, edits, output: { state: 'queued' } }
  const job: MotionJob = { ...newJob, kind: 'revision', batchId: batch.id, templateVersionId: template.id, variant }
  state.jobs.push(job)
  await run(variant, template, op, `motion-${variant.label.toLowerCase()}`, onProgress)
  return describe(job)
}
