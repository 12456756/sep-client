import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { NativePublicationIndex } from '../data/native-publication-index'
import { NativePublicationJournalStore } from '../data/native-publication-journal'
import { ScopePath } from '../data/scope-path'
import { TaskStore } from '../data/task-store'
import { nativePlanDigest, type NativePublicationJournal } from '../domain/native-publication'
import { TaskManager, TaskStatus } from './task-manager'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function setup(t: TestContext) {
  const base = await realpath(tmpdir())
  const dir = await mkdtemp(join(base, 'csep-native-delivery-'))
  t.after(async () => { assert.ok((await realpath(dir)).startsWith(base + sep + 'csep-native-delivery-')); await rm(dir, { recursive: true }) })
  const plan = { enterpriseId: 'enterprise', memberId: 'member', taskId: 'task', runId: 'run-one', callId: 'call-one', batchId: randomUUID(), paths: ['a','b','c'] }
  const newManager = (journal?: NativePublicationJournal) => new TaskManager(dir, null, undefined, undefined, undefined, undefined, undefined, journal)
  const reload = async (journal?: NativePublicationJournal) => { const manager = newManager(journal); await manager.setCurrentUser(plan.memberId, plan.enterpriseId); return manager }
  const signal = new AbortController().signal, live = await reload()
  const workspace = join(dir, 'workspace')
  await live.createTask('test', 'test', workspace, 'employee', plan.taskId)
  await live.admitTask(plan.taskId, plan.runId)
  await live.beginNativeDelivery(plan.taskId, plan.runId, plan.callId, signal)
  return { dir, plan, reload, live, signal, newManager, binding: { plan, workspace, planDigest: nativePlanDigest(plan, workspace) } }
}

test('dispatch advances by one and refuses missing, inconsistent or substituted records', async t => {
  const { dir, binding, signal } = await setup(t)
  const journal = new NativePublicationJournalStore(dir)
  assert.equal(await journal.readDispatch(binding, signal), null)
  await assert.rejects(journal.advanceDispatch(binding, 1, signal))
  await journal.createSlots(binding, signal)
  await assert.rejects(journal.createSlots(binding, signal))
  await journal.advanceDispatch(binding, 0, signal)
  await assert.rejects(journal.advanceDispatch(binding, 2, signal))
  await journal.advanceDispatch(binding, 1, signal)
  assert.equal(await journal.readDispatch(binding, signal), 1)
  await assert.rejects(journal.advanceDispatch(binding, 0, signal))
  assert.ok(await journal.isUndispatchedSlot(binding, 1, signal))
  await writeFile(join(journal.slotDirectory(binding, 1), 'intent.json'), 'unexpected evidence')
  assert.equal(await journal.isUndispatchedSlot(binding, 1, signal), false)
  await writeFile(join(journal.batchDirectory(binding), 'dispatch.json'), JSON.stringify({
    version: 1, planDigest: '0'.repeat(64), count: 1,
  }))
  await assert.rejects(journal.readDispatch(binding, signal))
  await assert.rejects(journal.advanceDispatch(binding, 2, signal))
})

test('the prepared dispatch guard expires when the account clears', async t => {
  const { live, plan, signal, binding } = await setup(t)
  const prepared = await live.prepareNativePublication(plan, signal)
  assert.deepEqual(prepared.binding, binding)
  prepared.assertActive()
  live.clearCurrentUser()
  assert.throws(prepared.assertActive)
})

test('restores only host-confirmed deliveries after restart without moving the active run or historical IDs', async t => {
  const { plan, live, reload, signal } = await setup(t)
  await live.addTaskFile(plan.taskId, 'history.txt')
  await live.addTaskFile(plan.taskId, 'c')
  await live.prepareNativePublication(plan, signal)
  await assert.rejects(live.addTaskFile(plan.taskId, 'b', undefined, { ...plan, signal }))
  const manager = await reload()
  await manager.updateTaskStatus(plan.taskId, TaskStatus.PENDING)
  await manager.admitTask(plan.taskId, 'new-run')
  const receipt = { plan, outcomes: ['installed', 'conflict', 'installed'] }
  await Promise.all([manager.reconcileNativePublication(receipt), manager.reconcileNativePublication(receipt)])
  const task = await manager.getTask(plan.taskId)
  assert.ok(task); assert.equal(task.activeRunId, 'new-run'); assert.deepEqual(task.files, ['history.txt','c','a'])
  assert.deepEqual(task.conversationFileDeliveries?.map(row => [row.runId, row.callId, row.fileIndexes]), [[plan.runId,plan.callId,[2,1]]])
  const again = await reload()
  await again.reconcileNativePublication(receipt)
  await assert.rejects(again.reconcileNativePublication({plan,outcomes:['installed','installed','installed']}))
  assert.deepEqual((await again.getTask(plan.taskId))?.conversationFileDeliveries, task.conversationFileDeliveries)
})

