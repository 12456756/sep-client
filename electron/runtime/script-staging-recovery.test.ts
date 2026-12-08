import { strict as assert } from 'node:assert'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ScriptStageRecoveryTarget, VerifyScriptStageStop } from '../data/script-staging-store'
import { runStagedScript } from './staged-script-runtime'
import { TaskManager } from './task-manager'

const done = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } as const
const owner = { member: 'member', enterprise: 'enterprise' }
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' })
const noCollect = async () => assert.fail('interrupted stage must not publish')
// In-memory stand-in for a verified native terminal receipt. The JSON alone is not trusted.
const proof = ({ id, ownershipDigest }: ScriptStageRecoveryTarget) => ({ id, ownershipDigest })

async function fixture(t: TestContext) {
  const tmp = await realpath(tmpdir())
  const home = await mkdtemp(join(tmp, 'csep-script-recovery-'))
  t.after(async () => {
    assert.equal(await realpath(home), home)
    assert.equal(dirname(home), tmp)
    await rm(home, { recursive: true })
  })
  const confirmed = new Map<string, string>()
  const verify: VerifyScriptStageStop = async ({ id, ownershipDigest }, evidence) => {
    return confirmed.get(id) === ownershipDigest && JSON.stringify(evidence) === JSON.stringify({ id, ownershipDigest })
  }
  const create = (verifier?: VerifyScriptStageStop) => new TaskManager(home, null, undefined, undefined, undefined,
    undefined, undefined, undefined, verifier)
  const activate = (manager: TaskManager, member = owner.member, enterprise = owner.enterprise) => manager.setCurrentUser(member, enterprise)
  const live = create(verify)
  await activate(live)
  async function interrupted() {
    const recovery = await live.allocateScriptStaging()
    let target: ScriptStageRecoveryTarget | undefined
    const failure = new Error('host disconnected')
    await assert.rejects(runStagedScript({ root: recovery.root, recovery, async launch({ outputs }, _signal, recorded) {
      assert.ok(recorded)
      target = recorded
      const record = JSON.parse(await readFile(join(dirname(recorded.terminalFile), `${recorded.id}.json`), 'utf8'))
      assert.equal(record.version, 1)
      assert.notEqual(dirname(recorded.terminalFile), dirname(recovery.root))
      await writeFile(join(outputs, 'result.bin'), 'unpublished')
      throw failure
    }, collect: noCollect }), error => error === failure)
    assert.ok(target)
    return { target, root: recovery.root }
  }
  async function attest(target: ScriptStageRecoveryTarget) {
    confirmed.set(target.id, target.ownershipDigest)
    await writeFile(target.terminalFile, JSON.stringify(proof(target)))
  }
  return { home, create, activate, verify, live, interrupted, attest }
}

test('account startup removes only an attested stage and does not replay an existing publication', async t => {
  const { home, live, create, activate, verify, interrupted, attest } = await fixture(t)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'published.bin'), 'published')
  await live.createTask('test', 'test', workspace, 'employee', 'task')
  await live.addTaskFile('task', 'published.bin')
  const { root, target } = await interrupted()
  await attest(target)
  const next = create(verify)
  await activate(next)
  await missing(root)
  await missing(target.terminalFile)
  await activate(next)
  assert.equal(await readFile(join(workspace, 'published.bin'), 'utf8'), 'published')
  assert.deepEqual((await next.getTask('task'))?.files, ['published.bin'])
})

test('scope and verifier are required even when a terminal receipt exists', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const { root, target } = await interrupted()
  await attest(target)
  const without = create()
  await activate(without)
  await assert.rejects(without.allocateScriptStaging(), /backend unavailable/u)
  await activate(create(verify), 'Member')
  await activate(create(verify), owner.member, 'Enterprise')
  assert.ok((await lstat(root)).isDirectory())
})

test('missing, corrupt and unverified receipts and a substituted root remain untouched', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const noEvidence = await interrupted()
  const corrupt = await interrupted()
  const unverified = await interrupted()
  const changed = await interrupted()
  await writeFile(corrupt.target.terminalFile, '{')
  await writeFile(unverified.target.terminalFile, JSON.stringify(proof(unverified.target)))
  await attest(changed.target)
  await rename(changed.root, `${changed.root}-former`)
  await mkdir(changed.root)
  await writeFile(join(changed.root, 'keep'), 'replacement')
  await activate(create(verify))
  for (const item of [noEvidence, corrupt, unverified, changed]) assert.ok((await lstat(item.root)).isDirectory())
  assert.equal(await readFile(join(changed.root, 'keep'), 'utf8'), 'replacement')
})

test('an unavailable receipt verifier leaves recovery pending without blocking task loading', async t => {
  const { home, live, create, activate, verify, interrupted, attest } = await fixture(t)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'published.bin'), 'published')
  await live.createTask('test', 'test', workspace, 'employee', 'task')
  await live.addTaskFile('task', 'published.bin')
  const { root, target } = await interrupted()
  await attest(target)
  const ownership = join(dirname(target.terminalFile), `${target.id}.json`)
  const originalOwner = await readFile(ownership)
  const originalReceipt = await readFile(target.terminalFile)

  let attempts = 0
  const unavailable = create(async () => {
    attempts += 1
    throw new Error('Trusted receipt verifier unavailable.')
  })
  await activate(unavailable)
  assert.equal(attempts, 1)
  assert.ok((await lstat(root)).isDirectory())
  assert.deepEqual(await readFile(ownership), originalOwner)
  assert.deepEqual(await readFile(target.terminalFile), originalReceipt)
  assert.deepEqual((await unavailable.getTask('task'))?.files, ['published.bin'])

  const restored = create(verify)
  await activate(restored)
  await missing(root)
  await missing(ownership)
  await missing(target.terminalFile)
  assert.equal(await readFile(join(workspace, 'published.bin'), 'utf8'), 'published')
  assert.deepEqual((await restored.getTask('task'))?.files, ['published.bin'])
})

