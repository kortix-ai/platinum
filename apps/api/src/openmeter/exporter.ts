// Delivery of captured shadow usage to the external aggregator.
//
// The exporter may lose, delay, or duplicate deliveries without any effect on
// native billing. It must never mutate a balance, a ledger row, or an
// enforcement decision, and an aggregator outage must never change what
// Platinum charges.

import { sql, type SQL } from 'drizzle-orm';
import { cfgBool, cfgNumber, K } from '../config';
import { setBacklogEstimate } from './capture';

const HTTP_TIMEOUT_MS = 15_000;
// The lease must outlast the HTTP call. If it expired first, a slow acceptance
// could land after another worker had already re-claimed and re-sent the batch.
const LEASE_MS = 60_000;
const BACKOFF_CAP_MS = 300_000;
const SAMPLE_MS = 30_000;
// Margin under the aggregator's deduplication window. Inside it a resend is
// idempotent; past it the aggregator has forgotten the id and a resend is a
// silent double count, so the row is held back for a human instead.
const DEDUP_MARGIN_MS = 2 * 24 * 3600_000;

export type ExporterDeps = {
  db: { execute: (q: any) => Promise<any> };
  endpoint: () => string | null;
  token: () => string | null;
  now: () => number;
  fetch: typeof fetch;
  dedupWindowMs: () => number;
};

/** Outcome classes. The distinction that matters is DEFINITIVE (this payload is
 *  not acceptable, and never will be) versus UNKNOWN (the aggregator's state is
 *  unknown to us). Only definitive per-row rejections may ever advance
 *  `attempt` toward quarantine; treating an outage as a row's fault would
 *  quarantine an entire backlog for something no row did wrong. */
export type SendOutcome =
  | { kind: 'accepted' }
  | { kind: 'rejected'; status: number; detail: string }
  | { kind: 'unknown'; detail: string }
  | { kind: 'throttled'; retryAfterMs: number }
  | { kind: 'too_large' }
  | { kind: 'unauthorized'; status: number };

export function classify(status: number, retryAfter: string | null, body = ''): SendOutcome {
  const detail = body ? `http ${status}: ${body.slice(0, 300)}` : `http ${status}`;
  if (status === 204 || status === 200 || status === 201) return { kind: 'accepted' };
  if (status === 429) {
    const s = retryAfter ? Number(retryAfter) : NaN;
    return { kind: 'throttled', retryAfterMs: Number.isFinite(s) && s >= 0 ? s * 1000 : 30_000 };
  }
  if (status === 413) return { kind: 'too_large' };
  if (status === 401 || status === 403) return { kind: 'unauthorized', status };
  // 5xx is UNKNOWN, not a rejection: the aggregator may have produced to its
  // log and then failed to answer.
  if (status >= 500) return { kind: 'unknown', detail };
  // The rejection reason lives in the response body, not the status. A
  // quarantined row that only records "http 400" tells an operator nothing
  // about which field the aggregator refused, and quarantine is exactly the
  // state a human has to resolve by hand.
  if (status >= 400) return { kind: 'rejected', status, detail };
  return { kind: 'unknown', detail };
}

/** Bind an id list as a real parameter list.
 *
 * `= ANY(${ids})` looks right and is not: a JS array reaches the driver as one
 * scalar and Postgres rejects it as a malformed array literal, which only shows
 * up on the paths that batch ids -- exactly the outage and retry paths. */
function idList(ids: string[]): SQL {
  return sql.join(ids.map(id => sql`${id}`), sql`, `);
}

export function backoffMs(attempt: number): number {
  const base = Math.min(BACKOFF_CAP_MS, 1000 * 2 ** Math.min(attempt, 9));
  // Jitter, so a fleet that failed together does not retry together.
  return Math.round(base / 2 + Math.random() * (base / 2));
}

export type OutboxRow = {
  id: string; org_id: string; quantity: number; attempt: number;
  payload: any; first_sent_at: string | null;
};

/** Claim due work. `FOR UPDATE SKIP LOCKED` plus a lease makes concurrent
 *  exporters safe without assuming a single writer -- blue-green rollout runs
 *  two control planes briefly, so single-writer must never be assumed.
 *
 *  Rows are taken oldest-first but round-robin across organizations, so a
 *  tenant whose rows keep failing cannot occupy every slot and starve the rest. */
