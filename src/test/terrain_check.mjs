//Terrain heightfield check — runnable with: node src/test/terrain_check.mjs
//Cross-checks src/terrain.js getHeight against an independent restatement of
//world::get_height (phys/physics.cpp:425-465) written from the C++ below,
//over the real public/assets/game/ms30 patches.bin + heightfield.bin.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Terrain } from '../terrain.js';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../public/assets/game/ms30');
const hb = readFileSync(resolve(dir, 'heightfield.bin'));
const heights = new Float32Array(hb.buffer, hb.byteOffset, hb.byteLength >> 2);
const pb = readFileSync(resolve(dir, 'patches.bin'));
const patches = new Uint8Array(pb.buffer, pb.byteOffset, pb.byteLength);

//Independent reference — restated directly from the C++:
//  hpatch_size = 1024/8 = 128; base = 16/2*1024*8 = 65536
//  idx_x = int(x+base)/128; bounds idx<0 or idx+1>=1024 -> 0
//  patch = m_height_patches[idx_z/64 * 16 + idx_x/64]
//  h = &m_heights[patch*65*65 + (idx_x/8 - px*8 + (idx_z/8 - pz*8)*65)*8]
//  bilinear at idx%8, k = (x+base)/128 - idx; < -9000 -> 0
// (straight implementation, no tricks)
function ref(x, z) {
  const HPATCH = 128;
  const tx = x + 65536, tz = z + 65536;
  const ix = Math.trunc(Math.trunc(tx) / HPATCH);
  const iz = Math.trunc(Math.trunc(tz) / HPATCH);
  if (ix < 0 || ix + 1 >= 1024 || iz < 0 || iz + 1 >= 1024) return 0;
  const px = Math.floor(ix / 64), pz = Math.floor(iz / 64);
  const pid = patches[pz * 16 + px];
  const qx = Math.floor(ix / 8) - px * 8;
  const qz = Math.floor(iz / 8) - pz * 8;
  const h0 = pid * 4225 + (qx + qz * 65) * 8;
  const hx = ix % 8, hz = iz % 8;
  const kx = tx / HPATCH - ix, kz = tz / HPATCH - iz;
  const a = heights[h0 + hx + hz * 65], b = heights[h0 + hx + 1 + hz * 65];
  const c = heights[h0 + hx + (hz + 1) * 65], d = heights[h0 + hx + 1 + (hz + 1) * 65];
  const h = (a + (b - a) * kx) * (1 - kz) + (c + (d - c) * kx) * kz;
  return h < -9000 ? 0 : h;
}

//--- load terrain.js (bypass fetch; inject buffers directly) ---------------

const terrain = new Terrain('x');           // invalid URL on purpose
terrain.heights = heights;
terrain.patches = patches;

//--- sample points -----------------------------------------------------------

const pts = [];
pts.push([-6188.55, 7416.41]);              // mission spawn
for (let p = 0; p < 16; p++) {             // every patch column/row
  pts.push([-65536 + p * 4096 + 64, -65536 + 64]);       // along z axis row
  pts.push([-65536 + 64, -65536 + p * 4096 + 64]);       // along x axis col
}
for (let i = 0; i < 500; i++) {             // random in-bounds
  pts.push([(Math.random() * 260000 - 130000), (Math.random() * 260000 - 130000)]);
}
for (const o of [-70000, 70000, -131073, 131073]) {     // out of bounds
  pts.push([o, 1234.5], [4321.5, o]);
}

let n = 0, maxDiff = 0;
for (const [x, z] of pts) {
  const a = terrain.getHeight(x, z);
  const b = ref(x, z);
  const d = Math.abs(a - b);
  maxDiff = Math.max(maxDiff, d);
  assert.ok(d < 1e-4, `mismatch at (${x}, ${z}): terrain=${a} ref=${b}`);
  n++;
}
console.log(`terrain_check: ${n} samples match reference (max diff ${maxDiff.toExponential(2)})`);

// out-of-bounds must be exactly 0
for (const [x, z] of [[-70000, 0], [70000, 0], [0, -70000], [0, 70000]]) {
  assert.strictEqual(terrain.getHeight(x, z), 0, `oob should be 0 at ${x},${z}`);
}
console.log('terrain_check: out-of-bounds samples return 0');

//--- alignment invariant: objects.glb instances sit on the terrain ----------

const ob = readFileSync(resolve(dir, 'objects.glb'));
const jlen = ob.readUInt32LE(12);
const odoc = JSON.parse(ob.slice(20, 20 + jlen).toString());
const diffs = [];
for (const n of odoc.nodes) {
  if (!n.translation) continue;
  diffs.push(n.translation[1] - terrain.getHeight(n.translation[0], n.translation[2]));
}
diffs.sort((a, b) => a - b);
const med = diffs.length % 2 ? diffs[(diffs.length - 1) / 2]
  : (diffs[diffs.length / 2 - 1] + diffs[diffs.length / 2]) / 2;
const within5 = diffs.filter(d => Math.abs(d) <= 5).length;
console.log(`terrain_check: alignment over ${diffs.length} instances — median(y - h) = ${med.toFixed(3)} m, within +-5 m: ${(100 * within5 / diffs.length).toFixed(1)}%`);
assert.ok(Math.abs(med) <= 1, `median offset ${med} exceeds +-1 m`);
assert.ok(within5 / diffs.length >= 0.9, 'fewer than 90% of instances within +-5 m');
