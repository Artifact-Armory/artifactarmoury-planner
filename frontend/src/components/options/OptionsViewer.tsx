import React from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { tiltQuaternion } from '../../table-top-terrain-builder/src/core/orientation'
import { NO_PLACEMENT, type OptionPlacement } from '../../utils/modelOptions'

/** A loaded file's extent (mm) once stood upright, before its own nudge. */
export interface PartBox { min: [number, number, number]; max: [number, number, number] }

interface Props {
  name: string
  /** Files to show together, in the position each was exported in. */
  parts: Array<{ id: string; url: string }>
  placement: Record<string, OptionPlacement>
  /** The listing's default tilt, so print-oriented files stand upright. */
  pitchDeg: number
  rollDeg: number
  /** Artist setup only: the file with drag arrows on it. */
  movingId?: string | null
  onMove?: (id: string, at: OptionPlacement) => void
  onBoxes?: (boxes: Record<string, PartBox>) => void
}

interface Loaded { pivot: THREE.Group; centre: THREE.Vector3; box: THREE.Box3 }

const CLAY = 0xb8bcc4
const MOVING = 0xe0a458

/**
 * Shows several of a listing's files as one model and swaps files in and out.
 * Each file is fetched the first time it is wanted and kept, so going back to an
 * option is instant. While a new one loads, the last complete build stays up.
 * Lazy-loaded, so three.js is only fetched when someone uses the options.
 */
