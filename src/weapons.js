//Player weapons + damage: mgun, lock-on missiles, enemy mgun fire.
//Pure module: THREE math only, no DOM — runnable in node for tests.
//
//Missile homing is ported from phys/physics.cpp missile::update (626-693):
//target_dir → clamp rotation by rot_max*kdt → speed += accel*kdt clamped to
//max_speed → vel = rot.rotate(0,0,speed). We keep heading as the quaternion
//that maps (0,0,1) to the flight direction (no roll), which reproduces the
//engine's euler-yaw/pitch clamp semantics.

import * as THREE from 'three';

const D2R = Math.PI / 180;

export const GUN_PARAMS = {
  rate: 10, //rounds/s (game fires 4 rounds per 150 ms; ~10/s feels right)
  speed: 1100, //m/s (plus plane velocity)
  lifetime: 2, //s
  spread: 0.6 * D2R,
  damage: 8, //enemy hp 115 (params maxHp)
};

export const MISSILE_PARAMS = {
  //engine values: ios/pack/Arms/ArmsParam.txt ".MISSILE.action/lockon"
  //(km/h converted to m/s; physics.cpp world::add_missile unit conversion)
  speedInit: 800 / 3.6, //m/s launch boost (speedInit 800 km/h)
  accel: 850 / 3.6,     //m/s² (accele 850 km/h per second)
  maxSpeed: 4500 / 3.6, //m/s (speedMax 4500 km/h)
  rotMax: (40 * Math.PI) / 180, //rad/s — rotAngMax 40°/s
  lifetime: 9, //s — endTime 9
  proximity: 25, //m — proximity fuse (web-side; engine hit.length)
  damage: 130, //one missile kills a standard fighter (hp 115), arcade norm
  lockTime: 1.2, //s — web-side lock timer
  lockCone: (30 * Math.PI) / 180, //half-angle — engine lockon.angle 60° cone
  lockRange: 2000, //m — engine lockon.range
  count: 8, //F22 msl count (aircrafts.xml says 226; 8 kept for gameplay)
  reload: 5, //s per missile — engine lockon.reload
};

export const PLAYER_PARAMS = { maxHp: 115 };

const _v = new THREE.Vector3();
const _f2 = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _q = new THREE.Quaternion();
const FWD = new THREE.Vector3(0, 0, 1);

//--- missile entity (exported for the guidance unit test) ----------------------

export class Missile {
  constructor(pos, vel, target) {
    this.pos = pos.clone();
    this.vel = vel.clone();
    this.target = target; //anything with .pos (THREE.Vector3-ish)
    this.rot = new THREE.Quaternion();
    _v.copy(this.vel);
    if (_v.lengthSq() < 1e-12) _v.set(0, 0, 1);
    _v.normalize();
    if (_v.dot(FWD) < -0.9999) _v.set(0.0001, 0.0001, -1).normalize(); //opposite — avoid degenerate quat
    this.rot.setFromUnitVectors(FWD, _v);
    this.ttl = MISSILE_PARAMS.lifetime;
    this.hit = false;
    this.dead = false;
    this.speed = this.vel.length();
  }

  update(dtMs) {
    if (this.dead) return;
    const kdt = dtMs * 0.001;
    this.ttl -= kdt;
    if (this.ttl <= 0) { this.dead = true; return; }

    if (this.target) {
      //target_dir (physics.cpp:665)
      _v.copy(this.target.pos).sub(this.pos);
      const dist = _v.length();
      if (dist < MISSILE_PARAMS.proximity) { //proximity fuse
        this.hit = true;
        this.hitTarget = this.target;
        this.dead = true;
        return;
      }
      _v.divideScalar(dist); //normalize

      //current flight direction
      _f2.set(0, 0, 1).applyQuaternion(this.rot);
      const angle = _f2.angleTo(_v);
      if (angle > 1e-6) {
        //rot_max clamp via kdt (physics.cpp:676-681)
        const maxAngle = MISSILE_PARAMS.rotMax * kdt;
        const t = Math.min(1, maxAngle / angle);
        _axis.crossVectors(_f2, _v);
        if (_axis.lengthSq() < 1e-12) _axis.set(0, 1, 0); //opposite vectors
        else _axis.normalize();
        _f2.applyAxisAngle(_axis, angle * t);
        this.rot.setFromUnitVectors(FWD, _f2);
      }
    } //no target (dumb-fire): fly straight, fuse handled by the weapon system

    //speed += accel*kdt, clamp max_speed; vel = rot.rotate(0,0,speed)
    this.speed = Math.min(this.speed + MISSILE_PARAMS.accel * kdt, MISSILE_PARAMS.maxSpeed);
    _f2.set(0, 0, 1).applyQuaternion(this.rot).multiplyScalar(this.speed);
    this.vel.copy(_f2);
    this.pos.addScaledVector(this.vel, kdt);
  }
}

//--- weapon system --------------------------------------------------------------

const MAX_BULLETS = 512;
const MAX_MISSILES = 8;

function rnd() { return Math.random() * 2 - 1; }

