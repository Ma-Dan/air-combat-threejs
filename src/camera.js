//Chase camera — port of the engine's design (renderer/scene.cpp:205-213):
//a rigid boom. The camera's ROTATION is the plane's rotation exactly
//(camera.set_rot(m_player_aircraft->get_rot()) — the view is always
//nose-aligned, no lookAt, no velocity look-ahead), and the position hangs
//off a mount behind/above the plane (the engine uses the model's "camp"
//bone; we use baseOffset), lightly smoothed like the engine's delta camera.
//Cockpit mode: the "ckpp" bone equivalent — same rigid rotation.
//
//NOTE: the old lookAt(pos + vel*0.25) variant pointed the view along the
//VELOCITY, which pinned the HUD's flight-path vector to screen center
//("FPV never moves in third person").

import * as THREE from 'three';

const _off = new THREE.Vector3();
//the camera looks along its local -Z; the plane's nose is +Z → flip 180°
//around Y so -Z aligns with the nose (local +Y stays the plane's up)
const Q_FLIP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

export class ChaseCamera {
  constructor(camera, { fovBase = 60, fovKick = 18, baseOffset = new THREE.Vector3(0, 4, -14) } = {}) {
    this.camera = camera;
    this.fovBase = fovBase;
    this.fovKick = fovKick;
    this.baseOffset = baseOffset.clone();
    this.mode = 'chase'; //chase | cockpit
    this.smoothPos = new THREE.Vector3();
    this.initialized = false;
    this._onKey = (e) => {
      if (e.code === 'KeyV' && !e.repeat) this.toggle();
    };
    addEventListener('keydown', this._onKey);
  }

  toggle() { this.mode = this.mode === 'chase' ? 'cockpit' : 'chase'; }

  update(dt, plane, speedKmh, ab) {
    const cam = this.camera;
    const pos = plane.pos, rot = plane.rot;

    if (this.mode === 'cockpit') {
      //nose mount ("ckpp" equivalent) — rigid: no lag at the eye point
      _off.set(0, 1.2, 8).applyQuaternion(rot);
      this.smoothPos.copy(pos).add(_off);
      this.initialized = true;
    } else {
      _off.copy(this.baseOffset).applyQuaternion(rot);
      _off.add(pos);
      if (!this.initialized) {
        this.smoothPos.copy(_off);
        this.initialized = true;
      }
      //light position smoothing (the engine's delta camera): ~0.5 s settle
      const k = 1 - Math.pow(0.0015, dt);
      this.smoothPos.lerp(_off, k);
    }
    cam.position.copy(this.smoothPos);

    //rigid nose-aligned rotation — the engine sets the camera rot to the
    //plane rot every frame (scene.cpp:212)
    cam.quaternion.copy(rot).multiply(Q_FLIP);

    //FOV kick: speed + afterburner widens the view
    const speedF = Math.min(speedKmh / 2850, 1);
    const target = this.fovBase + this.fovKick * speedF + (ab ? 6 : 0);
    cam.fov += (target - cam.fov) * Math.min(dt * 4, 1);
    cam.updateProjectionMatrix();
  }
}
