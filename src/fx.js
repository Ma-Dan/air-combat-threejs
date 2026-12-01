//FX: tracers, missile smoke trails, explosions — ported from the original
//engine's renderer/missile_trail.cpp + renderer/particles.cpp (and their
//shaders, missile_trail.nsh / missile_smoke.nsh / particles.nsh, whose
//vertex math is reproduced here on the CPU / in GLSL).
//
//  missile trail: ribbon mesh following the missile's position history
//  (fragment_minimal_len 1 m, 240-point blocks, width = min(0.1+age*0.6,1)
//  ×10 m half-width) + smoke puff quads every 5 m (max 500, size
//  min(0.5+age*3,5)), both fading over 5 s after missile death
//  (fade per missile_trail::update/fade_time).
//  explosion: 2 shrapnel sprite sets + fire sprites, atlas frames from the
//  engine's tc-index math (16×2 grid, 33-frame life), timings/sizes/blends
//  per particles.cpp draw(explosion).
//
//Atlas textures use flipY=false so the engine's tc coordinates (origin
//top-left) sample the PNG rows directly.
//
//Everything pooled at construction — zero per-frame allocation in update().
//Rendering-only module (THREE + DOM fetch/canvas); mission logic never
//imports this (it receives an instance and calls the spawn hooks).

import * as THREE from 'three';

const FX_ASSETS = '/assets/game/fx';

//--- engine constants (renderer/missile_trail.cpp / particles.cpp) -----------

const MAX_TRAIL_POINTS = 240;       // max_trail_points per ribbon block
const MAX_TRAIL_BLOCKS = 4;         // bounded memory (engine unbounded)
const TRAIL_FRAGMENT_MIN_LEN = 1.0; // fragment_minimal_len
const TRAIL_FADE_TIME = 5.0;        // fade_time
const MAX_SMOKE_POINTS = 500;      // max_smoke_points
const SMOKE_INTERVAL = 5.0;         // puff spawn distance, m
const EXPLOSION_LIFE = 5.0;         // explosion life_time
const HDR_COEFF = 1.6;              // hdr_coeff
const TC_W_COUNT = 16, TC_H_COUNT = 2; // explosion rgb atlas grid (33 frames)

const TRACER_COUNT = 256;
const EXPLOSION_POOL = 24;
const TRAIL_POOL = 12;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _camDir = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _cross = new THREE.Vector3();
const _pos = new THREE.Vector3();

const rand = (a, b) => a + Math.random() * (b - a);
const randi = (a, b) => a + Math.floor(Math.random() * (b - a + 1)); //engine inclusive int random

//--- shaders (ports of missile_trail.nsh / missile_smoke.nsh / particles.nsh)
//the colorspace_fragment include must sit INSIDE main() (before its closing
//brace) — it re-encodes the output to the renderer's sRGB target.

const FRAG_TAIL = '#include <colorspace_fragment>';

//log-depth: the app renders with logarithmicDepthBuffer — every custom
//ShaderMaterial MUST include three's logdepthbuf chunks or its depth
//values disagree with the rest of the scene (nearby fx failing the depth
//test = invisible near smoke/fire; far clouds occluding near smoke)
const VERT_UV_COLOR = `
#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec4 a_color;
varying vec2 v_uv; varying vec4 v_color;
void main() {
  v_uv = uv; v_color = a_color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}`;

function ribbonMaterial(tex) { // missile_trail.nsh: alpha from tex .r
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: tex } },
    vertexShader: VERT_UV_COLOR,
    fragmentShader: `
      #include <common>
      #include <logdepthbuf_pars_fragment>
      uniform sampler2D map;
      varying vec2 v_uv; varying vec4 v_color;
      void main() {
        #include <logdepthbuf_fragment>
        gl_FragColor = vec4(v_color.rgb, v_color.a * texture2D(map, v_uv).r);
        ${FRAG_TAIL}
      }`, // missile_trail.nsh: alpha from tex .r
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
}

function smokeMaterial(tex) { // missile_smoke.nsh: alpha from tex .a
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: tex } },
    vertexShader: VERT_UV_COLOR,
    fragmentShader: `
      #include <common>
      #include <logdepthbuf_pars_fragment>
      uniform sampler2D map;
      varying vec2 v_uv; varying vec4 v_color;
      void main() {
        #include <logdepthbuf_fragment>
        gl_FragColor = vec4(v_color.rgb, v_color.a * texture2D(map, v_uv).a);
        ${FRAG_TAIL}
      }`, // missile_smoke.nsh: alpha from tex .a
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
}

