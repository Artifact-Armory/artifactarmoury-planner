// Spare heads printed on one frame (a "sprue"): takes the heads off it, and finds where
// a head goes on a headless figure. Plain geometry, tuned on 28 mm figures.
// Everything here is Y-up and in mm, the way the 3D view shows a file.

export interface Mesh { pos: Float32Array; index: ArrayLike<number> }

/** One head taken off its frame. */
export interface HeadPiece {
  /** Triangles of the original mesh that belong to it. */
  triangles: Uint32Array
  /** The point that sits on a figure's collar: middle of the neck, level with the chin. */
  seat: [number, number, number]
  /** Degrees about the vertical that make it face +Z. */
  turn: number
  /** Degrees to tip it forward so it looks straight ahead: heads are often sculpted chin up. */
  lean: number
}

/** Where a head goes on a figure, and which way it looks (degrees from +Z). */
export interface HeadSocket { x: number; y: number; z: number; turn: number }

/** Give every corner at the same point one number, so touching triangles share it. */
function weld({ pos, index }: Mesh): { corner: Uint32Array; points: Float32Array } {
  const bits = new Int32Array(pos.buffer, pos.byteOffset, pos.length)
  const count = pos.length / 3
  let size = 1024
  while (size < count * 2) size *= 2
  const slots = new Int32Array(size).fill(-1)
  const same = new Uint32Array(count)
  const points = new Float32Array(pos.length)
  let n = 0
  for (let v = 0; v < count; v++) {
    const o = v * 3
    // "+ 0" folds -0 into 0, which have different bits.
    pos[o] += 0; pos[o + 1] += 0; pos[o + 2] += 0
    let h = (Math.imul(bits[o], 73856093) ^ Math.imul(bits[o + 1], 19349663) ^ Math.imul(bits[o + 2], 83492791)) >>> 0
    h = (h ^ (h >>> 15)) & (size - 1)
    for (;;) {
      const at = slots[h]
      if (at < 0) {
        slots[h] = n
        points[n * 3] = pos[o]; points[n * 3 + 1] = pos[o + 1]; points[n * 3 + 2] = pos[o + 2]
        same[v] = n++
        break
      }
      if (points[at * 3] === pos[o] && points[at * 3 + 1] === pos[o + 1] && points[at * 3 + 2] === pos[o + 2]) { same[v] = at; break }
      h = (h + 1) & (size - 1)
    }
  }
  const corner = new Uint32Array(index.length)
  for (let i = 0; i < corner.length; i++) corner[i] = same[index[i]]
  return { corner, points: points.slice(0, n * 3) }
}

interface Blob { roots: number[]; min: number[]; max: number[]; count: number }

const STEP = 0.15

/**
 * Take the heads off a sprue, left to right along it. The frame runs along the bottom, so a
 * level cut is lowered from the top until just before the pieces above it join up.
 * Empty when the file isn't a row of separate heads.
 */
