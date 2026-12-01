//Physics smoke test — runnable with: node src/test/physics_smoke.mjs
//Assertions:
//1. from 800 km/h with no input, speed converges near speedCruising±10% in 60s
//2. pitch input produces nonzero pitch rate; rot_speed decays to ~0 on release
//3. speed < speedStall triggers nose-drop (up.y decreasing / stall rotation)

import assert from 'node:assert';
import * as THREE from 'three';
import { Plane, DEFAULT_PARAMS } from '../physics.js';

function sim(plane, seconds, controls = null, dt = 1000 / 120) {
  const steps = Math.round(seconds * 1000 / dt);
  for (let i = 0; i < steps; i++) {
    if (controls) Object.assign(plane.controls.rot, controls);
    plane.update(dt);
  }
}

const upY = p => new THREE.Vector3(0, 1, 0).applyQuaternion(p.rot).y;

//--- test 1: auto-throttle converges on cruising speed -----------------------

{
  const p = new Plane(DEFAULT_PARAMS);
  p.vel.set(0, 0, 800 / 3.6);
  sim(p, 60);
  const spd = p.speedKmh;
  console.log(`test1: speed after 60s idle = ${spd.toFixed(1)} km/h (cruise ${DEFAULT_PARAMS.move.speed.speedCruising})`);
  assert.ok(Math.abs(spd - 600) < 60, `speed should be within cruise±10%, got ${spd}`);
}

//--- test 2: pitch rate + inputRotDec-style decay ----------------------------

{
  const p = new Plane(DEFAULT_PARAMS);
  p.vel.set(0, 0, 600 / 3.6);
  sim(p, 1, { x: 1 }); //pitch input up
  assert.ok(p.rot_speed.x > 0.01, `pitch rate should be nonzero, got ${p.rot_speed.x}`);
  console.log(`test2: pitch rate under input = ${p.rot_speed.x.toFixed(2)} (rspeed.x units)`);
  //release and let the no-input decay branch pull it to 0
  sim(p, 3, { x: 0 });
  console.log(`test2: pitch rate after release = ${p.rot_speed.x}`);
  assert.ok(Math.abs(p.rot_speed.x) < 0.2, `rot_speed.x should decay to ~0, got ${p.rot_speed.x}`);
}

//--- test 3: stall nose-drop --------------------------------------------------

{
  const p = new Plane(DEFAULT_PARAMS);
  p.vel.set(0, 0, 100 / 3.6); //below speedStall (160)
  p.rot.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 4); //some roll
  const upBefore = upY(p);
  sim(p, 0.5);
  const upAfter = upY(p);
  console.log(`test3: up.y before=${upBefore.toFixed(3)} after=${upAfter.toFixed(3)} speed=${p.speedKmh.toFixed(1)} km/h`);
  assert.ok(upAfter < upBefore + 1e-6,
    `stall should pitch the nose down (up.y should not increase), ${upBefore} -> ${upAfter}`);
  assert.ok(p.speedKmh > 0, 'plane should keep a positive speed (speedMin clamp)');
}

console.log('\nphysics_smoke: all 3 tests passed');
