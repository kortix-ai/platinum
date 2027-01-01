// A read of a running browser (GET /v1/browsers/:id, the cdp-url mint) asks the guest whether a CDP
// client gets through (service.ts checkedView -> image.ts oneCdpProbe), and a "no" makes the browser
// read `unresponsive`: the dashboard then closes its live view. These run the probe's own script,
// as the guest's sh hands it to its JavaScript runtime, against a stand-in CDP endpoint that answers
// late, misses once, or never answers.

import { afterEach, expect, test } from 'bun:test';
import { BROWSER_PORT, READ_PROBE_ATTEMPT_MS, READ_PROBE_WINDOW_S, cdpProbeOk, oneCdpProbe } from './image';

type Stand = { port: number; asks: number; stop: () => void };
const stands: Stand[] = [];
afterEach(() => { while (stands.length) stands.pop()!.stop(); });

/** A CDP endpoint that answers Browser.getVersion after `delayOf(ask)` ms (null: never). */
function standIn(delayOf: (ask: number) => number | null): Stand {
  const st: Stand = { port: 0, asks: 0, stop: () => {} };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = Bun.serve({
    // Below Linux's ephemeral range, as the other guest-program tests here pick theirs.
    port: 22000 + Math.floor(Math.random() * 2000),
    hostname: '127.0.0.1',
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.method !== 'Browser.getVersion') return;
        const d = delayOf(++st.asks);
        if (d === null) return;
        const t = setTimeout(() => { timers.delete(t); try { ws.send(JSON.stringify({ id: m.id, result: { protocolVersion: '1.3', product: 'Chrome/155.0.0.0' } })); } catch { /* closed */ } }, d);
        timers.add(t);
      },
    },
  });
  st.port = server.port!;
  st.stop = () => { for (const t of timers) clearTimeout(t); server.stop(true); };
  stands.push(st);
  return st;
}

/** Runs a probe command's script, aimed at `port`, the way the guest runs it; its exit and output. */
async function runProbe(cmd: string[], port: number) {
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  // What the guest's sh hands the runtime once it has removed the quoting (the hold release
  // before it does nothing here: there is no capture FIFO on this machine).
  const js = Bun.spawnSync(['sh', '-c', cmd[2].replace('exec node -e ', 'printf %s ')]).stdout.toString();
  const here = js.replace(`ws://127.0.0.1:${BROWSER_PORT}/`, `ws://127.0.0.1:${port}/`);
  expect(here).not.toBe(js);
  const t0 = Date.now();
  // The test's own runtime (bun) stands in for the guest's node: both have a global WebSocket.
  const p = Bun.spawn([process.execPath, '-e', here], { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  const stdout = await new Response(p.stdout).text();
  return { exit_code: code, stdout, ms: Date.now() - t0 };
}

test('a Chromium busy for 2.5 s when the read asks still reads as answering', async () => {
  // Measured on Dev 2026-12-05: a healthy headless browser read `unresponsive` 2.9 s after its
  // create, while every page it loaded answered 200. One ask that waited 2 s inside a 1 s window.
  const st = standIn((n) => (n === 1 ? 2_500 : 0));
  const r = await runProbe(oneCdpProbe().cmd, st.port);
  expect(cdpProbeOk(r)).toBe(true);
  expect(JSON.parse(r.stdout).product).toBe('Chrome/155.0.0.0');
}, 20_000);

test('one ask that never gets its answer is followed by a second; the second answering is enough', async () => {
  const st = standIn((n) => (n === 1 ? null : 0));
  const r = await runProbe(oneCdpProbe().cmd, st.port);
  expect(cdpProbeOk(r)).toBe(true);
  expect(st.asks).toBe(2);
}, 20_000);

test('a Chromium that never answers still reads as not answering, inside the exec timeout', async () => {
  const st = standIn(() => null);
  const { timeoutMs } = oneCdpProbe();
  const r = await runProbe(oneCdpProbe().cmd, st.port);
  expect(cdpProbeOk(r)).toBe(false);
  expect(r.exit_code).toBe(1);
  // It gives up after the window plus at most one ask, well before the exec would be cut off.
  expect(r.ms).toBeGreaterThanOrEqual(READ_PROBE_WINDOW_S * 1_000);
  expect(r.ms).toBeLessThan(READ_PROBE_WINDOW_S * 1_000 + READ_PROBE_ATTEMPT_MS + 1_500);
  expect(timeoutMs).toBeGreaterThan(READ_PROBE_WINDOW_S * 1_000 + READ_PROBE_ATTEMPT_MS);
}, 20_000);

test('nothing listening on the CDP port reads as not answering', async () => {
  // A port nobody serves: take one, then let it go.
  const st = standIn(() => 0);
  const port = st.port;
  stands.pop()!.stop();
  const r = await runProbe(oneCdpProbe().cmd, port);
  expect(cdpProbeOk(r)).toBe(false);
}, 20_000);