export function splitSprue(mesh: Mesh): HeadPiece[] {
  const { corner, points } = weld(mesh)
  const tris = corner.length / 3
  const n = points.length / 3
  if (!tris) return []
  let bottom = Infinity, top = -Infinity
  for (let v = 0; v < n; v++) { const y = points[v * 3 + 1]; if (y < bottom) bottom = y; if (y > top) top = y }
  const tall = top - bottom

  // Triangles in layers by their lowest corner, highest layer first.
  const from = bottom + 0.3
  const layers = Math.max(1, Math.ceil((tall * 0.65 - 0.3) / STEP))
  const layerOf = new Int32Array(tris)
  const fill = new Uint32Array(layers + 2)
  for (let t = 0; t < tris; t++) {
    const low = Math.min(points[corner[t * 3] * 3 + 1], points[corner[t * 3 + 1] * 3 + 1], points[corner[t * 3 + 2] * 3 + 1])
    // Layer k is on show once the cut is at or below from + k * STEP; -1 is never above any cut.
    const k = Math.min(layers - 1, Math.ceil((low - from) / STEP) - 1)
    layerOf[t] = k
    if (k >= 0) fill[k + 1]++
  }
  for (let k = 0; k < layers; k++) fill[k + 1] += fill[k]
  const order = new Uint32Array(fill[layers])
  const next = fill.slice()
  for (let t = 0; t < tris; t++) if (layerOf[t] >= 0) order[next[layerOf[t]]++] = t

  const parent = new Int32Array(n).map((_, i) => i)
  const find = (v: number) => {
    while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v] }
    return v
  }
  const min = points.slice(), max = points.slice()
  const count = new Uint32Array(n)
  const live = new Set<number>()
  const join = (a: number, b: number) => {
    a = find(a); b = find(b)
    if (a === b) return a
    if (count[a] < count[b]) [a, b] = [b, a]
    parent[b] = a
    count[a] += count[b]
    for (let k = 0; k < 3; k++) {
      if (min[b * 3 + k] < min[a * 3 + k]) min[a * 3 + k] = min[b * 3 + k]
      if (max[b * 3 + k] > max[a * 3 + k]) max[a * 3 + k] = max[b * 3 + k]
    }
    live.delete(b)
    return a
  }

  /** The heads above the present cut, and how many stray pieces are up there with them. */
  const look = (): { heads: Blob[]; stray: number } => {
    const found: Blob[] = []
    for (const r of live) {
      const lo = [min[r * 3], min[r * 3 + 1], min[r * 3 + 2]], hi = [max[r * 3], max[r * 3 + 1], max[r * 3 + 2]]
      if (count[r] > 25 && Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) > 1) found.push({ roots: [r], min: lo, max: hi, count: count[r] })
    }
    const area = (b: Blob) => (b.max[0] - b.min[0]) * (b.max[2] - b.min[2])
    found.sort((a, b) => area(b) * (b.max[1] - b.min[1]) - area(a) * (a.max[1] - a.min[1]))
    // A hat and the head inside it are one.
    const blobs: Blob[] = []
    for (const b of found) {
      const over = blobs.find((q) => {
        const x = Math.min(b.max[0], q.max[0]) - Math.max(b.min[0], q.min[0])
        const z = Math.min(b.max[2], q.max[2]) - Math.max(b.min[2], q.min[2])
        return x > 0 && z > 0 && x * z > 0.5 * area(b)
      })
      if (!over) { blobs.push(b); continue }
      over.roots.push(...b.roots)
      for (let k = 0; k < 3; k++) { over.min[k] = Math.min(over.min[k], b.min[k]); over.max[k] = Math.max(over.max[k], b.max[k]) }
    }
    const isHead = (b: Blob) => {
      const wide = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) / (b.max[1] - b.min[1])
      return b.max[1] > bottom + 0.75 * tall && wide > 0.4 && wide < 2.2
    }
    const heads = blobs.filter(isHead)
    return { heads, stray: blobs.filter((b) => !heads.includes(b) && Math.max(...b.max.map((m, k) => m - b.min[k])) > 2).length }
  }

  let best: { heads: Blob[]; stray: number; cut: number; owner: Int32Array } | null = null
  for (let k = layers - 1; k >= 0; k--) {
    for (let i = fill[k]; i < fill[k + 1]; i++) {
      const t = order[i] * 3
      for (let c = 0; c < 3; c++) if (!count[find(corner[t + c])]) { count[corner[t + c]] = 1; live.add(corner[t + c]) }
      join(join(corner[t], corner[t + 1]), corner[t + 2])
    }
    const { heads, stray } = look()
    // On a tie the lower cut wins: it leaves more neck.
    if (heads.length < 2 || (best && (heads.length < best.heads.length || (heads.length === best.heads.length && stray > best.stray)))) continue
    const owner = new Int32Array(n).fill(-1)
    const which = new Map(heads.flatMap((h, i) => h.roots.map((r) => [r, i] as const)))
    for (let v = 0; v < n; v++) if (count[find(v)]) owner[v] = which.get(find(v)) ?? -1
    best = { heads, stray, cut: from + k * STEP, owner }
  }
  if (!best) return []
  const { heads, cut, owner } = best

  // Left to right along the frame, whichever way it lies.
  const mid = (b: Blob, k: number) => (b.min[k] + b.max[k]) / 2
  const spread = (k: number) => Math.max(...heads.map((h) => mid(h, k))) - Math.min(...heads.map((h) => mid(h, k)))
  const along = spread(0) >= spread(2) ? 0 : 2
  const sorted = heads.map((_, i) => i).sort((a, b) => mid(heads[a], along) - mid(heads[b], along))

  const lists: number[][] = heads.map(() => [])
  for (let i = 0; i < order.length; i++) {
    const t = order[i]
    if (from + layerOf[t] * STEP < cut - 1e-6) continue
    const o = owner[corner[t * 3]]
    if (o >= 0) lists[o].push(t)
  }
  const shapes = sorted.map((i) => {
    const seen = new Set<number>()
    for (const t of lists[i]) for (let c = 0; c < 3; c++) seen.add(corner[t * 3 + c])
    const pts = new Float32Array(seen.size * 3)
    let j = 0
    for (const v of seen) { pts[j++] = points[v * 3]; pts[j++] = points[v * 3 + 1]; pts[j++] = points[v * 3 + 2] }
    // Middle of the neck where it was cut.
    const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity]
    for (let p = 0; p < pts.length; p += 3) {
      if (pts[p + 1] > cut + 0.5) continue
      lo[0] = Math.min(lo[0], pts[p]); hi[0] = Math.max(hi[0], pts[p])
      lo[1] = Math.min(lo[1], pts[p + 2]); hi[1] = Math.max(hi[1], pts[p + 2])
    }
    // The same surface as an even spray of points, so big flat triangles count as much as small ones.
    const spray: number[] = []
    for (const t of lists[i]) {
      const [a, b, c] = [corner[t * 3] * 3, corner[t * 3 + 1] * 3, corner[t * 3 + 2] * 3]
      const side = (p: number, q: number) => Math.hypot(points[p] - points[q], points[p + 1] - points[q + 1], points[p + 2] - points[q + 2])
      const cuts = Math.min(24, Math.max(1, Math.ceil(Math.max(side(a, b), side(b, c), side(c, a)) / 0.15)))
      for (let u = 0; u <= cuts; u++) for (let v = 0; v <= cuts - u; v++) {
        const w = cuts - u - v
        for (let k = 0; k < 3; k++) spray.push((points[a + k] * u + points[b + k] * v + points[c + k] * w) / cuts)
      }
    }
    return { pts, spray, triangles: Uint32Array.from(lists[i]), x: (lo[0] + hi[0]) / 2, z: (lo[1] + hi[1]) / 2 }
  })
  const facing = whichWay(shapes, cut)
  return shapes.map(({ pts, spray, triangles, x, z }) => {
    const chin = cut + chinHeight(pts, x, z, cut, facing)
    return { triangles, seat: [x, chin, z], turn: (-facing * 180) / Math.PI, lean: levelLean(spray, x, z, chin, facing) }
  })
}

