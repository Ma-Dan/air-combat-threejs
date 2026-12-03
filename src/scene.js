//Scene setup: sky, sun, ocean, aircraft + terrain loading with graceful
//fallbacks. Prefers the real contract assets, then TEST_* generated ones, then
//placeholder geometry.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

//Model-space correction: the engine (and this port) flies +Z forward, +Y up.
//If a converted glb mesh comes in rotated, tweak ONLY this constant.
//Model-space fixes per aircraft (game files face +Z with centered origins;
//the Sketchfab museum scans face arbitrary directions and sit on the ground):
// {quat: orientation fix, yOff: vertical re-center}
const MODEL_FIXES = {
  f22a: { quat: new THREE.Quaternion(), yOff: 0 },
  typhoon: { quat: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI), yOff: -2.6, gearY: 1.15 }, //nose -Z → flip; museum scan, gear deployed
  f15a: { quat: new THREE.Quaternion(), yOff: -2.8, gearY: 1.05 }, //nose +Z ✓, origin at wheels
};
//mission-data unit types → visual model (copyright-clean replacements)
const UNIT_VISUALS = {
  f15c: 'f15a',
  f15m: 'f15a',
  f14d: 'typhoon', //allies: no clean F-14 model — use the player's Typhoon
};

//Remove deployed landing gear from a museum scan: the gear (wheels, struts,
//doors) is FUSED into the photogrammetric mesh, so drop every triangle
//ENTIRELY below the belly plane (model-space y < fix.gearY). Run BEFORE
//the fix quat/offset are applied (root transform still identity).
function removeGear(model, yMax) {
  const v = new THREE.Vector3();
  let dropped = 0;
  model.updateMatrixWorld(true);
  model.traverse(o => {
    if (!o.isMesh || !o.geometry || !o.geometry.index) return;
    const g = o.geometry, pos = g.attributes.position;
    const idx = g.index.array;
    const keep = [];
    for (let i = 0; i < idx.length; i += 3) {
      let below = true;
      for (let k = 0; k < 3; k++) {
        v.fromBufferAttribute(pos, idx[i + k]).applyMatrix4(o.matrixWorld);
        if (v.y > yMax) { below = false; break; }
      }
      if (below) dropped++;
      else keep.push(idx[i], idx[i + 1], idx[i + 2]);
    }
    if (keep.length < idx.length) {
      g.setIndex(keep);
      g.index.needsUpdate = true;
    }
  });
  if (dropped) console.log('scene: gear triangles removed:', dropped);
  return model;
}

function applyModelFix(model, name) {
  const fix = MODEL_FIXES[name] || MODEL_FIXES.f22a;
  if (fix.gearY !== undefined) removeGear(model, fix.gearY);
  model.quaternion.copy(fix.quat);
  model.position.y = fix.yOff;
  return model;
}
export const CORRECTION_QUAT = new THREE.Quaternion(); //legacy (f22a identity)

const ASSETS = '/assets/game';

//Default sky params when ms30/sky.json is unavailable (values converted from
//the game's mapset_ms30 + sph_ms30.sph — see tools/convert.py convert_sky).
const SKY_DEFAULTS = {
  sun_dir: [0.262, 0.64279, 0.71985],
  sun_flare_size: 150,
  colors: {
    top: [107, 117, 126],
    horizon: [117, 133, 138],
    fog: [125, 133, 135],
  },
};

const SUN_DISTANCE = 28000; //inside the 30000 sky dome

//Ground detail: the engine's terrain shader (ios/pack/shaders/land.nsh)
//multiplies a high-frequency detail layer into the base color:
//   detail_tc = gl_Vertex.xz * 0.01;   (one detail tile per 100 m)
//   detail = texture2D(detail_map, detail_tc) * 0.5 + vec4(0.5);
//   base.rgb *= detail.rgb;
//detail_map = Map/detail_ms30.nut (exported as ms30/detail.png). This is
//applied in _applyTerrainDetail below on top of the real per-quad atlas UVs.
export const TERRAIN_DETAIL_SCALE = 0.01;

