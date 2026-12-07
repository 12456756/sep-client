import * as assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { addLogSink, type LogRecord } from '../common/logger'
import { ConnectorStore } from '../data/connector-store'
import { DouyinCredentials } from '../data/douyin-credentials'
import { ScopePath } from '../data/scope-path'
import { validateDouyinArgs, type DouyinRunner } from './douyin-command'
import { DouyinWorkspaceRuntime } from './douyin-workspace'
import { createDouyinAssets } from './douyin-assets'

const a = { enterpriseId: 'one', memberId: 'a' }
const b = { enterpriseId: 'one', memberId: 'b' }
const id = '7449386472185023467'
const lockName = `${'a'.repeat(64)}.lock`
const reply = (data: unknown) => ({ text: JSON.stringify({ ok: true, data }), isError: false })
const fail = (code: string) => ({ text: JSON.stringify({ ok: false, error: { code, message: 'untrusted upstream private path' } }), isError: true })

async function createCliLock(authDirectory: string, name = lockName, content = ''): Promise<void> {
  const dir = join(authDirectory, 'locks')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), content)
}

async function temporary(t: TestContext): Promise<string> {
  const base = process.env.CSEP_TEST_TEMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'csep-douyin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function fixture(t: TestContext, options: { status?: unknown; omitFiles?: boolean; emptyFile?: boolean; unexpectedLock?: boolean; nonEmptyLock?: boolean; failEncryption?: boolean; blockCleanup?: boolean; qrLifetime?: number; denied?: boolean } = {}) {
  const root = await temporary(t)
  const protectedValues = new Map<string, string>()
  const credentials = new DouyinCredentials(root, new ConnectorStore(root, {
    available: () => true,
    encrypt: value => {
      if (options.failEncryption) throw new Error('private encryption diagnostic')
      const handle = `encrypted-${protectedValues.size}`
      protectedValues.set(handle, value)
      return handle
    },
    decrypt: handle => protectedValues.get(handle)!,
  }, 'douyin'))
  let scope = a
  let calls = 0
  let phoneApproved = false
  let deviceUnavailable = false
  let query: DouyinRunner | undefined
  const runner: DouyinRunner = async input => {
    const { args, authDirectory, directory } = input
    if (args.includes('--begin')) {
      if (deviceUnavailable) return fail('AUTH_DEVICE_UNAVAILABLE')
      const path = join(directory, 'qr.png')
      const png = Buffer.alloc(45)
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png)
      png.writeUInt32BE(256, 16); png.writeUInt32BE(256, 20)
      await writeFile(path, png)
      return reply({ status: 'pending', qr_image_path: path, retry_after_seconds: 0.01, expires_at: Date.now() + (options.qrLifetime ?? 10000) })
    }
    if (args.includes('--complete')) {
      calls++
      if (options.denied) return fail('AUTH_DENIED')
      if (!phoneApproved) return reply({ status: 'pending', retry_after_seconds: 0.01 })
      await createCliLock(authDirectory, options.unexpectedLock ? 'unexpected.lock' : lockName, options.nonEmptyLock ? 'private file' : '')
      if (!options.omitFiles) await writeFile(join(authDirectory, 'auth.json'), options.emptyFile ? '' : `private-${scope.memberId}`)
      return reply({ status: 'success' })
    }
    if (args[1] === 'status') {
      if (options.blockCleanup) {
        // Replace the scratch directory after status. It must not be removed as a directory or committed.
        await rm(directory, { recursive: true, force: true })
        await writeFile(directory, 'private scratch state')
      }
      return reply(options.status ?? { logged_in: true })
    }
    return query ? query(input) : reply({ VideoId: id, value: await readFile(join(authDirectory, 'auth.json'), 'utf8') })
  }
  const make = () => new DouyinWorkspaceRuntime({ credentials, binary: 'test', currentScope: () => scope, runner })
  const runtime = make()
  t.after(() => runtime.cancel())
  const wait = async (predicate: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 250; i++) { if (await predicate()) return; await pause(15) }
    assert.fail('timed out waiting for Douyin state')
  }
  const scan = async () => {
    await runtime.connect(scope)
    await wait(async () => Boolean((await runtime.state(scope)).douyinQr))
    return (await runtime.state(scope)).douyinQr!
  }
  const bind = async () => {
    await scan()
    phoneApproved = true
    await wait(async () => (await runtime.state(scope)).status === 'connected')
    phoneApproved = false
  }
  return { root, make, runtime, scan, bind, wait, calls: () => calls, approveOnPhone: () => { phoneApproved = true }, change: (owner: typeof a) => { runtime.cancel(); scope = owner }, unavailable: () => { deviceUnavailable = true }, query: (fn: DouyinRunner) => { query = fn } }
}

