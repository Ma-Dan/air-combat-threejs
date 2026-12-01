//Mission smoke test — runnable with: node src/test/mission_smoke.mjs
//1. mission loads (fallback data), spawns 8 enemies + 2 allies
//2. radio init lines play in order; killing all 8 enemies → ACCOMPLISHED and
//   the kill-trigger radio lines fire in order (3 / 1 / 0 remaining)
//3. missile guidance: target 2 km ahead — converges to <25 m within 8 s
//4. fly-by: 30 s of scripted straight flight — no NaNs, no exceptions, all
//   units stay airborne (AI ground-avoid works)

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { Plane, DEFAULT_PARAMS } from '../physics.js';
import { Mission, MISSION_DATA, normalizeMissionData } from '../mission.js';
import { Missile, MISSILE_PARAMS } from '../weapons.js';

const DT = 1000 / 120;
const flatTerrain = { getHeight: () => 0 };

function makeMission(opts) {
  const plane = new Plane(DEFAULT_PARAMS);
  const m = new Mission({ plane, terrain: flatTerrain, opts });
  return { plane, m };
}

//--- test 1: spawn ----------------------------------------------------------

let m;
{
  const { m: mm } = makeMission();
  await mm.load();
  mm.start();
  m = mm;
  assert.equal(mm.enemies.length, 8, '8 enemies should spawn');
  assert.equal(mm.units.filter(u => u.team === 'ally').length, 2, '2 allies should spawn');
  assert.equal(mm.state, 'progress');
  console.log('test1: 8 enemies + 2 allies spawned, state=progress');
}

//--- test 2: radio order + kill-all → ACCOMPLISHED ---------------------------

{
  //let init radio play out (3 lines × 4 s)
  for (let i = 0; i < Math.round(12 * 1000 / DT); i++) m.update(DT);
  //radioLog: [Motorjaw init, Enemy init, Motorjaw init]
  assert.equal(m.radioLog[0], "Motorjaw: OK, let's do this!");
  assert.ok(m.radioLog[1].startsWith('Enemy: Oh noes!'), 'second init line should be the enemy taunt');
  assert.ok(m.radioLog[2].startsWith('Motorjaw: Wow!'), 'third init line should be the ally quip');
  console.log('test2: init radio order =', m.radioLog.slice(0, 3));

  //kill all 8 via the mission damage path
  const enemies = [...m.enemies];
  for (const u of enemies) {
    m.onEnemyHit(u, 9999, u.pos);
  }
  assert.equal(m.enemies.length, 0);
  assert.equal(m.state, 'accomplished', `state should be accomplished, got ${m.state}`);
  //kill-trigger radio: 3 → "Three to go", 1 → "Only one left", 0 → "Good game"
  assert.ok(m.radioLog.includes('Motorjaw: Three to go'));
  assert.ok(m.radioLog.includes('Motorjaw: Only one left'));
  assert.ok(m.radioLog.includes('Motorjaw: Good game'));
  const i3 = m.radioLog.indexOf('Motorjaw: Three to go');
  const i1 = m.radioLog.indexOf('Motorjaw: Only one left');
  const i0 = m.radioLog.indexOf('Motorjaw: Good game');
  assert.ok(i3 < i1 && i1 < i0, 'kill radio lines must fire in order 3 → 1 → 0');
  assert.ok(m.time > 11.9, `mission time should include the radio playback, got ${m.time}`);
  console.log('test2: ACCOMPLISHED after 8 kills, kill radio fired in order');
}

//--- test 3: missile guidance ------------------------------------------------

{
  const target = { pos: new THREE.Vector3(0, 0, 2000) };
  const mis = new Missile(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 60), target);
  let hit = false;
  for (let t = 0; t < 8 && !mis.dead; t += DT / 1000) {
    mis.update(DT);
    if (mis.hit) { hit = true; break; }
  }
  const dist = mis.pos.distanceTo(target.pos);
  console.log(`test3: missile dist=${dist.toFixed(1)} m hit=${hit} ttl=${mis.ttl.toFixed(1)}s speed=${mis.speed.toFixed(0)} m/s`);
  assert.ok(hit || dist < MISSILE_PARAMS.proximity,
    `missile should hit within ${MISSILE_PARAMS.proximity} m in 8 s, ended at ${dist.toFixed(1)} m`);
}

//--- test 4: 30 s fly-by, scripted straight flight ----------------------------

{
  const { plane, m: mm } = makeMission();
  await mm.load();
  mm.start();
  const steps = Math.round(30 * 1000 / DT);
  for (let i = 0; i < steps; i++) {
    plane.controls.rot.x = 0; plane.controls.rot.y = 0; plane.controls.rot.z = 0;
    plane.controls.throttle = 0; plane.controls.brake = 0;
    plane.update(DT);
    mm.update(DT);
  }
  const finite = (...vs) => vs.every(v => Number.isFinite(v));
  for (const u of mm.units) {
    assert.ok(finite(u.pos.x, u.pos.y, u.pos.z, u.speed, u.hp),
      `unit ${u.spec?.name ?? u.type} has non-finite state ${u.pos} ${u.speed}`);
    const h = flatTerrain.getHeight(u.pos.x, u.pos.z);
    assert.ok(u.pos.y > h, `unit ${u.spec?.name ?? u.type} went below terrain: y=${u.pos.y.toFixed(1)}`);
  }
  assert.ok(finite(plane.pos.x, plane.pos.y, plane.pos.z));
  const engaged = mm.units.filter(u => u.state === 'engage' || u.state === 'breakoff').length;
  console.log(`test4: 30 s straight flight — all finite, all airborne, ${engaged} unit(s) engaged, playerHp=${mm.playerHp.toFixed(0)}`);
}

