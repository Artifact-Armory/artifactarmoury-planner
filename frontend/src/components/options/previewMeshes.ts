import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { tiltQuaternion } from '../../table-top-terrain-builder/src/core/orientation'
import type { OptionGroup, OptionPart, OptionPlacement, OptionsConfig } from '../../utils/modelOptions'
import { headId, NO_PLACEMENT } from '../../utils/modelOptions'
import { findHeadSocket, splitSprue, type Mesh } from '../../utils/headSprue'
import { figureFiles, headSprueFiles, labels } from '../../utils/suggestOptions'

/** Loads a listing's protected 3D previews. Call `dispose` on `draco` when finished. */
export function previewLoader(): { loader: GLTFLoader; draco: DRACOLoader } {
  const draco = new DRACOLoader()
  draco.setDecoderPath('/draco/')
  const loader = new GLTFLoader()
  loader.setDRACOLoader(draco)
  try {
    const token = localStorage.getItem('terrain_builder_token')
    // Lets an artist preview an unpublished listing.
    if (token) (loader as any).setRequestHeader({ Authorization: `Bearer ${token}` })
  } catch { /* anonymous is fine for public models */ }
  return { loader, draco }
}

export const loadPreview = (loader: GLTFLoader, url: string) =>
  new Promise<THREE.Object3D>((resolve, reject) => loader.load(url, (gltf) => resolve(gltf.scene), undefined, reject))

/** Free a loaded preview's memory. */
export const disposePreview = (root: THREE.Object3D) => root.traverse((o) => {
  const mesh = o as THREE.Mesh
  if (!mesh.isMesh) return
  const material = mesh.material as THREE.MeshStandardMaterial
  mesh.geometry.dispose()
  material.normalMap?.dispose()
  material.dispose()
})

