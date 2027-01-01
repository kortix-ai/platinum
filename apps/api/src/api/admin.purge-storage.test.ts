// Tests for POST /internal/admin/orgs/:orgId/purge-storage — the efficient
// per-org storage-reclaim admin op.
//
// Covers the invariants the destructive path depends on:
//   - admin-only (403 for org role).
//   - unknown org → 404; the warm-pool org is refused.
//   - dryRun (the default) returns the PLAN and mutates NOTHING (no UPDATE, no
//     host command enqueued).
//   - the plan excludes running sandboxes unless includeRunning, and excludes
//     keepTemplateIds.
//   - keeper guard: a template with a SURVIVING live sandbox ref is kept, never
//     purged (so a booted VM's rootfs isn't yanked).
//   - only-ready-template guard: refuses (409) to purge the org's sole ready
//     template unless keepTemplateIds names a keeper.
//   - real run (dryRun:false) enqueues template.evict + sandbox.delete + cas.gc.
//
// Follows the DB-stub pattern in admin.invites.test.ts: db.execute(sql...) shifts
// one entry off executeQueue per call, in the order the handler issues them.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

let executeQueue: any[][] = [];
let enqueued: Array<{ hostId: string; op: string; payload: any }> = [];

mock.module('../db/client', () => ({
  db: {
    execute: async (_sql: any) => executeQueue.shift() ?? [],
    select: () => ({ from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } }),
    insert: () => ({ values: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
  sql: {},
  url: '',
}));

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (a: any) => { enqueued.push({ hostId: a.hostId, op: a.op, payload: a.payload }); return 'cmd_x'; },
  // hosts.ts -> migration.ts statically imports stageCloneBudgetS; this mock
  // replaces the whole module, so the name must exist or the import fails to
  // link with "Export named 'stageCloneBudgetS' not found in module".
  stageCloneBudgetS: () => 0,
}));

mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  auditRaw: async () => undefined,
  ctxActor: () => ({ actorUserId: null, actorType: 'admin_token', source: null, ip: '127.0.0.1', apiKeyId: null }),
  audit:     async () => undefined,
}));

// drizzle-orm helpers used at import time — no-ops; the stubbed db ignores them.
//
// This list must cover every helper named by anything `./admin` pulls in
// transitively, not just what this file uses. A partial stub does not fall back
// to the real module: an import of a name that is missing here is a hard
// `SyntaxError: Export named 'x' not found`, and the whole file fails to load
// with zero tests run. Adding an import to a module in admin's dependency graph
// (scheduler.ts reaching for `isNull` is what last broke it) means adding the
// name here too.
mock.module('drizzle-orm', () => ({
  notInArray: () => ({}),
  isNotNull: () => ({}),
  sql: Object.assign((strings: TemplateStringsArray, ..._v: any[]) => strings.join(''), { raw: (s: string) => s, join: () => '' }),
  eq: () => ({}), asc: () => ({}), and: () => ({}), gt: () => ({}), lt: () => ({}), ne: () => ({}), or: () => ({}), inArray: () => ({}), isNull: () => ({}),
  desc: () => ({}),
  // billingFinalize reaches db/pipeline through adminRoute's import graph.
  is: () => false,
  SQL: class {},
  fillPlaceholders: (params: unknown[]) => params,
}));

const { adminRoute } = await import('./admin');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', adminRoute);

const ADMIN_AUTH = { userId: 'usr_admin', orgId: 'org_admin', role: 'admin', apiKeyId: null };
const ORG_AUTH   = { userId: 'usr_user',  orgId: 'org_1',     role: 'org',   apiKeyId: null };

beforeEach(() => { executeQueue = []; enqueued = []; currentAuth = null; });

