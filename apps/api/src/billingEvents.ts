
// GET /v1/billing/events: an org's charges as a resumable feed (api/billing.ts).
//
// Two sources, one stream. billing_events holds the sandbox meters' charges
// (compute, disk, snapshots, egress, residential proxy, builds, requests,
// inference, worker storage writes). volume_billing_events holds the volume
// meter's (volumeMetering.ts, migration 0165): volumes, scratch disks and
// worker storage, one event per resource per UTC day. Both are ordered by
// (ts, id) with ts as exact microseconds, so one cursor walks both.

import { sql } from 'drizzle-orm';
import { appsOfSandboxes } from './apps/charges';
import { db } from './db/client';
import { usageMicros } from './usageSource';

type EventCursor = { us: number; id: string };

export function decodeEventCursor(raw: string): EventCursor | null {
  const m = /^(\d{1,17})\.(.{1,200})$/.exec(Buffer.from(raw, 'base64url').toString());
  return m ? { us: Number(m[1]), id: m[2] } : null;
}

const encodeEventCursor = (us: string | number, id: string) => Buffer.from(`${us}.${id}`).toString('base64url');

/** The event_type of every volume meter event; size_class names the kind
 *  (volume, volume_snapshot, scratch, worker_storage, browser_recording), as in /v1/billing/usage. */
const VOLUME_STORAGE_EVENT = 'volume.storage';

/** A volume meter event's resource. null on a sandbox meter's event. */
type BillingEventResource = {
  kind: string; id: string; name: string | null; region: string | null;
  bytes: number; started_at: string; ended_at: string; debited_micros: number;
};

/**
 * The meters too busy for billing_events_org_type_ts_idx
 * (migrations/2026-11-05-billing-events-org-type-ts-index.sql): the index
 * holds every other event type. A filter on any other type states this
 * predicate verbatim, a literal, so the planner can prove the partial index
 * applies, a prepared statement's generic plan included. inference.tokens has
 * an index of its own (billing_events_inference_org_ts_idx), reached with the
 * type as a literal; sandbox.uptime is most of an org's events, so the org's
 * (org_id, ts) range finds a page of it at once.
 */
export const TYPE_INDEX_EXCLUDES = `event_type NOT IN ('sandbox.uptime', 'inference.tokens')`;

/** The sandbox side's type filter: each type reaches an index that holds it in (ts, id) order. */
export function eventTypeFilter(eventType: string | undefined) {
  if (!eventType) return sql``;
  if (eventType === 'inference.tokens') return sql`AND be.event_type = 'inference.tokens'`;
  if (eventType === 'sandbox.uptime') return sql`AND be.event_type = 'sandbox.uptime'`;
  return sql`AND be.event_type = ${eventType} AND be.${sql.raw(TYPE_INDEX_EXCLUDES)}`;
}

/** A browser's id, owner tags and saved profile, on the events of its sandbox (`include=browser`). */
type EventBrowser = { id: string; metadata: Record<string, string>; profile_id: string | null };

/**
 * The browsers behind these sandboxes, by sandbox id: one read of browsers_sandbox_id_uniq for a
 * page (at most 500 ids). A deleted browser keeps its row, so its last charges still name it.
 * profile_id is the saved profile the browser started from, which its sandbox carries in reserved
 * metadata (api/sandboxes.ts serviceMetadataOf): a profile's charges add up to its account's.
 */
export async function browsersOfSandboxes(orgId: string, sandboxIds: string[]): Promise<Map<string, EventBrowser>> {
  const ids = [...new Set(sandboxIds)];
  if (!ids.length) return new Map();
  const rows = await db.execute(sql`
    SELECT b.id, b.sandbox_id, b.metadata, s.metadata->>'browser_profile_id' AS profile_id
      FROM browsers b LEFT JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.org_id = ${orgId} AND b.sandbox_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`) as unknown as
    { id: string; sandbox_id: string; metadata: Record<string, string> | string | null; profile_id: string | null }[];
  return new Map(Array.from(rows).map((r) => [r.sandbox_id, {
    id: r.id, metadata: (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata) ?? {}, profile_id: r.profile_id ?? null,
  }]));
}

/**
 * The org's billing events after `after`, oldest first, ordered by (ts, id) with
 * ts compared as exact microseconds. Events younger than two minutes are held
 * back: a settlement stamps ts inside its transaction, so one committing late
 * could otherwise land behind a cursor that already passed it. `browser`: each
 * event also names the browser its sandbox runs (`browser: {id, metadata, profile_id}`, null
 * for any other sandbox), so a platform bills a browser's charges to its user. `app`: likewise the
 * app its sandbox is a VM of (`app: {id, slug}`).
 */
