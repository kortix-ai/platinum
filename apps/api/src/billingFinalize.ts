// Interval metering, fenced.
//
// THE INVARIANT: for any sandbox, every second of compute is billed exactly once,
// by exactly one of three callers — the 60s sampler, the stop flush, or the
// terminal (delete/reap) flush.
//
// The old design could not hold that. `MAX(billing_events.ts)` was the anchor,
// read in one statement and written in another, so:
//   - Two concurrent samplers (leader failover, a control-pool blip that leaves
//     the old leader believing it still holds the lease, a blue-green drain that
//     never stops the loop) both read the same anchor and both billed the same
//     seconds. A UNIQUE on (sandbox_id, ts, size_class) does NOT help: each
//     sampler stamps its own now(), so both rows are distinct and both insert.
//   - The DELETE handler wrote state='stopping' and only then called the flush,
//     which re-read state from the DB, saw a "running" state, and billed to
//     now() — charging a box stopped for weeks at running rates.
//   - A stop discarded whatever ran since the last sample, because started_at was
//     re-stamped on the next start and the compute base was floored at it.
//
// The fix is a compare-and-swap on sandbox_billing_watermark. A biller reads
// billed_through, computes the interval, then in ONE transaction claims the
// interval by advancing the watermark WHERE it still equals what was observed,
// and inserts the rows only if that claim won. A loser writes nothing. No lock,
// no leader assumption, correct under any concurrency.
//
// Storage tracks a SECOND watermark: a stopped rootfs still occupies NVMe, so
// storage keeps accruing across a gap where compute must not be billed.
//
// SETTLEMENT IS PART OF THE CLAIM. The watermark move, the billing_events rows
// and the credit debit are ONE transaction. They used to be two (or, on the
// stop/delete flushes, one and none): the interval was metered, the watermark
// advanced past it, and the money was taken by a later, separate, error-
// swallowing step — or by nobody at all. Advancing the watermark is the act of
// saying "these seconds are settled", so anything that cannot be rolled back
// with it does not belong outside this transaction.

import { db } from './db/client';
import { pipelinedTransaction } from './db/pipeline';
import { planSegments, settlementsFromRows, parseBoundaryText, type OpenSegment } from './billingSegments';
import { applySegmentPlans, closeOpenSegments, closeOpenSegmentsQuery, guardedSegmentPlanQueries } from './billingSegmentWriter';
import { billingEvents } from './db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgNumber, cfgBool, billingSinks, K, lockBillingConfig } from './config';
import { shipKeys, recordSettlementRows, settlementBatch, nudgeSettlementShipper } from './billingSettlementShip';
import { ledgerDedupReady } from './billingGuard';
import { gpuHourPrices, gpuPriceVersions } from './gpuPricing';
import { deltaFor, periodDeltas, periodStartMs, ZERO_DELTA } from './billingAccumulator';
import { BILLABLE_COMPUTE_STATES } from './sandboxState';
import { billingEnforcedFor, type GateFlags } from './billingGate';

// Re-exported so existing importers keep working; the definition lives in
// billingMeter.ts, which is now the only place the metering arithmetic exists.
export { MAX_SAMPLE_SECS, boundedSecs } from './billingMeter';
import { boundedSecs, catchUpCapSecs, settledThroughMs, anchorSubMs, num, parkedFloorMs,
         settlementTruncated,
         meterCpuSecs, meterRamGibSecs, meterStorageGibSecs, meterGpu, gpuPriceSpan, computeSettledThroughMs,
         meterCpuMicros, meterRamMicros, meterStorageMicros, storagePriceFor } from './billingMeter';
import { noteForgiven } from './billingSamplerCounters';

/**
 * The stored compact-read boundary as a WRITER must compare it: rounded UP to a
 * whole millisecond.
 *
 * The two sides of the split do not read C at the same precision. Postgres
 * stores and compares it as timestamptz — MICROSECONDS — and that is what every
 * reader tests `ts < C` and `settled_through >= C` against. A writer reads it
 * through Date.parse, which stops at milliseconds. So a C carrying microseconds
 * (`...127057`) reaches the planner as an EARLIER instant (`...127`), and the two
 * then disagree about every settlement landing inside C's own millisecond: the
 * reader puts `...127000` below the boundary, the planner puts it at or above.
 * The planner extends a segment across C instead of cutting it, and the seconds
 * below C are counted as raw rows AND inside the segment, in every report from
 * then on. The mirror case is a spurious cut, which is merely untidy.
 *
 * Rounding up is the reader's own rule expressed on the grid the settlements
 * live on: every instant a planner compares is a whole millisecond, and for such
 * a t, `t >= C` iff `t >= ceil(C)`. performCutover stamps C on that grid, where
 * ceil is the identity — this is what makes a boundary stamped by an OLDER
 * build, microseconds and all, safe to settle against.
 *
 * HERE RATHER THAN IN billingCutover, which is where the boundary is placed and
 * where it would read better: this module must not import that one. The flush's
 * unit fence replaces './config' with a stub, and billingCutover imports the
 * real module, so a transitive edge from here fails at import time with
 * "Export named 'CUTOVER_ACTOR_PREFIX' not found" before a test can run.
 *
 * parseBoundaryText still owns the refusal: an unreadable boundary must throw
 * rather than read as absent, and that reasoning is unchanged here.
 */
export function writerBoundaryMs(raw: unknown): number | null {
  const ms = parseBoundaryText(raw);
  if (ms == null) return null;
  // Date.parse has already discarded the digits that decide this, so the
  // sub-millisecond part is taken from the TEXT: fractional-seconds digits past
  // the third, any of them nonzero.
  const frac = /\.(\d+)/.exec(String(raw));
  return frac && /[1-9]/.test(frac[1].slice(3)) ? ms + 1 : ms;
}

/** Compute is billable only while the guest is actually up. */
const COMPUTE_STATES: ReadonlySet<string> = new Set(BILLABLE_COMPUTE_STATES);

// 'stopping' IS billed for compute, deliberately. The guest stays alive until the
// host confirms the stop, a failed stop leaves it running and merely re-enqueues,
// and prod has had rows wedged in 'stopping' for ~11 hours. Treating that as free
// compute was a real revenue hole. The stop flush bounds it: the residual is
// billed at the running -> stopping transition, so a long 'stopping' tail cannot
// accrue twice.
export function isComputeState(state: string | null | undefined): boolean {
  return !!state && COMPUTE_STATES.has(state);
}

/** `db` or an open transaction. Structural, like billingGate's Executor. */
export type Executor = { execute: (q: any) => Promise<any> };
/** An open transaction that can also open a SAVEPOINT under itself. */
export type TxLike = Executor & { transaction: <T>(cb: (tx: any) => Promise<T>) => Promise<T> };
import type { SamplePrices } from './billingMeter';

// ── who actually gets charged ─────────────────────────────────────────────
// Metering is universal; CHARGING is not. Debits apply only when the global
// flag is on AND enforcement covers this org (allowlist scoping + the internal
// -org bypass, i.e. exactly what the spend gate and the reaper honour). Without
// the org-level half, a pilot rollout (allowlist=[org_x]) would drain the
// purchased balance of every out-of-scope org while their dashboard says
// enforced=false. Cached 60s so this is one query per org per minute, not one
// per sandbox per flush.
const scopeCache = new Map<string, { v: boolean; exp: number }>();

/**
 * Is a usage debit allowed for this org right now?
 *
 * `flags` is dependency-injected (same shape and reasoning as
 * reapNegativeBalances' ReapFlags) so tests can drive both answers against real
 * DB rows without mutating the process-global config cache. An explicit `flags`
 * bypasses the cache; the live path uses it.
 *
 * MUST be resolved BEFORE the settlement transaction opens: a statement that
 * errored inside an open transaction poisons it (25P02).
 *
 * NEVER FAILS OPEN. A settlement that read "not enforced" off a failed lookup
 * committed its usage with no debit and finalized, so one transient error
 * forgave that interval for good. The lookup is retried briefly; if it still
 * fails, the org's last known answer (an expired cache entry) is used, since
 * scope changes rarely; with no answer at all this THROWS, and every caller
 * leaves the interval unsettled: the sampler and the egress/snapshot sweeps
 * retry it next cycle, a terminal flush is retried by the reconciler's
 * close-out, and the failure is counted like any other settlement error.
 */
export async function debitEnabledFor(orgId: string, flags?: GateFlags): Promise<boolean> {
  if (flags) return lookupDebitScope(orgId, flags);
  if (!cfgBool(K.BILLING_ENFORCED)) return false;   // fast path, no query
  const hit = scopeCache.get(orgId);
  if (hit && hit.exp > Date.now()) return hit.v;
  let v: boolean;
  try {
    v = await lookupDebitScope(orgId);
  } catch (e) {
    if (!hit) throw e;
    console.warn(`[billing] debit scope lookup failed for ${orgId}; using its last known answer (${hit.v}): ` +
      `${(e as Error)?.message ?? e}`);
    return hit.v;
  }
  scopeCache.set(orgId, { v, exp: Date.now() + 60_000 });
  return v;
}

