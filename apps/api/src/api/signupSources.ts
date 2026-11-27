import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { dbGlobal } from '../db/global';
import { Answer, enabled } from '../signupSources';
export const signupSourcesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
.use('*', async (c, next) => {
  const a = c.get('auth');
  if (!a?.sessionId || !a.userId || a.apiKeyId || a.impersonatedBy) return c.json({ error: 'own session required' }, 403);
  if (!enabled()) return c.json({ error: 'not found' }, 404);
  c.header('cache-control', 'no-store');
  await next();
})
.post('/presentation', async c => {
  const rows = await dbGlobal.execute(sql`UPDATE signup_sources SET presented_at = now() WHERE user_id = ${c.get('auth').userId} AND presented_at IS NULL AND answered_at IS NULL RETURNING user_id`);
  return c.json({ pending: rows.length === 1 });
})
.post('/', async c => {
  const b = Answer.safeParse(await c.req.json().catch(() => null));
  if (!b.success) return c.json({ error: 'invalid answer' }, 400);
  const rows = await dbGlobal.execute(sql`UPDATE signup_sources SET heard_from = ${b.data.heard_from}, heard_from_other = ${b.data.heard_from_other ?? null}, answered_at = now() WHERE user_id = ${c.get('auth').userId} AND answered_at IS NULL RETURNING user_id`);
  return rows.length ? c.json({ ok: true }) : c.json({ error: 'already answered or not eligible' }, 409);
});
