import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { cadgenEnvironment, cadgenUvArgs, prepareCadgenEnvironment } from './cadgen-environment'
import type { PythonResult } from './python-runtime'

const finished: PythonResult = { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false }

test('CAD prepares the server component offline and rejects incomplete dependencies without upstream fallback', async () => {
  for (const cached of [true, false]) {
    const calls: string[][] = []
    const preparation = prepareCadgenEnvironment(process.execPath, new AbortController().signal, async (_uvx, args, options) => {
      calls.push(args)
      assert.equal(options.env.UV_NO_INDEX, '1')
      assert.equal(options.env.UV_PYTHON_DOWNLOADS, 'never')
      if (args.includes('--offline') && !cached) return { ...finished, exitCode: 1 }
      return finished
    })
    if (cached) await preparation
    else await assert.rejects(preparation, /组件中的 Python 或建模依赖未准备完成/)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]?.slice(0, cadgenUvArgs.length), cadgenUvArgs)
    assert.equal(cadgenEnvironment(process.execPath).UV_OFFLINE, '1')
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
    { message: /^CAD 组件中的 Python 或建模依赖未准备完成[^\n]+组件。$/ },
  )
})
