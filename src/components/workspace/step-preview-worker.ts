import initialize from 'replicad-opencascadejs'
import wasmUrl from 'replicad-opencascadejs/wasm?url'
import { importSTEP, isShape3D, setOC } from 'replicad'
import { stepPreviewMaxBytes } from '../../shared/result-files'

export type StepPreviewMesh = { positions: Float32Array; indices: Uint32Array }
export type StepPreviewData = { meshes: StepPreviewMesh[]; solidCount: number }

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > stepPreviewMaxBytes) throw new Error()
    const oc = await initialize({ locateFile: () => wasmUrl, print: () => {}, printErr: () => {} })
    setOC(oc as unknown as Parameters<typeof setOC>[0])
    const shape = await importSTEP(new Blob([data]))
    const solids = isShape3D(shape) ? shape.solids : []
    try {
      const { TopAbs_FACE, TopAbs_SOLID } = oc.TopAbs_ShapeEnum
      const outsideSolids = new oc.TopExp_Explorer(shape.wrapped, TopAbs_FACE, TopAbs_SOLID)
      const hasFreeFaces = outsideSolids.More()
      outsideSolids.delete()
      const bodies = solids.length && !hasFreeFaces ? solids : [shape]
      let positionCount = 0
      let indexCount = 0
      const meshes = bodies.map(body => {
        const { vertices, triangles } = body.mesh({ tolerance: 0.05, angularTolerance: 0.2 })
        positionCount += vertices.length
        indexCount += triangles.length
        if (!vertices.length || vertices.length % 3 || positionCount > 900_000 || !vertices.every(Number.isFinite) ||
          !triangles.length || triangles.length % 3 || indexCount > 600_000 ||
          !triangles.every(index => Number.isInteger(index) && index >= 0 && index < vertices.length / 3)) throw new Error()
        return { positions: Float32Array.from(vertices), indices: Uint32Array.from(triangles) }
      })
      const preview: StepPreviewData = { meshes, solidCount: solids.length }
      self.postMessage(preview, { transfer: meshes.flatMap(mesh => [mesh.positions.buffer, mesh.indices.buffer]) })
    } finally {
      for (const solid of solids) solid.delete()
      shape.delete()
    }
  } catch { self.postMessage(null) }
}
