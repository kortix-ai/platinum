// The CDP proxy's page keeper (cdp-proxy.cjs part 5) on a scripted Chromium that refuses its first
// handshakes, then drops a working session: it must come back each time, at a bounded pace, with
// one session (never two), and keep the browser's page. The proxy runs as the guest runs it (node,
// its own process) with no fingerprint, so the keeper is the only session it opens.

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string };

/** A Chromium that refuses its first `refuse` handshakes (as one that is restarting, or that no longer
 *  knows the browser id it was asked for, does), answers every command, reports no page, and records
 *  every handshake and command with its time. */
function chromium(refuse: number) {
  const handshakes: { t: number; refused: boolean }[] = [];
  const commands: { t: number; socket: number; m: Msg }[] = [];
  const open = new Set<ServerWebSocket<{ n: number }>>();
  let sockets = 0;
  const srv: Server<{ n: number }> = Bun.serve<{ n: number }>({
    port: 0, hostname: '127.0.0.1',
    fetch(req, s): Response | undefined {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake-id` });
      }
      // Only WebSocket handshakes count: anything on the machine may probe a listening port.
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
      const refused = handshakes.filter((h) => h.refused).length < refuse;
      handshakes.push({ t: performance.now(), refused });
      if (refused) return new Response('No such target id', { status: 404 });
      return s.upgrade(req, { data: { n: ++sockets } }) ? undefined : new Response('', { status: 400 });
    },
    websocket: {
      open(ws) { open.add(ws); },
      close(ws) { open.delete(ws); },
      message(ws, data) {
        const m = JSON.parse(String(data));
        commands.push({ t: performance.now(), socket: ws.data.n, m });
        ws.send(JSON.stringify({ id: m.id, result: m.method === 'Target.createTarget' ? { targetId: `P${commands.length}` } : {} }));
      },
    },
  });
  const sent = (method: string) => commands.filter((c) => c.m.method === method);
  return { srv, handshakes, sent, open, stop: () => srv.stop(true) };
}

const procs: { kill: (s?: number) => void }[] = [];
const fakes: { stop: () => void }[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(9); for (const f of fakes.splice(0)) f.stop(); });

function proxyOn(port: number) {
  // Below Linux's ephemeral range (#3934).
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(20400 + Math.floor(Math.random() * 500)), PT_CHROMIUM_PORT: String(port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CAPTCHA_SOLVER_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '' },
    stdout: 'ignore', stderr: 'inherit',
  });
  procs.push(p);
  return p;
}
const until = async (f: () => boolean, ms: number) => { for (const end = performance.now() + ms; !f() && performance.now() < end;) await Bun.sleep(10); return f(); };

test('refused handshakes (Node 22 fires only `error`, no `close`): the keeper comes back at a bounded pace, then opens the browser\'s page', async () => {
  const c = chromium(4);
  fakes.push(c);
  proxyOn(c.srv.port!);
  // Four refused, then a session: discovery, and about:blank once a second has passed with no page.
  expect(await until(() => c.sent('Target.createTarget').length > 0, 6000)).toBe(true);
  expect(c.handshakes.slice(0, 5).map((h) => h.refused)).toEqual([true, true, true, true, false]);
  expect(c.sent('Target.createTarget')[0].m.params).toEqual({ url: 'about:blank' });
  // Back off between failures, never longer than a second, and never more than one try at a time.
  const gaps = c.handshakes.slice(1, 5).map((h, i) => h.t - c.handshakes[i].t);
  for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(40); expect(g).toBeLessThan(1300); }
  expect(gaps[3]).toBeGreaterThan(gaps[0]);
  await Bun.sleep(1500);
  expect(c.sent('Target.setDiscoverTargets')).toHaveLength(1);
  expect(c.sent('Target.createTarget')).toHaveLength(1);
}, 20_000);

test('a working session dropped (the socket fails, so `error` and `close` can both fire): the keeper comes back once, not twice', async () => {
  const c = chromium(0);
  fakes.push(c);
  proxyOn(c.srv.port!);
  expect(await until(() => c.sent('Target.createTarget').length > 0, 6000)).toBe(true);
  const before = c.handshakes.length;
  for (const ws of c.open) ws.terminate();
  // One new session, which (no page reported) opens about:blank again.
  expect(await until(() => c.sent('Target.createTarget').length > 1, 6000)).toBe(true);
  await Bun.sleep(1500);
  expect(c.handshakes.length - before).toBe(1);
  expect(c.sent('Target.setDiscoverTargets')).toHaveLength(2);
  expect(c.sent('Target.createTarget')).toHaveLength(2);
  expect(c.open.size).toBe(1);
}, 20_000);
