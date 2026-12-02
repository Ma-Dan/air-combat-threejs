//Input: keyboard + gamepad (Web Gamepad API, standard mapping — works with
//Xbox/PS/Bluetooth controllers in Chrome & Safari). The gamepad feeds
//ANALOG values straight into the physics controls (pitch/roll -1..1,
//trigger-analog throttle/brake); keyboard remains a digital fallback.

const keys = new Set();

addEventListener('keydown', e => {
  if (e.repeat) return;
  keys.add(e.code);
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code))
    e.preventDefault();
  if (handlers.has(e.code)) handlers.get(e.code)();
});
addEventListener('keyup', e => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

const handlers = new Map();
export function onKey(code, fn) { handlers.set(code, fn); }
export function isDown(code) { return keys.has(code); }

//-----------------------------------------------------------------------------
// gamepad (standard layout: https://www.w3.org/TR/gamepad/#remapping)
//-----------------------------------------------------------------------------
// axes: 0=LS x, 1=LS y (up=-1), 2=RS x, 3=RS y
// buttons: 0=A/Cross, 1=B/Circle, 2=X/Square, 3=Y/Triangle, 4/5=LB/RB,
//          6/7=LT/RT (analog .value 0..1), 8=Select/Back, 9=Start, 12-15=dpad
const DEADZONE = 0.08;

let gamepadIndex = -1;
let prevButtons = [];

addEventListener('gamepadconnected', e => {
  gamepadIndex = e.gamepad.index;
  prevButtons = [];
  console.log('input: gamepad connected —', e.gamepad.id);
});
addEventListener('gamepaddisconnected', e => {
  if (e.gamepad.index === gamepadIndex) gamepadIndex = -1;
  console.log('input: gamepad disconnected');
});

function activePad() {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  const pads = navigator.getGamepads();
  if (gamepadIndex >= 0 && pads[gamepadIndex]) return pads[gamepadIndex];
  //fallback: first non-null pad (some browsers only populate after a button press)
  for (const p of pads) if (p) { gamepadIndex = p.index; return p; }
  return null;
}

function dz(v) { return Math.abs(v) < DEADZONE ? 0 : v; }

//gamepad state, polled once per frame. One-shot game actions are
//edge-detected via prevButtons.
export function gamepadState() {
  const pad = activePad();
  if (!pad) return null;
  const b = pad.buttons;
  const edge = i => !!(b[i] && b[i].pressed && !prevButtons[i]);
  const held = i => !!(b[i] && b[i].pressed);
  const st = {
    //left stick: pitch (up = -axis → +pitch), roll
    pitch: -dz(pad.axes[1] || 0),
    roll: dz(pad.axes[0] || 0),
    //triggers (analog): RT throttle, LT brake
    throttle: b[7] ? b[7].value : 0,
    brake: b[6] ? b[6].value : 0,
    //LB/RB = rudder left/right (yaw, held)
    rudder: (held(5) ? 1 : 0) - (held(4) ? 1 : 0),
    //user key map: B = missile (edge), A = gun (hold), X = weapon switch
    //(edge), Y = cycle target (edge)
    fireMissile: edge(1),
    fireGun: held(0),
    weaponSwitch: edge(2),
    cycleTarget: edge(3),
    //Start = pause (edge), Select/Back = abort (edge, mirrors ESC)
    pauseToggle: edge(9),
    abort: edge(8),
  };
  prevButtons = b.map(x => x.pressed);
  return st;
}

//-----------------------------------------------------------------------------
// merged input: gamepad (analog) overrides keyboard where active
//-----------------------------------------------------------------------------
export function inputState() {
  const kb = {
    throttle: keys.has('KeyW') ? 1 : 0,
    brake: keys.has('KeyS') ? 1 : 0,
    //mission: mgun trigger = Ctrl or Shift held
    trigger:
      keys.has('ControlLeft') || keys.has('ControlRight') ||
      keys.has('ShiftLeft') || keys.has('ShiftRight'),
    //rot.x=pitch (Up +1 / Down -1), rot.y=yaw (D +1 / A -1), rot.z=roll (Right +1 / Left -1)
    //— matches the desktop reference build exactly
    pitch: (keys.has('ArrowUp') ? 1 : 0) - (keys.has('ArrowDown') ? 1 : 0),
    yaw: (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0),
    roll: (keys.has('ArrowRight') ? 1 : 0) - (keys.has('ArrowLeft') ? 1 : 0),
  };
  const gp = gamepadState();
  if (!gp) return kb;
  return {
    //analog wins when beyond deadzone; digital OR'd on top
    throttle: Math.max(kb.throttle, gp.throttle),
    brake: Math.max(kb.brake, gp.brake),
    trigger: kb.trigger || gp.fireGun,
    pitch: gp.pitch !== 0 ? gp.pitch : kb.pitch,
    yaw: gp.rudder !== 0 ? gp.rudder : kb.yaw, //LB/RB rudder overrides keys
    roll: gp.roll !== 0 ? gp.roll : kb.roll,
    //one-shot gamepad actions surfaced for the frame consumers
    padMissile: gp.fireMissile,
    padPause: gp.pauseToggle,
    padAbort: gp.abort,
    padWeapon: gp.weaponSwitch,
    padTarget: gp.cycleTarget,
  };
}
