// sandboxHolds.ts — the per-sandbox and per-org cap on long-held guest calls.
//
// Three halves:
//   1. the accounting: a slot is taken and given back exactly once, whatever
//      order and however many times release is called; the caps, their env
//      knobs (bad values fall back, 0 turns a cap off) and the admin exemption;
//      the deadline that backstops a missed release path;
//   2. the terminal upgrade, over REAL sockets on a real Bun.serve: at the cap
//      the client gets an HTTP 429 with a body and never a 101; a socket that
//      closes from either end, or vanishes, gives its slot back; a handshake
//      Bun refuses leaves nothing held;
//   3. a source guard on server.ts, which this file cannot boot: the terminal
//      branch takes the hold after terminalPreflight and through
//      upgradeUnderHold, and websocket.close releases it.
//
// Run: cd apps/api && bun test src/sandboxHolds.test.ts

import { test, expect, beforeEach, afterEach, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  acquireSandboxHold, sandboxHoldRefusalBody, sandboxHoldRefusalResponse, sandboxHoldStats,
  sandboxHoldsOpen, orgHoldsOpen, sandboxHoldsPerSandboxMax, sandboxHoldsPerOrgMax,
  upgradeUnderHold, releaseSocketHold, _resetSandboxHoldsForTests,
  SANDBOX_HOLDS_DEFAULT_PER_SANDBOX, SANDBOX_HOLDS_DEFAULT_PER_ORG,
  type SandboxHoldGrant,
} from './sandboxHolds';

const KNOBS = ['PT_SBX_HOLDS_PER_SANDBOX_MAX', 'PT_SBX_HOLDS_PER_ORG_MAX', 'PT_SHED_DELAY_MS'] as const;
const saved: Record<string, string | undefined> = {};
const ORG = { role: 'org', orgId: 'org_h' };

