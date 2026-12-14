import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { cadgenUvArgs, cadgenVersion, prepareCadgenEnvironment } from './cadgen-environment'
import type { PythonResult } from './python-runtime'

const finished: PythonResult = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }

test('CAD reuses the offline environment and downloads only after a cache miss', async () => {
  for (const cached of [true, false]) {
    const calls: string[][] = []
    await prepareCadgenEnvironment(process.execPath, new AbortController().signal, async (_uvx, args) => {
      calls.push(args)
      if (args.includes('--offline') && !cached) return { ...finished, exitCode: 1 }
      return finished
    })
    assert.equal(calls.length, cached ? 1 : 2)
    assert.deepEqual(calls[0]?.slice(0, cadgenUvArgs.length), cadgenUvArgs)
    if (!cached) {
      assert.deepEqual(calls[1], calls[0]?.filter(arg => arg !== '--offline'))
      assert.ok(calls[1]?.includes(`cadgen==${cadgenVersion}`))
    }
  }
})

test('CAD stops environment preparation on cancellation and keeps dependency output out of the user error', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(prepareCadgenEnvironment(process.execPath, controller.signal, async () => {
    calls++
    controller.abort()
    return { ...finished, status: 'cancelled', exitCode: null }
  }), { name: 'AbortError' })
  assert.equal(calls, 1)

  await assert.rejects(
    prepareCadgenEnvironment(process.execPath, new AbortController().signal, async () =>
      ({ ...finished, exitCode: 1, stderr: 'private dependency output' })),
    { message: /^无法准备 CAD 环境[^\n]+后重试。$/ },
  )
})
