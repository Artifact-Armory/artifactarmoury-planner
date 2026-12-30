// Spare heads on a sprue: npm run test:heads
import assert from 'node:assert/strict'
import * as THREE from 'three'
import { findHeadSocket, splitSprue, type Mesh } from '../src/utils/headSprue'

const plain = (parts: THREE.BufferGeometry[]): Mesh => {
  const pos: number[] = []
  for (const p of parts) pos.push(...((p.index ? p.toNonIndexed() : p).getAttribute('position').array as Float32Array))
  return { pos: new Float32Array(pos), index: Uint32Array.from({ length: pos.length / 3 }, (_, i) => i) }
}

/** Three heads on necks on a bar, each with a nose and eyes on the given side (degrees from +Z). */
const sprue = (faces: number) => plain([
  new THREE.BoxGeometry(30, 2, 4, 30, 2, 4).translate(0, 1, 0),
  ...[-10, 0, 10].flatMap((x) => [
    new THREE.CylinderGeometry(1.2, 1.2, 4, 24, 12).translate(0, 3.5, 0),
    new THREE.SphereGeometry(2.6, 48, 32).translate(0, 7, 0),
    ...[[0, 6.6], [-0.9, 7.4], [0.9, 7.4], [0, 5.6]].map(([dx, y]) => new THREE.SphereGeometry(0.5, 12, 8).translate(dx, y, 2.4)),
  ].map((g) => g.rotateY(THREE.MathUtils.degToRad(faces)).translate(x, 0, 0))),
])

for (const faces of [0, 90]) {
  const heads = splitSprue(sprue(faces))
  assert.equal(heads.length, 3, 'one piece per head')
  heads.forEach((h, i) => {
    assert.ok(Math.abs(h.seat[0] - (i - 1) * 10) < 0.3, 'in order along the bar, seated on the neck')
    assert.equal(Math.round(h.turn + faces), 0, 'turned to face +Z')
  })
}

// A body with a round collar standing 1.4 mm proud of its neck hole, away from the origin.
const body = (collar: boolean) => plain([
  new THREE.CylinderGeometry(4, 5, 20, 48, 10).translate(50, 10, -20),
  ...(collar ? [new THREE.TorusGeometry(2.1, 0.7, 12, 48).rotateX(Math.PI / 2).translate(50, 20.7, -20)] : []),
])
const neck = findHeadSocket(body(true))
assert.ok(neck && Math.hypot(neck.x - 50, neck.z + 20) < 0.4 && Math.abs(neck.y - 21.3) < 0.6, 'neck found in the collar')
assert.equal(findHeadSocket(body(false)), null, 'no neck on a plain top')
console.log('heads: all checks passed')
