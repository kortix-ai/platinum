// Fast ready (cdp-proxy.cjs part 12, PT_BROWSER_FAST_READY): a client whose upgrade arrives while
// Chromium is still starting (a create answers once the proxy listens) gets through as soon as Chromium
// answers, not one or two CHROMIUM_POLL_MS polls later. Measured from the moment the scripted Chromium
// starts listening to the client's first answer through the proxy, with the proxy run as the guest runs
// it (node, its own process), with and without the env.
//
// Run: cd apps/api && bun test src/browsers/guest/cdp-proxy-fast-ready.test.ts
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

// Below Linux's ephemeral range (32768-60999) and the sibling proxy tests' 21000-29000.
let nextPort = 14000 + Math.floor(Math.random() * 6000);

/** A scripted Chromium on `port`: /json/version, and every command answered (Browser.getVersion with a product). */
function chromium(port: number): Server<undefined> {
  return Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch(req, server): Response | undefined {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake-id` });
      }
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
      return server.upgrade(req) ? undefined : new Response('', { status: 400 });
    },
    websocket: {
      message(ws: ServerWebSocket<undefined>, data) {
        const m = JSON.parse(String(data));
        const result = m.method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' } : {};
        ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
      },
    },
  });
}

/** One restored browser: the proxy starts with no Chromium, a client connects at once and asks for the
 *  version, and Chromium starts listening `startsAfterMs` later. Returns the ms from Chromium listening
 *  to the client's answer. */
async function firstAnswerAfterChromium(fast: boolean, startsAfterMs: number): Promise<number> {
  const proxyPort = nextPort++, chromiumPort = nextPort++;
  const dl = mkdtempSync(join(tmpdir(), 'pt-fast-ready-'));
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromiumPort), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_DOWNLOAD_DIR: dl, PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent',
      ...(fast ? { PT_BROWSER_FAST_READY: '1' } : {}) },
    stdout: 'ignore', stderr: 'inherit',
  });
  let fake: Server<undefined> | null = null;
  const done = () => { p.kill(9); fake?.stop(true); fake = null; rmSync(dl, { recursive: true, force: true }); };
  cleanup.push(done);
  // The proxy listens (the create's answer), then the client connects and waits there.
  for (let i = 0; i < 200; i++) {
    const ok = await new Promise<boolean>((res) => {
      const s = require('node:net').connect(proxyPort, '127.0.0.1');
      s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false));
    });
    if (ok) break;
    await Bun.sleep(10);
  }
  let listenedAt = 0;
  const answered = new Promise<number>((resolve, reject) => {
    const w = new WebSocket(`ws://127.0.0.1:${proxyPort}/`);
    w.onopen = () => w.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
    w.onmessage = (m) => { const r = JSON.parse(String(m.data)); if (r.id === 1 && r.result?.product) { resolve(performance.now()); w.close(); } };
    w.onerror = () => reject(new Error('client refused'));
  });
  answered.catch(() => {}); // awaited below; a refusal before then is not unhandled
  try {
    await Bun.sleep(startsAfterMs);
    fake = chromium(chromiumPort);
    listenedAt = performance.now();
    return (await answered) - listenedAt;
  } finally {
    done(); // each round's proxy and Chromium go before the next round's start
  }
}

const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;

test('with fast ready, a client held for a starting Chromium gets through tens of ms sooner after Chromium listens', async () => {
  const on: number[] = [], off: number[] = [];
  // Chromium's start lands at different points of the polls' cycles: 150 ms plus a few odd offsets.
  for (const startsAfter of [150, 163, 177, 191, 205, 219, 233]) {
    on.push(await firstAnswerAfterChromium(true, startsAfter));
    off.push(await firstAnswerAfterChromium(false, startsAfter));
  }
  // Without part 12 the two 50 ms polls add about 50 ms at the median (25 + 25), up to about 100 ms, and the
  // session's first WebSocket loads Node's client (~30 ms) only after Chromium answered: about 85 ms here at
  // the median against about 25 with it (local, 2026-12-16). Compared within one run, so a slow machine
  // slows both alike.
  expect(median(on)).toBeLessThan(60);
  expect(median(off) - median(on)).toBeGreaterThan(25);
}, 60_000);

test('without the env the proxy waits as before: the client still gets through once Chromium answers', async () => {
  const ms = await firstAnswerAfterChromium(false, 150);
  expect(ms).toBeGreaterThanOrEqual(0);
  expect(ms).toBeLessThan(400);
}, 20_000);
