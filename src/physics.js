//Flight physics port of open-horizon phys/physics.cpp plane::update (lines 509-623).
//Pure module: only THREE math, no DOM. Runnable in node for smoke tests.
//
//Axis conventions (nya engine): forward = +Z, right = +X, up = +Y — same as
//three.js, so no axis remap is needed. rotations are applied as
//rot = rot * quat(localAxis, angle) (post-multiply = local-frame rotation),
//which maps directly to THREE.Quaternion#multiply.
//
//Internal velocity unit: the engine multiplies vel by meps_to_kmph (3.6) at
//entry and kmph_to_meps (1/3.6) at exit; all the intermediate math in
//plane::update is done in km/h-scaled numbers. Kept faithfully here.

import * as THREE from 'three';

export const meps_to_kmph = 3.6;
export const kmph_to_meps = 1 / 3.6;
const D2R = Math.PI / 180;

//nya_math::tend (physics.cpp:32): move value toward target by at most `speed`.
function tend(value, target, speed) {
  const diff = target - value;
  if (diff > speed) return value + speed;
  if (-diff > speed) return value - speed;
  return target;
}

//plane_params::graph<T>::get — 10-entry graph indexed by arg*10, clamped,
//linear interpolation between entries.
function graphGet(values, arg) {
  const idx = Math.floor(arg * 10);
  if (idx < 0) return values[0];
  if (idx >= 9) return values[9];
  const k = arg * 10 - idx;
  return values[idx] * (1 - k) + values[idx + 1] * k;
}

function graphVec3Get(values, arg, out) {
  const idx = Math.floor(arg * 10);
  const i = Math.min(Math.max(idx, 0), 8);
  const k = Math.min(Math.max(arg * 10, 0), 9) - i;
  out.set(
    values[i][0] * (1 - k) + values[i + 1][0] * k,
    values[i][1] * (1 - k) + values[i + 1][1] * k,
    values[i][2] * (1 - k) + values[i + 1][2] * k
  );
  return out;
}

//plane_params::argument — maps a raw value (speed km/h) through 10 keys to
//[0,1] for the graphs.
class Argument {
  constructor(keys) {
    this.values = keys.slice();
    this.ks = new Array(10).fill(0);
    this.calculateDiffs();
  }
  calculateDiffs() {
    for (let i = 0; i < 9; ++i) {
      const diff = this.values[i + 1] - this.values[i];
      this.ks[i] = diff > 0 ? 1 / diff : 0;
    }
  }
  get(value) {
    if (value < this.values[0]) return 0;
    if (value >= this.values[9]) return 1;
    for (let i = 8; i >= 0; --i)
      if (value >= this.values[i])
        return (i + this.ks[i] * (value - this.values[i])) * 0.1;
    return 0;
  }
}

//Fallback params (roughly F22-flavoured) so the sim flies before the decoded
//params/f22a.json lands. Overridden by loadParams() when the json exists.
export const DEFAULT_PARAMS = {
  move: {
    speed: { speedMax: 2850, speedCruising: 600, speedStall: 160, speedMin: 150 },
    accel: { acceleR: 2.4, deceleR: 9.5, thrustMinWait: 3.0, powerAfterBurnerR: 1.5 },
  },
  rot: {
    rotStallR: 5.0,
    pitchUpDownR: 0.8,
    addRotR: new THREE.Vector3(8.5, 8.0, 6.5),
    decRotR: new THREE.Vector3(3.0, 2.5, 3.5),
  },
  rotgraph: {
    //speed keys: 0,300,346,600,1000,1400,1800,2200,2850,3000 km/h
    speedKeys: [0, 300, 346, 600, 1000, 1400, 1800, 2200, 2850, 3000],
    //rot rates per graph slot [pitch, yaw, roll]; top end ~ (300, 105, 250)
    speedRot: [
      [60, 16, 90],
      [150, 45, 160],
      [200, 62, 220],
      [260, 80, 240],
      [290, 95, 250],
      [300, 105, 255],
      [295, 100, 250],
      [285, 98, 245],
      [295, 102, 248],
      [300, 105, 250],
    ],
    rotGravR: new Array(10).fill(null).map(() => [5.0, 3.0, 0.0]),
  },
};