/** A level face has its chin this far (degrees) behind the bridge of its nose. */
const FACE_SLOPE = 8
const MAX_LEAN = 35

/** How far to tip a head forward to level its face, from the line between chin and bridge of the nose. */
function levelLean(spray: number[], x: number, z: number, chin: number, facing: number): number {
  const s = Math.sin(facing), c = Math.cos(facing)
  // The profile: how far forward the middle of the face reaches at each height above the chin.
  const reach = new Float32Array(50).fill(-Infinity)
  for (let p = 0; p < spray.length; p += 3) {
    const dx = spray[p] - x, dz = spray[p + 2] - z, k = Math.floor((spray[p + 1] - chin) * 10)
    if (k >= 0 && k < 50 && Math.abs(dx * c - dz * s) < 0.3) reach[k] = Math.max(reach[k], dx * s + dz * c)
  }
  // A gap in the surface shows the back of the head instead: leave that row out.
  const furthest = (from: number, to: number, sign: 1 | -1) => {
    let best = -1
    for (let k = from; k <= to; k++) if (reach[k] > 0 && (best < 0 || sign * reach[k] > sign * reach[best])) best = k
    return best
  }
  const tip = furthest(3, 11, 1), nose = furthest(15, 30, 1)
  if (tip < 0 || nose < 0) return 0
  const bridge = furthest(nose + 5, nose + 14, -1)
  if (bridge < 0) return 0
  const back = (Math.atan2(reach[tip] - reach[bridge], (bridge - tip) / 10) * 180) / Math.PI
  return Math.round(Math.min(MAX_LEAN, Math.max(0, back + FACE_SLOPE)))
}

