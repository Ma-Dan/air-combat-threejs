//Input: same mapping as the desktop/iOS builds. Extensible for the mission
//lane (Space/Ctrl/Shift/P/ESC) via the `pressed` event callback set.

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

export function inputState() {
  return {
    throttle: keys.has('KeyW') ? 1 : 0,
    brake: keys.has('KeyS') ? 1 : 0,
    //mission: mgun trigger = Ctrl or Shift held
    trigger:
      keys.has('ControlLeft') || keys.has('ControlRight') ||
      keys.has('ShiftLeft') || keys.has('ShiftRight'),
    //rot.x=pitch (Up +1 / Down -1), rot.y=yaw (D +1 / A -1), rot.z=roll (Right +1 / Left -1)
    //— matches demo.cpp:803-810 exactly
    pitch: (keys.has('ArrowUp') ? 1 : 0) - (keys.has('ArrowDown') ? 1 : 0),
    yaw: (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0),
    roll: (keys.has('ArrowRight') ? 1 : 0) - (keys.has('ArrowLeft') ? 1 : 0),
  };
}
