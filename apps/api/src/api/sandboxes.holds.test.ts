// The per-sandbox cap on long-held calls (sandboxHolds.ts), at route level:
// GET /processes/:h?wait_ms=, GET /processes/:h/stream and GET /files/watch,
// with the REAL handlers over a stubbed DB and a stubbed guest.
//
// What is pinned:
//   - at the cap each route answers the documented 429 (code rate_limited,
//     bucket sandbox_holds, scope, limit, retry_after, Retry-After header) and
//     the guest is never called for the refused request;
//   - wait_ms=0 is an ordinary poll and takes no slot;
//   - a wait holds its slot until the guest fetch settles (success, transport
//     error, guest error, and a client that hung up), then gives it back;
//   - a stream or watch gives its slot back when it ends by itself, when the
//     client cancels (at once, not one poll later), and on every early answer
//     before the stream opens;
//   - the cap is charged after ownership and state: another org's request is a
//     404 and a stopped sandbox a 409, even when the sandbox is at its cap;
//   - the org cap spans sandboxes; admins are exempt.
//
// Run: cd apps/api && bun test src/api/sandboxes.holds.test.ts

import { test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';

const ORG = 'org_holds';
let seq = 0;
let ID = 'sbx_holds0';
let rows = new Map<string, any>();
let currentAuth: any;

// Every select answers with the rows the current caller may see; ownership is
// simulated the way sandboxes.processes.test.ts does it.
const visible = () => [...rows.values()].filter((r) => currentAuth?.role === 'admin' || currentAuth?.orgId === r.orgId);
let lastId = '';
const rowsFor = () => visible().filter((r) => r.id === lastId);

const dbFake: any = {
  select: () => {
    const chain: any = {
      from: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(rowsFor()),
      then: (res: any, rej: any) => Promise.resolve(rowsFor()).then(res, rej),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined, returning: async () => [] }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
};
dbFake.transaction = async (cb: any) => cb(dbFake);
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const actualAudit = await import('../audit');
mock.module('../audit', () => ({ ...actualAudit, audit: async () => {} }));

// ── the guest stub ──────────────────────────────────────────────────────────

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: any) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void, reject!: (e: any) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

let calls: string[] = [];
/** Pending procWait calls, in arrival order; each test settles them. */
let waits: Deferred<any>[] = [];
let procLogsReply: (n: number) => any = () => logs();
let touchOk = true;

const logs = (over: Record<string, any> = {}) => ({
  ok: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
  stdout_offset: 0, stderr_offset: 0, stdout_dropped: 0, stderr_dropped: 0,
  running: true, exit_code: 0, ...over,
});

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  procWait: (..._a: any[]) => { calls.push('procWait'); const d = deferred<any>(); waits.push(d); return d.promise; },
  procList: async () => { calls.push('procList'); return { ok: true, procs: [{ handle: 'p_00112233445566aa', pid: 1, running: true, exit_code: 0 }] }; },
  procLogs: async () => {
    const n = calls.filter((c) => c === 'procLogs').length;
    calls.push('procLogs');
    const r = procLogsReply(n);
    if (r instanceof Error) throw r;
    return r;
  },
  execInvm: async (_id: string, cmd: string[]) => {
    const what = cmd[0] === 'touch' ? 'touch' : cmd[0] === 'rm' ? 'rm' : 'poll';
    calls.push(what);
    if (what === 'touch' && !touchOk) return { ok: false, exit_code: 1, stdout: '', stderr: '', error: 'touch failed' };
    return { ok: true, exit_code: 0, stdout: '', stderr: '' };
  },
}));

const { sandboxesRoute } = await import('./sandboxes');
const { sandboxHoldsOpen, orgHoldsOpen, _resetSandboxHoldsForTests } = await import('../sandboxHolds');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const OWNER = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
const get = (path: string, auth: any = OWNER, init: RequestInit = {}): Promise<Response> => {
  currentAuth = auth;
  lastId = path.split('/')[1].split('?')[0];
  return Promise.resolve(app.request(path, init));
};
const H = 'p_00112233445566aa';

const KNOBS = ['PT_SBX_HOLDS_PER_SANDBOX_MAX', 'PT_SBX_HOLDS_PER_ORG_MAX', 'PT_SHED_DELAY_MS', 'PT_SBX_RPC_RATE', 'PT_SBX_RPC_BURST'] as const;
const saved: Record<string, string | undefined> = {};

const addRow = (over: Record<string, any> = {}) => {
  const id = `sbx_holds${++seq}`;
  rows.set(id, { id, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {}, ...over });
  return id;
};