beforeEach(() => {
  for (const k of KNOBS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.PT_SHED_DELAY_MS = '0';   // the refusal brake is not under test
  _resetSandboxHoldsForTests();
});
afterEach(() => { for (const k of KNOBS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const grant = (r: ReturnType<typeof acquireSandboxHold>): SandboxHoldGrant => {
  if (!r.ok) throw new Error(`expected a grant, got a ${r.scope} refusal`);
  return r;
};

// ── 1. accounting ───────────────────────────────────────────────────────────

test('defaults are 32 per sandbox and 256 per org', () => {
  expect(SANDBOX_HOLDS_DEFAULT_PER_SANDBOX).toBe(32);
  expect(SANDBOX_HOLDS_DEFAULT_PER_ORG).toBe(256);
  expect(sandboxHoldsPerSandboxMax()).toBe(32);
  expect(sandboxHoldsPerOrgMax()).toBe(256);
});

test('a bad env value falls back to the default; 0 is a value; read per call', () => {
  for (const bad of ['', ' ', 'abc', '-1', '1.5', '1e3', '0x10', 'NaN', '12abc']) {
    process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = bad;
    process.env.PT_SBX_HOLDS_PER_ORG_MAX = bad;
    expect(sandboxHoldsPerSandboxMax(), JSON.stringify(bad)).toBe(32);
    expect(sandboxHoldsPerOrgMax(), JSON.stringify(bad)).toBe(256);
  }
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = ' 5 ';
  expect(sandboxHoldsPerSandboxMax()).toBe(5);
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '0';
  process.env.PT_SBX_HOLDS_PER_ORG_MAX = '0';
  expect(sandboxHoldsPerSandboxMax()).toBe(0);
  expect(sandboxHoldsPerOrgMax()).toBe(0);
});

test('the 33rd hold on one sandbox is refused at the default, and one release admits one more', () => {
  const held = Array.from({ length: 32 }, (_, i) => grant(acquireSandboxHold('sbx_a', i % 2 ? 'proc_wait' : 'terminal', ORG)));
  expect(sandboxHoldsOpen('sbx_a')).toBe(32);
  const r = acquireSandboxHold('sbx_a', 'proc_stream', ORG);
  expect(r).toEqual({ ok: false, scope: 'sandbox', limit: 32 });
  // A refusal takes nothing.
  expect(sandboxHoldsOpen('sbx_a')).toBe(32);
  // Another sandbox of the same org is unaffected.
  grant(acquireSandboxHold('sbx_b', 'proc_stream', ORG)).release();
  held[0].release();
  const again = grant(acquireSandboxHold('sbx_a', 'files_watch', ORG));
  expect(acquireSandboxHold('sbx_a', 'files_watch', ORG).ok).toBe(false);
  again.release();
  for (const h of held) h.release();
  expect(sandboxHoldsOpen('sbx_a')).toBe(0);
  expect(orgHoldsOpen('org_h')).toBe(0);
  expect(sandboxHoldStats().refusedSandboxCap).toBe(2);
});

test('release is idempotent: a double release never frees someone else’s slot', () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '2';
  const a = grant(acquireSandboxHold('sbx_i', 'proc_wait', ORG));
  const b = grant(acquireSandboxHold('sbx_i', 'proc_wait', ORG));
  a.release(); a.release(); a.release();
  expect(sandboxHoldsOpen('sbx_i')).toBe(1);
  expect(orgHoldsOpen('org_h')).toBe(1);
  expect(sandboxHoldStats().active.proc_wait).toBe(1);
  // Still exactly one free slot, not three.
  const c = grant(acquireSandboxHold('sbx_i', 'proc_wait', ORG));
  expect(acquireSandboxHold('sbx_i', 'proc_wait', ORG).ok).toBe(false);
  b.release(); c.release(); b.release();
  expect(sandboxHoldsOpen('sbx_i')).toBe(0);
  expect(sandboxHoldStats()).toMatchObject({ total: 0, busiestSandbox: 0, busiestOrg: 0 });
});

test('the org cap spans the org’s sandboxes; other orgs are untouched', () => {
  process.env.PT_SBX_HOLDS_PER_ORG_MAX = '3';
  const held = ['sbx_1', 'sbx_2', 'sbx_3'].map((id) => grant(acquireSandboxHold(id, 'proc_stream', ORG)));
  expect(acquireSandboxHold('sbx_4', 'proc_stream', ORG)).toEqual({ ok: false, scope: 'org', limit: 3 });
  expect(sandboxHoldsOpen('sbx_4')).toBe(0);
  grant(acquireSandboxHold('sbx_9', 'proc_stream', { role: 'org', orgId: 'org_other' })).release();
  held[1].release();
  grant(acquireSandboxHold('sbx_4', 'proc_stream', ORG)).release();
  for (const h of held) h.release();
  expect(orgHoldsOpen('org_h')).toBe(0);
  expect(sandboxHoldStats().refusedOrgCap).toBe(1);
});

test('the sandbox cap is checked first, so the scope names the tighter limit', () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  process.env.PT_SBX_HOLDS_PER_ORG_MAX = '1';
  const h = grant(acquireSandboxHold('sbx_s', 'proc_wait', ORG));
  expect(acquireSandboxHold('sbx_s', 'proc_wait', ORG)).toMatchObject({ scope: 'sandbox' });
  expect(acquireSandboxHold('sbx_t', 'proc_wait', ORG)).toMatchObject({ scope: 'org' });
  h.release();
});

test('0 turns a cap off but holds are still counted, so a live re-enable is exact', () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '0';
  process.env.PT_SBX_HOLDS_PER_ORG_MAX = '0';
  const held = Array.from({ length: 300 }, () => grant(acquireSandboxHold('sbx_z', 'proc_wait', ORG)));
  expect(sandboxHoldsOpen('sbx_z')).toBe(300);
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '300';
  expect(acquireSandboxHold('sbx_z', 'proc_wait', ORG).ok).toBe(false);
  for (const h of held) h.release();
  expect(sandboxHoldsOpen('sbx_z')).toBe(0);
});

test('admins are exempt and uncounted; an owner without an org skips only the org cap', () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const mine = grant(acquireSandboxHold('sbx_adm', 'terminal', ORG));
  for (let i = 0; i < 5; i++) grant(acquireSandboxHold('sbx_adm', 'terminal', { role: 'admin', orgId: 'org_admin' })).release();
  expect(sandboxHoldsOpen('sbx_adm')).toBe(1);
  expect(orgHoldsOpen('org_admin')).toBe(0);
  mine.release();
  const orgless = grant(acquireSandboxHold('sbx_nobody', 'proc_wait', { role: 'org', orgId: null }));
  expect(acquireSandboxHold('sbx_nobody', 'proc_wait', { role: 'org', orgId: null }).ok).toBe(false);
  orgless.release();
});

