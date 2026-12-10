import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { withSuccessfulScriptOutput, type ScriptExecutionResult } from './script-execution'

const finished: ScriptExecutionResult = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }

test('only successful completion may enter script output collection', async () => {
  for (const [status, exitCode] of [['cancelled', 0], ['timed-out', 0], ['finished', 23], ['finished', null]] as const) {
    assert.equal(await withSuccessfulScriptOutput({ ...finished, status, exitCode }, undefined, async () => assert.fail('collected failed output')), undefined)
  }
  await assert.rejects(withSuccessfulScriptOutput(finished, AbortSignal.abort(), async () => assert.fail('collected cancelled output')), { name: 'AbortError' })
})

test('script output collection preserves the publication receipt if cancellation arrives after commit', async () => {
  const controller = new AbortController()
  const receipt = { saved: ['first.bin'], pending: ['second.bin'] }
  assert.equal(await withSuccessfulScriptOutput(finished, controller.signal, async () => {
    controller.abort()
    return receipt
  }), receipt)
})
