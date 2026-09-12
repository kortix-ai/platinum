// Regression guard for the per-org rootfs cap bypass (2026-06-11): /from-image
// and /from-spec used to enqueue the host build WITHOUT maxSizeMb, so a non-admin
// could declare a tiny size_mb (passing the CP-side cap check) against a large
// image that auto-grows ext4 past the cap on the host — the cap was never armed.
// These tests assert the enqueued host-command payload now carries maxSizeMb:
//   - non-admin → the per-org cap (ORG_MAX_SIZE_MB)
//   - admin     → 0 (unlimited; admins build the cluster-wide images)
// Mirrors the /from-build flow that already did this correctly.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

// Captured host-command enqueues — one entry per build dispatched.
const enqueued: any[] = [];

// Stub the DB so no Postgres connection is needed. A single result row doubles
// as both the quota-count row ({count}) and the host-pick row ({id,region}),
// satisfying every db.execute() call site in pickBuildHost + the handlers.
mock.module('../db/client', () => {
  const row = { count: 0, id: 'host_test', region: 'fr-par', state: 'ready' };
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve([]); },   // no name collision / no cache hit
  };
  const db = {
    execute: async () => [row],
    select: () => selectChain,
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

// Stub enqueueHostCommand to capture the payload instead of writing host_commands.
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

// Import the route AND the live cap resolver — asserting against what the resolver
// returns for this test's org (rather than a hardcoded number) keeps the test correct
// when the cap is retiered per-org and independent of test-file load order.
const { templatesRoute } = await import('./templates');
const { orgTemplateSizeCapMb } = await import('../config');
const ORG_CAP = orgTemplateSizeCapMb('org_test');

// Mount the route under a parent app that injects an auth context (normally set
// by upstream middleware). Hono propagates c.var into the mounted router.
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

async function dispatch(role: 'admin' | 'org', path: string, body: Record<string, unknown>) {
  currentAuth = { role, orgId: 'org_test', apiKeyId: 'key_test' };
  enqueued.length = 0;
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, payload: enqueued[0]?.payload };
}

test('from-image: non-admin enqueues maxSizeMb = per-org cap', async () => {
  const { res, payload } = await dispatch('org', '/from-image',
    { name: 'test-img', image: 'node:20', size_mb: 256 });
  expect(res.status).toBe(202);
  expect(payload.maxSizeMb).toBe(ORG_CAP);
  expect(payload.sizeMb).toBe(256);   // declared size still forwarded
});

test('from-image: admin enqueues maxSizeMb = 0 (unlimited)', async () => {
  const { res, payload } = await dispatch('admin', '/from-image',
    { name: 'test-img', image: 'node:20', size_mb: 256 });
  expect(res.status).toBe(202);
  expect(payload.maxSizeMb).toBe(0);
});

test('from-spec: non-admin enqueues maxSizeMb = per-org cap', async () => {
  const { res, payload } = await dispatch('org', '/from-spec',
    { name: 'test-spec', base_image: 'node:20', size_mb: 256 });
  expect(res.status).toBe(202);
  expect(payload.maxSizeMb).toBe(ORG_CAP);
});

test('from-spec: admin enqueues maxSizeMb = 0 (unlimited)', async () => {
  const { res, payload } = await dispatch('admin', '/from-spec',
    { name: 'test-spec', base_image: 'node:20', size_mb: 256 });
  expect(res.status).toBe(202);
  expect(payload.maxSizeMb).toBe(0);
});
