import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArrangementDiscussionStore } from './arrangement-discussion-store'

const owner = { memberId: 'member-a', enterpriseId: 'enterprise-a' }

test('arrangement discussion persists under its owner scope and validates messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sep-arrangement-discussion-'))
  try {
    const store = new ArrangementDiscussionStore(root)
    const view = { taskId: 'task-a', messages: [{ id: 'message-a', role: 'user' as const, content: '重新执行今天的日报', createdAt: 10 }] }
    await store.save(owner, view)
    assert.deepEqual(await new ArrangementDiscussionStore(root).get(owner, 'task-a'), view)
    assert.deepEqual(await store.get({ ...owner, memberId: 'member-b' }, 'task-a'), { taskId: 'task-a', messages: [] })
    await store.save({ ...owner, memberId: 'member-b' }, { ...view, taskId: 'task-b' })
    assert.deepEqual(await store.get(owner, 'task-b'), { taskId: 'task-b', messages: [] })
    await assert.rejects(store.save(owner, { ...view, messages: [{ ...view.messages[0]!, role: 'system' as never }] }))
  } finally { await rm(root, { recursive: true, force: true }) }
})
