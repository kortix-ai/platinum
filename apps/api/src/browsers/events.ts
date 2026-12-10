// Browser lifecycle events: what a platform customer reacts to without polling.
//
// recordBrowserEvent() is called by browsers/service.ts where a state change is decided: the
// create's sandbox exists (created), Chromium answers (ready), the create failed (failed), a
// pause, a resume, a delete. Each call writes one browser_events row (browsers/eventSchema.ts)
// and hands the same object to the org's webhooks through webhookEmitter.ts: the existing
// subscriptions, x-pt-signature HMAC, delivery rows and retry ladder, unchanged. A webhook's
// `data` is exactly one item of the events list, so a receiver can mix the two.
//
// seq is 1, 2, 3… per browser, assigned by the INSERT itself (the browser's highest seq plus one,
// under the (browser_id, seq) unique key; a concurrent writer for the same browser loses the key
// and takes the next number). Deliveries run concurrently and retry on their own schedule, so they
// can arrive out of order: seq orders them, and a gap tells the receiver to read the list.
//
// Reads show the last BROWSER_EVENTS_RETENTION_DAYS. The prune deletes older rows but keeps a
// live browser's newest one, so its next seq still follows it.
//
// Never throws and never fails the operation it describes: the row is written after the state
// change committed, and a failed write is logged and dropped.
//
// The org-wide list holds back its newest EVENTS_SETTLE_MS. occurred_at is stamped when the
// INSERT runs, but the row becomes visible when it commits, so a row stamped earlier can commit
// after one stamped later. A reader that tails the list from the last row it saw (since or a
// cursor) would step past the late one for good. An insert commits within moments of its stamp,
// so once a row is older than the window every row stamped before it has committed too, and the
// list never shows a later row before an earlier one. A browser's own list shows rows at once,
// in seq order (see "reads" below), and a gap in seq says one is missing.

