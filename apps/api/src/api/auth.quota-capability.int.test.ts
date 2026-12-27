import { afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { authRoute } from './auth';

const pg = intPg(1);
const orgIds: string[] = [];

afterAll(async () => {
  if (DB_READY) {
    for (const orgId of orgIds) {
      await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
      await cleanupOrg(pg, orgId);
    }
  }
  await pg.end();
});

dbTest('quota response advertises atomic template admission', async () => {
  const orgId = await makeOrg(pg);
  orgIds.push(orgId);

  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { role: 'org', orgId, apiKeyId: `key_${orgId}` } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);

  const response = await app.request('/v1/auth/orgs/quota');

  expect(response.status).toBe(200);
  expect((await response.json() as any).templates).toMatchObject({
    used: 0,
    atomicAdmission: true,
  });
});

dbTest('quota counts the GPUs of the sandboxes that hold them, against the organization\'s limit', async () => {
  const orgId = await makeOrg(pg);
  orgIds.push(orgId);
  const templateId = await makeTemplate(pg);
  for (const [state, gpus] of [['running', 1], ['starting', 2], ['stopped', 4], ['failed-start', 8]] as const) {
    const id = await makeSandbox(pg, { orgId, templateId }, { state });
    await pg`UPDATE sandboxes SET gpus = ${gpus} WHERE id = ${id}`;
  }
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId, apiKeyId: `key_${orgId}` } as AuthCtx); await next(); });
  app.route('/v1/auth', authRoute);
  expect((await (await app.request('/v1/auth/orgs/quota')).json() as any).pool.gpus).toEqual({ used: 3, cap: 2 });
});
