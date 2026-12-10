import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import { ToolApprovals } from '../../electron/runtime/run-approvals'
import { openPythonExport, pythonExportSessionKey } from '../../electron/data/python-export-store'
import { pythonDirectory, pythonFileIdentity, PythonFileError } from '../../electron/data/python-file-tree'
import { bundledPythonExecutable, runPython } from '../../electron/runtime/python-runtime'

// Proof of the single-file contract, not a production IPC route. Only host-selected
// files immediately under two private fixture directories can be published here.
test('isolated Python output and single-call host publication', async t => {
  const work = process.env.CSEP_POC_WORK
  const executable = bundledPythonExecutable()
  assert.ok(work && executable, 'CSEP_POC_WORK and the bundled WASI Python runtime are required')
  const root = await mkdtemp(join(await realpath(work), 'writeback-'))
  const workspace = join(root, 'workspace'), outside = join(root, 'outside'), stateDir = join(root, 'state')
  await Promise.all([workspace, outside, stateDir].map(p => mkdir(p)))
  const parents = new Map(await Promise.all([workspace, outside].map(async p => [p, pythonFileIdentity(await pythonDirectory(p))] as const)))
  const old = Buffer.from([0, 15, 255]), next = Buffer.from([255, 15, 0, 0])
  const guestName = 'edited.bin'
  let counter = 0
  const denied = () => new PythonFileError('PATH_DENIED', 'Target is not approved for this call')
  async function publish(guest: string, mode: 'workspace' | 'full' | 'read-only', target: string, ask: (path: string) => Promise<boolean>) {
    const parent = dirname(target), external = parent !== workspace
    async function validateDirectory(p: string) {
      if (p !== parent || !parents.has(p) || pythonFileIdentity(await pythonDirectory(p)) !== parents.get(p)) throw denied()
    }
    const validateFile = (p: string) => { if (p !== target) throw denied() }
    await validateDirectory(parent)
    const snapshot = async () => {
      try {
        const s = await lstat(target, { bigint: true })
        if (!s.isFile() || s.nlink !== 1n || s.ino === 0n) throw denied()
        return `${pythonFileIdentity(s)}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null }
    }
    const before = await snapshot()
    if ((mode === 'read-only' || (mode === 'workspace' && external)) && !await ask(target)) throw denied()
    await validateDirectory(parent)
    if (await snapshot() !== before) throw denied()
    const store = await openPythonExport({ workspace, stateDir, target, single: { guestName, external },
      callId: pythonExportSessionKey(root, String(++counter)), validateDirectory, validateFile,
      requireExisting: before !== null, canReplaceExisting: () => before !== null,
      approveReplacement: async (_path, _stage, _previous, hash) => {
        if (await snapshot() !== before || hash !== createHash('sha256').update(next).digest('hex')) throw denied()
      },
    })
    return store.collect(guest)
  }
  let visited = false
  const source = join(workspace, 'input.bin')
  await writeFile(source, old, { flag: 'wx' })
  const execution = await runPython(executable, `from pathlib import Path
p = Path('inputs/input.bin')
p.write_bytes(p.read_bytes()[::-1] + bytes([0]))
Path('outputs/edited.bin').write_bytes(p.read_bytes())`, undefined, {
    inputs: new Map([['input.bin', await readFile(source)]]),
    visitOutputs: async guest => {
      visited = true
      assert.deepEqual(await readFile(join(guest, guestName)), next)
      assert.deepEqual(await readFile(source), old, 'guest edited only its copy')
      const never = async () => assert.fail('unexpected approval')
      for (const [title, folder, mode, answer, existing] of [
        ['workspace replaces internal file', workspace, 'workspace', null, true],
        ['workspace rejects external replacement', outside, 'workspace', false, true],
        ['workspace rejects external creation', outside, 'workspace', false, false],
        ['workspace approves one external replacement', outside, 'workspace', true, true],
        ['workspace approves one external creation', outside, 'workspace', true, false],
        ['full replaces external file without asking', outside, 'full', null, true],
        ['full creates external file without asking', outside, 'full', null, false],
        ['read-only rejects internal replacement', workspace, 'read-only', false, true],
      ] as const) await t.test(title, async () => {
        const target = join(folder, title + '.bin')
        if (existing) await writeFile(target, old, { flag: 'wx' })
        let calls = 0
        const run = () => publish(guest, mode, target, answer === null ? never : async path => { calls++; assert.equal(path, target); return answer })
        if (answer === false) {
          await assert.rejects(run, { code: 'PATH_DENIED' })
          if (existing) assert.deepEqual(await readFile(target), old)
          else await assert.rejects(lstat(target), { code: 'ENOENT' })
        } else {
          const result = await run()
          assert.equal(result.status, 'saved', JSON.stringify(result)); assert.deepEqual(await readFile(target), next)
        }
        assert.equal(calls, answer === null ? 0 : 1)
      })
      await t.test('one queue approval cannot be replayed for the next publication', async () => {
        const target = join(outside, 'twice.bin')
        const requests: string[] = []
        let replayAccepted: boolean | undefined, pendingAfterReplay: number | undefined
        const queue = new ToolApprovals({ onRequest: request => {
          requests.push(request.requestId)
          if (requests.length === 2) {
            replayAccepted = queue.respond({ requestId: requests[0]!, approved: true })
            pendingAfterReplay = queue.size
          }
          assert.ok(queue.respond({ requestId: request.requestId, approved: requests.length === 1 }))
        } })
        const ask = (path: string) => queue.request({ toolName: 'file_edit_once', input: { path }, taskId: 'fixture', subscriptionId: 'test', runId: 'two-calls' })
        assert.equal((await publish(guest, 'workspace', target, ask)).status, 'saved')
        await assert.rejects(() => publish(guest, 'workspace', target, ask), { code: 'PATH_DENIED' })
        assert.equal(replayAccepted, false); assert.equal(pendingAfterReplay, 1)
        assert.equal(new Set(requests).size, 2); assert.equal(queue.size, 0); assert.deepEqual(await readFile(target), next)
      })
      for (const outcome of ['reject', 'cancel', 'timeout', 'delivery-failed'] as const) await t.test(`queue ${outcome} leaves external bytes unchanged`, async () => {
        const target = join(outside, `queue-${outcome}.bin`)
        await writeFile(target, old, { flag: 'wx' })
        let delivered!: (r: ToolAuthorizationRequest) => void
        const pending = new Promise<ToolAuthorizationRequest>(resolve => { delivered = resolve })
        const reasons: string[] = []
        const queue = new ToolApprovals({ timeoutMs: outcome === 'timeout' ? 100 : 3000,
          onRequest: request => { delivered(request); if (outcome === 'delivery-failed') throw new Error('synthetic delivery error') },
          onResolved: (_request, _approved, reason) => reasons.push(reason),
        })
        const rejected = assert.rejects(() => publish(guest, 'workspace', target, path => queue.request({
          taskId: 'fixture', runId: 'active', subscriptionId: 'test', toolName: 'file_edit_once', input: { path },
        })), { code: 'PATH_DENIED' })
        try {
          const request = await pending
          assert.deepEqual(request.input, { path: target })
          assert.deepEqual(await readFile(target), old)
          if (outcome === 'reject') assert.ok(queue.respond({ requestId: request.requestId, approved: false }))
          if (outcome === 'cancel') queue.denyRun(request.runId)
          await rejected
          assert.equal(queue.size, 0)
          assert.equal(queue.getPending(request.requestId), undefined)
          assert.deepEqual(reasons, [{ reject: 'user_response', cancel: 'run_cancelled', timeout: 'timeout', 'delivery-failed': 'request_delivery_failed' }[outcome]])
          assert.deepEqual(await readFile(target), old)
        } finally { queue.denyAll() }
      })
      await t.test('target changed during approval is not overwritten', async () => {
        const target = join(outside, 'concurrent.bin')
        await writeFile(target, old)
        await assert.rejects(() => publish(guest, 'workspace', target, async () => { await writeFile(target, 'changed'); return true }), { code: 'PATH_DENIED' })
        assert.equal(await readFile(target, 'utf8'), 'changed')
      })
      await t.test('ambiguous targets are refused before publication', async () => {
        const original = join(outside, 'original.bin'), alias = join(workspace, 'alias.bin'), folder = join(workspace, 'linked')
        await writeFile(original, old); await link(original, alias); await symlink(outside, folder, 'junction')
        for (const path of [alias, join(folder, 'original.bin')]) await assert.rejects(() => publish(guest, 'workspace', path, never), { code: 'PATH_DENIED' })
        assert.deepEqual(await readFile(original), old)
      })
      await t.test('existing export store still rejects replacing a file above 128 KiB', async () => {
        const target = join(workspace, 'large.bin'), previous = Buffer.alloc(128 * 1024 + 1, 7)
        await writeFile(target, previous)
        await assert.rejects(() => publish(guest, 'workspace', target, never), { code: 'OUTPUT_CONFLICT' })
        assert.deepEqual(await readFile(target), previous)
      })
    },
  })
  assert.equal(execution.exitCode, 0, execution.stderr); assert.ok(visited)
})
