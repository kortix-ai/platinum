import type { Context } from 'hono';
import type { AuthCtx } from '../auth';
import { cfgNumber } from '../config';
import { dbWaitHistory } from '../dbWaitRuntime';

// Same existing admin surface; the diagnostic branch performs no database reads.
export function dbWaitMetrics(c: Context<{ Variables: { auth: AuthCtx } }>) {
  c.header('Cache-Control', 'no-store');
  if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
  if (!cfgNumber('flags.db_wait_sampling_until_ms')) return c.json({ error: 'not found' }, 404);
  return c.json({ dbWait: dbWaitHistory() });
}
