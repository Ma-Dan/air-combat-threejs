//HUD: DOM overlay in #hud for mission chrome (status, targets, MSL/GUN,
//HP bar, radio, overlays, vignette) + full-screen canvas symbology
//(pitch ladder, FPV, boresight, speed/alt boxes, heading tape).
//Canvas style: monochrome HUD green, thin lines, Ace Combat style.

import * as THREE from 'three';

const _proj = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _right = new THREE.Vector3();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _wv0 = new THREE.Vector3(); //world-vertical projection scratch
const _wv1 = new THREE.Vector3();
const _fwd = new THREE.Vector3();  //nose direction
const _fpv = new THREE.Vector3();  //FPV projection scratch
const _bore = new THREE.Vector3(); //boresight projection scratch

const GREEN = '#7fff9f';
const DARK = 'rgba(0, 20, 10, 0.65)';

function el(tag, cls, parent) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  parent.appendChild(e);
  return e;
}

const TARGET_BOXES = 12;

export class Hud {
  constructor(container) {
    this.container = container || document.getElementById('hud');
    this.container.innerHTML = '';

    this.status = el('div', 'hud-status', this.container);
    this.status.textContent = 'MISSION: —';

    //canvas symbology ---------------------------------------------------------
    this.canvas = document.getElementById('hud-canvas');
    this.ctx = this.canvas.getContext('2d');
    this._resize();
    this._onResize = () => this._resize();
    addEventListener('resize', this._onResize);

    //debug hooks: ?pitch=NN / ?roll=NN inject attitude offsets (testing only)
    this.debugPitch = 0;
    this.debugRoll = 0;
    const qp = new URLSearchParams(location.search);
    const p = qp.get('pitch');
    if (p) this.debugPitch = parseFloat(p) || 0;
    const r = qp.get('roll');
    if (r) this.debugRoll = parseFloat(r) || 0;

    //mission block ------------------------------------------------------------
    this.arm = el('div', 'hud-arm', this.container); //right column: MSL/GUN/TARGETS
    this.radio = el('div', 'hud-radio', this.container);
    //audio volume indicator ([ ] master, - = music — see src/audio.js)
    this.volEl = el('div', 'hud-radio', this.container);
    this.volEl.style.bottom = '120px';
    this.volEl.style.opacity = '0';
    this.volAlpha = 0;
    this.hpWrap = el('div', 'hud-hpwrap', this.container);
    this.hpFill = el('div', 'hud-hpfill', this.hpWrap);
    this.vignette = el('div', 'hud-vignette', this.container);
    this.vignetteAlpha = 0;

    this.boxes = [];
    for (let i = 0; i < TARGET_BOXES; i++) {
      const b = el('div', 'hud-target', this.container);
      b.style.display = 'none';
      this.boxes.push(b);
    }
    this.lockRing = el('div', 'hud-lockring', this.container);
    this.lockRing.style.display = 'none';

    this.overlay = el('div', 'hud-overlay', this.container); //results
    this.overlay.style.display = 'none';
    this.pauseOv = el('div', 'hud-pauseov', this.container);
    this.pauseOv.textContent = 'PAUSED';
    this.pauseOv.style.display = 'none';
    this.escOv = el('div', 'hud-escov', this.container);
    this.escOv.innerHTML = 'ESC again to abort<br>R to restart';
    this.escOv.style.display = 'none';

    if (!document.getElementById('hud-styles')) {
      const s = document.createElement('style');
      s.id = 'hud-styles';
      s.textContent = `
        .hud-status { position: absolute; left: 8px; bottom: 8px; color: #4f4; }
        .hud-arm { position: absolute; right: 8px; top: 8px; color: #4f4;
                   white-space: pre; text-align: right; font: 13px monospace; }
        .hud-radio { position: absolute; left: 50%; bottom: 60px; transform: translateX(-50%);
                     font: 14px monospace; text-align: center; white-space: pre; color: #4f4; }
        .hud-hpwrap { position: absolute; left: 8px; bottom: 30px; width: 140px; height: 6px;
                      border: 1px solid #4f4; }
        .hud-hpfill { height: 100%; background: #4f4; width: 100%; }
        .hud-vignette { position: fixed; inset: 0; pointer-events: none; opacity: 0;
                        box-shadow: inset 0 0 180px 60px rgba(200,0,0,.9);
                        transition: opacity .5s; }
        .boot-error { position: absolute; left: 8px; top: 8px; color: #f66;
                      font: 13px monospace; white-space: pre-wrap; max-width: 60%; }
        .hud-target { position: absolute; width: 28px; height: 28px; border: 1px solid #f55;
                      transform: translate(-50%, -50%); pointer-events: none; }
        .hud-lockring { position: absolute; width: 44px; height: 44px; border-radius: 50%;
                        transform: translate(-50%, -50%); pointer-events: none; }
        .hud-overlay, .hud-escov { position: absolute; inset: 0; display: none;
                        align-items: center; justify-content: center; flex-direction: column;
                        font: 28px monospace; color: #4f4; background: rgba(0,0,0,.55);
                        text-align: center; white-space: pre; }
        /*pause: text only — no darkening, the world stays fully visible for
          observation while paused (user preference)*/
        .hud-pauseov { position: absolute; inset: 0; display: none;
                        align-items: center; justify-content: center; flex-direction: column;
                        font: 28px monospace; color: #4f4; background: none;
                        text-align: center; white-space: pre; }
      `;
      document.head.appendChild(s);
    }
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    this.w = innerWidth;
    this.h = innerHeight;
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.dpr = dpr;
  }

