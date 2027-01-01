import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { listAdminUserAgents } from '../adminUserAgents';

function integerParam(raw: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

/** Mounted behind the existing internal admin/IP gates; also deny at the owning route. */
export const adminUserAgentsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/user-agents.json', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const page = await listAdminUserAgents({
      limit: integerParam(c.req.query('limit'), 50, 1, 100),
      offset: integerParam(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER),
      q: c.req.query('q') ?? '',
      emailOnly: c.req.query('email') === '1',
    });
    return c.json(page);
  });
