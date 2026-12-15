import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCadgenPython } from './cadgen-python'

const uvx = process.env.SEP_CADGEN_UVX

for (const filename of ['bracket.step', 'Bracket.STP', 'model.step']) {
  test(`CAD accepts STEP export named ${filename}`, { skip: !uvx }, async () => {
    assert.ok(uvx)
    const artifacts = await runCadgenPython({ name: 'Bracket', formats: ['step'], code: `
from build123d import Box, export_step, import_step
body = Box(10, 20, 30)
export_step(body, '${filename}')
loaded = import_step('${filename}')
assert loaded.is_valid and len(loaded.solids()) == 1
` }, AbortSignal.timeout(120_000), uvx)
    assert.deepEqual(artifacts.map(artifact => artifact.format), ['step'])
    assert.ok(artifacts[0]!.bytes.includes(Buffer.from('ISO-10303-21;')))
  })
}

test('CAD accepts a custom PDF filename alongside a custom STEP filename', { skip: !uvx }, async () => {
  assert.ok(uvx)
  const artifacts = await runCadgenPython({ name: 'Bracket', formats: ['step', 'pdf'], code: `
from build123d import Box, export_step
from cadgen.eng_drawing import Sheet, eng_drawing
body = Box(10, 20, 30)
export_step(body, 'bracket.step')
sheet = Sheet(size='A4')
sheet.three_views(body, iso=True)
@eng_drawing(out='bracket-drawing.pdf')
def drawing():
    return sheet
drawing()
` }, AbortSignal.timeout(120_000), uvx)
  assert.deepEqual(artifacts.map(artifact => artifact.format), ['step', 'pdf'])
  assert.ok(artifacts[1]!.bytes.includes(Buffer.from('%%EOF')))
})

for (const scenario of [
  { name: 'missing output', code: 'pass', error: /未在临时工作目录中生成 STEP/ },
  { name: 'ambiguous output', code: "from pathlib import Path\nPath('first.step').write_text('ISO-10303-21;')\nPath('second.stp').write_text('ISO-10303-21;')", error: /多个 STEP 文件/ },
  { name: 'invalid header', code: "from pathlib import Path\nPath('bracket.step').write_text('invalid')", error: /未生成有效的 bracket\.step/ },
]) {
  test(`CAD rejects ${scenario.name}`, { skip: !uvx }, async () => {
    assert.ok(uvx)
    await assert.rejects(runCadgenPython({ name: 'Bracket', formats: ['step'], code: scenario.code },
      AbortSignal.timeout(120_000), uvx), scenario.error)
  })
}
