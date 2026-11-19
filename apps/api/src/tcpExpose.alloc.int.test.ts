// POST /v1/sandboxes/:id/expose {protocol:'tcp'} — the public_port ALLOCATOR.
// Real Postgres, real route.
//
// Prod 2026-11-16: a tcp expose took 17-48 s (an http expose 0.13 s) and some
// ended 503 database unavailable. Under the lock every tcp expose in a region
// shares, tcpAllocationState read every live sandbox and de-TOASTed its whole
// metadata to find a few dozen tcp entries. It now states the predicate of the
// partial index sandboxes_tcp_exposure_idx, so it reads only the sandboxes that
// hold a tcp exposure. These pin both halves: the plan uses that index (the last
// test fails against the old query), and allocation answers exactly as before.
//
// Ports held by other sandboxes are seeded straight into metadata.exposures, in
// the shape the route writes, so each test controls the whole range it uses.
//
// Run: bun test src/tcpExpose.alloc.int.test.ts
import { expect, beforeAll, beforeEach, afterAll, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { tcpAllocationState } from './tcpExpose';

const { sandboxesRoute } = await import('./api/sandboxes');
const { flushAudit } = await import('./audit');

let pg: ReturnType<typeof postgres> | null = null;
// ORG is the caller, a fresh one per test so one test's ports never count
// toward another's per-org cap. OTHER holds the ports seeded for contrast.
let ORG = '', OTHER = '', HOST = '', TPL = '';
const ids: string[] = [];
const orgs: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: null, scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const ENV_KEYS = ['PT_TCP_PORT_RANGE', 'PT_TCP_EXPOSURES_PER_ORG'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function sandbox(opts: { org?: string; state?: string; tcp?: Record<string, number>; deleted?: boolean } = {}) {
  const id = await makeSandbox(pg!, { orgId: opts.org ?? ORG, templateId: TPL, hostId: HOST }, { state: opts.state ?? 'running' });
  ids.push(id);
  if (opts.tcp) {
    const exposures = Object.fromEntries(Object.entries(opts.tcp).map(([port, publicPort]) =>
      [port, { public: true, has_token: false, generation: 0, protocol: 'tcp', public_port: publicPort }]));
    // A wide neighbour beside the exposures, the way real rows carry agent and
    // lifecycle records: the allocator must not need any of it.
    await pg!`UPDATE sandboxes
                 SET metadata = ${pg!.json({ exposures, last_start: { blob: 'x'.repeat(4096) } } as any)},
                     exposed_ports = ${pg!.json(Object.keys(opts.tcp).map(Number))}
               WHERE id = ${id}`;
  }
  if (opts.deleted) await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
  return id;
}

const expose = (id: string, port: number, extra: Record<string, unknown> = {}) =>
  app.request(`/v1/sandboxes/${id}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, protocol: 'tcp', ...extra }),
  });
const unexpose = (id: string, port: number) => app.request(`/v1/sandboxes/${id}/expose/${port}`, { method: 'DELETE' });

async function publicPort(res: Response): Promise<number> {
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.protocol).toBe('tcp');
  return body.public_port;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  OTHER = await makeOrg(pg);
  orgs.push(OTHER);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});

beforeEach(async () => {
  if (!pg) return;
  ORG = await makeOrg(pg);
  orgs.push(ORG);
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit().catch(() => {});
  for (const id of ids) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of orgs) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('a tcp expose takes the one free port: live, stopped and archived holders keep theirs, a deleted one does not', async () => {
  process.env.PT_TCP_PORT_RANGE = '47100-47103';
  await sandbox({ org: OTHER, tcp: { '25565': 47100 } });
  await sandbox({ org: OTHER, state: 'stopped', tcp: { '25565': 47101 } });
  // An archived box keeps its port so unarchive gets the same address back.
  await sandbox({ org: OTHER, state: 'archived', tcp: { '25565': 47103 } });
  await sandbox({ org: OTHER, tcp: { '25565': 47102 }, deleted: true });
  // A live sandbox with only http exposures holds nothing.
  const http = await sandbox({ org: OTHER });
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ exposures: { '3000': { public: true, has_token: false, generation: 0 } } } as any)} WHERE id = ${http}`;

  const mine = await sandbox();
  expect(await publicPort(await expose(mine, 25565))).toBe(47102);

  // Nothing left: the next new port is refused, not handed out twice.
  const res = await expose(mine, 7777);
  expect(res.status).toBe(503);
  expect(((await res.json()) as any).code).toBe('tcp_ports_exhausted');
});

dbTest('two concurrent tcp exposes on different sandboxes never get the same port', async () => {
  process.env.PT_TCP_PORT_RANGE = '47110-47111';
  const a = await sandbox(), b = await sandbox();
  // With two ports, a lost race hands both the same one about half the time.
  for (let round = 0; round < 12; round++) {
    const [ra, rb] = await Promise.all([expose(a, 25565), expose(b, 25565)]);
    const pa = await publicPort(ra), pb = await publicPort(rb);
    expect(new Set([pa, pb])).toEqual(new Set([47110, 47111]));
    expect((await unexpose(a, 25565)).status).toBe(200);
    expect((await unexpose(b, 25565)).status).toBe(200);
  }
});

dbTest('an organization holds at most PT_TCP_EXPOSURES_PER_ORG tcp exposures; another org\'s do not count', async () => {
  process.env.PT_TCP_PORT_RANGE = '47120-47139';
  process.env.PT_TCP_EXPOSURES_PER_ORG = '3';
  // The other org holds more than this org's cap.
  await sandbox({ org: OTHER, tcp: { '1': 47120, '2': 47121, '3': 47122, '4': 47123, '5': 47124 } });
  const a = await sandbox(), b = await sandbox();
  const got = [await publicPort(await expose(a, 25565)), await publicPort(await expose(a, 25566)), await publicPort(await expose(b, 25565))];
  expect(new Set(got).size).toBe(3);
  for (const p of got) expect(p).toBeGreaterThanOrEqual(47125);

  const over = await expose(b, 25566);
  expect(over.status).toBe(409);
  expect(((await over.json()) as any).code).toBe('tcp_exposure_limit');
  // Re-exposing one it holds allocates nothing, so the cap does not refuse it.
  expect(await publicPort(await expose(a, 25565))).toBe(got[0]!);
});

dbTest('unexpose frees the port for the next sandbox', async () => {
  process.env.PT_TCP_PORT_RANGE = '47140-47140';
  const a = await sandbox(), b = await sandbox();
  expect(await publicPort(await expose(a, 25565))).toBe(47140);
  expect((await expose(b, 25565)).status).toBe(503);
  expect((await unexpose(a, 25565)).status).toBe(200);
  expect(await publicPort(await expose(b, 25565))).toBe(47140);
});

dbTest('deleting a sandbox frees its ports', async () => {
  process.env.PT_TCP_PORT_RANGE = '47150-47150';
  const a = await sandbox(), b = await sandbox();
  expect(await publicPort(await expose(a, 25565))).toBe(47150);
  expect((await expose(b, 25565)).status).toBe(503);
  const del = await app.request(`/v1/sandboxes/${a}`, { method: 'DELETE' });
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await publicPort(await expose(b, 25565))).toBe(47150);
});

