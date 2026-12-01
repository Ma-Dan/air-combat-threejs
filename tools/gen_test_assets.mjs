//Generates tiny test assets so the loading pipeline is verifiable before the
//real converter lands:
//  public/assets/game/TEST_f22a.glb      — box+cone "body" mesh, glTF 2.0 binary
//  public/assets/game/params/f22a.json   — decoded flight params from the fallbacks
//Run: node tools/gen_test_assets.mjs

import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

//node shim: GLTFExporter uses FileReader to read back its Blob (no textures
//here, so this minimal shim is sufficient)
if (typeof globalThis.FileReader === 'undefined') {
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then(b => {
        this.result = b;
        this.onloadend?.();
      });
    }
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'public', 'assets', 'game');
mkdirSync(join(outDir, 'params'), { recursive: true });
mkdirSync(join(outDir, 'ms30'), { recursive: true });

//--- TEST_f22a.glb: box fuselage + cone nose + wings, one "body" mesh ----------

const group = new THREE.Group();
group.name = 'TEST_f22a';
const mat = new THREE.MeshStandardMaterial({ color: 0x9aa5b0, metalness: 0.5, roughness: 0.5 });
const body = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.5, 16), mat);
const nose = new THREE.Mesh(new THREE.ConeGeometry(1.6, 6, 8), mat);
nose.rotation.x = Math.PI / 2; //point +Z forward
nose.position.z = 11;
const wing = new THREE.Mesh(new THREE.BoxGeometry(13, 0.4, 4.5), mat);
wing.position.z = -2;
const tail = new THREE.Mesh(new THREE.BoxGeometry(6, 0.3, 2.5), mat);
tail.position.set(0, 1.5, -7);
//merge visual parts under one named "body" mesh so getObjectByName('body') hits
body.add(nose, wing, tail);
body.name = 'body';
group.add(body);

const exporter = new GLTFExporter();
const glb = await exporter.parseAsync(group, { binary: true });
const glbPath = join(outDir, 'TEST_f22a.glb');
writeFileSync(glbPath, Buffer.from(glb));
console.log('wrote', glbPath, `(${glb.byteLength ?? glb.length} bytes)`);

//--- params/f22a.json: the physics fallback values ------------------------------

const params = {
  move: {
    speed: { speedMax: 2850, speedCruising: 600, speedStall: 160, speedMin: 150 },
    accel: { acceleR: 2.4, deceleR: 9.5, thrustMinWait: 3.0, powerAfterBurnerR: 1.5 },
  },
  rot: {
    rotStallR: 5.0,
    pitchUpDownR: 0.8,
    addRotR: [8.5, 8.0, 6.5],
    decRotR: [3.0, 2.5, 3.5],
  },
  rotgraph: {
    speedKeys: [0, 300, 346, 600, 1000, 1400, 1800, 2200, 2850, 3000],
    speedRot: [
      [60, 16, 90], [150, 45, 160], [200, 62, 220], [260, 80, 240],
      [290, 95, 250], [300, 105, 255], [295, 100, 250], [285, 98, 245],
      [295, 102, 248], [300, 105, 250],
    ],
    rotGravR: Array.from({ length: 10 }, () => [5.0, 3.0, 0.0]),
  },
  raw: [2850, 600, 160, 150, 2.4, 9.5, 3.0, 1.5, 5.0, 0.8,
        8.5, 8.0, 6.5, 3.0, 2.5, 3.5],
};
const jsonPath = join(outDir, 'params', 'f22a.json');
writeFileSync(jsonPath, JSON.stringify(params, null, 2));
console.log('wrote', jsonPath);

//--- ms30 test heightfield (bonus: exercises the terrain path) -----------------

{
  const dim = 256, world = 40000;
  const h = new Float32Array(dim * dim);
  const half = world / 2;
  for (let z = 0; z < dim; z++) {
    for (let x = 0; x < dim; x++) {
      const wx = x / (dim - 1) * world - half;
      const wz = z / (dim - 1) * world - half;
      h[z * dim + x] = 400 * Math.sin(wx / 6000) * Math.cos(wz / 5000) +
        150 * Math.sin((wx + wz) / 2500);
    }
  }
  const binPath = join(outDir, 'ms30', 'heightfield.bin');
  writeFileSync(binPath, Buffer.from(h.buffer));
  writeFileSync(join(outDir, 'ms30', 'heightfield.json'), JSON.stringify({
    location_size: 16, world_size: world, min_height: -550, max_height: 550,
  }));
  console.log('wrote', binPath, `(${dim}x${dim} float32) + heightfield.json`);
}
