// The CDP proxy's input focus (cdp-proxy.cjs AGENT_COMPAT) against a real Chromium: a client driving
// a tab that is not in front (another tab was opened after it, as a popup or `tab new` does) gets its
// mouse move answered at once, and the page reads visible, where without it Chromium holds the move
// until its 5 s fallback (agent-browser on Dev, 2026-12-05: 5018-5034 ms per click).
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const PORT = 21000 + Math.floor(Math.random() * 8000);
const procs: { kill: (s?: number) => void }[] = [];
const profile = mkdtempSync(join(tmpdir(), 'pt-input-focus-'));
afterAll(() => { for (const p of procs) p.kill(9); rmSync(profile, { recursive: true, force: true }); });

async function cdp(url: string) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 200 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(url); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w!.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w!.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w!.close() };
}

const PAGE = 'data:text/html,' + encodeURIComponent('<title>t</title><div id=h style="width:300px;height:300px" onmousemove="this.dataset.moved=1">h</div>');

/** The first tab, then a second one in front of it: the first's session, its mouse move's ms and visibility. */
async function moveOnTabBehind(port: number) {
  const c = await cdp(`ws://127.0.0.1:${port}/`);
  const first = (await c.send('Target.createTarget', { url: PAGE })).targetId as string;
  await c.send('Target.createTarget', { url: 'about:blank' });  // now in front
  const s = (await c.send('Target.attachToTarget', { targetId: first, flatten: true })).sessionId as string;
  await c.send('Page.enable', {}, s);
  const before = (await c.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, s)).result.value;
  const t0 = performance.now();
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 50, y: 50 }, s);
  const ms = performance.now() - t0;
  const after = (await c.send('Runtime.evaluate', { expression: 'document.visibilityState + ":" + document.hasFocus() + ":" + (document.getElementById("h").dataset.moved || "")', returnByValue: true }, s)).result.value;
  c.close();
  return { before, ms, after };
}

test.skipIf(!chrome)('a client drives a tab behind another without the 5 s wait, and the page reads visible and focused', async () => {
  procs.push(Bun.spawn([chrome!, '--headless=new', '--no-sandbox', `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${profile}`, '--no-first-run',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', 'about:blank'],
  { stdout: 'ignore', stderr: 'ignore' }));
  const env = { ...process.env, PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent',
    PT_CDP_FILTER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent' };
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], { env: { ...env, PT_PROXY_PORT: String(PORT), PT_BROWSER_AGENT_COMPAT: '1' }, stdout: 'ignore', stderr: 'inherit' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], { env: { ...env, PT_PROXY_PORT: String(PORT + 2) }, stdout: 'ignore', stderr: 'inherit' }));

  const on = await moveOnTabBehind(PORT);
  expect(on.before).toBe('hidden');
  expect(on.ms).toBeLessThan(1000);
  expect(on.after).toBe('visible:true:1');

  // The same through a proxy without it: Chromium's own behaviour, recorded, not asserted (a later
  // Chromium may stop holding the move).
  const off = await moveOnTabBehind(PORT + 2);
  console.log(`mouse move on a tab behind another: ${Math.round(on.ms)} ms with input focus, ${Math.round(off.ms)} ms without (${off.after})`);
}, 60_000);