const post = (orgId: string, body: any) =>
  app.request(`/orgs/${orgId}/purge-storage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

// ── auth ─────────────────────────────────────────────────────────────────────
test('purge-storage — org-role caller is refused (admin only)', async () => {
  currentAuth = ORG_AUTH;
  const res = await post('org_1', {});
  expect(res.status).toBe(403);
  expect((await res.json() as any).error).toBe('admin only');
});

// ── org resolution ─────────────────────────────────────────────────────────────
test('purge-storage — unknown org returns 404', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [[]];   // org lookup → none
  const res = await post('org_missing', {});
  expect(res.status).toBe(404);
});

test('purge-storage — refuses the internal warm-pool org', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [[{ id: 'org_pool_warm_internal', name: 'warm' }]];
  const res = await post('org_pool_warm_internal', {});
  expect(res.status).toBe(400);
  expect((await res.json() as any).error).toContain('warm-pool');
});

// ── dry run (default) ──────────────────────────────────────────────────────────
test('purge-storage — dryRun default returns a PLAN and mutates nothing', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],                               // 1 org
    [                                                                    // 2 templates
      { id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/x', total_size_bytes: 2_000_000_000, surviving_refs: 0 },
      { id: 'tpl_b', name: 'base',  org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/y', total_size_bytes: 1_000_000_000, surviving_refs: 0 },
    ],
    [                                                                    // 3 sandboxes (non-running)
      { id: 'sbx_1', host_id: 'h1', state: 'stopped',  disk_gb: 2, snap_rootfs_size: 0, snap_mem_size: 0 },
      { id: 'sbx_2', host_id: 'h2', state: 'archived', disk_gb: 5, snap_rootfs_size: 0, snap_mem_size: 0 },
    ],
    [{ id: 'h1' }, { id: 'h2' }],                                        // 4 ready hosts
  ];
  // Two ready templates → the only-ready guard does NOT trip (>1 remains a
  // meaningful choice; both purgeable but keep.size==0 && purgeReady==readyTotal
  // WOULD trip — so name a keeper is required only for the all-ready case).
  // Here we keep tpl_b so the guard is satisfied and we exercise the plan shape.
  const res = await post('org_1', { keepTemplateIds: ['tpl_b'] });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.dry_run).toBe(true);
  expect(j.templates.purge_count).toBe(1);              // tpl_b kept
  expect(j.templates.purge[0].id).toBe('tpl_a');
  expect(j.sandboxes.purge_count).toBe(2);
  expect(j.estimated_bytes.templates).toBe(2_000_000_000);
  // sandbox bytes = (2+5) GiB
  expect(j.estimated_bytes.sandboxes).toBe(7 * 1024 * 1024 * 1024);
  expect(j.per_host.h1.templates).toBe(1);
  expect(j.per_host.h1.sandboxes).toBe(1);
  expect(j.per_host.h2.sandboxes).toBe(1);
  // NOTHING mutated on a dry run.
  expect(enqueued.length).toBe(0);
});

test('purge-storage — running sandboxes excluded unless includeRunning', async () => {
  currentAuth = ADMIN_AUTH;
  // With includeRunning=false the SQL itself filters running out; the stub just
  // returns the already-filtered rows. Assert the plan reflects the input rows.
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],
    [{ id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/x', total_size_bytes: 0, surviving_refs: 0 },
     { id: 'tpl_b', name: 'base',  org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/y', total_size_bytes: 0, surviving_refs: 0 }],
    [{ id: 'sbx_1', host_id: 'h1', state: 'stopped', disk_gb: 1, snap_rootfs_size: 0, snap_mem_size: 0 }],
    [{ id: 'h1' }],
  ];
  const res = await post('org_1', { keepTemplateIds: ['tpl_b'], includeRunning: false });
  const j = await res.json() as any;
  expect(j.include_running).toBe(false);
  expect(j.sandboxes.purge_count).toBe(1);
});

// ── guards ─────────────────────────────────────────────────────────────────────
test('purge-storage — template with a surviving live sandbox ref is kept, not purged', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],
    [
      { id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/x', total_size_bytes: 0, surviving_refs: 3 }, // live refs → keep
      { id: 'tpl_b', name: 'base',  org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/y', total_size_bytes: 0, surviving_refs: 0 },
    ],
    [], // sandboxes
    [{ id: 'h1' }],
  ];
  const res = await post('org_1', {});
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.templates.purge_count).toBe(1);                 // only tpl_b
  expect(j.templates.purge[0].id).toBe('tpl_b');
  expect(j.templates.kept_for_live_refs[0].id).toBe('tpl_a');
  expect(j.templates.kept_for_live_refs[0].surviving_refs).toBe(3);
});

test('purge-storage — refuses to purge the org ONLY ready template without a keeper', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],
    [{ id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/x', total_size_bytes: 0, surviving_refs: 0 }],
    // guard trips BEFORE the sandbox/host queries run
  ];
  const res = await post('org_1', {});
  expect(res.status).toBe(409);
  const j = await res.json() as any;
  expect(j.code).toBe('would_purge_all_ready_templates');
  expect(j.ready_templates[0].id).toBe('tpl_a');
  // no host command should have been enqueued
  expect(enqueued.length).toBe(0);
});

test('purge-storage — naming a keeper satisfies the only-ready guard', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],
    [{ id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none', rootfs_path: '/x', total_size_bytes: 0, surviving_refs: 0 }],
    [], // sandboxes
    [{ id: 'h1' }],
  ];
  const res = await post('org_1', { keepTemplateIds: ['tpl_a'] });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.templates.purge_count).toBe(0);   // the only ready template is kept
});

// ── real run ────────────────────────────────────────────────────────────────────
test('purge-storage — real run: stateful template evict + snapshot drop + cas.gc fan-out', async () => {
  currentAuth = ADMIN_AUTH;
  executeQueue = [
    [{ id: 'org_1', name: 'Kortix Dev' }],
    [
      { id: 'tpl_a', name: 'agent', org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'stateful', rootfs_path: '/x', total_size_bytes: 2e9, surviving_refs: 0 },
      { id: 'tpl_b', name: 'base',  org_id: 'org_1', host_id: 'h1', state: 'ready', capture: 'none',     rootfs_path: '/y', total_size_bytes: 1e9, surviving_refs: 0 },
    ],
    [{ id: 'sbx_1', host_id: 'h1', state: 'stopped', disk_gb: 2, snap_rootfs_size: 0, snap_mem_size: 0 }],
    [{ id: 'h1' }, { id: 'h2' }],
    [], [], [],   // UPDATE tpl_a, UPDATE tpl_b, UPDATE sbx_1
  ];
  // Keep tpl_b so the only-ready guard is satisfied; tpl_a (stateful) is purged.
  const res = await post('org_1', { keepTemplateIds: ['tpl_b'], dryRun: false });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.dry_run).toBe(false);
  expect(j.executed.templates_deprecated).toBe(1);
  expect(j.executed.sandboxes_deleted).toBe(1);

  // template.evict for tpl_a on its pinned host h1.
  const evicts = enqueued.filter(e => e.op === 'template.evict');
  expect(evicts.length).toBe(1);
  expect(evicts[0].hostId).toBe('h1');
  expect(evicts[0].payload.name).toBe('org_1__agent');   // org-scoped dir name

  // stateful → drop_snapshot on EVERY ready host.
  const drops = enqueued.filter(e => e.op === 'template.drop_snapshot');
  expect(drops.map(d => d.hostId).sort()).toEqual(['h1', 'h2']);
  expect(drops[0].payload.name).toBe('stateful-tpl_a');

  // sandbox.delete for sbx_1 on h1.
  const dels = enqueued.filter(e => e.op === 'sandbox.delete');
  expect(dels.length).toBe(1);
  expect(dels[0].payload.sandboxId).toBe('sbx_1');

  // cas.gc trailing on the touched host (h1).
  const gc = enqueued.filter(e => e.op === 'cas.gc');
  expect(gc.map(g => g.hostId)).toContain('h1');
});
