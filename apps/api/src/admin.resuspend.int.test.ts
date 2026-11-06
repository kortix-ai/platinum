// POST /internal/admin/orgs/:id/suspend, re-suspending, against a REAL Postgres.
//
// The suspend upsert keeps suspended_at on conflict, so editing an ACTIVE
// suspension's reason cannot hand the org a fresh cleanup grace. But a lapsed
// suspension's row is never deleted, so re-suspending an org months later kept
// the OLD suspended_at as well: with cleanup_grace_hours=24 the grace was
// already over, and the very next reconciler pass stopped every running
// sandbox of the org. A suspension that starts from a lapsed (or lifted) state
// is a new suspension, and its grace clock starts now.
//
// Run: `bun test src/admin.resuspend.int.test.ts`
import { afterAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { adminRoute } from './api/admin';

const pg = intPg(2);
const orgs: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: 'org_admin', userId: null, apiKeyId: 'key_resuspend' });
  await next();
});
app.route('/a', adminRoute);

const suspend = (orgId: string, graceHours: number) =>
  app.request(`/a/orgs/${orgId}/suspend`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      reason: 'resuspend test', cleanupGraceHours: graceHours,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
    }),
  });
const suspendedAgeHours = async (orgId: string) =>
  Number((await pg`SELECT extract(epoch FROM now() - suspended_at) / 3600 AS h FROM org_suspensions WHERE org_id = ${orgId}`)[0].h);

afterAll(async () => {
  if (DB_READY) for (const o of orgs) await cleanupOrg(pg, o);
  await pg.end();
});

describe('re-suspending', () => {
  dbTest('from a LAPSED suspension restarts the grace clock', async () => {
    const o = await makeOrg(pg);
    orgs.push(o);
    await pg`INSERT INTO org_suspensions (org_id, reason, suspended_at, expires_at, cleanup_grace_hours)
             VALUES (${o}, 'old', now() - interval '90 days', now() - interval '60 days', 24)`;
    const r = await suspend(o, 24);
    expect(r.status).toBe(200);
    expect(await suspendedAgeHours(o)).toBeLessThan(1);
  });

  dbTest('an ACTIVE suspension keeps its original suspended_at (editing the reason grants no new grace)', async () => {
    const o = await makeOrg(pg);
    orgs.push(o);
    await pg`INSERT INTO org_suspensions (org_id, reason, suspended_at, expires_at, cleanup_grace_hours)
             VALUES (${o}, 'old', now() - interval '10 hours', now() + interval '1 day', 24)`;
    const r = await suspend(o, 24);
    expect(r.status).toBe(200);
    expect(await suspendedAgeHours(o)).toBeGreaterThan(9.9);
  });
});