function asVec3(v) {
  if (Array.isArray(v)) return new THREE.Vector3(v[0], v[1], v[2]);
  return new THREE.Vector3(v.x, v.y, v.z);
}

//Merge a decoded params json (params/f22a.json) over DEFAULT_PARAMS.
//Accepts the fields described by the asset contract:
//move.speed.*, move.accel.*, rot.*, rotgraph.speedKeys/speedRot/rotGravR.
export function loadParams(json) {
  const p = JSON.parse(JSON.stringify(DEFAULT_PARAMS));
  const s = json.move?.speed; if (s) Object.assign(p.move.speed, s);
  const a = json.move?.accel; if (a) Object.assign(p.move.accel, a);
  const r = json.rot;
  if (r) {
    for (const k of ['rotStallR', 'pitchUpDownR']) if (r[k] !== undefined) p.rot[k] = r[k];
    for (const k of ['addRotR', 'decRotR']) if (r[k] !== undefined) p.rot[k] = asVec3(r[k]);
  }
  const g = json.rotgraph;
  if (g) {
    if (g.speedKeys) p.rotgraph.speedKeys = g.speedKeys.slice(0, 10);
    if (g.speedRot) p.rotgraph.speedRot = g.speedRot.slice(0, 10).map(asVec3ToArray);
    if (g.rotGravR) p.rotgraph.rotGravR = g.rotGravR.slice(0, 10).map(asVec3ToArray);
  }
  return p;
}
function asVec3ToArray(v) { return Array.isArray(v) ? v.slice(0, 3) : [v.x, v.y, v.z]; }

const _quat = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();
const _tmp = new THREE.Vector3();

export class Plane {
  constructor(params = DEFAULT_PARAMS) {
    this.params = params;
    this.pos = new THREE.Vector3(0, 1500, 0);
    this.rot = new THREE.Quaternion();
    this.vel = new THREE.Vector3(0, 0, 0); //m/s; km/h-scaled inside update
    this.rot_speed = new THREE.Vector3(); //x=pitch, y=yaw, z=roll
    this.thrust_time = 0;
    this.controls = { rot: { x: 0, y: 0, z: 0 }, throttle: 0, brake: 0 };
    this._speedArg = new Argument(params.rotgraph.speedKeys);
  }

  get speedKmh() { return this.vel.length() * meps_to_kmph; }
  get_ab() { return this.thrust_time >= this.params.move.accel.thrustMinWait; }
  get_thrust() {
    const p = this.params;
    const spd = Math.max(this.speedKmh - p.move.speed.speedMin, 0) /
      (p.move.speed.speedCruising - p.move.speed.speedMin);
    return 0.5 * (Math.min(spd, 1) + this.thrust_time / p.move.accel.thrustMinWait);
  }

  _rotAround(axis, angle) {
    _quat.setFromAxisAngle(axis, angle);
    this.rot.multiply(_quat); //rot = rot * quat(localAxis, angle)
  }

