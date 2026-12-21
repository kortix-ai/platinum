// A WAITED CREATE'S HTTP EXPOSURES RIDE ITS OWN INSERT.
//
// `expose: [...]` on a create that waits for running used to be written after the
// host's running report, by exposePorts: a read, then BEGIN, a locked read, an
// UPDATE and COMMIT, 5 sequential database round trips (~48 ms at Prod us-east's
// 9.5 ms) between the report and the answer, on every browser create (its CDP
// port). An http exposure of a sandbox that does not exist yet depends on nothing
// but the row being inserted, so the create's INSERT carries it, and the answer
// only signs the tokens: no round trip after the report.
//
// What must not change, each checked here against the old path on a twin:
//   - the row (exposed_ports, metadata.exposures, a caller's own exposures and
//     revoked generations merged as exposePorts merges them);
//   - the answer's `exposed` (URL, token, its generation, public, protocol);
//   - a create that does not wait: nothing exposed, as before;
//   - tcp, and a list over the per-sandbox cap: the old path after the report.
//
// There is no host agent here: the host's running report is played by a write of
// the row's state while the create waits (sandboxEvents.waitForSandboxState).
//
// Run: bash -c 'cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/sandboxes.create-expose-insert.int.test.ts'

import { afterAll, afterEach, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import * as sandboxEvents from '../sandboxEvents';
import { previewTokenSecret } from '../hmac';
import { verifyPreviewToken } from '../../../edge/src/previewToken';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_expose_insert', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = async (extra: Record<string, unknown>, query = ''): Promise<Response> => app.request(`/v1/sandboxes${query}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...extra }),
});
const exposeOne = (id: string, req: Record<string, unknown>) => app.request(`/v1/sandboxes/${id}/expose`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req),
});

/** The row's exposure columns, as the edge's route lookup reads them. */
async function exposureRow(id: string): Promise<{ ports: number[] | null; exposures: any; revoked: any }> {
  const [r] = await pg!`SELECT exposed_ports AS ports, metadata->'exposures' AS exposures, metadata->'revoked_generations' AS revoked
                          FROM sandboxes WHERE id = ${id}`;
  return r as any;
}

// What the row held while the box was still provisioning, per sandbox (read in the report below).
const atBoot = new Map<string, { ports: number[] | null; exposures: any }>();
let reports = 0;

/** The host's running report, played while the create waits: the row turns running. */
function hostReportsRunning() {
  return spyOn(sandboxEvents, 'waitForSandboxState').mockImplementation(async (id: string) => {
    reports++;
    const r = await exposureRow(id);
    atBoot.set(id, { ports: r.ports, exposures: r.exposures });
    await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.77.31.9' WHERE id = ${id}`;
    return { woken: true, payload: { state: 'running' } };
  });
}

const tokenOf = (url: string) => new URL(url).searchParams.get('t');
const withoutToken = (url: string) => { const u = new URL(url); u.searchParams.delete('t'); return u.toString(); };
const generationOf = (token: string) => JSON.parse(atob(token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))).g;
/** An answer's `exposed`, minus what differs between two mints of the same exposure (the token's expiry). */
const shape = (xs: any[]) => xs.map((x) => ({
  port: x.port, url: withoutToken(x.url), public: x.public, protocol: x.protocol,
  tokenGeneration: x.token ? generationOf(x.token) : null, urlToken: tokenOf(x.url) === (x.token ?? null),
}));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 65536, disk_total_gb = 2000,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});
afterEach(() => { atBoot.clear(); reports = 0; });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

const HTTP = [{ port: 8080, ttl_seconds: 3600 }, { port: 3000, public: true }, { port: 9222, public: false }];