//Clouds: the engine's real cloud field (clouds.json from
//Effect/ms30/cloud_ms30.BDD placements + ObjCloud/Level2_[A-E].BOC puff
//geometries), rendered as a faithful port of renderer/clouds.cpp +
//shaders/clouds.nsh / clouds_hi_flat.nsh. Fallback: no cloud layer if the
//converted data is missing.
//Procedural fictional maps (e.g. ct01 from tools/gen_city.py) ship a
//schema-compatible clouds.json with "atlas": "game" — the puff atlas
//textures are the game's copyrighted data and are NOT shipped with them, so
//the cloud mesh is skipped for any map that doesn't own its atlas.
const CLOUD_RENDER_ORDER = 20;

function loadGLB(loader, url) {
  return new Promise((resolve, reject) => loader.load(url, resolve, undefined, reject));
}
async function tryLoadGLB(loader, urls) {
  for (const url of urls) {
    try {
      const gltf = await loadGLB(loader, url);
      console.log('scene: loaded', url);
      return gltf;
    } catch (e) { /* try next */ }
  }
  return null;
}

export function placeholderAircraftMesh() {
  //improved cone placeholder: pointed nose, flat tail
  const g = new THREE.ConeGeometry(3, 22, 6);
  g.rotateX(Math.PI / 2); //cone points +Z (forward)
  const body = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0x8a93a0, roughness: 0.5, metalness: 0.6 }));
  const wing = new THREE.Mesh(
    new THREE.BoxGeometry(14, 0.4, 5),
    body.material
  );
  wing.position.set(0, 0, -1);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(7, 0.3, 3), body.material);
  tail.position.set(0, 1, -8);
  const group = new THREE.Group();
  group.add(body, wing, tail);
  return group;
}

//Mission unit placeholder: smaller wedge, tinted by team (enemies red-tinted,
//allies blue-gray). Real glbs load through loadUnitModel and replace this.
export function unitPlaceholderMesh(team = 'enemy') {
  const enemy = team === 'enemy';
  const color = enemy ? 0x9a4b45 : 0x5a6f85;
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.45 });
  const g = new THREE.ConeGeometry(1.8, 14, 5);
  g.rotateX(Math.PI / 2);
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, mat));
  const wing = new THREE.Mesh(new THREE.BoxGeometry(9, 0.3, 3.5), mat);
  wing.position.set(0, 0, -1);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(4, 0.25, 2), mat);
  tail.position.set(0, 0.7, -5.5);
  group.add(wing, tail);
  return group;
}

//Sun glow texture — the engine's sun.nsh IGNORES its texture and draws a
//procedural falloff: alpha = pow(max(1-dot(tc,tc),0), 10) on a quad that is
//±0.3 in NDC (fixed screen size). Replicate with a generated radial map.
function sunGlowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(256, 256);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const dx = x / 127.5 - 1, dy = y / 127.5 - 1;
      const a = Math.pow(Math.max(1 - (dx * dx + dy * dy), 0), 10) * 255;
      const i = (y * 256 + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
      img.data[i + 3] = a;
    }
  }
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildSky(scene) {
  const geo = new THREE.SphereGeometry(30000, 24, 12);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x2e63a8) },
      horizonColor: { value: new THREE.Color(0xa8c4e0) },
      groundColor: { value: new THREE.Color(0x5a6b4f) },
    },
    vertexShader: `
      varying vec3 vDir;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `
      uniform vec3 topColor; uniform vec3 horizonColor; uniform vec3 groundColor;
      varying vec3 vDir;
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        float h = vDir.y;
        vec3 c = h > 0.0
          ? mix(horizonColor, topColor, pow(min(h * 1.6, 1.0), 0.7))
          : mix(horizonColor, groundColor, pow(min(-h * 3.0, 1.0), 0.5));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  const sky = new THREE.Mesh(geo, mat);
  sky.frustumCulled = false;
  sky.renderOrder = -100; //draw first; sun/clouds layer on top
  scene.add(sky);

  //sun: procedural glow (engine sun.nsh — the sun.nut texture is loaded but
  //never sampled; the shader is a pure pow(1-r²,10) falloff, additive)
  const sun = new THREE.Sprite(new THREE.SpriteMaterial({
    map: sunGlowTexture(),
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  }));
  sun.renderOrder = -90;
  scene.add(sun);

  const sunLight = new THREE.DirectionalLight(0xfff2e0, 3.0);
  scene.add(sunLight);
  //lower ambient (was 0.7 — killed tree crown lit/shade contrast = 'cotton')
  //+ hemisphere fill: sky blue from above, warm ground bounce from below
  scene.add(new THREE.AmbientLight(0x8899aa, 0.25));
  scene.add(new THREE.HemisphereLight(0x7a9ac8, 0x8a9a7a, 0.35));
  scene.fog = new THREE.Fog(0xa8c4e0, 5000, 28000);
  return { sky, sun, sunLight };
}