beforeEach(() => {
  for (const k of KNOBS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.PT_SHED_DELAY_MS = '0';           // the refusal brake is not under test
  process.env.PT_SBX_RPC_RATE = '0';            // nor the rate buckets
  rows = new Map(); calls = []; waits = []; touchOk = true;
  procLogsReply = () => logs();
  _resetSandboxHoldsForTests();
  ID = addRow();
});
afterEach(() => {
  // Settle anything a test left pending so its handler finishes.
  for (const d of waits) d.resolve({ ok: true, running: true, timed_out: true });
  for (const k of KNOBS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) return false; await Bun.sleep(5); }
  return true;
};
const expectRefusal = async (r: Response, scope: 'sandbox' | 'org', limit: number) => {
  expect(r.status).toBe(429);
  expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  const body = await r.json();
  expect(body).toEqual({
    error: scope === 'sandbox' ? 'too many long-running calls open on this sandbox' : 'too many long-running calls open across this organization',
    code: 'rate_limited', bucket: 'sandbox_holds', scope, limit, retry_after: 1,
  });
};

// ── wait_ms ─────────────────────────────────────────────────────────────────

test('wait_ms: the call past the cap is a 429 and never reaches the guest; wait_ms=0 takes no slot', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '2';
  const a = get(`/${ID}/processes/${H}?wait_ms=55000`);
  const b = get(`/${ID}/processes/${H}?wait_ms=1000`);
  expect(await until(() => waits.length === 2)).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(2);

  await expectRefusal(await get(`/${ID}/processes/${H}?wait_ms=55000`), 'sandbox', 2);
  expect(calls.filter((c) => c === 'procWait').length).toBe(2);

  // An immediate poll is not a hold: admitted at the cap, and it holds nothing.
  const poll = get(`/${ID}/processes/${H}?wait_ms=0`);
  expect(await until(() => waits.length === 3)).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(2);
  waits[2].resolve({ ok: true, running: true, timed_out: false });
  expect((await poll).status).toBe(200);
  // No wait_ms at all is a plain read.
  expect((await get(`/${ID}/processes/${H}`)).status).toBe(200);

  waits[0].resolve({ ok: true, running: false, exit_code: 0, timed_out: false });
  waits[1].resolve({ ok: true, running: true, timed_out: true });
  expect((await a).status).toBe(200);
  expect(((await (await b).json()) as any).wait_timed_out).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(0);
  expect(orgHoldsOpen(ORG)).toBe(0);
});

test('wait_ms: a transport error and a guest refusal both give the slot back', async () => {
  const thrown = get(`/${ID}/processes/${H}?wait_ms=5000`);
  expect(await until(() => waits.length === 1)).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  waits[0].reject(new Error('vsock-rpc proxy 502: no such sandbox'));
  expect((await thrown).status).toBeGreaterThanOrEqual(500);
  expect(sandboxHoldsOpen(ID)).toBe(0);

  const refused = get(`/${ID}/processes/${H}?wait_ms=5000`);
  expect(await until(() => waits.length === 2)).toBe(true);
  waits[1].resolve({ ok: false, error: 'unknown op: proc_wait' });
  expect((await refused).status).toBe(409);
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('wait_ms: a client that hangs up keeps the slot until the guest fetch settles, then frees it', async () => {
  // The guest RPC is not cancelled by a hang-up, so releasing on the abort
  // would let a caller open, abandon and reopen waits past the cap.
  const ctl = new AbortController();
  const p = get(`/${ID}/processes/${H}?wait_ms=55000`, OWNER, { signal: ctl.signal }).catch(() => null);
  expect(await until(() => waits.length === 1)).toBe(true);
  ctl.abort();
  await Bun.sleep(20);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  waits[0].resolve({ ok: true, running: true, timed_out: true });
  await p;
  expect(await until(() => sandboxHoldsOpen(ID) === 0)).toBe(true);
});

test('the org cap spans the org’s sandboxes', async () => {
  process.env.PT_SBX_HOLDS_PER_ORG_MAX = '2';
  const other = addRow();
  const third = addRow();
  const a = get(`/${ID}/processes/${H}?wait_ms=1000`);
  const b = get(`/${other}/processes/${H}?wait_ms=1000`);
  expect(await until(() => waits.length === 2)).toBe(true);
  await expectRefusal(await get(`/${third}/processes/${H}?wait_ms=1000`), 'org', 2);
  for (const d of waits) d.resolve({ ok: true, running: true, timed_out: true });
  await Promise.all([a, b]);
  expect(orgHoldsOpen(ORG)).toBe(0);
});

test('ownership and state come first: a foreign org is 404 and a stopped box 409, even at the cap', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const held = get(`/${ID}/processes/${H}?wait_ms=1000`);
  expect(await until(() => waits.length === 1)).toBe(true);
  const foreign = { role: 'org', orgId: 'org_else', userId: 'usr_b', apiKeyId: 'key_b' };
  expect((await get(`/${ID}/processes/${H}?wait_ms=1000`, foreign)).status).toBe(404);
  expect((await get(`/${ID}/processes/${H}/stream`, foreign)).status).toBe(404);
  expect((await get(`/${ID}/files/watch?path=/root`, foreign)).status).toBe(404);
  const stopped = addRow({ state: 'stopped' });
  expect((await get(`/${stopped}/processes/${H}?wait_ms=1000`)).status).toBe(409);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  waits[0].resolve({ ok: true, running: true, timed_out: true });
  await held;
});

test('admins are exempt from the cap', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const held = get(`/${ID}/processes/${H}?wait_ms=1000`);
  expect(await until(() => waits.length === 1)).toBe(true);
  const admin = get(`/${ID}/processes/${H}?wait_ms=1000`, { role: 'admin', orgId: 'org_admin' });
  expect(await until(() => waits.length === 2)).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  for (const d of waits) d.resolve({ ok: true, running: true, timed_out: true });
  expect((await admin).status).toBe(200);
  await held;
});

