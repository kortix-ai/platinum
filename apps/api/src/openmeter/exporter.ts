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
// Capped at a minute, not five. The counter this escalates on is a TRANSPORT
// deferral, so the cap is also the longest a recovered aggregator can stay
// unnoticed -- and a five-minute blind spot on a pipeline whose own visibility
// watermark is two minutes is the wrong trade. At the cap one process retries
// a dead aggregator about once a minute instead of the flat once a second the
// un-escalating version managed.
const BACKOFF_CAP_MS = 60_000;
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
  /** How many times an UNKNOWN outcome has handed this row back. Separate from
   *  `attempt`, which counts definitive rejections and drives quarantine: an
   *  outage must never quarantine anything, but it must still back off. */
  defer_count: number;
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
      --
      -- THE PREDICATE IS REPEATED HERE, AND THAT IS THE POINT. The due set is
      -- evaluated once, from this statement's snapshot. This subquery then
      -- LOCKS the row, which under READ COMMITTED re-reads whatever version is
      -- current -- and with only an id membership test it would happily lock a
      -- row that another exporter claimed and committed in the interval, whose
      -- lease is live and whose payload is on the wire right now. Measured with
      -- three exporters draining one 60,000-row outbox: 62,800 claims for
      -- 60,000 rows, i.e. 4.7 % sent twice. Nothing was double counted, because
      -- ids are stable and ingest is deduplicated -- but it was duplicate
      -- traffic charged to the aggregator, and a lease that did not mean what
      -- it says. Restating the condition makes the lock and the selection agree
      -- about the same version of the row.
      SELECT id FROM billing_usage_outbox
       WHERE id IN (SELECT id FROM due ORDER BY rn, available_at, created_at LIMIT ${limit})
         AND ((state = 'pending' AND available_at <= now())
           OR (state = 'delivering' AND lease_expires_at < now()))
       FOR UPDATE SKIP LOCKED
    )
    UPDATE billing_usage_outbox o
       SET state = 'delivering', lease_owner = ${owner},
           lease_expires_at = now() + ${LEASE_MS / 1000} * interval '1 second',
           first_sent_at = COALESCE(o.first_sent_at, now()), updated_at = now()
     WHERE o.id IN (SELECT id FROM fair)
    RETURNING o.id, o.org_id, o.quantity, o.attempt, o.defer_count, o.payload, o.first_sent_at`);
  return (rows as unknown as OutboxRow[]).map(r => ({ ...r, defer_count: Number(r.defer_count ?? 0) }));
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
        lease_expires_at = NULL, last_error = NULL, defer_count = 0, updated_at = now()
    WHERE id IN (${idList(ids)}) AND lease_owner = ${owner} AND state = 'delivering'`);
  return r?.count ?? r?.rowCount ?? 0;
}

/** Release without blame. Used for every UNKNOWN outcome: the rows go back to
 *  pending with a backoff and `attempt` deliberately does not advance, so an
 *  outage of any length cannot quarantine work. The bound on an outage is the
 *  backlog ceiling, not an attempt counter.
 *
 * ── THE BACKOFF HAS TO ESCALATE ON SOMETHING ───────────────────────────────
 *
 * It used to be computed from `attempt`, which by that very rule never advances
 * on a transport failure. So every release during an outage computed
 * `backoffMs(0)` -- half a second to a second -- and the exporter hammered a
 * dead aggregator at roughly one round trip per second per process for the
 * whole outage, with the exponential curve above it never entered. `defer_count`
 * is the counter that does advance for this, and it is reset on delivery so a
 * recovered row starts fresh.
 *
 * Grouped by counter rather than issued per row: the counter saturates at 9, so
 * this is at most ten statements for any batch size. */
export async function releaseUnknown(deps: ExporterDeps, owner: string, rows: OutboxRow[], detail: string): Promise<void> {
  if (!rows.length) return;
  const byCount = new Map<number, string[]>();
  for (const r of rows) {
    // The row's CURRENT counter, so the FIRST deferral of a healthy row still
    // waits under a second: a single dropped request should not cost the same
    // as a sustained outage.
    const n = Math.max(0, Math.min(9, Math.round(Number(r.defer_count ?? 0))));
    (byCount.get(n) ?? byCount.set(n, []).get(n)!).push(r.id);
  }
  for (const [n, ids] of byCount) {
    await deps.db.execute(sql`UPDATE billing_usage_outbox
      SET state = 'pending', lease_owner = NULL, lease_expires_at = NULL,
          last_error = ${detail.slice(0, 500)},
          defer_count = billing_usage_outbox.defer_count + 1,
          available_at = now() + ${backoffMs(n) / 1000} * interval '1 second',
          updated_at = now()
      WHERE id IN (${idList(ids)}) AND lease_owner = ${owner}`);
  }
}

