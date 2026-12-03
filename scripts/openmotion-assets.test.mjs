import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { afterOpenMotionPack, afterOpenMotionSign, beforeOpenMotionPack, recordOpenMotionBundle } from './openmotion-assets.mjs'

function binary(target) {
  const bytes = Buffer.alloc(70)
  if (target === 'win-x64') {
    bytes.writeUInt16LE(0x5a4d)
    bytes.writeUInt32LE(64, 60)
    bytes.writeUInt32LE(0x4550, 64)
    bytes.writeUInt16LE(0x8664, 68)
  } else {
    bytes.writeUInt32LE(0xfeedfacf)
    bytes.writeUInt32LE(target === 'mac-arm64' ? 0x0100000c : 0x01000007, 4)
  }
  return bytes
}

for (const [electronPlatformName, arch, target] of [['win32', 1, 'win-x64'], ['darwin', 1, 'mac-x64'], ['darwin', 3, 'mac-arm64']]) {
  test(`${target} stages only pinned native OpenMotion resources`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-openmotion-pack-')))
    t.after(() => rm(root, { recursive: true, force: true }))
    const dir = join(root, target)
    const appOutDir = join(root, 'out')
    const win = electronPlatformName === 'win32'
    const context = { electronPlatformName, arch, appOutDir, packager: { appInfo: { productFilename: 'CSEP' } } }
    const resources = win ? join(appOutDir, 'resources') : join(appOutDir, 'CSEP.app', 'Contents', 'Resources')
    const node = win ? 'node/node.exe' : 'node/node'
    const browser = win ? 'browser/chrome-headless-shell.exe' : 'browser/chrome-headless-shell'
    const env = { SEP_OPENMOTION_RELEASE_DIR: root }
    await assert.rejects(beforeOpenMotionPack(context, env), /approved OpenMotion bundle/)
    await mkdir(resources, { recursive: true })
    await afterOpenMotionPack(context, { SEP_OPENMOTION_RELEASE_DISABLED: '1' })
    await afterOpenMotionSign(context, { SEP_OPENMOTION_RELEASE_DISABLED: '1' })
    await assert.rejects(stat(join(resources, 'openmotion')), { code: 'ENOENT' })
    if (!win) await assert.rejects(afterOpenMotionSign(context, {}), { code: 'ENOENT' })
    const files = {
      [node]: binary(target), [browser]: binary(target),
      'shared/hyperframes-capture-fix.mjs': 'compatibility hook',
      'node_modules/hyperframes/bin/hyperframes.mjs': 'CLI',
      'node_modules/hyperframes/dist/chunk-IAZ2A7D6.js': 'engine',
      'node_modules/gsap/dist/gsap.min.js': 'gsap',
      'node_modules/hyperframes/package.json': '{"version":"0.9.7"}',
      'node_modules/gsap/package.json': '{"version":"3.15.0"}',
    }
    for (const [name, contents] of Object.entries(files)) {
      const path = join(dir, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, contents)
    }
    await assert.rejects(recordOpenMotionBundle(dir, target), /Missing OpenMotion resource.*NOTICES/)
    await mkdir(join(dir, 'notices'))
    await writeFile(join(dir, 'notices', 'THIRD-PARTY-NOTICES.txt'), 'fixture notices')
    await writeFile(join(dir, node), binary(win ? 'mac-arm64' : target === 'mac-x64' ? 'mac-arm64' : 'mac-x64'))
    await assert.rejects(recordOpenMotionBundle(dir, target), /Unexpected OpenMotion binary architecture/)
    await writeFile(join(dir, node), files[node])
    env[`SEP_OPENMOTION_${target.toUpperCase().replaceAll('-', '_')}_SHA256`] = await recordOpenMotionBundle(dir, target)
    await beforeOpenMotionPack(context, env)
    await afterOpenMotionPack(context, env)
    const installed = join(resources, 'openmotion')
    assert.deepEqual(await readFile(join(installed, browser)), files[browser])
    assert.match(await readFile(join(installed, 'shared/csep-render-guard.mjs'), 'utf8'), /registerHooks/)
    if (!win && process.platform !== 'win32') assert.equal((await stat(join(installed, node))).mode & 0o777, 0o755)
    await writeFile(join(dir, browser), 'tampered after preflight')
    await assert.rejects(afterOpenMotionPack(context, env), /OpenMotion resource mismatch/)
  })
}

test('Mac signing includes runtime binaries but leaves non-code resources unchanged', async () => {
  const { build } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const ignored = name => build.mac.signIgnore.some(pattern => new RegExp(pattern).test(`/App.app/Contents/Resources/openmotion/${name}`))
  for (const name of ['node/node', 'browser/chrome-headless-shell', 'browser/libEGL.dylib', 'node_modules/pkg/build/pkg.node']) assert.equal(ignored(name), false)
  for (const name of ['browser/resources.pak', 'browser/icudtl.dat', 'manifest.json', 'shared/csep-render-guard.mjs']) assert.equal(ignored(name), true)
})
