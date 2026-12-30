import React from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { tiltQuaternion } from '../../table-top-terrain-builder/src/core/orientation'
import { NO_PLACEMENT, isHead, type OptionPlacement, type OptionTilt, type ShownPlacement } from '../../utils/modelOptions'
import { disposePreview, headMeshes, loadPreview, previewLoader } from './previewMeshes'

/** A loaded file's extent (mm) once stood upright, before its own nudge. */
export interface PartBox { min: [number, number, number]; max: [number, number, number] }

interface Props {
  name: string
  /** Files to show together, in the position each was exported in. */
  parts: Array<{ id: string; url: string; colour?: string }>
  /** What is on show, e.g. "Turret: Long gun". */
  caption?: string
  /** Files the buyer looks likely to want next, fetched quietly. */
  preload?: Array<{ id: string; url: string }>
  placement: Record<string, ShownPlacement>
  /** The listing's default tilt, so print-oriented files stand upright. */
  pitchDeg: number
  rollDeg: number
  /** Artist setup only: the file with drag arrows on it. */
  movingId?: string | null
  onMove?: (id: string, at: OptionPlacement) => void
  /** Artist setup only: a tilt ring was dragged. `own` = tip just the picked head, not every head on its figure. */
  onTilt?: (tilt: Required<OptionTilt>) => void
  own?: boolean
  /** Artist setup only: a part (or the empty space round them) was clicked. */
  onSelect?: (id: string | null) => void
  onBoxes?: (boxes: Record<string, PartBox>) => void
}

interface Loaded { pivot: THREE.Group; centre: THREE.Vector3; box: THREE.Box3; materials: THREE.MeshStandardMaterial[]; arrivedAt: number }

/** Undoes a head's own tilt, leaving how its figure holds it. */
const ownTilt = (own?: OptionTilt) => new THREE.Quaternion().setFromEuler(
  new THREE.Euler(THREE.MathUtils.degToRad(own?.lean ?? 0), 0, THREE.MathUtils.degToRad(own?.side ?? 0), 'YXZ'))

const CLAY = '#b4b8bd'
const MOVING = '#e0a458'
/** How long a newly picked part takes to settle into place. */
const ARRIVE_MS = 420
/** Seconds for the one slow turn that shows the buyer it moves. */
const INTRO_SECONDS = 14
/** Tilting is a few degrees at a time, so the ring moves the part slower than the pointer. */
const TILT_GAIN = 0.4
/** Pointer travel (px) that still counts as a click. */
const CLICK_SLOP = 5
/** Hand-turned parts settle on a right angle when this close to one (degrees). */
const SQUARE_UP = 3

/**
 * Shows several of a listing's files as one model and swaps files in and out.
 * Each file is fetched the first time it is wanted and kept, so going back to an
 * option is instant. While a new one loads, the last complete build stays up.
 * Lazy-loaded, so three.js is only fetched when someone uses the options.
 */
