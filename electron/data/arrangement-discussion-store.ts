import { join } from 'node:path'
import { arrangementDiscussionViewSchema, type ArrangementDiscussionView } from '../../src/shared/arrangement-discussion'
import { diagnoseJsonWithBackup, writeJsonAtomic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'

export interface ArrangementDiscussionStorePort {
  get(scope: TaskOwnerScope, taskId: string): Promise<ArrangementDiscussionView>
  save(scope: TaskOwnerScope, value: ArrangementDiscussionView): Promise<void>
}

export class ArrangementDiscussionStore implements ArrangementDiscussionStorePort {
  private readonly paths: ScopePath
  constructor(root: string) { this.paths = new ScopePath(root) }

  async get(scope: TaskOwnerScope, taskId: string): Promise<ArrangementDiscussionView> {
    const file = join(this.paths.taskDir(scope, taskId), 'arrangement-discussion.json')
    const result = await diagnoseJsonWithBackup(file, value => {
      const parsed = arrangementDiscussionViewSchema.safeParse(value)
      return parsed.success && parsed.data.taskId === taskId ? parsed.data : null
    })
    if (result.state === 'unavailable') throw new Error('ARRANGEMENT_DISCUSSION_UNAVAILABLE')
    return result.state === 'found' ? result.value : { taskId, messages: [] }
  }

  async save(scope: TaskOwnerScope, value: ArrangementDiscussionView): Promise<void> {
    const parsed = arrangementDiscussionViewSchema.parse(value)
    await writeJsonAtomic(join(this.paths.taskDir(scope, parsed.taskId), 'arrangement-discussion.json'), parsed)
  }
}