test('unbound, mismatched, aborted or incomplete records do not grant historical delivery', async t => {
  const { plan, live, reload, signal } = await setup(t)
  const outcomes = ['installed','installed','installed']
  await assert.rejects(live.reconcileNativePublication({plan,outcomes}))
  await assert.rejects(live.prepareNativePublication(plan, AbortSignal.abort()))
  await live.prepareNativePublication(plan, signal)
  const manager = await reload()
  for (const change of [{ enterpriseId:'other' },{ memberId:'other' },{ taskId:'other' },{ runId:'other' },{ callId:'other' },
    { batchId:randomUUID() },{ paths:['b','a','c'] },{ paths:['../a','b','c'] },{ paths:['a','a','c'] }]) {
    await assert.rejects(manager.reconcileNativePublication({plan:{...plan,...change},outcomes}))
  }
  for (const bad of [['installed'], ['installed','pending','not-started']]) await assert.rejects(manager.reconcileNativePublication({plan,outcomes:bad}))
  assert.deepEqual((await manager.getTask(plan.taskId))?.files,[])
  await manager.reconcileNativePublication({plan,outcomes:['restored','original','not-started']})
  assert.deepEqual((await manager.getTask(plan.taskId))?.conversationFileDeliveries?.[0]?.fileIndexes,[])
  await assert.rejects(manager.reconcileNativePublication({plan,outcomes}))
})

test('account startup registers a sealed receipt once and never follows an uncommitted index replacement', async t => {
  const { dir, plan, live, reload, signal } = await setup(t)
  const file = new ScopePath(dir).nativePublicationIndexFile(plan)
  await live.prepareNativePublication(plan, signal)
  const receipt = { plan, outcomes: ['installed', 'conflict', 'installed'] }
  await writeFile(file + '.tmp', JSON.stringify({ version: 1, entries: [receipt] }))
  const pending = await reload()
  assert.deepEqual((await pending.getTask(plan.taskId))?.files, [])
  await pending.recordNativePublicationReceipt(receipt)
  const sealed = await readFile(file)
  await assert.rejects(pending.recordNativePublicationReceipt({ plan, outcomes: ['installed', 'installed', 'installed'] }))
  const settled = await reload()
  assert.deepEqual((await settled.getTask(plan.taskId))?.files, ['a', 'c'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries, [])
  // Simulate exit after the snapshot commit but before the index acknowledgement.
  const snapshot = new ScopePath(dir).taskSnapshotFile(plan)
  const committed = await readFile(snapshot)
  await writeFile(file, sealed)
  const again = await reload()
  assert.deepEqual((await again.getTask(plan.taskId))?.conversationFileDeliveries?.[0]?.fileIndexes, [0, 1])
  assert.deepEqual(await readFile(snapshot), committed)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries, [])
})

test('missing or corrupt final evidence leaves attribution unchanged and permits login and retry', async t => {
  const { dir, plan, live, reload, signal } = await setup(t)
  await live.prepareNativePublication(plan, signal)
  await live.recordNativePublicationReceipt({ plan, outcomes: ['installed', 'conflict', 'not-started'] })
  const file = new ScopePath(dir).nativePublicationIndexFile(plan)
  const saved = await readFile(file)
  for (const invalid of ['{', JSON.stringify({ version: 1, entries: [{ plan, outcomes: ['installed'] }] })]) {
    await writeFile(file, invalid)
    await writeFile(file + '.bak', saved)
    const manager = await reload()
    assert.deepEqual((await manager.getTask(plan.taskId))?.files, [])
    assert.equal(await readFile(file, 'utf8'), invalid)
  }
  await writeFile(file, saved)
  assert.deepEqual((await (await reload()).getTask(plan.taskId))?.files, ['a'])
})

test('a different member or enterprise cannot replay another account receipt', async t => {
  const { dir, plan, live, signal } = await setup(t)
  await live.prepareNativePublication(plan, signal)
  const receipt = { plan, outcomes: ['installed', 'not-started', 'not-started'] }
  await live.recordNativePublicationReceipt(receipt)
  const paths = new ScopePath(dir)
  const saved = await readFile(paths.nativePublicationIndexFile(plan))
  for (const owner of [{ ...plan, memberId: 'other' }, { ...plan, enterpriseId: 'other' }]) {
    await live.setCurrentUser(owner.memberId, owner.enterpriseId)
    await live.createTask('same task ID', 'test', join(dir, 'other-workspace'), 'employee', plan.taskId)
    await writeFile(paths.nativePublicationIndexFile(owner), saved)
    await live.setCurrentUser(owner.memberId, owner.enterpriseId)
    assert.deepEqual((await live.getTask(plan.taskId))?.files, [])
    await assert.rejects(live.recordNativePublicationReceipt(receipt))
  }
  await live.setCurrentUser(plan.memberId, plan.enterpriseId)
  assert.deepEqual((await live.getTask(plan.taskId))?.files, ['a'])
})

