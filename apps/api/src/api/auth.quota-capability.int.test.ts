import { afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { authRoute } from './auth';

const pg = intPg(1);
const orgIds: string[] = [];

afterAll(async () => {
  if (DB_READY) {
    for (const orgId of orgIds) await cleanupOrg(pg, orgId);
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
