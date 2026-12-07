import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import { it } from 'node:test'
import * as ts from 'typescript'
import * as contracts from '../../src/shared/document-preview'
import { resultFileRequestSchema } from '../../src/shared/result-files'
import { INVOKE_CHANNELS } from './channels'
import type { Route } from './router'

function previewRoute(channel: Route['channel'] = INVOKE_CHANNELS.ARRANGE_PREVIEW_DOCUMENT): Route {
  const source = readFileSync(new URL('./routes/document-preview.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} as { documentPreviewRoutes: Route[] } }
  const dependencies: Record<string, unknown> = {
    electron: { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: 'C:\\downloads\\article.doc' }) } },
    '../../errors/app-error': { AppError: Error },
    '../../../src/shared/document-preview': contracts,
    '../channels': { INVOKE_CHANNELS },
    '../router': { route: (channel: string, schema: Route['schema'], handle: Route['handle'], options: object) => ({ channel, schema, handle, ...options }) },
  }
  compileFunction(compiled, ['require', 'exports', 'module'])((name: string) => {
    assert.ok(Object.hasOwn(dependencies, name), name)
    return dependencies[name]
  }, module.exports, module)
  assert.equal(module.exports.documentPreviewRoutes.length, 3)
  const found = module.exports.documentPreviewRoutes.find(entry => entry.channel === channel)
  assert.ok(found)
  return found
}

it('document preview IPC accepts delivery identities and delegates without filesystem paths', async () => {
  const route = previewRoute()
  assert.equal(route.channel, INVOKE_CHANNELS.ARRANGE_PREVIEW_DOCUMENT)
  const input = { taskId: 'task-a', nodeId: 'node-a', deliverableId: 'report' }
  assert.deepEqual(route.schema.parse(input), input)
  for (const invalid of [
    { ...input, path: 'C:\\private.docx' }, { ...input, taskId: '../task' },
    { ...input, nodeId: '../node' }, { ...input, deliverableId: '../report' },
    { ...input, deliverableId: 42 }, null,
  ]) assert.equal(route.schema.safeParse(invalid).success, false)
  const calls: unknown[] = []
  const preview = { name: 'report.docx' }
  const context = { documentPreviews: { preview: async (value: unknown) => { calls.push(value); return preview } } }
  assert.deepEqual(await route.handle(context as never, input as never), { success: true, data: preview })
  assert.deepEqual(calls, [input])
})

it('draft attachments use trusted read-only preview IPC without granting file actions', async () => {
  const route = previewRoute()
  assert.equal(route.trustedMainFrame, true)
  const draft = { sessionId: 'attach-session', attachmentId: 'attach-a', sha256: 'a'.repeat(64) }
  const sent = { taskId: 'task-a', attachmentId: draft.attachmentId, sha256: draft.sha256 }
  for (const input of [draft, sent]) assert.deepEqual(route.schema.parse(input), input)
  for (const input of [{ ...draft, taskId: sent.taskId }, { ...draft, sha256: 'a' }, { ...draft, sessionId: '../secret' }, { ...sent, path: 'C:\\secret' }]) {
    assert.equal(route.schema.safeParse(input).success, false)
  }
  for (const schema of [previewRoute(INVOKE_CHANNELS.WORK_SAVE_WORD_COPY).schema, previewRoute(INVOKE_CHANNELS.WORK_OPEN_DELIVERABLE).schema, resultFileRequestSchema]) {
    assert.equal(schema.safeParse(draft).success, false)
  }
})

it('conversation preview accepts a task file identity, never a path or mixed node identity', async () => {
  const route = previewRoute()
  const input = { taskId: 'task-a', fileId: 'task-a-file-0' }
  assert.deepEqual(route.schema.parse(input), input)
  for (const invalid of [
    { ...input, path: 'C:\\private.docx' }, { ...input, fileId: '../secret' },
    { ...input, nodeId: 'node', deliverableId: 'report' }, { ...input, fileId: 0 },
    { ...input, taskId: '../task' }, { ...input, fileId: '' },
  ]) assert.equal(route.schema.safeParse(invalid).success, false)
  const calls: unknown[] = []
  const context = { documentPreviews: { preview: async (value: unknown) => { calls.push(value); return { name: 'report.docx' } } } }
  await route.handle(context as never, input as never)
  assert.deepEqual(calls, [input])
})

it('open output directory IPC reuses trusted file identities and rejects renderer paths', async () => {
  const route = previewRoute(INVOKE_CHANNELS.WORK_OPEN_DELIVERABLE)
  const input = { taskId: 'task-a', fileId: 'task-a-file-0' }
  assert.deepEqual(route.schema.parse(input), input)
  for (const invalid of [
    { ...input, path: 'C:\\private' }, { ...input, fileId: '../secret' },
    { ...input, nodeId: 'node-a', deliverableId: 'file-a' }, null,
  ]) assert.equal(route.schema.safeParse(invalid).success, false)
  const calls: unknown[] = []
  const context = { documentPreviews: { openDirectory: async (value: unknown) => { calls.push(value) } } }
  assert.deepEqual(await route.handle(context as never, input as never), { success: true })
  assert.deepEqual(calls, [input])
})

it('saves a registered Word attachment using the native destination instead of accepting a renderer path', async () => {
  const route = previewRoute(INVOKE_CHANNELS.WORK_SAVE_WORD_COPY)
  const input = { taskId: 'task', attachmentId: 'attach-a', sha256: 'a'.repeat(64) }
  assert.deepEqual(route.schema.parse(input), input)
  assert.equal(route.schema.safeParse({ ...input, path: 'C:\\private.doc' }).success, false)
  const context = { window: () => ({}), documentPreviews: {
    saveCopy: async (id: unknown, choose: (name: string, format: string) => Promise<string>) => {
      assert.deepEqual(id, input)
      assert.equal(await choose('article.doc', 'doc'), 'C:\\downloads\\article.doc')
      return true
    },
  } }
  assert.deepEqual(await route.handle(context as never, input as never), { success: true, cancelled: false })
})