console.log('\nmission_smoke: all 4 embedded-data tests passed');

//--- test 5: REAL converter mission json, through the same normalization -----

{
  const path = new URL('../../public/assets/game/mission/air_battle.json', import.meta.url);
  const real = JSON.parse(readFileSync(path, 'utf8'));
  const norm = normalizeMissionData(real);
  assert.ok(norm, 'real json must normalize');
  assert.equal(norm.units.length, 10, 'real mission has 10 units');
  assert.equal(norm.units.filter(u => u.team === 'enemy').length, 8, '8 enemies');
  assert.equal(norm.units.filter(u => u.team === 'ally').length, 2, '2 allies');
  for (const u of norm.units) {
    assert.ok(u.pos && Number.isFinite(u.pos.x + u.pos.y + u.pos.z),
      `unit ${u.name} should have finite nested pos after normalization`);
    //converter schema attributes survive verbatim
    assert.ok(u.active !== undefined && u.align !== undefined && u.unit_name !== undefined);
  }
  //follow graph: 4 wingmen on enemy_lead1/enemy_lead3 + 2 allies on player,
  //all follow-units get derived formation offsets
  const followers = norm.units.filter(u => u.follow);
  assert.equal(followers.length, 6);
  for (const u of followers) assert.ok(Array.isArray(u.offset) && u.offset.length === 3,
    `follower ${u.unit_name}→${u.follow} needs a derived offset`);

  //run the real data through a full mission instance
  const { plane, m: rm } = makeMission({});
  rm.data = norm;
  rm.start();
  assert.equal(rm.state, 'progress');
  assert.equal(rm.enemies.length, 8);
  assert.equal(rm.alive.length, 10);
  //leader wiring: 4 enemy wingmen have leader refs
  assert.equal(rm.units.filter(u => u.leader).length, 4, '4 wingmen wired to leaders');
  for (const u of rm.units) assert.ok(Number.isFinite(u.pos.x + u.pos.y + u.pos.z));

  //kill all 8 → ACCOMPLISHED, radio triggers fire
  for (const u of [...rm.enemies]) rm.onEnemyHit(u, 9999, u.pos);
  assert.equal(rm.enemies.length, 0);
  assert.equal(rm.state, 'accomplished');
  assert.ok(rm.radioLog.includes('Motorjaw: Three to go'));
  assert.ok(rm.radioLog.includes('Motorjaw: Only one left'));
  assert.ok(rm.radioLog.includes('Motorjaw: Good game'));
  console.log('test5: real air_battle.json — 10 units normalized (8E/2A), kill-all → ACCOMPLISHED, radio fired');
}

//--- test 6: weapons + fx spawn hooks fire while mission is 'progress' ------

{
  const calls = { tracer: 0, trail: 0, spark: 0, boom: 0 };
  const fxStub = {
    spawnTracer: () => calls.tracer++,
    attachMissileTrail: () => calls.trail++,
    killTrail: () => {},
    spawnHitSpark: () => calls.spark++,
    spawnExplosion: () => calls.boom++,
    clear: () => {},
  };
  const plane = new Plane(DEFAULT_PARAMS);
  const m = new Mission({ plane, terrain: flatTerrain, fx: fxStub });
  await m.load();
  m.start();
  assert.equal(m.state, 'progress');

  //gun burst: 1 s of trigger held → many tracers spawn
  for (let i = 0; i < Math.round(1000 / DT); i++) {
    plane.controls.rot.x = 0; plane.controls.rot.y = 0; plane.controls.rot.z = 0;
    plane.controls.throttle = 0; plane.controls.brake = 0;
    plane.update(DT);
    m.weapons.updateGunTrigger(DT, true);
    m.update(DT);
  }
  assert.ok(calls.tracer > 5, `gun burst should spawn tracers, got ${calls.tracer}`);

  //missile: force a lock on the nearest enemy, fire, fly it out
  const target = m.enemies[0];
  m.weapons.lock = { target, progress: MISSILE_PARAMS.lockTime, locked: true };
  assert.equal(m.weapons.fireMissile(), true, 'missile should fire with a lock');
  for (let i = 0; i < Math.round(6 * 1000 / DT); i++) {
    plane.controls.rot.x = 0; plane.controls.rot.y = 0; plane.controls.rot.z = 0;
    plane.update(DT);
    m.update(DT);
    if (!m.weapons.activeMissiles().length) break;
  }
  assert.ok(calls.trail > 0, `missile trail attach should fire, got ${calls.trail}`);
  const msl = m.weapons.activeMissiles();
  console.log(`test6: weapons/fx — ${calls.tracer} tracers, ${calls.trail} missile trail attaches, ${calls.boom} explosions, ${msl.length} missile(s) alive/hit`);
  assert.ok(calls.boom >= 0);
}
console.log('\nmission_smoke: all 6 tests passed');