/** How far above the cut the chin starts to stand out from the neck, looking along `facing` (radians from +Z). */
function chinHeight(pts: Float32Array, x: number, z: number, cut: number, facing: number): number {
  const s = Math.sin(facing), c = Math.cos(facing)
  const reach = new Float32Array(46).fill(-Infinity)
  let neck = -Infinity
  for (let p = 0; p < pts.length; p += 3) {
    const dx = pts[p] - x, dz = pts[p + 2] - z, up = pts[p + 1] - cut
    const ahead = dx * s + dz * c, across = dx * c - dz * s
    if (up < 0.5) neck = Math.max(neck, ahead)
    const k = Math.floor(up * 10)
    if (Math.abs(across) < 1.2 && k >= 0 && k < 46) reach[k] = Math.max(reach[k], ahead)
  }
  for (let k = 4; k < 45; k++) if (reach[k] > neck + 0.8) return k / 10
  return 2
}

type Shape = { spray: number[]; x: number; z: number }

/**
 * Which of the four ways a row of heads looks (radians from +Z). A face is the side with the most
 * going on: eyes, nose and mouth against the plain back of a head, neck guard or neck cloth.
 */
function whichWay(shapes: Shape[], cut: number): number {
  const CELL = 0.25, WIDE = 16, TALL = 20, FROM = 1.5
  const busy = [0, 1, 2, 3].map((q) => {
    const s = Math.round(Math.sin((q * Math.PI) / 2)), c = Math.round(Math.cos((q * Math.PI) / 2))
    const all = shapes.map(({ spray: pts, x, z }) => {
      const depth = new Float32Array(WIDE * TALL).fill(-Infinity)
      for (let p = 0; p < pts.length; p += 3) {
        const dx = pts[p] - x, dz = pts[p + 2] - z
        const i = Math.floor((dx * c - dz * s) / CELL) + WIDE / 2, j = Math.floor((pts[p + 1] - cut - FROM) / CELL)
        if (i < 0 || j < 0 || i >= WIDE || j >= TALL) continue
        depth[j * WIDE + i] = Math.max(depth[j * WIDE + i], dx * s + dz * c)
      }
      let sum = 0, cells = 0
      for (let j = 1; j < TALL - 1; j++) for (let i = 1; i < WIDE - 1; i++) {
        const at = j * WIDE + i, d = depth[at]
        const bend = Math.abs(depth[at - 1] + depth[at + 1] + depth[at - WIDE] + depth[at + WIDE] - 4 * d)
        // A helmet rim or collar is one big step; only count the small shapes.
        if (d > 0 && Number.isFinite(bend)) { sum += Math.min(bend, 0.8); cells++ }
      }
      return cells ? sum / cells : 0
    }).sort((a, b) => a - b)
    return all[all.length >> 1]
  })
  return (busy.indexOf(Math.max(...busy)) * Math.PI) / 2
}

/** Height-map cell (mm). */
const G = 0.12
const RING = 24

/** How far a running figure's neck leans (radians), and how clear a leaning collar has to be. */
const LEAN = Math.PI / 5
const LEAN_SCORE = 1

interface Cup { score: number; at: [number, number, number]; front: number }

