import { localMotionFps, type LocalMotionOverlay } from '../domain/local-motion-layers'

const seconds = (frames: number) => String(frames / localMotionFps)
const escapeText = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function motionOverlayHtml({ width, height, frames, layers }: LocalMotionOverlay): string {
  const duration = seconds(frames)
  const elements = layers.map((layer, index) => `<div id="layer-${index}" class="clip ${layer.kind}" data-start="${seconds(layer.startFrame)}" data-duration="${seconds(layer.endFrame - layer.startFrame)}" data-track-index="${index}" style="--accent:${layer.accent ?? '#66d8b3'}"><span>${escapeText(layer.text)}</span></div>`)
  const timeline = layers.flatMap((layer, index) => !layer.animation || layer.animation === 'none' ? [] : [
    `main.fromTo('#layer-${index} span', { opacity: 0, y: ${layer.animation === 'rise' ? 10 : 0} }, { opacity: 1, y: 0, duration: ${seconds(Math.min(7, layer.endFrame - layer.startFrame))}, ease: 'power2.out' }, ${seconds(layer.startFrame)});`,
  ])
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<script src="assets/gsap.min.js"></script>
<style>
html, body { margin: 0; background: transparent; }
#main { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
.clip { position: absolute; box-sizing: border-box; left: 9%; right: 9%; color: #fff; font: 600 24px/1.3 'Microsoft YaHei', sans-serif; overflow-wrap: anywhere; }
.clip span { display: inline-block; box-sizing: border-box; max-width: 100%; padding: 8px 12px; border-radius: 4px; background: rgba(16, 23, 26, 0.89); }
.title, .card { top: 12%; }
.title { font-size: 30px; }
.title span, .card span { border-left: 4px solid var(--accent); }
.subtitle { bottom: 12%; text-align: center; font-size: 20px; }
</style></head><body>
<main id="main" data-hf-id="main" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}" data-fps="${localMotionFps}">
${elements.join('\n')}
</main><script>
const main = gsap.timeline({ paused: true });
window.__timelines = { main };
${timeline.join('\n')}
</script></body></html>`
}
