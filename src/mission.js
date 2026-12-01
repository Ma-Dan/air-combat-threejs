//Mission layer: state machine, unit spawning, radio queue, kill triggers,
//clear/fail states, restart. Port of game's example_air_battle mission
//(mission json + script.lua logic — ported to JS, no lua interpreter).
//
//Pure core: imports only ai/weapons + THREE math. Rendering (fx, meshes, hud)
//is injected by main.js, so the module runs headless in node for tests.

import * as THREE from 'three';
import { AiUnit } from './ai.js';
import { WeaponSystem } from './weapons.js';

//the 7 mission BGM names (demo.cpp:191, 238-240) — local copy so this module
//stays import-pure for node tests (audio.js owns the runtime list)
const MUSIC_NAMES = [
  'BGM_menu', 'BGM_ms10_08', 'BGM_ms06', 'BGM_ms08x',
  'BGM_ms11a', 'BGM_ms11b', 'BGM_ms12_02',
];

//Real mission data — verbatim from the game's example_air_battle zip
//(converter output public/assets/game/mission/air_battle.json): flat
//{x,y,z} + follow/align/on_destroy/on_init attributes. `name`/`unit_name`
//repeat across units ("enemy" ×6, "ally" ×2), so units are identified by
//index; follow targets ("enemy_lead1", "enemy_lead3", "player") are unique.
//Flat positions are normalized to pos:{x,y,z} in load()/normalizeMissionData.
export const MISSION_DATA = {
  name: 'Example air battle',
  location: 'ms30',
  player: { x: -6188.552246, y: 774.468018, z: 7416.408203, yaw: 128 },
  units: [
    { name: 'enemy_lead1', type: 'f15c', team: 'enemy', align: 'target', follow: null, pos: { x: -223.079742, y: 736.513489, z: 3505.697754 }, yaw: -48 },
    { name: 'enemy_lead3', type: 'f15c', team: 'enemy', align: 'target', follow: null, pos: { x: -716.598877, y: 813.235596, z: 2791.342041 }, yaw: -48 },
    { name: 'enemy', type: 'f15c', team: 'enemy', align: 'enemy', follow: 'enemy_lead1', pos: { x: -221.41153, y: 737.009644, z: 3487.312988 }, yaw: -48 },
    { name: 'enemy', type: 'f15c', team: 'enemy', align: 'enemy', follow: 'enemy_lead1', pos: { x: -205.65686, y: 735.242676, z: 3504.500244 }, yaw: -48 },
    { name: 'enemy', type: 'f15c', team: 'enemy', align: 'enemy', follow: 'enemy_lead3', pos: { x: -719.237061, y: 814.992432, z: 2774.876221 }, yaw: -48 },
    { name: 'enemy', type: 'f15c', team: 'enemy', align: 'enemy', follow: 'enemy_lead3', pos: { x: -706.043213, y: 811.994568, z: 2798.929199 }, yaw: -48 },
    { name: 'enemy', type: 'f15m', team: 'enemy', align: 'target', follow: null, pos: { x: -2576.435059, y: 738.554199, z: 4556.626465 }, yaw: -48 },
    { name: 'enemy', type: 'f15m', team: 'enemy', align: 'target', follow: null, pos: { x: -2202.205566, y: 729.003967, z: 4940.595215 }, yaw: -48 },
    { name: 'ally', type: 'f14d', team: 'ally', align: 'ally', follow: 'player', pos: { x: -6202.070801, y: 770.525879, z: 7399.430664 }, yaw: 132 },
    { name: 'ally', type: 'f14d', team: 'ally', align: 'ally', follow: 'player', pos: { x: -6176.633789, y: 765.250366, z: 7430.86377 }, yaw: 132 },
  ],
  //script.lua → radio lines (init)
  radioInit: [
    { speaker: 'Motorjaw', team: 'ally', text: 'OK, let\'s do this!', seconds: 4 },
    { speaker: 'Enemy', team: 'enemy', text: 'Oh noes! It\'s the one-winged ghosts of moebius!\nWe\'re all doomed!', seconds: 4 },
    { speaker: 'Motorjaw', team: 'ally', text: 'Wow! Looks like we\'re getting popular', seconds: 4 },
  ],
};