export async function claimBatch(deps: ExporterDeps, owner: string, limit: number): Promise<OutboxRow[]> {
  const rows = await deps.db.execute(sql`
    WITH due AS (
      SELECT id, org_id,
             row_number() OVER (PARTITION BY org_id ORDER BY available_at, created_at) AS rn,
             available_at, created_at
        FROM billing_usage_outbox
       WHERE (state = 'pending' AND available_at <= now())
          OR (state = 'delivering' AND lease_expires_at < now())
    ), fair AS (
      -- SKIP LOCKED, not a plain lock: a second exporter must move on to other
      -- work rather than block behind the first and then re-evaluate onto the
      -- same rows. Blue-green rollout runs two control planes at once.
      SELECT id FROM billing_usage_outbox
       WHERE id IN (SELECT id FROM due ORDER BY rn, available_at, created_at LIMIT ${limit})
       FOR UPDATE SKIP LOCKED
    )
    UPDATE billing_usage_outbox o
       SET state = 'delivering', lease_owner = ${owner},
           lease_expires_at = now() + ${LEASE_MS / 1000} * interval '1 second',
           first_sent_at = COALESCE(o.first_sent_at, now()), updated_at = now()
     WHERE o.id IN (SELECT id FROM fair)
    RETURNING o.id, o.org_id, o.quantity, o.attempt, o.payload, o.first_sent_at`);
  return rows as unknown as OutboxRow[];
}

/** POST one batch. Returns the transport outcome only: acceptance here means
 *  the aggregator took the bytes, NOT that the quantity is queryable yet, and
 *  not even that it will ever aggregate -- a value it cannot parse is accepted
 *  and then dropped during aggregation. Only reconciliation proves arrival. */
export async function sendBatch(deps: ExporterDeps, events: any[]): Promise<SendOutcome> {
  const endpoint = deps.endpoint();
  if (!endpoint) return { kind: 'unknown', detail: 'no endpoint configured' };
  const token = deps.token();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await deps.fetch(`${endpoint.replace(/\/$/, '')}/api/v1/events`, {
      method: 'POST', signal: ctrl.signal,
      headers: {
        'content-type': events.length === 1 ? 'application/cloudevents+json' : 'application/cloudevents-batch+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(events.length === 1 ? events[0] : events),
    });
    // Only read a body we intend to use: a rejection needs its reason, and
    // acceptance is a 204 with nothing in it.
    const body = res.status >= 400 && res.status !== 429 ? await res.text().catch(() => '') : '';
    return classify(res.status, res.headers.get('retry-after'), body);
  } catch (e: any) {
    // Timeout, reset, DNS failure, black hole. The aggregator may or may not
    // have the bytes; that is precisely the unknown case.
    return { kind: 'unknown', detail: String(e?.name || e?.message || e).slice(0, 200) };
  } finally { clearTimeout(timer); }
}

export async function markDelivered(deps: ExporterDeps, owner: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  // Conditional on still holding the lease. A slow acceptance that arrives
  // after takeover must not mark rows another worker is mid-flight on.
  const r: any = await deps.db.execute(sql`UPDATE billing_usage_outbox
    SET state = 'delivered', delivered_at = now(), lease_owner = NULL,
        lease_expires_at = NULL, last_error = NULL, updated_at = now()
    WHERE id IN (${idList(ids)}) AND lease_owner = ${owner} AND state = 'delivering'`);
  return r?.count ?? r?.rowCount ?? 0;
}

/** Release without blame. Used for every UNKNOWN outcome: the rows go back to
 *  pending with a backoff and `attempt` deliberately does not advance, so an
 *  outage of any length cannot quarantine work. The bound on an outage is the
 *  backlog ceiling, not an attempt counter. */
export async function releaseUnknown(deps: ExporterDeps, owner: string, ids: string[], detail: string, attempt: number): Promise<void> {
  if (!ids.length) return;
  await deps.db.execute(sql`UPDATE billing_usage_outbox
    SET state = 'pending', lease_owner = NULL, lease_expires_at = NULL,
        last_error = ${detail.slice(0, 500)},
        available_at = now() + ${backoffMs(attempt) / 1000} * interval '1 second',
        updated_at = now()
    WHERE id IN (${idList(ids)}) AND lease_owner = ${owner}`);
}

/** A payload the aggregator will never accept. Retained and replayable; never
 *  deleted, and never allowed to block the tenants around it. */
