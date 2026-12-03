import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { motionWorkflowState, type MotionWorkflowStore } from '../domain/local-motion-workflow'
import { writeJsonAtomic } from './atomic-file'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'

const maxBytes = 4 * 1024 * 1024

/** Bound to the task directory already resolved for an authenticated conversation. */
export function bindMotionWorkflowStore(taskDirectory: string, guard: () => void): MotionWorkflowStore {
  const filename = 'local-motion-v1.json'
  const unavailable = '本地动效记录不可用，未重试或重新出片。'
  const locate = async () => {
    guard()
    try {
      const directory = await resolveUnlinkedDirectory(taskDirectory)
      const current = await resolveUnlinkedChild(directory, filename, 'file').catch(error => {
        if (error?.code === 'ENOENT') return undefined
        throw error
      })
      guard()
      if (current && (current.stat.nlink !== 1 || current.stat.size > maxBytes)) throw new Error(unavailable)
      return { directory, current }
    } catch { guard(); throw new Error(unavailable) }
  }
  return {
    async read() {
      const { current } = await locate()
      if (!current) return { schema: 1, analyses: [], templates: [], jobs: [] }
      try {
        const raw = await readFile(current.path)
        guard()
        if (raw.byteLength > maxBytes) throw new Error(unavailable)
        return motionWorkflowState.parse(JSON.parse(raw.toString('utf8')))
      } catch { guard(); throw new Error(unavailable) }
    },
    async write(state) {
      const valid = motionWorkflowState.parse(state)
      if (Buffer.byteLength(JSON.stringify(valid)) > maxBytes) throw new Error('本会话的动效记录已达上限。')
      const { directory, current } = await locate()
      guard()
      // Never fall back to an older publication record: it could cause a duplicate render.
      await writeJsonAtomic(current?.path ?? join(directory, filename), valid, { backup: false, durable: true })
    },
  }
}