test('a failed task snapshot write leaves the sealed index for the next startup', async t => {
  const { dir, plan, live, reload, signal } = await setup(t)
  await live.prepareNativePublication(plan, signal)
  await live.recordNativePublicationReceipt({ plan, outcomes: ['installed', 'not-started', 'not-started'] })
  const store = new TaskStore(dir)
  const save = store.save.bind(store)
  store.save = async (scope, tasks) => {
    if (tasks.some(task => task.files.includes('a'))) throw new Error('fixture unavailable')
    await save(scope, tasks)
  }
  const manager = new TaskManager(dir, null, store)
  await manager.setCurrentUser(plan.memberId, plan.enterpriseId)
  assert.deepEqual((await manager.getTask(plan.taskId))?.files, [])
  assert.equal((await new NativePublicationIndex(dir).finalized(plan)).length, 1)
  assert.deepEqual((await (await reload()).getTask(plan.taskId))?.files, ['a'])
})

test('a native verifier only receives bound pending batches and cannot return a mismatched proof', async t => {
  const { dir, plan, live, reload, signal } = await setup(t)
  const index = new NativePublicationIndex(dir)
  await index.prepare(plan, { ...plan, taskId: 'missing', batchId: randomUUID() })
  await live.prepareNativePublication(plan, signal)
  let attempts = 0
  const manager = await reload({ async readTerminal(binding) {
    attempts++
    assert.deepEqual(binding.plan, plan)
    return { planDigest: '0'.repeat(64), outcomes: ['installed', 'conflict', 'installed'] }
  } })
  assert.equal(attempts, 1)
  assert.deepEqual((await manager.getTask(plan.taskId))?.files, [])
  assert.deepEqual(await index.finalized(plan), [])
  const settled = await reload({ async readTerminal(binding) {
    return { planDigest: binding.planDigest, outcomes: ['installed', 'conflict', 'installed'] }
  } })
  assert.deepEqual((await settled.getTask(plan.taskId))?.files, ['a', 'c'])
  assert.deepEqual((await index.recoverable(plan)).map(entry => entry.plan.taskId), ['missing'])
})

test('a verifier result returning after account clear does not seal or apply the receipt', async t => {
  const { dir, plan, live, reload, signal, newManager } = await setup(t)
  await live.prepareNativePublication(plan, signal)
  const entered = deferred(), resume = deferred()
  const manager = newManager({ async readTerminal(binding) {
    entered.resolve()
    await resume.promise
    return { planDigest: binding.planDigest, outcomes: ['installed', 'conflict', 'installed'] }
  } })
  const checking = manager.setCurrentUser(plan.memberId, plan.enterpriseId)
  await entered.promise
  manager.clearCurrentUser()
  resume.resolve()
  await assert.rejects(checking)
  assert.equal(manager.hasCurrentUser(), false)
  assert.deepEqual(await new NativePublicationIndex(dir).finalized(plan), [])
  assert.deepEqual((await (await reload()).getTask(plan.taskId))?.files, [])
})

test('a restart reads a persisted terminal journal and commits only installed outcomes', async t => {
  const { dir, plan, signal, live, reload, binding } = await setup(t)
  const journal = new NativePublicationJournalStore(dir), paths = new ScopePath(dir)
  const file = paths.nativePublicationTerminalFile(plan, plan.batchId)
  const outcomes = ['installed', 'restored', 'not-started']
  await live.addTaskFile(plan.taskId, 'history.txt')
  await live.prepareNativePublication(plan, signal)
  assert.equal(await journal.readTerminal(binding, signal), null)
  await assert.rejects(lstat(dirname(file)), { code: 'ENOENT' })
  await journal.recordTerminal(binding, outcomes)
  const first = await lstat(file, { bigint: true })
  await Promise.all([journal.recordTerminal(binding, outcomes), new NativePublicationJournalStore(dir).recordTerminal(binding, outcomes)])
  await assert.rejects(journal.recordTerminal(binding, ['conflict', 'restored', 'not-started']), /receipt changed/)
  assert.equal((await lstat(file, { bigint: true })).mtimeNs, first.mtimeNs)
  assert.equal((await lstat(file, { bigint: true })).ino, first.ino)
  assert.deepEqual(await new NativePublicationIndex(dir).recoverable(plan), [{ plan }])

  for (let i = 0; i < 2; i++) {
    const task = await (await reload(new NativePublicationJournalStore(dir))).getTask(plan.taskId)
    assert.deepEqual(task?.files, ['history.txt', 'a'])
    assert.deepEqual(task?.conversationFileDeliveries?.[0]?.fileIndexes, [1])
    assert.deepEqual(await new NativePublicationIndex(dir).recoverable(plan), [])
  }
  assert.deepEqual(await journal.readTerminal(binding, signal), { planDigest: binding.planDigest, outcomes })
})

