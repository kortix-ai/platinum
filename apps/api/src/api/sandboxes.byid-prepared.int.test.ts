// The by-id sandbox read (loadSbx, loadSbxLite, loadSbxCached) is a PREPARED
// drizzle query: its SQL is rendered once per process, then only `id` and `orgId`
// are bound.
//
// Why: under L9 (200 reads/s, Dev, 2026-10-18) drizzle rendering that SELECT was
// the largest single JavaScript cost on GET /:id, /metrics, /usage and the writes
// that load their row, ~0.2 ms per load on the one control-plane thread.
//
// A cached query is a correctness risk in exactly one way: it can answer with
// the wrong scope. These tests pin:
//   - org scope: every kind of caller gets the rows orgScope() would give it
//   - the full read carries env_vars, the lite read does not, and each returns
//     exactly what the per-call query returned
//   - concurrent loads for different ids and orgs bind their own parameters
//   - it really is prepared: a warm load renders no SQL
//   - the routes moved to the lite read (metrics, usage, expose) answer as before
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute, sandboxRowById, sandboxLiteRowById, SANDBOX_LIST_COLUMNS } from './sandboxes';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { orgScope } from './_helpers';
import type { AuthCtx } from '../auth';

let pg: ReturnType<typeof postgres> | null = null;
let A = '', B = '', TPL = '', HOST = '';
let SA = '', SA_DELETED = '', SB = '';
const ids: string[] = [];

const orgA = (): AuthCtx => ({ role: 'org', orgId: A, apiKeyId: 'key_a' });
const orgB = (): AuthCtx => ({ role: 'org', orgId: B, apiKeyId: 'key_b' });
// A dashboard super-admin is scoped to the org it is browsing (orgScope).
const sessionAdminB = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: null, sessionId: 'sess_b' });
// A host credential is never cross-org, whatever its role says.
const hostKeyB = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: 'key_h', hostId: 'host_x' });
// Bare ADMIN_TOKEN: the one cross-org caller.
const bareAdmin = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: null });

let as: AuthCtx = { role: 'org', orgId: '', apiKeyId: null };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', as); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

/** The query this replaced, built per call. */
const perCallFull = async (auth: AuthCtx, id: string) =>
  (await db.select().from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1))[0];