export default function OptionsViewer({ name, parts, caption, preload, placement, pitchDeg, rollDeg, movingId, onMove, onTilt, own, onSelect, onBoxes }: Props) {
  const mountRef = React.useRef<HTMLDivElement>(null)
  const apiRef = React.useRef<{ sync: () => void } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const [touched, setTouched] = React.useState(false)
  const latest = React.useRef({ parts, preload, placement, movingId, onMove, onTilt, own, onSelect, onBoxes })
  latest.current = { parts, preload, placement, movingId, onMove, onTilt, own, onSelect, onBoxes }

  React.useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    let disposed = false

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    mount.appendChild(renderer.domElement)

    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    // The lights stand still, so turning the camera never needs new shadows.
    renderer.shadowMap.autoUpdate = false

    const calm = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const editing = !!latest.current.onMove

    const scene = new THREE.Scene()
    const pmrem = new THREE.PMREMGenerator(renderer)
    const studio = pmrem.fromScene(new RoomEnvironment(renderer), 0.04)
    pmrem.dispose()
    scene.environment = studio.texture
    const camera = new THREE.PerspectiveCamera(30, mount.clientWidth / Math.max(1, mount.clientHeight), 0.1, 10000)
    camera.position.set(0.75, 0.5, 0.75)
    const key = new THREE.DirectionalLight(0xfff4e6, 2.1)
    key.castShadow = true
    key.shadow.mapSize.set(2048, 2048)
    key.shadow.radius = 3
    const rim = new THREE.DirectionalLight(0xbcd2ff, 1.1)
    scene.add(key, key.target, rim, rim.target)

    const stand = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1.015, 1, 96),
      new THREE.MeshStandardMaterial({ color: '#5a5f67', roughness: 0.9, envMapIntensity: 0.3 }),
    )
    stand.receiveShadow = true
    stand.visible = false
    scene.add(stand)

    // Draw only when something changed: the page stays open while people read.
    let queued = 0
    let lastDraw = 0
    const draw = () => {
      queued = 0
      // Timed, so the opening turn runs at the same speed on every screen.
      const now = performance.now()
      const dt = Math.min(0.1, (now - lastDraw) / 1000)
      lastDraw = now
      if (settle()) requestDraw()
      if ((controls as unknown as { update: (dt: number) => boolean }).update(dt) || controls.autoRotate) requestDraw()
      renderer.render(scene, camera)
    }
    const requestDraw = () => { if (!queued && !disposed) queued = requestAnimationFrame(draw) }

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.enablePan = false
    controls.maxPolarAngle = Math.PI * 0.53
    controls.autoRotateSpeed = 60 / INTRO_SECONDS
    // Sideways swipes turn the model; up and down still scrolls the page on a phone.
    if (!editing) renderer.domElement.style.touchAction = 'pan-y'
    controls.addEventListener('change', requestDraw)
    controls.addEventListener('start', () => { controls.autoRotate = false; setTouched(true) })
    let introTimer = 0

    // Arrows to slide the picked part, and a ring round it to turn it.
    const mover = new TransformControls(camera, renderer.domElement)
    mover.setSpace('world')
    // Keep one arrow each way, grabbed by its tip: the stock handles also cover the middle
    // of the part, so dragging the part itself would have caught an arrow instead.
    for (const set of ['gizmo', 'picker'] as const) {
      const handles = (mover as any)._gizmo[set].translate as THREE.Object3D
      const seen = new Set<string>()
      for (const h of [...handles.children] as THREE.Mesh[]) {
        const axis = new THREE.Vector3(+(h.name === 'X'), +(h.name === 'Y'), +(h.name === 'Z'))
        h.geometry.computeBoundingBox()
        const backwards = h.geometry.boundingBox!.max.dot(axis) < 0.1
        if (h.name.length > 1 || backwards || (set === 'picker' && seen.has(h.name))) { handles.remove(h); h.geometry.dispose(); continue }
        seen.add(h.name)
        if (set === 'picker') {
          h.geometry.dispose()
          h.geometry = new THREE.SphereGeometry(0.13, 12, 8).translate(axis.x * 0.52, axis.y * 0.52, axis.z * 0.52)
        }
      }
    }
    const turner = new TransformControls(camera, renderer.domElement)
    turner.setMode('rotate')
    turner.setSpace('world')
    turner.setSize(1.5)
    Object.assign(turner, { showX: false, showZ: false, showE: false })
    // White, so it doesn't read as part of the green up arrow.
    for (const h of (turner as any)._gizmo.gizmo.rotate.children as THREE.Mesh[]) {
      if (h.name === 'Y') (h.material as THREE.MeshBasicMaterial).color.set('#ffffff')
    }
    // A pink ring tips the part forward or back. It hangs on a stand-in that faces the way the part does, so forward is always its own forward.
    const tipper = new TransformControls(camera, renderer.domElement)
    const hinge = new THREE.Object3D()
    scene.add(hinge)
    tipper.setMode('rotate')
    tipper.setSpace('local')
    tipper.setSize(1.2)
    Object.assign(tipper, { showY: false, showZ: false, showE: false })
    for (const h of (tipper as any)._gizmo.gizmo.rotate.children as THREE.Mesh[]) {
      if (h.name === 'X') (h.material as THREE.MeshBasicMaterial).color.set('#ff8ad8')
    }
    // Slimmer grab zones than stock, or each ring would swallow a good part of the other.
    for (const [ring, axis] of [[turner, 'Y'], [tipper, 'X']] as const) {
      for (const h of (ring as any)._gizmo.picker.rotate.children as THREE.Mesh[]) {
        if (h.name !== axis) continue
        h.geometry.dispose()
        h.geometry = new THREE.TorusGeometry(0.5, 0.05, 4, 48)
        if (axis === 'X') h.geometry.rotateY(Math.PI / 2)
        else h.geometry.rotateX(Math.PI / 2)
      }
    }
    const all = [mover, turner, tipper]
    const dragging = () => all.some((h) => h.dragging)
    for (const handles of all) {
      handles.addEventListener('change', requestDraw)
      handles.addEventListener('dragging-changed', (e: any) => {
        controls.enabled = !e.value
        for (const other of all) if (other !== handles) other.enabled = !e.value
        if (!e.value) sync()
      })
      scene.add(handles as unknown as THREE.Object3D)
    }

    const { loader, draco } = previewLoader()

    const loaded = new Map<string, Loaded>()
    const inFlight = new Set<string>()
    const errors = new Set<string>()
    let shown: string[] = []
    let framedRadius = 0
    const framedCentre = new THREE.Vector3()
    let placed = latest.current.placement
    /** Sprues already taken apart, by address, so its heads share one download. */
    const sprues = new Map<string, Promise<THREE.Mesh[]>>()

    const place = (id: string) => {
      const l = loaded.get(id)
      if (!l) return
      const at: ShownPlacement = placed[id] ?? NO_PLACEMENT
      // Turning is about the file's own middle, so it spins on the spot.
      l.pivot.position.set(l.centre.x + at.x, l.centre.y + at.y, l.centre.z + at.z)
      const rad = THREE.MathUtils.degToRad
      l.pivot.rotation.set(rad(at.lean ?? 0), rad(at.turn), rad(at.side ?? 0), 'YXZ')
      if (at.own) l.pivot.quaternion.multiply(ownTilt(at.own))
    }

    /** Lower newly picked parts into place with a brief glow. True while any is still moving. */
    const settle = () => {
      let busy = false
      for (const [id, l] of loaded) {
        if (!l.arrivedAt) continue
        const t = Math.min(1, (performance.now() - l.arrivedAt) / ARRIVE_MS)
        const left = (1 - t) ** 3
        place(id)
        l.pivot.position.y += framedRadius * 0.12 * left
        for (const m of l.materials) m.emissiveIntensity = 0.35 * left
        if (t < 1) busy = true
        else l.arrivedAt = 0
        renderer.shadowMap.needsUpdate = true
      }
      return busy
    }

    /** Tell the page where the picked part has been put. */
    const report = () => {
      const id = latest.current.movingId
      const l = id ? loaded.get(id) : undefined
      if (!id || !l) return
      const round = (n: number) => Math.round(n * 10) / 10
      const { own, ...at } = latest.current.placement[id] ?? NO_PLACEMENT as ShownPlacement
      const q = l.pivot.quaternion.clone().multiply(ownTilt(own).invert())
      let turn = Math.round(THREE.MathUtils.radToDeg(new THREE.Euler().setFromQuaternion(q, 'YXZ').y))
      const square = Math.round(turn / 90) * 90
      if (turner.dragging && Math.abs(turn - square) <= SQUARE_UP) turn = square
      // Keep to -179..180, so half a turn back is never shown as 270.
      turn = 180 - ((((180 - turn) % 360) + 360) % 360)
      renderer.shadowMap.needsUpdate = true
      latest.current.onMove?.(id, {
        ...at,
        x: round(l.pivot.position.x - l.centre.x),
        y: round(l.pivot.position.y - l.centre.y),
        z: round(l.pivot.position.z - l.centre.z),
        turn: turner.dragging ? turn : at.turn,
      })
    }
    mover.addEventListener('objectChange', report)
    turner.addEventListener('objectChange', report)

    /** The tilt the rings change: the picked head's own, or its figure's (or part's). */
    const tiltOf = (id: string): Required<OptionTilt> => {
      const at: ShownPlacement = latest.current.placement[id] ?? NO_PLACEMENT
      const t = isHead(id) && latest.current.own ? at.own : at
      return { lean: t?.lean ?? 0, side: t?.side ?? 0 }
    }
    const setHinge = (id: string) => {
      const at: ShownPlacement = latest.current.placement[id] ?? NO_PLACEMENT
      const rad = THREE.MathUtils.degToRad
      hinge.position.copy(loaded.get(id)!.pivot.position)
      hinge.quaternion.setFromEuler(isHead(id) && latest.current.own
        ? new THREE.Euler(rad(at.lean ?? 0), rad(at.turn), rad(at.side ?? 0), 'YXZ') : new THREE.Euler(0, rad(at.turn), 0))
      hinge.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rad(tiltOf(id).lean)))
    }
    let tiltFrom = { lean: 0, side: 0, turned: new THREE.Quaternion() }
    tipper.addEventListener('mouseDown', () => {
      const id = latest.current.movingId
      if (id) tiltFrom = { ...tiltOf(id), turned: hinge.quaternion.clone().invert() }
    })
    tipper.addEventListener('objectChange', () => {
      const q = tiltFrom.turned.clone().multiply(hinge.quaternion)
      const by = (v: number) => THREE.MathUtils.radToDeg(2 * Math.atan2(v, q.w)) * TILT_GAIN
      const settle = (n: number) => { const d = Math.round(((n + 540) % 360) - 180); return Math.abs(d) <= 1 ? 0 : THREE.MathUtils.clamp(d, -90, 90) }
      renderer.shadowMap.needsUpdate = true
      latest.current.onTilt?.({ lean: settle(tiltFrom.lean + by(q.x)), side: settle(tiltFrom.side + by(q.z)) })
    })

    // Setup only: click a part to pick it, then drag the part itself to slide it.
    const canvas = renderer.domElement
    const ray = new THREE.Raycaster()
    const aim = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect()
      ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), camera)
    }
    const partUnder = (e: PointerEvent) => {
      aim(e)
      let best: { id: string; point: THREE.Vector3; distance: number } | null = null
      for (const id of shown) {
        const hit = ray.intersectObject(loaded.get(id)!.pivot, true)[0]
        if (hit && (!best || hit.distance < best.distance)) best = { id, point: hit.point, distance: hit.distance }
      }
      return best
    }
    let press: { pointer: number; x: number; y: number; id: string | null; moved: boolean; grab: { plane: THREE.Plane; from: THREE.Vector3; start: THREE.Vector3 } | null } | null = null
    let hoverTimer = 0
    const onDown = (e: PointerEvent) => {
      window.clearTimeout(hoverTimer)
      // A second finger means pinch to zoom, never a click.
      if (press) { press.moved = true; return }
      // The arrows and ring listen first, so by now they have taken the press if it was theirs.
      if (e.button !== 0 || dragging()) return
      const hit = partUnder(e)
      press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, id: hit?.id ?? null, moved: false, grab: null }
      if (!hit || hit.id !== latest.current.movingId) return
      // Slide along the ground, or up and across when looking from the side, where the ground is edge-on.
      const facing = camera.getWorldDirection(new THREE.Vector3())
      const normal = Math.abs(facing.y) > 0.2 ? new THREE.Vector3(0, 1, 0) : facing.setY(0).normalize()
      press.grab = {
        plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, hit.point),
        from: hit.point.clone(),
        start: loaded.get(hit.id)!.pivot.position.clone(),
      }
      controls.enabled = false
      canvas.style.cursor = 'grabbing'
    }
    const onDrag = (e: PointerEvent) => {
      if (!press) {
        // Checking every triangle is slow on big files, so only once the mouse rests.
        window.clearTimeout(hoverTimer)
        if (e.pointerType !== 'mouse' || e.buttons) return
        hoverTimer = window.setTimeout(() => {
          const id = all.some((h) => h.axis) ? latest.current.movingId : partUnder(e)?.id
          canvas.style.cursor = !id ? '' : id === latest.current.movingId ? 'grab' : 'pointer'
        }, 40)
        return
      }
      if (e.pointerId !== press.pointer) return
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) < CLICK_SLOP) return
      press.moved = true
      const l = press.id ? loaded.get(press.id) : undefined
      if (!press.grab || !l) return
      aim(e)
      const to = ray.ray.intersectPlane(press.grab.plane, new THREE.Vector3())
      // Near the horizon a tiny movement would throw the part miles away.
      if (!to || to.distanceTo(press.grab.from) > framedRadius * 4) return
      l.pivot.position.copy(press.grab.start).add(to.sub(press.grab.from))
      report()
    }
    const onRelease = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.pointer) return
      const { id, moved, grab } = press
      press = null
      if (grab) { controls.enabled = true; canvas.style.cursor = 'grab'; sync() }
      if (!moved && e.type === 'pointerup') latest.current.onSelect?.(id)
    }
    if (editing) {
      canvas.addEventListener('pointerdown', onDown)
      canvas.addEventListener('pointermove', onDrag)
      canvas.addEventListener('pointerup', onRelease)
      canvas.addEventListener('pointercancel', onRelease)
    }

    /** Fit the camera when a build first appears, or when it outgrows the view. */
    const frame = () => {
      const box = new THREE.Box3()
      for (const id of shown) {
        const l = loaded.get(id)
        if (l) { l.pivot.updateMatrixWorld(true); box.expandByObject(l.pivot) }
      }
      if (box.isEmpty()) return
      const size = box.getSize(new THREE.Vector3())
      const centre = box.getCenter(new THREE.Vector3())
      const radius = Math.max(size.length() / 2, 1e-3)

      // The stand and lights follow every build, so it always sits on something.
      const across = Math.max(Math.hypot(size.x, size.z) / 2, 1e-3)
      const thick = radius * 0.05
      stand.scale.set(across * 1.06, thick, across * 1.06)
      stand.position.set(centre.x, box.min.y - thick / 2, centre.z)
      stand.visible = true
      key.target.position.copy(centre)
      key.position.copy(centre).add(new THREE.Vector3(-0.75, 1.05, 0.5).multiplyScalar(radius * 2.5))
      rim.target.position.copy(centre)
      rim.position.copy(centre).add(new THREE.Vector3(1, 0.6, -0.8).multiplyScalar(radius * 2))
      const cam = key.shadow.camera
      cam.left = cam.bottom = -radius * 1.25
      cam.right = cam.top = radius * 1.25
      cam.near = radius * 0.5
      cam.far = radius * 6
      cam.updateProjectionMatrix()
      key.shadow.normalBias = radius * 0.004
      renderer.shadowMap.needsUpdate = true

      const moved = centre.clone().sub(framedCentre)
      framedCentre.copy(centre)
      if (framedRadius && radius <= framedRadius * 1.1 && radius >= framedRadius * 0.5) {
        // Each figure in a set can sit somewhere else entirely, so follow it.
        if (moved.length() > radius * 0.4) { camera.position.add(moved); controls.target.add(moved) }
        return
      }
      framedRadius = radius
      const dir = camera.position.clone().sub(controls.target).normalize()
      // Fit the drum the model sweeps as it turns, not a ball round it: vehicles are long and low.
      const tilt = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1))
      const tall = across * Math.sin(tilt) + (size.y / 2) * Math.cos(tilt)
      const half = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
      const dist = Math.max(across / (half * camera.aspect), tall / half) * 1.12 + across * 0.55
      controls.target.copy(centre)
      controls.target.y -= size.y * 0.12
      camera.near = dist / 100
      camera.far = dist * 20
      camera.position.copy(controls.target).addScaledVector(dir, dist)
      camera.updateProjectionMatrix()
      controls.minDistance = dist * 0.25
      controls.maxDistance = dist * 2
    }

    /** Put a file, or one head off a sprue, into the scene, hidden until it is wanted. */
    const add = (id: string, root: THREE.Object3D) => {
      const upright = new THREE.Group()
      const materials: THREE.MeshStandardMaterial[] = []
      // Heads were stood upright when they were taken off the sprue.
      if (!isHead(id)) tiltQuaternion(pitchDeg, rollDeg, upright.quaternion)
      root.traverse((o) => {
        const mesh = o as THREE.Mesh
        if (!mesh.isMesh) return
        // Previews carry the fine detail in a normal map, so that has to come across.
        const from = mesh.material as THREE.MeshStandardMaterial
        const material = new THREE.MeshStandardMaterial({
          color: CLAY,
          normalMap: from.normalMap ?? null,
          roughness: 0.62,
          metalness: 0.08,
          envMapIntensity: 0.32,
          emissive: '#ffffff',
          emissiveIntensity: 0,
          // Both sides, because previews have their hidden faces cut away and would show daylight through.
          side: THREE.DoubleSide,
        })
        if (from.normalMap) material.normalScale.copy(from.normalScale)
        mesh.material = material
        mesh.castShadow = mesh.receiveShadow = true
        materials.push(material)
      })
      upright.add(root)
      upright.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(upright, true)
      // A head turns about its neck, which is already at its origin.
      const centre = isHead(id) ? new THREE.Vector3() : box.getCenter(new THREE.Vector3())
      upright.position.sub(centre)
      const pivot = new THREE.Group()
      pivot.add(upright)
      pivot.visible = false
      scene.add(pivot)
      loaded.set(id, { pivot, centre, box, materials, arrivedAt: 0 })
      const boxes: Record<string, PartBox> = {}
      for (const [k, l] of loaded) {
        boxes[k] = { min: l.box.min.toArray() as PartBox['min'], max: l.box.max.toArray() as PartBox['max'] }
      }
      latest.current.onBoxes?.(boxes)
    }

    const load = (id: string, url: string) => {
      inFlight.add(id)
      const done = (root: THREE.Object3D | undefined) => {
        inFlight.delete(id)
        if (disposed) { if (root) disposePreview(root); return }
        if (root) add(id, root)
        else errors.add(id)
        sync()
      }
      if (!isHead(id)) { loader.load(url, (gltf) => done(gltf.scene), undefined, () => done(undefined)); return }
      let sprue = sprues.get(url)
      if (!sprue) {
        sprue = loadPreview(loader, url).then((root) => headMeshes(root, pitchDeg, rollDeg))
        // Not remembered, so picking the option again retries it.
        sprue.catch(() => sprues.delete(url))
        sprues.set(url, sprue)
      }
      sprue.then((heads) => done(heads[Number(id.split('#')[1])]), () => done(undefined))
    }

    const sync = () => {
      const wanted = latest.current.parts
      for (const p of wanted) if (!loaded.has(p.id) && !inFlight.has(p.id) && !errors.has(p.id)) load(p.id, p.url)
      const waiting = wanted.some((p) => inFlight.has(p.id))
      const broken = wanted.some((p) => errors.has(p.id))
      setLoading(waiting)
      setFailed(!waiting && broken)
      const before = shown
      if (!waiting) {
        // Held back with the rest, so a head doesn't jump to a figure that hasn't arrived.
        placed = latest.current.placement
        shown = wanted.map((p) => p.id).filter((id) => loaded.has(id))
        // Not remembered, so picking the option again retries it.
        for (const p of wanted) errors.delete(p.id)
      }
      const moving = latest.current.movingId
      for (const [id, l] of loaded) {
        l.pivot.visible = shown.includes(id)
        if (l.pivot.visible && before.length && !before.includes(id) && !calm) l.arrivedAt = performance.now()
        place(id)
        const colour = id === moving ? MOVING : wanted.find((p) => p.id === id)?.colour
        if (colour || l.pivot.visible) for (const m of l.materials) m.color.set(colour ?? CLAY)
      }
      const target = moving && shown.includes(moving) ? loaded.get(moving) : undefined
      for (const handles of [mover, turner]) {
        if (!target) handles.detach()
        else if (handles.object !== target.pivot) handles.attach(target.pivot)
      }
      if (!target) tipper.detach()
      else {
        if (!tipper.dragging) setHinge(moving as string)
        if (tipper.object !== hinge) tipper.attach(hinge)
      }
      if (!waiting && !dragging() && !press?.grab) frame()
      if (!waiting) {
        if (shown.length && !before.length && !calm && !editing) {
          controls.autoRotate = true
          introTimer = window.setTimeout(() => { controls.autoRotate = false }, INTRO_SECONDS * 1000)
        }
        for (const p of latest.current.preload ?? []) {
          if (!loaded.has(p.id) && !inFlight.has(p.id) && !errors.has(p.id)) load(p.id, p.url)
        }
      }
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
      window.clearTimeout(introTimer)
      window.clearTimeout(hoverTimer)
      ro.disconnect()
      for (const handles of all) { handles.detach(); handles.dispose() }
      controls.dispose()
      draco.dispose()
      for (const l of loaded.values()) disposePreview(l.pivot)
      stand.geometry.dispose()
      ;(stand.material as THREE.Material).dispose()
      studio.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [pitchDeg, rollDeg])

  const partsKey = parts.map((p) => `${p.id} ${p.url} ${p.colour ?? ''}`).join('|')
  const preloadKey = (preload ?? []).map((p) => p.id).join('|')
  React.useEffect(() => { apiRef.current?.sync() }, [partsKey, preloadKey, placement, movingId, own])

  return (
    <div
      className="relative h-full w-full bg-[radial-gradient(circle_at_50%_38%,#4a5059_0%,#2a2e34_48%,#17191d_100%)]"
      role="img"
      aria-label={`3D view of ${name}${caption ? `, ${caption}` : ''}`}
    >
      <div ref={mountRef} className={`h-full w-full ${onMove ? 'touch-none' : ''}`} />
      {caption && (
        <p className="pointer-events-none absolute left-4 right-28 top-3.5 text-sm font-medium text-white/90">{caption}</p>
      )}
      {loading && (
        <span className="pointer-events-none absolute right-4 top-3.5 flex items-center gap-2 text-xs text-white/80">
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" /> Loading
        </span>
      )}
      <span
        className={`pointer-events-none absolute inset-x-0 bottom-3 text-center text-xs text-white/65 transition-opacity duration-300 ${
          loading || (touched && !onMove) ? 'opacity-0' : ''
        }`}
      >
        {!onMove ? 'Drag to turn it'
          : movingId ? 'Drag the part or an arrow to move it, the white ring to turn it, the pink ring to tilt it'
          : 'Click a part to move it, or drag to look round'}
      </span>
      {failed && (
        <p className="absolute inset-x-4 bottom-3 rounded-md bg-black/70 px-3 py-1.5 text-xs text-white">
          Part of this option couldn&apos;t load. Pick it again to retry.
        </p>
      )}
    </div>
  )
}
