//Headless capture via CDP (real-time wait so WebGL frames actually present).
//usage: node tools/capture.mjs [url] [out.png] [waitSec]
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const url = process.argv[2] || 'http://localhost:5173/';
const out = process.argv[3] || '/tmp/oh_shots/cdp.png';
const waitSec = parseFloat(process.argv[4] || '12');
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9333;

const proc = spawn(chrome, [
  '--headless=new', '--remote-debugging-port=' + port,
  '--window-size=1280,720', '--no-first-run', '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function getJson(path) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`);
  return r.json();
}
async function main() {
  let list;
  for (let i = 0; i < 50; i++) {
    try { list = await getJson('/json/list'); break; } catch { await sleep(200); }
  }
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(waitSec * 1000);
  const errors = [];
  //collect console errors
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('saved', out);
  ws.close();
  proc.kill('SIGKILL');
  process.exit(0);
}
main().catch(e => { console.error(e); proc.kill('SIGKILL'); process.exit(1); });