export async function quarantine(deps: ExporterDeps, owner: string, id: string, reason: string): Promise<void> {
  await deps.db.execute(sql`UPDATE billing_usage_outbox
    SET state = 'quarantined', attempt = attempt + 1, last_error = ${reason.slice(0, 500)},
        lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE id = ${id} AND lease_owner = ${owner}`);
}

/** Refresh the capture-side backlog gauge. Runs off the settlement connection. */
export async function sampleBacklog(deps: ExporterDeps): Promise<number> {
  const [row]: any = await deps.db.execute(sql`SELECT count(*)::bigint AS n
    FROM billing_usage_outbox WHERE state <> 'delivered'`) as any[];
  const n = Number(row?.n ?? 0);
  setBacklogEstimate(n);
  return n;
}

export function beyondDedupWindow(deps: ExporterDeps, row: OutboxRow): boolean {
  if (!row.first_sent_at) return false;
  const age = deps.now() - new Date(row.first_sent_at).getTime();
  return age > deps.dedupWindowMs() - DEDUP_MARGIN_MS;
}

export type TickResult = { claimed: number; delivered: number; quarantined: number; deferred: number; throttledMs: number };

/** One delivery pass. */
export async function exportTick(deps: ExporterDeps, owner: string): Promise<TickResult> {
  const out: TickResult = { claimed: 0, delivered: 0, quarantined: 0, deferred: 0, throttledMs: 0 };
  if (!cfgBool(K.USAGE_EXPORT_DELIVERY_ENABLED)) return out;
  const limit = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_BATCH_SIZE)));
  const rows = await claimBatch(deps, owner, limit);
  out.claimed = rows.length;
  if (!rows.length) return out;

  // Hold back anything whose first send is old enough that a resend would no
  // longer be deduplicated. Sending it would silently double the aggregate.
  const stale = rows.filter(r => beyondDedupWindow(deps, r));
  for (const r of stale) { await quarantine(deps, owner, r.id, 'dedup_window_exceeded'); out.quarantined++; }
  const live = rows.filter(r => !beyondDedupWindow(deps, r));
  if (!live.length) return out;

  const res = await sendBatch(deps, live.map(r => r.payload));
  if (res.kind === 'accepted') {
    out.delivered = await markDelivered(deps, owner, live.map(r => r.id));
    return out;
  }
  if (res.kind === 'throttled') {
    await releaseUnknown(deps, owner, live.map(r => r.id), 'throttled', 0);
    out.throttledMs = res.retryAfterMs; out.deferred = live.length; return out;
  }
  if (res.kind === 'unauthorized') {
    // An operator configuration error, not the rows' fault. Leave every row
    // untouched so nothing burns attempts while credentials are wrong.
    await releaseUnknown(deps, owner, live.map(r => r.id), `unauthorized ${res.status}`, 0);
    out.deferred = live.length; return out;
  }
  if (res.kind === 'unknown') {
    for (const r of live) await releaseUnknown(deps, owner, [r.id], res.detail, r.attempt);
    out.deferred = live.length; return out;
  }
  if (res.kind === 'too_large') {
    if (live.length === 1) { await quarantine(deps, owner, live[0]!.id, 'payload too large'); out.quarantined++; return out; }
    await releaseUnknown(deps, owner, live.map(r => r.id), 'batch too large', 0);
    out.deferred = live.length; return out;
  }

  // Definitive batch rejection with no itemisation. Verified against the pinned
  // release: one malformed event fails the whole batch and nothing in it is
  // stored. Bisecting by resending singly is what stops one poison row from
  // blocking every healthy tenant that shared its batch. Safe to resend because
  // ids are stable and ingest is deduplicated.
  if (live.length === 1) {
    await quarantine(deps, owner, live[0]!.id, res.detail);
    out.quarantined++; return out;
  }
  for (const r of live) {
    const single = await sendBatch(deps, [r.payload]);
    if (single.kind === 'accepted') { out.delivered += await markDelivered(deps, owner, [r.id]); }
    else if (single.kind === 'rejected') { await quarantine(deps, owner, r.id, single.detail); out.quarantined++; }
    else { await releaseUnknown(deps, owner, [r.id], 'bisect: ' + JSON.stringify(single), r.attempt); out.deferred++; }
  }
  return out;
}
