import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyWorkOrder, enterWorkHubRoute, refreshWorkOrder, workListActivityAt, workStatusIndicator } from './work-hub-state'
import { resolveWorkListPage } from './use-work-list-pagination'
import { resetWorkRecordFilters } from './work-record-filters'

test('opening a work preserves filters and entering records restores its requested filters', () => {
  const initial = { filters: { ...resetWorkRecordFilters(), search: '合同', bucket: 'mine' as const }, selectedWorkId: null }
  const selected = enterWorkHubRoute(initial, { name: 'work', workId: 'a' })
  assert.equal(selected.filters, initial.filters)
  assert.equal(selected.selectedWorkId, 'a')
  assert.deepEqual(enterWorkHubRoute(selected, { name: 'arrange' }), selected)
  assert.deepEqual(enterWorkHubRoute(selected, { name: 'records', bucket: 'done' }), {
    selectedWorkId: 'a', filters: { bucket: 'done', workType: 'all', search: '' },
  })
})

test('status glyphs distinguish queued, unstarted, pending confirmation and failure', () => {
  assert.equal(workStatusIndicator({ status: 'arranging' }), 'unstarted')
  assert.equal(workStatusIndicator({ status: 'running', queuedAt: 10, isActive: false }), 'queued')
  assert.equal(workStatusIndicator({ status: 'arranging', queuedAt: 10, isActive: true }), 'queued')
  assert.equal(workStatusIndicator({ status: 'running', queuedAt: 10, currentRunStartedAt: 20, isActive: true }), 'running')
  assert.equal(workStatusIndicator({ status: 'waiting-user', queuedAt: 10 }), 'attention')
  assert.equal(workStatusIndicator({ status: 'failed', queuedAt: 10 }), 'failed')
})

test('token timestamps keep stable order; state changes and newly inserted works refresh it', () => {
  const a = { id: 'a', status: 'running' as const, isActive: true, currentEmployeeId: 'e', workType: { state: 'loading' as const }, updatedAt: 10 }
  const b = { ...a, id: 'b', updatedAt: 20 }
  const first = refreshWorkOrder([a, b])
  assert.deepEqual(first.ids, ['b', 'a'])
  const tokenUpdate = [{ ...a, updatedAt: 30 }, b]
  assert.equal(refreshWorkOrder(tokenUpdate, first), first)
  assert.equal(refreshWorkOrder([...tokenUpdate].reverse(), first), first)
  assert.deepEqual(applyWorkOrder(tokenUpdate, first).map(work => work.id), ['b', 'a'])
  assert.deepEqual(refreshWorkOrder([{ ...a, status: 'completed', updatedAt: 40 }, b], first).ids, ['a', 'b'])
  assert.deepEqual(refreshWorkOrder([...tokenUpdate, { ...a, id: 'c', updatedAt: 50 }], first).ids, ['c', 'a', 'b'])
})

test('pins precede ordinary work, survive streaming updates, and unpin restores normal order', () => {
  const base = { status: 'completed' as const, currentEmployeeId: 'e', workType: { state: 'resolved' as const, kind: 'conversation' as const } }
  const works: Array<typeof base & { id: string; updatedAt: number; pinnedAt?: number | null }> = [{ ...base, id: 'recent', updatedAt: 100 }, { ...base, id: 'old', updatedAt: 1, pinnedAt: 30 }, { ...base, id: 'older-pin', updatedAt: 5, pinnedAt: 20 }]
  const snapshot = refreshWorkOrder(works)
  assert.deepEqual(snapshot.ids, ['old', 'older-pin', 'recent'])
  const streamed = works.map(work => ({ ...work, updatedAt: work.updatedAt + 1000 }))
  assert.equal(refreshWorkOrder(streamed, snapshot), snapshot)
  assert.deepEqual(applyWorkOrder(streamed, snapshot).map(work => work.id), snapshot.ids)
  const unpinned = works.map(work => ({ ...work, pinnedAt: null }))
  assert.deepEqual(refreshWorkOrder(unpinned, snapshot).ids, ['recent', 'older-pin', 'old'])
  assert.deepEqual(applyWorkOrder(works.filter(work => work.id !== 'old'), snapshot).map(work => work.id), ['older-pin', 'recent'])
  assert.deepEqual(applyWorkOrder(works.map(work => ({ ...work, pinnedAt: work.id === 'recent' ? 40 : work.pinnedAt })), snapshot).map(work => work.id), ['recent', 'old', 'older-pin'])
})

test('a saved discussion moves the selected arrangement from page three to page one without changing selection', () => {
  const base = { status: 'completed' as const, currentEmployeeId: 'e', workType: { state: 'resolved' as const, kind: 'arrangement' as const } }
  const topic = { ...base, id: 'arrangement', updatedAt: 1 }
  const newer = Array.from({ length: 10 }, (_, i) => ({ ...base, id: `new-${i}`, updatedAt: 2 + i }))
  const works = [topic, ...newer]
  const before = refreshWorkOrder(works)
  const context = { pageSize: 5, filterKey: 'all', selection: topic.id, listOpen: true, discussionAt: 0 }
  const previous = { ...context, page: 3 }
  assert.equal(before.ids.indexOf(topic.id), 10)
  assert.equal(resolveWorkListPage(previous, context, 10, 3), 3)

  const discussed = { ...topic, lastArrangementDiscussionAt: 40 }
  const after = refreshWorkOrder([discussed, ...newer], before)
  assert.equal(after.ids[0], topic.id)
  assert.equal(workListActivityAt(discussed), 40)
  const saved = { ...context, discussionAt: 40 }
  assert.equal(resolveWorkListPage(previous, saved, after.ids.indexOf(topic.id), 3), 1)
  assert.equal(resolveWorkListPage({ ...saved, page: 3 }, saved, 0, 3), 3, 'manual paging remains available')
  assert.equal(resolveWorkListPage(previous, { ...context, selection: null }, -1, 3), 3, 'filtered-out work does not change the page')
  const pinned = refreshWorkOrder([discussed, { ...newer[0]!, pinnedAt: 10 }, ...newer.slice(1)], after)
  assert.deepEqual(pinned.ids.slice(0, 2), ['new-0', topic.id])
})