/** The surface seen from straight above, as heights on a grid. */
function heightMap(pts: Float32Array, index: ArrayLike<number>) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, low = Infinity, high = -Infinity
  for (let p = 0; p < pts.length; p += 3) {
    x0 = Math.min(x0, pts[p]); x1 = Math.max(x1, pts[p])
    low = Math.min(low, pts[p + 1]); high = Math.max(high, pts[p + 1])
    z0 = Math.min(z0, pts[p + 2]); z1 = Math.max(z1, pts[p + 2])
  }
  x0 -= 1; z0 -= 1
  const w = Math.ceil((x1 + 1 - x0) / G), d = Math.ceil((z1 + 1 - z0) / G)
  const h = new Float32Array(w * d).fill(low)
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3
    const ax = (pts[a] - x0) / G, az = (pts[a + 2] - z0) / G, bx = (pts[b] - x0) / G, bz = (pts[b + 2] - z0) / G
    const cx = (pts[c] - x0) / G, cz = (pts[c + 2] - z0) / G
    const area = (bx - ax) * (cz - az) - (cx - ax) * (bz - az)
    if (Math.abs(area) > 1e-9) {
      const i1 = Math.floor(Math.max(ax, bx, cx) - 0.5), j1 = Math.floor(Math.max(az, bz, cz) - 0.5)
      for (let j = Math.ceil(Math.min(az, bz, cz) - 0.5); j <= j1; j++) for (let i = Math.ceil(Math.min(ax, bx, cx) - 0.5); i <= i1; i++) {
        const px = i + 0.5, pz = j + 0.5
        const u = ((bx - px) * (cz - pz) - (cx - px) * (bz - pz)) / area
        const v = ((cx - px) * (az - pz) - (ax - px) * (cz - pz)) / area
        if (u < 0 || v < 0 || u + v > 1) continue
        const y = u * pts[a + 1] + v * pts[b + 1] + (1 - u - v) * pts[c + 1]
        if (y > h[j * w + i]) h[j * w + i] = y
      }
    }
    for (const q of [a, b, c]) {
      const at = Math.floor((pts[q + 2] - z0) / G) * w + Math.floor((pts[q] - x0) / G)
      if (pts[q + 1] > h[at]) h[at] = pts[q + 1]
    }
  }
  return { h, w, d, x0, z0, low, high }
}

/** Light blur, so carved detail doesn't hide the collar. */
function blur(h: Float32Array, w: number, d: number): Float32Array {
  const k = [-4, -3, -2, -1, 0, 1, 2, 3, 4].map((i) => Math.exp((-i * i) / 4.5))
  const sum = k.reduce((a, b) => a + b, 0)
  const pass = (src: Float32Array, step: number, size: number, other: number, otherStep: number) => {
    const out = new Float32Array(src.length)
    for (let o = 0; o < other; o++) for (let i = 0; i < size; i++) {
      let s = 0
      for (let q = -4; q <= 4; q++) s += k[q + 4] * src[o * otherStep + Math.min(size - 1, Math.max(0, i + q)) * step]
      out[o * otherStep + i * step] = s / sum
    }
    return out
  }
  return pass(pass(h, 1, w, d, w), w, d, w, 1)
}