test('a deadline releases a forgotten hold and counts it; a normal release disarms it', async () => {
  const forgotten = grant(acquireSandboxHold('sbx_d', 'proc_stream', ORG, 30));
  const tidy = grant(acquireSandboxHold('sbx_d', 'files_watch', ORG, 30));
  tidy.release();
  expect(sandboxHoldsOpen('sbx_d')).toBe(1);
  await Bun.sleep(80);
  expect(sandboxHoldsOpen('sbx_d')).toBe(0);
  expect(sandboxHoldStats().expired).toBe(1);
  // The late release of the expired hold is a no-op, not a second decrement.
  const other = grant(acquireSandboxHold('sbx_d', 'proc_stream', ORG));
  forgotten.release();
  expect(sandboxHoldsOpen('sbx_d')).toBe(1);
  other.release();
});

test('the refusal body and response are the documented shape', async () => {
  expect(sandboxHoldRefusalBody({ ok: false, scope: 'sandbox', limit: 32 })).toEqual({
    error: 'too many long-running calls open on this sandbox',
    code: 'rate_limited', bucket: 'sandbox_holds', scope: 'sandbox', limit: 32, retry_after: 1,
  });
  expect(sandboxHoldRefusalBody({ ok: false, scope: 'org', limit: 256 })).toMatchObject({
    code: 'rate_limited', bucket: 'sandbox_holds', scope: 'org', limit: 256, retry_after: 1,
  });
  const r = sandboxHoldRefusalResponse({ ok: false, scope: 'sandbox', limit: 2 }, 3);
  expect(r.status).toBe(429);
  expect(r.headers.get('retry-after')).toBe('3');
  expect(r.headers.get('content-type')).toBe('application/json');
  expect(((await r.json()) as any).bucket).toBe('sandbox_holds');
});

// ── 2. the terminal upgrade, over real sockets ──────────────────────────────
//
// The fetch and close handlers below are the two calls server.ts makes, with
// nothing else around them: upgradeUnderHold in fetch, releaseSocketHold in
// websocket.close. `?close=server` makes open() close the socket itself, the
// way the terminal's open() refuses a sandbox that changed after the upgrade.

const SBX = 'sbx_ws';
const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const closeFromServer = url.searchParams.get('close') === 'server';
    const r = await upgradeUnderHold(SBX, 'terminal', ORG, (releaseHold) => srv.upgrade(req, { data: { closeFromServer, releaseHold } as any }));
    if (r instanceof Response) return r;
    return r ? undefined : new Response('invalid websocket handshake', { status: 400 });
  },
  websocket: {
    open(ws) { if ((ws.data as any).closeFromServer) ws.close(1008, 'refused after upgrade'); },
    message() {},
    close(ws) { releaseSocketHold(ws.data); },
  },
});
afterAll(() => server.stop(true));
const wsURL = (q = '') => `ws://127.0.0.1:${server.port}/v1/sandboxes/${SBX}/terminal${q}`;

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) return false; await Bun.sleep(5); }
  return true;
};

function openWS(q = ''): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsURL(q));
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('websocket failed to open'));
  });
}

