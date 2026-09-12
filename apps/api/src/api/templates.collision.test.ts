// Regression guard for the per-org template-name collision incident (2026-07-08):
// a client rebuilding a content-addressed name it already owns (kortix-default-<hash>)
// got a hard 409 from /from-build, so comp failed the whole build. The fix makes the
// collision check org-scoped + IDEMPOTENT: an existing READY row under the same name
// is ADOPTED (200, existing:true, no rebuild enqueued), a BUILDING row is adopted as
// 202, and dead rows (deprecated/failed) are ignored so a fresh build can proceed.
//
// This test drives the real /from-build route with a DB mock whose name-collision
// query returns a controllable row, asserting the adopt response and that no host
// build is enqueued on adopt.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const enqueued: any[] = [];

// Controllable collision: the FIRST db.select().limit() in pickBuildHost is the
// name-collision query. We return `collisionRow` (or [] for none). The quota
// count comes from db.execute() → [{count:0}]. Host-pick also uses db.execute()
// → [{id,region,state}]; a single row satisfies both execute() call sites.
let collisionRow: any[] = [];
mock.module('../db/client', () => {
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve(collisionRow); },
  };
  const db = {
    execute: async () => [{ count: 0, id: 'host_test', region: 'fr-par', state: 'ready' }],
    select: () => selectChain,
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

const { templatesRoute } = await import('./templates');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

async function fromBuild(role: 'admin' | 'org', body: Record<string, unknown>) {
  currentAuth = { role, orgId: 'org_test', apiKeyId: 'key_test' };
  enqueued.length = 0;
  const res = await app.request('/from-build', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  return { res, json, enqueued: enqueued.length };
}

const BASE = { context_s3_key: 'build-contexts/x.tar.gz', dockerfile: 'Dockerfile', size_mb: 8192 };

test('from-build: existing READY name is ADOPTED (200 existing, no rebuild)', async () => {
  collisionRow = [{ id: 'tpl_existing', name: 'kortix-default-abc', state: 'ready', orgId: 'org_test' }];
  const { res, json, enqueued } = await fromBuild('org', { name: 'kortix-default-abc', ...BASE });
  expect(res.status).toBe(200);
  expect(json.existing).toBe(true);
  expect(json.id).toBe('tpl_existing');
  expect(json.state).toBe('ready');
  expect(enqueued).toBe(0);            // NEVER 409, NEVER a duplicate build
});

test('from-build: existing BUILDING name is adopted as 202 (in-flight, no dup build)', async () => {
  collisionRow = [{ id: 'tpl_inflight', name: 'kortix-default-abc', state: 'building', orgId: 'org_test' }];
  const { res, json, enqueued } = await fromBuild('org', { name: 'kortix-default-abc', ...BASE });
  expect(res.status).toBe(202);
  expect(json.existing).toBe(true);
  expect(json.id).toBe('tpl_inflight');
  expect(enqueued).toBe(0);
});

test('from-build: no collision → real build enqueued (202, not adopt)', async () => {
  collisionRow = [];
  const { res, json, enqueued } = await fromBuild('org', { name: 'kortix-tpl-fresh', ...BASE });
  expect(res.status).toBe(202);
  expect(json.existing).toBeUndefined();
  expect(enqueued).toBe(1);
});
