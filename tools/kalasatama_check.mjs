//kalasatama map verification via CDP: navigate, wait for the start overlay,
//dispatch a keydown (mission starts), check mission progress + terrain heights
//through the runtime's own instances (window.__mission), screenshot for numpy.
//usage: node tools/kalasatama_check.mjs [out.png]
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const out = process.argv[2] || '/tmp/oh_shots/kalasatama.png';
const port = 9382;
mkdirSync(out.split('/').slice(0, -1).join('/'), { recursive: true });
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--remote-debugging-port=' + port,
  '--window-size=1280,720', '--no-first-run', '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function main() {
  let list;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); list = await r.json(); break; }
    catch { await sleep(200); }
  }
  console.log('step: devtools list', list && list.length);
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const messages = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled')
      messages.push([m.params.type, m.params.args.map(a => a.value ?? a.description ?? '').join(' ')]);
    if (m.method === 'Log.entryAdded') messages.push(['logEntry', m.params.entry.text]);
  };
  const send = (method, params = {}) => new Promise(res => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.navigate', { url: 'http://localhost:5173/?map=kalasatama' });
  await sleep(6000); //start overlay appears once assets boot
  //keypress → beginGame (mission starts)
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(12000); //let the (large) objects.glb stream in + mission fly
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value ?? r.result;
  };
  const state = await evalJs(`(() => {
    const m = window.__mission;
    const t = m && m.terrain;
    const pts = [[-6188, 7416], [-3200, 5400], [-2000, 4100], [0, 0], [30000, 30000], [-50000, -50000]];
    const h = {};
    if (t) for (const p of pts) h[p[0] + ',' + p[1]] = +t.getHeight(p[0], p[1]).toFixed(2);
    return {
      mission: m ? m.data.name : null,
      state: m ? m.state : null,
      enemies: m ? m.enemyTotal : null,
      alive: m ? m.units.filter(u => u.alive !== false).length : null,
      planePos: window.__mission && m.plane ? m.plane.pos : null,
      heights: h,
      patches: t && t.patches ? new Set(t.patches).size : 0,
      errors: (window.__errs || []).length,
    };
  })()`);
  console.log('state:', JSON.stringify(state, null, 1));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('screenshot:', out);
  console.log('console messages:');
  for (const [t, m] of messages) console.log(' ', t, m.slice(0, 180));
  const errs = messages.filter(([t]) => t === 'error');
  ws.close(); proc.kill('SIGKILL');
  process.exit(errs.length ? 1 : 0);
}
main().catch(e => { console.error('main failed', e); proc.kill('SIGKILL'); process.exit(1); });
