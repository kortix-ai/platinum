// A cell's CELLD_TTL_MS is refused outside its bounds, at create and at env
// PATCH (cellStorage.ts celldEnvValueRefusal): CELLD_TTL_MS=1 made celld renew
// its bucket lease in a tight loop through the host's shared gateway.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { K, setConfig, loadConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', RUNNER = '', CELL = '';
let wasEnabled: unknown = false;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_ttl' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
const call = (method: string, path: string, body: unknown) =>
  app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  RUNNER = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG} WHERE id = ${RUNNER}`;
  CELL = await makeSandbox(pg, { orgId: ORG, templateId: RUNNER, hostId: HOST }, { state: 'stopped', runtime: 'cell' });
  await pg`UPDATE sandboxes SET worker = 'shop' WHERE id = ${CELL}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'celldTtlBounds.int.test');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'celldTtlBounds.int.test');
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${RUNNER}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a cell created with CELLD_TTL_MS=1 is refused before anything is created', async () => {
  const before = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const res = await call('POST', '/v1/sandboxes', { template: RUNNER, runtime: 'cell', worker: 'shop', envVars: { CELLD_TTL_MS: '1' }, wait: false });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(400);
  expect(body.code).toBe('celld_env_value');
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(before);
  // In bounds: not refused by this check (whatever happens after it).
  const ok = await call('POST', '/v1/sandboxes', { template: RUNNER, runtime: 'cell', worker: 'shop', envVars: { CELLD_TTL_MS: '5000' }, wait: false });
  expect((await ok.json() as any).code).not.toBe('celld_env_value');
});

dbTest('an env PATCH cannot set CELLD_TTL_MS below the floor on an existing cell', async () => {
  const res = await call('PATCH', `/v1/sandboxes/${CELL}/env`, { env: { CELLD_TTL_MS: '10' } });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(400);
  expect(body.code).toBe('celld_env_value');
  const [row] = await pg!`SELECT env_vars->>'CELLD_TTL_MS' AS v FROM sandboxes WHERE id = ${CELL}`;
  expect(row.v).toBeNull();
});
