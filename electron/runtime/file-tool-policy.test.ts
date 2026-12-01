import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { runtimeFileToolPolicy } from './file-tool-policy'

test('interactive runs permit video-to-video without enabling it for unattended or read-only runs', () => {
  assert.ok(runtimeFileToolPolicy(undefined, '/work').allowedTools.includes('video_from_video'))
  assert.ok(!runtimeFileToolPolicy(undefined, '/work', { unattended: true }).allowedTools.includes('video_from_video'))
  const readOnly = effectivePermissionPolicy({ preset: 'read-only', approvalMode: 'confirm-each' })
  assert.ok(!runtimeFileToolPolicy(readOnly, '/work').allowedTools.includes('video_from_video'))
})

test('legacy unrestricted tasks get workspace access unless an interactive run explicitly grants local file access', () => {
  const previous = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  assert.equal(runtimeFileToolPolicy(previous, '/work').fileAccess, 'workspace')
  assert.equal(runtimeFileToolPolicy(previous, '/work', { fullFileAccess: true, unattended: true }).fileAccess, 'workspace')
  const current = runtimeFileToolPolicy(previous, '/work', { fullFileAccess: true })
  assert.equal(current.fileAccess, 'local')
  assert.equal(current.commandPolicy, 'disabled')
  assert.equal(current.approvalMode, 'confirm-each')
  assert.ok(!current.allowedTools.includes('bash'))
})

test('confirmed scheduled image contracts grant only image generation, never read-only writes or other media mutations', () => {
  const baseline = runtimeFileToolPolicy(undefined, '/work', { unattended: true })
  const options = { unattended: true, scheduledImageGeneration: true }
  const image = runtimeFileToolPolicy(undefined, '/work', options)
  assert.deepEqual(image.allowedTools.filter(tool => !baseline.allowedTools.includes(tool)), ['media_generate_image'])
  assert.equal(image.approvalMode, 'confirm-each')
  const readOnly = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), '/work', options)
  assert.ok(!readOnly.allowedTools.includes('media_generate_image'))
})
