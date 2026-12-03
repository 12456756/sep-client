import { z } from 'zod'

export const localMotionFps = 30
export const localMotionMaxMs = 30_000
export const localMotionMaxLayers = 24
export const localMotionKinds = ['title', 'card', 'subtitle'] as const
export const localMotionAnimations = ['none', 'fade', 'rise'] as const

export const localMotionText = z.string().trim().min(1).max(36).refine(value => !/[\p{C}\p{Zl}\p{Zp}]/u.test(value))
const time = z.number().int().min(0).max(localMotionMaxMs)
export const localMotionLayers = z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  kind: z.enum(localMotionKinds),
  text: localMotionText,
  startMs: time,
  endMs: time,
  animation: z.enum(localMotionAnimations).optional(),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
}).strict()).min(1).max(localMotionMaxLayers)

export type LocalMotionLayer = z.infer<typeof localMotionLayers>[number]

export interface LocalMotionOverlay {
  width: number
  height: number
  frames: number
  layers: (LocalMotionLayer & { startFrame: number; endFrame: number })[]
}

export function resolveLocalMotionOverlay(layers: readonly LocalMotionLayer[], width: number, height: number, frames: number): LocalMotionOverlay {
  if (frames > localMotionMaxMs * localMotionFps / 1000) throw new Error('当前本地动效样片最长支持 30 秒。')
  if (new Set(layers.map(layer => layer.id)).size !== layers.length) throw new Error('动效图层 ID 不能重复。')
  const frame = (ms: number) => Math.round(ms * localMotionFps / 1000)
  const endByLane = { upper: 0, lower: 0 }
  const resolved = [...layers].sort((a, b) => a.startMs - b.startMs).map(layer => {
    const startFrame = frame(layer.startMs)
    const endFrame = frame(layer.endMs)
    if (endFrame <= startFrame || endFrame > frames || layer.endMs > Math.ceil(frames * 1000 / localMotionFps)) {
      throw new Error('动效图层时间无效或超出成片时长。')
    }
    const lane = layer.kind === 'subtitle' ? 'lower' : 'upper'
    if (startFrame < endByLane[lane]) throw new Error('同一区域的动效图层不能重叠，请调整卡点。')
    endByLane[lane] = endFrame
    return { ...layer, startFrame, endFrame }
  })
  // 720p/1080p delivery uses a bounded overlay canvas at the same aspect ratio.
  const scale = 360 / Math.min(width, height)
  return { width: Math.round(width * scale), height: Math.round(height * scale), frames, layers: resolved }
}