dbTest('a re-expose keeps its port, with changed flags and with the range otherwise full', async () => {
  process.env.PT_TCP_PORT_RANGE = '47160-47199';
  const a = await sandbox();
  const first = await publicPort(await expose(a, 25565));
  expect(await publicPort(await expose(a, 25565))).toBe(first);
  expect(await publicPort(await expose(a, 25565, { proxy_protocol: true }))).toBe(first);
  // The range is now only the port this sandbox holds: nothing to allocate.
  process.env.PT_TCP_PORT_RANGE = `${first}-${first}`;
  expect(await publicPort(await expose(a, 25565, { proxy_protocol: false }))).toBe(first);
  const [row] = (await pg!`SELECT metadata FROM sandboxes WHERE id = ${a}`) as any[];
  expect(row.metadata.exposures['25565']).toEqual({ public: true, has_token: false, generation: 0, protocol: 'tcp', public_port: first });
});

// The planner uses a partial index only when it can prove the query implies the
// index predicate, and a generic plan (prepared statements) cannot use a bind
// parameter for that proof. Seq scans are switched off so the answer is "can
// this plan use the index at all", not a cost call on a near-empty test table:
// against the old query no plan can, and this fails.
dbTest('the allocator query reads sandboxes_tcp_exposure_idx, under a generic plan', async () => {
  let captured: any;
  await tcpAllocationState({ execute: async (q: any) => { captured = q; return []; } });
  const { sql: text, params } = new PgDialect().sqlToQuery(captured);
  expect(params).toEqual([]);
  const plan = await pg!.begin(async (t) => {
    await t`SET LOCAL enable_seqscan = off`;
    await t`SET LOCAL plan_cache_mode = force_generic_plan`;
    await t.unsafe(`PREPARE pt_tcp_alloc_plan AS ${text}`);
    try {
      const [r] = (await t.unsafe('EXPLAIN (FORMAT JSON) EXECUTE pt_tcp_alloc_plan')) as any[];
      return JSON.stringify(r['QUERY PLAN']);
    } finally {
      await t.unsafe('DEALLOCATE pt_tcp_alloc_plan');
    }
  });
  expect(plan).toContain('"Index Name":"sandboxes_tcp_exposure_idx"');

  // And it still answers: ports and per-org counts, live and archived holders.
  await sandbox({ org: OTHER, state: 'archived', tcp: { '9': 47200 } });
  const state = await pg!.begin(async (t) => tcpAllocationState({ execute: (q: any) => t.unsafe(new PgDialect().sqlToQuery(q).sql) }));
  expect(state.used.has(47200)).toBe(true);
  expect(state.perOrg.get(OTHER) ?? 0).toBeGreaterThanOrEqual(1);
});
