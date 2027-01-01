// Opt-in `Idempotency-Key` on POST /v1/sandboxes.
//
// Route-level: the REAL create handler runs over a stubbed DB whose selects are
// dispatched per TABLE (so the assertions don't depend on statement order
// between unrelated tables) and whose inserts are recorded. This is the
// in-process equivalent of curl-ing POST /v1/sandboxes with and without the
// header.
//
// HONEST SCOPE: the concurrent-duplicate cases are MOCK-proven, not live-proven.
// There is no fixture here that stands up org + template + host with real
// capacity, so "two racing creates" is simulated by seeding the in-transaction
// key lookup / raising the unique-index 23505 by hand. The Postgres property
// being leaned on (a second inserter blocks on an uncommitted unique tuple and
// then gets 23505) is not exercised by this file.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandboxes, templates, hosts, volumes, sandboxIdempotencyKeys } from '../db/schema';

// ── per-table select queues ─────────────────────────────────────────────────
type Q = Record<string, any[][]>;
let selects: Q = {};
let execQueue: any[][] = [];
let inserts: { table: string; values: any }[] = [];
let deletes: string[] = [];
let updates: { table: string; values: any }[] = [];
let insertThrow: ((table: string, values: any) => any) | null = null;
let execCalls = 0;

const tableName = (t: any) =>
  t === sandboxes ? 'sandboxes'
  : t === templates ? 'templates'
  : t === sandboxIdempotencyKeys ? 'idem'
  : t === hosts ? 'hosts'
  : t === volumes ? 'volumes' : 'other';

const take = (t: string) => (selects[t] ??= []).shift() ?? [];

function mkSelect() {
  let tbl = 'other';
  const chain: any = {
    from(t: any) { tbl = tableName(t); return chain; },
    where() { return chain; },
    orderBy() { return chain; },
    offset() { return chain; },
    limit() { return Promise.resolve(take(tbl)); },
    then(res: any, rej: any) { return Promise.resolve(take(tbl)).then(res, rej); },
    catch(rej: any) { return Promise.resolve(take(tbl)).catch(rej); },
  };
  return chain;
}

function mkInsert(t: any) {
  const name = tableName(t);
  return {
    values: async (v: any) => {
      if (insertThrow) { const e = insertThrow(name, v); if (e) throw e; }
      inserts.push({ table: name, values: v });
    },
    onConflictDoNothing: () => ({}),
  };
}

const txStub: any = {
  select: () => mkSelect(),
  insert: (t: any) => mkInsert(t),
  update: (t: any) => ({ set: (v: any) => { updates.push({ table: tableName(t), values: v }); return { where: async () => undefined }; } }),
  delete: (t: any) => ({ where: async () => { deletes.push(tableName(t)); } }),
  execute: async () => { execCalls++; return execQueue.shift() ?? []; },
};

mock.module('../db/client', () => ({
  db: {
    select: () => mkSelect(),
    insert: (t: any) => mkInsert(t),
    update: (t: any) => ({ set: (v: any) => { updates.push({ table: tableName(t), values: v }); return { where: async () => undefined }; } }),
    delete: (t: any) => ({ where: async () => { deletes.push(tableName(t)); } }),
    execute: async () => [],
    transaction: async (cb: any) => cb(txStub),
  },
  sql: {}, url: '',
}));

// ── collaborators stubbed out: none of them is what's under test ────────────
const actualSched = await import('../scheduler');
mock.module('../scheduler', () => ({
  ...actualSched,
  reserveCapacity: async () => true,
  schedule: async () => ({ hostId: 'host_1', vsockCid: 7 }),
  scheduleOnHost: async () => ({ hostId: 'host_1', vsockCid: 7 }),
}));

const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({ ...actualPolicy, enqueueHostCommand: async () => undefined, enqueueSpawnAndCommit: async (_a: any, _tx: any, dispatched: () => void) => { dispatched(); return 'cmd_idem'; } }));