/** A payload the aggregator will never accept. Retained and replayable; never
 *  deleted, and never allowed to block the tenants around it. */
export async function quarantine(deps: ExporterDeps, owner: string, id: string, reason: string): Promise<void> {
  await deps.db.execute(sql`UPDATE billing_usage_outbox
    SET state = 'quarantined', attempt = attempt + 1, last_error = ${reason.slice(0, 500)},
        lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE id = ${id} AND lease_owner = ${owner}`);
}

/** How many undelivered rows a sample will ever count, when the ceiling is
 *  disabled. Something has to bound the probe even then: a gauge is not worth a
 *  full scan of a table that grows with delivered history. */
const PROBE_CAP = 1_000_000;
/** Bounded probe for the quarantine gauge. Quarantine is a human-resolved
 *  state; past this many rows the exact number stops changing the answer. */
const QUARANTINE_PROBE_CAP = 10_000;

export type BacklogSample = {
  /** Undelivered rows, or the probe cap when the real number is at least that. */
  pending: number;
  /** True when `pending` is a floor rather than the exact count. */
  capped: boolean;
  /** Quarantined rows, same floor rule at its own cap. */
  quarantined: number;
  quarantineCapped: boolean;
  /** Age of the oldest undelivered row in seconds; 0 when there is none. */
  oldestPendingSec: number;
  /** How long the probe itself took. Measured, because the whole point of
   *  bounding it is that every process pays this on its own timer. */
  sampleMs: number;
};

/** Refresh THIS PROCESS's backlog gauge. Never runs on the settlement
 *  connection and never inside the settlement transaction.
 *
 * ── WHY IT IS A LIMITED SUBQUERY AND NOT A COUNT ───────────────────────────
 *
 * `count(*) WHERE state <> 'delivered'` has to visit every row that matches,
 * and with delivered rows retained the planner has no partial index to reach
 * for -- so the cost of the gauge grew with the history of the table rather
 * than with the backlog it measures. Under the partial index on exactly that
 * predicate the scan is index-only over undelivered rows alone, and the LIMIT
 * stops it at the only number the ceiling decision needs: whether there are at
 * least `ceiling` of them. In steady state that is a handful of index entries.
 * The cost is therefore bounded by the operator's own ceiling, which is the
 * one number they can reason about.
 *
 * The oldest-row age is a separate statement on purpose: taken over the capped
 * subset it would be the oldest of an arbitrary million rows rather than the
 * oldest overall, and would under-report exactly when the backlog is deepest.
 * Ordered on the same partial index, it is one seek. */
export async function sampleBacklog(deps: ExporterDeps): Promise<number> {
  return (await sampleBacklogDetailed(deps)).pending;
}

export async function sampleBacklogDetailed(deps: ExporterDeps): Promise<BacklogSample> {
  const started = deps.now();
  const ceiling = Math.max(0, Math.round(cfgNumber(K.USAGE_EXPORT_MAX_BACKLOG)));
  const cap = ceiling > 0 ? Math.min(PROBE_CAP, ceiling) + 1 : PROBE_CAP;
  const [row]: any = await deps.db.execute(sql`SELECT count(*)::bigint AS n FROM (
      SELECT 1 FROM billing_usage_outbox WHERE state <> 'delivered' LIMIT ${cap}
    ) t`) as any[];
  const pending = Number(row?.n ?? 0);
  const [qrow]: any = await deps.db.execute(sql`SELECT count(*)::bigint AS n FROM (
      SELECT 1 FROM billing_usage_outbox WHERE state = 'quarantined' LIMIT ${QUARANTINE_PROBE_CAP + 1}
    ) t`) as any[];
  const quarantined = Number(qrow?.n ?? 0);
  const [orow]: any = await deps.db.execute(sql`SELECT
      COALESCE(EXTRACT(EPOCH FROM (now() - created_at)), 0)::bigint AS oldest
      FROM billing_usage_outbox WHERE state <> 'delivered'
      ORDER BY created_at ASC LIMIT 1`) as any[];
  setBacklogEstimate(pending, deps.now());
  return {
    pending,
    capped: pending >= cap,
    quarantined: Math.min(quarantined, QUARANTINE_PROBE_CAP),
    quarantineCapped: quarantined > QUARANTINE_PROBE_CAP,
    oldestPendingSec: Number(orow?.oldest ?? 0),
    sampleMs: deps.now() - started,
  };
}

