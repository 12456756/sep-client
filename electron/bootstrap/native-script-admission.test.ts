import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativeScriptAdmission } from './native-script-admission'

const pins = { version: 1, files: {} }
const ordinary = { packaged: true, platform: 'win32', arch: 'x64', candidate: false, candidatePins: null, standardPins: null }

test('ordinary builds cannot enable native scripts through the inherited candidate flag', () => {
  assert.equal(nativeScriptAdmission({ ...ordinary, candidateOptIn: '1' }), undefined)
})

test('standard Windows x64 packages use embedded pins without the candidate flag', () => {
  for (const candidateOptIn of [undefined, '0', '1']) {
    assert.deepEqual(nativeScriptAdmission({ ...ordinary, candidateOptIn, standardPins: pins }), { imagePins: pins, scheduled: true })
  }
  for (const override of [{ packaged: false }, { platform: 'darwin' }, { arch: 'arm64' }, { candidate: true }, { candidatePins: pins }]) {
    assert.equal(nativeScriptAdmission({ ...ordinary, standardPins: pins, ...override }), undefined)
  }
})

test('candidate startup still needs its opt-in and only isolated candidates enable scheduling', () => {
  const input = { ...ordinary, candidatePins: pins }
  assert.equal(nativeScriptAdmission({ ...input, candidate: true }), undefined)
  assert.deepEqual(nativeScriptAdmission({ ...input, candidateOptIn: '1' }), { imagePins: pins, scheduled: false })
  assert.deepEqual(nativeScriptAdmission({ ...input, candidate: true, candidateOptIn: '1' }), { imagePins: pins, scheduled: true })
})
