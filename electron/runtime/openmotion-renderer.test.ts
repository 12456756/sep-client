import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { ConversationArtifactStore } from '../data/conversation-artifact-store'
import { localMediaExecutable, localMediaH264Args } from '../domain/local-media-platform'
import { brandMotionOperation, brandMotionSlots, brandMotionTemplate } from '../domain/local-media-tools'
import { localMediaTool } from '../pi/sdk/pi-local-media'
import { LocalMediaRuntime } from './local-media-runtime'
import { brandMotionHtml, brandMotionSpec, createDevelopmentBrandMotion, createPackagedBrandMotion, type BrandMotionRenderer } from './openmotion-renderer'

const slots = { template: brandMotionTemplate, placement: 'intro', title: '品牌演示', accent: '#66d8b3' } as const
const brand = { operation: 'brand_motion', brandMotion: slots, intermediate: true }

test('brand motion schema exposes only safe slots and keeps ordinary media on its existing tools', () => {
  assert.ok(brandMotionOperation.safeParse(brand).success)
  for (const invalidSlots of [{ template: 'external' }, { accent: '#000000; color: red' }, { logoAttachmentId: 'https://invalid/logo.png' },
    { logoAttachmentId: '../logo.png' }, { html: '<script></script>' }, { title: 'a\nb' }, { title: ' '.repeat(36) }]) {
    assert.ok(!brandMotionOperation.safeParse({ ...brand, brandMotion: { ...slots, ...invalidSlots } }).success)
  }
  assert.ok(!brandMotionOperation.safeParse({ ...brand, output: 'output.mp4' }).success)
  const html = brandMotionHtml(brandMotionSlots.parse({ ...slots, title: '<img src="x">&' }), true)
  assert.match(html, /&lt;img src="x"&gt;&amp;/)
  assert.doesNotMatch(html, /<img src="x">/)
  assert.match(html, /connect-src 'none'/)
  assert.match(html, /src="assets\/logo\.png"/)
  const disabled = localMediaTool({ async execute() {} })
  const enabled = localMediaTool({ brandMotion: true, async execute() {} })
  assert.doesNotMatch(JSON.stringify(disabled.parameters), /brand_motion/)
  assert.doesNotMatch(disabled.description, /brand_motion/)
  assert.match(JSON.stringify(enabled.parameters), /brand_motion/)
  assert.match(enabled.description, /existing video as the body/)
  assert.equal(enabled.name, disabled.name)
})

test('development settings cannot enable brand motion in a packaged client', async () => {
  assert.equal(await createDevelopmentBrandMotion(false, 'unused', {}), undefined)
  assert.equal(await createDevelopmentBrandMotion(true, 'unused', { SEP_OPENMOTION_DEV: '1' }), undefined)
  assert.equal(await createDevelopmentBrandMotion(false, 'unused', { SEP_OPENMOTION_DEV: '1' }), undefined)
  const binding = new LocalMediaRuntime('unused', async () => { throw new Error('no scratch access') }).bind({ attachments: [],
    resolveAttachment: async () => undefined, assertActive: signal => signal?.throwIfAborted(), runSignal: new AbortController().signal,
    artifactPath: 'unused', artifactRelativePath: 'unused', checkArtifact: async () => false, authorize: async () => false })
  assert.equal(binding.brandMotion, undefined)
  assert.match(JSON.stringify(localMediaTool(binding).parameters), /compose/)
  await assert.rejects(binding.execute(brand), /组件未就绪/)
  await binding.dispose()
})

for (const [platform, arch, target] of [['win32', 'x64', 'win-x64'], ['darwin', 'arm64', 'mac-arm64'], ['darwin', 'x64', 'mac-x64']] as const) {
  test(`packaged motion capability uses only the ${target} resource layout`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-package-motion-')))
    t.after(() => rm(root, { recursive: true, force: true }))
    const resources = join(root, 'resources')
    const bin = join(resources, 'local-media')
    const host = { platform, arch, systemRoot: join(root, 'Windows') }
    const suffix = platform === 'win32' ? '.exe' : ''
    const put = async (path: string, content = 'fixture') => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, { mode: 0o755 })
    }
    const load = () => createPackagedBrandMotion(resources, bin, host)
    const motion = join(resources, 'openmotion')
    await Promise.all([
      ...['ffmpeg', 'ffprobe'].map(file => put(join(bin, `${file}${suffix}`))),
      put(join(host.systemRoot, 'System32', 'taskkill.exe')),
      ...[`node/node${suffix}`, `browser/chrome-headless-shell${suffix}`, 'shared/hyperframes-capture-fix.mjs',
        'node_modules/hyperframes/bin/hyperframes.mjs', 'node_modules/hyperframes/dist/chunk-IAZ2A7D6.js',
        'node_modules/gsap/dist/gsap.min.js'].map(file => put(join(motion, file))),
      put(join(motion, 'node_modules/hyperframes/package.json'), '{"version":"0.9.7"}'),
      put(join(motion, 'node_modules/gsap/package.json'), '{"version":"3.15.0"}'),
    ])
    assert.equal(await load(), undefined)
    const receipt = join(motion, 'manifest.json')
    await put(receipt, JSON.stringify({ schema: 1, target }))
    assert.equal(await load(), undefined, 'must have the installed guard')
    await put(join(motion, 'shared/csep-render-guard.mjs'))
    assert.ok((await load())?.renderOverlay)
    await put(receipt, JSON.stringify({ schema: 1, target: platform === 'win32' ? 'mac-arm64' : 'win-x64' }))
    assert.equal(await load(), undefined)
  })
}

