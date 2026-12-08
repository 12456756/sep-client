import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { afterWindowsSharePack } from './windows-share-assets.mjs'

const publisher = 'CN=YuanjiAI Share Target Local Integration'
const manifest = await readFile(new URL('./windows-share-target/AppxManifest.xml', import.meta.url), 'utf8')
const msixName = 'YuanjiAI.ShareTarget.msix'
const signedFixture = (xml = manifest) => zipSync({ 'AppxManifest.xml': strToU8(xml), 'AppxSignature.p7x': strToU8('signature placeholder') })
const signer = { manifest, status: 'Valid', code: '', subject: publisher, thumbprint: 'A'.repeat(40) }

async function fixture(t, bytes = signedFixture()) {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'csep-share-assets-'))
  t.after(async () => {
    assert.ok(root.startsWith(join(parent, 'csep-share-assets-')))
    await rm(root, { recursive: true, force: true })
  })
  const source = join(root, 'source')
  const output = join(root, 'app')
  await mkdir(source)
  await writeFile(join(source, msixName), bytes)
  return {
    source, output, bytes,
    context: { electronPlatformName: 'win32', arch: 1, appOutDir: output },
    env: { SEP_WINDOWS_SHARE_TARGET_DIR: source },
  }
}

test('no opt-in, non-Windows and unsupported architectures do not stage anything', async t => {
  const { context, env, output } = await fixture(t)
  const inspect = async () => assert.fail('unexpected signature inspection')
  await afterWindowsSharePack(context, { env: {}, inspect })
  await afterWindowsSharePack({ ...context, electronPlatformName: 'darwin' }, { env, inspect })
  await afterWindowsSharePack({ ...context, arch: 3 }, { env, inspect })
  await assert.rejects(readFile(join(output, 'resources', 'windows-share-target', msixName)), { code: 'ENOENT' })
})

test('copies exact signed bytes without a certificate for a trusted package', async t => {
  const { context, env, output, bytes } = await fixture(t)
  await afterWindowsSharePack(context, { env, inspect: async () => signer })
  const dest = join(output, 'resources', 'windows-share-target')
  assert.deepEqual(await readFile(join(dest, msixName)), Buffer.from(bytes))
  assert.equal(await readFile(join(dest, 'version.txt'), 'utf8'), '1.0.0.0\n')
  await assert.rejects(readFile(join(dest, 'YuanjiAI.ShareTarget.cer')), { code: 'ENOENT' })
})

test('rejects a real unsigned ZIP fixture through Windows inspection', { skip: process.platform !== 'win32' }, async t => {
  const { context, env } = await fixture(t, zipSync({ 'AppxManifest.xml': strToU8(manifest) }))
  await assert.rejects(afterWindowsSharePack(context, { env: { ...process.env, ...env } }), /own signature/)
})

test('rejects a different package identity reported by Windows inspection', async t => {
  const { context, env } = await fixture(t)
  await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, manifest: manifest.replace('YuanjiAI.ShareTarget.Dev', 'Other.ShareTarget') }) }), /identity/)
})

test('never ships a digest mismatch or an untrusted signer without the matching certificate', async t => {
  const { context, env } = await fixture(t)
  for (const code of ['80096010', '800B0109']) {
    await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, status: 'UnknownError', code }) }), /signature verification failed/)
  }
  await assert.rejects(afterWindowsSharePack(context, { env, inspect: async () => ({ ...signer, subject: 'CN=Other' }) }), /unexpected.*signer/)
})
