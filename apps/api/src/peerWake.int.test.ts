// Two control planes, one database, one host — end to end.
//
// This process is the EU control plane (PT_REGION=eu-west). A child process
// (test/peerWakeProbe.ts) is the REAL server booted as the us-east control plane,
// holding one long-poll window open for a us-east host exactly as that host's
// agent would. We enqueue here — the shape of `POST /v1/sandboxes` for
// `region: us-east` arriving at the apex — and measure when the child's window
// ends.
//
// Three facts are pinned, and the middle one is the reason the feature exists:
//   1. with a peer origin configured, the window ends within a few hundred ms;
//   2. WITHOUT one, it runs to its full length — the "25 s create" nobody logs;
//   3. a nudge with the wrong credential is refused by the real /internal/* gate,
//      counted as failed here, and the window still runs out.
//
// Measured numbers are printed so a reader of the CI log can see them.

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';

// PT_REGION is read once at import by cpRegion.ts, so it must be set before
// anything below pulls regions.ts in — hence the dynamic imports.
process.env.PT_REGION = 'eu-west';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'peerwake-test-admin-token';
process.env.ADMIN_TOKEN = ADMIN_TOKEN;

const { intPg, DB_READY } = await import('./test/integration');
const { makeHost } = await import('./test/factories');
const { wakeHost, resetWaiters, setRemoteWakeHook } = await import('./commandWake');
const { remoteWake, peerWakeStats, resetPeerWakeForTests } = await import('./peerWake');

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  hostId = await makeHost(pg, { region: 'us-east', state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

type Wait = { woken: boolean; at: number; waitedMs: number };

/** Boot the us-east control plane, return its port and a promise for its WAIT line. */
async function bootUsEast(windowMs: number, adminToken = ADMIN_TOKEN): Promise<{ port: number; wait: Promise<Wait>; stderr: () => string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, `${import.meta.dir}/test/peerWakeProbe.ts`],
    env: { ...process.env, PT_REGION: 'us-east', ADMIN_TOKEN: adminToken, PROBE_HOST_ID: hostId, PROBE_WINDOW_MS: String(windowMs), PT_CP_PEER_ORIGINS: '' },
    stdout: 'pipe', stderr: 'pipe',
  });
  let err = '';
  void (async () => { for await (const chunk of proc.stderr) err += new TextDecoder().decode(chunk); })();

  const lines: string[] = [];
  let buf = '';
  const waiters: Array<(l: string) => void> = [];
  void (async () => {
    for await (const chunk of proc.stdout) {
      buf += new TextDecoder().decode(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (waiters.length) waiters.shift()!(line); else lines.push(line);
      }
    }
  })();
  const nextLine = (prefix: string, timeoutMs: number) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${prefix}" line from the us-east probe within ${timeoutMs} ms. stderr tail:\n${err.slice(-1500)}`)), timeoutMs);
    const take = (l: string) => {
      if (l.startsWith(prefix)) { clearTimeout(timer); resolve(l); }
      else waiters.push(take);
    };
    const buffered = lines.findIndex((l) => l.startsWith(prefix));
    if (buffered >= 0) { clearTimeout(timer); resolve(lines.splice(buffered, 1)[0]); }
    else waiters.push(take);
  });

  const ready = await nextLine('READY ', 60_000);
  const port = Number(ready.slice('READY '.length));
  const wait = nextLine('WAIT ', windowMs + 30_000).then((l) => JSON.parse(l.slice('WAIT '.length)) as Wait);
  void wait.finally(() => { setTimeout(() => { try { proc.kill(); } catch {} }, 500); });
  return { port, wait, stderr: () => err };
}

function asEuControlPlane(peerOrigin: string | null, token = ADMIN_TOKEN) {
  resetWaiters();
  resetPeerWakeForTests();
  if (peerOrigin) process.env.PT_CP_PEER_ORIGINS = `us-east=${peerOrigin}`; else delete process.env.PT_CP_PEER_ORIGINS;
  delete process.env.PT_REGIONAL_API;
  process.env.PT_CP_PEER_TOKEN = token;
  setRemoteWakeHook(remoteWake);
}

test.skipIf(!DB_READY)('with a peer origin, a us-east host long-polling the us-east CP is released by an EU enqueue within the same second', async () => {
  const windowMs = 8_000;
  const us = await bootUsEast(windowMs);
  asEuControlPlane(`http://127.0.0.1:${us.port}`);

  const tWake = Date.now();
  wakeHost(hostId);                       // what enqueueHostCommand does after its INSERT commits
  const w = await us.wait;

  const deliveryMs = w.at - tWake;
  // The window is released when the nudge is HANDLED; our fetch resolves a
  // little after that, when the response comes back. Let the counter catch up.
  for (let i = 0; i < 40 && peerWakeStats.sent + peerWakeStats.failed === 0; i++) await Bun.sleep(50);
  console.log(`[peer-wake int] nudge → window released in ${deliveryMs} ms (window was ${windowMs} ms); stats=${JSON.stringify(peerWakeStats)}`);
  expect(w.woken, `us-east window was not released. probe stderr:\n${us.stderr().slice(-1500)}`).toBe(true);
  expect(deliveryMs).toBeLessThan(1_500);
  expect(peerWakeStats.sent).toBe(1);
  expect(peerWakeStats.failed).toBe(0);
}, 120_000);

test.skipIf(!DB_READY)('without a peer origin, the same enqueue leaves the us-east host waiting out its whole window', async () => {
  const windowMs = 3_000;
  const us = await bootUsEast(windowMs);
  asEuControlPlane(null);

  const tWake = Date.now();
  wakeHost(hostId);
  const w = await us.wait;

  console.log(`[peer-wake int] no peer origin → window ran ${w.waitedMs} ms of ${windowMs} ms; stats=${JSON.stringify(peerWakeStats)}`);
  expect(w.woken).toBe(false);
  expect(w.waitedMs).toBeGreaterThanOrEqual(windowMs - 50);
  expect(w.at - tWake).toBeGreaterThanOrEqual(windowMs - 50);
  expect(peerWakeStats.sent).toBe(0);
  expect(peerWakeStats.skipped).toBe(1);
}, 120_000);

test.skipIf(!DB_READY)('a nudge with the wrong credential is refused by the real /internal gate and the window runs out', async () => {
  const windowMs = 3_000;
  const us = await bootUsEast(windowMs);
  asEuControlPlane(`http://127.0.0.1:${us.port}`, 'not-the-admin-token');

  wakeHost(hostId);
  const w = await us.wait;

  console.log(`[peer-wake int] wrong token → woken=${w.woken} after ${w.waitedMs} ms; stats=${JSON.stringify(peerWakeStats)}`);
  expect(w.woken).toBe(false);
  expect(peerWakeStats.failed).toBe(1);
  expect(peerWakeStats.sent).toBe(0);
}, 120_000);