const packagedResources = process.env.SEP_OPENMOTION_TEST_RESOURCES
for (const engine of ['fixture', 'openmotion', 'packaged'] as const) {
  const bin = engine === 'packaged' ? packagedResources && join(packagedResources, 'local-media') : process.env.SEP_LOCAL_MEDIA_DEV_DIR
  test(`${engine} registers scoped clips for FFmpeg and preserves the body audio`,
    { skip: !bin || (engine !== 'packaged' && process.platform !== 'win32') ||
      (engine === 'openmotion' && process.env.SEP_OPENMOTION_DEV !== '1'), timeout: 9 * 60_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'csep 品牌动效 ')))
    t.after(async () => {
      if (await realpath(root).catch(() => '') === root && basename(root).startsWith('csep 品牌动效 ')) await rm(root, { recursive: true, force: true })
    })
    const scratch = join(root, '暂存 文件')
    await mkdir(scratch)
    const artifact = await new ConversationArtifactStore().prepare(root, 'brand-test')
    assert.equal(artifact.status, 'ready')
    const source = join(root, '原声正文.mp4')
    const logo = join(root, '测试标识.png')
    const ffmpeg = join(bin!, localMediaExecutable('ffmpeg'))
    const renderer: BrandMotionRenderer | undefined = engine === 'packaged' ? await createPackagedBrandMotion(packagedResources!, bin!)
      : engine === 'openmotion' ? await createDevelopmentBrandMotion(false, bin!) : {
      async render(values, work, hasLogo, signal) {
        if (values.title === '取消测试') { await wait(10_000, undefined, { signal }); return }
        if (hasLogo) assert.ok((await stat(join(work, 'assets', 'logo.png'))).size > 0)
        const { width, height, duration } = brandMotionSpec(values)
        const length = values.title === '校验失败' ? duration / 2 : duration
        execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${values.accent}:s=${width}x${height}:r=24:d=${length}`,
          ...localMediaH264Args('300k'), join(work, 'brand.mp4')])
      },
    }
    assert.ok(renderer, 'OpenMotion runtime must be preconfigured for this test')
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=24:d=2', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
      ...localMediaH264Args('300k'), '-shortest', '-c:a', 'aac', source])
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=yellow:s=64x48', '-frames:v', '1', '-threads', '1', logo])
    const original = await readFile(source)
    const attachments = [{ attachmentId: 'body', mediaType: 'video/mp4', displayName: basename(source), readPath: source, byteLength: original.length },
      { attachmentId: 'logo', mediaType: 'image/png', displayName: basename(logo), readPath: logo, byteLength: (await stat(logo)).size }]
      .map(item => ({ ...item, sha256: '0'.repeat(64), extractionStatus: 'not-required' }))
    const runtime = new LocalMediaRuntime(bin!, async () => scratch, undefined, renderer)
    let allow = false
    const options = { attachments, resolveAttachment: async (input: typeof attachments[number]) => attachments.find(item => item.attachmentId === input.attachmentId),
      assertActive: (signal?: AbortSignal) => signal?.throwIfAborted(), runSignal: new AbortController().signal,
      artifactPath: join(root, artifact.relativePath), artifactRelativePath: artifact.relativePath, checkArtifact: async () => true, authorize: async () => allow }
    const binding = runtime.bind({ ...options, resolveAttachment: async input => attachments.find(item => item.attachmentId === input.attachmentId) })
    const other = runtime.bind({ ...options, resolveAttachment: async () => undefined, attachments: [] })
    t.after(async () => { await binding.dispose(); await other.dispose() })
    assert.equal(binding.brandMotion, true)
    await assert.rejects(binding.execute(brand), /未授权/)
    allow = true
    await assert.rejects(binding.execute({ ...brand, brandMotion: { ...slots, logoAttachmentId: 'other-project' } }), /不属于本会话/)
    if (engine === 'fixture') await assert.rejects(binding.execute({ ...brand, brandMotion: { ...slots, title: '校验失败' } }), /校验未通过/)
    const render = async (brandMotion: unknown) => {
      const clip = await binding.execute({ ...brand, brandMotion }) as { assetId: string; privateOutput?: true; file?: string }
      assert.ok(clip.assetId && clip.privateOutput && !clip.file)
      return clip.assetId
    }
    const intro = await render({ ...slots, logoAttachmentId: 'logo' })
    const outro = await render({ ...slots, placement: 'outro', title: '谢谢观看', accent: '#ffc477' })
    assert.notEqual(intro, outro)
    assert.equal(await other.resolveInput(intro, options.runSignal), undefined)
    const edited = await binding.execute({ operation: 'compose', intro: { kind: 'video', attachmentId: intro },
      clips: [{ kind: 'video', attachmentId: 'body' }], outro: { kind: 'video', attachmentId: outro } }) as { file: string; durationSeconds: number }
    assert.ok(Math.abs(edited.durationSeconds - 5) <= 0.075)
    const content = execFileSync(ffmpeg, ['-v', 'error', '-i', join(root, edited.file), '-map', '0:a:0', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'])
    const hasSound = (from: number, to: number) => {
      for (let sample = from * 8000; sample < to * 8000; sample++) if (Math.abs(content.readInt16LE(sample * 2)) > 100) return true
      return false
    }
    assert.equal(hasSound(0.25, 1.75), false)
    assert.equal(hasSound(2.25, 3.75), true)
    assert.equal(hasSound(4.25, 4.75), false)
    assert.deepEqual(await readFile(source), original)
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await assert.rejects(binding.execute({ ...brand, brandMotion: { ...slots, title: '取消测试' } }, abort.signal, progress => {
        if (progress.phase === 'render') timer = setTimeout(() => abort.abort(), 500)
      }), /已取消/)
    } finally { clearTimeout(timer) }
    await binding.dispose()
    assert.deepEqual(await readdir(scratch), [])
    assert.equal((await readdir(options.artifactPath)).length, 1)
  })
}
