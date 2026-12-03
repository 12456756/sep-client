import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { localMediaExecutable, localMediaH264Args } from '../domain/local-media-platform'
import { localMotionLayers, resolveLocalMotionOverlay } from '../domain/local-motion-layers'
import { localMediaTool } from '../pi/sdk/pi-local-media'
import { LocalMediaRuntime } from './local-media-runtime'
import { motionOverlayHtml } from './openmotion-overlay'
import { createDevelopmentBrandMotion } from './openmotion-renderer'

const layers = localMotionLayers.parse([
  { id: 'header', kind: 'title', text: '本地动效样片', startMs: 500, endMs: 1500 },
  { id: 'first', kind: 'card', text: '卖点一：保留原声', startMs: 1500, endMs: 2250 },
  { id: 'second', kind: 'card', text: '卖点二：独立叠加', startMs: 2250, endMs: 3000 },
  { id: 'third', kind: 'card', text: '卖点三：逐帧卡点', startMs: 3000, endMs: 4000 },
  { id: 'sentence', kind: 'subtitle', text: '字幕覆盖正文，不替换画面', startMs: 1000, endMs: 2500 },
  { id: 'last', kind: 'subtitle', text: '第二句动效字幕', startMs: 3000, endMs: 4000, animation: 'rise' },
])