/** Best round hollow with a rim all the way round it, looking straight down. */
function findCup(pts: Float32Array, index: ArrayLike<number>): Cup | null {
  const { h, w, d, x0, z0, low, high } = heightMap(pts, index)
  const hs = blur(h, w, d)
  const cos = Array.from({ length: RING }, (_, i) => Math.cos((i * 2 * Math.PI) / RING))
  const sin = Array.from({ length: RING }, (_, i) => Math.sin((i * 2 * Math.PI) / RING))
  const floor = low + 0.45 * (high - low)
  const found: Array<{ q: number; i: number; j: number }> = []
  const rise = new Float32Array(RING)
  for (const r of [1.3, 1.6, 1.9, 2.2]) {
    const off = cos.map((c, k) => [Math.round((r * c) / G), Math.round((r * sin[k]) / G)])
    const pad = Math.ceil(r / G) + 1, near = Math.floor((0.8 * r) / G)
    for (let j = pad; j < d - pad; j++) for (let i = pad; i < w - pad; i++) {
      const at = j * w + i, here = hs[at]
      if (here < floor) continue
      let up = 0
      for (let k = 0; k < RING; k++) { rise[k] = hs[at + off[k][1] * w + off[k][0]] - here; if (rise[k] > 0.25) up++ }
      if (up <= 0.8 * RING) continue
      const s = Float32Array.from(rise).sort()
      const mid = (s[RING / 2 - 1] + s[RING / 2]) / 2
      if (mid >= 2.2) continue
      // Even walls: opposite sides alike, so folds and elbows score low.
      let uneven = 0
      for (let k = 0; k < RING / 2; k++) uneven += Math.abs(Math.max(-2, Math.min(2, rise[k])) - Math.max(-2, Math.min(2, rise[k + RING / 2])))
      const q = Math.min(s[6], 1.2) + 0.5 * Math.min(mid, 1.5) - 0.35 * (uneven / (RING / 2))
      if (q < 0.5) continue
      // No deep hole beside it (the gap between an arm and the body).
      let hole = false
      for (let y = -near; y <= near && !hole; y++) for (let x = -near; x <= near; x++) if (h[at + y * w + x] < here - 1.6) { hole = true; break }
      if (!hole) found.push({ q, i, j })
    }
  }
  found.sort((a, b) => b.q - a.q)
  const tried: typeof found = []
  let best: (Cup & { rank: number }) | null = null
  for (const f of found) {
    if (tried.some((t) => Math.hypot(t.i - f.i, t.j - f.j) * G < 1.5)) continue
    tried.push(f)
    if (tried.length > 6) break
    const rim = cos.map((c, k) => {
      let m = -Infinity
      for (let r = 1.2; r < 3.4; r += 0.2) {
        const i = Math.min(w - 1, Math.max(0, Math.trunc(f.i + (r * c) / G))), j = Math.min(d - 1, Math.max(0, Math.trunc(f.j + (r * sin[k]) / G)))
        m = Math.max(m, hs[j * w + i])
      }
      return m
    })
    // The collar is lowest at the throat.
    const dx = (-2 * rim.reduce((s, m, k) => s + m * cos[k], 0)) / RING, dz = (-2 * rim.reduce((s, m, k) => s + m * sin[k], 0)) / RING
    const level = [...rim].sort((a, b) => a - b)[RING / 2]
    let bed = Infinity
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) bed = Math.min(bed, h[(f.j + y) * w + f.i + x])
    const uneven = Math.sqrt(rim.reduce((s, m) => s + (m - level) ** 2, 0) / RING)
    // A lopsided or deep one is a gap between limbs, not a collar.
    if (uneven > 0.85 || level - bed > 2.6) continue
    // The neck has the evenest rim, and is nearer the top than a crooked elbow.
    const rank = f.q - uneven + 0.1 * level
    if (best && best.rank >= rank) continue
    best = { rank, score: f.q, at: [x0 + (f.i + 0.5) * G, level + 0.1, z0 + (f.j + 0.5) * G], front: Math.atan2(dx, dz) }
  }
  return best
}

/**
 * Where a head sits on a figure: the round cup inside its collar. Null when there isn't one,
 * as on a figure that already has its head.
 */
export function findHeadSocket(mesh: Mesh): HeadSocket | null {
  let best: Cup | null = findCup(mesh.pos, mesh.index)
  if (!best) {
    // Someone leaning into a run: look down the neck from each way they could lean.
    const pts = new Float32Array(mesh.pos.length)
    const c = Math.cos(LEAN), s = Math.sin(LEAN)
    for (let k = 0; k < 8; k++) {
      const ux = Math.sin((k * Math.PI) / 4), uz = Math.cos((k * Math.PI) / 4)
      for (let p = 0; p < pts.length; p += 3) {
        const x = mesh.pos[p], y = mesh.pos[p + 1], z = mesh.pos[p + 2]
        const out = x * ux + z * uz, move = out * c - y * s - out
        pts[p] = x + ux * move; pts[p + 1] = out * s + y * c; pts[p + 2] = z + uz * move
      }
      const cup = findCup(pts, mesh.index)
      if (!cup || cup.score < LEAN_SCORE || (best && best.score >= cup.score)) continue
      const [x, y, z] = cup.at
      const out = x * ux + z * uz, move = out * c + y * s - out
      const at: Cup['at'] = [x + ux * move, y * c - out * s, z + uz * move]
      // Nothing stands over a neck, so a hollow under a head or arm isn't one.
      let covered = false
      for (let p = 0; p < mesh.pos.length && !covered; p += 3) {
        covered = mesh.pos[p + 1] > at[1] + 3 && Math.hypot(mesh.pos[p] - at[0], mesh.pos[p + 2] - at[2]) < 4
      }
      if (!covered) best = { score: cup.score, at, front: Math.atan2(ux, uz) }
    }
  }
  if (!best) return null
  const round = (n: number) => Math.round(n * 100) / 100
  return { x: round(best.at[0]), y: round(best.at[1]), z: round(best.at[2]), turn: Math.round((best.front * 180) / Math.PI) }
}