export class WeaponSystem {
  constructor(opts = {}) {
    this.playerHp = PLAYER_PARAMS.maxHp;
    this.gunTimer = 0;
    this.gunFiring = false; //visual indicator for HUD
    this.mslCount = MISSILE_PARAMS.count;
    this.reloadT = 0;
    this.lock = { target: null, progress: 0, locked: false };
    this.bullets = Array.from({ length: MAX_BULLETS }, () => ({
      active: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
      ttl: 0, damage: 0, enemy: false,
    }));
    this.missiles = Array.from({ length: MAX_MISSILES }, () => ({ active: false, m: null }));
    this.onEnemyHit = null; //cb(unit, damage, point)
    this.onPlayerHit = null; //cb(damage)
    this.onBulletSpawn = null; //cb(bullet) — fx tracer hook
    this.onMissileSpawn = null; //cb(missile) — fx trail attach hook
    this.onMissileEnd = null; //cb(missile) — fx trail fade hook
    this.onMissileHit = null; //cb(missile) — audio hook: missile explosion (MISL_HIT)
    this.onFireMissile = null; //cb() — audio hook: SHOT_MSL (plane.cpp:630-675)
    this.onLock = null; //cb() — audio hook: lock-acquired edge (HUD_MSL_LOCK_ON, plane.cpp:715-716)
    this.player = null; //THREE-free: needs pos, vel, rot (Plane-like)
  }

  setPlayer(plane) { this.player = plane; }

  //--- player mgun -----------------------------------------------------------

  //called every update; `firing` = trigger held (Ctrl/Shift)
  updateGunTrigger(dtMs, firing) {
    this.gunFiring = firing;
    if (!firing) { this.gunTimer = 0; return; }
    this.gunTimer += dtMs;
    const period = 1000 / GUN_PARAMS.rate;
    while (this.gunTimer >= period) {
      this.gunTimer -= period;
      this.fireGun();
    }
  }

  fireGun() {
    const p = this.player;
    if (!p) return;
    _v.set(0, 0, 1).applyQuaternion(p.rot); //nose dir + spread
    _v.x += rnd() * GUN_PARAMS.spread;
    _v.y += rnd() * GUN_PARAMS.spread;
    _v.z += rnd() * GUN_PARAMS.spread * 0.3;
    _v.normalize();
    const b = this._freeBullet();
    if (!b) return;
    b.active = true;
    b.enemy = false;
    b.damage = GUN_PARAMS.damage;
    //muzzle at the nose; projectile speed 1100 m/s + plane velocity
    b.pos.copy(p.pos).addScaledVector(_v, 15);
    b.vel.copy(_v).multiplyScalar(GUN_PARAMS.speed).add(p.vel);
    b.ttl = GUN_PARAMS.lifetime;
    if (this.onBulletSpawn) this.onBulletSpawn(b);
  }

  //--- enemy mgun (low accuracy) -----------------------------------------------

  enemyFire(unit, player) {
    _v.copy(player.pos).sub(unit.pos).normalize();
    const spread = 2.5 * D2R; //low accuracy
    _v.x += rnd() * spread;
    _v.y += rnd() * spread;
    _v.z += rnd() * spread * 0.5;
    _v.normalize();
    const b = this._freeBullet();
    if (!b) return;
    b.active = true;
    b.enemy = true;
    b.damage = 4;
    b.pos.copy(unit.pos).addScaledVector(_v, 15);
    _f2.set(0, 0, 1).applyQuaternion(unit.rot);
    b.vel.copy(_v).multiplyScalar(1000).addScaledVector(_f2, unit.speed);
    b.ttl = 2.5;
    if (this.onBulletSpawn) this.onBulletSpawn(b);
  }

  _freeBullet() {
    for (const b of this.bullets) if (!b.active) return b;
    return null;
  }

  //--- lock + missiles ----------------------------------------------------------

  //manual target cycle (gamepad Y / keyboard E): move the lock to the next
  //enemy within 3x lock range, ordered by distance; the lock restarts its
  //acquisition on the new target
  cycleTarget(enemies) {
    const p = this.player;
    if (!p) return false;
    const inRange = [];
    for (const u of enemies) {
      if (u.dead) continue;
      if (u.pos.distanceTo(p.pos) > MISSILE_PARAMS.lockRange * 3) continue;
      inRange.push(u);
    }
    if (inRange.length < 2) return false;
    inRange.sort((a, b) => a.pos.distanceTo(p.pos) - b.pos.distanceTo(p.pos));
    const idx = inRange.indexOf(this.lock.target);
    this.lock.target = inRange[(idx + 1) % inRange.length];
    this.lock.progress = 0;
    this.lock.locked = false;
    return true;
  }

