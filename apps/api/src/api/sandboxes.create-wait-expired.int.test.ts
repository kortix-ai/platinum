// A CREATE THAT WAITED AND RAN OUT ANSWERS 202, NOT 201.
//
// Giga prod pulse, 2026-10-17 00:17: a create placed on 51.158.248.122 while its agent
// restarted (deploy-hosts canary roll) answered 201 after its 30 s wait with state
// `provisioning`, and its first exec got 409 sandbox_not_running. Every SDK reads a 2xx
// to a waiting create as "running". Same contract #1648 gave /start /resume /stop
// /pause: 202 + Retry-After + wait_timed_out, the box still named so the caller can
// poll it. A create that did not ask to wait keeps its 201.
//
// There is no host agent here, so every box stays `provisioning`: exactly the case.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_wait', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const create = (query: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  app.request(`/v1/sandboxes${query}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...extra }),
  });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('?wait_for_state=running that runs out while provisioning is 202 + Retry-After + wait_timed_out', async () => {
  const res = await create('?wait_for_state=running&wait_timeout_ms=300');
  expect(res.status, await res.clone().text()).toBe(202);
  expect(res.headers.get('retry-after')).toBe('5');
  const body = await res.json() as any;
  expect(body.wait_timed_out).toBe(true);
  expect(body.state).toBe('provisioning');
  expect(body.id).toMatch(/^sbx_/);
});

dbTest('body `wait: true` that runs out is 202 too', async () => {
  const res = await create('?wait_timeout_ms=300', { wait: true });
  expect(res.status, await res.clone().text()).toBe(202);
  expect((await res.json() as any).wait_timed_out).toBe(true);
});

dbTest('a create that did not ask to wait keeps its 201', async () => {
  const res = await create('');
  expect(res.status, await res.clone().text()).toBe(201);
  expect((await res.json() as any).wait_timed_out).toBeUndefined();
});

dbTest('an idempotent replay whose wait runs out is 202, not 200', async () => {
  const key = `idem_wait_${Date.now()}`;
  // The key covers the wait parameters too (they change what the create promises).
  const first = await create('?wait_for_state=running&wait_timeout_ms=300', {}, { 'idempotency-key': key });
  expect(first.status).toBe(202);
  const replay = await create('?wait_for_state=running&wait_timeout_ms=300', {}, { 'idempotency-key': key });
  expect(replay.status, await replay.clone().text()).toBe(202);
  const body = await replay.json() as any;
  expect(body.replayed).toBe(true);
  expect(body.wait_timed_out).toBe(true);
});
