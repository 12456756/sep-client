import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCadgenPython } from './cadgen-python'

const uvx = process.env.SEP_CADGEN_UVX

test('CAD exports a drawing when a cylindrical cut produces a degenerate visible projection', { skip: !uvx }, async () => {
  assert.ok(uvx)
  const artifacts = await runCadgenPython({
    name: 'Rounded part with cylindrical cut',
    formats: ['step', 'pdf'],
    code: `
from build123d import Box, Cylinder, Pos, export_step, fillet
from cadgen.eng_drawing import Sheet, eng_drawing

box = Box(140, 60, 24)
body = Pos(0, 0, 28) * fillet(box.edges(), 5)
body -= Pos(44, 29.5, 16) * Cylinder(18, 19, rotation=(90, 0, 0))
body -= Pos(44, 0, 16) * Cylinder(2.7, 90, rotation=(90, 0, 0))
assert body.is_valid
export_step(body, 'model.step')

sheet = Sheet(size='A3')
sheet.three_views(body, iso=True)

@eng_drawing(out='drawing.pdf')
def drawing():
    return sheet

drawing()
`,
  }, AbortSignal.timeout(120_000), uvx)
  assert.deepEqual(artifacts.map(artifact => artifact.format), ['step', 'pdf'])
  assert.ok(artifacts[1]?.bytes.includes(Buffer.from('%%EOF')))
})

test('CAD keeps DXF validation active for malformed non-projection entities', { skip: !uvx }, async () => {
  assert.ok(uvx)
  await assert.rejects(runCadgenPython({
    name: 'Invalid hidden line',
    formats: ['pdf'],
    code: `
from build123d import Box
from importlib import import_module
from cadgen.eng_drawing import Sheet, eng_drawing

drawing_module = import_module('cadgen.eng_drawing')
render_sheet = drawing_module._render_sheet

def render_with_invalid_line(*args, **kwargs):
    doc = render_sheet(*args, **kwargs)
    doc.modelspace().add_line((0, 0), (0, 0), dxfattribs={'layer': 'HIDDEN'})
    return doc

drawing_module._render_sheet = render_with_invalid_line
sheet = Sheet(size='A3')
sheet.three_views(Box(40, 30, 20), iso=True)

@eng_drawing(out='drawing.pdf')
def drawing():
    return sheet

drawing()
`,
  }, AbortSignal.timeout(120_000), uvx), /zero_length_entity: zero-length LINE on layer 'HIDDEN'/)
})