  updateLock(dtMs, enemies) {
    const p = this.player;
    if (!p) return;
    _v.set(0, 0, 1).applyQuaternion(p.rot);
    let best = null, bestD = Infinity;
    for (const u of enemies) {
      if (u.dead) continue;
      _f2.copy(u.pos).sub(p.pos);
      const d = _f2.length();
      if (d > MISSILE_PARAMS.lockRange) continue;
      _f2.divideScalar(d || 1);
      if (_f2.dot(_v) < Math.cos(MISSILE_PARAMS.lockCone)) continue;
      if (d < bestD) { bestD = d; best = u; }
    }
    if (best && best === this.lock.target) {
      this.lock.progress = Math.min(this.lock.progress + dtMs / 1000, MISSILE_PARAMS.lockTime);
      const wasLocked = this.lock.locked;
      this.lock.locked = this.lock.progress >= MISSILE_PARAMS.lockTime;
      if (this.lock.locked && !wasLocked && this.onLock)
        this.onLock(); //lock-acquired edge (hook kept; no audio wired)
    } else {
      this.lock.target = best;
      this.lock.progress = 0;
      this.lock.locked = false;
    }
  }

  fireMissile() {
    const p = this.player;
    if (!p || this.mslCount <= 0) return false;
    const slot = this.missiles.find(s => !s.active);
    if (!slot) return false;
    //fire without a full lock too (like the original): an unguided missile
    //flies straight; guidance only when the lock is complete
    const target = this.lock.locked ? this.lock.target : null;
    _v.set(0, 0, 1).applyQuaternion(p.rot);
    _f2.copy(p.vel).addScaledVector(_v, MISSILE_PARAMS.speedInit);
    const m = new Missile(
      this._tmp3().copy(p.pos).addScaledVector(_v, 20),
      _f2,
      target
    );
    slot.active = true;
    slot.m = m;
    this.mslCount--;
    this.reloadT = MISSILE_PARAMS.reload;
    if (this.onMissileSpawn) this.onMissileSpawn(m);
    if (this.onFireMissile) this.onFireMissile(); //audio: SHOT_MSL
    return true;
  }
  _tmp3() { return _tmp3v; }

  //--- shared update ---------------------------------------------------------------

  //ctx: {enemies, terrain, onEnemyHit(unit,dmg,point), onPlayerHit(dmg)}
  update(dtMs, ctx) {
    const kdt = dtMs * 0.001;

    //reload one missile every `reload` seconds
    if (this.mslCount < MISSILE_PARAMS.count) {
      this.reloadT -= kdt;
      if (this.reloadT <= 0) {
        this.mslCount++;
        this.reloadT = this.mslCount < MISSILE_PARAMS.count ? MISSILE_PARAMS.reload : 0;
      }
    }

    this.updateLock(dtMs, ctx.enemies);

    //bullets
    for (const b of this.bullets) {
      if (!b.active) continue;
      b.ttl -= kdt;
      if (b.ttl <= 0) { b.active = false; continue; }
      b.pos.addScaledVector(b.vel, kdt);
      if (ctx.terrain && b.pos.y < ctx.terrain.getHeight(b.pos.x, b.pos.z)) {
        b.active = false;
        continue;
      }
      if (b.enemy) {
        if (this.player && b.pos.distanceToSquared(this.player.pos) < 12 * 12) {
          b.active = false;
          if (ctx.onPlayerHit) ctx.onPlayerHit(b.damage);
        }
      } else {
        for (const u of ctx.enemies) {
          if (u.dead) continue;
          if (b.pos.distanceToSquared(u.pos) < 14 * 14) {
            b.active = false;
            if (ctx.onEnemyHit) ctx.onEnemyHit(u, b.damage, b.pos);
            break;
          }
        }
      }
    }

    //missiles
    for (const slot of this.missiles) {
      if (!slot.active) continue;
      slot.m.update(dtMs);
      const m = slot.m;
      //dumb-fired missiles (no target): proximity fuse against any enemy
      if (m.target === null && !m.dead) {
        const fuse = MISSILE_PARAMS.proximity;
        for (const u of ctx.enemies) {
          if (u.dead) continue;
          if (m.pos.distanceToSquared(u.pos) < fuse * fuse) {
            m.hit = true;
            m.hitTarget = u;
            m.dead = true;
            break;
          }
        }
      }
      if (m.hit) {
        slot.active = false;
        if (this.onMissileEnd) this.onMissileEnd(m);
        if (this.onMissileHit) this.onMissileHit(m); //audio: MISL_HIT explosion
        if (ctx.onEnemyHit) ctx.onEnemyHit(m.hitTarget || m.target, MISSILE_PARAMS.damage, m.pos);
      } else if (m.dead) {
        slot.active = false;
        if (this.onMissileEnd) this.onMissileEnd(m);
      }
    }
  }

  activeMissiles() {
    return this.missiles.filter(s => s.active).map(s => s.m);
  }

  reset() {
    this.playerHp = PLAYER_PARAMS.maxHp;
    this.gunTimer = 0;
    this.mslCount = MISSILE_PARAMS.count;
    this.reloadT = 0;
    this.lock.target = null;
    this.lock.progress = 0;
    this.lock.locked = false;
    for (const b of this.bullets) b.active = false;
    for (const s of this.missiles) { s.active = false; s.m = null; }
  }
}

const _tmp3v = new THREE.Vector3();