import { and, asc, eq, gte, isNull, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { orgScope } from '../api/_helpers';
import { publicRegionForDatacenter } from '../regions';
import { fireWebhook, WEBHOOK_EVENTS, type WebhookEvent } from '../webhookEmitter';
import type { AuthCtx } from '../auth';
import { browserEvents } from './eventSchema';
import { browsers } from './schema';

export type BrowserEventType = Extract<WebhookEvent, `browser.${string}`>;
export const BROWSER_EVENT_TYPES = WEBHOOK_EVENTS.filter((e): e is BrowserEventType => e.startsWith('browser.'));

export const BROWSER_EVENTS_RETENTION_DAYS = 7;
const RETENTION_MS = BROWSER_EVENTS_RETENTION_DAYS * 86_400_000;

/** One event, as the list returns it and as a webhook's `data`. `reason` only on browser.failed. */
export type BrowserEvent = {
  id: string; type: BrowserEventType; browser_id: string; org_id: string; status: string;
  sandbox_id: string | null; region: string | null; seq: number; occurred_at: string; reason?: string;
};

type Row = typeof browserEvents.$inferSelect;
function item(r: Row): BrowserEvent {
  return {
    id: r.id, type: r.type as BrowserEventType, browser_id: r.browserId, org_id: r.orgId, status: r.status,
    sandbox_id: r.sandboxId, region: publicRegionForDatacenter(r.region), seq: r.seq,
    occurred_at: r.occurredAt.toISOString(), ...(r.reason !== null ? { reason: r.reason } : {}),
  };
}

/** An event row as a statement returns it (json_agg of browser_events): warmPool.ts claimPooled records a
 *  claim's events with the claim itself. */
export type RawBrowserEvent = {
  id: string; org_id: string; browser_id: string; seq: number; type: string; status: string;
  sandbox_id: string | null; region: string | null; reason: string | null; occurred_at: string;
};

/** Events another statement recorded (committed), sent to the org's webhooks as recordBrowserEvent sends its own. */
export function announceBrowserEvents(rows: RawBrowserEvent[]): BrowserEvent[] {
  return rows.map((r) => {
    const ev = item({
      id: r.id, orgId: r.org_id, browserId: r.browser_id, seq: Number(r.seq), type: r.type, status: r.status,
      sandboxId: r.sandbox_id, region: r.region, reason: r.reason, occurredAt: new Date(r.occurred_at),
    } as Row);
    fireWebhook(ev.org_id, ev.type, ev);
    return ev;
  });
}

/** How often a writer retries after losing the (browser_id, seq) key to a concurrent one. */
const SEQ_ATTEMPTS = 5;

/**
 * The INSERT recordBrowserEvent sends: one event of the browser, its seq the browser's highest plus one,
 * its org, sandbox and region read off the browser row; RETURNING the row (RawBrowserEvent). Nothing when
 * the browser is pooled (or gone), or when `onlyIf` does not hold. For a caller that records the event in
 * its own transaction (service.ts claimFromPool's fast hand-out) and then sends what committed with
 * announceBrowserEvents.
 */
export function browserEventInsert(browserId: string, type: BrowserEventType, status: string, reason?: string, onlyIf?: SQL) {
  const id = `bev_${ulid()}`;
  return sql`
        INSERT INTO browser_events (id, org_id, browser_id, seq, type, status, sandbox_id, region, reason, occurred_at)
        SELECT ${id}, b.org_id, b.id,
               COALESCE((SELECT max(e.seq) FROM browser_events e WHERE e.browser_id = b.id), 0) + 1,
               ${type}, ${status}, b.sandbox_id, COALESCE(s.region, b.region), ${reason ?? null},
               date_trunc('milliseconds', clock_timestamp())
          FROM browsers b LEFT JOIN sandboxes s ON s.id = b.sandbox_id
         -- A pooled browser (warmPool.ts) is no caller's yet: its org hears of it from its claim on.
         WHERE b.id = ${browserId} AND b.pool_key IS NULL${onlyIf ? sql` AND (${onlyIf})` : sql``}
        RETURNING id, org_id, browser_id, seq, type, status, sandbox_id, region, reason, occurred_at
      `;
}

/**
 * Record one lifecycle event of a browser and send it to the org's webhooks. `status` is the
 * browser's status at this point, `reason` why it failed. The org, sandbox and region are read
 * off the browser row in the same statement. Null when nothing was written (no such browser, or
 * the write failed, which is logged).
 */
export async function recordBrowserEvent(
  browserId: string, type: BrowserEventType, status: string, reason?: string,
): Promise<BrowserEvent | null> {
  maybePrune();
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = await db.execute(browserEventInsert(browserId, type, status, reason)) as unknown as Record<string, any>[];
      const r = rows[0];
      if (!r) return null;
      const ev = item({
        id: r.id, orgId: r.org_id, browserId: r.browser_id, seq: Number(r.seq), type: r.type, status: r.status,
        sandboxId: r.sandbox_id, region: r.region, reason: r.reason, occurredAt: new Date(r.occurred_at),
      });
      fireWebhook(ev.org_id, type, ev);
      return ev;
    } catch (e: any) {
      if ((e?.code ?? e?.cause?.code) === '23505' && attempt < SEQ_ATTEMPTS) continue;
      console.warn(`[browsers] event ${type} for ${browserId} not recorded: ${e?.message ?? e}`);
      return null;
    }
  }
}

// ── reads ───────────────────────────────────────────────────────────────────

export const EVENTS_LIMIT_DEFAULT = 50;
export const EVENTS_LIMIT_MAX = 200;
/** How far behind now the org-wide list stops (see the head of this file). */
export const EVENTS_SETTLE_MS = 5000;

// Both lists are ordered by (occurred_at, seq, id). occurred_at is stamped to the millisecond,
// so two events of one browser can share it, and the id (a ULID) is not ordered within a
// millisecond: seq breaks that tie, so a browser's events always come in seq order. That holds
// because a browser's insert with the next seq only succeeds after the one before it committed
// (the (browser_id, seq) key), so its stamp is never earlier. The id breaks the remaining ties,
// between browsers, so the order is total and a cursor names one position exactly.