//Clouds: faithful port of renderer/clouds.cpp + shaders/clouds.nsh.
//Obj-cloud puffs (1191 placements × 5 BOC geometries) become one merged
//billboard mesh with the engine's per-entry atlas UVs, sun-keyed fake-normal
//lighting (n = normalize(pos.x, 1, pos.z)) and ambient height gradient.
//Hi-flat sheets (58 × 30 km quads) follow camera altitude at ~13 km using
//FlatCloud atlas quadrants, camera-relative-shrunk — exactly the engine's model.
async function buildClouds(scene, renderer, sunDir, cloudsJson, mapName = 'ms30') {
  const p = cloudsJson.params;
  const rgb = (c, k = 1 / 255) => new THREE.Vector3(c[0] * k, c[1] * k, c[2] * k);
  const intensity = p.intensity;
  const ambUp = rgb(p.ambient_upper).multiplyScalar(p.ambient_power * intensity);
  const ambLow = rgb(p.ambient_lower).multiplyScalar(p.ambient_power * intensity);
  const diff = rgb(p.diffuse_color).multiplyScalar(p.diffuse_power * intensity);
  const lightDir = sunDir.clone().negate(); //engine: -sky.sun_dir
  //mapset OBJ_Upper/Lower (2100/800) are WORLD METERS — the engine shader's
  //defaults (2082/782) are on the same scale, so no unit conversion
  const gradUpper = p.obj_gradient[0], gradLower = p.obj_gradient[1];
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  //--- obj clouds: merged billboard geometry ---------------------------------
  const atlas = new THREE.TextureLoader().load(`${ASSETS}/${mapName}/cloud_obj.png`);
  atlas.colorSpace = THREE.SRGBColorSpace;
  //nya uploads DDS rows as-is (v=0 = image top row); three.js defaults to
  //flipY=true (v=0 = bottom) — the opposite. All engine UV math assumes the
  //nya convention, so upload unflipped.
  atlas.flipY = false;
  //atlas windows have no padding: mipmaps average across window gaps at
  //distance and surface faint square blocks. The engine samples these
  //textures unfiltered — keep plain linear sampling (no mips, no aniso).
  atlas.generateMipmaps = false;
  atlas.minFilter = THREE.LinearFilter;
  atlas.magFilter = THREE.LinearFilter;
  const DIRS = [[-1, -1], [-1, 1], [1, 1], [-1, -1], [1, 1], [1, -1]];
  const CENTER_Y = p.altitudes.obj; //engine draw_obj: fixed height uniform

  const verts = [], centers = [], dirSizes = [], uvMain = [], uvDetail = [];
  cloudsJson._counter = 0;
  for (const c of cloudsJson.obj) {
    //engine: level = cloud index % 5 (clouds.cpp draw_obj — ToDo in original)
    const level = cloudsJson.levels[cloudsJson._counter % cloudsJson.levels.length];
    cloudsJson._counter++;
    const center = [c[0], CENTER_Y, c[1]];
    for (const e of level.entries) {
      //6 verts per billboard quad — exactly the engine's vertex layout
      for (const [dx, dy] of DIRS) {
        verts.push(e.pos[0], e.pos[1], e.pos[2]);
        centers.push(center[0], center[1], center[2]);
        dirSizes.push(dx, dy, e.size);
        //engine vertex tc (clouds.cpp:70-80): tc = dir*0.5+0.5;
        //tc.y = 1.0 - tc.y (V-flip BEFORE the atlas window mapping);
        //main = tc*tc[2]+tc[0..1];
        //detail = (tc*tc[5] + 0.5)*0.01 + tc[3..4] (+0.5 INSIDE, engine
        //weird_detail_tc_multiply)
        const ux = dx * 0.5 + 0.5, uy = 1.0 - (dy * 0.5 + 0.5);
        const tc = e.tc;
        uvMain.push(ux * tc[2] + tc[0], uy * tc[2] + tc[1]);
        uvDetail.push((ux * tc[5] + 0.5) * 0.01 + tc[3], (uy * tc[5] + 0.5) * 0.01 + tc[4]);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('aCenter', new THREE.Float32BufferAttribute(centers, 3));
  geo.setAttribute('aDirSize', new THREE.Float32BufferAttribute(dirSizes, 3));
  geo.setAttribute('aUvMain', new THREE.Float32BufferAttribute(uvMain, 2));
  geo.setAttribute('aUvDetail', new THREE.Float32BufferAttribute(uvDetail, 2));

  const objMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      map: { value: atlas },
      cameraPos: { value: new THREE.Vector3() },
      lightDir: { value: lightDir },
      diff: { value: diff },
      ambUp: { value: ambUp },
      ambLow: { value: ambLow },
      gradUpper: { value: gradUpper },
      gradLower: { value: gradLower },
      diffuseMin: { value: p.diffuse_min },
    },
    vertexShader: `
      attribute vec3 aCenter; attribute vec3 aDirSize;
      attribute vec2 aUvMain; attribute vec2 aUvDetail;
      uniform vec3 cameraPos; uniform vec3 lightDir;
      uniform vec3 diff, ambUp, ambLow;
      uniform float gradUpper, gradLower, diffuseMin;
      varying vec2 vUvMain; varying vec2 vUvDetail;
      varying vec3 vLight;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() {
        //clouds.nsh: camera-facing billboard expanded around center+offset
        vec3 wc = aCenter + position;
        vec3 camDiff = cameraPos - wc;
        vec3 camDir = normalize(camDiff);
        vec3 right = normalize(vec3(camDir.z, 0.0, -camDir.x));
        vec3 up = cross(camDir, right);
        //fake spherical shading normal from the LOCAL puff offset (engine:
        //n = normalize(p.x, 1, p.z) before the world offset)
        vec3 n = normalize(vec3(position.x, 1.0, position.z));
        float l = clamp(dot(lightDir, n), diffuseMin, 1.0);
        //engine: p.xyz += pos; p.xyz += right*d.x + up*d.y — the height
        //gradient uses the FINAL world y (center + puff offset + expansion)
        vec3 wp = wc + right * aDirSize.x * aDirSize.z + up * aDirSize.y * aDirSize.z;
        float a = clamp((wp.y - gradLower) / (gradUpper - gradLower), 0.0, 1.0);
        vLight = diff * l + (ambUp - ambLow) * a + ambLow;
        vUvMain = aUvMain; vUvDetail = aUvDetail;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(wp, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `
      uniform sampler2D map;
      varying vec2 vUvMain; varying vec2 vUvDetail;
      varying vec3 vLight;
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        //engine clouds.nsh fragment: color = tex(tc)*tex(tc2); rgb*0.8*light,
        //alpha*0.5 — the fade varying (light.w) is never applied
        vec4 color = texture2D(map, vUvMain) * texture2D(map, vUvDetail);
        gl_FragColor = vec4(color.rgb * 0.8 * vLight, color.a * 0.5);
      }`,
  });
  const objMesh = new THREE.Mesh(geo, objMat);
  objMesh.renderOrder = CLOUD_RENDER_ORDER;
  objMesh.frustumCulled = false; //spans the whole map
  scene.add(objMesh);

  //--- hi-flat sheets (clouds_hi_flat.nsh) ------------------------------------
  const flatTex = new THREE.TextureLoader().load(`${ASSETS}/${mapName}/cloud_flat.png`);
  flatTex.colorSpace = THREE.SRGBColorSpace;
  flatTex.flipY = false; //nya convention (see obj atlas)
  //same as the obj atlas: unpadded atlas quadrants — no mipmaps
  flatTex.generateMipmaps = false;
  flatTex.minFilter = THREE.LinearFilter;
  flatTex.magFilter = THREE.LinearFilter;
  const HF = p.altitudes.hiflat; //15000: shader y = HF + camY - 2000
  const alpha = p.hiflat_alpha / 255;
  //engine uv_param (0, 0.75, 0.25, 0.25) + k%4 quadrant offset in x
  const v = [], uv = [];
  const QUAD = [0, 1, 2, 0, 2, 3]; //two tris from 4 corner verts
  cloudsJson.hiflat.forEach((c, k) => {
    const quad = k % 4;
    const corner = (dx, dy) => {
      const ux = dx * 0.5 + 0.5, uy = dy * 0.5 + 0.5;
      v.push(c[0] + dx * 15000, 0, c[1] + dy * 15000);
      uv.push(ux * 0.25 + 0.25 * quad, uy * 0.25 + 0.75);
    };
    corner(-1, -1); corner(-1, 1); corner(1, 1); corner(1, -1);
    const s = v.length / 3 - 4; //first of the 4 corners just pushed
    for (const q of QUAD) {
      const i = (s + q) * 3, j = (s + q) * 2;
      v.push(v[i], v[i + 1], v[i + 2]);
      uv.push(uv[j], uv[j + 1]);
    }
  });
  const g2 = new THREE.BufferGeometry();
  g2.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  g2.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  const flatMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      map: { value: flatTex },
      cameraPos: { value: new THREE.Vector3() },
      hfAlt: { value: HF },
      alpha: { value: alpha },
    },
    vertexShader: `
      uniform vec3 cameraPos; uniform float hfAlt;
      varying vec2 vUv;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() {
        vUv = uv;
        vec3 p = position;
        p.y = hfAlt + cameraPos.y - 2000.0; //follows camera altitude
        //engine clouds_hi_flat.nsh: pull the sheet to 10% of its distance
        //from the camera (fixed apparent size despite world-space extents)
        p = (p - cameraPos) * 0.1 + cameraPos;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `
      uniform sampler2D map; uniform float alpha;
      varying vec2 vUv;
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        vec4 color = texture2D(map, vUv);
        gl_FragColor = vec4(color.rgb * 0.8, color.a * alpha);
      }`,
  });
  const flatMesh = new THREE.Mesh(g2, flatMat);
  flatMesh.renderOrder = CLOUD_RENDER_ORDER + 1;
  flatMesh.frustumCulled = false;
  scene.add(flatMesh);

  const meshes = [objMat, flatMat];
  return {
    count: cloudsJson.obj.length,
    update(dtSec, camera) {
      //engine clouds are static (no drift); only cameraPos uniforms track
      for (const mat of meshes)
        mat.uniforms.cameraPos.value.copy(camera.position);
    },
  };
}