test('exposes the structured motion schema only when available and rejects arbitrary content and unsafe timing', () => {
  assert.doesNotMatch(JSON.stringify(localMediaTool({ brandMotion: true, async execute() {} }).parameters), /motionLayers/)
  assert.match(JSON.stringify(localMediaTool({ motionLayers: true, async execute() {} }).parameters), /motionLayers/)
  for (const invalid of [{ startMs: 1.5 }, { id: '../source' }, { accent: 'red; background: url(https://invalid)' }, { html: '<video>' }]) {
    assert.equal(localMotionLayers.safeParse([{ ...layers[0], ...invalid }]).success, false)
  }
  assert.throws(() => resolveLocalMotionOverlay([...layers, layers[0]], 720, 1280, 150), /ID/)
  assert.throws(() => resolveLocalMotionOverlay(layers, 720, 1280, 100), /超出/)
  assert.throws(() => resolveLocalMotionOverlay([{ ...layers[0], endMs: 501 }], 720, 1280, 150), /无效/)
  assert.throws(() => resolveLocalMotionOverlay([{ ...layers[0], endMs: 1550 }, layers[1]], 720, 1280, 150), /重叠/)
  const generated = motionOverlayHtml(resolveLocalMotionOverlay([{ ...layers[0], text: '<script>&"' }], 720, 1280, 150))
  assert.match(generated, /&lt;script&gt;&amp;"/)
  assert.match(generated, /connect-src 'none'/)
  assert.match(generated, /data-start="0.5" data-duration="1"/)
})

const bin = process.env.SEP_LOCAL_MEDIA_DEV_DIR
test('real OpenMotion ProRes alpha overlays preserve vertical video and audio at confirmed timecodes', {
  skip: !bin || process.platform !== 'win32' || process.env.SEP_OPENMOTION_DEV_OVERLAYS !== '1', timeout: 6 * 60_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-motion-overlay-')))
  t.after(async () => {
    if (basename(root).startsWith('csep-motion-overlay-') && await realpath(root).catch(() => '') === root) await rm(root, { recursive: true, force: true })
  })
  const output = join(root, 'output')
  const scratch = join(root, 'scratch')
  await mkdir(output)
  await mkdir(scratch)
  const source = join(root, 'body.mp4')
  const ffmpeg = (args: string[], maxBuffer = 4 * 1024 * 1024) => execFileSync(join(bin!, localMediaExecutable('ffmpeg')),
    ['-hide_banner', '-v', 'error', ...args], { maxBuffer })
  ffmpeg(['-f', 'lavfi', '-i', 'color=blue:s=360x640:r=30:d=5', '-f', 'lavfi', '-i',
    'sine=frequency=880:sample_rate=48000:duration=5', '-af', "volume=enable='between(t,1,2)+between(t,3,4)':volume=1,volume=enable='not(between(t,1,2)+between(t,3,4))':volume=0",
    ...localMediaH264Args('300k'), '-c:a', 'aac', source])
  const original = await readFile(source)
  const body = { attachmentId: 'body', mediaType: 'video/mp4', displayName: 'body.mp4', readPath: source,
    byteLength: original.length, sha256: '0'.repeat(64), extractionStatus: 'not-required' }
  const renderer = await createDevelopmentBrandMotion(false, bin!)
  assert.ok(renderer?.renderOverlay, 'Expected the pinned Windows renderer with overlays enabled')
  const runtime = new LocalMediaRuntime(bin!, async () => scratch, undefined, renderer)
  let allowed = false
  const binding = runtime.bind({ attachments: [body], resolveAttachment: async () => body, runSignal: new AbortController().signal,
    assertActive: signal => signal?.throwIfAborted(), artifactPath: output, artifactRelativePath: 'output', checkArtifact: async () => true,
    authorize: async () => allowed })
  t.after(() => binding.dispose())
  const op = { operation: 'compose', aspect: '9:16', clips: [{ attachmentId: 'body', kind: 'video' }], motionLayers: layers }
  await assert.rejects(binding.execute(op), /未授权/)
  await assert.rejects(binding.execute({ ...op, clips: [{ attachmentId: 'other-session', kind: 'video' }] }), /不属于本会话/)
  const plan = await binding.execute({ ...op, dryRun: true }) as { plan: { motionLayers: { startMs: number }[] } }
  assert.equal(plan.plan.motionLayers.find(layer => layer.startMs === 2267)?.startMs, 2267)
  assert.deepEqual(await readdir(output), [])
  allowed = true
  const result = await binding.execute(op) as { file: string; durationSeconds: number }
  assert.equal(result.durationSeconds, 5)
  const path = join(root, result.file)
  const pixels = ffmpeg(['-i', path, '-vf', 'scale=72:128,format=rgb24', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  const scan = (frame: number, y1: number, y2: number) => {
    let difference = 0
    for (let i = y1 * 72 * 3; i < y2 * 72 * 3; i += 3) {
      const offset = frame * 72 * 128 * 3 + i
      if (Math.abs(pixels[offset] - pixels[i]) + Math.abs(pixels[offset + 1] - pixels[i + 1]) + Math.abs(pixels[offset + 2] - pixels[i + 2]) > 35) difference++
    }
    return difference
  }
  assert.equal(pixels.length, 150 * 72 * 128 * 3)
  assert.ok(scan(14, 6, 55) < 5)
  assert.ok(scan(16, 6, 55) > 20)
  assert.ok(scan(29, 77, 120) < 5)
  assert.ok(scan(31, 77, 120) > 20)
  assert.ok(scan(74, 77, 120) > 20)
  assert.ok(scan(76, 77, 120) < 5)
  assert.ok(scan(98, 56, 76) < 5, 'Transparent middle still shows the source picture')
  assert.ok(scan(98, 77, 120) > 20, 'Animated cue becomes visible')
  assert.ok(scan(121, 6, 120) < 5, 'All layers end at 4 seconds')
  const pcm = ffmpeg(['-i', path, '-map', '0:a:0', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'])
  const sound = (from: number, to: number) => {
    for (let i = from * 8000; i < to * 8000; i++) if (Math.abs(pcm.readInt16LE(i * 2)) > 300) return true
    return false
  }
  assert.equal(sound(0.2, 0.9), false)
  assert.equal(sound(1.1, 1.9), true)
  assert.equal(sound(2.1, 2.9), false)
  assert.equal(sound(3.1, 3.9), true)
  assert.equal(sound(4.1, 4.9), false)
  assert.deepEqual(await readFile(source), original)
  assert.deepEqual(await readdir(scratch), [])
  const evidence = process.env.SEP_OPENMOTION_TEST_OUTPUT
  if (evidence) {
    await copyFile(path, join(evidence, 'motion-overlay-verified.mp4'))
    await copyFile(source, join(evidence, 'motion-overlay-source.mp4'))
  }
})
