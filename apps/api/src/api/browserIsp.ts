// ISP mode's routes (ispPool.ts):
//   DELETE /v1/browsers/profiles/:id/isp-ip  the owner gives a profile's static ISP IP back early.
//     Mounted inside browsersRoute, so it sits behind the flags.browsers_enabled gate.
//   GET  /internal/admin/isp/pool             the pool, per country and state, and each IP (admin).
//   POST /internal/admin/isp/sync             sync the pool with the provider now (admin).

import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { dbGlobal } from '../db/global';
import { BrowserError } from '../browsers/service';
// A namespace, not a named import: route tests mock the profiles module with only what they use.
import * as profiles from '../browsers/profiles';
import { releaseProfileIp } from '../browsers/isp';
import { ispReuseCooldownDays } from '../ispPool';
import { syncIspPool } from '../ispSweep';

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser_profile', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

export const browserIspRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // A browser still running on the IP loses its exit at its next grant (within 5 minutes) and
  // fails closed; the profile's next browser claims a new IP.
  .delete('/profiles/:id/isp-ip', async (c) => {
    const auth = c.get('auth');
    const pid = c.req.param('id');
    try {
      await profiles.getProfile(auth, pid); // 404 for a profile of another org
      const out = await releaseProfileIp(auth.orgId, pid);
      await audit(c, 'browser.profile_isp_release', { ...on(pid, true), metadata: { released: out.released, ip: out.ip } });
      return c.json(out, 200);
    } catch (e) {
      await audit(c, 'browser.profile_isp_release', on(pid, false));
      if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  });

const adminOnly = (c: any) => (c.get('auth') as AuthCtx | undefined)?.role === 'admin';

export const ispAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/pool', async (c) => {
    if (!adminOnly(c)) return c.json({ error: 'admin only', code: 'forbidden' }, 403);
    const cooldown = ispReuseCooldownDays();
    const [summary, ips] = await Promise.all([
      dbGlobal.execute(sql`
        SELECT provider, country, state, count(*)::int AS ips,
               count(*) FILTER (WHERE state = 'available' AND reserved_org_id IS NULL
                 AND (released_at IS NULL OR released_at <= now() - make_interval(days => ${cooldown})))::int AS free_for_any_org,
               count(*) FILTER (WHERE reserved_org_id IS NOT NULL)::int AS reserved
          FROM isp_pool_ips GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
      dbGlobal.execute(sql`
        SELECT p.id, p.provider, p.zone, p.ip, p.country, p.state, p.released_at, p.last_org_id, p.reserved_org_id,
               c.id AS claim_id, c.org_id AS claim_org_id, c.profile_id, c.browser_id, c.claimed_at, c.last_used_at
          FROM isp_pool_ips p LEFT JOIN isp_claims c ON c.ip_id = p.id AND c.released_at IS NULL
         ORDER BY p.country, p.ip LIMIT 5000`),
    ]);
    return c.json({ reuse_cooldown_days: cooldown, summary, ips });
  })
  .post('/sync', async (c) => {
    if (!adminOnly(c)) {
      await audit(c, 'admin.isp_pool_sync', { resourceType: 'isp_pool', status: 'error' });
      return c.json({ error: 'admin only', code: 'forbidden' }, 403);
    }
    try {
      const providers = await syncIspPool();
      await audit(c, 'admin.isp_pool_sync', { resourceType: 'isp_pool', status: 'ok', metadata: { providers } });
      return c.json({ providers });
    } catch (e) {
      await audit(c, 'admin.isp_pool_sync', { resourceType: 'isp_pool', status: 'error' });
      return c.json({ error: `the provider sync failed: ${(e as Error)?.message ?? e}`, code: 'isp_sync_failed' }, 502);
    }
  });
