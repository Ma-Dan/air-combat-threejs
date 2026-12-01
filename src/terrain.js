//Terrain heightfield — exact port of world::get_height (phys/physics.cpp
//422-497) over the engine's patch layout.
//
//heightfield.bin is NOT a square grid: it is 29 unique 65×65 float32 patches
//(122526 floats) indexed by a 16×16 uint8 patch-id table (ms30/patches.bin,
//exported from Map/ms30.fhm chunk 4). Addressing (engine constants:
//location_size=16, quad_size=1024, quad_frags=8, subquads_per_quad=8,
//hpw=65, hpatch_size=128, base=65536):
//   idx = int(x+base)/128; bounds idx<0 or idx+1>=1024 → 0
//   patch = patches[idx_z/64 * 16 + idx_x/64]
//   h = heights + patch*65*65 + (idx_x/8 - px*8 + (idx_z/8 - pz*8)*65)*8
//   bilinear at idx%8 with k = (x+base)/128 - idx; sentinel (<-9000) → 0

import * as THREE from 'three';

const LOCATION_SIZE = 16;
const QUAD_FRAGS = 8;
const SUBQUADS = 8;
const HPW = QUAD_FRAGS * SUBQUADS + 1;              // 65 samples per patch
const HPATCH = 1024 / SUBQUADS;                      // 128 m per sample
const BASE = (LOCATION_SIZE / 2) * 1024 * QUAD_FRAGS; // 65536
const SUB_AXIS = LOCATION_SIZE * QUAD_FRAGS * SUBQUADS; // 1024
const PATCH_VERTS = HPW * HPW;                      // 65*65 floats per patch

export class Terrain {
  constructor(baseUrl = '/assets/game/ms30') {
    this.baseUrl = baseUrl;
    this.heights = null; //Float32Array (all patches, raw order)
    this.patches = null; //Uint8Array 16*16 patch ids
  }

  async load() {
    try {
      const jsonRes = await fetch(`${this.baseUrl}/heightfield.json`);
      if (!jsonRes.ok) throw new Error('no heightfield.json');
      this.meta = await jsonRes.json();
      const [binRes, patchRes] = await Promise.all([
        fetch(`${this.baseUrl}/heightfield.bin`),
        fetch(`${this.baseUrl}/${this.meta.patches || 'patches.bin'}`),
      ]);
      if (!binRes.ok) throw new Error('no heightfield.bin');
      if (!patchRes.ok) throw new Error('no patches.bin');
      this.heights = new Float32Array(await binRes.arrayBuffer());
      this.patches = new Uint8Array(await patchRes.arrayBuffer());
      const npatch = new Set(this.patches).size;
      console.log(`terrain: ${npatch} patches of ${HPW}x${HPW} @ ${HPATCH}m, world ${this.meta.world_size}m`);
    } catch (e) {
      console.warn('terrain: heightfield unavailable (' + e.message + '), flat 0');
      this.heights = null;
    }
    return this;
  }

  //engine world::get_height (physics.cpp:425-465), include_objects=false
  getHeight(x, z) {
    const h = this.heights, p = this.patches;
    if (!h || !p) return 0;
    const tx = x + BASE, tz = z + BASE;
    //C++ int truncation then int division (== trunc of the quotient)
    const idx_x = Math.trunc(tx / HPATCH);
    const idx_z = Math.trunc(tz / HPATCH);
    if (idx_x < 0 || idx_x + 1 >= SUB_AXIS) return 0;
    if (idx_z < 0 || idx_z + 1 >= SUB_AXIS) return 0;
    const pidx_x = (idx_x / (QUAD_FRAGS * SUBQUADS)) | 0;
    const pidx_z = (idx_z / (QUAD_FRAGS * SUBQUADS)) | 0;
    const pid = p[pidx_z * LOCATION_SIZE + pidx_x];
    const qidx_x = ((idx_x / SUBQUADS) | 0) - pidx_x * QUAD_FRAGS;
    const qidx_z = ((idx_z / SUBQUADS) | 0) - pidx_z * QUAD_FRAGS;
    const hoff = pid * PATCH_VERTS + (qidx_x + qidx_z * HPW) * SUBQUADS;
    const hidx_x = idx_x % SUBQUADS;
    const hidx_z = idx_z % SUBQUADS;
    const kx = tx / HPATCH - idx_x;
    const kz = tz / HPATCH - idx_z;
    const h00 = h[hoff + hidx_x + hidx_z * HPW];
    const h10 = h[hoff + hidx_x + 1 + hidx_z * HPW];
    const h01 = h[hoff + hidx_x + (hidx_z + 1) * HPW];
    const h11 = h[hoff + hidx_x + 1 + (hidx_z + 1) * HPW];
    const a = h00 + (h10 - h00) * kx;
    const b = h01 + (h11 - h01) * kx;
    const height = a + (b - a) * kz;
    return height < -9000 ? 0 : height;
  }

  //build a renderable mesh by sampling getHeight per vertex (fallback when
  //ms30/terrain.glb is missing) — `step` samples per axis
  buildMesh(step = 4) {
    if (!this.heights) return null;
    const n = SUB_AXIS / step;
    if (n < 2) return null;
    const size = LOCATION_SIZE * 1024 * QUAD_FRAGS; // 131072 m
    const geo = new THREE.PlaneGeometry(size, size, n, n);
    geo.rotateX(-Math.PI / 2); //XZ plane, +Y up
    const pos = geo.attributes.position;
    for (let k = 0; k < pos.count; k++) {
      //after rotateX(-90°) the original +y maps to -z
      pos.setZ(k, this.getHeight(pos.getX(k), -pos.getY(k)));
    }
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: 0x5a6b4f, roughness: 0.95, metalness: 0 });
    return new THREE.Mesh(geo, mat);
  }
}
