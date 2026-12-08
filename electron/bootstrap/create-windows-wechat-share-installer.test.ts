import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createWindowsWechatShareInstaller } from './create-windows-wechat-share-installer'

async function fixture(t: TestContext, bundled = '1.10.0.0') {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'csep-share-installer-'))
  t.after(async () => {
    assert.ok(root.startsWith(join(parent, 'csep-share-installer-')))
    await rm(root, { recursive: true, force: true })
  })
  const dir = join(root, 'windows-share-target')
  await mkdir(dir)
  await writeFile(join(dir, 'YuanjiAI.ShareTarget.msix'), 'fixture')
  await writeFile(join(dir, 'version.txt'), bundled)
  const state = { installed: '', protocol: 'missing', installs: 0, removes: 0, registrations: 0, failure: '', removeFailure: false, views: 0 }
  const app = {
    isDefaultProtocolClient: () => state.protocol === 'own',
    setAsDefaultProtocolClient: () => { state.registrations++; state.protocol = 'own'; return true },
    removeAsDefaultProtocolClient: () => { state.protocol = 'missing'; return true },
  }
  const installer = createWindowsWechatShareInstaller(app, root, true, async () => { state.views++; return '' }, async script => {
    if (script.includes('UserChoice')) return state.protocol === 'override' ? 'override' : state.protocol === 'missing' ? '' : 'present'
    if (script.includes('Remove-AppxPackage')) {
      state.removes++
      if (state.removeFailure) throw new Error('fixture removal failure')
      state.installed = ''
      return ''
    }
    if (script.includes('Get-AppxPackage')) return state.installed
    if (script.includes('Add-AppxPackage')) {
      state.installs++
      if (state.failure) throw { stderr: state.failure }
      state.installed = bundled
      return ''
    }
    assert.fail('unexpected PowerShell command')
  })
  return { installer, state }
}

test('inspects, enables, and removes only the optional installed component', async t => {
  const { installer, state } = await fixture(t)
  assert.equal((await installer.inspect()).status, 'disabled')
  assert.equal(state.installs + state.removes + state.registrations, 0)
  assert.equal((await installer.install()).status, 'enabled')
  assert.equal(state.installs, 1)
  assert.equal(state.registrations, 1)
  assert.equal((await installer.uninstall()).status, 'disabled')
  assert.equal(state.removes, 1)
  assert.equal(state.protocol, 'missing')
})

test('offers a numeric upgrade without touching Windows until explicit install; never downgrades', async t => {
  const { installer, state } = await fixture(t)
  state.installed = '1.9.0.0'
  state.protocol = 'own'
  assert.equal((await installer.inspect()).status, 'update')
  assert.equal(state.installs, 0)
  assert.equal((await installer.install()).packageVersion, '1.10.0.0')
  state.installed = '2.0.0.0'
  assert.equal((await installer.inspect()).status, 'enabled')
  assert.equal((await installer.install()).packageVersion, '2.0.0.0')
  assert.equal(state.installs, 1)
  assert.equal(state.registrations, 0)
})

test('an unsuccessful package removal preserves its protocol and can be retried', async t => {
  const { installer, state } = await fixture(t)
  state.installed = '1.10.0.0'
  state.protocol = 'own'
  state.removeFailure = true
  const failed = await installer.uninstall()
  assert.equal(failed.status, 'error')
  assert.equal(failed.installed, true)
  assert.equal(state.protocol, 'own')
  state.removeFailure = false
  assert.equal((await installer.uninstall()).status, 'disabled')
  assert.equal(state.protocol, 'missing')
})

test('blocks conflicts and classifies an untrusted signer without opening a certificate or registering', async t => {
  const { installer, state } = await fixture(t)
  for (const protocol of ['foreign', 'override']) {
    state.protocol = protocol
    assert.equal((await installer.inspect()).status, 'conflict')
    assert.equal((await installer.install()).status, 'conflict')
  }
  assert.equal(state.installs, 0)
  state.protocol = 'missing'
  state.failure = 'HRESULT: 0x800B0109'
  const failed = await installer.install()
  assert.equal(failed.status, 'untrusted')
  assert.equal(failed.certificateAvailable, false)
  assert.equal(state.registrations + state.views, 0)
  assert.equal(await installer.openCertificate(), false)
  state.failure = ''
  assert.equal((await installer.install()).status, 'enabled')
})
