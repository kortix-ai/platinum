// End-to-end through the REAL dial: statFile -> rpcJSON -> rpcJSONViaProxy ->
// bun's fetch -> a port with nothing on it. Everything else about this fix is
// unit-tested; this is the one that proves the pieces are actually connected —
// that the error bun raises on the CP's own https dial arrives at the retry
// unwrapped, and that the liveness verdict from the host lookup reaches it.
//
// BOTH arms run here, and the heartbeating one is the load-bearing test. With
// only the hostAlive=false case, `hostHeartbeating()` could be mutated to
// `return false` — restoring the exact pre-patch behaviour, retry never fires —
// and the whole suite stayed green: the retry's own tests pass the flag in
// directly, and the wiring was pinned only by a source-string match, which
// `?? false` or `!!row.host_alive` would also satisfy. So the heartbeating case
// dials for real, gets refused for real, and only then does the agent come back.
//
// No Postgres needed despite the DB lookup — ./db/client is mocked. mock.module()
// is PROCESS-GLOBAL and replaces the module wholesale, which is why this lives in
// its own file (same reason invmAgent.crossregion.test.ts does). CI runs one file
// per process.

import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';
import { createServer } from 'node:net';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The host agent's cert shape: self-signed, CA:TRUE, SAN IP:127.0.0.1 — served
// by the stand-in agent below and pinned by the CP through PT_VSOCK_PROXY_CA,
// exactly as on prod.
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

// The row vsockProxyURLFor gets back. `hostAlive` is deliberately loose: one
// case drives it as an absent column, which is the shape `=== true` or
// `!!row.host_alive` would silently read as "host is gone".
let hostAlive: unknown = false;
// No row at all: the rare pre-insert race, and the single-host dev layout. Then
// vsockProxyURLFor falls back to PT_VSOCK_PROXY_URL and returns WITHOUT touching
// the cache, so hostHeartbeating has nothing to read and must default open.
let noHostRow = false;
let lookups = 0;

mock.module('./db/client', () => ({
  db: {
    execute: async () => {
      lookups++;
      if (noHostRow) return [];
      const row: Record<string, unknown> = { public_ip: '127.0.0.1', internal_ip: null, region: null };
      if (hostAlive !== undefined) row.host_alive = hostAlive;
      return [row];
    },
  },
  sql: {}, url: '',
}));

let statFile: (id: string, path: string) => Promise<any>;
let port = 0;
let caDir = '';

beforeAll(async () => {
  // Bind, read the port, close it — now :port refuses, exactly as a host whose
  // agent has exited but whose box is still up.
  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
  port = (tmp.address() as { port: number }).port;
  await new Promise<void>((r) => tmp.close(() => r()));
  // All three are read at import time in invmAgent.ts, so they must be set
  // before it. PT_VSOCK_PROXY_URL only takes effect when the host lookup comes
  // back empty; every other case here still resolves through the DB row.
  process.env.PT_VSOCK_PROXY_PORT = String(port);
  process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
  caDir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-'));
  const caPath = join(caDir, 'host.crt');
  writeFileSync(caPath, hostA_CERT);
  process.env.PT_VSOCK_PROXY_CA = caPath;
  ({ statFile } = await import('./invmAgent'));
});
afterAll(() => { if (caDir) rmSync(caDir, { recursive: true, force: true }); });

/** The host agent coming back: binds the very port the retry has been getting
 *  refused on and answers one vsock-rpc frame the way the real proxy does —
 *  4-byte big-endian length, then the guest's JSON. */
function agentReturns(reply: unknown): { start: () => Promise<void>; stop: () => Promise<void>; served: () => number } {
  let served = 0;
  const server = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
    served++;
    req.on('data', () => {});
    req.on('end', () => {
      const json = Buffer.from(JSON.stringify(reply));
      const framed = Buffer.alloc(4 + json.length);
      framed.writeUInt32BE(json.length, 0);
      json.copy(framed, 4);
      // Deliberately NOT keep-alive: each case in this file reuses one port, and
      // a socket left in bun's pool would be handed to the next case's first
      // dial as an ECONNRESET instead of the clean refusal it is testing.
      res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' });
      res.end(framed);
    });
  });
  return {
    served: () => served,
    start: () => new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r())),
    // Awaited, not fire-and-forget: every case in this file binds the SAME port,
    // so a close still in flight makes the next case fail with EADDRINUSE.
    stop: () => new Promise<void>((r) => (server.listening ? server.close(() => r()) : r())),
  };
}