function applySkyParams(sky, sun, sunLight, fogScene, p) {
  const c = p.colors || {};
  if (c.top) sky.material.uniforms.topColor.value.setRGB(c.top[0] / 255, c.top[1] / 255, c.top[2] / 255);
  if (c.horizon) sky.material.uniforms.horizonColor.value.setRGB(c.horizon[0] / 255, c.horizon[1] / 255, c.horizon[2] / 255);
  if (c.fog) fogScene.fog.color.setRGB(c.fog[0] / 255, c.fog[1] / 255, c.fog[2] / 255);

  const dir = new THREE.Vector3(...p.sun_dir).normalize();
  sun.position.copy(dir).multiplyScalar(SUN_DISTANCE);
  //light comes from the sun
  sunLight.position.copy(dir).multiplyScalar(10000);
  sunLight.color.setRGB(226 / 255, 211 / 255, 165 / 255); //mapset .sky1.low.sun.rgb
}

export class SceneManager {
  //mapName: which map's assets to load ('ms30' default; procedural fictional
  //maps like 'ct01' from tools/gen_city.py use the same asset contract).
  //Selected via the ?map=<name> URL param in main.js.
  constructor(renderer, mapName = 'ms30') {
    this.mapName = mapName;
    this.renderer = renderer; //for texture anisotropy capabilities
    this.scene = new THREE.Scene();

    //ENVIRONMENT MAP — without this, all PBR metallic/glass materials look
    //dark (nothing to reflect). We generate a sky gradient PMREM. This
    //single change makes glass and metal materials properly reflective.
    {
      const pmrem = new THREE.PMREMGenerator(renderer);
      //simple sky gradient: blue top → warm horizon → green ground
      const canvas = document.createElement('canvas');
      canvas.width = 64; canvas.height = 64;
      const ctx = canvas.getContext('2d');
      const grad = ctx.createLinearGradient(0, 0, 0, 64);
      grad.addColorStop(0, '#7a9ac8');     //zenith: softer blue
      grad.addColorStop(0.45, '#c8d4e0');  //horizon: neutral bright
      grad.addColorStop(0.55, '#a0a898');  //ground: neutral warm
      grad.addColorStop(1, '#606858');     //nadir: dark neutral
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 64, 64);
      const envTex = new THREE.CanvasTexture(canvas);
      envTex.mapping = THREE.EquirectangularReflectionMapping;
      envTex.colorSpace = THREE.SRGBColorSpace;
      this.scene.environment = pmrem.fromEquirectangular(envTex).texture;
      envTex.dispose();
      pmrem.dispose();
    }