//Normalize a mission json (flat converter schema or nested spec) into the
//shape the runtime expects: pos:{x,y,z}, keeping every attribute
//(align, on_destroy, on_init, follow, active, ...) verbatim.
//  flat: {x,y,z, yaw, ...}   →   pos: {x,y,z}
//Follow-units without an explicit formation offset get a derived default
//trail offset (index-based staggered wingman slots behind the leader) —
//the real mission data has positions but no offsets.
export function normalizeMissionData(j) {
  if (!j || !Array.isArray(j.units)) return null;
  const units = j.units.map(u => {
    const spec = { ...u };
    if (!spec.pos && Number.isFinite(u.x) && Number.isFinite(u.y) && Number.isFinite(u.z))
      spec.pos = { x: u.x, y: u.y, z: u.z };
    if (!spec.team) //fallback derivation: enemies carry align/on_destroy, allies follow the player
      spec.team = u.follow === 'player' ? 'ally' : 'enemy';
    return spec;
  });
  //derived wingman offsets: slot 1 left -60m/-90m behind, slot 2 right, ...
  //applies to any follow-unit lacking an explicit offset (incl. 'player')
  const slot = new Map();
  for (const u of units) {
    if (!u.follow || u.offset) continue;
    const n = (slot.get(u.follow) || 0) + 1;
    slot.set(u.follow, n);
    const side = n % 2 === 1 ? -1 : 1;
    const rank = Math.ceil(n / 2);
    u.offset = [side * 60 * rank, -8 * rank, -90 * rank];
  }
  return {
    ...j,
    units,
    player: j.player || {},
    radioInit: Array.isArray(j.radioInit)
      ? j.radioInit
      : MISSION_DATA.radioInit, //real json has none — script.lua port
  };
}

const RADIO_KILL_LINES = {
  3: { speaker: 'Motorjaw', team: 'ally', text: 'Three to go', seconds: 3 },
  1: { speaker: 'Motorjaw', team: 'ally', text: 'Only one left', seconds: 3 },
  0: { speaker: 'Motorjaw', team: 'ally', text: 'Good game', seconds: 6 },
};

export class Mission {
  //deps: {plane, terrain, fx?, hud?, createUnitMesh?, audio?}
  //opts: {enemyFire: true, mslDamage?…}
  //audio (src/audio.js AudioBus) is optional — absent in node tests.
  constructor({ plane, terrain, fx = null, hud = null, createUnitMesh = null, audio = null, opts = {} }) {
    this.plane = plane;
    this.terrain = terrain || { getHeight: () => 0 };
    this.fx = fx;
    this.hud = hud;
    this.createUnitMesh = createUnitMesh;
    this.audio = audio;
    this.opts = Object.assign({ enemyFire: true }, opts);
    this.data = null;
    this.units = [];
    this.weapons = new WeaponSystem();
    this.weapons.setPlayer(plane);
    this.state = 'idle'; //idle | progress | accomplished | failed
    this.time = 0;
    this.playerDead = false;
    this.playerDeadTimer = 0;
    this.radioQueue = [];
    this.radioCurrent = null;
    this.radioTimeLeft = 0;
    this.radioLog = []; //every line fired, in order (for tests/debug)
  }

  async load() {
    //prefer the shipped mission json (converter schema: flat x/y/z), fall
    //back to embedded data — both go through the same normalization path
    try {
      const r = await fetch('/assets/game/mission/air_battle.json');
      if (r.ok) {
        const j = await r.json();
        const norm = normalizeMissionData(j);
        if (norm) {
          this.data = norm;
          console.log('mission: loaded /assets/game/mission/air_battle.json');
          return;
        }
      }
    } catch { /* headless / no file → fallback */ }
    this.data = normalizeMissionData(MISSION_DATA) || MISSION_DATA;
    console.log('mission: embedded fallback data in use');
  }