  update(plane, camera, agl) {
    const ctx = this.ctx;
    const pos = plane.pos, rot = plane.rot, vel = plane.vel;
    const speed = plane.speedKmh;
    const w = this.w, h = this.h, dpr = this.dpr;

    //attitude from the forward vector directly — continuous through
    //vertical, immune to the euler ±90° representation flip.
    _fwd.set(0, 0, 1).applyQuaternion(rot);
    const pitchDeg = Math.asin(THREE.MathUtils.clamp(_fwd.y, -1, 1)) * 180 / Math.PI + this.debugPitch;

    //heading: REAL compass bearing (clockwise from +Z north; screen right is
    //world −X in this right-handed world, so a visual right turn must
    //INCREASE the heading): atan2(−fwd.x, fwd.z).
    const headingDeg = (Math.atan2(-_fwd.x, _fwd.z) * 180 / Math.PI + 360) % 360;

    //FPV: velocity direction, nose fallback below ~54 km/h / 15 m/s
    //(engine plane.cpp:730-741: project pos + vel·1000)
    let fpvSx = 0, fpvSy = 0, fpvOn = false;
    if (vel.length() > 15) _fpv.copy(vel).normalize();
    else _fpv.copy(_fwd);
    _fpv.multiplyScalar(1000).add(pos).project(camera);
    if (_fpv.z < 1) {
      fpvOn = true;
      fpvSx = (_fpv.x * 0.5 + 0.5) * w;
      fpvSy = (-_fpv.y * 0.5 + 0.5) * h;
    }

    //boresight: nose direction projected (chevron symbol); center fallback
    //if behind camera (hud.cpp:225-226). NOTE: dedicated scratch vectors —
    //sharing one with `fwd` previously corrupted the nose direction with the
    //FPV world point, pinning the chevron to a garbage far-point (north).
    _bore.copy(_fwd).multiplyScalar(1000).add(pos).project(camera);
    let bx, by;
    if (_bore.z < 1) {
      bx = (_bore.x * 0.5 + 0.5) * w;
      by = (-_bore.y * 0.5 + 0.5) * h;
    } else {
      bx = w / 2;
      by = h / 2;
    }
    const ax = w / 2, ay = h / 2; //ladder anchor

    //ladder rotation = the camera's roll (tilt of the world vertical at the
    //screen center), computed from the camera basis directly: no euler
    //representation flips, no perspective artifacts from projecting at the
    //plane's (wandering) screen position — both made the ladder jump/tilt.
    //Camera rolled right 30° → world horizon appears right-end-UP →
    //atan2(right.y, up.y) = −30° = canvas rotate(−30°) = visual CCW ✓.
    let ladderRot;
    {
      _right.set(1, 0, 0).applyQuaternion(camera.quaternion);
      _wv0.set(0, 1, 0).applyQuaternion(camera.quaternion);
      ladderRot = Math.atan2(_right.y, _wv0.y);
      if (this.debugRoll) ladderRot += this.debugRoll * Math.PI / 180;
    }

    //pixels per degree, matched to vertical fov so ladder tracks the world
    const vfov = camera.fov; //vertical fov in degrees
    const pxPerDeg = h / vfov;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = GREEN;
    ctx.fillStyle = GREEN;
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowBlur = 1;
    ctx.shadowOffsetY = 0;

    const u = Math.min(w, h); //unit for scaled sizes
    const font = (px) => `${px.toFixed(0)}px "SF Mono", Menlo, Consolas, monospace`;
    const text = (s, x, y, align) => {
      ctx.font = font(Math.max(11, u * 0.018));
      ctx.textAlign = align || 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(s, x, y);
    };
    const line = (x1, y1, x2, y2) => {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    };
    const dash = (x1, y1, x2, y2) => {
      ctx.save();
      ctx.setLineDash([u * 0.012, u * 0.012]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    };

    //--- pitch ladder ----------------------------------------------------------
    //rungs are generated RELATIVE to the current pitch (multiples of 5°
    //within ±rungNear) so the ladder never scrolls out of view at extreme
    //pitch; the 0° horizon rung is longer when in range. Rotation aligns
    //with the on-screen world vertical (ladderRot); vertical offset
    //(pitch - rung)*pxPerDeg from the center anchor.
    const rungLen = u * 0.09; //half-length of normal rungs
    const zeroLen = u * 0.14; //half-length of horizon rung
    const tick = u * 0.018;   //end tick length
    const gap = u * 0.028;    //central gap
    const rungNear = 25; //° of rungs generated around the current pitch
    //per-rung culling only — NO geometric clip band: a screen-space clip rect
    //chops rungs mid-line at two horizontal edges (very visible when banked,
    //since the ladder rotates with the world but the band does not). The
    //engine draws whole rungs and simply skips out-of-range ones.
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(ladderRot);
    const a0 = Math.ceil((pitchDeg - rungNear) / 5) * 5;
    const a1 = Math.floor((pitchDeg + rungNear) / 5) * 5;
    for (let a = a0; a <= a1; a += 5) {
      const dy = (pitchDeg - a) * pxPerDeg; //+pitch → horizon moves down
      if (Math.abs(dy) > h * 0.22) continue;
      const half = a === 0 ? zeroLen : rungLen;
      const neg = a < 0;
      const num = a === 0 ? null : String(Math.abs(a));
      //left segment + end tick
      const x0 = -half, x1 = -gap;
      if (neg) dash(x0, dy, x1, dy); else line(x0, dy, x1, dy);
      line(x0, dy, x0, dy + tick); //down-tick at outer end
      //right segment
      if (neg) dash(gap, dy, half, dy); else line(gap, dy, half, dy);
      line(half, dy, half, dy + tick);
      if (num) {
        text(num, x0 - u * 0.02, dy);
        text(num, half + u * 0.02, dy);
      }
    }
    ctx.restore();

    //--- FPV symbol ------------------------------------------------------------
    if (fpvOn) {
      const r = u * 0.016; //~12px at 720p
      ctx.beginPath();
      ctx.arc(fpvSx, fpvSy, r, 0, Math.PI * 2);
      ctx.stroke();
      line(fpvSx - r * 2, fpvSy, fpvSx - r, fpvSy); //left wing
      line(fpvSx + r, fpvSy, fpvSx + r * 2, fpvSy); //right wing
      line(fpvSx, fpvSy - r, fpvSx, fpvSy - r * 2); //top tick
    }

    //--- boresight: small —v— chevron/cross ------------------------------------
    {
      const bs = u * 0.012;
      line(bx - bs * 2, by, bx - bs, by); //—
      line(bx + bs, by, bx + bs * 2, by);
      line(bx, by + bs, bx, by + bs * 2); //v stem below
    }

    //--- speed box (left) -------------------------------------------------------
    const boxW = u * 0.085, boxH = u * 0.03;
    const boxY = ay; //level with the boresight/ladder
    const spdX = w * 0.30 - boxW / 2;
    ctx.strokeRect(spdX, boxY - boxH / 2, boxW, boxH);
    text(`${Math.round(speed)}`, spdX + boxW / 2, boxY); //km/h integer
    text('km/h', spdX + boxW / 2, boxY + boxH / 2 + u * 0.015);
    //throttle state below
    if (plane.get_ab()) {
      text('AB', spdX + boxW / 2, boxY + boxH / 2 + u * 0.045);
    } else {
      const thr = plane.controls.throttle;
      const tw = boxW, th = u * 0.01;
      const ty = boxY + boxH / 2 + u * 0.035;
      ctx.strokeRect(spdX, ty, tw, th);
      ctx.fillRect(spdX, ty, tw * thr, th);
    }

    //--- altitude box (right) --------------------------------------------------
    const altX = w * 0.70 - boxW / 2;
    ctx.strokeRect(altX, boxY - boxH / 2, boxW, boxH);
    text(`${Math.round(pos.y)}`, altX + boxW / 2, boxY); //m integer
    text('m', altX + boxW / 2, boxY + boxH / 2 + u * 0.015);
    if (agl < 300) {
      text(`AGL ${Math.max(0, Math.round(agl))}`, altX + boxW / 2, boxY + boxH / 2 + u * 0.045);
    }

    //--- heading tape (top center) ---------------------------------------------
    {
      const tapeY = h * 0.10;
      const tapeHalfW = w * 0.10; //20% width band
      const pxTapePerDeg = tapeHalfW * 2 / 60; //60° visible
      ctx.save();
      ctx.beginPath();
      ctx.rect(w / 2 - tapeHalfW, tapeY - u * 0.05, tapeHalfW * 2, u * 0.1);
      ctx.clip();
      //ticks at FIXED absolute headings (multiples of 5°) scroll smoothly
      //with heading — labels are attached to the heading, not to whatever
      //tick happens to sit at a rounded offset (which made them flicker)
      const span = 70; //° drawn each side of the current heading
      const t0 = Math.ceil((headingDeg - span) / 5) * 5;
      const t1 = Math.floor((headingDeg + span) / 5) * 5;
      for (let a = t0; a <= t1; a += 5) {
        const hd = ((a % 360) + 360) % 360;
        const x = w / 2 + (a - headingDeg) * pxTapePerDeg;
        const major = a % 10 === 0; //integer multiple — stable across frames
        const len = major ? u * 0.02 : u * 0.012;
        line(x, tapeY, x, tapeY + len);
        if (major) {
          const card = { 0: 'N', 90: 'E', 180: 'S', 270: 'W' }[hd];
          text(card ?? String(hd), x, tapeY - u * 0.02);
        }
      }
      ctx.restore();
      //fixed caret centered on current heading
      ctx.beginPath();
      ctx.moveTo(w / 2, tapeY + u * 0.035);
      ctx.lineTo(w / 2 - u * 0.01, tapeY + u * 0.055);
      ctx.lineTo(w / 2 + u * 0.01, tapeY + u * 0.055);
      ctx.closePath();
      ctx.stroke();
      text(`${Math.round(headingDeg) % 360}`.padStart(3, '0'), w / 2, tapeY + u * 0.085);
    }

    ctx.restore();
  }

  //--- mission extensions ------------------------------------------------------

  //called once per frame, after camera.updateProjectionMatrix (chase update)
  //audio volume keys feedback (wired from src/audio.js volume callbacks):
  //shows "MASTER 70%" under the radio line for ~1.5 s
  flashVolume(label, pct) {
    this.volEl.textContent = `${label} ${(pct * 100).toFixed(0)}%`;
    this.volAlpha = 1;
    this.volEl.style.opacity = '1';
  }

  updateMission(mission, camera) {
    if (!mission || !mission.data) return;
    const w = mission.weapons;
    const hp = Math.max(0, w.playerHp);
    const hpFrac = hp / 115;

    //status + armory column
    this.status.textContent = mission.statusText;
    const msl = w.mslCount;
    const rld = w.mslCount < 8 ? ` RLD ${Math.max(0, w.reloadT).toFixed(0)}s` : '';
    const gun = w.gunFiring ? 'GUN ▮' : 'GUN';
    this.arm.textContent =
      `MSL ${msl}${rld}\n${gun}\nTARGETS ${mission.killCount}/${mission.enemyTotal}\nHP ${hp.toFixed(0)}`;
    this.hpFill.style.width = `${(hpFrac * 100).toFixed(1)}%`;
    this.hpFill.style.background = hpFrac > 0.5 ? '#4f4' : hpFrac > 0.25 ? '#fc4' : '#f44';

    //damage vignette decay
    if (this.vignetteAlpha > 0) {
      this.vignetteAlpha = Math.max(0, this.vignetteAlpha - 0.02);
      this.vignette.style.opacity = this.vignetteAlpha.toFixed(2);
    }

    //volume indicator decay (audio keys)
    if (this.volAlpha > 0) {
      this.volAlpha = Math.max(0, this.volAlpha - 0.012);
      this.volEl.style.opacity = this.volAlpha.toFixed(2);
    }

    //radio line (fade in the last 0.6 s)
    const rc = mission.radioCurrent;
    if (rc) {
      const color = rc.team === 'ally' ? '#4f4' : '#f55';
      const fade = Math.min(1, mission.radioTimeLeft / 0.6);
      this.radio.textContent = `${rc.speaker}:\n${rc.text}`;
      this.radio.style.color = color;
      this.radio.style.opacity = fade.toFixed(2);
    } else {
      this.radio.textContent = '';
    }

    //enemy target boxes
    const enemies = mission.enemies;
    let bi = 0;
    let lockScreen = null;
    const p = mission.plane;
    for (const u of enemies) {
      if (bi >= this.boxes.length) break;
      _proj.copy(u.pos).project(camera);
      const onScreen = _proj.z < 1 && Math.abs(_proj.x) < 1 && Math.abs(_proj.y) < 1;
      if (!onScreen) continue;
      const b = this.boxes[bi++];
      const sx = (_proj.x * 0.5 + 0.5) * 100;
      const sy = (-_proj.y * 0.5 + 0.5) * 100;
      b.style.display = 'block';
      b.style.left = `${sx}%`;
      b.style.top = `${sy}%`;
      const dist = u.pos.distanceTo(p.pos);
      const isLock = w.lock.target === u;
      if (isLock) {
        b.style.borderColor = w.lock.locked ? '#fff' : '#f80';
        lockScreen = { sx, sy, progress: w.lock.progress / 1.2 };
      } else {
        b.style.borderColor = dist < 6000 ? '#fa0' : '#f55';
      }
    }
    for (let i = bi; i < this.boxes.length; i++) this.boxes[i].style.display = 'none';

    //lock progress ring (conic-gradient)
    if (lockScreen && !w.lock.locked) {
      this.lockRing.style.display = 'block';
      this.lockRing.style.left = `${lockScreen.sx}%`;
      this.lockRing.style.top = `${lockScreen.sy}%`;
      const a = Math.floor(lockScreen.progress * 360);
      this.lockRing.style.background =
        `conic-gradient(#f80 ${a}deg, rgba(255,136,0,.15) ${a}deg)`;
      this.lockRing.style.mask = 'radial-gradient(circle, transparent 60%, #000 62%)';
      this.lockRing.style.webkitMask = 'radial-gradient(circle, transparent 60%, #000 62%)';
    } else {
      this.lockRing.style.display = 'none';
    }
  }

  damageFlash() {
    this.vignetteAlpha = 1;
    this.vignette.style.opacity = '1';
  }

  //title: null → hide; 'MISSION ACCOMPLISHED' | 'MISSION FAILED'
  showResults(title, timeSec) {
    if (!title) { this.overlay.style.display = 'none'; return; }
    const mm = Math.floor(timeSec / 60), ss = Math.floor(timeSec % 60);
    this.overlay.innerHTML = `${title}\nTIME ${mm}:${String(ss).padStart(2, '0')}\nR to restart`;
    this.overlay.style.display = 'flex';
  }

  setPaused(p) {
    this.pauseOv.style.display = p ? 'flex' : 'none';
  }

  setEscConfirm(on) {
    this.escOv.style.display = on ? 'flex' : 'none';
  }
}