export function beyondDedupWindow(deps: ExporterDeps, row: OutboxRow): boolean {
  if (!row.first_sent_at) return false;
  const age = deps.now() - new Date(row.first_sent_at).getTime();
  return age > deps.dedupWindowMs() - DEDUP_MARGIN_MS;
}

export type TickResult = {
  claimed: number; delivered: number; quarantined: number; deferred: number; throttledMs: number;
  /** Drain rounds executed in this tick. */
  rounds: number;
  /** HTTP requests issued, INCLUDING the extra ones a split costs. The ratio of
   *  requests to delivered rows is what an operator needs to see when a poison
   *  event or an oversized batch starts costing the aggregator real traffic. */
  requests: number;
  /** Batch splits performed: 413s and definitive rejections bisected. */
  splits: number;
  /** True when the tick stopped because it ran out of work rather than because
   *  it ran out of budget. A tick that never drains is a tick that is falling
   *  behind, and that distinction is invisible from throughput alone. */
  drained: boolean;
};

const emptyTick = (): TickResult => ({ claimed: 0, delivered: 0, quarantined: 0, deferred: 0,
  throttledMs: 0, rounds: 0, requests: 0, splits: 0, drained: true });

/** How long one tick may keep draining. Bounded so the loop cannot starve the
 *  sampler that shares its thread, and so a shutdown is not waiting on an
 *  unbounded drain. */
const DRAIN_BUDGET_MS = 10_000;
/** Hard round cap, independent of the clock: a fake or a local aggregator can
 *  answer fast enough that the time budget alone would let one tick run for
 *  millions of rows without ever yielding. */
const MAX_ROUNDS = 200;

type Ctx = {
  deps: ExporterDeps; owner: string; out: TickResult;
  /** Set once the aggregator asks the whole exporter to slow down. Everything
   *  still held after that is handed back untouched rather than sent. */
  throttledMs: number;
};

/** Deliver one group of leased rows, splitting it when the aggregator refuses
 *  the group as a whole.
 *
 * ── WHY THIS RECURSES ──────────────────────────────────────────────────────
 *
 * A 413 on a multi-row batch used to release the batch unchanged. The claim
 * that follows is the same query with the same ordering and the same limit, so
 * it reassembles the same batch, sends the same bytes, and is refused again --
 * for ever, with the healthy events in that batch never delivered and nothing
 * in the diagnostics distinguishing it from an outage. The batch size is
 * configuration, so an operator could shrink it by hand, but a single event
 * larger than the aggregator's limit is not fixable that way at all.
 *
 * Splitting is what makes progress inevitable: every refusal halves the group,
 * so after at most log2(batch) refusals the group is one row, and one row that
 * is still refused is quarantined. Healthy siblings ride down the other half of
 * the split and deliver. The same shape handles a definitive rejection -- one
 * malformed event fails the whole batch on the pinned release -- in log2(n)
 * requests instead of the n it used to take one at a time.
 *
 * Safe to resend a half: ids are stable and ingest is deduplicated, so a row
 * that was already stored by the refused attempt is not counted twice. */
async function deliverGroup(ctx: Ctx, rows: OutboxRow[]): Promise<void> {
  if (!rows.length) return;
  const { deps, owner, out } = ctx;
  const ids = rows.map(r => r.id);

  // Already throttled somewhere else in this tick. Hand the rest back without
  // sending: the aggregator asked for less traffic, and splitting a group would
  // produce more.
  if (ctx.throttledMs > 0) {
    await releaseUnknown(deps, owner, rows, 'throttled');
    out.deferred += rows.length;
    return;
  }

  const res = await sendBatch(deps, rows.map(r => r.payload));
  out.requests++;

  if (res.kind === 'accepted') {
    // `out.delivered += await ...` is NOT safe here. The compound assignment
    // reads the left side BEFORE suspending, so with several groups in flight
    // at once the later writes overwrite the earlier ones with a stale base and
    // the tick under-reports what it delivered. Measured: three concurrent
    // groups of 20 reported 20.
    const n = await markDelivered(deps, owner, ids);
    out.delivered += n;
    return;
  }

  if (res.kind === 'throttled') {
    await releaseUnknown(deps, owner, rows, 'throttled');
    ctx.throttledMs = Math.max(ctx.throttledMs, res.retryAfterMs);
    out.throttledMs = ctx.throttledMs;
    out.deferred += rows.length;
    return;
  }

  if (res.kind === 'unauthorized') {
    // An operator configuration error, not the rows' fault. Nothing is split
    // and nothing burns a rejection while credentials are wrong.
    await releaseUnknown(deps, owner, rows, `unauthorized ${res.status}`);
    out.deferred += rows.length;
    return;
  }

  if (res.kind === 'unknown') {
    await releaseUnknown(deps, owner, rows, res.detail);
    out.deferred += rows.length;
    return;
  }

  // DEFINITIVE: too_large, or a rejection the aggregator will repeat for these
  // exact bytes. One row is the base case and is the only thing quarantine may
  // ever be applied to, so nothing healthy can be quarantined for sharing a
  // batch with something that is not.
  const reason = res.kind === 'too_large' ? 'payload too large' : res.detail;
  if (rows.length === 1) { await quarantine(deps, owner, rows[0]!.id, reason); out.quarantined++; return; }

  out.splits++;
  const mid = Math.floor(rows.length / 2);
  await deliverGroup(ctx, rows.slice(0, mid));
  await deliverGroup(ctx, rows.slice(mid));
}

