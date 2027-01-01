// Differential regression test for the vsock-cid collision (R4).
//
// Drives the REAL clone handler over a stubbed DB whose sandbox INSERT raises a
// 23505 on sandboxes_host_vsock_cid_uniq the FIRST time — simulating a
// concurrent same-host placement that grabbed the cid in the probe→insert gap.
// The clone path had NO 23505 catch before the fix, so the same test bisects the
// two checkouts:
//   • OLD code (pre-fix): the 23505 propagates → HTTP 500   (the bug)
//   • NEW code (fixed):   writeWithVsockCid re-rolls the cid → retry insert
//                         succeeds → HTTP 201                 (the fix)
//
// It is route-level (the in-process equivalent of curl-ing POST /:id/clone) but,
// unlike real curl, it can DETERMINISTICALLY force the 1-in-a-million race.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

// ── DB stub: the cid-bearing sandbox INSERT collides once, everything else ok ──
let sbxInsertAttempts = 0;
let lastSbxValues: any = null;
let selectQueue: any[][] = [];
// A drizzle select is THENABLE at every stage, not only after .limit(): the
// clone path reads the sandbox's secret bindings with a .where()-terminated
// query, and a stub that only resolves on .limit() hands that `await` the
// builder object itself — which then fails on `.map is not a function` and
// surfaces as the very 500 this test exists to catch, from an unrelated cause.
// Modelling `then` keeps the stub honest about which shape the real client has.
const selectChain: any = {
  from() { return this; }, innerJoin() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(onFulfilled: any, onRejected: any) {
    return Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected);
  },
};
const dbStub: any = {
    select: () => selectChain,
    execute: async () => [],                      // allocVsockCid probe → cid looks free
    insert: () => ({
      values: async (v: any) => {
        // Only the sandbox row carries a top-level vsockCid; host_commands and
        // audit rows do not — so this fires on exactly the cid-bearing insert.
        if (v && 'vsockCid' in v) {
          sbxInsertAttempts++;
          lastSbxValues = v;
          if (sbxInsertAttempts === 1) {
            // postgres-js raises an Error instance with .code/.constraint_name;
            // the server's onError turns any uncaught Error into a 500.
            const e: any = new Error('duplicate key value violates unique constraint "sandboxes_host_vsock_cid_uniq"');
            e.code = '23505';
            e.constraint_name = 'sandboxes_host_vsock_cid_uniq';
            throw e;
          }
        }
        return undefined;
      },
      onConflictDoNothing: () => ({}),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
};
dbStub.transaction = async (cb: any) => cb(dbStub);
mock.module('../db/client', () => ({
  db: dbStub,
  sql: {}, url: '',
}));

// Capacity reservation is not what we're testing — stub it true so it never
// touches the DB. allocVsockCid / writeWithVsockCid stay REAL.
const actualSched = await import('../scheduler');
mock.module('../scheduler', () => ({ ...actualSched, reserveCapacity: async () => true }));

const { sandboxesRoute } = await import('./sandboxes');

// Heads-up for future edits: clone is now admitted through the same per-ORG
// spawn bucket as create (limits.spawn_org_*, default burst 100). A test that
// loops many clones against this single stubbed org will start getting 429s
// once it passes that burst.

const ORG = 'org_clone';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
// Mirror server.ts: an uncaught error becomes a generic 500 — exactly the bug.
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'bad', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', sandboxesRoute);

test('clone survives a vsock-cid collision: re-rolls and does NOT 500', async () => {
  sbxInsertAttempts = 0;
  // loadSbx → [sbx]; snapshot ownership check → [{id}]; templates → [tpl]
  selectQueue = [
    // The runtime capability gate (src/runtimeGate.ts) loads the sandbox before
    // the route does, to learn its runtime — /clone and /fork are gated because
    // forking a CELL would produce two celld nodes owning one cell. Same row,
    // and the loader caches it, so the route's own read is free; this queue is
    // sequenced, so it needs the entry.
    [{ id: 'sbx_src', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', cpu: 1, ramMb: 512, diskGb: 2, state: 'running', deletedAt: null }],
    [{ id: 'sbx_src', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', cpu: 1, ramMb: 512, diskGb: 2, state: 'running', deletedAt: null }],
    [{ id: 'snap_1' }],
    [{ id: 'tpl_1', kernelPath: '/k', rootfsPath: '/r' }],
  ];
  const res = await app.request('/sbx_src/clone', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshot_id: 'snap_1' }),
  });
  // Logged on BOTH checkouts so the bisection is visible regardless of pass/fail.
  console.log(`[clone-collision] HTTP status = ${res.status}  (sandbox insert attempts = ${sbxInsertAttempts})`);
  expect(res.status).not.toBe(500);  // OLD code returns 500 here — the bug
  expect(res.status).toBe(201);      // NEW code re-rolls → success
});

test('the clone row records its region: the source host\'s, the source row as fallback', async () => {
  // A clone row with region NULL serialized as region: null with the home apex
  // as api_url, and the home control plane answered GET/DELETE on a us-east
  // clone with 503 region_unavailable (prod, 2026-10-04).
  sbxInsertAttempts = 0; lastSbxValues = null;
  const src = { id: 'sbx_src', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', region: 'us-east', cpu: 1, ramMb: 512, diskGb: 2, state: 'running', deletedAt: null };
  selectQueue = [[src], [src], [{ id: 'snap_1' }], [{ id: 'tpl_1', kernelPath: '/k', rootfsPath: '/r' }]];
  const res = await app.request('/sbx_src/clone', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshot_id: 'snap_1' }),
  });
  expect(res.status).toBe(201);
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const q = new PgDialect().sqlToQuery(lastSbxValues.region);
  expect(q.sql).toContain('SELECT region FROM hosts WHERE id = $1');
  expect(q.params).toEqual(['host_1', 'us-east']);
});

test('every sandbox row insert names its region', () => {
  // Create, clone, fork and the memory fork are the only inserts; the fork paths
  // are not driven here (they wait on the host), so pin all four at the source.
  const { readFileSync } = require('fs') as typeof import('fs');
  const { join } = require('path') as typeof import('path');
  const src = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
  const inserts = [...src.matchAll(/insert\(sandboxes\)\.values\(\{([\s\S]*?)\n\s*\}\)/g)].map((m) => m[1]);
  // Clone and fork build their row once (cloneRow / forkRow) for both of their
  // insert transactions (the ordinary one and copyInsertPipelined).
  const builders = [...src.matchAll(/const (cloneRow|forkRow) = \(cid: number\) => \(\{([\s\S]*?)\n\s*\}\);/g)].map((m) => m[2]);
  expect(inserts.length).toBe(2);
  expect(builders.length).toBe(2);
  for (const body of [...inserts, ...builders]) expect(body).toMatch(/\bregion: /);
  // Every other insert takes one of those builders' rows.
  const all = (src.match(/insert\(sandboxes\)\.values\(/g) ?? []).length;
  const viaBuilder = (src.match(/insert\(sandboxes\)\.values\((cloneRow\(cid\)|forkRow\(cid\)|values as typeof sandboxes\.\$inferInsert)\)/g) ?? []).length;
  expect(all).toBe(inserts.length + viaBuilder);
  expect(viaBuilder).toBe(3);
  // `src`: the source as the copy counts it (diskCopyRam).
  expect(src).toContain('copyInsertPipelined(src, cloneRow, clonePayload)');
  expect(src).toContain('copyInsertPipelined(src, forkRow, forkPayload)');
});

