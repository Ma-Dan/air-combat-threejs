//Headless audio verification via CDP (modeled on console_check.mjs).
//usage: node tools/audio_check.mjs [url]
//Checks: __audio buffers loaded, context suspended until gesture,
//keypress → context running, missile fire → SHOT_MSL source created,
//no runtime exceptions.
import { spawn } from 'node:child_process';

const url = process.argv[2] || 'http://localhost:5173/?fxdemo=1';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9355;
const proc = spawn(chrome, [
  '--headless=new', '--remote-debugging-port=' + port,
  '--user-data-dir=/tmp/oh_chrome_audio',
  '--window-size=1280,720',
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const messages = [];
async function main() {
  let list;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); list = await r.json(); break; }
    catch { await sleep(200); }
  }
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = m.params.args.map(a => a.value ?? a.description ?? '').join(' ');
      messages.push([m.params.type, text]);
    }
    if (m.method === 'Runtime.exceptionThrown')
      messages.push(['exception', JSON.stringify(m.params.exceptionDetails)]);
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    if (r.result && r.result.exceptionDetails)
      return { error: JSON.stringify(r.result.exceptionDetails) };
    return r.result?.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url });

  //wait for audio init (all cue buffers decode; ~553 files)
  let state = null;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    state = await evaluate('window.__audio && window.__audio.ready');
    if (state) break;
  }
  const s1 = await evaluate(`window.__audio && ({
    ready: window.__audio.ready,
    buffers: Object.keys(window.__audio.buffers).length,
    ctxState: window.__audio.listener ? window.__audio.listener.context.state : null,
  })`);
  console.log('after init:', JSON.stringify(s1));

  //wait for the start gate (boot finished, mission created) BEFORE the
  //keypress — a press during asset load is swallowed by the gate guard
  let overlay = null;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    overlay = await evaluate(`document.getElementById('start-overlay') && document.getElementById('start-overlay').style.display`);
    if (overlay === 'flex') break;
  }
  console.log('start overlay:', overlay);

  //simulate a keypress → context must resume + the game begins
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  await sleep(500);
  const s2 = await evaluate(`window.__audio && ({
    ctxState: window.__audio.listener.context.state,
  })`);
  console.log('after gesture:', JSON.stringify(s2));

  //the start gate launches the mission asynchronously (unit model loads) —
  //poll until it is actually in progress
  let mstate = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    mstate = await evaluate('window.__mission && window.__mission.state');
    if (mstate === 'progress') break;
  }
  console.log('mission state:', mstate);

  //fire a missile via __mission → SHOT_MSL source created
  const s3 = await evaluate(`(() => {
    const m = window.__mission;
    if (!m || m.state !== 'progress') return { error: 'mission not in progress' };
    const ok = m.weapons.fireMissile();
    return { fired: ok, shotMsl: window.__audio.debugPlayed['SHOT_MSL'] || 0,
             loops: [...window.__audio.loops.keys()] };
  })()`);
  console.log('after missile fire:', JSON.stringify(s3));

  //loop wiring: the engine/gun loops must play the EXACT user-auditioned
  //variant (NOZZLE_OPEN_SLOW.1 = f15 wave 8 engine loop,
  //ms11b_EXPLO_AIR.2 = game wave 28 gun loop — never random-picked)
  const s4 = await evaluate(`(() => {
    const a = window.__audio;
    a.setLoopVolume('NOZZLE_OPEN_SLOW', 0.5);
    a.setLoopVolume('ms11b_EXPLO_AIR', 1);
    const e = a.loops.get('NOZZLE_OPEN_SLOW');
    const g = a.loops.get('ms11b_EXPLO_AIR');
    const okEngine = e && e.buffer === a.buffers['NOZZLE_OPEN_SLOW'][0];
    const okGun = g && g.buffer === a.buffers['ms11b_EXPLO_AIR'][0];
    a.stopCue('NOZZLE_OPEN_SLOW'); a.stopCue('ms11b_EXPLO_AIR');
    return { okEngine, okGun };
  })()`);
  console.log('loop wiring (engine=NOZZLE_OPEN_SLOW, gun=ms11b_EXPLO_AIR):',
    JSON.stringify(s4));

  const errors = messages.filter(([t]) => t === 'error' || t === 'exception');
  const warns = messages.filter(([t]) => t === 'warn');
  console.log('console errors/exceptions:', errors.length);
  errors.forEach(([t, m]) => console.log('  ', t, m));
  console.log('audio-related log lines:');
  messages.filter(([t, m]) => String(m).includes('audio:'))
    .forEach(([t, m]) => console.log('  ', m));
  //background decode completes eventually (all ~553 buffers)
  let s5 = 0;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    s5 = await evaluate('window.__audio && Object.keys(window.__audio.buffers).length') || 0;
    if (s5 >= 9) break;
  }
  console.log('background decode complete, total buffers:', s5);
  const ok = s1 && s1.ready && s1.buffers >= 8 && s1.ctxState === 'suspended' && s5 >= 9 &&
    s2 && s2.ctxState === 'running' && s3 && s3.shotMsl >= 1 &&
    s4 && s4.okEngine && s4.okGun && errors.length === 0;
  console.log(ok ? 'AUDIO CHECK PASSED' : 'AUDIO CHECK FAILED',
    JSON.stringify({s1: !!s1 && s1.ready && s1.buffers >= 8 && s1.ctxState, s5, s2: s2 && s2.ctxState, s3: s3 && s3.shotMsl, s4: s4 && s4.okEngine && s4.okGun, errors: errors.length}));
  ws.close();
  proc.kill('SIGKILL');
  process.exit(ok ? 0 : 1);
}
main().catch(e => { console.error(e); proc.kill('SIGKILL'); process.exit(1); });