mock.module('../billingGate', () => ({
  liveFlags: () => ({ enforced: false, allowlist: [] }),
  // creditGateBlockReason is what the spawn paths call now: it returns
  // 'org_deleted' | 'insufficient_credits' | null, so a soft-deleted org gets a
  // 410 rather than a misleading 402 about credits.
  creditGateBlockReason: async () => null,
  creditGateBlocked: async () => false,
  billingEnforcedFor: async () => false,
  orgIsPostpaid: async () => false,
}));

let emitCreateCalls = 0;
const actualBilling = await import('../billing');
mock.module('../billing', () => ({ ...actualBilling, emitCreate: async () => { emitCreateCalls++; } }));

mock.module('../webhookEmitter', () => ({ fireWebhook: async () => undefined }));

let auditActions: string[] = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string) => { auditActions.push(action); },
  // enqueueSpawnAndCommit above models dispatch, not the driver's terminal
  // send/Sync. Its stub never drains setCommitTail's replies. Model the audit
  // collaborator here too, retaining every route-level action/count assertion.
  // Real durability, fallback and replay/duplicate audit behavior are exercised
  // against PostgreSQL in createAuditTail.int.test.ts and db/commitTail.int.test.ts.
  deleteAuditTail: () => ({
    token: 'delete-audit-test', query: {} as any, finish: async () => {},
  }),
  createAuditTail: () => ({
    token: 'test-audit-tail', query: {},
    finish: async () => { auditActions.push('sandbox.create'); },
  }),
}));

let createEnabled = true;
const actualConfig = await import('../config');
// Capture the real implementation BEFORE mocking: mock.module live-patches the
// existing namespace object, so reading actualConfig.cfgBool afterwards would
// resolve to the mock and recurse forever.
const realCfgBool = actualConfig.cfgBool;
mock.module('../config', () => ({
  ...actualConfig,
  cfgBool: (k: string) => (k === actualConfig.K.SANDBOX_CREATE ? createEnabled : realCfgBool(k)),
}));

const { sandboxesRoute } = await import('./sandboxes');

const ORG = 'org_idem';
const TPL = 'tpl-idem-test';
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', sandboxesRoute);

const tplRow = {
  id: 'tpl_1', name: TPL, state: 'ready', orgId: ORG,
  kernelPath: '/k', rootfsPath: '/r', hostId: null, manifestS3Key: null,
  totalSizeBytes: null, region: null,
  defaultCpu: null, defaultRamMb: null, defaultDiskGb: null, lastUsedAt: null,
};
const liveSbx = (over: Record<string, unknown> = {}) => ({
  id: 'sbx_prev', name: null, state: 'provisioning', hostId: 'host_1', deletedAt: null, ...over,
});

// Seed the queues for ONE successful cold-boot create.
function seedCreate() {
  selects.templates = [[tplRow]];
  selects.hosts = [[{ region: 'fr-par' }]];
  execQueue = [[], [{ count: 0 }], [{ inflight: 0 }]];
}