  get enemies() { return this.units.filter(u => u.team === 'enemy' && !u.dead); }
  get alive() { return this.units.filter(u => !u.dead); }
  get killCount() {
    return this.data.units.filter(u => u.team === 'enemy').length - this.enemies.length;
  }
  get enemyTotal() { return this.data.units.filter(u => u.team === 'enemy').length; }
  get playerHp() { return this.weapons.playerHp; }

  async start() {
    const d = this.data;
    this.units = d.units.map(spec => {
      const u = new AiUnit(spec);
      u.spec = spec;
      return u;
    });
    //wire formation leaders: real schema uses `follow` (leader names are
    //unique even where unit names repeat); legacy specs used `leader`
    const byName = new Map(this.units.map(u => [u.spec.name, u]));
    for (const u of this.units) {
      const leadName = u.spec.follow || u.spec.leader;
      if (leadName && leadName !== 'player') u.leader = byName.get(leadName) || null;
    }
    //player spawn from mission data
    this.plane.pos.set(d.player.x, d.player.y, d.player.z);
    this.plane.rot.setFromAxisAngle(new THREE.Vector3(0, 1, 0), d.player.yaw * Math.PI / 180);
    this.plane.vel.set(0, 0, 1).applyQuaternion(this.plane.rot).multiplyScalar(600 / 3.6);
    this.plane.rot_speed.set(0, 0, 0);
    this.plane.thrust_time = 0;
    this.weapons.reset();
    this.weapons.setPlayer(this.plane);
    //fx hooks: one tracer streak per fired bullet; missile trails attach on
    //launch and fade for 5 s after missile death (engine missile_trail)
    if (this.fx) {
      this.weapons.onBulletSpawn = (b) =>
        this.fx.spawnTracer(b.pos, b.vel, b.enemy ? 0xff8866 : 0xffe0a0);
      this.weapons.onMissileSpawn = (m) => this.fx.attachMissileTrail(m);
      this.weapons.onMissileEnd = (m) => this.fx.killTrail(m);
    }
    //audio hooks (engine cues — see plane.cpp triggers):
    //SHOT_MSL on launch (random variant), MISL_HIT on missile explosion,
    //HUD_MSL_LOCK_ON on lock-acquired edge
    if (this.audio) {
      this.weapons.onFireMissile = () => this.audio.playCue('SHOT_MSL');
      this.weapons.onMissileHit = (m) => this.audio.playCue('MISL_HIT', { pos: m.pos });
      //lock tone: continuous loop managed in main.js (HUD_WEP_CHANGE.0)
      //mission BGM from the fixed 7-name list (demo.cpp:238-240)
      this.audio.stopMusic();
      const bgm = MUSIC_NAMES[(Math.random() * MUSIC_NAMES.length) | 0];
      this.audio.playMusic(bgm);
    }
    this.state = 'progress';
    this.time = 0;
    this.playerDead = false;
    this.playerDeadTimer = 0;
    this.radioQueue = [];
    this.radioCurrent = null;
    this.radioTimeLeft = 0;
    for (const line of d.radioInit) this.radio(line);
    //meshes (createUnitMesh may be async — glb load / placeholder)
    if (this.createUnitMesh) {
      const meshes = await Promise.all(this.units.map(u => this.createUnitMesh(u)));
      this.units.forEach((u, i) => (u.mesh = meshes[i]));
    }
    if (this.fx) this.fx.clear();
    if (this.hud) { this.hud.showResults(null); this.hud.setPaused(false); }
  }

  restart() { return this.start(); }

  radio(line) {
    this.radioQueue.push({ ...line });
    this.radioLog.push(`${line.speaker}: ${String(line.text).split('\n')[0]}`);
  }

