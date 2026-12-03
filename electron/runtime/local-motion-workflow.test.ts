import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { test } from 'node:test'
import { Value } from 'typebox/value'
import { bindMotionWorkflowStore } from '../data/local-motion-workflow-store'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import { localMediaExecutable, localMediaH264Args } from '../domain/local-media-platform'
import { localMotionWorkflowOperation } from '../domain/local-motion-workflow'
import { localMediaTool } from '../pi/sdk/pi-local-media'
import { LocalMediaRuntime } from './local-media-runtime'
import { createDevelopmentBrandMotion, createPackagedBrandMotion, type BrandMotionRenderer } from './openmotion-renderer'
import { executeLocalMotionWorkflow } from './local-motion-workflow'
import type { TestContext } from 'node:test'

const inputMethodLog = /^csep-media-\w+\/motion\/temp\/AppData\/LocalLow\/SogouPY\/(?:LOG\/APP\/SGTool_\d+\.log|logs\/SGTool\/\d+\/log\.txt)$/i

async function fixture(t: TestContext, allowInputMethodLog = false): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-motion-workflow-')))
  t.after(async () => {
    if (!basename(root).startsWith('csep-motion-workflow-') || await realpath(root).catch(() => '') !== root) return
    try { await rm(root, { recursive: true, force: true }) }
    catch (error) {
      const { code, path } = error as NodeJS.ErrnoException
      if (!allowInputMethodLog || !['EBUSY', 'EPERM'].includes(code ?? '') || !path ||
        !inputMethodLog.test(relative(join(root, 'scratch'), path).replaceAll('\\', '/'))) throw error
    }
  })
  return root
}

test('workflow tool is opt-in, strict and contains no path or HTML inputs', () => {
  const request = { operation: 'motion_workflow', workflow: { action: 'analyze_reference', attachmentId: 'reference' } }
  assert.ok(localMotionWorkflowOperation.safeParse(request).success)
  assert.ok(!localMotionWorkflowOperation.safeParse({ ...request, workflow: { ...request.workflow, path: 'C:/outside.mp4' } }).success)
  const disabled = localMediaTool({ motionLayers: true, async execute() {} })
  const enabled = localMediaTool({ motionLayers: true, motionWorkflow: true, async execute() {} })
  assert.equal(Value.Check(disabled.parameters, request), false)
  assert.equal(Value.Check(enabled.parameters, request), true)
  assert.equal(Value.Check(enabled.parameters, { ...request, workflow: { ...request.workflow, html: '<script>' } }), false)
})

test('private workflow store separates conversations and rejects a corrupt record instead of treating it as new', async t => {
  const root = await fixture(t)
  const a = join(root, 'tenant-a', 'task')
  const b = join(root, 'tenant-b', 'task')
  await mkdir(a, { recursive: true })
  await mkdir(b, { recursive: true })
  const guard = () => {}
  const first = bindMotionWorkflowStore(a, guard)
  const second = bindMotionWorkflowStore(b, guard)
  const state = await first.read()
  state.analyses.push({ id: 'private', source: { attachmentId: 'one', sha256: 'a'.repeat(64) }, analyzer: 'scene-silence-v1',
    durationMs: 3000, width: 360, height: 640, audio: false, sceneCutsMs: [], silence: [], truncated: false })
  await first.write(state)
  assert.deepEqual((await second.read()).analyses, [])
  assert.equal((await first.read()).analyses[0]?.id, 'private')
  await writeFile(join(a, 'local-motion-v1.json'), '{broken')
  await assert.rejects(first.read(), /记录不可用/)
})

