//FX runtime verification via CDP: with ?fxdemo=1, sample the fx state at
//several times (explosion quads emitted, trail points/smoke puffs, screen
//projections) — proves the effects actually render, not just "no errors".
//usage: node tools/fx_check.mjs [url]
import { spawn } from 'node:child_process';

const url = process.argv[2] || 'http://localhost:5173/?fxdemo=1';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9377;
const proc = spawn(chrome, [
  '--headless=new', '--remote-debugging-port=' + port,
  '--window-size=1280,720', '--no-first-run', '--no-default-browser-check',
  'about:blank',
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
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = m.params.args.map(a => a.value ?? a.description ?? '').join(' ');
      messages.push([m.params.type, text]);
    }
    if (m.method === 'Runtime.exceptionThrown')
      messages.push(['exception', m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception?.description || '')]);
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalPage = (expr) => send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    .then(r => r.result?.result?.value);

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(4000);

  const sample = () => evalPage(`(() => {
    const fx = window.__fx, cam = window.__cam;
    if (!fx) return { err: 'no fx' };
    const out = { quads: fx.quadCount, expActive: fx.explosions.filter(e => e.active).length,
                  ready: !!fx.ready, camPos: cam.position.toArray().map(v => +v.toFixed(0)),
                  camQ: cam.quaternion.toArray().map(v => +v.toFixed(3)) };
    const slot = fx.trails.find(s => s.key || s.trail.tr.length > 2 || s.trail.smoke.length > 1);
    if (slot) {
      const t = slot.trail;
      out.trail = { points: t.tr.length, smoke: t.smoke.length, fading: t.fading, fadeT: +(t.time - t.fadeTime).toFixed(2) };
      const p = t.tr[(t.tr.length / 2) | 0];
      out.trailMid = [p.x, p.y, p.z];
      const s = t.smoke[(t.smoke.length / 2) | 0];
      if (s) out.smokeMid = [s.pos.x, s.pos.y, s.pos.z];
    }
    const e = fx.explosions.find(e => e.active);
    if (e) out.explosion = { t: +e.time.toFixed(2), radius: e.radius, pos: [e.pos.x, e.pos.y, e.pos.z] };
    return out; })()`);
  for (let i = 0; i < 8; i++) {
    const s = await sample();
    console.log(JSON.stringify(s));
    await sleep(1500);
  }
  const errs = messages.filter(m => m[0] === 'error' || m[0] === 'exception');
  console.log('console errors/exceptions:', errs.length ? errs : 'none');
  ws.close();
  proc.kill('SIGKILL');
  process.exit(0);
}
main().catch(e => { console.error(e); proc.kill('SIGKILL'); process.exit(1); });
