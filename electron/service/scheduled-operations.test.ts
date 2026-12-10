import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ScheduledOperations } from './scheduled-operations'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import type { ScheduledDefinition, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'

test('pre-dispatch connection failures can be checked again, while uncertain writes never dispatch twice', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const definition = { id: 'definition', revision: 1, deleted: false, pausedAt: null } as ScheduledDefinition
  const run = { id: 'occurrence', definitionId: definition.id, revision: 1, taskId: 'task', status: 'running',
    stopReason: null, operations: [] } as unknown as ScheduledOccurrence
  const data = { definitions: [definition], occurrences: [run] } as never
  const repository = {
    async read() { return data },
    async update(_scope: typeof owner, mutate: (value: typeof data) => unknown) { return mutate(data) },
  } as unknown as ScheduledRepository
  const operations = new ScheduledOperations(repository, () => owner)
    .bind(owner, { definitionId: definition.id, occurrenceId: run.id }, run.taskId, `${run.id}:${run.revision}`)
  const failure = { text: '连接器暂时不可用', isError: true, notExecuted: true, scheduledReason: 'connection-unavailable' } as const
  let attempts = 0
  const submit = () => operations.submit('feishu_execute', { identity: ['send', { body: 'same' }] }, undefined, async () => {
    attempts++
    return attempts === 1 ? failure : { text: 'sent', isError: false }
  })
  assert.equal((await submit()).scheduledReason, 'connection-unavailable')
  assert.equal((await submit()).text, 'sent')
  assert.equal(attempts, 2)

  const uncertainIdentity = { identity: ['send', { body: 'uncertain' }] }
  const uncertain = await operations.submit('feishu_execute', uncertainIdentity, undefined, async () => {
    attempts++
    return { text: 'result unknown', isError: true, executionUncertain: true as const }
  })
  assert.equal(uncertain.executionUncertain, true)
  const second = await operations.submit('feishu_execute', uncertainIdentity, undefined, async () => {
    attempts++
    return { text: 'must not dispatch', isError: false }
  })
  assert.equal(second.executionUncertain, true)
  assert.equal(attempts, 3)
})