test('interrupted publication is never silently re-rendered with the same request key', async t => {
  const root = await fixture(t)
  const store = bindMotionWorkflowStore(root, () => {})
  const reference = { attachmentId: 'ref', sha256: 'a'.repeat(64), kind: 'video', name: 'ref.mp4' } as const
  const body = { attachmentId: 'body', sha256: 'b'.repeat(64), kind: 'video', name: 'body.mp4' } as const
  const state = await store.read()
  state.analyses.push({ id: 'analysis', source: { attachmentId: reference.attachmentId, sha256: reference.sha256 }, analyzer: 'scene-silence-v1',
    durationMs: 3000, width: 360, height: 640, audio: false, sceneCutsMs: [], silence: [], truncated: false })
  state.templates.push({ id: 'template', engine: 'csep-overlay-v1', analysisId: 'analysis', frames: 90, aspect: '9:16', durationMs: 3000,
    layers: [{ id: 'title', kind: 'title', text: 'Sample', startMs: 0, endMs: 1000 }] })
  await store.write(state)
  let renders = 0
  let stopped = false
  const host = { store, assertActive() { if (stopped) throw new Error('stopped') },
    async resolve(asset: { attachmentId: string }) { return asset.attachmentId === 'ref' ? reference : body },
    async analyze(): Promise<never> { throw new Error('should not analyze') }, async validate() {}, async confirm() { return assert.fail('Rendering a preview must not request approval') },
    async render(): Promise<never> { renders++; stopped = true; throw new Error('render interrupted') }, async locate() { return undefined }, failure: String }
  const request = { action: 'preview', body: { attachmentId: 'body' }, requestKey: 'stable', templateVersionId: 'template' } as const
  await assert.rejects(executeLocalMotionWorkflow(request, host, undefined), /stopped/)
  stopped = false
  const result = await executeLocalMotionWorkflow(request, host, undefined) as { state: string }
  assert.equal(result.state, 'needs_review')
  assert.equal(renders, 1)
})

