/**
 * Draws a picture of a model (STL / OBJ / 3MF files) in the browser, for the
 * card thumbnails on My files. Runs right after an upload while the files are
 * still in memory, so nothing is downloaded again.
 *
 * Loaded with a dynamic import so three.js only downloads when it's needed.
 */
import * as THREE from 'three'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js'

const SIZE = 768
// Bigger than this and parsing in the page would freeze it for too long; the
// artist can still add their own picture.
export const MAX_RENDER_BYTES = 150 * 1024 * 1024

let renderer: THREE.WebGLRenderer | null = null

function getRenderer(): THREE.WebGLRenderer {
  if (renderer) return renderer
  const canvas = document.createElement('canvas')
  canvas.width = SIZE
  canvas.height = SIZE
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
  renderer.setPixelRatio(1)
  renderer.setSize(SIZE, SIZE, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  return renderer
}

/** Free the GPU context once a batch of pictures is done. */
export function disposeThumbnailRenderer() {
  renderer?.dispose()
  renderer?.forceContextLoss()
  renderer = null
}

async function loadFile(file: File): Promise<THREE.Object3D | null> {
  const name = file.name.toLowerCase()
  const buf = await file.arrayBuffer()
  if (name.endsWith('.stl')) {
    const geom = new STLLoader().parse(buf)
    // Many STLs store zero normals, which draw black: always work them out.
    geom.deleteAttribute('normal')
    geom.computeVertexNormals()
    const mesh = new THREE.Mesh(geom)
    mesh.rotation.x = -Math.PI / 2 // STL is Z-up
    return mesh
  }
  if (name.endsWith('.3mf')) {
    const group = new ThreeMFLoader().parse(buf)
    group.rotation.x = -Math.PI / 2 // 3MF is Z-up
    return group
  }
  if (name.endsWith('.obj')) {
    return new OBJLoader().parse(new TextDecoder().decode(buf))
  }
  return null
}

/**
 * Render the given files together (the parts of one model, or its preview file)
 * to a JPEG data URL. Returns null if nothing could be drawn.
 */
export async function renderModelThumbnail(files: File[]): Promise<string | null> {
  const total = files.reduce((n, f) => n + f.size, 0)
  if (!files.length || total > MAX_RENDER_BYTES) return null

  const scene = new THREE.Scene()
  scene.background = new THREE.Color('#e9e7e3')
  const material = new THREE.MeshStandardMaterial({ color: '#b9b3a8', roughness: 0.75, metalness: 0.05 })
  const root = new THREE.Group()
  const geometries: THREE.BufferGeometry[] = []

  for (const f of files) {
    let obj: THREE.Object3D | null = null
    try { obj = await loadFile(f) } catch { obj = null }
    if (!obj) continue
    obj.traverse((o) => {
      const m = o as THREE.Mesh
      if (m.isMesh) {
        m.material = material
        if (!m.geometry.getAttribute('normal')) m.geometry.computeVertexNormals()
        geometries.push(m.geometry)
      }
    })
    root.add(obj)
  }
  if (!geometries.length) return null
  scene.add(root)
  root.updateMatrixWorld(true)

  const box = new THREE.Box3().setFromObject(root)
  if (box.isEmpty()) return null
  const sphere = box.getBoundingSphere(new THREE.Sphere())
  root.position.sub(sphere.center) // centre on the origin

  const camera = new THREE.PerspectiveCamera(30, 1, sphere.radius / 100, sphere.radius * 100)
  const dir = new THREE.Vector3(1, 0.75, 1.3).normalize()
  let dist = sphere.radius / Math.sin(THREE.MathUtils.degToRad(30 / 2)) * 1.05
  camera.position.copy(dir.clone().multiplyScalar(dist))
  camera.lookAt(0, 0, 0)

  // Pull in until the model's box fills about 85% of the picture (a sphere fit
  // leaves long, thin models like guns tiny in the middle).
  root.updateMatrixWorld(true)
  const fitted = new THREE.Box3().setFromObject(root)
  const corners: THREE.Vector3[] = []
  for (const x of [fitted.min.x, fitted.max.x]) for (const y of [fitted.min.y, fitted.max.y]) for (const z of [fitted.min.z, fitted.max.z]) corners.push(new THREE.Vector3(x, y, z))
  for (let i = 0; i < 3; i++) {
    camera.updateMatrixWorld(true)
    let m = 0
    for (const c of corners) {
      const v = c.clone().project(camera)
      m = Math.max(m, Math.abs(v.x), Math.abs(v.y))
    }
    if (!(m > 0) || !isFinite(m)) break
    dist *= m / 0.85
    camera.position.copy(dir.clone().multiplyScalar(dist))
    camera.lookAt(0, 0, 0)
  }

  scene.add(new THREE.HemisphereLight('#ffffff', '#8a8478', 1.4))
  const key = new THREE.DirectionalLight('#ffffff', 2.2)
  key.position.set(sphere.radius * 2, sphere.radius * 4, sphere.radius * 3)
  scene.add(key)
  const fill = new THREE.DirectionalLight('#ffffff', 0.7)
  fill.position.set(-sphere.radius * 3, sphere.radius, -sphere.radius)
  scene.add(fill)

  const r = getRenderer()
  r.render(scene, camera)
  const url = r.domElement.toDataURL('image/jpeg', 0.88)

  geometries.forEach((g) => g.dispose())
  material.dispose()
  return url
}