// ── /processes/:h/stream ────────────────────────────────────────────────────

test('stream: past the cap is a 429 before the first guest read', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  // The open stream's second read never returns, so the read count is still
  // while the second request is refused.
  procLogsReply = (n) => (n === 0 ? logs() : new Promise(() => {}));
  const reads = () => calls.filter((c) => c === 'procLogs').length;
  const open = await get(`/${ID}/processes/${H}/stream`);
  expect(open.status).toBe(200);
  expect(await until(() => reads() === 2)).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  await expectRefusal(await get(`/${ID}/processes/${H}/stream`), 'sandbox', 1);
  expect(reads()).toBe(2);
  // Cancelled mid-read: the slot comes back although the loop is still parked.
  await open.body!.cancel();
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('stream: a stream that ends by itself (exit) gives its slot back', async () => {
  procLogsReply = (n) => (n === 0
    ? logs({ stdout: Buffer.from('hi\n'), stdout_offset: 3 })
    : logs({ running: false, drained: true, exit_code: 0, stdout_offset: 3 }));
  const r = await get(`/${ID}/processes/${H}/stream`);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  const text = await r.text();
  expect(text).toContain('event: exit');
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('stream: a client cancel frees the slot at once, while the loop is asleep', async () => {
  const r = await get(`/${ID}/processes/${H}/stream`);
  expect(r.status).toBe(200);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  await r.body!.cancel();
  // onAbort releases synchronously; no poll interval has to pass.
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('stream: every answer before the stream opens gives the slot back', async () => {
  // A transport failure on the first read.
  procLogsReply = () => new Error('connect ECONNREFUSED vsock.sock');
  const a = await get(`/${ID}/processes/${H}/stream`);
  expect(a.headers.get('content-type') ?? '').not.toContain('text/event-stream');
  expect(sandboxHoldsOpen(ID)).toBe(0);
  // An old guest.
  procLogsReply = () => ({ ok: false, error: 'unknown op: proc_logs' });
  const b = await get(`/${ID}/processes/${H}/stream`);
  expect(b.status).toBe(409);
  expect(sandboxHoldsOpen(ID)).toBe(0);
  // A malformed handle never takes one.
  expect((await get(`/${ID}/processes/nope/stream`)).status).toBe(400);
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('stream: a guest that stops answering ends the stream and frees the slot', async () => {
  procLogsReply = (n) => (n === 0 ? logs() : new Error('connect ECONNREFUSED vsock.sock'));
  const r = await get(`/${ID}/processes/${H}/stream`);
  const text = await r.text();
  expect(text).toContain('event: error');
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

// ── /files/watch ────────────────────────────────────────────────────────────

test('watch: past the cap is a 429 that never touches the guest', async () => {
  process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
  const open = await get(`/${ID}/files/watch?path=/root&interval_ms=500`);
  expect(open.status).toBe(200);
  expect(await until(() => calls.includes('touch'))).toBe(true);
  const touches = calls.filter((c) => c === 'touch').length;
  await expectRefusal(await get(`/${ID}/files/watch?path=/root`), 'sandbox', 1);
  expect(calls.filter((c) => c === 'touch').length).toBe(touches);
  await open.body!.cancel();
  expect(sandboxHoldsOpen(ID)).toBe(0);
});

test('watch: a client cancel frees the slot at once; the loop still stops and cleans up', async () => {
  const r = await get(`/${ID}/files/watch?path=/root&interval_ms=500`);
  expect(await until(() => calls.includes('poll'))).toBe(true);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  await r.body!.cancel();
  expect(sandboxHoldsOpen(ID)).toBe(0);
  expect(await until(() => calls.at(-1) === 'rm', 3000)).toBe(true);
});

test('watch: a watch that ends by itself (max_seconds, failed init) gives its slot back', async () => {
  touchOk = false;
  const failed = await get(`/${ID}/files/watch?path=/root`);
  expect(await failed.text()).toContain('failed to init watch ref');
  expect(sandboxHoldsOpen(ID)).toBe(0);

  touchOk = true;
  const t0 = Date.now();
  const r = await get(`/${ID}/files/watch?path=/root&interval_ms=500&max_seconds=5`);
  expect(sandboxHoldsOpen(ID)).toBe(1);
  await r.text();
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(sandboxHoldsOpen(ID)).toBe(0);
}, 30_000);