const packagedResources = process.env.SEP_OPENMOTION_TEST_RESOURCES
const bin = packagedResources ? join(packagedResources, 'local-media') : process.env.SEP_LOCAL_MEDIA_DEV_DIR
const realEngine = Boolean(packagedResources) || process.env.SEP_OPENMOTION_DEV_OVERLAYS === '1'
test(`reference and batch workflow with ${packagedResources ? 'packaged OpenMotion' : realEngine ? 'real OpenMotion' : 'FFmpeg fixture overlays'}`, {
  skip: !bin || (!packagedResources && process.platform !== 'win32'), timeout: 7 * 60_000,
}, async t => {
  const root = await fixture(t, realEngine)
  const [output, task, scratch] = ['output', 'task', 'scratch'].map(name => join(root, name))
  await Promise.all([output, task, scratch].map(path => mkdir(path)))
  const ffmpeg = (args: string[]) => execFileSync(join(bin!, localMediaExecutable('ffmpeg')), ['-hide_banner', '-v', 'error', ...args])
  const digest = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex')
  const sourceIds = ['reference', 'alpha', 'beta', 'gamma']
  const colors = ['gray', 'blue', 'red', 'green']
  const attachments: (ResolvedAttachmentInput & { readPath: string })[] = []
  for (const [i, attachmentId] of sourceIds.entries()) {
    const displayName = `${attachmentId}.mp4`
    const readPath = join(root, displayName)
    ffmpeg(['-f', 'lavfi', '-i', `color=${colors[i]}:s=180x320:r=30:d=3`, '-f', 'lavfi', '-i', `sine=frequency=${500 + 100 * i}:duration=3`,
      ...(i === 0 ? ['-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,1)'" ] : []),
      ...localMediaH264Args('300k'), '-c:a', 'aac', readPath])
    const bytes = await readFile(readPath)
    attachments.push({ attachmentId, sha256: await digest(readPath), displayName, readPath, byteLength: bytes.length,
      extractionStatus: 'not-required', mediaType: 'video/mp4' })
  }
  for (const [attachmentId, frequency, duration] of [['voice-one', 1100, 1], ['voice-two', 1500, 1], ['voice-overflow', 1800, 1.0005]] as const) {
    const displayName = `${attachmentId}.wav`
    const readPath = join(root, displayName)
    ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${duration}:sample_rate=48000`, readPath])
    attachments.push({ attachmentId, sha256: await digest(readPath), displayName, readPath, byteLength: (await readFile(readPath)).length,
      extractionStatus: 'not-required', mediaType: 'audio/wav' })
  }
  const level = (file: string, time: string, frequency: number) => {
    const pcm = ffmpeg(['-ss', time, '-i', join(root, file), '-t', '0.1', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'])
    let sin = 0, cos = 0
    for (let i = 0; i < pcm.length / 2; i++) {
      const phase = 2 * Math.PI * i * frequency / 8000
      sin += pcm.readInt16LE(2 * i) * Math.sin(phase)
      cos += pcm.readInt16LE(2 * i) * Math.cos(phase)
    }
    assert.ok(pcm.length >= 1500)
    return Math.hypot(sin, cos) * 4 / pcm.length
  }
  const renderer: BrandMotionRenderer | undefined = packagedResources ? await createPackagedBrandMotion(packagedResources, bin!)
    : realEngine ? await createDevelopmentBrandMotion(false, bin!) : {
    async render() { assert.fail('Unexpected brand render') },
    async renderOverlay(overlay, work) {
      if (overlay.layers.some(layer => layer.text === 'Test failure') && !allowRetry) throw new Error('测试注入的渲染错误。')
      ffmpeg(['-f', 'lavfi', '-i', `color=black@0.0:s=${overlay.width}x${overlay.height}:r=30:d=${overlay.frames / 30},format=rgba`,
        '-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', join(work, 'overlay.mov')])
    },
  }
  assert.ok(renderer?.renderOverlay)
  const runtime = new LocalMediaRuntime(bin!, async () => scratch, undefined, renderer)
  let allowRetry = false
  let confirmAllowed = false
  let removed: string | undefined
  let changed: string | undefined
  const confirmations: string[] = []
  const options = { attachments, resolveAttachment: async ({ attachmentId }: { attachmentId: string }) => {
    const found = attachments.find(item => item.attachmentId === attachmentId)
    if (!found || attachmentId === removed) return undefined
    return attachmentId === changed ? { ...found, sha256: '0'.repeat(64) } : found
  },
  assertActive: (signal?: AbortSignal) => signal?.throwIfAborted(), runSignal: new AbortController().signal,
  artifactPath: output, artifactRelativePath: 'output', checkArtifact: async () => true, authorize: async () => assert.fail('Workflow must use explicit approval') }
  const bind = (scopeDir: string) => runtime.bind({ ...options, motionWorkflow: {
    store: bindMotionWorkflowStore(scopeDir, () => {}), async confirm(input) { confirmations.push(input.operation); return confirmAllowed },
  } })
  let binding = bind(task)
  t.after(() => binding.dispose())
  const call = async <T>(workflow: unknown) => await binding.execute({ operation: 'motion_workflow', workflow }) as T
  const analysis = await call<{ id: string; reused: boolean; sceneCutsMs: number[] }>({ action: 'analyze_reference', attachmentId: 'reference' })
  assert.equal(analysis.reused, false)
  assert.ok(analysis.sceneCutsMs.some(ms => Math.abs(ms - 1000) < 40))
  const replay = await call<typeof analysis>({ action: 'analyze_reference', attachmentId: 'reference' })
  assert.equal(replay.reused, true)
  assert.equal(replay.id, analysis.id)
  const { templateVersionId } = await call<{ templateVersionId: string }>({ action: 'draft_template', template: {
    analysisId: analysis.id, aspect: '9:16', durationMs: 3000, layers: [
      { id: 'caption', kind: 'subtitle', text: '样片字幕', startMs: 1000, endMs: 2500, animation: 'rise' },
      { id: 'title', kind: 'title', text: '案例', startMs: 500, endMs: 1400 },
    ],
  } })
  const previewAction = { action: 'preview', templateVersionId, body: { attachmentId: 'alpha' }, requestKey: 'preview' }
  await assert.rejects(call({ ...previewAction, body: { attachmentId: 'reference' } }), /另外选择/)
  for (const attachmentId of ['alpha', 'foreign']) {
    await assert.rejects(call({ ...previewAction, narration: { attachmentId } }), /旁白必须是当前会话/)
  }
  await assert.rejects(call({ ...previewAction, narration: { attachmentId: 'voice-one', atMs: 2100 } }), /旁白超出成片时长/)
  await assert.rejects(call({ ...previewAction, narration: { attachmentId: 'voice-overflow', atMs: 2000 } }), /旁白超出成片时长/)
  assert.deepEqual(await readdir(output), [])
  type Preview = { jobId: string; file: string; state: string }
  const withOriginal = await call<Preview>(previewAction)
  assert.equal(withOriginal.state, 'succeeded')
  assert.ok(level(withOriginal.file, '1.2', 600) > 1000)
  const narration = { attachmentId: 'voice-one', atMs: 1000, volume: 0.5 }
  const preview = await call<Preview>({ ...previewAction, body: { attachmentId: 'alpha', originalVolume: 0 }, narration, requestKey: 'preview-voice' })
  assert.equal(preview.state, 'succeeded')
  assert.ok(level(preview.file, '0.85', 1100) < 40 && level(preview.file, '2.02', 1100) < 40)
  const previewVoice = level(preview.file, '1.1', 1100)
  assert.ok(previewVoice > 800 && previewVoice < 2400)
  assert.ok(level(preview.file, '1.1', 600) < 40)
  assert.deepEqual(confirmations, [])
  const batchAction = { action: 'render_variants', previewId: preview.jobId, requestKey: 'batch', variants: ['A', 'B', 'C'].map((label, i) => ({
    label, body: { attachmentId: attachments[i + 1].attachmentId, ...(label === 'C' ? { originalVolume: 1 } : {}) },
    edits: [{ layerId: 'title', text: `案例 ${label}` }],
    ...(label === 'B' ? { narration: { ...narration, attachmentId: 'voice-two' } } : label === 'C' ? { narration: null } : {}),
  })) }
  await assert.rejects(call(batchAction), /先确认/)
  await binding.dispose()
  binding = bind(task)
  await assert.rejects(call({ action: 'approve_preview', previewId: preview.jobId }), /未获确认/)
  confirmAllowed = true
  await call({ action: 'approve_preview', previewId: preview.jobId })
  confirmAllowed = false
  type Version = { variantVersionId: string; label: string; state: string; file: string; parentVersionId?: string }
  type Batch = { jobId: string; variants: Version[]; latest: Version[] }
  changed = 'voice-one'
  await assert.rejects(call<Batch>(batchAction), /旁白必须是当前会话/)
  removed = 'voice-one'
  changed = undefined
  await assert.rejects(call<Batch>(batchAction), /旁白必须是当前会话/)
  removed = undefined
  assert.equal((await readdir(output)).length, 2)
  const batch = await call<Batch>(batchAction)
  assert.deepEqual(batch.variants.map(item => [item.label, item.state]), [['A', 'succeeded'], ['B', 'succeeded'], ['C', 'succeeded']])
  const [a, b, c] = batch.variants
  assert.ok(Math.abs(level(a.file, '1.1', 1100) - previewVoice) < 100 && level(a.file, '1.1', 600) < 40)
  assert.ok(level(b.file, '1.1', 1500) > 800 && level(b.file, '1.1', 1100) < 40 && level(b.file, '1.1', 700) < 40)
  assert.ok(level(c.file, '1.1', 800) > 1000 && level(c.file, '1.1', 1100) < 40)
  const initialFiles = await readdir(output)
  assert.equal(initialFiles.length, 5)
  const previous = await Promise.all(batch.variants.map(item => digest(join(root, item.file))))
  assert.equal((await call<Batch>(batchAction)).jobId, batch.jobId)
  assert.deepEqual(await readdir(output), initialFiles)
  await assert.rejects(call({ ...batchAction, variants: batchAction.variants.slice(0, 2) }), /请求键/)
  await assert.rejects(call({ action: 'patch_variant', batchId: batch.jobId, variantVersionId: b.variantVersionId, requestKey: 'empty' }), /请指定要修改/)
  assert.deepEqual(await readdir(output), initialFiles)
  const patchAction = { action: 'patch_variant', batchId: batch.jobId, variantVersionId: batch.variants[1].variantVersionId,
    edits: [{ layerId: 'caption', text: '只修改 B 版字幕' }], requestKey: 'revise-b' }
  removed = 'beta'
  await assert.rejects(call(patchAction), /不能|素材不是/)
  removed = undefined
  const revised = await call<{ variant: Version }>(patchAction)
  assert.equal(revised.variant.state, 'succeeded')
  assert.equal(revised.variant.parentVersionId, batch.variants[1].variantVersionId)
  assert.notEqual(revised.variant.file, batch.variants[1].file)
  assert.deepEqual(await Promise.all(batch.variants.map(item => digest(join(root, item.file)))), previous)
  if (realEngine) assert.notEqual(await digest(join(root, revised.variant.file)), previous[1])
  assert.deepEqual(await Promise.all(attachments.map(item => digest(item.readPath))), attachments.map(item => item.sha256))
  const latest = (await call<Batch>({ action: 'get_job', jobId: batch.jobId })).latest
  assert.deepEqual(latest.map(item => item.variantVersionId), [batch.variants[0].variantVersionId, revised.variant.variantVersionId, batch.variants[2].variantVersionId])
  const swap = { ...patchAction, edits: undefined, variantVersionId: revised.variant.variantVersionId, requestKey: 'swap-voice',
    narration: { attachmentId: 'voice-one' } }
  const priorB = await digest(join(root, revised.variant.file))
  const swapped = (await call<{ variant: Version }>(swap)).variant
  assert.equal(swapped.state, 'succeeded')
  assert.ok(level(swapped.file, '0.85', 1100) < 40 && level(swapped.file, '1.1', 1500) < 40)
  assert.ok(Math.abs(level(swapped.file, '1.1', 1100) - previewVoice) < 100)
  const videoFrame = (file: string) => ffmpeg(['-ss', '1.7', '-i', join(root, file), '-an', '-frames:v', '1', '-f', 'framemd5', '-'])
  assert.deepEqual(videoFrame(swapped.file), videoFrame(revised.variant.file))
  const dropped = (await call<{ variant: Version }>({ ...swap, variantVersionId: swapped.variantVersionId, narration: null,
    originalVolume: 1, requestKey: 'drop-voice' })).variant
  assert.equal(dropped.state, 'succeeded')
  assert.ok(level(dropped.file, '1.1', 1100) < 40 && level(dropped.file, '1.1', 700) > 1000)
  assert.deepEqual(await Promise.all(batch.variants.map(item => digest(join(root, item.file)))), previous)
  assert.equal(await digest(join(root, revised.variant.file)), priorB)
  const after = (await call<Batch>({ action: 'get_job', jobId: batch.jobId })).latest
  assert.deepEqual(after.map(item => item.variantVersionId), [a.variantVersionId, dropped.variantVersionId, c.variantVersionId])
  assert.equal((await bindMotionWorkflowStore(task, () => {}).read()).analyses.length, 1)
  const remaining = await readdir(scratch, { recursive: true, withFileTypes: true })
  if (realEngine && remaining.length) {
    const paths = remaining.map(entry => relative(scratch, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    const logs = paths.filter((path, index) => remaining[index].isFile() && inputMethodLog.test(path))
    assert.deepEqual(paths.filter((path, index) => !logs.includes(path) &&
      !(remaining[index].isDirectory() && logs.some(log => log.startsWith(`${path}/`)))), [], 'Only input method logs may remain, never media or overlay inputs')
    t.diagnostic(`Windows input method kept ${logs.length} third-party log file(s) open; no media scratch files remain.`)
  } else assert.deepEqual(remaining, [])
  assert.deepEqual(confirmations, ['motion_confirm_preview', 'motion_confirm_preview'])
  if (!realEngine) {
    const partial = await call<Batch>({ ...batchAction, requestKey: 'partial-batch', variants: [{ ...batchAction.variants[0] },
      { ...batchAction.variants[1], edits: [{ layerId: 'title', text: 'Test failure' }] }, { ...batchAction.variants[2] }] })
    assert.deepEqual(partial.variants.map(item => item.state), ['succeeded', 'failed', 'succeeded'])
    const beforeRetry = await readdir(output)
    allowRetry = true
    const retry = await call<{ variant: Version }>({ action: 'retry_variant', batchId: partial.jobId, variantVersionId: partial.variants[1].variantVersionId,
      requestKey: 'retry-b' })
    assert.equal(retry.variant.state, 'succeeded')
    assert.ok(level(retry.variant.file, '0.85', 1500) < 40 && level(retry.variant.file, '1.1', 1500) > 800)
    const added = (await readdir(output)).filter(name => !beforeRetry.includes(name))
    assert.deepEqual(added, [basename(retry.variant.file)])
    assert.equal((await call<Batch>({ action: 'get_job', jobId: partial.jobId })).latest[1].variantVersionId, retry.variant.variantVersionId)
  }
  const evidence = process.env.SEP_OPENMOTION_BATCH_TEST_OUTPUT
  if (evidence && realEngine) {
    await copyFile(join(root, preview.file), join(evidence, 'workflow-preview.mp4'))
    for (const item of batch.variants) await copyFile(join(root, item.file), join(evidence, `workflow-${item.label}.mp4`))
    await copyFile(join(root, revised.variant.file), join(evidence, 'workflow-B-revised.mp4'))
    await copyFile(join(root, swapped.file), join(evidence, 'workflow-B-voice-swapped.mp4'))
    for (const item of attachments) await copyFile(item.readPath, join(evidence, `workflow-input-${item.displayName}`))
  }
})