//particles.nsh: camera-facing quad with per-quad offset/rotation/aspect;
//rgb sampled from one atlas rect (optionally from the .a channel) and alpha
//from another rect (optionally .a channel)
function particlesMaterial(tex) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: tex } },
    vertexShader: `
      #include <common>
      #include <logdepthbuf_pars_vertex>
      attribute vec2 a_corner;   // ±1 quad corner
      attribute vec4 a_data0;    // size, rot, aspect, off.x
      attribute vec4 a_data1;    // off.y, rgb_from_a, a_from_a, unused
      attribute vec4 a_tc_rgb;   // uv rect (u0, v0, du, dv)
      attribute vec4 a_tc_a;     // uv rect
      attribute vec4 a_color;
      varying vec2 v_tc_rgb; varying vec2 v_tc_a; varying vec2 v_from_alpha;
      varying vec4 v_color;
      vec2 rotate(vec2 v, float a) {
        float c = cos(a), s = sin(a);
        return vec2(c*v.x - s*v.y, s*v.x + c*v.y);
      }
      void main() {
        vec3 cam_dir = normalize(cameraPosition - position);
        vec3 right = normalize(vec3(cam_dir.z, 0.0, -cam_dir.x));
        vec3 up = cross(cam_dir, right);
        vec2 pv = (a_corner + vec2(a_data0.w, a_data1.x)) * a_data0.x;
        pv.x *= a_data0.z;
        pv = rotate(pv, a_data0.y);
        vec3 p = position + pv.x * right + pv.y * up;
        vec2 c01 = a_corner * 0.5 + 0.5;
        v_tc_rgb = a_tc_rgb.xy + c01 * a_tc_rgb.zw;
        v_tc_a = a_tc_a.xy + c01 * a_tc_a.zw;
        v_from_alpha = vec2(a_data1.y, a_data1.z);
        v_color = a_color;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `
      #include <common>
      #include <logdepthbuf_pars_fragment>
      uniform sampler2D map;
      varying vec2 v_tc_rgb; varying vec2 v_tc_a; varying vec2 v_from_alpha;
      varying vec4 v_color;
      void main() {
        #include <logdepthbuf_fragment>
        vec4 base = texture2D(map, v_tc_rgb);
        vec4 alpha = texture2D(map, v_tc_a);
        vec4 o;
        o.rgb = mix(base.rgb, base.aaa, v_from_alpha.x);
        o.a = mix(alpha.r, alpha.a, v_from_alpha.y);
        gl_FragColor = o * v_color;
        ${FRAG_TAIL}
      }`, // particles.nsh
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
}

//--- fallback assets (page must survive a missing fx.json / png) -------------

function fallbackTexture(draw) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  draw(c.getContext('2d'));
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const DEFAULT_LIGHT_DIR = [0, 1, 0]; //missile_trail.nsh "light dir" default

//--- fx.json frame layout → uv rects (flipY=false: engine tc = direct uv) ----

function toUvRect(frame, w, h) {
  return [frame.x / w, frame.y / h, frame.w / w, frame.h / h];
}

function defaultLayout() {
  //engine tc math on the 2048 atlas (see tools/convert.py convert_fx)
  const grid = (x, y) => {
    const out = [];
    for (let i = 0; i <= TC_W_COUNT * TC_H_COUNT + 1; i++)
      out.push({ x: x + 128 * (i % TC_W_COUNT), y: y + 128 * Math.floor(i / TC_W_COUNT), w: 128, h: 128 });
    return out;
  };
  return {
    images: { effect: { width: 2048, height: 2048 }, effect_trinity: { width: 512, height: 512 } },
    explosion: { frames: {
      fire_rgb: grid(0, 0),
      shrapnel_rgb: grid(0, 512),
      fire_alpha: [0, 1, 2, 3, 4].map(i => ({ x: 128 * i, y: 1920, w: 128, h: 128 })),
      shrapnel_alpha0: [0, 1].map(i => ({ x: 1920 + 64 * i, y: 768, w: 64, h: 256 })),
      shrapnel_alpha1: [0, 1].map(i => ({ x: 1664 + 128 * i, y: 768, w: 128, h: 256 })),
    } },
  };
}

//=== missile trail (renderer/missile_trail.cpp) ==============================

//trail points: the engine's per-block param arrays (tr: pos+time, dir:
//normalized segment dir + accumulated len*0.01 for the uv scroll). We keep
//one flat point list with the same 240-point block cap semantics (bounded:
//oldest block dropped at 4 blocks).
class MissileTrail {
  constructor() { this.reset(); }

  reset() {
    this.tr = [];   //{x, y, z, t}
    this.dir = [];  //{x, y, z, w}
    this.smoke = []; //{pos:{x,y,z}, t, corners:[[x,y]×4], uvs:[[u,v]×4]}
    this.time = 0;
    this.fadeTime = 0;
    this.fading = false;
  }

  isDead() { return this.fading && this.time - this.fadeTime > TRAIL_FADE_TIME; }

  //missile_trail::update(pos, dt) — live missile: record trail + smoke
  updatePos(pos, dtMs) {
    this.time += dtMs * 0.001;

    //--- trail ribbon points
    let count = this.tr.length;
    if (!count) {
      this.tr.push({ x: pos.x, y: pos.y, z: pos.z, t: this.time },
                    { x: pos.x, y: pos.y, z: pos.z, t: this.time });
      this.dir.push({ x: 0, y: 0, z: 0, w: 0 }, { x: 0, y: 0, z: 0, w: 0 });
      return;
    }

    let dx = pos.x - this.tr[count - 2].x;
    let dy = pos.y - this.tr[count - 2].y;
    let dz = pos.z - this.tr[count - 2].z;
    const diffLen = Math.hypot(dx, dy, dz);

    if (diffLen > TRAIL_FRAGMENT_MIN_LEN) {
      dx /= diffLen; dy /= diffLen; dz /= diffLen;
      const d0 = this.dir[count - 2];
      if (dx * d0.x + dy * d0.y + dz * d0.z < 1.0) {
        //new fragment — engine appends a point (and rolls to a new 240-point
        //block at the cap; we drop the oldest block instead)
        if (count >= MAX_TRAIL_POINTS * MAX_TRAIL_BLOCKS) {
          this.tr.splice(0, MAX_TRAIL_POINTS);
          this.dir.splice(0, MAX_TRAIL_POINTS);
          count = this.tr.length;
        }
        this.tr.push({ x: 0, y: 0, z: 0, t: 0 });
        this.dir.push({ x: 0, y: 0, z: 0, w: 0 });
        count++;
      }
    } else if (diffLen > 0.01) {
      dx /= diffLen; dy /= diffLen; dz /= diffLen;
    }

    const p = this.tr[count - 1];
    p.x = pos.x; p.y = pos.y; p.z = pos.z; p.t = this.time;
    const d = this.dir[count - 1];
    d.x = dx; d.y = dy; d.z = dz;
    d.w = diffLen * 0.01 + this.dir[count - 2].w;

    //--- smoke puffs: one every smoke_interval meters of travel
    const last = this.smoke[this.smoke.length - 1];
    if (!last) {
      //engine quirk: the first puff's timestamp is 0.25*(rand%3), not 0
      this.smoke.push(this._newPuff(pos, 0.25 * (Math.random() * 3 | 0)));
      return;
    }
    const sx = pos.x - last.pos.x, sy = pos.y - last.pos.y, sz = pos.z - last.pos.z;
    if (sx * sx + sy * sy + sz * sz > SMOKE_INTERVAL * SMOKE_INTERVAL) {
      if (this.smoke.length >= MAX_SMOKE_POINTS) return; //engine opens a 2nd block; we cap
      this.smoke.push(this._newPuff(pos, this.time));
    }
  }

  _newPuff(pos, t) {
    //engine bakes per-quad random rotation + frame (f = 0.25×k) into the
    //smoke mesh vertices (missile_trail.cpp:171-196); recreated per puff.
    //uv: x = 0.5*(rx+1)*0.25 + f, y = 0.5*(ry+1)*0.25 + 0.75 (engine tc,
    //row 3 of the 4x4 grid of EffectTrinity)
    const f = 0.25 * (Math.random() * 3 | 0);
    const a = Math.random() * 1000 * 0.002 * Math.PI;
    const sa = Math.sin(a), ca = Math.cos(a);
    const corners = [], uvs = [];
    const QUAD = [[-1, -1], [-1, 1], [1, 1], [1, -1]];
    for (const [x, y] of QUAD) {
      const rx = x * ca - y * sa, ry = x * sa + y * ca;
      corners.push([rx, ry]);
      uvs.push([0.5 * (rx + 1) * 0.25 + f, 0.5 * (ry + 1) * 0.25 + 0.75]);
    }
    return { pos: { x: pos.x, y: pos.y, z: pos.z }, t, corners, uvs };
  }

  //missile_trail::update(dt) — missile gone: mark fade start
  updateFade(dtMs) {
    this.time += dtMs * 0.001;
    if (!this.fading) { this.fadeTime = this.time; this.fading = true; }
  }

  fadeFactor() { return this.fading ? 1 - (this.time - this.fadeTime) / TRAIL_FADE_TIME : 1; }
}

//=== explosion (renderer/particles.cpp explosion) ============================

class Explosion {
  constructor() { this.active = false; }

  spawn(pos, radius) {
    this.active = true;
    this.pos = pos.clone();
    this.radius = radius;
    this.time = 0;
    //shrapnel: 2 sets (7-10 + 3-7 quads) with random rotations + alpha
    //atlas frame indices (0..1)
    this.shrapnel = [[], []];
    const counts = [randi(7, 10), randi(3, 7)];
    for (let i = 0; i < 2; i++)
      for (let j = 0; j < counts[i]; j++)
        this.shrapnel[i].push({ rot: rand(-Math.PI, Math.PI), ti: randi(0, 1) });
    //fire: 5-7 sprites with random dirs/rots + alpha frame indices (0..4)
    this.fire = [];
    for (let i = 0, n = randi(5, 7); i < n; i++) {
      _v.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
      this.fire.push({ dir: [_v.x, _v.y, _v.z], rot: rand(-Math.PI, Math.PI), ti: randi(0, 4) });
    }
  }

  isFinished() { return this.time > EXPLOSION_LIFE; }
}

//=== Fx =======================================================================

export class Fx {
  constructor(scene, camera) {
    this.scene = scene;
    this.camera = camera;
    this.lightDir = new THREE.Vector3(...DEFAULT_LIGHT_DIR);
    this.frames = null;  //uv rects per system (set in init)
    this.demo = null;
    this.ready = false;

    this._makeTracers(scene);

    //--- explosion quads: one pooled indexed mesh, all systems in one draw
    const MAX_QUADS = EXPLOSION_POOL * 24; //worst case 10+7+7 quads per explosion
    this.quadCount = 0;
    this.quadPos = new Float32Array(MAX_QUADS * 4 * 3);
    this.quadCorner = new Float32Array(MAX_QUADS * 4 * 2);
    this.quadData0 = new Float32Array(MAX_QUADS * 4 * 4);
    this.quadData1 = new Float32Array(MAX_QUADS * 4 * 4);
    this.quadTcRgb = new Float32Array(MAX_QUADS * 4 * 4);
    this.quadTcA = new Float32Array(MAX_QUADS * 4 * 4);
    this.quadCol = new Float32Array(MAX_QUADS * 4 * 4);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.quadPos, 3));
    geo.setAttribute('a_corner', new THREE.BufferAttribute(this.quadCorner, 2));
    geo.setAttribute('a_data0', new THREE.BufferAttribute(this.quadData0, 4));
    geo.setAttribute('a_data1', new THREE.BufferAttribute(this.quadData1, 4));
    geo.setAttribute('a_tc_rgb', new THREE.BufferAttribute(this.quadTcRgb, 4));
    geo.setAttribute('a_tc_a', new THREE.BufferAttribute(this.quadTcA, 4));
    geo.setAttribute('a_color', new THREE.BufferAttribute(this.quadCol, 4));
    const idx = new Uint16Array(MAX_QUADS * 6);
    for (let i = 0, v = 0; i < idx.length; i += 6, v += 4) {
      idx[i] = v; idx[i + 1] = v + 1; idx[i + 2] = v + 2;
      idx[i + 3] = v; idx[i + 4] = v + 2; idx[i + 5] = v + 3;
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setDrawRange(0, 0);
    this.quadGeo = geo;
    this.explosionMesh = new THREE.Mesh(geo, particlesMaterial(null)); //material set in init()
    this.explosionMesh.frustumCulled = false;
    this.explosionMesh.visible = false;
    this.explosionMesh.renderOrder = 32; //above clouds (20/21): fx draw after, per the engine pass order
    scene.add(this.explosionMesh);

    //--- pooled trails (ribbon + smoke meshes, materials set in init())
    this.trails = [];
    this.trailByKey = new Map();
    for (let i = 0; i < TRAIL_POOL; i++) this.trails.push(this._makeTrailSlot(scene));

    this.explosions = Array.from({ length: EXPLOSION_POOL }, () => new Explosion());

    //one reusable point light for explosion flashes (web-side glue; the
    //engine relies on its hdr/bloom pipeline instead)
    this.flashLight = new THREE.PointLight(0xffaa44, 0, 600, 2);
    scene.add(this.flashLight);
    this._lightT = 0;
  }

  _makeTracers(scene) {
    //tracers — one LineSegments, per-vertex colors, additive (out of scope
    //for the engine port; kept as-is)
    const tracerGeo = new THREE.BufferGeometry();
    this.tracerPos = new Float32Array(TRACER_COUNT * 6);
    this.tracerCol = new Float32Array(TRACER_COUNT * 6);
    tracerGeo.setAttribute('position', new THREE.BufferAttribute(this.tracerPos, 3));
    tracerGeo.setAttribute('color', new THREE.BufferAttribute(this.tracerCol, 3));
    this.tracerGeo = tracerGeo;
    const tracerMat = new THREE.LineBasicMaterial({
      vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    this.tracerMesh = new THREE.LineSegments(tracerGeo, tracerMat);
    this.tracerMesh.frustumCulled = false;
    scene.add(this.tracerMesh);
    this.tracers = Array.from({ length: TRACER_COUNT }, () => ({
      active: false, ttl: 0, ttl0: 1,
      pos: new THREE.Vector3(), dir: new THREE.Vector3(), len: 60,
      color: new THREE.Color(),
    }));
  }

  _makeTrailSlot(scene) {
    //ribbon: dynamic strip (indexed tris) over ≤ 4×240 points
    const POINTS = MAX_TRAIL_BLOCKS * MAX_TRAIL_POINTS;
    const rgeo = new THREE.BufferGeometry();
    const rpos = new Float32Array(POINTS * 2 * 3);
    const ruv = new Float32Array(POINTS * 2 * 2);
    const rcol = new Float32Array(POINTS * 2 * 4);
    rgeo.setAttribute('position', new THREE.BufferAttribute(rpos, 3));
    rgeo.setAttribute('uv', new THREE.BufferAttribute(ruv, 2));
    rgeo.setAttribute('a_color', new THREE.BufferAttribute(rcol, 4));
    const ridx = new Uint16Array((POINTS - 1) * 6);
    rgeo.setIndex(new THREE.BufferAttribute(ridx, 1));
    rgeo.setDrawRange(0, 0);
    const ribbon = new THREE.Mesh(rgeo, ribbonMaterial(null));
    ribbon.frustumCulled = false;
    ribbon.visible = false;
    ribbon.renderOrder = 30; //above clouds (20/21)
    scene.add(ribbon);

    //smoke: MAX_SMOKE_POINTS billboarded quads (CPU billboard, engine
    //missile_smoke.nsh vertex math)
    const sgeo = new THREE.BufferGeometry();
    const spos = new Float32Array(MAX_SMOKE_POINTS * 4 * 3);
    const suv = new Float32Array(MAX_SMOKE_POINTS * 4 * 2);
    const scol = new Float32Array(MAX_SMOKE_POINTS * 4 * 4);
    sgeo.setAttribute('position', new THREE.BufferAttribute(spos, 3));
    sgeo.setAttribute('uv', new THREE.BufferAttribute(suv, 2));
    sgeo.setAttribute('a_color', new THREE.BufferAttribute(scol, 4));
    const sidx = new Uint16Array(MAX_SMOKE_POINTS * 6);
    for (let i = 0, v = 0; i < sidx.length; i += 6, v += 4) {
      sidx[i] = v; sidx[i + 1] = v + 1; sidx[i + 2] = v + 2;
      sidx[i + 3] = v; sidx[i + 4] = v + 2; sidx[i + 5] = v + 3;
    }
    sgeo.setIndex(new THREE.BufferAttribute(sidx, 1));
    sgeo.setDrawRange(0, 0);
    const smoke = new THREE.Mesh(sgeo, smokeMaterial(null));
    smoke.frustumCulled = false;
    smoke.visible = false;
    smoke.renderOrder = 31; //above clouds (20/21)
    scene.add(smoke);

    return { trail: new MissileTrail(), ribbon, smoke, key: null, attrs: { rgeo, sgeo, rpos, ruv, rcol, ridx, spos, suv, scol } };
  }

  //--- async asset load (fx.json + atlases; graceful fallback) ---------------

  async init() {
    let layout = null;
    try {
      const r = await fetch(`${FX_ASSETS}/fx.json`);
      if (r.ok) layout = await r.json();
    } catch { /* fall back */ }

    const loadTex = url => new Promise(res => {
      new THREE.TextureLoader().load(url, t => {
        t.generateMipmaps = false;     //unpadded atlas windows — no mipmap bleed
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.colorSpace = THREE.SRGBColorSpace;
        t.flipY = false;               //engine tc coords sample PNG rows directly
        res(t);
      }, undefined, () => res(null));
    });

    let effectTex = null, trinityTex = null;
    if (layout) {
      [effectTex, trinityTex] = await Promise.all([
        loadTex(`${FX_ASSETS}/effect.png`),
        loadTex(`${FX_ASSETS}/effect_trinity.png`),
      ]);
    }
    if (!layout || !effectTex || !trinityTex) {
      console.warn('fx: fx.json/atlases unavailable — procedural fallback in use');
      layout = defaultLayout();
      effectTex = effectTex || fallbackTexture(g => {
        const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
        gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
      });
      trinityTex = trinityTex || fallbackTexture(g => {
        g.fillStyle = 'rgba(255,255,255,0.5)'; g.fillRect(0, 0, 128, 128);
      });
    } else {
      const nFrames = Object.values(layout.explosion.frames).flat().length;
      console.log(`fx: loaded ${FX_ASSETS}/fx.json (${layout.images.effect.width}×${layout.images.effect.height} atlas, ${nFrames} frames)`);
    }

    const ew = layout.images.effect.width, eh = layout.images.effect.height;
    const F = layout.explosion.frames;
    this.frames = {
      fireRgb: F.fire_rgb.map(f => toUvRect(f, ew, eh)),
      shrapnelRgb: F.shrapnel_rgb.map(f => toUvRect(f, ew, eh)),
      fireAlpha: F.fire_alpha.map(f => toUvRect(f, ew, eh)),
      shrapnelAlpha0: F.shrapnel_alpha0.map(f => toUvRect(f, ew, eh)),
      shrapnelAlpha1: F.shrapnel_alpha1.map(f => toUvRect(f, ew, eh)),
    };
    this.explosionMesh.material.uniforms.map.value = effectTex;
    for (const slot of this.trails) {
      slot.ribbon.material.uniforms.map.value = trinityTex;
      slot.smoke.material.uniforms.map.value = trinityTex;
    }

    //sun direction for trail/smoke lighting (location_params.sky.sun_dir —
    //the value missile_trails_render::apply_location feeds the shaders)
    try {
      const r = await fetch('/assets/game/ms30/sky.json');
      if (r.ok) {
        const sky = await r.json();
        if (Array.isArray(sky.sun_dir))
          this.lightDir.set(sky.sun_dir[0], sky.sun_dir[1], sky.sun_dir[2]).normalize();
      }
    } catch { /* default light dir */ }

    this.ready = true;
    return this;
  }

  //--- spawn hooks (called by mission/weapons glue) ---------------------------

  spawnTracer(pos, vel, color = 0xffe0a0) {
    const t = this.tracers.find(t => !t.active);
    if (!t) return;
    t.active = true;
    t.ttl = t.ttl0 = 0.12; //visible for a few frames
    t.pos.copy(pos);
    t.dir.copy(vel).normalize();
    t.len = Math.min(vel.length() * 0.05, 120);
    t.color.set(color);
  }

  spawnExplosion(pos, radius = 30) {
    const e = this.explosions.find(e => !e.active);
    if (!e) return;
    e.spawn(pos, radius);
    this.flashLight.position.copy(pos);
    this.flashLight.intensity = radius * 40;
    this._lightT = 0.15;
  }

  spawnHitSpark(pos) { this.spawnExplosion(pos, 5); }

  //missile trail attach/detach — engine semantics: trail.update(pos,dt) while
  //the missile lives, then the dead trail fades for fade_time seconds
  attachMissileTrail(missile) {
    if (this.trailByKey.has(missile)) return;
    const slot = this.trails.find(s => !s.key);
    if (!slot) return;
    slot.key = missile;
    slot.trail.reset();
    slot.ribbon.visible = slot.smoke.visible = true;
    this.trailByKey.set(missile, slot);
  }

  killTrail(missile) {
    const slot = this.trailByKey.get(missile);
    if (slot) {
      slot.key = null;
      this.trailByKey.delete(missile);
      slot.trail.updateFade(0); //marks the fade start (missile_trail::update)
    }
  }

  //--- update -------------------------------------------------------------------

  update(dtSec, camera) {
    const cam = camera || this.camera;
    const dtMs = dtSec * 1000;

    this._updateTracers(dtSec);
    this._updateTrails(dtMs, cam);
    this._updateExplosions(dtSec);
    this._updateDemo(dtSec);

    this._lightT -= dtSec;
    if (this._lightT <= 0) this.flashLight.intensity = 0;
  }

  _updateTracers(dtSec) {
    let n = 0;
    for (const t of this.tracers) {
      if (!t.active) continue;
      t.ttl -= dtSec;
      if (t.ttl <= 0) { t.active = false; continue; }
      const k = n * 6;
      const f = t.ttl / t.ttl0;
      this.tracerPos[k] = t.pos.x; this.tracerPos[k + 1] = t.pos.y; this.tracerPos[k + 2] = t.pos.z;
      this.tracerPos[k + 3] = t.pos.x - t.dir.x * t.len;
      this.tracerPos[k + 4] = t.pos.y - t.dir.y * t.len;
      this.tracerPos[k + 5] = t.pos.z - t.dir.z * t.len;
      const c = t.color;
      this.tracerCol[k] = c.r * f; this.tracerCol[k + 1] = c.g * f; this.tracerCol[k + 2] = c.b * f;
      this.tracerCol[k + 3] = c.r * f; this.tracerCol[k + 4] = c.g * f; this.tracerCol[k + 5] = c.b * f;
      n++;
    }
    for (let i = n * 6; i < TRACER_COUNT * 6; i++) this.tracerPos[i] = 0;
    this.tracerGeo.attributes.position.needsUpdate = true;
    this.tracerGeo.attributes.color.needsUpdate = true;
    this.tracerGeo.setDrawRange(0, n * 2);
  }

  _updateTrails(dtMs, cam) {
    for (const slot of this.trails) {
      const t = slot.trail;
      if (slot.key) t.updatePos(slot.key.pos, dtMs);
      else if (t.fading) t.updateFade(dtMs);
      else continue;                    //unused slot

      if (t.isDead()) {
        slot.key = null;
        slot.ribbon.visible = slot.smoke.visible = false;
        slot.attrs.rgeo.setDrawRange(0, 0);
        slot.attrs.sgeo.setDrawRange(0, 0);
        continue;
      }
      this._drawRibbon(slot, cam);
      this._drawSmoke(slot, cam);
    }
  }

  //ribbon: missile_trail.nsh vertex math, evaluated per point/side
  _drawRibbon(slot, cam) {
    const { rpos, ruv, rcol, ridx, rgeo } = slot.attrs;
    const t = slot.trail;
    const fadeY = t.fadeFactor();
    const camPos = cam.position;
    let v = 0, ii = 0;
    const count = t.tr.length;
    for (let i = 0; i < count; i++) {
      const p = t.tr[i], d = t.dir[i];
      const age = t.time - p.t;
      const width = Math.min(0.1 + age * 0.6, 1.0);
      //side normal: normalize(cross(camPos - p, dir)) — zero at degenerate view
      _v.set(camPos.x - p.x, camPos.y - p.y, camPos.z - p.z);
      _cross.crossVectors(_v, _v2.set(d.x, d.y, d.z));
      const cl = _cross.length();
      if (cl < 1e-9) continue;
      _cross.divideScalar(cl);
      const uvY = ((d.w * 0.5) % 1) * 0.95 + 0.025; //frac(len*0.5)*0.95+0.025
      for (let side = -1; side <= 1; side += 2) {
        const k = v * 3;
        rpos[k] = p.x + _cross.x * side * width * 10;      //half-width 10 m × width
        rpos[k + 1] = p.y + _cross.y * side * width * 10;
        rpos[k + 2] = p.z + _cross.z * side * width * 10;
        const u2 = v * 2;
        ruv[u2] = side * 0.125 + 0.375;                     //0.25..0.5 strip
        ruv[u2 + 1] = uvY;
        //lighting: max(0, 0.6 + 0.4*dot(light_dir, normalize(±normal)))
        const dot = side * (_cross.x * this.lightDir.x + _cross.y * this.lightDir.y + _cross.z * this.lightDir.z);
        const c = Math.max(0, 0.6 + 0.4 * dot);
        const c4 = v * 4;
        rcol[c4] = c; rcol[c4 + 1] = c; rcol[c4 + 2] = c;
        rcol[c4 + 3] = Math.min(8 - age, 1) * fadeY;
        v++;
      }
      if (v > 2) { //strip quad between the PREVIOUS pair and this one —
        //never reference future/unwritten verts: the old forward-connecting
        //indices made the last point reference stale (first frame: zero =
        //world-origin) vertices, drawing a spurious straight line from the
        //missile every frame
        const a = v - 4;
        ridx[ii++] = a; ridx[ii++] = a + 1; ridx[ii++] = a + 2;
        ridx[ii++] = a + 1; ridx[ii++] = a + 3; ridx[ii++] = a + 2;
      }
    }
    rgeo.attributes.position.needsUpdate = true;
    rgeo.attributes.uv.needsUpdate = true;
    rgeo.attributes.a_color.needsUpdate = true;
    rgeo.index.needsUpdate = true;
    rgeo.setDrawRange(0, ii);
    slot.ribbon.visible = ii > 0;
  }

  //smoke: missile_smoke.nsh vertex math, CPU-billboarded quads
  _drawSmoke(slot, cam) {
    const { spos, suv, scol, sgeo } = slot.attrs;
    const t = slot.trail;
    const fadeY = t.fadeFactor();
    const sm = t.smoke;
    if (!sm.length) { sgeo.setDrawRange(0, 0); slot.smoke.visible = false; return; }

    //no column-direction cull: the puffs are camera-billboards and render
    //correctly from any angle — the engine's dot-product test (whose sign
    //flips between its single- and multi-block cases) hid the whole smoke
    //column at some view angles ("trail invisible from certain angles")

    const camPos = cam.position;
    let q = 0;
    for (const puff of sm) {
      const age = t.time - puff.t;
      const size = Math.min(0.5 + age * 3.0, 5.0);
      //cam-facing basis (missile_smoke.nsh right/up construction)
      _v.set(camPos.x - puff.pos.x, camPos.y - puff.pos.y, camPos.z - puff.pos.z);
      const dl = _v.length() || 1;
      _camDir.set(_v.x / dl, _v.y / dl, _v.z / dl);
      _right.set(_camDir.z, 0, -_camDir.x);
      const rl = _right.length() || 1;
      _right.divideScalar(rl);
      _up.crossVectors(_camDir, _right);
      for (let j = 0; j < 4; j++) {
        const c = puff.corners[j];
        const k = (q * 4 + j) * 3;
        spos[k] = puff.pos.x + c[0] * size * _right.x + c[1] * size * _up.x;
        spos[k + 1] = puff.pos.y + c[0] * size * _right.y + c[1] * size * _up.y;
        spos[k + 2] = puff.pos.z + c[0] * size * _right.z + c[1] * size * _up.z;
        const u = (q * 4 + j) * 2;
        suv[u] = puff.uvs[j][0]; suv[u + 1] = puff.uvs[j][1];
        //lighting per rotated corner normal: max(0, 0.6+0.4*dot(light, n))
        const nx = c[0] * _right.x + c[1] * _up.x;
        const ny = c[0] * _right.y + c[1] * _up.y;
        const nz = c[0] * _right.z + c[1] * _up.z;
        const nl = Math.hypot(nx, ny, nz) || 1;
        const dot = (nx * this.lightDir.x + ny * this.lightDir.y + nz * this.lightDir.z) / nl;
        const lc = Math.max(0, 0.6 + 0.4 * dot);
        const c4 = (q * 4 + j) * 4;
        scol[c4] = lc; scol[c4 + 1] = lc; scol[c4 + 2] = lc;
        scol[c4 + 3] = Math.min(8 - age, 1) * fadeY;
      }
      q++;
    }
    sgeo.attributes.position.needsUpdate = true;
    sgeo.attributes.uv.needsUpdate = true;
    sgeo.attributes.a_color.needsUpdate = true;
    sgeo.setDrawRange(0, q * 6);
    slot.smoke.visible = q > 0;
  }

  //explosions: particles.cpp draw(explosion) math → quad attributes
  _updateExplosions(dtSec) {
    this.quadCount = 0;
    for (const e of this.explosions) {
      if (!e.active) continue;
      e.time += dtSec;
      if (e.isFinished()) { e.active = false; continue; }
      this._emitExplosionQuads(e);
    }
    for (const name of ['position', 'a_corner', 'a_data0', 'a_data1', 'a_tc_rgb', 'a_tc_a', 'a_color'])
      this.quadGeo.attributes[name].needsUpdate = true;
    this.quadGeo.setDrawRange(0, this.quadCount * 6);
    this.explosionMesh.visible = this.quadCount > 0;
  }

  _pushQuad(pos, size, off, rot, aspect, tcRgb, rgbFromA, tcA, aFromA, color) {
    const base = this.quadCount * 4;
    const CORNERS = [[-1, -1], [-1, 1], [1, 1], [1, -1]];
    for (let j = 0; j < 4; j++) {
      const v = base + j;
      this.quadPos[v * 3] = pos.x; this.quadPos[v * 3 + 1] = pos.y; this.quadPos[v * 3 + 2] = pos.z;
      this.quadCorner[v * 2] = CORNERS[j][0]; this.quadCorner[v * 2 + 1] = CORNERS[j][1];
      this.quadData0.set([size, rot, aspect, off[0]], v * 4);
      this.quadData1.set([off[1], rgbFromA ? 1 : 0, aFromA ? 1 : 0, 0], v * 4);
      this.quadTcRgb.set(tcRgb, v * 4);
      this.quadTcA.set(tcA, v * 4);
      this.quadCol.set(color, v * 4);
    }
    this.quadCount++;
  }

  _emitExplosionQuads(e) {
    const t = e.time;
    const nt = t / EXPLOSION_LIFE;
    const fr = this.frames;
    const maxIdx = TC_W_COUNT * TC_H_COUNT + 1; //33: engine tc_idx clamp

    //--- shrapnel: 2 sets — grey flash frames + mask alpha (rgb from .a)
    for (let i = 0; i < 2; i++) {
      const alphaRects = i === 0 ? fr.shrapnelAlpha0 : fr.shrapnelAlpha1;
      const aspect = i === 0 ? 0.4 : 0.2;
      const tcIdx = Math.min(Math.floor(maxIdx * nt), maxIdx);
      const ctc = fr.shrapnelRgb[tcIdx];
      const l = Math.min(t / 2, 1) * e.radius * 1.6;
      for (const s of e.shrapnel[i]) {
        let a = 1;
        if (t > 1) a -= (t - 1);
        this._pushQuad(e.pos, l, [0, -0.9], s.rot, aspect,
          ctc, true, alphaRects[s.ti], false, [1, 1, 1, a]);
      }
    }

    //--- fire sprites: orange frames, hdr color, alpha fading after 1.5 s
    const tt = Math.min(t, 1) + nt * 0.1;
    const tcIdx = Math.min(Math.floor(maxIdx * Math.min(t / 2, 1)), maxIdx);
    const ctc = fr.fireRgb[tcIdx];
    for (const f of e.fire) {
      _pos.set(e.pos.x + f.dir[0] * tt * e.radius * 0.25,
               e.pos.y + f.dir[1] * tt * e.radius * 0.25,
               e.pos.z + f.dir[2] * tt * e.radius * 0.25);
      const r = e.radius * tt * 0.75;
      let a = 0.9;
      if (t > 1.5) a -= (t - 1.5) * 1.6;
      this._pushQuad(_pos, r, [0, 0], f.rot, 1,
        ctc, false, fr.fireAlpha[f.ti], true,
        [HDR_COEFF, HDR_COEFF, HDR_COEFF, Math.max(a, 0)]);
    }
  }

  //--- debug demo (?fxdemo=1): explosion 300 m ahead + a missile flying past --

  startDemo(getPlane) {
    this.demo = { plane: getPlane, msl: null, mslT: 0, expT: 0 };
    console.log('fx: demo mode on (?fxdemo=1)');
  }

  _updateDemo(dtSec) {
    const d = this.demo;
    if (!d) return;
    d.mslT += dtSec; d.expT += dtSec;

    const plane = d.plane();
    if (!plane || !plane.rot) return;

    if (d.expT > 4.0) { //mid-size explosion ~300 m ahead of the camera
      d.expT = 0;
      _v.set(0, 0, 1).applyQuaternion(plane.rot);
      _pos.copy(plane.pos).addScaledVector(_v, 300);
      _pos.y -= 20;
      this.spawnExplosion(_pos, 30);
    }

    if (!d.msl) {
      if (d.mslT < 1.0) return;
      //demo missile: spawns left/behind, crosses the view in front
      _v.set(0, 0, 1).applyQuaternion(plane.rot);
      _v2.set(1, 0, 0).applyQuaternion(plane.rot);
      d.msl = {
        pos: plane.pos.clone().addScaledVector(_v, 120).addScaledVector(_v2, -260),
        vel: _v.clone().multiplyScalar(260).addScaledVector(_v2, 95),
      };
      d.msl.pos.y += 40;
      this.attachMissileTrail(d.msl);
      d.mslT = 0;
      return;
    }
    d.msl.pos.addScaledVector(d.msl.vel, dtSec);
    if (d.mslT > 5.0) { //engine: trail fades 5 s after missile death
      this.killTrail(d.msl);
      d.msl = null;
      d.mslT = -3.0; //3 s pause, then respawn
    }
  }

  clear() {
    for (const t of this.tracers) t.active = false;
    for (const e of this.explosions) e.active = false;
    this.quadGeo.setDrawRange(0, 0);
    this.explosionMesh.visible = false;
    for (const slot of this.trails) {
      slot.key = null;
      slot.trail.reset();
      slot.ribbon.visible = slot.smoke.visible = false;
      slot.attrs.rgeo.setDrawRange(0, 0);
      slot.attrs.sgeo.setDrawRange(0, 0);
    }
    this.trailByKey.clear();
    if (this.demo) { this.demo.msl = null; this.demo.mslT = 0; }
    this.flashLight.intensity = 0;
    this.update(0);
  }
}