export default function OptionsViewer({ name, parts, placement, pitchDeg, rollDeg, movingId, onMove, onBoxes }: Props) {
  const mountRef = React.useRef<HTMLDivElement>(null)
  const apiRef = React.useRef<{ sync: () => void } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const latest = React.useRef({ parts, placement, movingId, onMove, onBoxes })
  latest.current = { parts, placement, movingId, onMove, onBoxes }

  React.useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    let disposed = false

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    mount.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(35, mount.clientWidth / Math.max(1, mount.clientHeight), 0.1, 10000)
    camera.position.set(0.6, 0.45, 0.65)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x6b707a, 0.8))
    const key = new THREE.DirectionalLight(0xffffff, 2)
    key.position.set(2, 3, 2)
    scene.add(key)
    const rim = new THREE.DirectionalLight(0xffffff, 0.5)
    rim.position.set(-2, 1.5, -2)
    scene.add(rim)

    // Draw only when something changed: the page stays open while people read.
    let queued = 0
    const draw = () => {
      queued = 0
      if (controls.update()) requestDraw()
      renderer.render(scene, camera)
    }
    const requestDraw = () => { if (!queued && !disposed) queued = requestAnimationFrame(draw) }

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.enablePan = false
    controls.addEventListener('change', requestDraw)

    const mover = new TransformControls(camera, renderer.domElement)
    mover.setSpace('world')
    mover.addEventListener('change', requestDraw)
    mover.addEventListener('dragging-changed', (e: any) => { controls.enabled = !e.value })
    scene.add(mover as unknown as THREE.Object3D)

    const draco = new DRACOLoader()
    draco.setDecoderPath('/draco/')
    const loader = new GLTFLoader()
    loader.setDRACOLoader(draco)
    try {
      const token = localStorage.getItem('terrain_builder_token')
      // Lets an artist preview an unpublished listing.
      if (token) (loader as any).setRequestHeader({ Authorization: `Bearer ${token}` })
    } catch { /* anonymous is fine for public models */ }

    const loaded = new Map<string, Loaded>()
    const inFlight = new Set<string>()
    const errors = new Set<string>()
    let shown: string[] = []
    let framedRadius = 0

    const dispose = (root: THREE.Object3D) => root.traverse((o) => {
      const mesh = o as THREE.Mesh
      if (mesh.isMesh) { mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose() }
    })

    const place = (id: string) => {
      const l = loaded.get(id)
      if (!l) return
      const at = latest.current.placement[id] ?? NO_PLACEMENT
      // Turning is about the file's own middle, so it spins on the spot.
      l.pivot.position.set(l.centre.x + at.x, l.centre.y + at.y, l.centre.z + at.z)
      l.pivot.rotation.y = THREE.MathUtils.degToRad(at.turn)
    }

    mover.addEventListener('objectChange', () => {
      const id = latest.current.movingId
      const l = id ? loaded.get(id) : undefined
      if (!id || !l) return
      const round = (n: number) => Math.round(n * 10) / 10
      latest.current.onMove?.(id, {
        x: round(l.pivot.position.x - l.centre.x),
        y: round(l.pivot.position.y - l.centre.y),
        z: round(l.pivot.position.z - l.centre.z),
        turn: latest.current.placement[id]?.turn ?? 0,
      })
    })

    /** Fit the camera when a build first appears, or when it outgrows the view. */
    const frame = () => {
      const box = new THREE.Box3()
      for (const id of shown) {
        const l = loaded.get(id)
        if (l) { l.pivot.updateMatrixWorld(true); box.expandByObject(l.pivot) }
      }
      if (box.isEmpty()) return
      const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3)
      if (framedRadius && radius <= framedRadius * 1.1 && radius >= framedRadius * 0.5) return
      framedRadius = radius
      const dir = camera.position.clone().sub(controls.target).normalize()
      const half = THREE.MathUtils.degToRad(camera.fov / 2)
      const dist = (radius / Math.sin(Math.min(half, Math.atan(Math.tan(half) * camera.aspect)))) * 1.02
      box.getCenter(controls.target)
      camera.near = dist / 100
      camera.far = dist * 20
      camera.position.copy(controls.target).addScaledVector(dir, dist)
      camera.updateProjectionMatrix()
      controls.minDistance = dist * 0.25
      controls.maxDistance = dist * 3
    }

    const load = (id: string, url: string) => {
      inFlight.add(id)
      loader.load(url, (gltf) => {
        inFlight.delete(id)
        if (disposed) { dispose(gltf.scene); return }
        const upright = new THREE.Group()
        tiltQuaternion(pitchDeg, rollDeg, upright.quaternion)
        gltf.scene.traverse((o) => {
          const mesh = o as THREE.Mesh
          // Both sides, because previews have their hidden faces cut away and would show daylight through.
          if (mesh.isMesh) mesh.material = new THREE.MeshStandardMaterial({ color: CLAY, roughness: 0.75, metalness: 0.05, side: THREE.DoubleSide })
        })
        upright.add(gltf.scene)
        upright.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(upright, true)
        const centre = box.getCenter(new THREE.Vector3())
        upright.position.sub(centre)
        const pivot = new THREE.Group()
        pivot.add(upright)
        pivot.visible = false
        scene.add(pivot)
        loaded.set(id, { pivot, centre, box })
        const boxes: Record<string, PartBox> = {}
        for (const [k, l] of loaded) {
          boxes[k] = { min: l.box.min.toArray() as PartBox['min'], max: l.box.max.toArray() as PartBox['max'] }
        }
        latest.current.onBoxes?.(boxes)
        sync()
      }, undefined, () => {
        inFlight.delete(id)
        errors.add(id)
        if (!disposed) sync()
      })
    }

    const sync = () => {
      const wanted = latest.current.parts
      for (const p of wanted) if (!loaded.has(p.id) && !inFlight.has(p.id) && !errors.has(p.id)) load(p.id, p.url)
      const waiting = wanted.some((p) => inFlight.has(p.id))
      const broken = wanted.some((p) => errors.has(p.id))
      setLoading(waiting)
      setFailed(!waiting && broken)
      if (!waiting) {
        shown = wanted.map((p) => p.id).filter((id) => loaded.has(id))
        // Not remembered, so picking the option again retries it.
        for (const p of wanted) errors.delete(p.id)
      }
      const moving = latest.current.movingId
      for (const [id, l] of loaded) {
        l.pivot.visible = shown.includes(id)
        place(id)
        l.pivot.traverse((o) => {
          const mesh = o as THREE.Mesh
          if (mesh.isMesh) (mesh.material as THREE.MeshStandardMaterial).color.setHex(id === moving ? MOVING : CLAY)
        })
      }
      const target = moving && shown.includes(moving) ? loaded.get(moving) : undefined
      if (target) mover.attach(target.pivot)
      else mover.detach()
      if (!waiting && !mover.dragging) frame()
      requestDraw()
    }
    apiRef.current = { sync }
    sync()

    const ro = new ResizeObserver(() => {
      const w = mount.clientWidth, h = mount.clientHeight
      if (!w || !h) return
      renderer.setSize(w, h)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      requestDraw()
    })
    ro.observe(mount)

    return () => {
      disposed = true
      apiRef.current = null
      cancelAnimationFrame(queued)
      ro.disconnect()
      mover.detach()
      mover.dispose()
      controls.dispose()
      draco.dispose()
      for (const l of loaded.values()) dispose(l.pivot)
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [pitchDeg, rollDeg])

  const partsKey = parts.map((p) => `${p.id} ${p.url}`).join('|')
  React.useEffect(() => { apiRef.current?.sync() }, [partsKey, placement, movingId])

  return (
    <div className="relative h-full w-full" role="img" aria-label={`3D view of ${name} with your chosen options`}>
      <div ref={mountRef} className="h-full w-full touch-none" />
      <span className="pointer-events-none absolute left-3 top-3 rounded-full bg-black/45 px-2.5 py-0.5 text-xs font-medium text-white">
        {loading ? 'Loading…' : 'Drag to turn, pinch or scroll to zoom'}
      </span>
      {failed && (
        <p className="absolute inset-x-3 top-10 rounded-md bg-black/70 px-3 py-1.5 text-xs text-white">
          Part of this option couldn&apos;t load. Pick it again to retry.
        </p>
      )}
    </div>
  )
}