  update(dt) { //dt in milliseconds — faithful to plane::update(int dt)
    const kdt = dt * 0.001;
    const vel = this.vel;
    vel.multiplyScalar(meps_to_kmph);

    const p = this.params;
    const c = this.controls;

    let speed = vel.length();
    const speed_arg = this._speedArg.get(speed);
    const rspeed = graphVec3Get(p.rotgraph.speedRot, speed_arg, _tmp).clone();

    const eps = 0.001;

    //rot_speed targets per axis (x=pitch, y=yaw, z=roll) — tend() toward
    //control targets with addRotR-scaled accel, decays to 0 on release.
    const rot_speed = this.rot_speed;
    if (Math.abs(c.rot.z) > eps)
      rot_speed.z = tend(rot_speed.z, c.rot.z * rspeed.z, p.rot.addRotR.z * Math.abs(c.rot.z) * kdt * 100.0);
    else
      rot_speed.z = tend(rot_speed.z, 0, p.rot.addRotR.z * kdt * 40.0);

    if (Math.abs(c.rot.y) > eps)
      rot_speed.y = tend(rot_speed.y, -c.rot.y * rspeed.y, p.rot.addRotR.y * Math.abs(c.rot.y) * kdt * 50.0);
    else
      rot_speed.y = tend(rot_speed.y, 0, p.rot.addRotR.y * kdt * 10.0);

    if (Math.abs(c.rot.x) > eps)
      rot_speed.x = tend(rot_speed.x, c.rot.x * rspeed.x, p.rot.addRotR.x * Math.abs(c.rot.x) * kdt * 100.0);
    else
      rot_speed.x = tend(rot_speed.x, 0, p.rot.addRotR.x * kdt * 40.0);

    //get local axes

    _forward.set(0, 0, 1).applyQuaternion(this.rot);
    _up.set(0, 1, 0).applyQuaternion(this.rot);
    _right.set(1, 0, 0).applyQuaternion(this.rot);

    //rotation — engine magic factors: roll 0.7, yaw 0.12,
    //pitch 0.13 + 0.05*(1-|up.y|) * high_g_turn * pitchUpDownR

    const high_g_turn = 1.0 + c.brake * 0.5;
    this._rotAround(_axis.set(0, 0, 1), rot_speed.z * kdt * D2R * 0.7);
    this._rotAround(_axis.set(0, 1, 0), rot_speed.y * kdt * D2R * 0.12);
    this._rotAround(
      _axis.set(1, 0, 0),
      rot_speed.x * kdt * D2R *
        (0.13 + 0.05 * (1 - Math.abs(_up.y))) *
        high_g_turn *
        (rot_speed.x < 0 ? 1.0 : 1.0 * p.rot.pitchUpDownR)
    );

    //nose goes down while upside-down (rotGravR)

    const rot_grav = graphVec3Get(p.rotgraph.rotGravR, speed_arg, _tmp);
    this._rotAround(_axis.set(1, 0, 0), -(1.0 - _up.y) * kdt * D2R * rot_grav.x * 0.5);
    this._rotAround(_axis.set(0, 1, 0), -_right.y * kdt * D2R * rot_grav.y * 0.5);

    //nose goes down during stall

    if (speed < p.move.speed.speedStall) {
      const stallRotSpeed = p.rot.rotStallR * kdt * D2R * 10.0;
      this._rotAround(_axis.set(1, 0, 0), _up.y * stallRotSpeed);
      this._rotAround(_axis.set(0, 1, 0), -_right.y * stallRotSpeed);
    }

    //adjust throttle to fit cruising speed (auto-throttle when idle)

    let throttle = c.throttle;
    let brake = c.brake;
    if (brake < 0.01 && throttle < 0.01) {
      if (speed < p.move.speed.speedCruising)
        throttle = Math.min((p.move.speed.speedCruising - speed) * 0.1, 0.5);
      else if (speed > p.move.speed.speedCruising)
        brake = Math.min((speed - p.move.speed.speedCruising) * 0.1, 0.1);
    }

    //afterburner ramp

    if (c.throttle > 0.3) {
      this.thrust_time += kdt;
      if (this.thrust_time >= p.move.accel.thrustMinWait) {
        this.thrust_time = p.move.accel.thrustMinWait;
        throttle *= p.move.accel.powerAfterBurnerR;
      }
    } else if (this.thrust_time > 0) {
      this.thrust_time -= kdt;
      if (this.thrust_time < 0) this.thrust_time = 0;
    }

    //apply acceleration

    _tmp.copy(_forward).multiplyScalar(speed);
    vel.lerp(_tmp, Math.min(5.0 * kdt, 1.0));

    const brake_eff = Math.min(1.01 + _forward.y, 1.0); //forward.dot(up)
    vel.addScaledVector(
      _forward,
      p.move.accel.acceleR * throttle * kdt * 50.0 -
        p.move.accel.deceleR * brake * brake_eff * kdt * speed * 0.04
    );
    speed = vel.length();

    //gravity + lift along up-vector

    const grav = 9.8 * meps_to_kmph * kdt;
    vel.y -= grav;
    vel.addScaledVector(_up, grav);

    //speed clamps

    if (speed < p.move.speed.speedMin)
      vel.multiplyScalar(p.move.speed.speedMin / (speed || 1e-9));
    speed = vel.length();
    if (speed > p.move.speed.speedMax)
      vel.multiplyScalar(p.move.speed.speedMax / speed);

    //apply — back to m/s

    vel.multiplyScalar(kmph_to_meps);
    this.pos.addScaledVector(vel, kdt);
  }
}