async function create(opts: { key?: string; body?: any; query?: string; role?: 'admin' | 'org' } = {}) {
  currentAuth = { role: opts.role ?? 'org', orgId: ORG, apiKeyId: 'key_a', userId: 'usr_a' };
  const res = await app.request(`/${opts.query ?? ''}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(opts.key ? { 'idempotency-key': opts.key } : {}),
    },
    body: JSON.stringify(opts.body ?? { template: TPL }),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

// Deliberately low-entropy and repetitive. The obvious fixture ('idem-key-'
// plus an ascending digit run) trips gitleaks' generic-api-key rule at 4.03
// entropy, and a secret-scanner exception is a worse outcome than a duller
// fixture. Must still satisfy the 8-255 char rule the handler enforces.
const KEY = 'test-test-test-test';

// The request fingerprint is computed over the PARSED body (post-zod defaults +
// transform), so the only honest way to know it in a test is to let the handler
// compute it once: do a throwaway create and read the hash off the key insert.
let learnCounter = 0;
async function learnHash(body?: any, query?: string): Promise<string> {
  const savedInserts = inserts;
  inserts = [];
  seedCreate();
  selects.idem = [[]];
  await create({ key: `learn-key-${String(learnCounter++).padStart(8, '0')}`, body, query });
  const hash = inserts.find((i) => i.table === 'idem')!.values.requestHash;
  inserts = savedInserts;
  return hash;
}

beforeEach(() => {
  selects = {}; execQueue = []; inserts = []; deletes = []; updates = [];
  insertThrow = null; execCalls = 0; emitCreateCalls = 0; auditActions = [];
  createEnabled = true;
});

// 1 ── header absent: nothing new happens ───────────────────────────────────
test('no Idempotency-Key → normal create, zero idempotency statements', async () => {
  seedCreate();
  const { res, json } = await create();
  expect(res.status).toBe(201);
  expect(json.replayed).toBeUndefined();
  expect(inserts.some((i) => i.table === 'idem')).toBe(false);
  expect(selects.idem ?? []).toEqual([]);           // never queued, never read
  expect(updates.some((u) => u.table === 'idem')).toBe(false);
});

// 2 ── key + genuine create ─────────────────────────────────────────────────
test.each([undefined, 0, 120])('create persists backup interval %s before host dispatch', async interval => {
  seedCreate();
  const { res } = await create({ role: 'admin', body: { template: TPL, backup_interval_min: interval } });
  expect(res.status).toBe(201);
  expect(inserts.find(i => i.table === 'sandboxes')!.values.backupIntervalMin).toBe(interval ?? 60);
});

test.each([-1, 0.5, 43201, '0', null])('invalid backup interval %s is rejected before allocation', async interval => {
  seedCreate();
  const { res } = await create({ role: 'admin', body: { template: TPL, backup_interval_min: interval } });
  expect(res.status).toBe(400);
  expect(inserts).toEqual([]);
});

test('key + create → 201 and one key row written alongside the sandbox row', async () => {
  seedCreate();
  selects.idem = [[]];                               // pre-tx miss, in-tx miss (default [])
  const { res, json } = await create({ key: KEY });
  expect(res.status).toBe(201);
  const sbxInsert = inserts.find((i) => i.table === 'sandboxes');
  const idemInsert = inserts.find((i) => i.table === 'idem');
  expect(sbxInsert).toBeTruthy();
  expect(idemInsert).toBeTruthy();
  expect(idemInsert!.values.orgId).toBe(ORG);
  expect(idemInsert!.values.actorKey).toBe('key_a');
  expect(idemInsert!.values.key).toBe(KEY);
  expect(idemInsert!.values.sandboxId).toBe(json.id);
  expect(typeof idemInsert!.values.requestHash).toBe('string');
  expect(idemInsert!.values.requestHash.length).toBe(64);
  // Response fidelity write-back, minus the exposed array.
  expect(updates.some((u) => u.table === 'idem' && u.values.response?.id === json.id)).toBe(true);
  expect(updates.find((u) => u.table === 'idem')!.values.response.exposed).toBeUndefined();
});

// 3 ── sequential retry replays ─────────────────────────────────────────────
test('same key + identical body → 200 replay, no second VM, audited', async () => {
  // Learn the hash the handler computes by doing a real create first.
  seedCreate();
  selects.idem = [[]];
  const first = await create({ key: KEY });
  const hash = inserts.find((i) => i.table === 'idem')!.values.requestHash;

  inserts = []; updates = []; auditActions = []; emitCreateCalls = 0;
  seedCreate();
  selects.idem = [[{ sandboxId: 'sbx_prev', requestHash: hash, response: { id: 'sbx_prev', name: null, state: 'provisioning', host_id: 'host_1', via: 'cold-boot' } }]];
  selects.sandboxes = [[liveSbx()]];
  const { res, json } = await create({ key: KEY });
  expect(res.status).toBe(200);
  expect(json.id).toBe('sbx_prev');
  expect(json.replayed).toBe(true);
  expect(json.via).toBe('cold-boot');
  expect(json.exposed).toBeUndefined();
  expect(inserts.some((i) => i.table === 'sandboxes')).toBe(false);
  expect(emitCreateCalls).toBe(0);
  expect(auditActions).toContain('sandbox.create.replayed');
  expect(first.json.id).not.toBe(undefined);
});

// 4 ── same key, different request ──────────────────────────────────────────
test('same key + different body → 422; same body + different wait_for_state → 422', async () => {
  seedCreate();
  selects.idem = [[{ sandboxId: 'sbx_prev', requestHash: 'deadbeef', response: null }]];
  const a = await create({ key: KEY, body: { template: TPL, cpu: 2 } });
  expect(a.res.status).toBe(422);
  expect(a.json.code).toBe('idempotency_key_reused');
  expect(inserts.some((i) => i.table === 'sandboxes')).toBe(false);

  // Now prove the query string is inside the fingerprint: reuse the hash a
  // no-query create produces, then send the same body WITH ?wait_for_state.
  const hash = await learnHash();
  inserts = []; seedCreate();
  selects.idem = [[{ sandboxId: 'sbx_prev', requestHash: hash, response: null }]];
  const b = await create({ key: KEY, query: '?wait_for_state=running' });
  expect(b.res.status).toBe(422);
  expect(b.json.code).toBe('idempotency_key_reused');
});

// 5 ── concurrent duplicate, non-admin (the advisory-lock case) ─────────────
test('concurrent duplicate: in-tx key hit replays instead of 429ing on the cap', async () => {
  const hash = await learnHash();
  inserts = []; execCalls = 0;
  seedCreate();
  // Pre-tx lookup misses (the winner had not committed yet); the in-tx lookup,
  // taken right after pg_advisory_xact_lock, sees the winner's committed row.
  selects.idem = [[], [{ sandboxId: 'sbx_prev', requestHash: hash, response: null }]];
  // Without the in-tx lookup the handler would fall into these and 429.
  execQueue = [[], [{ count: 999999 }], [{ inflight: 999999 }]];
  selects.sandboxes = [[liveSbx()], [liveSbx()]];   // in-tx corpse check, then resolveReplay
  const { res, json } = await create({ key: KEY });
  expect(res.status).toBe(200);
  expect(json.replayed).toBe(true);
  expect(json.id).toBe('sbx_prev');
  expect(inserts.some((i) => i.table === 'sandboxes')).toBe(false);
  // Only the advisory lock executed: the cap / inflight counts were never run.
  expect(execCalls).toBe(1);
});

// 6 ── concurrent duplicate, admin (no advisory lock → unique-index backstop) ─
test('admin race: 23505 on sbx_idem_org_actor_key_uniq → 200 replay, not 500', async () => {
  seedCreate();
  selects.idem = [
    [],                                              // pre-tx miss
    [{ sandboxId: 'sbx_prev', requestHash: 'x', response: null }], // post-23505 re-select
  ];
  selects.sandboxes = [[liveSbx()]];                 // resolveReplay
  insertThrow = (t) => {
    if (t !== 'idem') return null;
    const e: any = new Error('duplicate key value violates unique constraint "sbx_idem_org_actor_key_uniq"');
    e.code = '23505'; e.constraint_name = 'sbx_idem_org_actor_key_uniq';
    return e;
  };
  const { res, json } = await create({ key: KEY, role: 'admin' });
  expect(res.status).toBe(200);
  expect(json.id).toBe('sbx_prev');
  expect(json.replayed).toBe(true);
});

test('a 23505 naming an org_name constraint still yields the 409 name_taken path', async () => {
  seedCreate();
  selects.idem = [[]];
  selects.sandboxes = [[]];                          // name pre-check clear
  insertThrow = (t) => {
    if (t !== 'sandboxes') return null;
    const e: any = new Error('duplicate key value violates unique constraint "sandboxes_org_name_uniq"');
    e.code = '23505'; e.constraint_name = 'sandboxes_org_name_uniq';
    return e;
  };
  const { res, json } = await create({ key: KEY, role: 'admin', body: { template: TPL, name: 'dupe' } });
  expect(res.status).toBe(409);
  expect(json.code).toBe('name_taken');
});

// 7 ── corpse keys are never returned ───────────────────────────────────────
test('key pointing at a deleted sandbox → key dropped, genuine create proceeds', async () => {
  const hash = await learnHash();
  inserts = []; deletes = []; seedCreate();
  selects.idem = [
    [{ sandboxId: 'sbx_dead', requestHash: hash, response: null }],   // pre-tx hit
    [{ sandboxId: 'sbx_dead', requestHash: hash, response: null }],   // in-tx hit
  ];
  selects.sandboxes = [
    [{ ...liveSbx({ id: 'sbx_dead' }), deletedAt: new Date().toISOString() }],  // pre-tx corpse
    [{ id: 'sbx_dead', state: 'failed-start', deletedAt: null }],               // in-tx corpse
  ];
  const { res, json } = await create({ key: KEY });
  expect(res.status).toBe(201);
  expect(json.id).not.toBe('sbx_dead');
  expect(json.replayed).toBeUndefined();
  expect(deletes).toContain('idem');                 // corpse key dropped under the lock
  expect(inserts.some((i) => i.table === 'idem')).toBe(true);
});

// 8 ── a failed create must not poison the key ──────────────────────────────
// (No standalone sandbox-count cap anymore — the create burst guard is inflight;
//  a 429 from it must still leave the idempotency key unwritten.)
test('inflight_exceeded → 429 and NO key row written', async () => {
  seedCreate();
  selects.idem = [[], []];
  execQueue = [[], [{ inflight: 999999 }]];   // lock, then inflight over the cap
  const { res } = await create({ key: KEY });
  expect(res.status).toBe(429);
  expect(inserts.some((i) => i.table === 'idem')).toBe(false);
  expect(inserts.some((i) => i.table === 'sandboxes')).toBe(false);
});

// 9 ── kill-switch interaction ──────────────────────────────────────────────
test('creation disabled: no header → 503; header with a live key row → 200 replay', async () => {
  createEnabled = false;
  seedCreate();
  const off = await create();
  expect(off.res.status).toBe(503);
  expect(off.json.code).toBe('creation_disabled');

  // A key that misses is still a genuine create → still 503.
  seedCreate(); selects.idem = [[]];
  const miss = await create({ key: KEY });
  expect(miss.res.status).toBe(503);

  // A replay gets its sandbox back even while creation is paused.
  createEnabled = true;
  const hash = await learnHash();
  createEnabled = false;
  seedCreate();
  selects.idem = [[{ sandboxId: 'sbx_prev', requestHash: hash, response: null }]];
  selects.sandboxes = [[liveSbx()]];
  const replay = await create({ key: KEY });
  expect(replay.res.status).toBe(200);
  expect(replay.json.replayed).toBe(true);
});

// key hygiene
test('a too-short key is rejected before any DB work', async () => {
  seedCreate();
  const { res, json } = await create({ key: 'abc' });
  expect(res.status).toBe(400);
  expect(json.code).toBe('idempotency_key_invalid');
  expect(inserts.length).toBe(0);
});

// 10 ── migration + schema guards ───────────────────────────────────────────
const MIGRATION = readFileSync(join(import.meta.dir, '../../drizzle/migrations/0021_sandbox_idempotency_keys.sql'), 'utf8');
const SCHEMA = readFileSync(join(import.meta.dir, '../db/schema.ts'), 'utf8');

test('migration creates the table and both indexes, idempotently', () => {
  expect(/CREATE TABLE IF NOT EXISTS "sandbox_idempotency_keys"/.test(MIGRATION)).toBe(true);
  expect(/CREATE UNIQUE INDEX IF NOT EXISTS "sbx_idem_org_actor_key_uniq"/.test(MIGRATION)).toBe(true);
  expect(/CREATE INDEX IF NOT EXISTS "sbx_idem_created_at_idx"/.test(MIGRATION)).toBe(true);
});

test('the unique index name cannot shadow the org_name or vsock 23505 branches', () => {
  const idx = 'sbx_idem_org_actor_key_uniq';
  expect(idx.includes('org_name')).toBe(false);
  expect(idx.includes('vsock')).toBe(false);
  // No index NAME in the migration may contain either substring (the comment
  // block mentions them on purpose, so match the DDL lines only).
  const ddl = MIGRATION.split('\n').filter((l) => /CREATE (UNIQUE )?INDEX/.test(l));
  expect(ddl.length).toBe(2);
  expect(ddl.some((l) => l.includes('org_name') || l.includes('vsock'))).toBe(false);
  expect(SCHEMA.includes("uniqueIndex('sbx_idem_org_actor_key_uniq')")).toBe(true);
});