test('checks automatically, requires phone approval, and preserves the old binding when reauthorization is canceled', async t => {
  const f = await fixture(t)
  const pending = await f.scan()
  await f.runtime.connect(a)
  await f.wait(async () => f.calls() > 0)
  assert.deepEqual((await f.runtime.state(a)).douyinQr, pending)
  assert.equal(await f.runtime.binding(a), undefined)
  f.approveOnPhone()
  await f.wait(async () => (await f.runtime.state(a)).status === 'connected')
  const old = (await f.runtime.binding(a))!.commands![0]
  await f.scan()
  await f.runtime.disconnect(a)
  assert.equal((await f.runtime.state(a)).status, 'connected')
  assert.equal((await old.execute(['video', 'list'], f.root)).isError, true)
  const envelope = await readFile(join(new ScopePath(f.root).ownerRoot(a), 'connectors', 'douyin.json'), 'utf8')
  assert.ok(!envelope.includes('private-a'))
  f.change(b)
  assert.equal((await f.runtime.state(b)).status, 'disconnected')
  assert.equal(await f.runtime.binding(a), undefined)
  await f.bind()
  const scratch = join(new ScopePath(f.root).ownerRoot(b), 'connectors', 'douyin-scratch')
  await mkdir(scratch)
  await writeFile(join(scratch, 'leftover.json'), 'secret from interrupted CLI')
  const reopened = f.make()
  assert.equal((await reopened.state(b)).status, 'connected')
  await assert.rejects(readFile(join(scratch, 'leftover.json')), { code: 'ENOENT' })
  const currentCommand = (await reopened.binding(b))!.commands![0]
  assert.deepEqual(JSON.parse((await currentCommand.execute(['video', 'list'], f.root)).text), { VideoId: id, value: 'private-b' })
  await f.runtime.disconnect(b)
  assert.equal(await f.runtime.binding(b), undefined)
  f.change(a)
  assert.equal((await f.runtime.state(a)).status, 'connected')
})

test('automatic checking stops at expiry or explicit phone denial without saving a binding', async t => {
  for (const { options, error } of [
    { options: { qrLifetime: 850 }, error: /二维码已过期/ },
    { options: { denied: true }, error: /扫码授权未获同意/ },
  ]) {
    await t.test(String(error), async t => {
      const f = await fixture(t, options)
      await f.scan()
      await f.wait(async () => (await f.runtime.state(a)).status === 'error')
      assert.match((await f.runtime.state(a)).error!, error)
      assert.equal((await f.runtime.state(a)).douyinQr, undefined)
      assert.equal(await f.runtime.binding(a), undefined)
    })
  }
})

test('maps known upstream errors, preserves refresh, and drops results on owner switch', async t => {
  const f = await fixture(t)
  await f.bind()
  const command = (await f.runtime.binding(a))!.commands![0]
  f.query(async ({ authDirectory }) => {
    await writeFile(join(authDirectory, 'auth.json'), 'renewed')
    await createCliLock(authDirectory)
    return reply({ StatusCode: 7 })
  })
  assert.equal((await command.execute(['video', 'list'], f.root)).isError, true)
  f.query(async options => {
    assert.equal(await readFile(join(options.authDirectory, 'auth.json'), 'utf8'), 'renewed')
    await assert.rejects(readFile(join(options.authDirectory, 'locks', lockName)), { code: 'ENOENT' })
    return fail('AUTH_REFRESH_FAILED')
  })
  const renewed = (await f.make().binding(a))!.commands![0]
  const failed = await renewed.execute(['video', 'list'], f.root)
  assert.match(failed.text, /暂时无法续期/)
  assert.doesNotMatch(failed.text, /private path/)
  assert.equal((await f.runtime.state(a)).status, 'connected')
  f.query(async () => { f.change(b); return reply({ secretResult: 'not to publish' }) })
  assert.doesNotMatch((await command.execute(['video', 'list'], f.root)).text, /not to publish/)
  f.unavailable()
  await f.runtime.connect(b)
  await f.wait(async () => (await f.runtime.state(b)).status === 'error')
  assert.match((await f.runtime.state(b)).error!, /设备身份/)
})

