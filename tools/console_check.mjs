//Console error collector via CDP.
//usage: node tools/console_check.mjs [url] [waitSec]
import { spawn } from 'node:child_process';

const url = process.argv[2] || 'http://localhost:5173/';
const waitSec = parseFloat(process.argv[3] || '15');
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9344;
const proc = spawn(chrome, [
  '--headless=new', '--remote-debugging-port=' + port,
  '--window-size=1280,720', 'about:blank',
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
    if (m.method === 'Log.entryAdded') messages.push(['logEntry', m.params.entry.text]);
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(waitSec * 1000);
  const errs = messages.filter(([t]) => t === 'error' || t === 'warning' || t === 'logEntry');
  console.log('console messages:', messages.length, '| errors/warnings:', errs.length);
  for (const [t, m] of errs) console.log(' ', t, m.slice(0, 200));
  ws.close(); proc.kill('SIGKILL'); process.exit(errs.length ? 1 : 0);
}
main().catch(e => { console.error(e); proc.kill('SIGKILL'); process.exit(1); });
