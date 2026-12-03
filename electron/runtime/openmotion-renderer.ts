import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { logger } from '../common/logger'
import { localMediaExecutable, localMediaTarget } from '../domain/local-media-platform'
import type { BrandMotionSlots } from '../domain/local-media-tools'
import { localMotionFps, type LocalMotionOverlay } from '../domain/local-motion-layers'
import { motionOverlayHtml } from './openmotion-overlay'

export const brandMotionFps = 24
const dimensions = { '16:9': [640, 360], '9:16': [360, 640], '1:1': [480, 480] } as const
const unavailable = '本地品牌动效组件未就绪。'
const failed = '本地品牌动效渲染失败，未生成可用片段。'
const log = logger.child('brand-motion')

export interface BrandMotionRenderer {
  render(slots: BrandMotionSlots, work: string, hasLogo: boolean, signal: AbortSignal): Promise<void>
  renderOverlay?(overlay: LocalMotionOverlay, work: string, signal: AbortSignal): Promise<void>
}

export function brandMotionSpec(slots: BrandMotionSlots): { width: number; height: number; duration: number } {
  const [width, height] = dimensions[slots.aspect ?? '16:9']
  return { width, height, duration: slots.placement === 'intro' ? 2 : 1 }
}

export function brandMotionHtml(slots: BrandMotionSlots, hasLogo: boolean): string {
  const { width, height, duration } = brandMotionSpec(slots)
  const title = slots.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<script src="assets/gsap.min.js"></script>
<style>
body { margin: 0; background: #172125; color: #f4f7f4; font-family: 'Microsoft YaHei', sans-serif; }
#main { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
.clip { position: absolute; box-sizing: border-box; }
#accent { inset: 0 auto 0 0; width: 10px; background: ${slots.accent}; }
#title { bottom: 20%; left: 12%; width: 76%; margin: 0; font-size: ${width > 400 ? 38 : 30}px; line-height: 1.25; overflow-wrap: anywhere; }
#logo { top: 18%; left: 12%; width: 68px; height: 68px; object-fit: contain; border-bottom: 3px solid ${slots.accent}; }
</style></head><body>
<main id="main" data-hf-id="main" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}" data-fps="${brandMotionFps}">
<div id="accent" class="clip" data-hf-id="accent" data-start="0" data-duration="${duration}" data-track-index="0"></div>
<h1 id="title" class="clip" data-hf-id="title" data-start="0" data-duration="${duration}" data-track-index="1">${title}</h1>
${hasLogo ? `<img id="logo" class="clip" data-hf-id="logo" data-start="0" data-duration="${duration}" data-track-index="2" src="assets/logo.png" alt="">` : ''}
</main><script>
window.__timelines = { main: gsap.timeline({ paused: true }) };
window.__timelines.main.fromTo('#accent', { scaleY: 0 }, { scaleY: 1, duration: 0.45 }, 0)
  .fromTo('#title', { opacity: 0, x: -20 }, { opacity: 1, x: 0, duration: 0.45 }, 0.08);
${hasLogo ? "window.__timelines.main.fromTo('#logo', { opacity: 0 }, { opacity: 1, duration: 0.4 }, 0.08);" : ''}
</script></body></html>`
}

const packageVersion = z.object({ version: z.string() })

/** Windows developer opt-in. Only a locally provisioned, pinned runtime may be launched. */
export async function createDevelopmentBrandMotion(packaged: boolean, binDir: string, env = process.env): Promise<BrandMotionRenderer | undefined> {
  if (packaged || process.platform !== 'win32' || env.SEP_OPENMOTION_DEV !== '1') return undefined
  const { SEP_OPENMOTION_DEV_DIR: root, SEP_OPENMOTION_DEV_NODE: node, SEP_OPENMOTION_DEV_BROWSER: browser, SystemRoot: systemRoot } = env
  if (!root || !node || !browser || !systemRoot || ![root, node, browser, systemRoot, binDir].every(isAbsolute)) return undefined
  return createBrandMotion(root, node, browser, binDir, false, env.SEP_OPENMOTION_DEV_OVERLAYS === '1', systemRoot)
}

/** Installed clients never consult development paths or download a renderer. */
export async function createPackagedBrandMotion(resources: string, binDir: string, host = {
  platform: process.platform, arch: process.arch as string, systemRoot: process.env.SystemRoot,
}): Promise<BrandMotionRenderer | undefined> {
  const target = localMediaTarget(host.platform, host.arch)
  if (!target || ![resources, binDir].every(isAbsolute)) return undefined
  const win = host.platform === 'win32'
  const systemRoot = win ? host.systemRoot : undefined
  if (win && (!systemRoot || !isAbsolute(systemRoot))) return undefined
  try {
    const root = join(await realpath(resources), 'openmotion')
    const receipt = await containedFile(root, 'manifest.json')
    z.object({ schema: z.literal(1), target: z.literal(target) }).parse(JSON.parse(await readFile(receipt, 'utf8')))
    const node = await containedFile(root, win ? 'node/node.exe' : 'node/node')
    const browser = await containedFile(root, win ? 'browser/chrome-headless-shell.exe' : 'browser/chrome-headless-shell')
    if (!win) await Promise.all([node, browser].map(path => access(path, constants.X_OK)))
    return await createBrandMotion(root, node, browser, binDir, true, true, systemRoot, host.platform)
  } catch { return undefined }
}

async function containedFile(root: string, filename: string): Promise<string> {
  const absolute = join(root, filename)
  if (!(await lstat(absolute)).isFile() || await realpath(absolute) !== absolute) throw new Error(unavailable)
  return absolute
}

async function createBrandMotion(root: string, node: string, browser: string, binDir: string, packaged: boolean, overlays: boolean,
  systemRoot?: string, platform = process.platform): Promise<BrandMotionRenderer | undefined> {
  const taskkill = systemRoot && join(systemRoot, 'System32', 'taskkill.exe')
  const cli = join(root, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs')
  const gsap = join(root, 'node_modules', 'gsap', 'dist', 'gsap.min.js')
  const captureFix = join(root, 'shared', 'hyperframes-capture-fix.mjs')
  const packagedGuard = join(root, 'shared', 'csep-render-guard.mjs')
  const ffmpeg = join(binDir, localMediaExecutable('ffmpeg', platform))
  const ffprobe = join(binDir, localMediaExecutable('ffprobe', platform))
  try {
    if (!(await Promise.all([cli, gsap, captureFix, node, browser, ...(taskkill ? [taskkill] : []), ffmpeg, ffprobe].map(async path => (await lstat(path)).isFile()))).every(Boolean)) return undefined
    if (packaged) await Promise.all(['shared/csep-render-guard.mjs', 'shared/hyperframes-capture-fix.mjs',
      'node_modules/hyperframes/bin/hyperframes.mjs', 'node_modules/hyperframes/dist/chunk-IAZ2A7D6.js',
      'node_modules/gsap/dist/gsap.min.js'].map(file => containedFile(root, file)))
    for (const [file, version] of [...(packaged ? [] : [['package.json', '0.6.8-test.21']]), ['node_modules/hyperframes/package.json', '0.9.7'],
      ['node_modules/gsap/package.json', '3.15.0']]) {
      const packageFile = packaged ? await containedFile(root, file) : join(root, file)
      if (packageVersion.parse(JSON.parse(await readFile(packageFile, 'utf8'))).version !== version) return undefined
    }
  } catch { return undefined }
  const renderDocument = async (work: string, html: string, file: 'brand.mp4' | 'overlay.mov', signal: AbortSignal) => {
    const temp = join(work, 'temp')
    const assets = join(work, 'assets')
    await mkdir(temp)
    await mkdir(assets, { recursive: true })
    await copyFile(gsap, join(assets, 'gsap.min.js'))
    await writeFile(join(work, 'index.html'), html, { flag: 'wx', signal })
    if (!(await lstat(browser).catch(() => undefined))?.isFile()) throw new Error(unavailable)
    const childEnv = { ...(systemRoot && { SystemRoot: systemRoot, WINDIR: systemRoot }), USERPROFILE: temp, HOME: temp, LOCALAPPDATA: temp, APPDATA: temp,
      TEMP: temp, TMP: temp, TMPDIR: temp, NODE_DISABLE_COMPILE_CACHE: '1', DO_NOT_TRACK: '1', HYPERFRAMES_NO_TELEMETRY: '1',
      HYPERFRAMES_NO_UPDATE_CHECK: '1', HYPERFRAMES_NO_AUTO_INSTALL: '1', HYPERFRAMES_NO_OPTIONAL_INSTALL: '1', HYPERFRAMES_PREVIEW_HOST: '127.0.0.1',
      HYPERFRAMES_BROWSER_PATH: browser, HYPERFRAMES_FFMPEG_PATH: ffmpeg, HYPERFRAMES_FFPROBE_PATH: ffprobe }
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
      const overlay = file === 'overlay.mov'
      const child = spawn(node, ['--import', pathToFileURL(captureFix).href,
        ...(packaged ? ['--import', pathToFileURL(packagedGuard).href] : []), cli, 'render', '.', '--output', join(work, file),
        '--format', overlay ? 'mov' : 'mp4', '--fps', String(overlay ? localMotionFps : brandMotionFps),
        '--workers', '1', ...(packaged ? ['--no-browser-gpu'] : []), '--json'],
      { cwd: work, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !taskkill })
      let tail = ''
      const record = (chunk: Buffer) => { tail = (tail + chunk.toString('utf8')).slice(-8192) }
      child.stdout.on('data', record)
      child.stderr.on('data', record)
      let failure: Error | undefined
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let killed: Promise<void> | undefined
      const stop = (reason: Error) => {
        if (failure) return
        failure = reason
        if (!child.pid || child.exitCode !== null) return
        if (!taskkill) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
          return
        }
        const killer = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
        killed = new Promise<void>(done => {
          killer.once('close', code => { if (code !== 0) child.kill(); done() })
          killer.once('error', () => { child.kill(); done() })
          killTimer = setTimeout(() => { killer.kill(); child.kill(); done() }, 5000)
        })
      }
      const cancel = () => stop(new Error('本地品牌动效已取消。'))
      const timeout = setTimeout(() => stop(new Error('本地品牌动效处理超时。')), 4 * 60_000)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      child.once('error', () => { failure ??= new Error(unavailable) })
      child.once('close', async code => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        await killed
        clearTimeout(killTimer)
        if (failure || code !== 0) {
          if (!signal.aborted) log.warn('local renderer did not complete', { code,
            phase: /ERR_NO_BUFFER_SPACE|Browser launched|Captur/i.test(tail) ? 'render' : /FFmpeg/i.test(tail) ? 'encode' : 'startup' })
          reject(failure ?? new Error(failed))
        } else resolve()
      })
    })
  }
  return {
    render: (slots, work, hasLogo, signal) => renderDocument(work, brandMotionHtml(slots, hasLogo), 'brand.mp4', signal),
    ...(overlays && { renderOverlay: (overlay: LocalMotionOverlay, work: string, signal: AbortSignal) =>
      renderDocument(work, motionOverlayHtml(overlay), 'overlay.mov', signal) }),
  }
}
