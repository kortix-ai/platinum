import { readSignupSources, enabled } from '../signupSources';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { adminReadDb } from '../adminReadDb';
import { cachedAnalytics } from '../analyticsCache';
import { growthDays, readGrowth } from '../adminGrowth';

// Fresh for a minute, served stale up to ten while one refresh runs behind it:
// an open growth tab polls every 60 s and never waits on the database.
export const GROWTH_TTL_MS = 60_000;
export const GROWTH_STALE_MS = 10 * 60_000;

/** GET /internal/admin/growth.json?days=7 — admin panel → growth. Mounted behind the internal admin gates; denies at the route too. */
export const adminGrowthRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/signup-sources.json', async c => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    if (!enabled()) return c.json({ error: 'not found' }, 404);
    return c.json(await readSignupSources(adminReadDb()));
  })
  .get('/growth.json', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const days = growthDays(c.req.query('days'));
    const report = await cachedAnalytics(`admin:growth:${days}`, GROWTH_TTL_MS, () => readGrowth(adminReadDb(), days), { staleMs: GROWTH_STALE_MS });
    c.header('Cache-Control', 'no-store');
    return c.json(report);
  });