/** One delivery pass: claim, deliver, repeat until the work or the budget runs
 *  out.
 *
 * ── WHY A TICK DRAINS INSTEAD OF DELIVERING ONE BATCH ──────────────────────
 *
 * One batch per 2-second tick is a hard ceiling of batch_size/2 events per
 * second per process regardless of how fast the aggregator answers -- 50/s at
 * the shipped defaults, before a single millisecond of HTTP latency. That is a
 * throughput number chosen by a sleep, not by anything about the workload or
 * the aggregator, and a backlog built during an outage could not drain faster
 * than it was created.
 *
 * Draining keeps the existing safety properties because none of them came from
 * the sleep: claims are `FOR UPDATE SKIP LOCKED` under a lease, so parallel
 * rounds and parallel processes take disjoint rows; acknowledgement stays
 * conditional on still holding the lease; an unknown outcome still replays; and
 * a 429 still stops the WHOLE exporter rather than one batch, because the
 * aggregator asked the exporter to slow down and not any row to wait. Tenant
 * fairness is a property of the claim query, which is unchanged, and it is
 * evaluated afresh every round.
 *
 * `concurrency` sends several disjoint batches at once. It is 1 by default:
 * raising it raises the aggregator's request rate as well as throughput, and
 * that is an operator's decision about someone else's service. */
export async function exportTick(deps: ExporterDeps, owner: string): Promise<TickResult> {
  const out = emptyTick();
  if (!cfgBool(K.USAGE_EXPORT_DELIVERY_ENABLED)) return out;
  const limit = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_BATCH_SIZE)));
  const concurrency = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_CONCURRENCY)));
  const ctx: Ctx = { deps, owner, out, throttledMs: 0 };
  const deadline = deps.now() + DRAIN_BUDGET_MS;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    // CLAIMED SEQUENTIALLY, SENT IN PARALLEL.
    //
    // Two claims issued at once do NOT split the queue between them. The inner
    // `fair` subquery picks the same top-N candidate ids from the same snapshot
    // and then SKIP LOCKEDs; whichever loses the race skips every row it was
    // looking at and comes back with nothing, rather than with the next N. So
    // parallel claiming would have bought no extra rows and one extra round
    // trip. Claimed one after another, each claim has already moved its rows to
    // `delivering` with a live lease, so the next claim's `due` set genuinely
    // excludes them -- which is also exactly why two separate PROCESSES do
    // spread correctly.
    const groups: OutboxRow[][] = [];
    let claimed = 0;
    for (let i = 0; i < concurrency; i++) {
      const g = await claimBatch(deps, owner, limit);
      if (!g.length) break;
      groups.push(g);
      claimed += g.length;
      if (g.length < limit) break;
    }
    if (claimed === 0) { out.drained = true; return out; }
    out.claimed += claimed;
    out.rounds++;

    // Hold back anything whose first send is old enough that a resend would no
    // longer be deduplicated. Sending it would silently double the aggregate.
    const live: OutboxRow[][] = [];
    for (const g of groups) {
      const stale = g.filter(r => beyondDedupWindow(deps, r));
      for (const r of stale) { await quarantine(deps, owner, r.id, 'dedup_window_exceeded'); out.quarantined++; }
      live.push(g.filter(r => !beyondDedupWindow(deps, r)));
    }

    await Promise.all(live.map(g => deliverGroup(ctx, g)));

    if (ctx.throttledMs > 0) { out.drained = false; return out; }
    // A short round means the queue is empty enough that another claim would
    // return nothing; stop rather than pay for a round trip to learn that.
    if (claimed < limit * concurrency) { out.drained = true; return out; }
    if (deps.now() >= deadline) { out.drained = false; return out; }
  }
  out.drained = false;
  return out;
}