test('incomplete, corrupt or mismatched journal evidence stays pending and is never overwritten', async t => {
  const { dir, plan, live, signal, reload, binding } = await setup(t)
  const journal = new NativePublicationJournalStore(dir), index = new NativePublicationIndex(dir)
  await live.prepareNativePublication(plan, signal)
  const outcomes = ['installed', 'conflict', 'not-started']
  const file = new ScopePath(dir).nativePublicationTerminalFile(plan, plan.batchId)
  await journal.recordTerminal(binding, outcomes)
  const valid = await readFile(file)
  await rename(file, file + '.bak')
  await writeFile(file + '.fixture.tmp', valid)
  assert.equal(await journal.readTerminal(binding, signal), null)
  for (const invalid of [
    '{',
    ' '.repeat(4 * 1024 * 1024 + 1),
    JSON.stringify({ version: 2, proof: { planDigest: binding.planDigest, outcomes } }),
    JSON.stringify({ version: 1, proof: { planDigest: binding.planDigest, outcomes: ['installed'] } }),
    JSON.stringify({ version: 1, proof: { planDigest: '0'.repeat(64), outcomes } }),
  ]) {
    await writeFile(file, invalid)
    await assert.rejects(journal.recordTerminal(binding, outcomes), /native publication journal/i)
    assert.deepEqual((await (await reload(journal)).getTask(plan.taskId))?.files, [])
    assert.deepEqual(await index.recoverable(plan), [{ plan }])
    assert.equal(await readFile(file, 'utf8'), invalid)
  }
  await writeFile(file, valid)
  assert.deepEqual((await (await reload(journal)).getTask(plan.taskId))?.files, ['a'])
})

test('journal selection binds workspace and account, rejects invalid batch paths and respects cancellation', async t => {
  const { dir, plan, signal, binding } = await setup(t)
  const journal = new NativePublicationJournalStore(dir)
  const outcomes = ['installed', 'not-started', 'not-started']
  await journal.recordTerminal(binding, outcomes)
  await assert.rejects(journal.readTerminal(binding, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(journal.readTerminal({ ...binding, plan: { ...plan, batchId: '../other' } }, signal))
  const otherWorkspace = join(dir, 'another-workspace')
  await assert.rejects(journal.readTerminal({ ...binding, workspace: otherWorkspace }, signal), /binding/)
  await assert.rejects(journal.readTerminal({ ...binding, workspace: otherWorkspace,
    planDigest: nativePlanDigest(plan, otherWorkspace) }, signal), /receipt/)
  for (const other of [{ ...plan, enterpriseId: 'other' }, { ...plan, memberId: 'other' }]) {
    assert.equal(await journal.readTerminal({ ...binding, plan: other, planDigest: nativePlanDigest(other, binding.workspace) }, signal), null)
  }
})

test('journal refuses a multiply linked file and a redirected control directory', async t => {
  const { dir, plan, signal, binding } = await setup(t)
  const journal = new NativePublicationJournalStore(dir)
  const outcomes = ['installed', 'not-started', 'not-started']
  const file = new ScopePath(dir).nativePublicationTerminalFile(plan, plan.batchId)
  await journal.recordTerminal(binding, outcomes)
  const original = await readFile(file)
  const alias = join(dir, 'alias.json')
  await link(file, alias)
  await assert.rejects(journal.readTerminal(binding, signal), /unsafe.*record/i)
  await assert.rejects(journal.recordTerminal(binding, outcomes), /unsafe.*record/i)
  await rm(alias)

  const controlDir = dirname(dirname(file)), saved = join(dir, 'saved-control')
  await rename(controlDir, saved)
  await symlink(saved, controlDir, 'junction')
  await assert.rejects(journal.readTerminal(binding, signal), /unsafe.*directory/i)
  await assert.rejects(journal.recordTerminal(binding, outcomes), /unsafe.*directory/i)
  assert.deepEqual(await readFile(file), original)
  const missing = join(dir, 'missing-profile')
  await assert.rejects(new NativePublicationJournalStore(missing).recordTerminal(binding, outcomes), /directory unavailable/)
  await assert.rejects(lstat(missing), { code: 'ENOENT' })
  await mkdir(missing)
  assert.equal(await new NativePublicationJournalStore(missing).readTerminal(binding, signal), null)
})
