import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveUnlinkedChild, resolveWorkspaceResult } from './workspace-result-path'

test('accepts a child when Windows path spelling differs from realpath', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-workspace-result-case-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'Workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'Report.md'), 'report')

  const requestedWorkspace = process.platform === 'win32' ? workspace.toLowerCase() : workspace
  const requestedFile = process.platform === 'win32' ? 'report.md' : 'Report.md'
  const resolved = await resolveWorkspaceResult(requestedWorkspace, requestedFile)
  assert.equal(resolved.path, await realpath(join(workspace, 'Report.md')))
})

test('accepts a managed child when its parent is canonically equivalent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-workspace-child-case-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const parent = join(root, 'Results')
  await mkdir(parent)
  await writeFile(join(parent, 'Report.md'), 'report')

  const requestedParent = process.platform === 'win32' ? parent.toLowerCase() : parent
  const resolved = await resolveUnlinkedChild(requestedParent, process.platform === 'win32' ? 'report.md' : 'Report.md', 'file')
  assert.equal(resolved.path, await realpath(join(parent, 'Report.md')))
})

test('still rejects linked and outside workspace results', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-workspace-result-links-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspace)
  await mkdir(outside)
  await writeFile(join(outside, 'private.md'), 'private')
  await symlink(outside, join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

  await assert.rejects(resolveWorkspaceResult(workspace, 'linked/private.md'), error =>
    error instanceof Error && 'details' in error && (error as { details?: { reason?: string } }).details?.reason === 'link')
  await assert.rejects(resolveWorkspaceResult(workspace, '../outside/private.md'), error =>
    error instanceof Error && 'details' in error && (error as { details?: { reason?: string } }).details?.reason === 'outside')
})
