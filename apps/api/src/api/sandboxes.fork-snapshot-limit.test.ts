// POST /v1/sandboxes/:id/fork — the snapshot a fork takes is rated and capped.
//
// A fork enqueues sandbox.snapshot with no snapshotKind (kind NULL), which the
// user snapshot cap (kind = 'user') never counted, and the per-sandbox
// `snapshot:<id>` rate bucket existed only on POST /:id/snapshot. A fork loop
// was bounded by nothing but the org's spawn budget.
//
// The REAL handler runs over a stubbed DB. What is pinned:
//   - the fork draws on the same `snapshot:<id>` bucket as POST /snapshot
//   - the all-kinds count runs on the CAPTURE transaction, after the row lock,
//     before the snapshot command is enqueued (a refused fork queues nothing)
//   - at 64 on the sandbox / 2048 in the org: 409 snapshot_limit
//   - today's prod maxima (32 per sandbox, 736 per org) are still admitted
//   - admins are exempt, as on POST /snapshot
//
// All but the admin case fail on the code before the fix: the fork had no
// count and no bucket, so it always reached the enqueue.
//
// Run: cd apps/api && bun test src/api/sandboxes.fork-snapshot-limit.test.ts

import { test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL } from 'drizzle-orm';

const jsonOf = async (r: { json(): Promise<unknown> }): Promise<any> => r.json();

const ORG = 'org_forkcap';
let seq = 0;
let ID = 'sbx_forkcap0';
let row: any = null;
let counts = { sandbox_used: 0, org_used: 0 };
let trace: string[] = [];
let enqueued: any[] = [];

const textOf = (q: any): string => q instanceof SQL
  ? q.queryChunks.map((c: any) => Array.isArray(c?.value) ? c.value.join('') : '').join('') : '';
// The all-kinds count: snapshots and queued captures, no kind filter.
const isAllCount = (q: any) => { const t = textOf(q); return t.includes('FROM snapshots') && t.includes("op = 'sandbox.snapshot'") && !t.includes('snapshotKind'); };
const isUserCount = (q: any) => textOf(q).includes('snapshotKind');

function mkHandle(via: string): any {
  return {
    select: () => {
      const chain: any = {
        from: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain,
        for: () => { trace.push(`lock:${via}`); return Promise.resolve(row ? [row] : []); },
        then: (res: any, rej: any) => Promise.resolve(row ? [row] : []).then(res, rej),
      };
      return chain;
    },
    insert: () => ({ values: () => { const p: any = Promise.resolve(undefined); p.onConflictDoNothing = () => Promise.resolve(undefined); return p; } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
    execute: async (q: any) => {
      if (isAllCount(q)) { trace.push(`count:${via}`); return [{ ...counts }]; }
      if (isUserCount(q)) { trace.push(`usercount:${via}`); return [{ sandbox_used: 0, org_used: 0 }]; }
      return [];
    },
  };
}
const dbFake: any = mkHandle('db');
dbFake.transaction = async (cb: any) => cb(mkHandle('tx'));
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (a: any, ex?: any) => { enqueued.push(a); trace.push(`enqueue:${a.op}:${ex ? 'tx' : 'db'}`); return `cmd_${enqueued.length}`; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ status: 'done', result: { sizeBytes: 1024, allocatedBytes: 512, tookMs: 5 } }),
}));
// The fork stops after its snapshot with a clean 503 capacity: what follows
// (the child insert) is not what this file tests.
const actualSched = await import('../scheduler');
mock.module('../scheduler', () => ({ ...actualSched, reserveCapacity: async () => false }));
const actualGate = await import('../billingGate');
mock.module('../billingGate', () => ({ ...actualGate, creditGateBlockReason: async () => null }));
const actualRoot = await import('../vol/rootVolume');
// #3264: POST /snapshot (and the fork routes) refuse a sandbox holding a live exclusive mount. This fake's
// select() answers every query with the sandbox row, which liveExclusiveMount read as such a mount (409
// before the limit was ever reached). The sandboxes here mount nothing exclusively.
mock.module('../vol/rootVolume', () => ({ ...actualRoot, isRootSandbox: async () => false, liveExclusiveMount: async () => null }));
const actualAudit = await import('../audit');
mock.module('../audit', () => ({ ...actualAudit, audit: async () => {} }));

