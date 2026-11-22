import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { adminReadDb } from '../adminReadDb';
import { GEO_WEEK_RE, deleteGeoWeek, geoIngestAuthorized, geoIngestEnabled, parseGeoPush, readGeo, upsertGeoWeeks } from '../adminGeo';
import { clientIp, rateAllow, rateIpKey } from '../rateLimit';
import { auditRaw } from '../audit';

const err = (code: string, message: string) => ({ error: { code, message } });

// Every write leaves a synchronous audit row before it answers, like the card links: who stored or removed which weeks.
const audit = (action: string, weeks: string[], actor: { type: 'admin_token' | 'system'; userId?: string | null }, ip?: string) => auditRaw({
  orgId: null, action, resourceType: 'geo_week', resourceId: weeks.join(',').slice(0, 200),
  actorType: actor.type, actorUserId: actor.userId ?? null, status: 'ok', ip: ip ?? null, metadata: { weeks },
}, { sync: true });

async function jsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/**
 * Admin panel → GEO (adminGeo.ts). Mounted behind the internal admin gates; denies at the route too.
 *   GET    /internal/admin/geo.json          the newest 52 weeks, oldest first
 *   PUT    /internal/admin/geo/weeks         { weeks: [...] }: store or replace weeks (a correction)
 *   DELETE /internal/admin/geo/weeks/:week   remove one week
 */
export const adminGeoRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/geo.json', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json(err('forbidden', 'admin only'), 403);
    c.header('Cache-Control', 'no-store');
    return c.json(await readGeo(adminReadDb()));
  })
  .put('/geo/weeks', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json(err('forbidden', 'admin only'), 403);
    const body = await jsonBody(c);
    if (body === undefined) return c.json(err('invalid_json', 'Body must be JSON.'), 400);
    const parsed = parseGeoPush(body);
    if (!parsed.ok) return c.json(err('invalid_geo_weeks', parsed.error), 400);
    const stored = await upsertGeoWeeks(parsed.weeks, `admin:${auth.userId ?? 'token'}`);
    const weeks = parsed.weeks.map((w) => w.week);
    await audit('geo.weeks_stored', weeks, { type: 'admin_token', userId: auth.userId });
    return c.json({ stored, weeks });
  })
  .delete('/geo/weeks/:week', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json(err('forbidden', 'admin only'), 403);
    const week = c.req.param('week');
    if (!GEO_WEEK_RE.test(week)) return c.json(err('invalid_week', 'week is YYYY-Www'), 400);
    const deleted = await deleteGeoWeek(week);
    if (!deleted) return c.json(err('not_found', `no week ${week}`), 404);
    await audit('geo.week_deleted', [week], { type: 'admin_token', userId: c.get('auth')?.userId });
    return c.json({ deleted: week });
  });

/**
 * POST /v1/geo/weekly — the platinum-geo agent's push (`pgeo weekly --push`). Mounted BEFORE the /v1 authMiddleware,
 * like the contact form: the caller has no Platinum account, only Bearer PT_GEO_INGEST_TOKEN, a token that can write
 * these rows and nothing else. With the token unset the route answers 404, as if it did not exist.
 */
export const geoIngestRoute = new Hono()
  .post('/weekly', async (c) => {
    const token = process.env.PT_GEO_INGEST_TOKEN;
    if (!geoIngestEnabled(token)) return c.json(err('not_found', 'no such route'), 404);
    // A real caller pushes a few times a day. Answered before the token check and without the database.
    if (!rateAllow(`geo-ingest:${rateIpKey(clientIp(c.req.raw.headers))}`, 0.2, 10)) {
      c.header('Retry-After', '10');
      return c.json(err('rate_limited', 'Too many pushes; try again shortly.'), 429);
    }
    if (!geoIngestAuthorized(c.req.header('authorization'), token)) return c.json(err('unauthorized', 'bad or missing token'), 401);
    const body = await jsonBody(c);
    if (body === undefined) return c.json(err('invalid_json', 'Body must be JSON.'), 400);
    const parsed = parseGeoPush(body);
    if (!parsed.ok) return c.json(err('invalid_geo_weeks', parsed.error), 400);
    const stored = await upsertGeoWeeks(parsed.weeks, 'ingest');
    const weeks = parsed.weeks.map((w) => w.week);
    await audit('geo.weeks_pushed', weeks, { type: 'system' }, clientIp(c.req.raw.headers));
    return c.json({ stored, weeks });
  });
