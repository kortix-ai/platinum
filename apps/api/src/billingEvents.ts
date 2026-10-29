// GET /v1/billing/events: an org's charges as a resumable feed (api/billing.ts).

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { usageMicros } from './usageSource';

export type EventCursor = { us: number; id: string };

export function decodeEventCursor(raw: string): EventCursor | null {
  const m = /^(\d{1,17})\.(.{1,200})$/.exec(Buffer.from(raw, 'base64url').toString());
  return m ? { us: Number(m[1]), id: m[2] } : null;
}

const encodeEventCursor = (us: string | number, id: string) => Buffer.from(`${us}.${id}`).toString('base64url');

/**
 * The org's billing events after `after`, oldest first, ordered by (ts, id) with
 * ts compared as exact microseconds. Events younger than two minutes are held
 * back: a settlement stamps ts inside its transaction, so one committing late
 * could otherwise land behind a cursor that already passed it.
 */
export async function listBillingEvents(orgId: string, opts: { eventType?: string; limit: number; after: EventCursor | null }) {
  const { eventType, limit, after } = opts;
  const rows = await db.execute(sql`
    SELECT id, sandbox_id, event_type, size_class, quantity, unit_price_micros,
           ${usageMicros()}::float8 AS amount_micros,
           (EXTRACT(EPOCH FROM ts) * 1000000)::bigint AS ts_us, ts
      FROM billing_events
     WHERE org_id = ${orgId}
       AND ts < now() - interval '2 minutes'
       ${eventType ? sql`AND event_type = ${eventType}` : sql``}
       ${after ? sql`AND ts >= to_timestamp(${after.us}::float8 / 1000000) - interval '1 millisecond'
                   AND ((EXTRACT(EPOCH FROM ts) * 1000000)::bigint, id) > (${after.us}::bigint, ${after.id})` : sql``}
     ORDER BY ts, id
     LIMIT ${limit + 1}`) as unknown as any[];
  const page = rows.slice(0, limit);
  return {
    events: page.map((r) => ({
      id: String(r.id),
      cursor: encodeEventCursor(r.ts_us, r.id),
      sandbox_id: r.sandbox_id as string | null,
      event_type: String(r.event_type),
      size_class: r.size_class as string | null,
      quantity: Number(r.quantity),
      unit_price_micros: Number(r.unit_price_micros),
      amount_micros: Math.round(Number(r.amount_micros)),
      ts: new Date(r.ts).toISOString(),
    })),
    next_cursor: rows.length > limit ? encodeEventCursor(page[page.length - 1].ts_us, page[page.length - 1].id) : null,
  };
}
