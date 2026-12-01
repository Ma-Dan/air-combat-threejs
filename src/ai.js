//Simplified flight AI for mission units (f15c / f15m / f14d).
//Pure module: THREE math only, no DOM — runnable in node for smoke tests.
//
//Each unit is a kinematic "point with attitude": constant-ish speed, yaw/pitch
//rate-limited steering toward a desired direction, roll (bank) proportional
//to yaw rate for looks. Conventions match physics.js: forward = +Z local,
//rot applied via local-axis post-multiply.
//
//States: formation | engage | breakoff (ground-avoid is an override, not a state).

import * as THREE from 'three';

const D2R = Math.PI / 180;

//Speeds in m/s. engage = combat speed. hp from the game's params maxHp (115).
export const UNIT_SPECS = {
  f15c: { cruise: 700 / 3.6, engage: 900 / 3.6, hp: 115 },
  f15m: { cruise: 560 / 3.6, engage: 700 / 3.6, hp: 115 },
  f14d: { cruise: 650 / 3.6, engage: 750 / 3.6, hp: 115 },
};

//Steering rate limits (deg/s). Spec suggested yaw ~2.5°/s / pitch ~1.5°/s but
//at 700 km/h that is a ~2.4-minute full circle and the AI looks inert, so
//these are tuned up (documented tuning decision); emergency ground-avoid can
//use the higher `climbPitch` rate.
const RATE = {
  yaw: 10 * D2R,
  pitch: 6 * D2R,
  climbPitch: 14 * D2R,
  roll: 90 * D2R,
  bankPerYaw: 6.0, //roll rad per yaw-rate rad/s, clamped to maxBank
  maxBank: 65 * D2R,
};

const ENGAGE_RANGE = 7000; //m — align=target units engage inside this
const BREAKOFF_DIST = 400; //m — too close, break off
const BREAKOFF_TIME = 5; //s
const GUN_RANGE = 1500; //m
const GUN_CONE = 10 * D2R;
const PLAYER_AVOID_DIST = 300; //m
const BULLET_SPEED = 1100; //m/s, for lead computation

const _fwd = new THREE.Vector3();
const _desired = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _tmp2 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _axisY = new THREE.Vector3(0, 1, 0);
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);
const _quat = new THREE.Quaternion();

