// POST /v1/sandboxes/:id/expose — a re-expose that changes nothing writes nothing.
//
// Prod 2026-10-16: 12,270 exposes an hour on 260 sandboxes, the same port every
// ~5 s (median gap per sandbox), p50 106 ms each. Every one took a row lock,
// wrote identical values back with an UPDATE, and waited on an audit insert: ~24k
// database writes an hour that changed nothing, on a database reading at ~17 ms
// per random block. exposePorts now answers an HTTP port already exposed with the
// same shape from a plain read; anything that does change still takes the locked
// path.
//
// "Wrote nothing" is measured with the row's xmin: any UPDATE, even one writing
// identical values, gives the tuple a new xmin.
//
// Nor an audit row. Prod 2026-11-02: those no-ops were 84% of all audit rows
// (16,749 of ~20k in 20 min), and per-org retention cut the busiest org's audit
// log to its last hour. A real grant (first expose, public flip) is still
// recorded; the skip leaves no unaudited_mutation in its place (#1712).
//
// Real Postgres, real route. Run: bun test src/expose.unchanged.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { operationMetrics, operationStageSeconds, syncReliabilityMetrics } from './reliabilityMetrics';
import { requestScope } from './db/backgroundStatements';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

const { sandboxesRoute } = await import('./api/sandboxes');
const { auditSafetyNet, flushAudit } = await import('./audit');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', operationMetrics);
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.use('*', auditSafetyNet); // as server.ts mounts it: right after auth
app.route('/v1/sandboxes', sandboxesRoute);

async function expose(port: number, body: Record<string, unknown>): Promise<any> {
  const r = await app.request(`/v1/sandboxes/${SBX}/expose`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, ...body }),
  });
  expect(r.status).toBe(200);
  return r.json();
}

const unexpose = async (port: number) => {
  const r = await app.request(`/v1/sandboxes/${SBX}/expose/${port}`, { method: 'DELETE' });
  expect(r.status).toBe(200);
};

/** The row's tuple version: any UPDATE, identical values included, changes it. */
async function xmin(): Promise<string> {
  const [r] = (await pg!`SELECT xmin::text AS x FROM sandboxes WHERE id = ${SBX}`) as any[];
  return r.x;
}

async function exposure(port: number): Promise<any> {
  const [r] = (await pg!`SELECT metadata FROM sandboxes WHERE id = ${SBX}`) as any[];
  return (r.metadata ?? {}).exposures?.[String(port)];
}

/** Every audit row this org has, oldest first, after draining the write buffer. */
async function auditActions(): Promise<string[]> {
  await new Promise((r) => setTimeout(r, 20)); // the route's fire-and-forget audit() reaches the buffer
  await flushAudit();
  const rows = (await pg!`SELECT action FROM audit_events WHERE org_id = ${ORG} ORDER BY created_at, id`) as any[];
  return rows.map((r) => r.action);
}

function tokenGeneration(token: string): number {
  const payload = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(payload)).g;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit().catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

const reset = () => pg!`UPDATE sandboxes SET exposed_ports = '[]'::jsonb, metadata = '{}'::jsonb WHERE id = ${SBX}`;

dbTest('re-exposing a private HTTP port as it is writes nothing and still mints a valid token', async () => {
  await reset();
  const first = await expose(8787, { public: false, ttl_seconds: 600 });
  expect(first.token).toBeTruthy();
  const v = await xmin();
  for (let i = 0; i < 5; i++) {
    const again = await expose(8787, { public: false, ttl_seconds: 600 });
    expect(again.url).toContain('?t=');
    expect(again.token).toBeTruthy();
    expect(again.public).toBe(false);
    expect(tokenGeneration(again.token)).toBe((await exposure(8787)).generation);
    // Same URL host as the locked path built.
    expect(again.url.split('?')[0]).toBe(first.url.split('?')[0]);
  }
  expect(await xmin()).toBe(v);
});

dbTest('re-exposing a public HTTP port as it is writes nothing', async () => {
  await reset();
  const first = await expose(6080, { public: true });
  const v = await xmin();
  const again = await expose(6080, { public: true });
  expect(again.token).toBeUndefined();
  expect(again.url).toBe(first.url);
  expect(await xmin()).toBe(v);
});

dbTest('flipping the public flag still writes', async () => {
  await reset();
  await expose(8787, { public: false });
  const v = await xmin();
  await expose(8787, { public: true });
  expect(await xmin()).not.toBe(v);
  expect((await exposure(8787)).public).toBe(true);
  expect((await exposure(8787)).has_token).toBe(false);
});

dbTest('after a revoke the re-expose takes the locked path, and the next one is fast with the NEW generation', async () => {
  await reset();
  await expose(8787, { public: false });
  const g0 = (await exposure(8787)).generation;
  await unexpose(8787);
  const back = await expose(8787, { public: false });
  const g1 = (await exposure(8787)).generation;
  expect(g1).toBeGreaterThan(g0);
  expect(tokenGeneration(back.token)).toBe(g1);
  const v = await xmin();
  const fast = await expose(8787, { public: false });
  expect(await xmin()).toBe(v);
  expect(tokenGeneration(fast.token)).toBe(g1);
});