const SCOPE_RETRY_MS = [0, 100, 400];
async function lookupDebitScope(orgId: string, flags?: GateFlags): Promise<boolean> {
  let last: unknown;
  for (const wait of SCOPE_RETRY_MS) {
    if (wait) await Bun.sleep(wait);
    try { return await billingEnforcedFor(orgId, db, flags, 'throw'); } catch (e) { last = e; }
  }
  throw new Error(`debit scope unknown for org ${orgId}, settlement not finalized: ${(last as Error)?.message ?? last}`);
}

/**
 * The business key a flush's debit is claimed under.
 *
 * Interval-derived, never a timestamp of convenience: it names the exact
 * watermark pair the interval was claimed against, so replaying the same
 * real-world interval collapses to one ledger row while a genuinely NEW
 * interval (either watermark moved) gets its own. A storage-only flush does not
 * advance the compute watermark, which is why BOTH observed values are in the
 * key — keying on the compute watermark alone would silently drop the second of
 * two consecutive storage-only settlements.
 */
export function usageIdempotencyKey(sandboxId: string, computeTxt: string, storageTxt: string): string {
  return `flush:${sandboxId}:${computeTxt}|${storageTxt}`;
}

/** Prices are integers in µ$; a fractional value would abort the bigint insert. */
export function livePrices(): SamplePrices {
  return {
    cpu: Math.round(cfgNumber(K.CPU_PRICE)),
    ram: Math.round(cfgNumber(K.RAM_PRICE)),
    storage: Math.round(cfgNumber(K.STORAGE_PRICE)),
    requests: Math.round(cfgNumber(K.REQUESTS_PRICE)),
    gpuHour: gpuHourPrices(),
    gpuVersions: gpuPriceVersions(),
  };
}

/**
 * The prices a sandbox's running time is settled at, for a price quoted ahead
 * of the usage (the runner label catalog): livePrices, with disk at 0 while
 * flags.bill_storage is off, as the sampler and the flushes then bill none.
 */
export function quotedPrices(): SamplePrices {
  const p = livePrices();
  return cfgBool(K.BILL_STORAGE) ? p : { ...p, storage: 0 };
}

type SizeClass = 'cpu' | 'ram_gib' | 'gpu' | 'storage';

type BillRow = {
  orgId: string;
  sandboxId: string;
  userId: string | null;
  sizeClass: SizeClass;
  storageTier: string | null;
  quantity: number;
  unitPriceMicros: number;
  /** µ$ this row is worth, using the SAME scaling every reader applies. */
  micros: number;
  /** On a GPU sandbox's gpu row, or its cpu row while they are not priced (billingMeter.ts meterGpu). */
  gpuSecs?: number;
  /**
   * The instant this row is settled THROUGH, and therefore its `ts`.
   *
   * PER ROW, exactly as the sampler's SampleRow.tsMs is (billing.ts:494), and
   * for the same reason: on a capped stop flush compute settles through the stop
   * instant while storage is DEFERRED to `storageBase + MAX_SAMPLE_SECS`, which
   * can be hours earlier. Stamping both with the stop instant put the storage
   * row above the coverage boundary while its segment ended below it, so the
   * seconds were counted by NEITHER side of the compact read (raw rows are
   * `ts < C`, segments are `settled_through >= C`) and cutoverUncoveredRows
   * paged on every one of them.
   *
   * Optional so the pure unit tests — and any caller that predates the two
   * per-resource ends — keep working; insertRows falls back to its `ts`
   * argument, which is the pre-existing behaviour.
   */
  tsMs?: number;
};

export type Spec = {
  sandboxId: string;
  orgId: string;
  userId: string | null;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  /** Read from the sandbox row by finalizeInterval; a caller need not pass it. */
  gpus?: number | null;
  gpuModel?: string | null;
};

// `num` and `boundedSecs` now live in billingMeter.ts, imported above. They are
// re-exported from here so existing importers of this module keep working.

/**
 * Rows for one interval. Shapes are byte-identical to what the readers expect —
 * size_class MUST stay 'ram_gib' ('ram_mb' trips the legacy x10 branch and
 * misprices by ~102x), and storage stores GiB-SECONDS against a per-GiB-HOUR
 * price, so its µ$ is quantity*price/3600.
 */
export function buildRows(
  spec: Spec,
  opts: {
    computeSecs: number; storageSecs: number; prices: SamplePrices;
    /**
     * Where each resource is settled THROUGH. They are equal in an ordinary
     * flush and DIVERGE when the clamp fired: compute cannot defer (the box is
     * leaving a compute state, so the remainder is forgiven and the watermark
     * goes to the stop instant) while storage can and does, landing at
     * `storageBase + MAX_SAMPLE_SECS`. Each row carries its own resource's
     * value so `ts` keeps meaning "the end of the interval this row covers",
     * which is what every reader, the coverage boundary and
     * cutoverUncoveredRows all assume. Omitted by the pure unit tests, which
     * only exercise the quantities.
     */
    computeToMs?: number; storageToMs?: number;
    /** The tier the storage row is filed under; the sampler's 'archive' for an archived disk. */
    storageTier?: string;
  },
): BillRow[] {
  const { computeSecs, storageSecs, prices } = opts;
  const rows: BillRow[] = [];
  const common = { orgId: spec.orgId, sandboxId: spec.sandboxId, userId: spec.userId ?? null };
  const computeTs = Number.isFinite(opts.computeToMs as number) ? { tsMs: opts.computeToMs } : {};
  const storageTs = Number.isFinite(opts.storageToMs as number) ? { tsMs: opts.storageToMs } : {};

  if (computeSecs > 0) {
    const gpu = meterGpu(computeSecs, spec, prices);
    const cpuQty = meterCpuSecs(computeSecs, spec);
    if (cpuQty > 0) {
      rows.push({ ...common, ...computeTs, sizeClass: 'cpu', storageTier: null, quantity: cpuQty,
                  unitPriceMicros: prices.cpu, micros: meterCpuMicros(cpuQty, prices), ...gpu.onCpuRow });
    }
    // Rounds to 0 only below 512/ramMb seconds (1s at the 256MB floor), which the
    // watermark makes self-correcting: an unbilled sub-second remainder stays in
    // the interval because the watermark only advances by what was billed.
    const ramQty = meterRamGibSecs(computeSecs, spec);
    if (ramQty > 0) {
      rows.push({ ...common, ...computeTs, sizeClass: 'ram_gib', storageTier: null, quantity: ramQty,
                  unitPriceMicros: prices.ram, micros: meterRamMicros(ramQty, prices) });
    }
    for (const r of gpu.rows) rows.push({ ...common, ...computeTs, ...r });
  }

  if (storageSecs > 0 && num(spec.diskGb) > 0) {
    const qty = meterStorageGibSecs(storageSecs, spec);   // GiB-seconds
    rows.push({ ...common, ...storageTs, sizeClass: 'storage', storageTier: opts.storageTier ?? 'local-nvme', quantity: qty,
                unitPriceMicros: prices.storage, micros: meterStorageMicros(qty, prices) });
  }

  return rows.filter((r) => Number.isFinite(r.quantity) && r.quantity > 0);
}

/**
 * Insert rows, stamping each with the end of the interval IT covers.
 *
 * `ts` is the fallback for a row that carries no `tsMs` — which is every row in
 * an ordinary flush, where both resources settle through the same instant, so
 * this is byte-identical to the behaviour that shipped before. It diverges only
 * on a CAPPED stop flush, where storage is deferred short of `endAt` and its row
 * must say so; see BillRow.tsMs.
 */
async function insertRows(tx: any, rows: BillRow[], ts: Date, rowWrite: boolean): Promise<void> {
  if (rows.length === 0) return;
  // The caller resolved the mode ONCE and passes it in. This function must never
  // consult the config itself — that is the two-generation hazard.
  if (!rowWrite) return;
  await tx.insert(billingEvents).values(rows.map((r) => ({
    id: `bill_${ulid()}`,
    orgId: r.orgId,
    sandboxId: r.sandboxId,
    userId: r.userId,
    eventType: 'sandbox.uptime' as const,
    sizeClass: r.sizeClass,
    storageTier: r.storageTier,
    quantity: r.quantity,
    unitPriceMicros: r.unitPriceMicros,
    gpuSecs: r.gpuSecs,
    ts: Number.isFinite(r.tsMs as number) ? new Date(r.tsMs as number) : ts,
  })));
}

/**
 * Create the watermark for a brand-new sandbox. MUST be called by every path that
 * materializes a sandbox row (cold boot, clone, fork, restore), because a missing
 * watermark makes the sandbox invisible to the sampler (it INNER JOINs this
 * table) and it bills $0 forever.
 * Idempotent.
 *
 * Pass the creating transaction as `ex` so the sandbox row and its billing
 * anchor are the same write. Fire-and-forget after the commit was a real orphan
 * source — the reconciler's repair sweep (cycle step 3.54) adopts orphans at
 * now(), which forfeits everything they ran before being adopted.
 */