/** A raw upgrade handshake, so the HTTP status of a refusal is visible. */
async function rawUpgrade(withKey = true): Promise<{ head: string; body: string; sock: any }> {
  let buf = '';
  let resolveHead!: () => void;
  const gotHead = new Promise<void>((r) => { resolveHead = r; });
  const sock = await Bun.connect({
    hostname: '127.0.0.1', port: server.port!,
    socket: {
      data(_s, d) { buf += Buffer.from(d).toString('latin1'); if (buf.includes('\r\n\r\n')) resolveHead(); },
      close() { resolveHead(); },
      error() { resolveHead(); },
    },
  });
  sock.write(
    `GET /v1/sandboxes/${SBX}/terminal HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    (withKey ? 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' : '') +
    'Sec-WebSocket-Version: 13\r\n\r\n');
  await gotHead;
  await Bun.sleep(20);   // let a short body follow the head
  const at = buf.indexOf('\r\n\r\n');
  return { head: buf.slice(0, at), body: buf.slice(at + 4), sock };
}

test('at the cap the upgrade is an HTTP 429 with a body, never a 101; a WebSocket client never opens', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '2';
  const a = await openWS();
  const b = await openWS();
  expect(sandboxHoldsOpen(SBX)).toBe(2);

  const refused = await rawUpgrade();
  expect(refused.head.split('\r\n')[0]).toContain('429');
  expect(refused.head.toLowerCase()).toContain('retry-after:');
  expect(refused.head).not.toContain('101');
  expect(JSON.parse(refused.body)).toEqual({
    error: 'too many long-running calls open on this sandbox',
    code: 'rate_limited', bucket: 'sandbox_holds', scope: 'sandbox', limit: 2, retry_after: 1,
  });
  refused.sock.end();

  let opened = false;
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(wsURL());
    ws.onopen = () => { opened = true; ws.close(); resolve(); };
    ws.onerror = () => resolve();
    ws.onclose = () => resolve();
  });
  expect(opened).toBe(false);
  expect(sandboxHoldsOpen(SBX)).toBe(2);   // a refusal holds nothing

  a.close(); b.close();
  expect(await until(() => sandboxHoldsOpen(SBX) === 0)).toBe(true);
});

test('a client close gives the slot back, and the freed slot admits the next terminal', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const a = await openWS();
  expect(sandboxHoldsOpen(SBX)).toBe(1);
  a.close(1000, 'bye');
  expect(await until(() => sandboxHoldsOpen(SBX) === 0)).toBe(true);
  const b = await openWS();
  expect(sandboxHoldsOpen(SBX)).toBe(1);
  b.close();
  expect(await until(() => sandboxHoldsOpen(SBX) === 0)).toBe(true);
});

test('a socket the server closes in open() gives its slot back', async () => {
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(wsURL('?close=server'));
    ws.onclose = () => resolve();
    ws.onerror = () => resolve();
  });
  expect(await until(() => sandboxHoldsOpen(SBX) === 0)).toBe(true);
});

test('a client that vanishes (TCP gone, no close frame) gives its slot back', async () => {
  const up = await rawUpgrade();
  expect(up.head.split('\r\n')[0]).toContain('101');
  expect(sandboxHoldsOpen(SBX)).toBe(1);
  up.sock.terminate?.() ?? up.sock.end();
  expect(await until(() => sandboxHoldsOpen(SBX) === 0)).toBe(true);
});

test('a handshake Bun refuses is answered 400 and holds nothing', async () => {
  const bad = await rawUpgrade(false);
  expect(bad.head.split('\r\n')[0]).toContain('400');
  bad.sock.end();
  expect(sandboxHoldsOpen(SBX)).toBe(0);
  expect(sandboxHoldStats().active.terminal).toBe(0);
});

test('an upgrade that throws gives the slot back and is never retried', async () => {
  let calls = 0;
  await expect(upgradeUnderHold('sbx_throw', 'terminal', ORG, () => { calls++; throw new Error('boom'); })).rejects.toThrow('boom');
  expect(calls).toBe(1);
  expect(sandboxHoldsOpen('sbx_throw')).toBe(0);
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const held = grant(acquireSandboxHold('sbx_throw', 'terminal', ORG));
  // At the cap the upgrade is not even attempted.
  const r = await upgradeUnderHold('sbx_throw', 'terminal', ORG, () => { calls++; return true; });
  expect(r instanceof Response && r.status).toBe(429);
  expect(calls).toBe(1);
  held.release();
});

// ── 3. server.ts wiring (source guard) ──────────────────────────────────────

const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

test('server.ts takes the terminal hold after terminalPreflight and before the upgrade, through upgradeUnderHold', () => {
  const branch = SERVER.slice(SERVER.indexOf("url.pathname.endsWith('/terminal')"));
  const pre = branch.indexOf('terminalPreflight(sandboxId');
  const hold = branch.indexOf("upgradeUnderHold(sandboxId, 'terminal', auth, (releaseHold) =>");
  const nextReturn = branch.indexOf('return app.fetch(reqWithPeer');
  expect(pre).toBeGreaterThan(0);
  expect(hold).toBeGreaterThan(pre);
  expect(hold).toBeLessThan(nextReturn);
  // The branch's only upgrade is the one inside upgradeUnderHold, and it hands
  // the slot to the socket: every terminal socket owns one.
  const upgrades = [...branch.slice(0, nextReturn).matchAll(/srv\.upgrade\(req/g)].map((m) => m.index!);
  expect(upgrades.length).toBe(1);
  expect(upgrades[0]).toBeGreaterThan(hold);
  expect(branch.slice(upgrades[0], nextReturn)).toMatch(/^srv\.upgrade\(req, \{ data: \{[^}]*releaseHold \}/);
  expect(branch.slice(hold, nextReturn)).toContain('if (ok instanceof Response) return ok;');
});

test('server.ts releases the slot in websocket.close, before any early return', () => {
  const close = SERVER.slice(SERVER.indexOf('close(ws, code, reason) {'));
  const release = close.indexOf('releaseSocketHold(ws.data)');
  const firstReturn = close.indexOf('return;');
  expect(release).toBeGreaterThan(0);
  expect(release).toBeLessThan(firstReturn);
});