  update(dtMs) {
    const kdt = dtMs * 0.001;

    //radio always plays (also after mission end — "Good game" over the results)
    if (this.radioCurrent) {
      this.radioTimeLeft -= kdt;
      if (this.radioTimeLeft <= 0) this.radioCurrent = null;
    } else if (this.radioQueue.length) {
      this.radioCurrent = this.radioQueue.shift();
      this.radioTimeLeft = this.radioCurrent.seconds;
    }

    if (this.state === 'progress') {
      this.time += kdt;
      const ctx = {
        player: this.plane,
        units: this.units,
        terrain: this.terrain,
        weapons: this.weapons,
        enemyFire: this.opts.enemyFire,
      };
      for (const u of this.units) u.update(dtMs, ctx);

      this.weapons.update(dtMs, {
        enemies: this.enemies,
        terrain: this.terrain,
        onEnemyHit: (u, dmg, point) => this.onEnemyHit(u, dmg, point),
        onPlayerHit: (dmg) => this.onPlayerHit(dmg),
      });
      //missile trail visuals are driven by fx.update (main loop) via the
      //onMissileSpawn/onMissileEnd hooks above
    } else if (this.state === 'failed-pending') {
      this.playerDeadTimer -= kdt;
      if (this.playerDeadTimer <= 0) this._setState('failed');
    }

    //sync unit meshes
    for (const u of this.units) {
      if (!u.mesh) continue;
      u.mesh.visible = !u.dead;
      if (!u.dead) {
        u.mesh.position.copy(u.pos);
        u.mesh.quaternion.copy(u.rot);
      }
    }
  }

  onEnemyHit(unit, damage, point) {
    if (unit.dead) return;
    unit.hp -= damage;
    if (this.fx && point) this.fx.spawnHitSpark(point);
    if (unit.hp <= 0) this._destroyUnit(unit);
  }

  _destroyUnit(unit) {
    unit.dead = true;
    //engine radius: game/units.cpp:40 spawn_explosion(get_pos(), 30.0f)
    if (this.fx) this.fx.spawnExplosion(unit.pos, 30);
    //audio: MISL_HIT plays on the explosion (world.cpp:220)
    if (this.audio) this.audio.playCue('MISL_HIT', { pos: unit.pos });
    const remaining = this.enemies.length;
    const line = RADIO_KILL_LINES[remaining];
    if (line) {
      this.radio(line);
      //MISSION_UPDATE cue omitted: auditioned as noise (user decision)
    }
    if (remaining === 0) this._missionClear();
  }

  _missionClear() {
    this._setState('accomplished');
    //results overlay handled by hud consumer via state
  }

  onPlayerHit(damage) {
    if (this.state !== 'progress') return;
    this.weapons.playerHp -= damage;
    if (this.hud) this.hud.damageFlash();
    if (this.weapons.playerHp <= 0) this.killPlayer();
  }

  killPlayer() {
    if (this.playerDead || this.state !== 'progress') return;
    this.playerDead = true;
    //engine radius: game/plane.cpp:951 spawn_explosion(get_pos(), 20.0f)
    if (this.fx) this.fx.spawnExplosion(this.plane.pos, 20);
    //audio: PLAYER_CRASH_AIRPLANE on death (world.cpp:644)
    if (this.audio) this.audio.playCue('PLAYER_CRASH_AIRPLANE', { pos: this.plane.pos });
    //fail after 2 s (explosion plays out)
    this.state = 'failed-pending';
    this.playerDeadTimer = 2;
  }

  crashPlayer() { //ground collision = player death
    this.killPlayer();
  }

  _setState(s) {
    this.state = s;
    //audio: MISSION_CLEAR / MISSION_FAILED + stop the mission BGM
    //(world.cpp:886-903); engine loops also wind down on mission end
    if (this.audio) {
      if (s === 'accomplished') this.audio.playCue('MISSION_CLEAR');
      else if (s === 'failed') this.audio.playCue('MISSION_FAILED');
      if (s === 'accomplished' || s === 'failed') {
        this.audio.stopMusic();
        this.audio.stopAllLoops();
      }
    }
    if (this.hud) this.hud.showResults(s === 'accomplished' ? 'MISSION ACCOMPLISHED' : s === 'failed' ? 'MISSION FAILED' : null, this.time);
  }

  get statusText() {
    switch (this.state) {
      case 'progress': return 'MISSION: IN PROGRESS';
      case 'accomplished': return 'MISSION: ACCOMPLISHED';
      case 'failed-pending': return 'MISSION: —';
      case 'failed': return 'MISSION: FAILED';
      default: return 'MISSION: —';
    }
  }
}