/** Same anchor statement for a caller dispatching an ordered transaction batch. `held`: a starting
 *  browser's sandbox, not sampled until its browser is handed out (billingHold.ts). */
export function ensureWatermarkStatement(sandboxId: string, at: Date = new Date(), opts: { held?: boolean } = {}) {
  return sql`
    INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at${opts.held ? sql`, held` : sql``})
    VALUES (${sandboxId}, ${at.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz, now()${opts.held ? sql`, true` : sql``})
    ON CONFLICT (sandbox_id) DO NOTHING
  `;
}

export async function ensureWatermark(sandboxId: string, at: Date = new Date(), ex: Executor = db, opts: { held?: boolean } = {}): Promise<void> {
  await ex.execute(ensureWatermarkStatement(sandboxId, at, opts));
}

export type FinalizeResult = {
  /** true when THIS call claimed and billed an interval. */
  billed: boolean;
  micros: number;
  computeSecs: number;
  storageSecs: number;
  /** µ$ actually taken out of the org's balance, in the same transaction. */
  debitedMicros: number;
  /** false + micros>0 means enforcement does not cover this org (by design). */
  debited: boolean;
  /** The business key the debit was claimed under; null when nothing was owed. */
  idempotencyKey: string | null;
  /**
   * true == this flush settled NOTHING on purpose and the interval is still
   * owed and still claimable. Distinct from billed=false, which is also what a
   * lost race and a closed-out sandbox return: those have nothing left to bill.
   */
  deferred: boolean;
  /**
   * The settlement rows this flush owes to the global database (period
   * accrual per org/user, the debit), by outbox key. shipped=false means the
   * rows are committed in the regional outbox and the shipper will move them;
   * debitedMicros is then 0 until it does. null when nothing was owed.
   */
  settlement: { keys: string[]; shipped: boolean } | null;
  /** Usage past billing.max_arrears_secs that no later settlement can claim. A caller that passed `tx` hands the
   *  result to noteWriteOff once its transaction has committed; every other flush has already counted it. */
  writeOff?: { secs: number; sandboxId: string; orgId: string; flush: 'terminal' | 'archive' | 'stop' };
  /** This settlement moved the watermark, whatever it cost. Absent when it took nothing: closed out, a lost race, or
   *  an update the database refused without an error (trg_billing_refuse_unstamped_settlement). */
  claimed?: true;
};

const NONE: FinalizeResult = {
  billed: false, micros: 0, computeSecs: 0, storageSecs: 0,
  debitedMicros: 0, debited: false, idempotencyKey: null, deferred: false, settlement: null,
};

const DEFERRED: FinalizeResult = { ...NONE, deferred: true };

// ── settlements that were LOST, counted where they happen ─────────────────
//
// Two distinct failures, counted apart because they need different actions: a
// DEFERRAL means the ledger dedup guard is not enforcing and the fix is to apply
// the hand migration lane; a FAILURE means the settlement itself threw. Both
// leave a residual owed that nothing will come back for, so a number that only
// ever climbs is the honest way to surface a loss this code cannot prevent.
//
// THEY LIVE HERE, not in reconciler.ts where they started, because a deferral is
// a property of this function and can happen at EVERY one of its call sites —
// the stop flush and the delete flush in api/, the resize flush, the migrate
// claim flush — not only at the reconciler transitions that were the first to
// look. The route files must not import reconciler.ts to reach a counter: that
// is the fleet loop, it imports api/ modules itself, and pulling it (and its
// import graph) into a request path inverts the dependency — api/hosts.ts even
// dynamic-imports THIS module to keep it off the hot path. The primitive every
// site already calls is the one home they all share. reconciler.ts re-exports
// transitionSettlementLosses, so server.ts's /metrics and the metric name are
// untouched.
let deferredSettlements = 0;
let failedSettlements = 0;
export function transitionSettlementLosses(): { deferred: number; failed: number } {
  return { deferred: deferredSettlements, failed: failedSettlements };
}

/**
 * Record a DEFERRED settlement. Every caller of finalizeInterval must call this
 * when the result says `deferred`, and none of them may treat it as ordinary.
 *
 * A DEFERRAL IS NOT A SETTLEMENT, and at five of the six call sites it used to
 * pass in complete silence — the site logged only on `billed`, so "nothing was
 * metered because the money path has no replay protection" and "there was
 * nothing left to bill" looked identical from the outside.
 *
 * finalizeInterval defers when the ledger dedup guard is not enforcing: it
 * writes nothing and leaves the watermark where it was, so the interval is still
 * owed. But the work around it goes ahead regardless — a stop, a delete, a
 * migration or a convergence cannot wait on billing, or a row wedged in a
 * transient state costs far more than the residual is worth. A later explicit
 * flush can still settle the interval from this watermark, even after restart;
 * the sampler will not recover it because its started_at clamp skips the old
 * seconds. Nothing schedules that explicit retry today.
 *
 * KNOWN GAP, stated rather than papered over: nothing durably records the
 * transition facts (the original end instant, shape and attribution) for a later
 * retry. Building that is a queue with its own delivery semantics on the money
 * path, and it is not smuggled in here — it would also resolve prices and
 * enforcement at replay time rather than at the interval it is paying for. What
 * this does is make the loss LOUD and countable instead of invisible, so the
 * condition that causes it (a missing dedup index) is fixed in minutes rather
 * than discovered in a reconciliation months later.
 */
export function noteDeferredSettlement(sandboxId: string, label: string): void {
  deferredSettlements++;
  console.error(`[billing] ${label} flush DEFERRED for ${sandboxId} — the ledger dedup guard is not `
    + 'enforcing, so this interval was not settled and stays owed until the next start re-stamps '
    + 'started_at. Apply the hand migration lane and re-check GET /internal/admin/billing/cutover');
}

/**
 * Count a settlement that THREW. The caller keeps its own log line (each site
 * says what it was doing and what the failure costs); only the counter is
 * shared, so /metrics reports one number per failure kind fleet-wide.
 */
export function noteFailedSettlement(): void { failedSettlements++; }

/** Count and log what a settlement wrote off. Only after its COMMIT: rolled back, the usage is still owed. */
export function noteWriteOff(settled: Pick<FinalizeResult, 'writeOff'> | undefined): void {
  const w = settled?.writeOff;
  if (!w) return;
  noteForgiven(w.secs);
  console.error(`[billing] WRITING OFF ${w.secs}s on the ${w.flush} flush of `
    + `${w.sandboxId} (org=${w.orgId}): the interval is longer than billing.max_arrears_secs and no later `
    + 'settlement can claim the remainder. This is unsettled usage that will never be billed — it means '
    + 'the sampler was not keeping this sandbox current while it ran.');
}

// All observations stay on the owner connection through settlement. DELETE
// omits sandbox facts here: its separate post-tombstone statement supplies them.
async function intervalReads(tx: any, sandboxId: string, orgId: string | null = null, preparedDelete = false) {
  const initial = await Promise.allSettled([
      lockBillingConfig(tx, 'try-shared'),
      tx.execute(sql`
        SELECT billed_through, storage_billed_through, finalized_at, open_ver,
               billed_through::text         AS billed_txt,
               storage_billed_through::text AS storage_txt
          FROM sandbox_billing_watermark
         WHERE sandbox_id = ${sandboxId}
           ${preparedDelete ? sql`AND EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = sandbox_id AND s.org_id = ${orgId})` : sql``}
         FOR UPDATE
      `) as Promise<any[]>,
      // root_volume: the sandbox boots from a root volume, whose bytes the
      // volume meter bills, so its disk_gb is not billed here (see the sampler).
      // Any root mount counts, ended or not: a delete may end the mount before
      // this flush runs, and the disk was the volume's for the whole interval.
      preparedDelete ? Promise.resolve([]) : tx.execute(sql`
        SELECT 1 AS ok, billable_since, gpus, gpu_model,
               EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = sandboxes.id AND m.mount_path = '/') AS root_volume
          FROM sandboxes WHERE id = ${sandboxId}`) as Promise<any[]>,
      // Separate statements on THIS connection, behind FOR UPDATE. READ
      // COMMITTED snapshots when each executes, even if its request left
      // before the lock's answer. A CTE joining the lock and reads would not.
      tx.execute(sql`
        SELECT value #>> '{}' AS txt FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`) as Promise<any[]>,
      tx.execute(sql`
        SELECT id, bill_state, cpu, ram_mb, disk_gb,
               cpu_price_micros, ram_price_micros, storage_price_micros,
               period_start::text AS period_start, settled_through::text AS settled_through, gpus,
               gpu_model, gpu_price_micros
          FROM billing_usage_segments
         WHERE sandbox_id = ${sandboxId} AND ended_at IS NULL`) as Promise<any[]>,
    ]);
  const failed = initial.find(r => r.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return initial.map(r => (r as PromiseFulfilledResult<any>).value);
}