export async function listBillingEvents(orgId: string, opts: { eventType?: string; limit: number; after: EventCursor | null; browser?: boolean; app?: boolean }) {
  const { limit } = opts;
  const rows = await db.execute(billingEventsQuery(orgId, opts)) as unknown as any[];
  const page = rows.slice(0, limit);
  const sandboxIds = page.map((r) => r.sandbox_id).filter((s): s is string => typeof s === 'string');
  const byBrowser = opts.browser ? await browsersOfSandboxes(orgId, sandboxIds) : null;
  const byApp = opts.app ? await appsOfSandboxes(orgId, sandboxIds) : null;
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
      resource: r.resource ? resourceOf(typeof r.resource === 'string' ? JSON.parse(r.resource) : r.resource) : null,
      ...(byBrowser ? { browser: (r.sandbox_id && byBrowser.get(r.sandbox_id)) || null } : {}),
      ...(byApp ? { app: (r.sandbox_id && byApp.get(r.sandbox_id)) || null } : {}),
    })),
    next_cursor: rows.length > limit ? encodeEventCursor(page[page.length - 1].ts_us, page[page.length - 1].id) : null,
  };
}

/** The feed's one statement (listBillingEvents): exported so its plan can be tested. */
export function billingEventsQuery(orgId: string, opts: { eventType?: string; limit: number; after: EventCursor | null }) {
  const { eventType, limit, after } = opts;
  const window = (alias: string) => {
    const ts = sql.raw(`${alias}.ts`);
    const id = sql.raw(`${alias}.id`);
    return sql`${ts} < now() - interval '2 minutes'
       ${after ? sql`AND ${ts} >= to_timestamp(${after.us}::float8 / 1000000) - interval '1 millisecond'
                   AND ((EXTRACT(EPOCH FROM ${ts}) * 1000000)::bigint, ${id}) > (${after.us}::bigint, ${after.id})` : sql``}`;
  };
  const sandboxSide = !eventType || eventType !== VOLUME_STORAGE_EVENT;
  const volumeSide = !eventType || eventType === VOLUME_STORAGE_EVENT;
  const parts = [];
  if (sandboxSide) parts.push(sql`(
    SELECT be.id, be.sandbox_id, be.event_type, be.size_class, be.quantity::float8 AS quantity, be.unit_price_micros::float8 AS unit_price_micros,
           ${usageMicros('be')}::float8 AS amount_micros,
           (EXTRACT(EPOCH FROM be.ts) * 1000000)::bigint AS ts_us, be.ts,
           NULL::jsonb AS resource
      FROM billing_events be
     WHERE be.org_id = ${orgId} AND ${window('be')}
       ${eventTypeFilter(eventType)}
     ORDER BY be.ts, be.id
     LIMIT ${limit + 1})`);
  if (volumeSide) parts.push(sql`(
    SELECT ve.id, CASE WHEN ve.resource_kind = 'scratch' THEN ve.resource_id END AS sandbox_id,
           ${VOLUME_STORAGE_EVENT}::text AS event_type, ve.resource_kind AS size_class,
           ve.gib_hours::float8 AS quantity, ve.unit_price_micros::float8 AS unit_price_micros,
           ve.amount_micros::float8 AS amount_micros,
           (EXTRACT(EPOCH FROM ve.ts) * 1000000)::bigint AS ts_us, ve.ts,
           jsonb_build_object('kind', ve.resource_kind, 'id', ve.resource_id, 'name', ve.resource_name, 'region', ve.region,
             'bytes', ve.billable_bytes, 'started_at', ve.started_at, 'ended_at', ve.ended_at,
             'debited_micros', ve.debited_micros) AS resource
      FROM volume_billing_events ve
     WHERE ve.org_id = ${orgId} AND ${window('ve')}
     ORDER BY ve.ts, ve.id
     LIMIT ${limit + 1})`);
  return sql`
    SELECT * FROM (${sql.join(parts, sql` UNION ALL `)}) e
     ORDER BY e.ts_us, e.id
     LIMIT ${limit + 1}`;
}

function resourceOf(j: any): BillingEventResource {
  return {
    kind: String(j.kind), id: String(j.id), name: j.name ?? null, region: j.region ?? null,
    bytes: Number(j.bytes), started_at: new Date(j.started_at).toISOString(), ended_at: new Date(j.ended_at).toISOString(),
    debited_micros: Number(j.debited_micros),
  };
}
