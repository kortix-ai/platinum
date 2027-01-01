// What a page reads of the guest's Chromium switches (image.ts CHROMIUM_FLAGS), run for real
// against a local Chromium, from a page's own script with no user activation and no client
// domain enabled: where a switch leaves Chromium unlike any desktop Chrome, a detector sees it.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';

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
const PORT = 21000 + Math.floor(Math.random() * 2000);
const profile = mkdtempSync(join(tmpdir(), 'pt-switches-test-'));
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop) s(); rmSync(profile, { recursive: true, force: true }); });

// The page's own script: each Presentation API call a page can make without a gesture, and how it
// settles (an unsettled one reads "pending"). Fingerprint's agent reads reconnect()'s rejection.
const PAGE = `<!doctype html><script>
(async () => {
  const settle = (p) => Promise.race([p.then(() => 'resolved', (e) => e.name + ': ' + e.message), new Promise((r) => setTimeout(() => r('pending'), 2000))]);
  const r = new PresentationRequest(['https://example.com/receiver.html']);
  window.__pt = { reconnect: await settle(r.reconnect('pt-none')), availability: await settle(r.getAvailability()), activation: navigator.userActivation.isActive };
})();
</script>`;

test.skipIf(!chrome)('a page sees the Presentation API of a desktop Chrome: reconnect() finds no route, as with the Media Router on', async () => {
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f);
  const p = Bun.spawn([chrome!, ...flags, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
  stop.push(() => p.kill(9));
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }) });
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
  let r: any = null;
  for (let i = 0; i < 100 && !r; i++) {
    await Bun.sleep(100);
    r = (await send('Runtime.evaluate', { expression: 'window.__pt', returnByValue: true }, sessionId)).result?.value ?? null;
  }
  expect(r).not.toBeNull();
  expect(r.activation).toBe(false);
  // With MediaRouter in --disable-features: "NotFoundError: Error joining route: No matching route".
  // Chrome 161 (playwright chromium-1260, in CI's runner cache on 2026-12-21) prefixes the message with
  // "Failed to execute 'reconnect' on 'PresentationRequest': "; Chrome 159 and older do not.
  expect(r.reconnect).toMatch(/^NotFoundError: (Failed to execute 'reconnect' on 'PresentationRequest': )?Route not found$/);
  expect(r.availability).toBe('resolved');
}, 30_000);