test('account invalidation during async verification stops deletion', async t => {
  const { create, activate, verify, interrupted, attest } = await fixture(t)
  const { root, target } = await interrupted()
  await attest(target)
  let acknowledged = false
  const verifier: VerifyScriptStageStop = async (binding, value) => {
    acknowledged = await verify(binding, value)
    next.clearCurrentUser()
    return acknowledged
  }
  const next = create(verifier)
  await assert.rejects(activate(next), /scope changed during recovery/u)
  assert.equal(acknowledged, true)
  assert.ok((await lstat(root)).isDirectory())
})

test('a normal run forgets its record only after collection and stage cleanup', async t => {
  const { live } = await fixture(t)
  const recovery = await live.allocateScriptStaging()
  let record: string | undefined
  const result = await runStagedScript({ root: recovery.root, recovery, async launch(_layout, _signal, target) {
    assert.ok(target)
    record = join(dirname(target.terminalFile), `${target.id}.json`)
    assert.ok((await lstat(record)).isFile())
    return { state: 'reaped', execution: done }
  }, async collect() {
    assert.ok(record)
    assert.ok((await lstat(record)).isFile())
    return 'committed'
  } })
  assert.equal(result.output, 'committed')
  assert.ok(record)
  await missing(record)
  await missing(recovery.root)
})

test('a lease from a previous account cannot start an interpreter', async t => {
  const { live } = await fixture(t)
  const recovery = await live.allocateScriptStaging()
  live.clearCurrentUser()
  await assert.rejects(runStagedScript({ root: recovery.root, recovery, launch: noCollect, collect: noCollect }))
  await missing(recovery.root)
})

test('active-only staging cleans success and confirmed cancellation without a restart verifier', async t => {
  const { create, activate } = await fixture(t)
  const manager = create()
  await activate(manager)
  const first = await manager.allocateActiveScriptStaging()
  const second = await manager.allocateActiveScriptStaging()
  assert.notEqual(first.root, second.root)
  assert.equal(dirname(first.root), dirname(second.root))
  await mkdir(second.root)
  const sentinel = join(second.root, 'keep')
  await writeFile(sentinel, 'other run')
  const data = Buffer.from([255, 0, 1])
  assert.deepEqual(await runStagedScript({ ...first, async launch({ outputs }, _signal, binding) {
    assert.equal(binding, undefined)
    await writeFile(join(outputs, 'result.bin'), data)
    return { state: 'reaped', execution: done }
  }, collect: ({ outputs }) => readFile(join(outputs, 'result.bin')) }), { execution: done, output: data })
  await missing(first.root)
  assert.equal(await readFile(sentinel, 'utf8'), 'other run')

  const cancelled = { ...done, status: 'cancelled', exitCode: 122 } as const
  const third = await manager.allocateActiveScriptStaging()
  assert.deepEqual(await runStagedScript({ ...third, async launch({ outputs }, _signal, binding) {
    assert.equal(binding, undefined)
    await writeFile(join(outputs, 'partial.bin'), data)
    return { state: 'reaped', execution: cancelled }
  }, collect: noCollect }), { execution: cancelled, output: undefined })
  await missing(third.root)
  assert.deepEqual(await readdir(dirname(dirname(first.root))), ['active'])
})

test('active-only staging is retained after unconfirmed teardown and is not scanned on restart', async t => {
  const { create, activate, verify } = await fixture(t)
  const manager = create()
  await activate(manager)
  const staging = await manager.allocateActiveScriptStaging()
  const failure = new Error('teardown could not be confirmed')
  await assert.rejects(runStagedScript({ ...staging, async launch({ outputs }) {
    await writeFile(join(outputs, 'partial.bin'), 'unpublished')
    return { state: 'reap-unknown', error: failure }
  }, collect: noCollect }), error => error === failure)
  await activate(create(verify))
  assert.equal(await readFile(join(staging.root, 'execution-copy', 'outputs', 'partial.bin'), 'utf8'), 'unpublished')
  assert.deepEqual(await readdir(dirname(dirname(staging.root))), ['active'])
})

test('active-only staging rejects previous-account launches and collection after an account switch', async t => {
  const { create, activate } = await fixture(t)
  const manager = create()
  await activate(manager)
  const stale = await manager.allocateActiveScriptStaging()
  await activate(manager, 'other-member')
  const current = await manager.allocateActiveScriptStaging()
  assert.notEqual(dirname(current.root), dirname(stale.root))
  await assert.rejects(runStagedScript({ ...stale, launch: noCollect, collect: noCollect }), { name: 'TaskScopeError' })
  await missing(stale.root)
  await assert.rejects(runStagedScript({ ...current, async launch() {
    await activate(manager)
    return { state: 'reaped', execution: done }
  }, collect: noCollect }), { name: 'TaskScopeError' })
  await missing(current.root)
})