for (const waitBy of ['body', 'query'] as const) dbTest(`a waited create's http exposures add no round trip (wait by ${waitBy})`, async () => {
  const wait = waitBy === 'body' ? { wait: true } : {};
  const query = waitBy === 'query' ? '?wait_for_state=running' : '';
  const report = hostReportsRunning();
  try {
    // A first create fills this process's caches (the template, postgres type oids), so the two below compare alike.
    expect((await create(wait, query)).status).toBe(201);
    const plain = await roundTrips(() => create(wait, query));
    expect(plain.result.status, await plain.result.clone().text()).toBe(201);
    const exposing = await roundTrips(() => create({ ...wait, expose: HTTP }, query));
    expect(exposing.result.status, await exposing.result.clone().text()).toBe(201);
    const body = await exposing.result.json() as any;
    expect(body.state).toBe('running');
    // Sequential round trips from the host's running report (its write of the row) to the answer.
    const afterReport = (t: typeof plain) => t.rt - t.stmts.find((s) => /^UPDATE sandboxes SET state = 'running'/.test(s.sql))!.depth;
    console.log(`[expose-insert] waited create round trips, whole create / after the report: without expose ${plain.rt} / ${afterReport(plain)}, `
      + `with ${HTTP.length} http exposures ${exposing.rt} / ${afterReport(exposing)}`);
    // The exposures cost the create nothing after the report: the same round trips as a create without them.
    // (Not the whole create's count: a fire-and-forget write that lands before the answer adds to it.)
    expect(afterReport(exposing)).toBe(afterReport(plain));
    // No locked read and no UPDATE of the row after the report: they rode the INSERT.
    expect(exposing.stmts.some((s) => /for no key update/i.test(s.sql))).toBe(false);
    expect(exposing.stmts.some((s) => /^update "sandboxes" set "exposed_ports"/i.test(s.sql))).toBe(false);
    // The exposure was on the row before the box ran.
    expect(atBoot.get(body.id)?.ports).toEqual([8080, 3000, 9222]);
    expect(body.exposed.map((x: any) => x.port)).toEqual([8080, 3000, 9222]);
  } finally { report.mockRestore(); }
});