type IntervalArgs = Parameters<typeof finalizeInterval>[0];
type OwnedDelete = {
  tx: any; initial: any[]; enforced: boolean; cachedSinks: ReturnType<typeof billingSinks>; alive: any[];
  /** The owner's own statements for the settlement's final flight: sent behind its writes and ahead of its
   *  COMMIT (finalizeStopInOwnedTransaction). */
  tail?: ReadonlyArray<SQL | PromiseLike<unknown>>;
  /** Their answers, set only once that flight, COMMIT included, was acknowledged. A settlement that ended without
   *  sending one (nothing to settle, deferred, a lost claim) leaves it unset: the owner sends its tail itself. */
  tailAnswers?: any[];
};

/** Start only AFTER acquiring DELETE's checkout. Never await ready inside its
 * callback: even a one-connection pool must dispatch/release deletion first.
 * No writes, including missing-watermark insertion, occur before finish(). */
export function prepareDeleteInterval(sandboxId: string, orgId: string | null) {
  let decide!: (v: { args: IntervalArgs; alive: any[] } | null) => void;
  let markReady!: () => void;
  const decision = new Promise<{ args: IntervalArgs; alive: any[] } | null>(r => { decide = r; });
  const ready = new Promise<void>(r => { markReady = r; });
  let used = false;
  const cancelled = new Error('delete billing preparation cancelled');
  // A lost handler cannot hold generation/watermark locks indefinitely.
  const timer = setTimeout(() => decide(null), 30_000);
  timer.unref?.();
  const done = (async () => {
    const enforced = await debitEnabledFor(orgId ?? '');
    if (enforced && !(await ledgerDedupReady())) {
      markReady();
      const d = await decision;
      return d ? DEFERRED : NONE;
    }
    return pipelinedTransaction(db, async tx => {
      const cachedSinks = billingSinks();
      const initial = await intervalReads(tx, sandboxId, orgId, true);
      markReady();
      const d = await decision;
      if (!d) throw cancelled; // rollback, not a read-only COMMIT
      return finalizeOwnedInterval(d.args, { tx, initial, enforced, cachedSinks, alive: d.alive });
    });
  })().finally(() => { clearTimeout(timer); markReady(); });
  // Preparation failures surface only at finish; DELETE durability is independent.
  done.catch(() => {});
  return {
    ready,
    async cancel() { decide(null); await done.catch(() => {}); },
    async finish(args: IntervalArgs, alive: any[]) {
      if (used || args.spec.sandboxId !== sandboxId || args.spec.orgId !== orgId
          || !args.terminal || args.tx || !args.shipLater) {
        decide(null); await done.catch(() => {});
        throw new Error('delete billing preparation identity or ownership mismatch');
      }
      used = true; decide({ args, alive });
      return done.catch((e) => { if (e instanceof PriceChangeInside) return finalizeInterval(args); throw e; });
    },
  };
}

/**
 * A stop flush settled inside the stop completion's OWN pipelined transaction (hosts.complete_pipelined_stop,
 * api/hosts.ts completeStopInTwoTrips), instead of under a SAVEPOINT of the ordinary completion's.
 *
 * The caller sends stopIntervalReads beside its first statements (the command finalize and the sandbox row
 * lock), so the settlement's reads cost no round trip of their own; it resolves `enforced` with
 * debitEnabledFor and asks ledgerDedupReady BEFORE that transaction opens, as finalizeInterval does. The
 * settlement then sends its writes as the transaction's owner (the claim guarded on the server, the segment
 * plan, the close and the outbox in one flight, in accumulators mode) with the caller's `tail` behind them,
 * and the COMMIT. `tailAnswers` are their answers, or undefined when the settlement committed nothing: the
 * caller then sends the tail with its own COMMIT. Nothing is shipped to the global database here (shipLater):
 * the shipper is nudged, as for the ordinary stop flush.
 *
 * What a SAVEPOINT bought the ordinary path (a settlement that fails cannot fail the stop) the caller keeps
 * by rolling the whole transaction back on any failure and completing through the ordinary path.
 */
export function stopIntervalReads(tx: any, sandboxId: string): Promise<any[]> {
  return intervalReads(tx, sandboxId);
}

export async function finalizeStopInOwnedTransaction(
  args: Omit<IntervalArgs, 'tx' | 'shipLater' | 'terminal'>,
  owned: { tx: any; initial: any[]; enforced: boolean; cachedSinks: ReturnType<typeof billingSinks>; tail: ReadonlyArray<SQL | PromiseLike<unknown>> },
): Promise<{ result: FinalizeResult; tailAnswers?: any[] }> {
  const o: OwnedDelete = { ...owned, alive: owned.initial[2] ?? [] };
  const result = await finalizeOwnedInterval({ ...args, terminal: false, shipLater: true }, o);
  return { result, tailAnswers: o.tailAnswers };
}

/**
 * Bill one sandbox's outstanding interval and optionally close it out forever.
 *
 * This is THE primitive for every non-sampler path: the stop flush, the delete
 * flush, the negative-balance reaper, the phantom reaper, auto-delete, sweep-failed.
 * They previously either skipped metering entirely (lost revenue) or re-read state
 * after mutating it (massive over-bill).
 *
 * The caller passes the transition facts it captured IN THE SAME CLAIM that moved
 * the sandbox's state. Re-reading them here is exactly the bug that billed a
 * long-stopped box at running rates.
 *
 * The debit rides the SAME transaction. Metering an interval and charging for it
 * are one event; splitting them is how every flush path ended up metered-but-free.
 *
 * @param endAt        instant the interval ends. For a stop this is the captured
 *                     stopped_at; for a terminal flush of an already-stopped box it
 *                     is that box's stopped_at, NEVER now().
 * @param computeUntil whether the guest was up for this interval. false bills
 *                     storage only.
 * @param terminal     stamp finalized_at, so no later cycle can ever bill again.
 * @param tx           an OPEN transaction to settle inside (the stop path hands in
 *                     the completion transaction). Runs under a SAVEPOINT, so a
 *                     billing failure rolls back the claim without poisoning the
 *                     caller's unit of work — a wedged state machine is a worse
 *                     outcome than an unbilled interval, and the interval stays
 *                     claimable because the watermark rolls back with it.
 * @param flags        DI'd enforcement snapshot for tests; live config by default.
 */
export async function finalizeInterval(args: {
  spec: Spec;
  endAt: Date;
  computeUntil: boolean;
  terminal: boolean;
  prices?: SamplePrices;
  tx?: TxLike;
  flags?: GateFlags;
  /**
   * Leave the global half (period accrual, debit) to the region's shipper
   * instead of shipping before returning. For callers whose response does
   * not depend on the settled state — the delete route answers 'stopping'
   * either way — this keeps a round trip to the home database off the
   * request. The rows are committed with the claim regardless.
   */
  shipLater?: boolean;
  /**
   * The sandbox is leaving 'stopped' for the archive. The sampler skips
   * 'archiving' and floors the first archived settlement at billable_since, so
   * no later settlement owns stopped storage past endAt: it settles through
   * endAt here, never deferred. The storage segment stays open; the first
   * archived settlement closes it and opens the archived-price one.
   */
  archive?: boolean;
  /**
   * The sandbox was ARCHIVED for this interval: a delete or an unarchive of
   * an archived box. Its storage is settled at the archived price, filed under
   * the 'archive' tier, exactly as the sampler settles it. `since` is the
   * instant it became archived, i.e. its billable_since BEFORE it left:
   * leaving 'archived' for anything but a tombstone re-stamps billable_since
   * (trg_sandbox_billable_since), which would floor the base at the exit
   * itself and bill the tail since the last archived settlement (up to
   * ARCHIVED_SETTLE_SECS) as nothing. Storage only; the caller passes
   * computeUntil=false.
   */
  fromArchived?: { since: Date | null };
}): Promise<FinalizeResult> {
  return finalizeOwnedInterval(args);
}

/** What billing.max_arrears_secs lets the WHOLE interval bill, as the instant each resource stops at. */
type ArrearsEnd = { computeMs: number; storageMs: number };

/** The interval crosses a GPU price change at `at` and nothing was written: it takes two settlements (billingMeter.ts gpuPriceSpan). */
class PriceChangeInside extends Error {
  constructor(readonly at: Date, readonly arrearsEnd: ArrearsEnd) { super('a GPU price changed inside this interval'); }
}

/** Rolls a split interval back whole. `result` is its answer; without one the refusal is an error. `hit` is the row the
 *  billing fence (trg_billing_refuse_unstamped_settlement) left when it was the one that refused, or null. */
class SplitUndone extends Error {
  constructor(readonly result: FinalizeResult | undefined, readonly hit: string | null) { super('a split interval was not settled'); }
}

/**
 * The interval up to a GPU price change, leaving the sandbox as it is, then the rest. Both share one arrears bound
 * and one transaction (a SAVEPOINT of the caller's): the first part kept without the second would be a settlement
 * of its own, and a retry would give the rest a whole new bound.
 */