    this.loader = new GLTFLoader();
    this.aircraft = null;
    this.terrain = null;
    this.aircraftModel = placeholderAircraftMesh();
    this.scene.add(this.aircraftModel);
    this._skyParts = buildSky(this.scene);
    this.clouds = [];
    this._addOcean();
    this._loadSkyParams(mapName);
  }

  //glTF default samplers have no mipmaps; without them the tiled ground
  //texture shimmers at grazing angles. The engine sets aniso 4 on iOS for
  //exactly this — apply mipmaps + anisotropy to everything we load.
  _applyTextureQuality(root) {
    const maxAniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    root.traverse(o => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        for (const key of ['map', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'aoMap']) {
          const t = m[key];
          if (!t || !t.isTexture) continue;
          t.anisotropy = maxAniso;
          t.minFilter = THREE.LinearMipmapLinearFilter;
          t.generateMipmaps = true;
          t.needsUpdate = true;
        }
      }
    });
  }

  //sky.json (converted from mapset/sph): real sun direction + flare size +
  //sky-dome gradient; sun texture and the engine's real cloud field come
  //from clouds.json (cloud_ms30.BDD placements + BOC puff geometries).
  //Falls back to hardcoded defaults matching the converted values.
  async _loadSkyParams(name = 'ms30') {
    let p = SKY_DEFAULTS;
    let cloudsJson = null;
    const loadJson = async (file) => {
      try {
        const r = await fetch(`${ASSETS}/${name}/${file}`);
        if (r.ok) return await r.json();
      } catch { /* defaults */ }
      return null;
    };
    const skyJson = await loadJson('sky.json');
    if (skyJson) { p = skyJson; console.log('scene: loaded', `${ASSETS}/${name}/sky.json`); }
    cloudsJson = await loadJson('clouds.json');
    if (cloudsJson) console.log('scene: loaded', `${ASSETS}/${name}/clouds.json`);

    const { sky, sun, sunLight } = this._skyParts;
    applySkyParams(sky, sun, sunLight, this.scene, p);
    this._skySunDir = new THREE.Vector3(...p.sun_dir).normalize();
    //cloud provenance gate: a clouds.json may declare "atlas": "game" — its
    //placements are procedural but the puff atlas textures are the game's
    //copyrighted data and are not shipped with that map, so the cloud mesh
    //is skipped unless this map actually owns its atlas (ms30 does).
    const atlasOK = cloudsJson && cloudsJson.atlas !== 'game' || name === 'ms30';
    if (cloudsJson && cloudsJson.obj && cloudsJson.obj.length && atlasOK) {
      this.clouds = await buildClouds(this.scene, this.renderer,
                                      this._skySunDir, cloudsJson, name);
      console.log(`scene: clouds — ${this.clouds.count} engine-placed obj clouds + ${cloudsJson.hiflat.length} hi-flat sheets`);
    } else if (cloudsJson && !atlasOK) {
      this.clouds = null;
      console.log(`scene: clouds.json present but its atlas is the game's (provenance) — cloud mesh skipped for ${name}`);
    } else {
      this.clouds = null;
      console.log('scene: no clouds.json — cloud layer skipped');
    }
  }

  //clouds are static like the engine's; only camera tracking updates
  updateClouds(dtSec, camera) {
    if (this.clouds) this.clouds.update(dtSec, camera);
    if (camera && this._skyParts && this._skySunDir) {
      //keep the sun billboard at a fixed direction from the camera (the
      //engine draws sun/flares in camera space — sky.cpp sun_mesh::draw)
      this._skyParts.sun.position.copy(camera.position)
        .addScaledVector(this._skySunDir, SUN_DISTANCE);
      //engine: fixed ±0.3 NDC size regardless of FOV — full height =
      //0.6 * tan(fov/2) * distance (sun.nsh quad spans 30% of half-screen)
      this._skyParts.sun.scale.setScalar(
        0.6 * Math.tan((camera.fov * Math.PI) / 360) * SUN_DISTANCE);
    }
  }

  _addOcean() {
    const g = new THREE.PlaneGeometry(80000, 80000, 1, 1);
    g.rotateX(-Math.PI / 2);
    const m = new THREE.MeshStandardMaterial({ color: 0x28517a, roughness: 0.35, metalness: 0.1 });
    this.ocean = new THREE.Mesh(g, m);
    //terrain min height is exactly 0 — keep the ocean below it or the two
    //large coplanar surfaces z-fight (the "flickering ground" symptom)
    this.ocean.position.y = -5;
    this.scene.add(this.ocean);
  }

  async loadAircraft(name = 'f22a') {
    const gltf = await tryLoadGLB(this.loader, [
      `${ASSETS}/aircraft/${name}.glb`,
      `${ASSETS}/${name}.glb`,
      `${ASSETS}/TEST_${name}.glb`,
    ]);
    if (gltf) {
      const model = gltf.scene;
      const body = model.getObjectByName('body') || model;
      applyModelFix(model, name);
      model.scale.setScalar(1.0);
      this._applyTextureQuality(model);
      this.scene.remove(this.aircraftModel);
      this.aircraftModel = model;
      this.scene.add(model);
      this.aircraft = gltf;
      return model;
    }
    console.log('scene: aircraft placeholder in use');
    return this.aircraftModel;
  }

  //Mission units (f15c/f15m/f14d): same glb cascade as the player's aircraft,
  //then a team-tinted placeholder. Returns a fresh Object3D per unit; when the
  //real glbs land they just work through this loader.
  async loadUnitModel(name = 'f15c', team = 'enemy') {
    //enemy visual mapping: the mission data's f15c/f15m render as the
    //copyright-clean CC0 f15a scan (user decision: F-15 for opponents)
    const visual = UNIT_VISUALS[name] || name;
    const key = `${name}:${team}`;
    if (this._unitGLTFs === undefined) this._unitGLTFs = new Map();
    if (!this._unitGLTFs.has(key)) {
      const gltf = await tryLoadGLB(this.loader, [
        `${ASSETS}/aircraft/${visual}.glb`,
        `${ASSETS}/${visual}.glb`,
        `${ASSETS}/TEST_${visual}.glb`,
      ]);
      this._unitGLTFs.set(key, gltf);
      if (gltf) console.log('scene: unit model loaded', name, team);
    }
    const gltf = this._unitGLTFs.get(key);
    if (gltf) {
      const model = gltf.scene.clone(true);
      applyModelFix(model, UNIT_VISUALS[name] || name);
      this._applyTextureQuality(model);
      this.scene.add(model);
      return model;
    }
    const ph = unitPlaceholderMesh(team);
    this.scene.add(ph);
    return ph;
  }

  removeUnitModel(model) {
    this.scene.remove(model);
  }

  //Engine land.nsh detail layer, ported on top of the per-quad atlas UVs:
  //detail_tc = worldXZ * 0.01 (one detail tile per 100 m), detail = tex*0.5
  //+ 0.5, multiplied into the base color. Also alphaTest the binary water
  //mask of the land atlas (engine: base.a < 0.5 → ocean shader) so the
  //separate ocean plane shows through water regions.
  _applyTerrainDetail(root, name = 'ms30') {
    const detailTex = new THREE.TextureLoader().load(`${ASSETS}/${name}/detail.png`);
    detailTex.wrapS = detailTex.wrapT = THREE.RepeatWrapping;
    root.traverse(o => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m || !m.isMeshStandardMaterial || !m.map) continue;
        m.alphaTest = 0.5;
        m.needsUpdate = true; //alphaTest toggles the USE_ALPHATEST define
        const mat = m;
        mat.onBeforeCompile = (shader) => {
          shader.uniforms.detailMap = { value: detailTex };
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>',
              `#include <common>
               varying vec2 vDetailTc;`)
            .replace('#include <begin_vertex>',
              `#include <begin_vertex>
               vDetailTc = position.xz * ${TERRAIN_DETAIL_SCALE};`);
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>',
              `#include <common>
               uniform sampler2D detailMap;
               varying vec2 vDetailTc;`)
            .replace('#include <map_fragment>',
              `#include <map_fragment>
               //land.nsh: detail = tex(detail_tc)*0.5 + 0.5; base.rgb *= detail.rgb
               diffuseColor.rgb *= (texture2D(detailMap, vDetailTc).rgb * 0.5 + 0.5);`);
        };
        mat.customProgramCacheKey = () => 'terrainDetail';
      }
    });
    console.log(`terrain: engine land.nsh detail layer (xz*${TERRAIN_DETAIL_SCALE}), per-quad atlas UVs`);
  }

  async loadTerrain(TerrainClass, name = 'ms30') {
    const gltf = await tryLoadGLB(this.loader, [`${ASSETS}/${name}/terrain.glb`]);
    if (gltf) {
      //normals are not stored in the glb (not engine data) — compute them
      gltf.scene.traverse(o => {
        if (o.isMesh && o.geometry && !o.geometry.attributes.normal)
          o.geometry.computeVertexNormals();
      });
      this._applyTextureQuality(gltf.scene);
      this._applyTerrainDetail(gltf.scene, name);
      this.scene.add(gltf.scene);
      this.terrain = gltf;
    }
    //objects.glb if present
    const objects = await tryLoadGLB(this.loader, [`${ASSETS}/${name}/objects.glb`]);
    if (objects) {
      this._applyTextureQuality(objects.scene);
      this.scene.add(objects.scene);
    }
    return gltf ? 'glb' : 'heightfield';
  }
}
