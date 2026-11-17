// POST /v1/sandboxes/:id/snapshot — the user snapshot caps, at route level.
//
// The REAL handler runs over a stubbed DB. What is pinned:
//   - the count runs on the CAPTURE transaction, after the row lock, before
//     the host command is enqueued (so a refused POST queues nothing)
//   - at the per-sandbox cap: 409 {code: snapshot_limit, scope: 'sandbox', limit, used}
//   - at the per-org cap:     409 {code: snapshot_limit, scope: 'org', limit, used}
//   - under both: the capture is queued as before
//   - the env knobs move the caps; admins are exempt (like the rate limit)
//
// Run: cd apps/api && bun test src/api/sandboxes.snapshot-limit.test.ts

import { test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL } from 'drizzle-orm';

const jsonOf = async (r: { json(): Promise<unknown> }): Promise<any> => r.json();

const ORG = 'org_snapcap';
let seq = 0;
let ID = 'sbx_snapcap0';
let row: any = null;
let counts = { sandbox_used: 0, org_used: 0 };
let trace: string[] = [];
let enqueued: any[] = [];

const isCount = (q: any) => q instanceof SQL && q.queryChunks.some((c: any) => Array.isArray(c?.value) && c.value.join('').includes('snapshotKind'));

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
      if (isCount(q)) { trace.push(`count:${via}`); return [{ ...counts }]; }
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
  enqueueHostCommand: async (a: any, ex?: any) => { enqueued.push(a); trace.push(`enqueue:${ex ? 'tx' : 'db'}`); return `cmd_${enqueued.length}`; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ status: 'done', result: { sizeBytes: 1024, allocatedBytes: 512, tookMs: 5 } }),
}));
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

const snap = async (auth: any = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' }): Promise<Response> => {
  currentAuth = auth;
  return app.request(`/${ID}/snapshot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
};

const ENV_KEYS = ['PT_SNAPSHOTS_PER_SANDBOX_MAX', 'PT_SNAPSHOTS_PER_ORG_MAX'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  ID = `sbx_snapcap${++seq}`;                     // a fresh `snapshot:<id>` rate bucket per test
  trace = []; enqueued = [];
  counts = { sandbox_used: 0, org_used: 0 };
  row = { id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, metadata: {} };
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

test('under both caps the capture is counted under the lock, then queued, then answered', async () => {
  counts = { sandbox_used: 31, org_used: 255 };
  const r = await snap();
  expect(r.status, JSON.stringify(await jsonOf(r.clone()))).toBe(200);
  expect((await jsonOf(r)).sandbox_id).toBe(ID);
  expect(trace).toEqual(['lock:tx', 'count:tx', 'enqueue:tx']);
  expect(enqueued[0].payload.snapshotKind).toBe('user');
});

test('at 32 on the sandbox: 409 snapshot_limit scope=sandbox, and nothing is queued', async () => {
  counts = { sandbox_used: 32, org_used: 32 };
  const r = await snap();
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b).toMatchObject({ code: 'snapshot_limit', scope: 'sandbox', limit: 32, used: 32 });
  expect(typeof b.error).toBe('string');
  expect(enqueued).toEqual([]);
  expect(trace).toEqual(['lock:tx', 'count:tx']);
});

test('at 256 in the org: 409 snapshot_limit scope=org, and nothing is queued', async () => {
  counts = { sandbox_used: 2, org_used: 256 };
  const r = await snap();
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ code: 'snapshot_limit', scope: 'org', limit: 256, used: 256 });
  expect(enqueued).toEqual([]);
});

test('the env knobs move both caps', async () => {
  process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX = '100';
  process.env.PT_SNAPSHOTS_PER_ORG_MAX = '3';
  counts = { sandbox_used: 50, org_used: 2 };
  expect((await snap()).status).toBe(200);
  counts = { sandbox_used: 50, org_used: 3 };
  const r = await snap();
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ scope: 'org', limit: 3, used: 3 });
});

test('admins are exempt and are not counted', async () => {
  counts = { sandbox_used: 999, org_used: 999 };
  const r = await snap({ role: 'admin', orgId: 'org_admin', apiKeyId: null });
  expect(r.status).toBe(200);
  expect(trace).toEqual(['lock:tx', 'enqueue:tx']);
});

test('a sandbox that stopped meanwhile is still 409 sandbox_not_running, not a limit', async () => {
  counts = { sandbox_used: 99, org_used: 99 };
  const first = row;
  // loadSbx sees it running; the locked re-read sees it stopped.
  dbFake.transaction = async (cb: any) => { row = { ...first, state: 'stopped' }; try { return await cb(mkHandle('tx')); } finally { row = first; } };
  try {
    const r = await snap();
    expect(r.status).toBe(409);
    expect((await jsonOf(r)).code).toBe('sandbox_not_running');
  } finally { dbFake.transaction = async (cb: any) => cb(mkHandle('tx')); }
});