dbTest('the row and the answer are exactly what exposing after the report gives', async () => {
  const report = hostReportsRunning();
  try {
    const a = await create({ wait: true, expose: HTTP });
    expect(a.status, await a.clone().text()).toBe(201);
    const A = await a.json() as any;
    // The twin: the same create without expose, then the same ports through POST /:id/expose (exposePorts' locked path).
    const b = await create({ wait: true });
    expect(b.status).toBe(201);
    const B = await b.json() as any;
    const viaRoute: any[] = [];
    for (const req of HTTP) {
      const r = await exposeOne(B.id, req);
      expect(r.status, await r.clone().text()).toBe(200);
      viaRoute.push(await r.json());
    }
    const [rowA, rowB] = [await exposureRow(A.id), await exposureRow(B.id)];
    expect(rowA.ports).toEqual(rowB.ports);
    expect(rowA.exposures).toEqual(rowB.exposures);
    expect(rowA.exposures).toEqual({
      8080: { public: false, has_token: true, generation: 0 },
      3000: { public: true, has_token: false, generation: 0 },
      9222: { public: false, has_token: true, generation: 0 },
    });
    // The same answer, with this sandbox's id in place of the twin's.
    const swap = (xs: any[], from: string, to: string) => shape(xs).map((x) => ({ ...x, url: x.url.replace(from.replace(/^sbx_/, '').toLowerCase(), to.replace(/^sbx_/, '').toLowerCase()) }));
    expect(shape(A.exposed)).toEqual(swap(viaRoute, B.id, A.id));
    expect(A.exposed.find((x: any) => x.port === 3000).token).toBeUndefined();
    // A private URL's token is one the edge accepts for this sandbox, port and generation, for ttl_seconds.
    const secret = previewTokenSecret();
    expect(secret).toBeTruthy();
    for (const x of A.exposed.filter((e: any) => !e.public)) {
      expect(await verifyPreviewToken(x.token, secret!, A.id, x.port, 0)).toBe(true);
      expect(await verifyPreviewToken(x.token, secret!, B.id, x.port, 0)).toBe(false);
    }
    const exp8080 = JSON.parse(atob(A.exposed[0].token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).x;
    expect(Math.abs(exp8080 - (Math.floor(Date.now() / 1000) + 3600))).toBeLessThanOrEqual(5);
    // A re-expose of the same port writes nothing (exposePorts' unchanged fast path reads the record as its
    // own): the row's tuple version stays.
    const xmin = async () => ((await pg!`SELECT xmin::text AS x FROM sandboxes WHERE id = ${A.id}`)[0] as any).x;
    const before = await xmin();
    const again = await exposeOne(A.id, { port: 8080, ttl_seconds: 3600 });
    expect(again.status).toBe(200);
    expect(await xmin()).toBe(before);
  } finally { report.mockRestore(); }
});

dbTest("a caller's own exposures and revoked generations in metadata merge as exposePorts merges them", async () => {
  const metadata = {
    exposures: { 9000: { public: true, has_token: false, generation: 2 }, 8080: { public: true, has_token: false, generation: 1 } },
    revoked_generations: { 8080: 3, 3000: 5 },
  };
  const report = hostReportsRunning();
  try {
    const a = await create({ wait: true, metadata, expose: HTTP });
    expect(a.status, await a.clone().text()).toBe(201);
    const A = await a.json() as any;
    const b = await create({ wait: true, metadata });
    const B = await b.json() as any;
    const viaRoute: any[] = [];
    for (const req of HTTP) viaRoute.push(await (await exposeOne(B.id, req)).json());
    const [rowA, rowB] = [await exposureRow(A.id), await exposureRow(B.id)];
    expect(rowA.exposures).toEqual(rowB.exposures);
    expect(rowA.ports).toEqual(rowB.ports);
    expect(rowA.exposures['8080']).toEqual({ public: false, has_token: true, generation: 3 });
    expect(rowA.exposures['3000']).toEqual({ public: true, has_token: false, generation: 5 });
    expect(rowA.exposures['9000']).toEqual({ public: true, has_token: false, generation: 2 });
    expect(shape(A.exposed).map((x) => x.tokenGeneration)).toEqual(shape(viaRoute).map((x) => x.tokenGeneration));
    expect(shape(A.exposed).map((x) => x.tokenGeneration)).toEqual([3, null, 0]);
  } finally { report.mockRestore(); }
});

dbTest('a create that does not wait exposes nothing, as before', async () => {
  const report = hostReportsRunning();
  try {
    const r = await create({ expose: HTTP });
    expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(body.state).toBe('provisioning');
    expect(body.exposed).toBeUndefined();
    const row = await exposureRow(body.id);
    expect(row.ports ?? []).toEqual([]);
    expect(row.exposures).toBeNull();
  } finally { report.mockRestore(); }
});

dbTest('a tcp exposure still goes after the report, by exposePorts', async () => {
  const report = hostReportsRunning();
  try {
    const r = await create({ wait: true, expose: [{ port: 8080 }, { port: 25565, protocol: 'tcp' }] });
    expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(atBoot.get(body.id)?.ports ?? []).toEqual([]);
    expect(atBoot.get(body.id)?.exposures ?? null).toBeNull();
    const row = await exposureRow(body.id);
    expect(row.ports).toEqual([8080, 25565]);
    expect(row.exposures['25565'].protocol).toBe('tcp');
    expect(body.exposed.map((x: any) => x.protocol)).toEqual(['http', 'tcp']);
  } finally { report.mockRestore(); await pg!`UPDATE sandboxes SET metadata = metadata - 'exposures', exposed_ports = '[]'::jsonb WHERE org_id = ${ORG}`; }
});

dbTest('a list over the per-sandbox cap is refused after the report, as before', async () => {
  const exposures = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [String(10000 + i), { public: true, has_token: false, generation: 0 }]));
  const report = hostReportsRunning();
  try {
    const r = await create({ wait: true, metadata: { exposures }, expose: [{ port: 8080 }] });
    expect(r.status, await r.clone().text()).toBe(409);
    const body = await r.json() as any;
    expect(body.code).toBe('exposure_limit');
    expect(atBoot.size).toBe(1);
    const [id] = [...atBoot.keys()];
    expect(atBoot.get(id!)?.ports ?? []).toEqual([]);
    expect((await exposureRow(id!)).ports ?? []).toEqual([]);
  } finally { report.mockRestore(); }
});

dbTest('a waited create that runs out keeps its exposure for when the box runs, and answers no URL', async () => {
  // No report: the box stays provisioning and the wait runs out (202). The exposure is already on the row,
  // so the port answers once the box runs; a later POST /:id/expose mints its URL without a write.
  const r = await create({ wait: true, expose: HTTP }, '?wait_timeout_ms=300');
  expect(r.status, await r.clone().text()).toBe(202);
  const body = await r.json() as any;
  expect(body.exposed).toBeUndefined();
  expect((await exposureRow(body.id)).ports).toEqual([8080, 3000, 9222]);
});