const perCallLite = async (auth: AuthCtx, id: string) =>
  (await db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1))[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  A = await makeOrg(pg); B = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  const mk = async (org: string, env: Record<string, string>) => {
    const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: HOST }, { state: 'running' });
    ids.push(id);
    await pg!`UPDATE sandboxes SET env_vars = ${pg!.json(env)}, metadata = ${pg!.json({ res: { cpuPct: 7, memCurrentBytes: 104857600, at: new Date().toISOString() } })} WHERE id = ${id}`;
    return id;
  };
  SA = await mk(A, { SECRET_A: 'value-a' });
  SA_DELETED = await mk(A, { SECRET_A2: 'value-a2' });
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${SA_DELETED}`;
  SB = await mk(B, { SECRET_B: 'value-b' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of ids) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  for (const o of [A, B]) {
    await pg`DELETE FROM audit_events WHERE org_id = ${o}`.catch(() => {});
    await cleanupOrg(pg, o).catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('every kind of caller sees exactly the rows orgScope() gives it', async () => {
  const cases: Array<[string, AuthCtx, string, boolean]> = [
    ['org A, own box', orgA(), SA, true],
    ['org A, its tombstone (callers 404 on deletedAt themselves)', orgA(), SA_DELETED, true],
    ['org A, org B\'s box', orgA(), SB, false],
    ['org B, org A\'s box', orgB(), SA, false],
    ['session super-admin browsing B, A\'s box', sessionAdminB(), SA, false],
    ['session super-admin browsing B, B\'s box', sessionAdminB(), SB, true],
    ['host credential of org B, A\'s box', hostKeyB(), SA, false],
    ['bare ADMIN_TOKEN, A\'s box', bareAdmin(), SA, true],
    ['bare ADMIN_TOKEN, B\'s box', bareAdmin(), SB, true],
    ['org A, an id that does not exist', orgA(), 'sbx_does_not_exist', false],
  ];
  for (const [name, auth, id, found] of cases) {
    const full = await sandboxRowById(auth, id);
    const lite = await sandboxLiteRowById(auth, id);
    expect(!!full, `${name} (full)`).toBe(found);
    expect(!!lite, `${name} (lite)`).toBe(found);
    // Identical to the query it replaced, column for column.
    expect(full, `${name}: full row differs from the per-call query`).toEqual(await perCallFull(auth, id));
    expect(lite, `${name}: lite row differs from the per-call query`).toEqual(await perCallLite(auth, id));
  }
});

dbTest('the full read carries env_vars; the lite read carries everything else', async () => {
  const full = await sandboxRowById(orgA(), SA);
  const lite = await sandboxLiteRowById(orgA(), SA);
  expect(full?.envVars).toEqual({ SECRET_A: 'value-a' });
  expect(lite && 'envVars' in lite).toBe(false);
  expect(JSON.stringify(lite)).not.toContain('value-a');
  const { envVars: _e, ...rest } = full!;
  expect(lite).toEqual(rest);
});

dbTest('concurrent loads for different ids and orgs each bind their own parameters', async () => {
  const plan: Array<[AuthCtx, string, string | undefined]> = [];
  for (let i = 0; i < 60; i++) {
    const r = i % 4;
    if (r === 0) plan.push([orgA(), SA, SA]);
    else if (r === 1) plan.push([orgB(), SB, SB]);
    else if (r === 2) plan.push([orgB(), SA, undefined]);
    else plan.push([bareAdmin(), SA, SA]);
  }
  const got = await Promise.all(plan.map(([auth, id], i) => (i % 2 ? sandboxRowById : sandboxLiteRowById)(auth, id)));
  got.forEach((row, i) => expect(row?.id, `load ${i}`).toBe(plan[i][2]));
});

dbTest('a warm load renders no SQL', async () => {
  // Warm all four variants, then count renders across a batch of loads.
  for (const auth of [orgA(), bareAdmin()]) { await sandboxRowById(auth, SA); await sandboxLiteRowById(auth, SA); }
  const proto = PgDialect.prototype as any;
  const original = proto.sqlToQuery;
  let renders = 0;
  proto.sqlToQuery = function (...a: any[]) { renders++; return original.apply(this, a); };
  try {
    for (let i = 0; i < 10; i++) {
      await sandboxRowById(orgA(), SA);
      await sandboxLiteRowById(orgB(), SB);
      await sandboxLiteRowById(bareAdmin(), SA);
    }
    expect(renders, 'a by-id load rendered its SQL again').toBe(0);
    // The control: the per-call query does render, so the spy is wired.
    await perCallLite(orgA(), SA);
    expect(renders).toBe(1);
  } finally { proto.sqlToQuery = original; }
});

dbTest('metrics, usage and expose answer as before, and 404 across tenants', async () => {
  as = orgA();
  const m = await app.request(`/v1/sandboxes/${SA}/metrics`);
  expect(m.status).toBe(200);
  const mb = await m.json() as any;
  expect(mb.state).toBe('running');
  expect(mb.cpu_pct).toBe(7);
  expect(mb.mem_used_mb).toBe(100);
  const u = await app.request(`/v1/sandboxes/${SA}/usage`);
  expect(u.status).toBe(200);
  expect((await u.json() as any).sandbox_id).toBe(SA);
  const e = await app.request(`/v1/sandboxes/${SA}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: 8080, public: false }),
  });
  expect(e.status).toBe(200);
  const eb = await e.json() as any;
  expect(eb.port).toBe(8080);
  expect(eb.sandbox_id).toBe(SA);
  for (const path of ['metrics', 'usage']) {
    expect((await app.request(`/v1/sandboxes/${SA_DELETED}/${path}`)).status, `${path} on a tombstone`).toBe(404);
  }

  as = orgB();
  for (const path of ['metrics', 'usage']) {
    expect((await app.request(`/v1/sandboxes/${SA}/${path}`)).status, `${path} across tenants`).toBe(404);
  }
  const x = await app.request(`/v1/sandboxes/${SA}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: 8081, public: false }),
  });
  expect(x.status, 'expose across tenants').toBe(404);
});

dbTest('file guards keep scope and immediately recheck deletion, state and address', async () => {
  const [original] = await pg!`SELECT state, internal_ip, deleted_at FROM sandboxes WHERE id = ${SA}`;
  const check = async (auth: AuthCtx, id: string, status: number, code?: string) => {
    as = auth;
    const response = await app.request(`/v1/sandboxes/${id}/files`);
    expect(response.status).toBe(status);
    if (code) expect((await response.json() as any).code).toBe(code);
  };
  try {
    await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.77.0.2', deleted_at = NULL WHERE id = ${SA}`;
    // Missing input is reached only after the fresh ownership/liveness guard.
    await check(orgA(), SA, 400);
    await check(orgA(), SB, 404, 'sandbox_not_found');
    await check(orgB(), SA, 404, 'sandbox_not_found');
    await check(sessionAdminB(), SA, 404, 'sandbox_not_found');
    await check(hostKeyB(), SA, 404, 'sandbox_not_found');
    await check(bareAdmin(), SA, 400);
    await check(orgA(), 'sbx_does_not_exist', 404, 'sandbox_not_found');
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${SA}`;
    await check(orgA(), SA, 409, 'sandbox_not_running');
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${SA}`;
    await check(orgA(), SA, 404, 'sandbox_not_found');
    await pg!`UPDATE sandboxes SET state = 'running', deleted_at = NULL, internal_ip = NULL WHERE id = ${SA}`;
    await check(orgA(), SA, 409);
    await pg!`UPDATE sandboxes SET internal_ip = '10.77.0.2' WHERE id = ${SA}`;
    await check(orgA(), SA, 400);
  } finally {
    as = orgA();
    await pg!`UPDATE sandboxes SET state = ${original.state}, internal_ip = ${original.internal_ip}, deleted_at = ${original.deleted_at} WHERE id = ${SA}`;
  }
});
