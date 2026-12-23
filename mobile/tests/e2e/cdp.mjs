// Minimal Chrome DevTools Protocol driver for the end-to-end walks: a private headless Chrome (no window, a fresh
// profile per run, removed on close), Node's built-in WebSocket, no npm. CHROME overrides the browser path.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];

export function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const found = CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('Chrome not found; set CHROME to its path');
  return found;
}

/** Starts headless Chrome with a throwaway profile under `scratch` and connects to its first tab. */
export async function launch(scratch) {
  const profile = mkdtempSync(join(scratch, 'chrome-'));
  const proc = spawn(chromePath(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--use-mock-keychain',
    '--password-store=basic', '--hide-scrollbars', '--mute-audio', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-pings', '--disable-domain-reliability',
    '--disable-client-side-phishing-detection', '--disable-features=Translate,OptimizationHints,MediaRouter',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('chrome did not start')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(to); resolve(m[1]); }
    });
  });
  const port = new URL(wsUrl).port;
  let page;
  for (let i = 0; i < 50 && !page; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = list.find((x) => x.type === 'page');
    if (!page) await sleep(100);
  }
  const cdp = await connect(page.webSocketDebuggerUrl);
  cdp.close = async () => {
    try { cdp.ws.close(); } catch { /* already closed */ }
    proc.kill('SIGTERM');
    await sleep(400);
    rmSync(profile, { recursive: true, force: true });
  };
  return cdp;
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const handlers = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of handlers.get(msg.method) || []) fn(msg.params);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const on = (method, fn) => { if (!handlers.has(method)) handlers.set(method, []); handlers.get(method).push(fn); };
  const cdp = { ws, send, on };
  cdp.eval = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  cdp.waitFor = async (expr, timeout = 8000) => {
    const t0 = Date.now();
    for (;;) {
      try {
        if (await cdp.eval(`!!(${expr})`)) return true;
      } catch { /* the page is navigating */ }
      if (Date.now() - t0 > timeout) throw new Error('timeout waiting for ' + expr);
      await sleep(100);
    }
  };
  cdp.shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(r.data, 'base64'));
  };
  return cdp;
}