async function settleAcrossPriceChange(args: PartArgs, { at, arrearsEnd }: PriceChangeInside): Promise<FinalizeResult> {
  const whole = !args.arrearsEnd; // not itself the rest of a longer split
  try {
    return await (args.tx ?? db).transaction(async (tx: any) => {
      const undone = async (result?: FinalizeResult) => new SplitUndone(result, ((await tx.execute(sql`
        SELECT to_jsonb(f)::text AS hit FROM billing_writer_fence_hits f
         WHERE f.sandbox_id = ${args.spec.sandboxId} AND f.txid = txid_current() ORDER BY f.id DESC LIMIT 1`)) as any[])[0]?.hit ?? null);
      const before = await settleInterval({ ...args, tx, arrearsEnd, endAt: at, terminal: false, untilPriceChange: true });
      if (!before.claimed) throw await undone(whole || before.deferred ? before : undefined);
      const rest = await settleInterval({ ...args, tx, arrearsEnd });
      // No race can take the rest: the first part holds the watermark's lock. It is still owed, so not a quiet NONE.
      if (!rest.claimed) throw await undone(rest.deferred ? rest : undefined);
      const keys = [...(before.settlement?.keys ?? []), ...(rest.settlement?.keys ?? [])];
      const writeOff = rest.writeOff ?? before.writeOff;
      return {
        ...rest,
        billed: before.billed || rest.billed,
        micros: before.micros + rest.micros,
        computeSecs: before.computeSecs + rest.computeSecs,
        storageSecs: before.storageSecs + rest.storageSecs,
        idempotencyKey: rest.idempotencyKey ?? before.idempotencyKey,
        settlement: keys.length ? { keys, shipped: false } : null,
        writeOff: writeOff && { ...writeOff, secs: (before.writeOff?.secs ?? 0) + (rest.writeOff?.secs ?? 0) },
      };
    });
  } catch (e) {
    // A split inside a split is undone with the whole of it.
    if (!(e instanceof SplitUndone) || !whole) throw e;
    if (e.hit) await keepFenceHit(args, e.hit);
    if (e.result) return e.result;
    throw new Error(`the rest of a split interval of ${args.spec.sandboxId} was refused; none of it is settled`);
  }
}

/**
 * Write the fence's row again: the rollback took it too. It is what keeps a deleted sandbox's interval open past the
 * reconciler's deadline and what refuses the accumulators cutover. `terminal` is the whole flush's: the refused part
 * may have been the first, which never is.
 */
async function keepFenceHit(args: PartArgs, hit: string): Promise<void> {
  await (args.tx ?? db).transaction((tx: any) => tx.execute(sql`
    INSERT INTO billing_writer_fence_hits (sandbox_id, old_billed_through, new_billed_through, old_storage_billed_through,
           new_storage_billed_through, seg_writer_at, terminal, boundary, write_mode, db_user, application, client_addr,
           client_port, backend_pid, txid, statement_start, query, refused_at)
    SELECT sandbox_id, old_billed_through, new_billed_through, old_storage_billed_through,
           new_storage_billed_through, seg_writer_at, ${args.terminal}, boundary, write_mode, db_user, application, client_addr,
           client_port, backend_pid, txid, statement_start, query, refused_at
      FROM jsonb_populate_record(NULL::billing_writer_fence_hits, ${hit}::text::jsonb)`));
}

/** `enforced` is resolved once, before the transaction the parts share opens. */
type PartArgs = IntervalArgs & { untilPriceChange?: boolean; arrearsEnd?: ArrearsEnd; enforced?: boolean };

async function finalizeOwnedInterval(args: IntervalArgs, owned?: OwnedDelete): Promise<FinalizeResult> {
  const result = await settleInterval(args, owned);
  // Committed, unless the transaction is the caller's: then they count it after their COMMIT.
  if (!args.tx) noteWriteOff(result);
  if (!result.settlement) return result;
  if (args.tx || args.shipLater) {
    // Inside a caller's transaction the outbox row is not visible until that
    // commits; a caller that asked to ship later does not wait either way.
    // The shipper picks it up on its next pass; nudge it so the pass is soon
    // rather than at the next tick.
    nudgeSettlementShipper();
    return result;
  }
  // Our own transaction has committed: ship now, so the caller (and every
  // test that reads the ledger right after a flush) sees the settled state.
  // A failure here is not a lost settlement — the row stays in the outbox and
  // the shipper retries it — it is reported as unshipped.
  const shipped = await shipKeys(result.settlement.keys);
  return {
    ...result,
    debitedMicros: shipped.debitedMicros,
    debited: shipped.debitedMicros > 0,
    settlement: { keys: result.settlement.keys, shipped: shipped.allShipped },
  };
}