function wrapPi(a) {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

export class AiUnit {
  //spec: {type, team, align, pos:{x,y,z}, yaw, offset:[x,y,z]?, follow:'player'?}
  constructor(spec) {
    const s = UNIT_SPECS[spec.type] || UNIT_SPECS.f15c;
    this.type = spec.type;
    this.team = spec.team; //'enemy' | 'ally'
    this.align = spec.align || 'none'; //'target' | 'none'
    this.follow = spec.follow || null; //'player' → formation offset on player
    this.offset = spec.offset ? new THREE.Vector3(...spec.offset) : null;
    this.leader = null; //set by mission after all units exist
    this.pos = new THREE.Vector3(spec.pos.x, spec.pos.y, spec.pos.z);
    this.rot = new THREE.Quaternion().setFromAxisAngle(_axisY, (spec.yaw || 0) * D2R);
    this.speed = s.cruise;
    this.cruise = s.cruise;
    this.engageSpeed = s.engage;
    this.hp = s.hp;
    this.maxHp = s.hp;
    this.dead = false;
    this.state = 'formation';
    this.stateTime = 0;
    this.roll = 0; //current bank angle (rad, + = left wing down... sign kept internally)
    this.yawRate = 0; //rad/s this frame, for banking
    //gun burst scheduling (engage state)
    this.burstCooldown = 2 + Math.random() * 3; //s until next burst
    this.burstLeft = 0; //s of remaining burst
    this.shotTimer = 0;
    this.mesh = null;
    this.vel = new THREE.Vector3(0, 0, 1).applyQuaternion(this.rot).multiplyScalar(this.speed);
  }

  forward(out = _fwd) {
    return out.set(0, 0, 1).applyQuaternion(this.rot);
  }

  update(dtMs, ctx) {
    if (this.dead) return;
    const kdt = dtMs * 0.001;
    this.stateTime += kdt;
    const player = ctx.player;

    //--- state machine -------------------------------------------------------

    const distPlayer = this.pos.distanceTo(player.pos);

    if (this.state === 'formation') {
      const leader = this.follow === 'player' ? player : this.leader;
      if (this.align === 'target' && this.team === 'enemy' && distPlayer < ENGAGE_RANGE) {
        this.state = 'engage';
        this.stateTime = 0;
      } else if (this.team === 'enemy' && leader && leader.dead) {
        //leader down: wingman leaves formation and engages
        this.state = 'engage';
        this.stateTime = 0;
      }
    } else if (this.state === 'engage') {
      if (distPlayer < BREAKOFF_DIST) {
        this.state = 'breakoff';
        this.stateTime = 0;
      }
    } else if (this.state === 'breakoff') {
      if (this.stateTime > BREAKOFF_TIME && distPlayer > BREAKOFF_DIST * 1.5) {
        this.state = 'engage';
        this.stateTime = 0;
      }
    }

    //--- desired direction + speed ------------------------------------------

    let desiredSpeed = this.cruise;
    _desired.copy(this.forward(_tmp2)); //default: keep flying straight

    if (this.state === 'formation') {
      const leader = this.follow === 'player' ? player : this.leader;
      if (leader && this.offset) {
        _tmp.copy(this.offset).applyQuaternion(leader.rot).add(leader.pos);
        _tmp.sub(this.pos);
        const d = _tmp.length();
        if (d < 40) {
          //in the slot: match leader heading/speed
          _desired.set(0, 0, 1).applyQuaternion(leader.rot);
          desiredSpeed = Math.max(60, (leader.vel ? leader.vel.length() : this.cruise));
        } else {
          _desired.copy(_tmp).normalize();
          desiredSpeed = d > 600 ? this.engageSpeed : this.cruise;
        }
      }
    } else if (this.state === 'engage') {
      desiredSpeed = this.engageSpeed;
      //pursue with lead
      _tmp.copy(player.pos).addScaledVector(player.vel, distPlayer / BULLET_SPEED).sub(this.pos);
      _desired.copy(_tmp).normalize();
    } else if (this.state === 'breakoff') {
      desiredSpeed = this.engageSpeed;
      //fly through, nose slightly up, keep current heading
      _desired.copy(this.forward(_tmp2));
      _desired.y = Math.max(_desired.y, 0.25);
      _desired.normalize();
    }

    //--- overrides: player-collision avoid, ground avoid ----------------------

    if (distPlayer < PLAYER_AVOID_DIST) {
      //steer away laterally and up
      _tmp.copy(this.pos).sub(player.pos);
      _tmp.y = Math.abs(_tmp.y) < 50 ? 80 : _tmp.y;
      _desired.copy(_tmp).normalize();
    }

    const terrain = ctx.terrain;
    const groundH = terrain ? terrain.getHeight(this.pos.x, this.pos.z) : 0;
    const predictedAlt = this.pos.y + this.vel.y * 3; //3 s lookahead
    const groundAvoid = groundH + 150 > predictedAlt;
    if (groundAvoid) {
      _desired.set(this.forward(_tmp2).x, 0, this.forward(_tmp2).z).normalize();
      _desired.y = Math.max(0.6, _desired.y);
      _desired.normalize();
    }

    //--- rate-limited steering ------------------------------------------------

    _fwd.copy(this.forward(_tmp2));

    //yaw error around world up
    const yawErr = wrapPi(Math.atan2(_desired.x, _desired.z) - Math.atan2(_fwd.x, _fwd.z));
    const pitchErr = Math.asin(THREE.MathUtils.clamp(_desired.y, -1, 1)) -
      Math.asin(THREE.MathUtils.clamp(_fwd.y, -1, 1));

    const yawRateCap = RATE.yaw;
    const pitchRateCap = groundAvoid ? RATE.climbPitch : RATE.pitch;
    let yawStep = THREE.MathUtils.clamp(yawErr, -yawRateCap * kdt, yawRateCap * kdt);
    let pitchStep = THREE.MathUtils.clamp(pitchErr, -pitchRateCap * kdt, pitchRateCap * kdt);
    this.yawRate = yawStep / (kdt || 1e-9);

    //local-axis rotations (same convention as physics.js Plane)
    _quat.setFromAxisAngle(_axisY, yawStep);
    this.rot.multiply(_quat);
    _quat.setFromAxisAngle(_axisX, -pitchStep); //+pitch about local X = nose down
    this.rot.multiply(_quat);
    this.rot.normalize();

    //--- bank into the turn (visual roll) --------------------------------------

    const targetRoll = THREE.MathUtils.clamp(-this.yawRate * RATE.bankPerYaw, -RATE.maxBank, RATE.maxBank);
    const rollStep = THREE.MathUtils.clamp(targetRoll - this.roll, -RATE.roll * kdt, RATE.roll * kdt);
    this.roll += rollStep;
    _quat.setFromAxisAngle(_axisZ, rollStep);
    this.rot.multiply(_quat);
    this.rot.normalize();

    //--- speed + kinematics ----------------------------------------------------

    const speedTarget = groundAvoid || this.state !== 'formation' ? desiredSpeed : desiredSpeed;
    const accel = 25; //m/s² speed change
    this.speed = THREE.MathUtils.clamp(
      this.speed + THREE.MathUtils.clamp(speedTarget - this.speed, -accel * kdt, accel * kdt),
      80, 400
    );
    this.forward(_fwd).multiplyScalar(this.speed);
    this.vel.copy(_fwd);
    this.pos.addScaledVector(this.vel, kdt);

    //hard floor: never dig into terrain
    if (terrain) {
      const h = terrain.getHeight(this.pos.x, this.pos.z);
      if (this.pos.y < h + 40) {
        this.pos.y = h + 40;
        //pitch attitude up
        _fwd.copy(this.forward(_tmp2));
        if (_fwd.y < 0.3) {
          _quat.setFromAxisAngle(_axisX, -(0.3 - _fwd.y) * 2);
          this.rot.multiply(_quat).normalize();
        }
      }
    }

    //--- gun fire at the player (engage state) ---------------------------------

    if (this.state === 'engage' && ctx.weapons && ctx.enemyFire && this.team === 'enemy') {
      this.burstCooldown -= kdt;
      if (this.burstLeft > 0) {
        this.burstLeft -= kdt;
        this.shotTimer -= kdt;
        if (this.shotTimer <= 0) {
          this.shotTimer = 0.125; //8 rounds/s
          this._tryShoot(ctx, player);
        }
      } else if (this.burstCooldown <= 0) {
        this.burstCooldown = 2.5 + Math.random() * 2.5;
        this.burstLeft = 1.0;
        this.shotTimer = 0;
      }
    }
  }

  _tryShoot(ctx, player) {
    _fwd.copy(this.forward(_tmp2));
    _tmp.copy(player.pos).sub(this.pos);
    const dist = _tmp.length();
    if (dist > GUN_RANGE) return;
    _tmp.normalize();
    if (_tmp.dot(_fwd) < Math.cos(GUN_CONE)) return; //not pointing at the player
    ctx.weapons.enemyFire(this, player);
  }
}
