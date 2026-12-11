import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectorStore, type ConnectorEncryption } from '../data/connector-store'
import { ConnectorProcessDirectories } from '../data/connector-process-directories'
import { createConnectorRegistry } from '../bootstrap/create-connectors'

const binary = process.env.CSEP_TEST_DATABASE_BINARY

test('database connector downloads once and manages SQLite reads and writes', { skip: !binary }, async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'csep-database-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = { enterpriseId: 'enterprise', memberId: 'member' }
  let current = scope
  let downloads = 0
  const source = Uint8Array.from(await readFile(binary!))
  const encryption: ConnectorEncryption = { available: () => true, encrypt: value => Buffer.from(value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString() }
  const registry = createConnectorRegistry({ userDataDir: root, resourcesPath: root, encryption, packaged: false,
    currentScope: () => current, open: async () => {}, request: async url => {
      assert.ok(String(url).startsWith('https://github.com/FreePeak/db-mcp-server/releases/download/'))
      downloads += 1
      return new Response(source)
    } })
  t.after(() => registry.cancel())
  const path = join(root, 'ledger.sqlite')
  const sqlite = new DatabaseSync(path)
  sqlite.exec('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (42);')
  sqlite.close()
  const provider = await registry.provider('database')
  assert.equal(downloads, 0)
  const connect = async (readOnly: boolean) => {
    await provider.connect(scope, { type: 'sqlite', databasePath: path, readOnly })
    for (let attempt = 0; attempt < 200; attempt++) {
      const state = await provider.state(scope)
      if (state.error) assert.fail(state.error)
      if (state.status === 'connected') { assert.equal(state.readOnly, readOnly); return }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('Database connection timed out')
  }
  await connect(true)
  assert.equal((await provider.state(scope)).status, 'connected')
  let command = (await registry.bindingFor('database', scope))!.commands![0]!
  assert.match((await command.execute(['query', 'SELECT amount FROM ledger'], root)).text, /42/)
  assert.match((await command.execute(['schema', ''], root)).text, /ledger/)
  assert.match((await command.execute(['describe', 'ledger'], root)).text, /Table ledger/)
  assert.equal((await command.execute(['query', 'DELETE FROM ledger'], root)).isError, true)
  assert.equal(command.evaluateCommand?.(['execute', 'DELETE FROM ledger']), undefined)
  await assert.rejects(command.execute(['execute', 'DELETE FROM ledger'], root), /只读/)
  await connect(false)
  await assert.rejects(command.execute(['query', 'SELECT 1'], root), /变化/)
  command = (await registry.bindingFor('database', scope))!.commands![0]!
  assert.equal(command.evaluateCommand?.(['execute', 'INSERT INTO ledger VALUES (12)'])?.kind, 'approval')
  assert.equal((await command.execute(['execute', 'INSERT INTO ledger VALUES (12)'], root)).isError, false)
  assert.equal((await command.execute(['query', 'DELETE FROM ledger'], root)).isError, true)
  assert.match((await command.execute(['query', 'SELECT sum(amount) AS total FROM ledger'], root)).text, /54/)
  current = { enterpriseId: 'enterprise', memberId: 'other' }
  await assert.rejects(command.execute(['query', 'SELECT 1'], root), /Connector account changed/)
  current = scope
  await provider.disconnect(scope)
  assert.equal(await registry.bindingFor('database', scope), undefined)
  assert.equal(downloads, 1)
})

test('database connection rejects missing SQLite files before saving credentials', async t => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'csep-database-state-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = { enterpriseId: 'enterprise', memberId: 'member' }
  const store = new ConnectorStore(root, { available: () => true, encrypt: value => value, decrypt: value => value }, 'database')
  const runtime = new (await import('./database-workspace')).DatabaseWorkspaceRuntime(store,
    new ConnectorProcessDirectories(root, 'database'), () => scope, process.execPath)
  await assert.rejects(runtime.connect(scope, { type: 'sqlite', databasePath: join(root, 'missing.sqlite'), readOnly: true }), /SQLite 数据库文件/)
  assert.equal((await runtime.state(scope)).status, 'disconnected')
})
