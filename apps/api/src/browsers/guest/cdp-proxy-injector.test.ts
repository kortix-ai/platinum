// The CDP proxy's fingerprint session (cdp-proxy.cjs part 2, the injector) comes back after a
// Chromium restart that cut its handshake. A create with a proxy kills Chromium after its proxy
// check (proxy.ts applyLaunch); when the kill lands while the injector is opening its WebSocket on
// the Chromium being killed, Node 22's WebSocket fires only `error` (no `close`, readyState left at
// 0). The injector reopened only on `close`, so it never attached again, every client upgrade
// waited INJECTOR_WAIT_MS (5 s), and the create's probe, whose clients give up after 2 s, saw
// nothing for its whole 90 s (Dev, 2026-12-05: a real guest, Chromium answering on its own port,
// no "injector attached" after the restart). A handshake that hangs instead is dropped after
// INJECTOR_TRY_MS.
//
// The proxy runs as the guest runs it (node, its own process) against a scripted Chromium that
// refuses or never answers its first handshakes on /devtools/browser/<id>, then behaves.

import { afterAll, afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

/** How the scripted Chromium treats the next upgrades to its browser target, in order. */
let script: ('refuse' | 'hang' | 'ok')[] = [];
let upgrades = 0, attaches = 0;
const hung: (() => void)[] = [];
const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | Promise<Response> | undefined {
    const path = new URL(req.url).pathname;
    if (path === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
    upgrades++;
    const how = script.shift() ?? 'ok';
    // Chromium refusing the handshake (a stale browser id, or one going away): any answer but 101.
    if (how === 'refuse') return new Response('', { status: 404 });
    // A Chromium killed with the request in flight: no answer at all.
    if (how === 'hang') return new Promise<Response>((r) => { hung.push(() => r(new Response('', { status: 503 }))); });
    return server.upgrade(req) ? undefined : new Response('', { status: 400 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data));
      if (m.method === 'Target.setAutoAttach' && !m.sessionId) attaches++;
      // The relayed client's own question, and the injector's and keeper's commands: all answered.
      const result = m.method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' } : {};
      ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const procs: { kill: (s?: number) => void }[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(9); for (const r of hung.splice(0)) r(); script = []; upgrades = 0; attaches = 0; });
afterAll(() => { fake.stop(true); });

const FP = fingerprintEnv(fingerprintFor('brw_injector_test', {})).PT_BROWSER_FP;
let nextPort = 23000 + Math.floor(Math.random() * 6000);
/** A proxy with a fingerprint (so it holds clients for its injector), and the log it writes. */
function startProxy(): { port: number; log: string[] } {
  const port = nextPort++;
  const log: string[] = [];
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP: FP, PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent' },
    stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(p);
  void (async () => { for await (const chunk of p.stdout) log.push(...new TextDecoder().decode(chunk).split('\n').filter(Boolean)); })();
  return { port, log };
}

/** The create's probe client (image.ts cdpProbeCmd): Browser.getVersion through the proxy, given 2 s.
 *  Resolves with the ms it took, or null when nothing came back in 2 s. */
function probe(port: number): Promise<number | null> {
  return new Promise((res) => {
    const t0 = Date.now();
    let done = false;
    const w = new WebSocket(`ws://127.0.0.1:${port}/`);
    const fin = (v: number | null) => { if (done) return; done = true; clearTimeout(k); try { w.close(); } catch { /* closed */ } res(v); };
    const k = setTimeout(() => fin(null), 2000);
    w.onopen = () => w.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
    w.onmessage = (m) => { const r = JSON.parse(String(m.data)); if (r.id === 1 && r.result?.product) fin(Date.now() - t0); };
    w.onerror = () => fin(null);
  });
}

/** The create's wait, cut to `ms`: 2 s clients every 50 ms until one gets through. */
async function waitThrough(port: number, ms: number): Promise<{ at: number | null; clients: number }> {
  const t0 = Date.now();
  let clients = 0;
  while (Date.now() - t0 < ms) {
    clients++;
    if (await probe(port) !== null) return { at: Date.now() - t0, clients };
    await Bun.sleep(50);
  }
  return { at: null, clients };
}

test('a refused injector handshake is opened again at the poll\'s pace, and the create\'s 2 s clients get through', async () => {
  // Two refusals: the Chromium that was killed, then the new one still taking the stale id.
  script = ['refuse', 'refuse'];
  const { port, log } = startProxy();
  const r = await waitThrough(port, 8000);
  // Main never attached again: every client waited INJECTOR_WAIT_MS, and no 2 s client got through.
  expect(r.at).not.toBeNull();
  expect(r.at!).toBeLessThan(2000);
  expect(attaches).toBeGreaterThanOrEqual(1);
  expect(upgrades).toBeGreaterThanOrEqual(3);
  expect(log.some((l) => /injector attached/.test(l))).toBe(true);
}, 15_000);

test('an injector handshake that never answers is dropped after INJECTOR_TRY_MS and made again', async () => {
  script = ['hang'];
  const { port, log } = startProxy();
  const t0 = Date.now();
  const r = await waitThrough(port, 9000);
  expect(r.at).not.toBeNull();
  // The try is bounded at 3 s; a client then waits at most one poll for the new session.
  expect(Date.now() - t0).toBeLessThan(5000);
  expect(log.some((l) => /did not attach in time/.test(l))).toBe(true);
  expect(log.some((l) => /injector attached/.test(l))).toBe(true);
}, 15_000);
