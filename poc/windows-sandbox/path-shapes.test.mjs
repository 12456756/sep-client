// Metadata-only acceptance fixtures. A snapshot is not an authorization check:
// a process can change a directory after enumeration, and existing ACLs apply
// to file objects, not to individual names. Do not enable a native tool here.
import assert from 'node:assert/strict'
import { lstat, link, mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('recognize ambiguous workspace entries without opening them for write', { skip: process.platform !== 'win32' }, async () => {
  const work = process.env.CSEP_POC_WORK
  assert.ok(work, 'set CSEP_POC_WORK to the session work directory for disposable fixtures')
  const root = await mkdtemp(join(await realpath(resolve(work)), 'path-shapes-'))
  const ws = join(root, 'workspace'), outside = join(root, 'outside')
  await mkdir(ws)
  await mkdir(outside)
  const regular = join(ws, 'single.txt')
  await writeFile(regular, 'fixture', { flag: 'wx' })
  assert.equal((await lstat(regular)).nlink, 1)

  const original = join(outside, 'sample.txt'), alias = join(ws, 'shared.txt')
  await writeFile(original, 'fixture', { flag: 'wx' })
  await link(original, alias)
  const [a, b] = await Promise.all([lstat(original, { bigint: true }), lstat(alias, { bigint: true })])
  assert.ok(a.nlink > 1n && b.nlink > 1n)
  assert.equal(a.dev, b.dev)
  assert.equal(a.ino, b.ino)
  const junction = join(ws, 'directory-link')
  await symlink(outside, junction, 'junction')
  assert.ok((await lstat(junction)).isSymbolicLink())
  assert.equal(await realpath(junction), await realpath(outside))
})
