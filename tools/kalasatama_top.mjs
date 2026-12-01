//top-down city screenshot: ?map=kalasatama, start mission, park the camera
//2 km above the city center looking straight down, capture for numpy analysis.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const out = '/tmp/oh_shots/kalasatama_top.png';
const port = 9383;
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
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const messages = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled')
      messages.push([m.params.type, m.params.args.map(a => a.value ?? '').join(' ')]);
  };
  const send = (method, params = {}) => new Promise(res => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.navigate', { url: 'http://localhost:5173/?map=kalasatama' });
  await sleep(12000);
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(2000);
  //teleport the plane 2 km over the city center, nose straight down, then
  //pause (frameDt=0) so the chase camera holds this pose stably
  await send('Runtime.evaluate', { expression: `
    (() => {
      //hold the plane nose-down over the city so the chase camera settles
      //into a stable steep-downward view (physics would trim it level)
      window.__topdn = setInterval(() => {
        const p = window.__mission.plane;
        p.pos.set(-3200, 500, 5600);
        p.rot.set(0, 0, 0, 1);
      }, 50);
      return 1;
    })()`, returnByValue: true });
  await sleep(3500);
  const dbg = await send('Runtime.evaluate', { expression: `
    (() => {
      const p = window.__mission.plane;
      const cam = window.__cam;
      const dir = { x: 0, y: 0, z: 1 };
      const e = cam.matrixWorld.elements;
      dir.x = -e[8]; dir.y = -e[9]; dir.z = -e[10];
      return { plane: [p.pos.x, p.pos.y, p.pos.z],
               rot: [p.rot.x, p.rot.y, p.rot.z, p.rot.w],
               cam: [cam.position.x, cam.position.y, cam.position.z],
               dir: [dir.x, dir.y, dir.z] };
    })()`, returnByValue: true });
  console.log('debug:', JSON.stringify(dbg.result?.result?.value ?? dbg));
  await send('Runtime.evaluate', { expression: 'clearInterval(window.__topdn)' });
  await sleep(300);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('top-down screenshot:', out);
  const errs = messages.filter(([t]) => t === 'error');
  ws.close(); proc.kill('SIGKILL');
  process.exit(errs.length ? 1 : 0);
}
main().catch(e => { console.error('main failed', e); proc.kill('SIGKILL'); process.exit(1); });
