import { strict as assert } from 'node:assert'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setLogSink } from '../common/logger'
import type { ScriptExecutionResult } from './script-execution'
import { runStagedScript, type StagedScriptLaunch } from './staged-script-runtime'

const finished: ScriptExecutionResult = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }
const notExpected = async () => assert.fail('unexpected execution or output collection')
const reaped = (execution = finished): StagedScriptLaunch => ({ state: 'reaped', execution })
const removed = (root: string) => assert.rejects(lstat(root), { code: 'ENOENT' })

async function fixture(t: TestContext) {
  const tmp = await realpath(tmpdir())
  const home = await mkdtemp(join(tmp, 'csep-staged-script-test-'))
  t.after(async () => {
    assert.equal(await realpath(home), home)
    assert.equal(dirname(home), tmp)
    await rm(home, { recursive: true, force: true })
  })
  const root = join(home, 'run'), source = join(home, 'source')
  await mkdir(source)
  return { root, source }
}

test('stage preserves bytes and returns the collect receipt after cancellation during publication', async t => {
  const { root, source } = await fixture(t)
  const original = join(source, 'data.bin'), bytes = Buffer.from([255, 0, 1])
  await writeFile(original, bytes)
  await mkdir(join(source, 'empty'))
  const controller = new AbortController()
  const receipt = await runStagedScript({ root, signal: controller.signal,
    inputs: new Map([['single.bin', bytes]]), inputDirectories: new Map([['bundle', { path: source, authorize: () => true }]]),
    async launch({ inputs, outputs }, signal) {
      assert.equal(signal, controller.signal)
      assert.deepEqual(await readFile(join(inputs, 'single.bin')), bytes)
      const copy = join(inputs, 'bundle', 'data.bin')
      assert.deepEqual(await readFile(copy), bytes)
      assert.equal(await realpath(join(inputs, 'bundle', 'empty')), join(inputs, 'bundle', 'empty'))
      await writeFile(copy, 'modified copy')
      await writeFile(join(outputs, 'result.bin'), bytes)
      return reaped()
    },
    async collect({ outputs }) {
      const result = await readFile(join(outputs, 'result.bin'))
      // Model a cancellation after the publisher has committed the file, before it returns the receipt.
      controller.abort()
      return result
    },
  })
  assert.deepEqual(receipt, { execution: finished, output: bytes })
  assert.deepEqual(await readFile(original), bytes)
  await removed(root)
})

test('a denied directory child and colliding input names never reach the backend', async t => {
  const { root, source } = await fixture(t)
  const denied = { code: 'PATH_DENIED' }
  const access = { path: source, authorize: (path: string) => path === source }
  const base = { root, launch: notExpected, collect: notExpected }
  await assert.rejects(runStagedScript({ ...base, inputs: new Map([['Bundle', Buffer.alloc(0)]]),
    inputDirectories: new Map([['bundle', access]]) }), denied)
  await writeFile(join(source, 'excluded.bin'), 'excluded')
  await assert.rejects(runStagedScript({ ...base, inputDirectories: new Map([['bundle', access]]) }), denied)
  await removed(root)
})

test('reaped unsuccessful exits, timeouts and cancellation are cleaned but never collected', async t => {
  const outcomes: ScriptExecutionResult[] = [{ ...finished, exitCode: 23 },
    { ...finished, status: 'timed-out', exitCode: 124 }, { ...finished, status: 'cancelled', exitCode: 122 }]
  for (const outcome of outcomes) {
    const { root } = await fixture(t)
    assert.deepEqual(await runStagedScript({ root, launch: async () => reaped(outcome), collect: notExpected }),
      { execution: outcome, output: undefined })
    await removed(root)
  }
})

test('confirmed not-started preserves the launch error and cleans the owned stage', async t => {
  const { root } = await fixture(t)
  const failure = new Error('could not launch')
  await assert.rejects(runStagedScript({ root, launch: async () => ({ state: 'not-started', error: failure }),
    collect: notExpected }), error => error === failure)
  await removed(root)
})

test('an explicit unknown reap or an unclassified launcher error retains the stage without collecting', async t => {
  for (const explicit of [true, false]) {
    const { root } = await fixture(t)
    const failure = new Error('no teardown acknowledgement')
    await assert.rejects(runStagedScript({ root, async launch({ outputs }) {
      await writeFile(join(outputs, 'untrusted.bin'), 'partial')
      if (explicit) return { state: 'reap-unknown', error: failure }
      throw failure
    }, collect: notExpected }), error => error === failure)
    assert.equal(await readFile(join(root, 'execution-copy', 'outputs', 'untrusted.bin'), 'utf8'), 'partial')
  }
})

test('abort before launch or during teardown prevents collection', async t => {
  const before = await fixture(t)
  await assert.rejects(runStagedScript({ root: before.root, signal: AbortSignal.abort(), launch: notExpected,
    collect: notExpected }), { name: 'AbortError' })
  await removed(before.root)
  const { root } = await fixture(t)
  const controller = new AbortController()
  await assert.rejects(runStagedScript({ root, signal: controller.signal, async launch() {
    controller.abort()
    return reaped()
  }, collect: notExpected }), { name: 'AbortError' })
  await removed(root)
})

test('a substituted output directory is not collected even after a successful exit', async t => {
  const { root } = await fixture(t)
  await assert.rejects(runStagedScript({ root, async launch({ work, outputs }) {
    await rename(outputs, join(work, 'old-outputs'))
    await mkdir(outputs)
    return reaped()
  }, collect: notExpected }), { code: 'PATH_DENIED' })
  await removed(root)
})

test('an existing directory is not adopted or cleaned', async t => {
  const { root } = await fixture(t)
  await mkdir(root)
  await writeFile(join(root, 'original'), 'keep')
  await assert.rejects(runStagedScript({ root, launch: notExpected, collect: notExpected }), { code: 'EEXIST' })
  assert.equal(await readFile(join(root, 'original'), 'utf8'), 'keep')
})

test('a substituted stage is neither collected nor cleaned', async t => {
  const { root } = await fixture(t)
  await assert.rejects(runStagedScript({ root, async launch() {
    await substitute(root)
    return reaped()
  }, collect: notExpected }), { code: 'PATH_DENIED' })
  assert.equal(await readFile(join(root, 'original'), 'utf8'), 'keep')
  assert.equal(await realpath(join(`${root}-former`, 'execution-copy')), join(`${root}-former`, 'execution-copy'))
})

test('cleanup and diagnostic failures do not replace an already committed receipt', async t => {
  const { root } = await fixture(t)
  const output = { committed: true }
  let warned = false
  t.after(setLogSink(() => {
    warned = true
    throw new Error('diagnostic sink failed')
  }))
  assert.deepEqual(await runStagedScript({ root, launch: async () => reaped(), async collect() {
    await substitute(root)
    return output
  } }), { execution: finished, output })
  assert.equal(warned, true)
  assert.equal(await readFile(join(root, 'original'), 'utf8'), 'keep')
})

async function substitute(root: string) {
  await rename(root, `${root}-former`)
  await mkdir(root)
  await writeFile(join(root, 'original'), 'keep')
}
