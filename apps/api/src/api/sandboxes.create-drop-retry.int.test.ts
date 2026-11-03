// A CREATE WHOSE CONNECTION DROPS BEFORE COMMIT IS RE-RUN, NOT ANSWERED 503.
//
// Prod 2026-11-03 18:07:30: a dropped database connection (the PlanetScale
// idle close, ~10 an hour) inside the spawn transaction answered a Kortix
// create 503 'database connection reset, retry'. Before COMMIT is sent the
// server rolls such a transaction back, exactly as it does a deadlock, so the
// create re-runs it (withRetry), and the caller gets its sandbox.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import * as hostCommandPolicy from '../hostCommandPolicy';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_droprt', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const dropped = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_CLOSED' });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
});

dbTest('a connection dropped inside the spawn transaction: the create is re-run and answers 201, one sandbox, one command', async () => {
  const sbxBefore = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const orig = hostCommandPolicy.enqueueHostCommand;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueHostCommand').mockImplementation(((...a: Parameters<typeof orig>) => {
    calls++;
    if (calls === 1) return Promise.reject(dropped());
    return orig(...a);
  }) as typeof orig);
  let res: Response;
  try { res = await create(); } finally { spy.mockRestore(); }
  expect(res.status, await res.clone().text()).toBe(201);
  expect(calls).toBe(2);
  const id = (await res.json() as any).id as string;
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(sbxBefore + 1);
  const cmds = await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}` as any[];
  expect(cmds.map((c) => c.op)).toEqual(['sandbox.create']);
});

dbTest('any other error inside the spawn transaction is not re-run', async () => {
  const orig = hostCommandPolicy.enqueueHostCommand;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueHostCommand').mockImplementation(((..._a: Parameters<typeof orig>) => {
    calls++;
    return Promise.reject(new Error('host command policy refused the payload'));
  }) as typeof orig);
  let res: Response;
  try { res = await create(); } finally { spy.mockRestore(); }
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(calls).toBe(1);
});