/** The preview's one mesh, stood upright, as plain numbers. */
function upright(scene: THREE.Object3D, pitchDeg: number, rollDeg: number): { mesh: THREE.Mesh; plain: Mesh } | null {
  let mesh: THREE.Mesh | null = null
  scene.updateMatrixWorld(true)
  scene.traverse((o) => { if (!mesh && (o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh })
  if (!mesh) return null
  const found = mesh as THREE.Mesh
  const tilt = new THREE.Matrix4().makeRotationFromQuaternion(tiltQuaternion(pitchDeg, rollDeg, new THREE.Quaternion()))
  found.geometry.applyMatrix4(found.matrixWorld).applyMatrix4(tilt)
  const at = found.geometry.getAttribute('position')
  const pos = new Float32Array(at.count * 3)
  for (let i = 0; i < at.count; i++) { pos[i * 3] = at.getX(i); pos[i * 3 + 1] = at.getY(i); pos[i * 3 + 2] = at.getZ(i) }
  const index = found.geometry.index?.array ?? Uint32Array.from({ length: at.count }, (_, i) => i)
  return { mesh: found, plain: { pos, index } }
}

/** Each head on a loaded sprue as its own mesh, chin at the origin and facing +Z. */
export function headMeshes(scene: THREE.Object3D, pitchDeg: number, rollDeg: number): THREE.Mesh[] {
  const whole = upright(scene, pitchDeg, rollDeg)
  if (!whole) return []
  const { mesh, plain } = whole
  const from = mesh.geometry
  return splitSprue(plain).map(({ triangles, seat, turn }) => {
    const renumber = new Map<number, number>()
    const index = new Uint32Array(triangles.length * 3)
    triangles.forEach((t, i) => {
      for (let c = 0; c < 3; c++) {
        const v = plain.index[t * 3 + c]
        if (!renumber.has(v)) renumber.set(v, renumber.size)
        index[i * 3 + c] = renumber.get(v)!
      }
    })
    const geometry = new THREE.BufferGeometry()
    for (const [name, attribute] of Object.entries(from.attributes)) {
      const size = attribute.itemSize
      const out = new Float32Array(renumber.size * size)
      for (const [v, n] of renumber) for (let k = 0; k < size; k++) out[n * size + k] = (attribute as THREE.BufferAttribute).getComponent(v, k)
      geometry.setAttribute(name, new THREE.BufferAttribute(out, size))
    }
    geometry.setIndex(new THREE.BufferAttribute(index, 1))
    geometry.translate(-seat[0], -seat[1], -seat[2]).rotateY(THREE.MathUtils.degToRad(turn))
    return new THREE.Mesh(geometry, mesh.material)
  })
}

export interface HeadFit {
  config: OptionsConfig
  heads: number
  /** Files that aren't a headless figure, or whose neck wasn't found. */
  leftOut: string[]
}

/** The most options one choice can hold (backend MAX_OPTIONS_PER_GROUP). */
const MAX_OPTIONS = 40

/**
 * Take the heads off a listing's sprues and find where they go on each of its figures.
 * Null when it has no row of heads that comes apart, or no headless figure.
 */
export async function fitHeads(
  files: OptionPart[], listing: string, pitchDeg: number, rollDeg: number, onStep: (note: string) => void,
): Promise<HeadFit | null> {
  const { loader, draco } = previewLoader()
  try {
    const read = async <T>(f: OptionPart, use: (scene: THREE.Object3D) => T): Promise<T> => {
      const scene = await loadPreview(loader, f.glbUrl as string)
      // Let the page draw its progress before the heavy part.
      await new Promise((r) => setTimeout(r))
      try { return use(scene) } finally { disposePreview(scene) }
    }
    const sprues = headSprueFiles(files).filter((f) => f.glbUrl)
    const split: Array<{ file: OptionPart; leans: number[] }> = []
    for (const [i, file] of sprues.entries()) {
      onStep(`Separating heads: file ${i + 1} of ${sprues.length}`)
      const leans = await read(file, (s) => { const m = upright(s, pitchDeg, rollDeg); return m ? splitSprue(m.plain).map((h) => h.lean) : [] })
      if (leans.length) split.push({ file, leans })
    }
    if (!split.length) return null

    const figures = figureFiles(files).filter((f) => f.glbUrl)
    const sockets: Record<string, OptionPlacement> = {}
    for (const [i, file] of figures.entries()) {
      onStep(`Finding necks: figure ${i + 1} of ${figures.length}`)
      const socket = await read(file, (s) => { const m = upright(s, pitchDeg, rollDeg); return m && findHeadSocket(m.plain) })
      if (socket) sockets[file.id] = socket
    }
    const bare = figures.filter((f) => sockets[f.id]).slice(0, MAX_OPTIONS)
    if (!bare.length) return null

    const kinds = split.length > 1 ? labels(split.map((s) => s.file.name), listing) : ['Head']
    const heads = split.flatMap(({ file, leans }, i) =>
      leans.map((_, n) => ({ name: `${kinds[i].slice(0, 50)} ${n + 1}`, partIds: [headId(file.id, n)] })))
    const placement = Object.fromEntries(split.flatMap(({ file, leans }) =>
      leans.flatMap((lean, n) => (lean ? [[headId(file.id, n), { ...NO_PLACEMENT, lean }]] : []))))
    const groups: OptionGroup[] = [{ name: 'Head', defaultIndex: 0, options: heads.slice(0, MAX_OPTIONS) }]
    if (bare.length > 1) {
      groups.unshift({ name: 'Figure', defaultIndex: 0, options: bare.map((f) => ({ name: f.name.replace(/\.(stl|obj|3mf)$/i, '').slice(0, 60), partIds: [f.id] })) })
    }
    const placed = new Set([...bare, ...split.map((s) => s.file)].map((f) => f.id))
    return {
      config: { base: bare.length > 1 ? [] : [bare[0].id], groups, placement, sockets },
      heads: Math.min(heads.length, MAX_OPTIONS),
      leftOut: files.filter((f) => !placed.has(f.id)).map((f) => f.name),
    }
  } finally {
    draco.dispose()
  }
}
