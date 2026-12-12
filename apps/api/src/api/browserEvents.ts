// GET /v1/browsers/events and GET /v1/browsers/:id/events: the last 7 days of browser lifecycle
// events (browsers/events.ts), oldest first, one keyset page at a time. The catch-up read beside
// the browser.* webhooks: a receiver that missed a delivery, or saw a gap in a browser's seq,
// reads from its last position. Mounted in api/browsers.ts before /:id, so /events is never
// read as a browser id. This region's browsers only, like GET /v1/browsers.
//
// browsers/events.ts is loaded in the handler, not at the top: it pulls in the webhook emitter,
// the database and config, and importing api/browsers.ts must keep needing only browsersEnabled
// from ../config (route tests mock it that narrowly).

import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import type { EventCursor } from '../browsers/events';

type Events = typeof import('../browsers/events');
type Page = { limit: number; since: Date | null; cursor: EventCursor | null };

/** limit, since and cursor from the query, or the 400 to answer. */
function pageQuery(c: any, { EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MAX, decodeCursor }: Events): Page | { error: string } {
  const rawLimit = c.req.query('limit');
  const limit = rawLimit === undefined ? EVENTS_LIMIT_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_LIMIT_MAX) return { error: `limit: an integer from 1 to ${EVENTS_LIMIT_MAX}` };
  const rawSince = c.req.query('since');
  let since: Date | null = null;
  if (rawSince !== undefined) {
    since = new Date(rawSince);
    if (!rawSince || Number.isNaN(since.getTime())) return { error: 'since: an ISO 8601 timestamp' };
  }
  const rawCursor = c.req.query('cursor');
  let cursor: EventCursor | null = null;
  if (rawCursor !== undefined) {
    cursor = decodeCursor(rawCursor);
    if (!cursor) return { error: 'cursor: pass next_cursor from an earlier page unchanged' };
  }
  return { limit, since, cursor };
}

async function page(c: any, ev: Events, browserId?: string) {
  const q = pageQuery(c, ev);
  if ('error' in q) return c.json({ error: q.error, code: 'bad_request' }, 400);
  const out = await ev.listBrowserEvents(c.get('auth') as AuthCtx, { browserId, ...q });
  return c.json({ ...out, retention_days: ev.BROWSER_EVENTS_RETENTION_DAYS });
}

export const browserEventsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/events', async (c) => page(c, await import('../browsers/events')))
  .get('/:id/events', async (c) => {
    const ev = await import('../browsers/events');
    const id = c.req.param('id');
    // Another org's browser and a browser that never existed answer alike.
    if (!await ev.browserVisible(c.get('auth'), id)) return c.json({ error: 'browser not found', code: 'not_found' }, 404);
    return page(c, ev, id);
  });
