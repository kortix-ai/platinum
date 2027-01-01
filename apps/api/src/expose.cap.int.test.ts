// A sandbox holds at most EXPOSURES_PER_SANDBOX exposed ports of any protocol.
// Only tcp was counted, so one sandbox could pile thousands of http entries
// into metadata.exposures, the row every heartbeat rewrites and every tcp
// expose in the region scans under a shared lock.
//
// Real Postgres, real route. Run: bun test src/expose.cap.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { EXPOSURES_PER_SANDBOX } from './tcpExpose';

const { sandboxesRoute } = await import('./api/sandboxes');
const { flushAudit } = await import('./audit');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const expose = (port: number) => app.request(`/v1/sandboxes/${SBX}/expose`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port, public: false }),
});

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

dbTest('the port past the cap is refused 409 exposure_limit; an existing one still re-exposes', async () => {
  const exposures: Record<string, any> = {};
  const ports: number[] = [];
  for (let i = 0; i < EXPOSURES_PER_SANDBOX; i++) {
    const p = 10000 + i;
    ports.push(p);
    exposures[String(p)] = { public: false, has_token: true, generation: 0 };
  }
  await pg!`UPDATE sandboxes SET exposed_ports = ${pg!.json(ports)}, metadata = ${pg!.json({ exposures } as any)} WHERE id = ${SBX}`;

  const over = await expose(20001);
  expect(over.status).toBe(409);
  expect(((await over.json()) as any).code).toBe('exposure_limit');
  const [row] = (await pg!`SELECT metadata FROM sandboxes WHERE id = ${SBX}`) as any[];
  expect(Object.keys(row.metadata.exposures)).toHaveLength(EXPOSURES_PER_SANDBOX);

  // Re-exposing a port it already holds adds nothing, so it is not refused.
  expect((await expose(10003)).status).toBe(200);

  // Freeing one makes room for one.
  expect((await app.request(`/v1/sandboxes/${SBX}/expose/10000`, { method: 'DELETE' })).status).toBe(200);
  expect((await expose(20001)).status).toBe(200);
  expect((await expose(20002)).status).toBe(409);
});