describe('a refused dial, all the way through the real client', () => {
  test('reaches the restart retry and reports the host, not the guest', async () => {
    hostAlive = false;
    const started = Date.now();
    const caught = await statFile('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/workspace/x')
      .then(() => null, (e) => e);

    expect(lookups).toBeGreaterThan(0);           // the host lookup really ran
    expect(caught).toBeInstanceOf(Error);
    // Our error, not bun's: the retry saw it, classified it, and gave up on
    // purpose because the host is silent.
    expect(caught.message).toContain('has not heartbeated');
    expect(caught.message).toContain('Check the machine, not the sandbox');
    // The original is preserved, and it is the one the customer saw at 12:42:05.
    expect(caught.cause?.code).toBe('ConnectionRefused');
    // And it gave up immediately rather than spending the restart budget.
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('the heartbeating arm — the one that must not be inert', () => {
  // Runs against the PRODUCTION constants (12s / 500ms): the agent is away for
  // ~1.2s, which is a real restart shortened, not a shortened budget.
  const AGENT_AWAY_MS = 1_200;

  /** Drive one whole incident: dial a dead port, let the agent come back
   *  mid-retry, and report how many dials it took (from the ride-out line the
   *  loop logs — the only place the attempt number is observable). */
  async function rideOutARestart(sandboxId: string) {
    const agent = agentReturns({ ok: true, size: 12, mode: 33188 });
    const warned: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(' ')); };
    const started = Date.now();
    try {
      const pending = statFile(sandboxId, '/workspace/x');
      await new Promise((r) => setTimeout(r, AGENT_AWAY_MS));
      await agent.start();
      const result = await pending;
      const attempt = Number(/succeeded on attempt (\d+)/.exec(warned.join('\n'))?.[1] ?? 0);
      return { result, attempt, served: agent.served(), elapsedMs: Date.now() - started };
    } finally {
      console.warn = realWarn;
      await agent.stop();
    }
  }

  test('a live host really is re-dialled, and the guest reply comes back', async () => {
    hostAlive = true;
    const { result, attempt, served, elapsedMs } = await rideOutARestart('sbx_01KZXGKYQDPMXXYCYV8ESH2MCS');

    // MORE THAN ONE DIAL. Every attempt before this one hit a closed port and
    // was refused by the kernel; `served` counts only the dial that arrived.
    expect(attempt).toBeGreaterThan(1);
    expect(served).toBe(1);
    // The customer gets the guest's answer, not a 500 — the entire point.
    expect(result).toEqual({ ok: true, size: 12, mode: 33188 });
    expect(elapsedMs).toBeGreaterThanOrEqual(AGENT_AWAY_MS);
  }, 20_000);

  test('an unrecognised host_alive shape still retries — liveness fails OPEN', async () => {
    // The column absent entirely: a driver change, a renamed alias, a migration
    // that has not landed. `=== true` or `!!row.host_alive` reads that as "the
    // host is gone" and turns the fix off fleet-wide with nothing to say so.
    hostAlive = undefined;
    const { result, attempt } = await rideOutARestart('sbx_01KZXGKYQDPMXXYCYV8ESH2MCT');
    expect(attempt).toBeGreaterThan(1);
    expect(result).toEqual({ ok: true, size: 12, mode: 33188 });
  }, 20_000);

  test('the legacy PT_VSOCK_PROXY_URL path retries too — it caches nothing to read', async () => {
    // That path returns before _proxyCache is written, so hostHeartbeating falls
    // through to its default. `?? false` there would leave every single-host
    // deployment on the old behaviour with nothing failing to say so.
    noHostRow = true;
    try {
      const { result, attempt } = await rideOutARestart('sbx_01KZXGKYQDPMXXYCYV8ESH2MCU');
      expect(attempt).toBeGreaterThan(1);
      expect(result).toEqual({ ok: true, size: 12, mode: 33188 });
    } finally {
      noHostRow = false;
    }
  }, 20_000);
});
