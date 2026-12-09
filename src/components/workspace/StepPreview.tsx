import { LoaderCircle, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { resultFileReleaseSchema, stepPreviewMaxBytes, stepPreviewMime } from '../../shared/result-files'
import type { StepPreviewData } from './step-preview-worker'
import '../../styles/step-preview.css'

const bodyColors = [0x8daab9, 0xc7a267, 0x667f98, 0xaebcc2, 0x567d87, 0x937d6f]

async function readMesh(url: string, signal: AbortSignal): Promise<StepPreviewData> {
  const response = await fetch(resultFileReleaseSchema.parse({ url }).url, { signal })
  const size = Number(response.headers.get('content-length'))
  if (!response.ok || response.headers.get('content-type') !== stepPreviewMime || !Number.isSafeInteger(size) || size <= 0 || size > stepPreviewMaxBytes) {
    throw new Error('Invalid STEP response')
  }
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== size) throw new Error('Incomplete STEP file')
  signal.throwIfAborted()
  const worker = new Worker(new URL('./step-preview-worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<StepPreviewData>((resolve, reject) => {
      const stop = () => {
        signal.removeEventListener('abort', stop)
        reject(signal.reason)
      }
      signal.addEventListener('abort', stop, { once: true })
      const settle = (mesh: StepPreviewData | null) => {
        signal.removeEventListener('abort', stop)
        if (mesh) resolve(mesh)
        else reject(new Error('Invalid STEP geometry'))
      }
      worker.onmessage = ({ data }: MessageEvent<StepPreviewData | null>) => settle(data)
      worker.onerror = () => settle(null)
      try { worker.postMessage(bytes, [bytes]) } catch { settle(null) }
      if (signal.aborted) stop()
    })
  } finally { worker.terminate() }
}

function showMesh(host: HTMLElement, { meshes }: StepPreviewData) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.domElement.setAttribute('aria-hidden', 'true')
  host.append(renderer.domElement)
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(37, 1, 0.001, 100)
  camera.up.set(0, 0, 1)
  const direction = new THREE.Vector3(-0.75, -1.6, 1.02).normalize()
  const right = new THREE.Vector3().crossVectors(camera.up, direction).normalize()
  const up = new THREE.Vector3().crossVectors(direction, right)
  const model = new THREE.Group()
  const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x243648, transparent: true, opacity: 0.42 })
  const materials = bodyColors.map(color => new THREE.MeshStandardMaterial({
    color, metalness: 0.08, roughness: 0.68, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }))
  const faces: THREE.BufferGeometry[] = []
  const edges: THREE.EdgesGeometry[] = []
  meshes.forEach(({ positions, indices }, index) => {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setIndex(new THREE.BufferAttribute(indices, 1))
    geometry.computeVertexNormals()
    faces.push(geometry)
    model.add(new THREE.Mesh(geometry, materials[index % materials.length]!))
    const outline = new THREE.EdgesGeometry(geometry, 30)
    edges.push(outline)
    model.add(new THREE.LineSegments(outline, edgeMaterial))
  })
  const bounds = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere())
  const radius = bounds.radius || 1
  model.scale.setScalar(1 / radius)
  model.position.copy(bounds.center).multiplyScalar(-1 / radius)
  scene.add(model, new THREE.HemisphereLight(0xffffff, 0x778391, 1.8))
  const light = new THREE.DirectionalLight(0xffffff, 2)
  light.position.set(2, -4, 6)
  scene.add(light)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.listenToKeyEvents(host)
  controls.minDistance = 0.65
  controls.maxDistance = 24
  const render = () => renderer.render(scene, camera)
  controls.addEventListener('change', render)
  const reset = () => {
    const verticalSlope = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * 0.8
    const horizontalSlope = verticalSlope * camera.aspect
    const point = new THREE.Vector3()
    const planeBounds = new THREE.Box2()
    const projected = new THREE.Vector2()
    for (const { positions } of meshes) {
      for (let index = 0; index < positions.length; index += 3) {
        point.fromArray(positions, index).sub(bounds.center).divideScalar(radius)
        planeBounds.expandByPoint(projected.set(point.dot(right), point.dot(up)))
      }
    }
    planeBounds.getCenter(projected)
    const target = right.clone().multiplyScalar(projected.x).addScaledVector(up, projected.y)
    let distance = 1.3
    for (const { positions } of meshes) {
      for (let index = 0; index < positions.length; index += 3) {
        point.fromArray(positions, index).sub(bounds.center).divideScalar(radius)
        point.sub(target)
        const required = Math.max(Math.abs(point.dot(right)) / horizontalSlope, Math.abs(point.dot(up)) / verticalSlope)
        distance = Math.max(distance, point.dot(direction) + required)
      }
    }
    camera.position.copy(direction).multiplyScalar(distance).add(target)
    controls.target.copy(target)
    controls.update()
    render()
  }
  const resize = () => {
    if (!host.clientWidth || !host.clientHeight) return
    camera.aspect = host.clientWidth / host.clientHeight
    camera.updateProjectionMatrix()
    renderer.setSize(host.clientWidth, host.clientHeight)
    render()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()
  reset()
  return {
    reset,
    dispose() {
      observer.disconnect()
      controls.dispose()
      for (const geometry of faces) geometry.dispose()
      for (const outline of edges) outline.dispose()
      for (const material of materials) material.dispose()
      edgeMaterial.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
      renderer.domElement.remove()
    },
  }
}

export default function StepPreview({ url, name }: { url: string; name: string }) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<ReturnType<typeof showMesh> | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [solidCount, setSolidCount] = useState(0)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(30_000)
    setStatus('loading')
    void readMesh(url, AbortSignal.any([controller.signal, deadline])).then(mesh => {
      if (controller.signal.aborted || !host.current) return
      view.current = showMesh(host.current, mesh)
      setSolidCount(mesh.solidCount)
      setStatus('ready')
    }).catch(() => { if (!controller.signal.aborted) setStatus('error') })
    return () => { controller.abort(); view.current?.dispose(); view.current = null }
  }, [url, attempt])
  const rotate = (event: React.KeyboardEvent) => {
    if (event.key === 'Home' && view.current) { event.preventDefault(); view.current.reset() }
  }
  return <section className="step-preview" aria-label={name + ' 的三维预览'} onKeyDown={rotate}>
    <div ref={host} className="step-preview-canvas" tabIndex={status === 'ready' ? 0 : undefined} aria-label={status === 'ready' ? '三维视图' : undefined} />
    {status === 'ready' && solidCount > 1 && <span className="step-preview-count">{solidCount} 个实体</span>}
    {status === 'ready' && <button type="button" className="ent-icon-btn step-preview-reset" title="重置视角" aria-label="重置视角" onClick={() => view.current?.reset()}><RotateCcw size={16} aria-hidden /></button>}
    {status === 'loading' && <span className="step-preview-status" role="status"><LoaderCircle size={17} className="animate-spin" aria-hidden />正在读取 STEP</span>}
    {status === 'error' && <div className="step-preview-status">
      <span role="alert">无法显示三维模型</span>
      <button type="button" className="ent-icon-btn" title="重新加载预览" aria-label="重新加载预览" onClick={() => setAttempt(value => value + 1)}><RotateCcw size={16} aria-hidden /></button>
    </div>}
  </section>
}