/** Settles the interval in its transaction. What follows the COMMIT (shipping, counting a write-off) is finalizeOwnedInterval's. */
async function settleInterval(args: PartArgs, owned?: OwnedDelete): Promise<FinalizeResult> {
  const { spec, endAt, computeUntil, terminal } = args;
  const archive = !!args.archive && !terminal;
  const fromArchived = args.fromArchived ?? null;
  const basePrices = args.prices ?? livePrices();
  const allPrices: SamplePrices = fromArchived
    ? { ...basePrices, storage: storagePriceFor('archived', {
        ...basePrices, archivedStorage: basePrices.archivedStorage ?? Math.round(cfgNumber(K.ARCHIVED_STORAGE_PRICE)) }) }
    : basePrices;
  const billStorage = cfgBool(K.BILL_STORAGE);
  const endMs = endAt.getTime();
  if (!Number.isFinite(endMs)) return NONE;

  // Resolved BEFORE the transaction opens — see debitEnabledFor.
  const enforced = owned ? owned.enforced : args.enforced ?? await debitEnabledFor(spec.orgId, args.flags);

  // REFUSE TO SETTLE WITHOUT REPLAY PROTECTION, the same way the Stripe webhook
  // does. The debit below claims its ledger row with a targetless ON CONFLICT DO
  // NOTHING, so credit_ledger_idempotency_key_key is the only thing standing
  // between a replayed flush and a second charge — and that index is built ONLY
  // by the hand-applied migration lane, so a `db:migrate`-only database has the
  // column and no unique key at all. This path never asked before, which left
  // the guard covering Stripe and promotions while the flush (one of the two
  // largest movers of money here) ran unprotected.
  //
  // Deferring, NOT dropping: nothing is metered, no watermark moves, no
  // finalized_at is stamped, so the interval is still owed and the next flush —
  // or the reconciler's close-out sweep — bills it once the index is repaired.
  // Asked only when a debit is actually owed, so an unenforced org (most of the
  // fleet, and every dev database) still meters normally.
  if (!owned && args.enforced === undefined && enforced && !(await ledgerDedupReady())) {
    console.error(`[billing] refusing to settle sandbox=${spec.sandboxId}: the ledger dedup guard is NOT ` +
                  'enforcing, so a replayed debit would charge twice; nothing is metered, the watermark is ' +
                  'NOT advanced and this interval remains billable. ' +
                  'Apply apps/api/migrations/2026-07-25-credit-ledger-indexes.sql');
    return DEFERRED;
  }

  const run = async (tx: any): Promise<FinalizeResult> => {
    // ONE snapshot for the WHOLE settlement, resolved before anything consults
    // it. Not a tidiness point: resolving the mode twice lets a single
    // settlement observe two generations of the config -- an old accumulator
    // answer when it reads the open segments and a new rows answer when it
    // writes -- and that interval advances the watermark while landing in
    // neither sink. billingWriteMode.test.ts asserts the call count for exactly
    // this reason, and caught it when the segment read added a second one.
    const cachedSinks = owned?.cachedSinks ?? billingSinks();
    // Take the shared generation lock before the watermark lock.  The resume
    // transition takes its exclusive counterpart first, so an old generation
    // cannot claim after the transition commits and the two paths cannot invert
    // their lock order.
    // The advisory lock and its two config reads (lockBillingConfig's raw
    // batch), then the watermark FOR UPDATE and liveness check share a flight
    // on the transaction's one connection. The lock still executes first. If
    // its try-lock is denied the reads were wasted and nothing is written.
    // The boundary is re-read AGAIN behind the watermark lock in this batch:
    // the earlier generation snapshot cannot replace that cutover fence.
    const [generation, wmRows, readAlive, boundaryRows, rowsSeg] = owned?.initial ?? await intervalReads(tx, spec.sandboxId);
    const aliveRows = owned ? owned.alive : readAlive;
    if (!generation) return DEFERRED;
    // A lifecycle flush can replan from the authoritative mode because it has
    // not yet read an anchor. Do not discard a stop interval merely because a
    // different control-plane cache has not refreshed.
    const mode = generation.mode;
    if (mode !== 'disabled' && mode !== 'events' && mode !== 'dual' && mode !== 'accumulators') {
      console.error(`[billing] refusing flush: invalid locked billing.write_mode ${JSON.stringify(mode)}`);
      return DEFERRED;
    }
    const sinks = {
      ...cachedSinks,
      mode: mode as typeof cachedSinks.mode,
      metering: mode !== 'disabled',
      rows: mode === 'events' || mode === 'dual',
      accumulators: mode === 'dual' || mode === 'accumulators',
    };
    // Disabled flushes settle nothing and must not wait on a watermark while
    // holding the shared generation lock; that would delay the exclusive resume
    // operation behind an interval it is about to deliberately forfeit.
    if (!sinks.metering) return NONE;
    const resumeMs = generation.resumeAt === '' ? null : Date.parse(generation.resumeAt);
    if (generation.resumeAt !== '' && !Number.isFinite(resumeMs)) {
      console.error('[billing] refusing flush: billing.resume_at is invalid; watermark is untouched');
      return DEFERRED;
    }
    // The boundary is read below, AFTER the watermark row lock — see there.
    let boundaryMs: number | null = null;
    // Read the watermark under a row lock. FOR UPDATE here is belt-and-braces on
    // top of the CAS below: it serializes two terminal flushes racing each other
    // (double DELETE, reaper vs user stop) so the loser sees the advanced value.
    // ::text renderings are the CAS fence. Postgres keeps MICROSECOND precision
    // while a JS Date truncates to milliseconds, so comparing a round-tripped Date
    // back to the column silently never matches and every interval is dropped as a
    // lost race. Comparing the DB's own text to itself is exact by construction.
    const [wm] = wmRows;

    // The open segments, read AFTER the FOR UPDATE above and therefore behind the
    // same row lock. The sampler needs open_ver in its compare-and-swap to fence
    // this read; the flush does not, because holding the watermark row lock from
    // the SELECT to the UPDATE serialises it against every other biller by
    // itself. That is also why a separate statement is safe here and would not
    // be in the sampler.
    const openSegs: OpenSegment[] = [];
    // The flush holds this row's lock from the SELECT through the UPDATE, so the
    // fence is belt-and-braces against the sampler -- but it is NOT redundant
    // against the CUTOVER, which bumps open_ver on every watermark without
    // touching billed_through. Without it a flush that read its anchors before
    // the cutover still wins afterwards and settles against a boundary that
    // moved underneath it.
    const observedOpenVer = Number((wm as any)?.open_ver ?? 0);

    // THE SANDBOX ITSELF MUST STILL EXIST — refuse to debit a ghost.
    //
    // sandbox_billing_watermark carries NO foreign key to `sandboxes`, on
    // purpose: usage is a financial record and has to outlive the row it
    // describes (see the table comment in db/schema.ts, and the org/user columns
    // that exist so usage can be attributed without that join). The price of it
    // is a watermark that stays open and claimable after the row is hard-deleted
    // — purgeSoftDeletedSandboxes at 30 days, and the failed-start TTL purge,
    // neither of which touches this table. A live database had four such orphans.
    //
    // Nothing else in this function would notice. Every anchor it bills from is
    // read from the WATERMARK, and the shape and attribution come from the
    // CALLER's spec, so a stale id — a retry, a queued job, a replayed host
    // command, a sweep over this table — settles an interval and DEBITS an org
    // for a sandbox that no longer exists. There was no check anywhere.
    //
    // Read inside the settlement transaction and after the watermark's FOR
    // UPDATE. This refuses an id that was already purged before this read. It
    // does not lock the sandbox row: a concurrent purge can commit afterwards,
    // and this settlement then linearizes before that purge as historical
    // accounting. Placed BEFORE the create-the-missing-watermark branch below,
    // which would otherwise mint a fresh orphan anchor for a sandbox that is
    // already gone.
    //
    // NONE, not a throw: callers must not start failing for a sandbox that
    // legitimately disappeared (a delete flush that throws wedges the delete).
    // Logged at error level because a ghost flush means something upstream is
    // still holding an id past its row, and that is worth finding.
    const [alive] = aliveRows;
    if (!alive) {
      console.error(`[billing] refusing to settle sandbox=${spec.sandboxId}: the sandboxes row is GONE `
        + '(hard-purged), so this flush would debit an org for a sandbox that no longer exists. Nothing is '
        + 'metered and the watermark is untouched; the reconciler close-out stamps orphan watermarks '
        + 'finalized. Something is still holding this id — find it.');
      return NONE;
    }
    const shape: Spec = { ...spec, gpus: alive.gpus, gpuModel: alive.gpu_model, ...(alive.root_volume ? { diskGb: 0 } : {}) };

    // No watermark and nothing to finalize: a sandbox that predates the watermark
    // table and was never sampled. Create one at endAt so future intervals are
    // anchored, and bill nothing (we cannot know the real base, and guessing
    // created_at is how the old code over-billed).
    if (!wm) {
      await tx.execute(sql`
        INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, finalized_at, updated_at)
        VALUES (${spec.sandboxId}, ${endAt.toISOString()}::timestamptz, ${endAt.toISOString()}::timestamptz,
                ${terminal ? endAt.toISOString() : null}::timestamptz, now())
        ON CONFLICT (sandbox_id) DO NOTHING
      `);
      return NONE;
    }
    // Already closed out. A racing sampler or a second delete must bill nothing.
    if (wm.finalized_at) return NONE;

    if (sinks.accumulators) {
      // THE BOUNDARY, READ FROM THE DATABASE AND FROM INSIDE THE ROW LOCK.
      //
      // From the database, never the config cache, because loadConfig keeps the
      // last-known map when a refresh fails: a process with a wedged refresh
      // would otherwise hold a stale boundary indefinitely and extend a segment
      // across one it has never heard of. The flush is the likelier offender of
      // the two writers — it runs on whichever process served the request, not
      // on the single sampler leader.
      //
      // And AFTER the FOR UPDATE above, not before it, which is where this read
      // used to sit. A cutover committing between the two statements gave a
      // settlement that goes on to WIN its compare-and-swap but was planned with
      // no boundary at all, so it extends a segment straight across C and its
      // lower half is counted as raw rows and inside the segment both. Nothing
      // errors and the money is right, so only a windowed read shows it. The
      // boundary's lead time made that window unlikely, not impossible; holding
      // the same lock for the boundary and for the claim makes it unreachable.
      //
      // The reads were already sent behind the watermark lock above. Only
      // decode them once the locked generation and live watermark require
      // accumulators; denied/disabled/finalized paths discard their answers.
      const [b] = boundaryRows;
      boundaryMs = writerBoundaryMs(b?.txt);
      for (const g of rowsSeg) {
        if (g.bill_state !== 'compute' && g.bill_state !== 'storage') continue;
        openSegs.push({
          id: String(g.id), kind: g.bill_state,
          cpu: g.cpu == null ? null : Number(g.cpu),
          ramMb: g.ram_mb == null ? null : Number(g.ram_mb),
          diskGb: g.disk_gb == null ? null : Number(g.disk_gb),
          cpuPriceMicros: g.cpu_price_micros == null ? null : Number(g.cpu_price_micros),
          ramPriceMicros: g.ram_price_micros == null ? null : Number(g.ram_price_micros),
          storagePriceMicros: g.storage_price_micros == null ? null : Number(g.storage_price_micros),
          periodStartMs: new Date(g.period_start).getTime(),
          settledThroughMs: new Date(g.settled_through).getTime(),
          gpus: Number(g.gpus),
          gpuModel: g.gpu_model ?? null,
          gpuPriceMicros: g.gpu_price_micros == null ? null : Number(g.gpu_price_micros),
        });
      }
    }

    const rawComputeBaseMs = new Date(wm.billed_through).getTime();
    const rawStorageBaseMs = wm.storage_billed_through
      ? new Date(wm.storage_billed_through).getTime()
      : rawComputeBaseMs;
    // The sub-millisecond the driver truncated off the stored watermark. Used
    // only to push the END of a capped deferral past it, never the base.
    const storageSubMs = anchorSubMs(wm.storage_txt ?? wm.billed_txt);
    // Floor arithmetic at the persisted epoch but preserve the original anchor
    // text in the claim below. An old endAt simply produces no post-resume bill.
    //
    // billable_since floors it the same way per sandbox: the span this sandbox
    // spent in a state the sampler does not bill (failed-start, archived, ...)
    // is not billed by a flush either. Without it a /resize of a failed-start
    // box, or a stop after returning from one, bills the parked gap.
    //
    // An archived box's floor is the instant it was archived, captured by the
    // caller: the row's own billable_since may already be re-stamped by the exit.
    const sinceRaw = fromArchived ? fromArchived.since : alive.billable_since;
    const lo = parkedFloorMs(resumeMs, sinceRaw == null ? null : new Date(sinceRaw).getTime());
    const computeBaseMs = lo == null ? rawComputeBaseMs : Math.max(rawComputeBaseMs, lo);
    const storageBaseMs = lo == null ? rawStorageBaseMs : Math.max(rawStorageBaseMs, lo);

    // A flush is the last settlement this interval gets, so it bills everything
    // inside billing.max_arrears_secs, as the sampler does when catching up.
    // Capping it at MAX_SAMPLE_SECS wrote off the rest of any sandbox the
    // sampler had fallen behind on (prod 2026-10-28: ~54,000 s per archived box).
    const capSecs = catchUpCapSecs(Math.max(0, Math.round(cfgNumber(K.MAX_ARREARS_SECS))));
    const span = computeUntil ? gpuPriceSpan(shape, allPrices, computeBaseMs, endMs) : { prices: allPrices, endMs };
    // Part of a split interval: bounded where the whole one is, not again from here.
    const part = args.arrearsEnd;
    if (span.endMs < endMs) {
      throw new PriceChangeInside(new Date(span.endMs), part ?? { computeMs: computeBaseMs + capSecs * 1000, storageMs: storageBaseMs + capSecs * 1000 });
    }
    const { prices } = span;
    const computeSecs = computeUntil ? boundedSecs(computeBaseMs, Math.min(endMs, part?.computeMs ?? endMs), capSecs) : 0;
    const storageSecs = billStorage ? boundedSecs(storageBaseMs, Math.min(endMs, part?.storageMs ?? endMs), capSecs) : 0;

    // WHAT THE CLAMP LEFT BEHIND, AND WHICH HALF OF IT CAN STILL BE RECOVERED.
    //
    // boundedSecs caps a settlement at billing.max_arrears_secs. Advancing the watermark
    // to endAt regardless steps over everything past the cap — the same defect
    // the sampler carried, and here it is worse, because a flush is the last
    // chance anyone gets at those seconds.
    //
    // STORAGE on a stop flush CAN be deferred: a stopped rootfs keeps accruing
    // and the sampler settles it on the next cycle, so the watermark advances
    // only to what was billed and the remainder is billed later.
    //
    // COMPUTE cannot. The sandbox is leaving a compute state, so no later
    // settlement will ever bill those seconds; and a TERMINAL flush stamps
    // finalized_at, after which nothing is billed for this sandbox at all.
    // Those seconds are genuinely forgiven, so they are counted into
    // platinum_billing_forgiven_secs_total and named in the log rather than
    // quietly dropped.
    // Nor on an archive flush: storage stops accruing at endAt, so no later
    // settlement owns anything past it.
    const canDeferStorage = !terminal && !archive && billStorage;
    // A part goes exactly as far as it billed, however short it is: what is left
    // is the next part's, or past the bound.
    const newStorageMs = canDeferStorage
      ? (part ? computeSettledThroughMs : settledThroughMs)(storageBaseMs, storageSecs, endMs, storageBaseMs === rawStorageBaseMs ? storageSubMs : 0)
      : endMs;
    const forgiven =
      (computeUntil ? Math.max(0, Math.floor((endMs - computeBaseMs) / 1000) - computeSecs) : 0)
      + (billStorage && !canDeferStorage
          ? Math.max(0, Math.floor((endMs - storageBaseMs) / 1000) - storageSecs) : 0);

    // Advance only the watermarks we actually billed, and only from the value we
    // observed. GREATEST keeps the watermark monotonic if endAt is somehow older.
    // A part wholly past the arrears bound bills nothing and still moves on:
    // those seconds are written off above.
    const newCompute = computeSecs > 0 || (part && computeUntil && endMs > computeBaseMs) ? endAt.toISOString() : String(wm.billed_txt);
    const newStorage = storageSecs > 0 || (part && billStorage && !canDeferStorage && endMs > storageBaseMs)
      ? new Date(newStorageMs).toISOString()
      : String(wm.storage_txt ?? wm.billed_txt);

    // Build the rows BEFORE the claim so the accumulator increments can ride the
    // SAME compare-and-swap, exactly as the sampler does. buildRows is pure, so
    // hoisting it changes nothing except making the increment atomic with the
    // claim: lose the race and neither the rows nor the accrual happen.
    //
    // Without this the stop and delete flushes would write billing_events rows
    // the accumulators never saw, and the two representations would silently
    // diverge the first time any sandbox stopped — which is every sandbox.
    // The two per-resource ends are the SAME values the watermark advance and
    // the segment planner below use — newCompute/endMs for compute, newStorageMs
    // for storage — so a row, its segment and its watermark cannot disagree
    // about which interval was settled. Deriving them a second time here is
    // exactly how the sampler and the flushes drifted apart before
    // billingMeter.ts existed, so they are read, not recomputed.
    const rows = buildRows(shape, {
      computeSecs, storageSecs, prices,
      computeToMs: endMs, storageToMs: newStorageMs,
      ...(fromArchived ? { storageTier: 'archive' } : {}),
    });
    // A stop or delete must not try to settle anything while metering is off.
    // Returning NONE leaves the watermark untouched. The resume epoch floors
    // the next successful settlement, so this disabled interval is never
    // retro-billed.
    if (!sinks.metering) return NONE;
    const accWrite = sinks.accumulators;
    const d = accWrite ? deltaFor(rows) : ZERO_DELTA;
    const accSet = accWrite ? sql`
             org_id     = COALESCE(org_id, ${spec.orgId}),
             user_id    = COALESCE(user_id, ${spec.userId ?? null}),
             opened_at  = COALESCE(opened_at, now()),
             life_cpu_secs         = life_cpu_secs         + ${d.cpuSecs},
             life_ram_gib_secs     = life_ram_gib_secs     + ${d.ramGibSecs},
             life_storage_gib_secs = life_storage_gib_secs + ${d.storageGibSecs},
             life_sample_count     = life_sample_count     + 1,
             open_ver              = open_ver              + 1,
             -- clock_timestamp(), NOT now() -- see the same stamp in
             -- billing.ts. A transaction-constant stamp makes a second
             -- settlement of one watermark in one transaction look exactly like
             -- a build that cannot stamp at all, and the fence refuses it.
             seg_writer_at         = clock_timestamp(),` : sql``;
    // Only an owning accumulator-only flush can carry the claim with its
    // terminal batch: no event INSERT or caller SAVEPOINT consumes its reply.
    // The watermark lock above fixes the next version; a server-side assertion
    // below MUST abort a refused/altered claim before any speculative plan runs.
    const batchClaim = !args.tx && accWrite && !sinks.rows;
    const claimQuery = sql`
      UPDATE sandbox_billing_watermark
         SET billed_through = GREATEST(billed_through, ${newCompute}::timestamptz),
             storage_billed_through = GREATEST(COALESCE(storage_billed_through, billed_through), ${newStorage}::timestamptz),${accSet}
             -- finalized_at is stamped with now(), NOT endAt: endAt can legitimately
             -- be an old stopped_at (or epoch when there is no honest interval end),
             -- and the column records WHEN we closed the sandbox out, not what period
             -- it covered.
             finalized_at = ${terminal ? sql`now()` : sql`NULL`},
             updated_at = now()
       WHERE sandbox_id = ${spec.sandboxId}
         AND billed_through = ${String(wm.billed_txt)}::timestamptz
         AND finalized_at IS NULL${accWrite ? sql` AND open_ver = ${observedOpenVer}` : sql``}
       RETURNING sandbox_id, open_ver
    `;
    const claimed = batchClaim ? [] : await tx.execute(claimQuery) as any[];
    // The batched path asserts its claim on the server before writes/COMMIT.
    // All other callers retain their historical lost-race behavior.
    if (!batchClaim && claimed.length === 0) return NONE;

    // An events-mode resume still has to close a segment opened by a prior dual
    // generation. The ordinary segment planner is inactive in events mode, and
    // the shared generation lock excludes a concurrent transition while this
    // winner closes it.
    if (!accWrite && resumeMs != null && (rawComputeBaseMs < resumeMs || rawStorageBaseMs < resumeMs)) {
      await closeOpenSegments(tx, 'reanchor', { sandboxIds: [spec.sandboxId] });
    }

    // One period literal for this settlement, shared by the accrual upsert and
    // the debit update. ISO text plus an explicit cast: a Date bound through
    // this path is handed to the driver as a value it will not serialise.
    const period = new Date(periodStartMs(endAt.getTime())).toISOString();
    await insertRows(tx, rows, endAt, sinks.rows);
    const micros = rows.reduce((s, r) => s + r.micros, 0);

    let closeKinds: string[] = [];
    let terminalPlanQueries: ReturnType<typeof guardedSegmentPlanQueries> = [];
    if (accWrite) {
      // A terminal flush closes BOTH resources: after finalized_at is stamped no
      // further interval is ever billed for this sandbox, so a segment left open
      // would sit there for good, read as still accruing by every windowed
      // reader (which uses settled_through as the effective end) and block the
      // partial unique index if the sandbox id were ever reused.
      //
      // A stop flush closes compute only. Storage keeps accruing: a stopped
      // rootfs still occupies NVMe, which is the whole reason the two watermarks
      // are separate.
      const billable = terminal
        ? { compute: false, storage: false }
        : { compute: !computeUntil, storage: billStorage && num(shape.diskGb) > 0 };
      const plan = planSegments({
        sandboxId: spec.sandboxId,
        orgId: spec.orgId,
        userId: spec.userId ?? null,
        open: openSegs,
        settlements: settlementsFromRows({
          rows,
          // Both bases are the watermarks observed above. The flush has no
          // started_at clamp of its own: computeUntil already decides whether
          // compute is billed at all.
          computeFromMs: computeBaseMs, computeSecs,
          storageFromMs: storageBaseMs, storageSecs,
          toMs: endMs,
          // Matches newStorageMs above. A segment whose settled_through ran past
          // the watermark would make the next settlement's base look like a gap.
          storageToMs: newStorageMs,
          // Against endMs for BOTH resources, not against each one's own end:
          // compute's clipped tail is written off with the watermark already
          // at endMs (span > billed), and deferred storage stops short of it
          // and carries the rest. Either way the settlement did not cover what
          // it was asked to, and is isolated rather than folded into the
          // segment it continues.
          computeTruncated: settlementTruncated(computeBaseMs, endMs, computeSecs),
          storageTruncated: settlementTruncated(storageBaseMs, endMs, storageSecs),
          shape: { cpu: shape.cpu, ramMb: shape.ramMb, diskGb: shape.diskGb, gpus: num(shape.gpus), gpuModel: shape.gpuModel },
          prices: { cpu: prices.cpu, ram: prices.ram, storage: prices.storage },
        }),
        billable,
        newOpenVer: batchClaim ? observedOpenVer + 1 : Number(claimed[0]?.open_ver ?? 0),
        // Resolved once, from the same config generation as `sinks` above. A
        // delayed flush -- one whose endAt was captured before the cutover but
        // which settles after it -- must not extend a segment across the
        // boundary, or its seconds are counted as raw rows AND inside the
        // segment.
        boundaryMs,
      });
      // The terminal close is stamped with 'delete' rather than the planner's
      // 'stop'/'flag', because which of the two it would have said is an
      // accident of which resource stopped first and the question a reader
      // actually asks of a closed segment is whether the sandbox is gone.
      if (terminal) for (const c of plan.close) c.reason = 'delete';
      if (!args.tx && !sinks.rows) {
        // The locked claim leads this same batch when batchClaim is set.
        // Count/version and plan guards abort before its terminal COMMIT.
        terminalPlanQueries = guardedSegmentPlanQueries([plan]);
      } else {
        await applySegmentPlans(tx, [plan]);
      }

      // SETTLE, THEN CLOSE. The plan above folds this flush's final seconds into
      // the segment -- which is right, those seconds were billed -- but the
      // planner only closes a resource that produced NO settlement. A stop
      // flush produces one and then compute stops for good, so without this the
      // compute segment would be left open across the stop, keep its slot in the
      // partial unique index, and read as still accruing to every windowed
      // reader (which takes settled_through as the effective end). The same
      // applies to both resources on a terminal flush.
      //
      // Idempotent by construction: it closes only rows that are still open, so
      // when the planner already closed them this matches nothing.
      // Up to a price change only: the sandbox still runs, and the settlement
      // of the rest closes the segment for the price.
      closeKinds = terminal ? ['compute', 'storage'] : (computeUntil && !args.untilPriceChange ? ['compute'] : []);
    }

    // WHAT THIS FLUSH OWES, handed over rather than written here. The period
    // accrual (billing_usage_period_org/user) and the credit debit are writes
    // to GLOBAL tables (db/ownership.ts) and cannot join this regional
    // transaction. They used to be here, "same transaction, winners only". The
    // claim above is still the promise that these seconds are paid for; the
    // promise is now kept by ONE outbox row committed with the claim, keyed by
    // the usage idempotency key — the same key the ledger dedups on — and
    // shipped to the global database by billingSettlementShip: right after
    // this transaction commits when finalizeInterval owns it, otherwise by the
    // region's shipper loop within seconds. At-least-once shipping, exactly-
    // once application (billing_settlement_claims). Nothing about the key or
    // the ledger row's shape changes, so an interval in flight at deploy still
    // dedups against a row the old code wrote.
    //
    // The single-period residual noted in the old accrual code stands: this
    // files everything under endAt's month.
    const key = usageIdempotencyKey(spec.sandboxId, String(wm.billed_txt), String(wm.storage_txt ?? wm.billed_txt));
    const microsInt = Math.round(micros);
    const settles = accWrite && microsInt > 0
      ? (periodDeltas([{ id: spec.sandboxId, orgId: spec.orgId, userId: spec.userId ?? null }],
          new Map([[spec.sandboxId, new Map([[periodStartMs(endAt.getTime()), d]])]])).org[0]?.settles ?? 1)
      : 1;
    const meta = { sandboxId: spec.sandboxId, computeSecs, storageSecs, terminal, source: 'flush', period };
    const owedRows = microsInt > 0 ? [
      ...(accWrite ? [{ key: `${key}#org`, kind: 'flush' as const, target: 'org' as const, orgId: spec.orgId, sandboxId: spec.sandboxId, periodStart: period, micros: microsInt, settles, metadata: meta }] : []),
      ...(accWrite && spec.userId ? [{ key: `${key}#user`, kind: 'flush' as const, target: 'user' as const, orgId: spec.orgId, userId: spec.userId, sandboxId: spec.sandboxId, periodStart: period, micros: microsInt, settles, metadata: meta }] : []),
      ...(enforced ? [{ key, kind: 'flush' as const, target: 'debit' as const, orgId: spec.orgId, sandboxId: spec.sandboxId, periodStart: period, micros: microsInt, bumpDebited: accWrite, metadata: meta }] : []),
    ] : [];
    // The plan has landed. Its final close and the outbox inserts consume no
    // answers from each other: send the close first, then the outbox behind it
    // on this transaction's connection, instead of paying a round trip between
    // them. Both helpers are joined before returning (and committing).
    // On any failure join both, then prefer the close's error over an aborted
    // outbox statement, so a caller's SAVEPOINT can roll the whole flush back.
    let keys: string[];
    if (!args.tx) {
      // Only the transaction OWNER may end it here. Claim and segment-plan
      // checks have succeeded or run server-side before COMMIT. Prebuild the
      // final SQL and carry COMMIT in its flight; send drains every answer and
      // refuses an aborted COMMIT. No transaction work may follow this batch.
      const close = closeKinds.length
        ? closeOpenSegmentsQuery(terminal ? 'delete' : 'stop',
          { sandboxIds: [spec.sandboxId], kinds: closeKinds }) : null;
      const batch = settlementBatch(owedRows);
      keys = batch.keys;
      const guardedClaim = batchClaim ? [sql`
        WITH changed AS (${claimQuery})
        SELECT 1 / CASE WHEN count(*) = 1
          AND coalesce(bool_and(open_ver = ${observedOpenVer + 1}), false)
          THEN 1 ELSE 0 END AS checked FROM changed`] : [];
      const tail = owned?.tail ?? [];
      const sent = await tx.send([...guardedClaim, ...terminalPlanQueries, ...(close ? [close] : []), ...batch.queries, ...tail], { commit: true });
      if (owned && tail.length) owned.tailAnswers = sent.slice(sent.length - tail.length);
    } else {
      // A caller retains its SAVEPOINT and owns the eventual outer COMMIT,
      // even when its transaction happens to have a send method of its own.
      const closing = closeKinds.length
        ? closeOpenSegments(tx, terminal ? 'delete' : 'stop',
          { sandboxIds: [spec.sandboxId], kinds: closeKinds })
        : Promise.resolve(0);
      const [closed, recorded] = await Promise.allSettled([
        closing, recordSettlementRows(tx, owedRows),
      ]);
      if (closed.status === 'rejected') throw closed.reason;
      if (recorded.status === 'rejected') throw recorded.reason;
      keys = recorded.value;
    }
    return {
      claimed: true, billed: rows.length > 0, micros, computeSecs, storageSecs,
      debitedMicros: 0, debited: false,
      idempotencyKey: micros > 0 ? key : null,
      deferred: false,
      settlement: keys.length ? { keys, shipped: false } : null,
      ...(forgiven > 0 ? { writeOff: { secs: forgiven, sandboxId: spec.sandboxId, orgId: spec.orgId, flush: terminal ? 'terminal' : archive ? 'archive' : 'stop' } } : {}),
    };
  };

  // A caller-supplied transaction runs under a SAVEPOINT (see @param tx).
  try {
    return await (owned ? run(owned.tx) : args.tx ? args.tx.transaction(run) : pipelinedTransaction(db, run));
  } catch (e) {
    // An owner's transaction is theirs to roll back; they retry through finalizeInterval.
    if (e instanceof PriceChangeInside && !owned) return settleAcrossPriceChange({ ...args, enforced, prices: basePrices }, e);
    throw e;
  }
}
