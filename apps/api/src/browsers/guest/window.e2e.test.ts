// What a page reads of the guest's window (image.ts CHROMIUM_FLAGS with a fingerprint's switches),
// run for real against a local Chromium: the viewport is the window less Chrome's own tab strip
// and toolbar, with no bar of Chrome for Testing's under them.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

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
// Below the ephemeral range, so no outgoing connection holds it.
const PORT = 25000 + Math.floor(Math.random() * 2000);
const profile = mkdtempSync(join(tmpdir(), 'pt-window-test-'));
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop) s(); rmSync(profile, { recursive: true, force: true }); });

test.skipIf(!chrome)('the viewport is the window less Chrome\'s toolbar alone: no Chrome for Testing bar', async () => {
  const fp = fingerprintFor('window', { platform: 'linux' });
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  stop.push(() => c.kill(9));
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  stop.push(() => site.stop(true));

  let ws = '';
  for (let i = 0; i < 100 && !ws; i++) {
    await Bun.sleep(100);
    ws = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).then((v: any) => v.webSocketDebuggerUrl).catch(() => '');
  }
  expect(ws).toStartWith('ws://');
  const w = new WebSocket(ws);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  stop.push(() => w.close());
  const { targetId } = await send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(500);
  const r = (await send('Runtime.evaluate', { expression: '[outerWidth, outerHeight, innerWidth, innerHeight]', returnByValue: true }, sessionId)).result.value;
  expect([r[0], r[1]]).toEqual([fp.window.width, fp.window.height]);
  expect(r[2]).toBe(fp.window.width);
  // Chrome's tab strip and toolbar are 87 px on Linux; the Chrome for Testing bar adds 56 (143).
  expect(r[1] - r[3]).toBeLessThan(100);
}, 30_000);