const { sandboxesRoute } = await import('./sandboxes');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const ORG_AUTH = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
const call = async (path: 'fork' | 'snapshot', auth: any = ORG_AUTH): Promise<Response> => {
  currentAuth = auth;
  return app.request(`/${ID}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
};

const ENV_KEYS = ['PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX', 'PT_ALL_SNAPSHOTS_PER_ORG_MAX', 'PT_SPAWN_BURST'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  ID = `sbx_forkcap${++seq}`;                     // a fresh `snapshot:<id>` rate bucket per test
  trace = []; enqueued = [];
  counts = { sandbox_used: 0, org_used: 0 };
  row = { id: ID, orgId: ORG, templateId: 'tpl_1', state: 'running', hostId: 'host_1', cpu: 1, ramMb: 512, diskGb: 2, deletedAt: null, metadata: {} };
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.PT_SPAWN_BURST = '100000';          // the per-IP spawn bucket is not under test
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const snapshotEnqueues = () => enqueued.filter((e) => e.op === 'sandbox.snapshot');

test("today's prod maxima are admitted: counted under the lock, then queued", async () => {
  counts = { sandbox_used: 32, org_used: 736 };
  const r = await call('fork');
  expect(r.status, JSON.stringify(await jsonOf(r.clone()))).toBe(503);   // past the snapshot: reserveCapacity says no
  expect(trace.slice(0, 3)).toEqual(['lock:tx', 'count:tx', 'enqueue:sandbox.snapshot:tx']);
  expect(snapshotEnqueues()).toHaveLength(1);
});

test('at 64 snapshots of any kind on the sandbox: 409 snapshot_limit scope=sandbox, nothing queued', async () => {
  counts = { sandbox_used: 64, org_used: 64 };
  const r = await call('fork');
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ code: 'snapshot_limit', scope: 'sandbox', limit: 64, used: 64 });
  expect(snapshotEnqueues()).toEqual([]);
  expect(trace).toEqual(['lock:tx', 'count:tx']);
});

test('at 2048 in the org: 409 snapshot_limit scope=org, nothing queued', async () => {
  counts = { sandbox_used: 3, org_used: 2048 };
  const r = await call('fork');
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ code: 'snapshot_limit', scope: 'org', limit: 2048, used: 2048 });
  expect(snapshotEnqueues()).toEqual([]);
});

test('the env knobs move both caps', async () => {
  process.env.PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX = '4';
  process.env.PT_ALL_SNAPSHOTS_PER_ORG_MAX = '5000';
  counts = { sandbox_used: 4, org_used: 0 };
  const r = await call('fork');
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ scope: 'sandbox', limit: 4, used: 4 });
  counts = { sandbox_used: 0, org_used: 4000 };
  expect((await call('fork')).status).toBe(503);
});

test('a sixth fork in a burst is refused 429 by the snapshot bucket, before any snapshot is queued', async () => {
  for (let i = 0; i < 5; i++) expect((await call('fork')).status).toBe(503);
  expect(snapshotEnqueues()).toHaveLength(5);
  const r = await call('fork');
  expect(r.status).toBe(429);
  expect((await jsonOf(r)).code).toBe('rate_limited');
  expect(snapshotEnqueues()).toHaveLength(5);
});

test('forks and POST /snapshot share one bucket per sandbox', async () => {
  for (let i = 0; i < 5; i++) expect((await call('snapshot')).status).toBe(200);
  const r = await call('fork');
  expect(r.status).toBe(429);
  expect((await jsonOf(r)).code).toBe('rate_limited');
});

test('admins are exempt from the bucket and the cap, and are not counted', async () => {
  counts = { sandbox_used: 999, org_used: 99_999 };
  const admin = { role: 'admin', orgId: 'org_admin', apiKeyId: null };
  for (let i = 0; i < 7; i++) expect((await call('fork', admin)).status).toBe(503);
  expect(trace.filter((t) => t === 'count:tx')).toEqual([]);
  expect(snapshotEnqueues()).toHaveLength(7);
});