/** An opaque position: the last event a page returned, as (occurred_at, seq, id). */
export type EventCursor = { at: Date; seq: number; id: string };
export function encodeCursor(c: EventCursor): string {
  return Buffer.from(`${c.at.toISOString()}|${c.seq}|${c.id}`).toString('base64url');
}
/** Null for anything this module did not hand out. */
export function decodeCursor(s: string): EventCursor | null {
  const [at, seq, id, extra] = Buffer.from(s, 'base64url').toString().split('|');
  if (extra !== undefined || !id || !/^bev_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return null;
  if (!seq || !/^[1-9][0-9]{0,9}$/.test(seq) || Number(seq) > 2_147_483_647) return null;
  const d = new Date(at ?? '');
  return Number.isNaN(d.getTime()) ? null : { at: d, seq: Number(seq), id };
}

/**
 * One page of the caller's browser events, oldest first: the org's, or one browser's when
 * `browserId` is given (the route checks that the browser is the caller's first). Never older
 * than the retention, nor than `since`; after `cursor` when given. The org's list stops
 * EVENTS_SETTLE_MS before the database's now, so it never shows a row before an earlier one.
 */
export async function listBrowserEvents(auth: AuthCtx, opts: {
  browserId?: string; since?: Date | null; cursor?: EventCursor | null; limit: number;
}): Promise<{ rows: BrowserEvent[]; has_more: boolean; next_cursor: string | null }> {
  maybePrune();
  const floor = new Date(Date.now() - RETENTION_MS);
  const from = opts.since && opts.since > floor ? opts.since : floor;
  const where = and(
    orgScope(auth, browserEvents),
    opts.browserId ? eq(browserEvents.browserId, opts.browserId) : undefined,
    gte(browserEvents.occurredAt, from),
    // The database's clock, which stamped the rows.
    opts.browserId ? undefined : sql`${browserEvents.occurredAt} < now() - make_interval(secs => ${EVENTS_SETTLE_MS / 1000})`,
    opts.cursor
      ? sql`(${browserEvents.occurredAt}, ${browserEvents.seq}, ${browserEvents.id}) > (${opts.cursor.at.toISOString()}::timestamptz, ${opts.cursor.seq}::int, ${opts.cursor.id})`
      : undefined,
  );
  const rows = await db.select().from(browserEvents).where(where)
    .orderBy(asc(browserEvents.occurredAt), asc(browserEvents.seq), asc(browserEvents.id)).limit(opts.limit + 1);
  const page = rows.slice(0, opts.limit);
  const last = page[page.length - 1];
  const hasMore = rows.length > opts.limit;
  return {
    rows: page.map(item), has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ at: last.occurredAt, seq: last.seq, id: last.id }) : null,
  };
}

/** Whether the browser is the caller's (deleted ones included: their events stay readable). */
export async function browserVisible(auth: AuthCtx, id: string): Promise<boolean> {
  const [r] = await db.select({ id: browsers.id }).from(browsers)
    // A pooled browser (warmPool.ts) is no caller's until a create claims it.
    .where(and(eq(browsers.id, id), orgScope(auth, browsers), isNull(browsers.poolKey))).limit(1);
  return !!r;
}

// ── retention ───────────────────────────────────────────────────────────────

const PRUNE_EVERY_MS = 60 * 60_000;
export const PRUNE_BATCH = 5000;
/** How long one prune keeps taking batches; the next hour's prune takes the rest. */
const PRUNE_BUDGET_MS = 20_000;
let lastPrune = 0;

/** At most once an hour per process, from whichever read or write comes first; never awaited. */
function maybePrune(now = Date.now()): void {
  if (now - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = now;
  pruneBrowserEvents().catch((e) => console.warn(`[browsers] event prune: ${(e as Error).message}`));
}

/**
 * Delete events past the retention, in batches of PRUNE_BATCH, until a batch comes back short
 * or PRUNE_BUDGET_MS is spent: one batch an hour would fall behind for good once more than
 * PRUNE_BATCH rows an hour age out. A browser's newest event stays while the browser is not
 * deleted: the next seq is its seq plus one. Event rows only; the browsers rows are read, never
 * written. Returns how many rows went.
 */
export async function pruneBrowserEvents(retentionDays = BROWSER_EVENTS_RETENTION_DAYS): Promise<number> {
  const end = Date.now() + PRUNE_BUDGET_MS;
  let total = 0;
  for (;;) {
    const rows = await db.execute(sql`
      DELETE FROM browser_events WHERE id IN (
        SELECT e.id FROM browser_events e
         WHERE e.occurred_at < now() - make_interval(days => ${retentionDays})
           AND (EXISTS (SELECT 1 FROM browser_events n WHERE n.browser_id = e.browser_id AND n.seq > e.seq)
                OR EXISTS (SELECT 1 FROM browsers b WHERE b.id = e.browser_id AND b.deleted_at IS NOT NULL))
         LIMIT ${PRUNE_BATCH})
      RETURNING id
    `) as unknown as unknown[];
    total += rows.length;
    if (rows.length < PRUNE_BATCH || Date.now() >= end) return total;
  }
}

export function __resetBrowserEventsPruneForTests(at = 0): void { lastPrune = at; }