test('classifies post-scan failures without logging account data or creating a binding', async t => {
  const cases = [
    { options: { status: { logged_in: false, open_id: 'private identifier' } }, stage: 'status', failure: 'not-logged-in', message: /未检测到已授权登录/ },
    { options: { status: { logged_in: 'true', open_id: 'private identifier' } }, stage: 'status', failure: 'invalid-response', message: /无法核对抖音授权状态/ },
    { options: { omitFiles: true }, stage: 'credential-snapshot', failure: 'operation-failed', message: /无法读取本次授权凭据/ },
    { options: { emptyFile: true }, stage: 'credential-snapshot', failure: 'operation-failed', message: /无法读取本次授权凭据/ },
    { options: { unexpectedLock: true }, stage: 'credential-snapshot', failure: 'operation-failed', message: /无法读取本次授权凭据/ },
    { options: { nonEmptyLock: true }, stage: 'credential-snapshot', failure: 'operation-failed', message: /无法读取本次授权凭据/ },
    { options: { blockCleanup: true }, stage: 'scratch-cleanup', failure: 'operation-failed', message: /无法清理抖音授权临时数据/ },
    { options: { failEncryption: true }, stage: 'credential-write', failure: 'operation-failed', message: /无法将抖音授权保存到系统安全存储/ },
  ] as const
  for (const { options, stage, failure, message } of cases) {
    await t.test(`${stage}: ${Object.keys(options).join(', ')}`, async t => {
      const logs: LogRecord[] = []
      t.after(addLogSink(record => { if (record.scope === 'douyin-workspace') logs.push(record) }))
      const f = await fixture(t, options)
      await f.scan()
      f.approveOnPhone()
      await f.wait(async () => (await f.runtime.state(a)).status === 'error')
      assert.match((await f.runtime.state(a)).error!, message)
      assert.equal(await f.runtime.binding(a), undefined)
      await assert.rejects(readFile(join(new ScopePath(f.root).ownerRoot(a), 'connectors', 'douyin.json')), { code: 'ENOENT' })
      assert.deepEqual(logs.map(({ level, message, fields }) => ({ level, message, fields })), [
        { level: 'warn', message: 'douyin authorization failed', fields: { stage, failure } },
      ])
    })
  }
})

test('only accepts command-specific read arguments without truncating IDs or cursors', () => {
  for (const args of [['video', 'text', '--video-id', id], ['user', 'favorites', '--max-time', '1796460000000001']]) assert.deepEqual(validateDouyinArgs(args), args)
  for (const args of [['auth', 'status'], ['video', 'list', '--data', '@FILE'], ['video', 'list', '--video-id', id], ['video', 'text', '--count', '1'], ['video', 'text', '--video-id', '9223372036854775808'], ['video', 'publish'], ['video', 'list', '--count', '31'], ['video', 'list', '--output', 'file'], ['video', 'list', '--min-time', '3', '--max-time', '2']]) assert.throws(() => validateDouyinArgs(args))
})

test('uses the official URL and refuses a corrupted distribution before materializing an executable', async t => {
  const root = await temporary(t)
  const asset = createDouyinAssets(root, async (input, init) => {
    assert.equal(String(input), 'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-1.0.12-windows-amd64.zip')
    assert.equal(init?.redirect, 'error')
    return new Response(new Uint8Array(10067051))
  }, 'win32', 'x64')!
  await assert.rejects(asset.dependency.ensure(new AbortController().signal, () => {}), /checksum/)
  await assert.rejects(readFile(asset.binary), { code: 'ENOENT' })
  assert.equal(createDouyinAssets(root, fetch, 'darwin', 'arm64'), undefined)
})