dbTest('a legacy exposure record is normalised by the locked path once, then re-exposes are fast', async () => {
  await reset();
  await pg!`UPDATE sandboxes SET exposed_ports = '[8787]'::jsonb,
                metadata = '{"exposures": {"8787": {"public": false, "has_token": true}}}'::jsonb
             WHERE id = ${SBX}`;
  const v0 = await xmin();
  await expose(8787, { public: false });
  expect(await xmin()).not.toBe(v0);
  expect(await exposure(8787)).toEqual({ public: false, has_token: true, generation: 0 });
  const v1 = await xmin();
  await expose(8787, { public: false });
  expect(await xmin()).toBe(v1);
});

dbTest('a port listed but missing its exposure record goes through the locked path', async () => {
  await reset();
  await pg!`UPDATE sandboxes SET exposed_ports = '[8787]'::jsonb, metadata = '{}'::jsonb WHERE id = ${SBX}`;
  const v0 = await xmin();
  const r = await expose(8787, { public: false });
  expect(r.token).toBeTruthy();
  expect(await xmin()).not.toBe(v0);
  expect(await exposure(8787)).toEqual({ public: false, has_token: true, generation: 0 });
});

dbTest('a new port beside an exposed one goes through the locked path and keeps both', async () => {
  await reset();
  await expose(8787, { public: false });
  const v = await xmin();
  await expose(3000, { public: true });
  expect(await xmin()).not.toBe(v);
  expect(await exposure(8787)).toBeTruthy();
  expect(await exposure(3000)).toBeTruthy();
});

dbTest('an exposure whose generation a revoke has passed is never answered from the fast path', async () => {
  // The revoke route removes the exposure with it, so this state is
  // defence in depth: a record left at g=0 under revoked_generations g=1 must
  // mint g=1 (the locked path's max), never a token the edge would refuse.
  await reset();
  await pg!`UPDATE sandboxes SET exposed_ports = '[8787]'::jsonb,
                metadata = '{"exposures": {"8787": {"public": false, "has_token": true, "generation": 0}}, "revoked_generations": {"8787": 1}}'::jsonb
             WHERE id = ${SBX}`;
  const v0 = await xmin();
  const r = await expose(8787, { public: false });
  expect(tokenGeneration(r.token)).toBe(1);
  expect(await xmin()).not.toBe(v0);
  expect((await exposure(8787)).generation).toBe(1);
});

dbTest('a record with fields the locked path would drop is rewritten, not skipped', async () => {
  // Skipping the write is only a no-op when the stored record IS what the locked
  // path writes: {public, has_token, generation} and nothing else.
  await reset();
  await pg!`UPDATE sandboxes SET exposed_ports = '[8787]'::jsonb,
                metadata = '{"exposures": {"8787": {"public": false, "has_token": true, "generation": 0, "url": "stale"}}}'::jsonb
             WHERE id = ${SBX}`;
  const v0 = await xmin();
  await expose(8787, { public: false });
  expect(await xmin()).not.toBe(v0);
  expect(await exposure(8787)).toEqual({ public: false, has_token: true, generation: 0 });
});

dbTest('a no-op re-expose writes no audit row, and the safety net writes none in its place', async () => {
  await reset();
  const n0 = (await auditActions()).length;
  await expose(8787, { public: false }); // the grant: recorded
  const a1 = await auditActions();
  expect(a1.slice(n0)).toEqual(['sandbox.expose']);
  for (let i = 0; i < 5; i++) await expose(8787, { public: false }); // the ~5 s client loop
  await expose(8787, { public: false, ttl_seconds: 600 }); // a fresh token, same exposure
  const a2 = await auditActions();
  expect(a2.slice(a1.length)).toEqual([]); // neither sandbox.expose nor unaudited_mutation
  await expose(8787, { public: true }); // a real change: recorded
  const a3 = await auditActions();
  expect(a3.slice(a2.length)).toEqual(['sandbox.expose']);
});

dbTest('a re-expose after a revoke is a new grant and is recorded', async () => {
  await reset();
  await expose(3000, { public: false });
  const before = (await auditActions()).length;
  await unexpose(3000);
  await expose(3000, { public: false });
  const after = await auditActions();
  expect(after.slice(before)).toEqual(['sandbox.unexpose', 'sandbox.expose']);
});


dbTest('real expose route charges only actual DB phases and total, not invented storage/host stages', async () => {
  await reset(); syncReliabilityMetrics(true); operationStageSeconds.reset();
  try {
    await requestScope.run(true, () => expose(8787, { public: false }));
    const labels = (stage: string) => ({ operation: 'expose', stage, outcome: 'ok' });
    expect(operationStageSeconds.count(labels('api_total'))).toBe(1);
    expect(operationStageSeconds.count(labels('db_driver_wait'))).toBeGreaterThan(0);
    expect(operationStageSeconds.count(labels('db_assigned_round_trip'))).toBeGreaterThan(0);
    expect(operationStageSeconds.count(labels('host_command_wait'))).toBe(0);
    expect(operationStageSeconds.count(labels('storage_gateway_round_trip'))).toBe(0);
    expect(operationStageSeconds.render().join('\n')).not.toContain(SBX);
  } finally { syncReliabilityMetrics(false); operationStageSeconds.reset(); }
});
