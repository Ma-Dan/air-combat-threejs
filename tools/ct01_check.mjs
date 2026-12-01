//ct01 map verification via CDP: real wait, console messages, terrain spot
//checks through the runtime's own Terrain instance (window.__mission), and
//a screenshot saved for numpy pixel analysis.
//usage: node tools/ct01_check.mjs [out.png]
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const out = process.argv[2] || '/tmp/oh_shots/ct01.png';
const port = 9381;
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
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Page.navigate', { url: 'http://localhost:5173/?map=ct01' });
  await sleep(22000); //let the 59 MB terrain.glb + 25 MB objects.glb load
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value ?? r.result;
  };
  const terrain = await evalJs(`
    (window.__mission && window.__mission.terrain) ? window.__mission.terrain : null
  `);
  const checks = await evalJs(`(() => {
    const t = window.__mission && window.__mission.terrain;
    if (!t) return { error: 'no terrain' };
    const pts = [
      [-6188, 7416], [0, 0], [-4500, 5800], [-4500, 7000], [-4500, 5000],
      [20000, 20000], [-40000, -40000], [50000, 0],
    ];
    const out = {};
    for (const p of pts) out[p[0] + ',' + p[1]] = +t.getHeight(p[0], p[1]).toFixed(2);
    out._patches = t.patches ? new Set(t.patches).size : 0;
    return out;
  })()`);
  const mission = await evalJs(`window.__mission ? window.__mission.data.name : null`);
  console.log('mission:', mission);
  console.log('terrain checks:', JSON.stringify(checks, null, 1));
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
