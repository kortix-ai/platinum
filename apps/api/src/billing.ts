// Billing — emits events on lifecycle transitions + periodic uptime sampling.
//
// Pricing model (v1, $0.000NN per unit-second; tunable):
//   - cpu-second:  $0.00001 per vCPU-second  ($0.036 / cpu-hour)
//   - ram-mb-sec:  $0.0000001 per MB-second  (~$0.36 / GB-hour)
//   - storage-gb-h: $0.0000002 per GB-hour   (~$0.000005 / hour for typical 1GB)
//
// Events written:
//   - sandbox.create   one event with size class and starting timestamp
//   - sandbox.uptime   one event per cycle per running sandbox; quantity is the
//                      REAL elapsed seconds since that sandbox's last billing
//                      row (capped at MAX_SAMPLE_SECS), not a flat 60
//   - sandbox.delete   final event flushing residual seconds
//   - storage.gb_hour  per-hour per-volume (hooked off the snapshot+volume size)
//
// GET /v1/billing/usage  returns roll-ups for the caller's org.

import { db } from './db/client';
import { billingEvents, sandboxes } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgNumber, cfgBool, K } from './config';
import { useCredits } from './credits';
import type { GateFlags } from './billingGate';
import { evaluateSpendLimits } from './spendLimits';
import { evaluateUserSpendLimits } from './userSpendLimits';
import { sweepAutoTopups } from './autoTopup';
import { sweepBalanceNotifications } from './billingNotify';
import { expireStaleOrders } from './billingOrders';
import { isComputeState, debitEnabledFor } from './billingFinalize';

// Per-unit prices (micro-dollars) are runtime config now — see src/config.ts
// REGISTRY pricing.* (defaults: cpu 10 µ$/cpu-s, ram 0.1 µ$/MB-s, storage 200
// µ$/GB-h). Read at emit time, so a price change applies to future usage only,
// never retroactively (already-written rows keep their unit_price_micros).

let started = false;
let refresherStarted = false;

// How often a non-leader process recomputes the spend-limit gate caches.
//
// Matched to the billing cycle on purpose. Spend only moves when the leader's
// sampler debits, and that runs every 60s, so a follower cannot be more than one
// debit-cycle stale no matter how often it refreshes — polling faster buys no
// enforcement latency and just multiplies the load. This pass issues one
// month-to-date billing_events aggregate per opted-in org and per capped user,
// so it is not free: at 20s on a three-process fleet it was nine times the
// original query volume against the hottest table in the system.
const SPEND_LIMIT_REFRESH_MS = 60_000;
// Spread the fleet out so N processes don't all hit these aggregates in the same
// instant after a synchronised restart.
const SPEND_LIMIT_REFRESH_JITTER_MS = 12_000;

/**
 * Refresh the org + per-user spend-limit gate caches on EVERY control-plane
 * process, leader or not.
 *
 * startBillingSampler runs under runAsLeader because debits, top-ups and
 * threshold emails must happen once per fleet. The spend-limit evaluators were
 * bundled into it, but they are also the ONLY populators of the in-process
 * overLimitCache / userOverLimitCache that the request gate reads. On every
 * non-leader process those maps therefore stayed empty for the life of the
 * process, and an empty map means fail-open: a standby, or either half of a
 * blue-green overlap, served over-limit traffic while the leader 402'd it and
 * mailed the customer that they had been blocked.
 *
 * This pass is refresh-only (notify:false) — no emails, no alerted_mask writes,
 * no period rollover — so running it everywhere adds no duplicate side effects.
 * It no-ops on the leader, whose full sweep already refreshes the same caches.
 *
 * The leadership predicate is INJECTED rather than imported: leader.ts pulls in
 * the dedicated control pool (sqlControl), and importing it here would drag that
 * into the module graph of everything that touches billing, breaking any test
 * that stubs db/client without it. The caller already holds the lease object.
 */
export function startSpendLimitRefresher(
  isLeader: () => boolean = () => false,
  // The pool the scans run on, injected for the same reason as isLeader: this
  // module must not grow imports of infrastructure singletons. Every partial
  // db/client mock in the test suite would have to learn about each new export,
  // and three sandbox test files broke twice doing exactly that.
  scanPool: { execute: (q: any) => Promise<any> } = db,
): void {
  if (refresherStarted) return;
  refresherStarted = true;
  console.log(`[spend-limits] gate refresher starting (cycle=${SPEND_LIMIT_REFRESH_MS / 1000}s, followers only)`);
  (async () => {
    while (true) {
      // The leader already refreshes its own cache as a side effect of the full
      // sweep in startBillingSampler, so skip there rather than run the same two
      // aggregates twice on the busiest process in the fleet.
      if (!isLeader()) {
        try { await evaluateSpendLimits(undefined, { notify: false, ex: scanPool }); }
        catch (e: any) { console.warn(`[spend-limits] refresh err: ${e.message}`); }
        try { await evaluateUserSpendLimits({ notify: false, ex: scanPool }); }
        catch (e: any) { console.warn(`[user-spend-limits] refresh err: ${e.message}`); }
      }
      await Bun.sleep(SPEND_LIMIT_REFRESH_MS + Math.floor(Math.random() * SPEND_LIMIT_REFRESH_JITTER_MS));
    }
  })();
}

export function startBillingSampler(): void {
  if (started) return;
  started = true;
  console.log('[billing] uptime sampler starting (cycle=60s)');
  (async () => {
    while (true) {
      try { await sampleUptime(); } catch (e: any) { console.warn(`[billing] sample err: ${e.message}`); }
      try { await sampleHostSpend(); } catch (e: any) { console.warn(`[billing] host-spend err: ${e.message}`); }
      // Auto top-up runs immediately after this cycle's debits and BEFORE the
      // notification sweep. Ordering is load-bearing: a balance that just crossed
      // its threshold should be recharged first, so the customer is not emailed
      // "you are low on credits" one second before we top them up. Off-session
      // charges are claimed through a partial unique index on topup_attempts, so a
      // cycle that overruns and overlaps the next one cannot double-charge.
      try { await sweepAutoTopups(); } catch (e: any) { console.warn(`[billing] auto-topup err: ${e.message}`); }
      // Spend-limit sweep runs AFTER uptime sampling so it sees this cycle's
      // fresh usage rows when deciding whether an org has crossed its limit.
      try { await evaluateSpendLimits(); } catch (e: any) { console.warn(`[billing] spend-limit err: ${e.message}`); }
      try { await evaluateUserSpendLimits(); } catch (e: any) { console.warn(`[billing] user-spend-limit err: ${e.message}`); }
      // Balance notifications last: they read the balance AFTER debits and after
      // any successful top-up, so the state they report is the state the customer
      // would see in the dashboard. Edge-triggered and deduped in
      // billing_notifications, so a persistently low balance mails once, not every
      // 60 seconds.
      try { await sweepBalanceNotifications(); } catch (e: any) { console.warn(`[billing] balance-notify err: ${e.message}`); }
      // Housekeeping: mark unpaid purchase quotes past their TTL as expired. One
      // indexed UPDATE, so it is cheap to run on the billing cadence even though
      // the TTL is measured in days. Keeps /orders honest and stops an abandoned
      // quote looking claimable forever.
      try { await expireStaleOrders(); } catch (e: any) { console.warn(`[billing] order-expiry err: ${e.message}`); }
      await Bun.sleep(60_000);
    }
  })();
}

// Per-cycle host spend roll-up. Each ready host accrues
// (elapsed_secs / 3600) * price_per_hour_cents into lifetime_cost_cents, where
// elapsed is the real time since the previous roll-up (not a hard-coded 1/60 of
// an hour, which drifted with the cycle's true period). The number surfaces in
// /v1/admin/spend so the admin panel can show "you've burned $X on cloud hosts
// since they were provisioned" without scraping AWS / Scaleway billing APIs.
// Hosts with price=0 (on-prem / unknown) are skipped silently.
//
// The accrual is a DIFFERENCE OF TWO FLOORS on one absolute grid, never a floor
// of the increment. lifetime_cost_cents is an integer column, so
// `+= price_per_hour_cents * 60 / 3600` was integer division on a sub-cent
// amount: any host under $0.60/h produced exactly 0 every single minute and its
// lifetime cost stayed at $0.00 for ever, while every dearer host dropped the
// sub-cent remainder 1440 times a day (a $1/h host accrued 24¢ of a $24 day —
// 1¢ per minute where 1.67¢ was owed). Both floors here are anchored to the
// Unix epoch, so consecutive samples telescope: after any number of cycles the
// total is floor(price * total_seconds / 3600), off by at most one cent IN
// TOTAL rather than by up to one cent per sample. The remainder therefore needs
// neither a micro-cent column nor process memory to survive, and a restart or a
// leader failover simply resumes on the same grid.
//
// It stays an increment rather than `SET = price * age(host)`: the meter is
// resettable (PATCH /v1/admin/hosts/:id/pricing resetLifetime = "start fresh
// from this point") and a corrected price must apply forward only, both of
// which an absolute recompute from created_at would silently undo on the next
// cycle.
//
// The watermark is process-local and deliberately so: this figure is
// admin-informational, never charged to a customer. First cycle after boot
// falls back to 60s, and the watermark only advances after the UPDATE lands, so
// a failed cycle is rolled into the next one (bounded by MAX_SAMPLE_SECS).
export type HostSpendClock = { lastSec: number };
const hostSpendClock: HostSpendClock = { lastSec: 0 };

// `nowMs` and `clock` are injected for tests only — nothing else may pass them.
// They let a test drive hours of accrual without sleeping, on its own watermark,
// the same way the rest of this module injects its pool and its leader predicate
// instead of reaching for module singletons.
export async function sampleHostSpend(nowMs: number = Date.now(), clock: HostSpendClock = hostSpendClock): Promise<void> {
  const nowSec = Math.floor(nowMs / 1000);
  // Math.min pins a clock that stepped BACKWARDS (NTP correction) to the current
  // instant, so the window is empty rather than negative; the GREATEST below is
  // the second belt on the same trousers, since a lifetime meter must never run
  // backwards.
  const fromSec = clock.lastSec === 0
    ? nowSec - 60
    : Math.max(Math.min(clock.lastSec, nowSec), nowSec - MAX_SAMPLE_SECS);
  if (nowSec > fromSec) {
    // numeric, not bigint, for both products: price × epoch-seconds is ~1e13 for
    // a $100/h host today and the quotient alone (~5e9) already overflows int4,
    // so only the DIFFERENCE — bounded by price × MAX_SAMPLE_SECS / 3600 — may be
    // cast back down to the column's type.
    await db.execute(sql`
      UPDATE hosts
         SET lifetime_cost_cents = lifetime_cost_cents + GREATEST(0,
                 floor(price_per_hour_cents::numeric * ${nowSec}::numeric  / 3600)
               - floor(price_per_hour_cents::numeric * ${fromSec}::numeric / 3600))::int
       WHERE price_per_hour_cents > 0
         AND state NOT IN ('lost', 'gone')
    `);
  }
  clock.lastSec = nowSec;
}

// Called from POST /v1/sandboxes when a fresh sandbox is materialized
// (whether warm-claim, restore-clone, or cold-boot).
export async function emitCreate(orgId: string, sandboxId: string, userId: string | null, cpu: number, ramMb: number, diskGb: number): Promise<void> {
  await db.insert(billingEvents).values({
    id: `bill_${ulid()}`,
    orgId,
    sandboxId,
    userId: userId ?? null,
    eventType: 'sandbox.create',
    sizeClass: `${cpu}vcpu_${ramMb}mb_${diskGb}gb`,
    storageTier: 'local-nvme',
    quantity: 1,
    unitPriceMicros: 0,
    ts: new Date(),
  });
}

// The delete/stop flush used to live here (emitDelete -> emitUptimeRow, plus an
// emitStorageRow that never had a caller). It is gone: interval metering is now a
// single fenced primitive in billingFinalize.ts, shared by the sampler, the stop
// flush and the terminal flush. Keeping a second flush path was how the two
// diverged in the first place — that one re-read sandbox state AFTER the handler
// had already overwritten it, so every delete billed to now().

// Shared credit-debit for a computed µ$ amount, applied IN the transaction that
// wrote the metering rows. It used to run afterwards, in its own transaction,
// swallowing its errors: the watermark had already advanced, so a failure there
// meant usage recorded with no debit and no way to reclaim it. Now a failed
// debit rolls the whole batch back and the seconds are re-billed next cycle.
//
// Enforcement scoping is the caller's job (debitEnabledFor, resolved BEFORE the
// transaction opens) — the same allowlist + internal-org scoping the spend gate
// and the reaper honor. Without the org-level check, a pilot rollout
// (allowlist=[org_x]) would silently drain the purchased balances of every
// OUT-of-scope org each sampler cycle, while their dashboard shows
// enforced=false and no banner.
//
// `meta` lands verbatim in credit_ledger.metadata. `idempotencyKey` names the
// interval being paid for, so a replay collapses to one ledger row instead of
// charging the customer twice. Per-sandbox cost attribution still lives in
// billing_events.sandbox_id / user_id, which is what the usage readers and the
// spend limits read.
async function debitCredits(
  tx: { execute: (q: any) => Promise<any> },
  orgId: string, micros: number, meta: Record<string, unknown>, idempotencyKey: string,
): Promise<void> {
  if (!(Math.round(micros) > 0)) return;
  await useCredits({ orgId, amountMicros: micros, idempotencyKey, description: 'sandbox usage', metadata: meta, tx });
}

// ── Uptime sampler ───────────────────────────────────────────────────────
// The sampler bills REAL elapsed seconds, not a hard-coded 60. The "last
// billed instant" for a sandbox is MAX(ts) over its own sandbox.uptime /
// sandbox.create rows — the exact anchor emitDelete already uses, index-backed
// by bill_sbx_ts_idx (sandbox_id, ts). No extra column, no second source of
// truth. Because the rows we write ARE the anchor, a skipped or failed cycle
// is billed on the next one (bounded by MAX_SAMPLE_SECS) and a retry can never
// double-bill.

// Bounds the retro-bill blast radius after a control-plane outage, a leader
// failover, or a row that arrives with a stale anchor. Beyond 15 minutes we
// under-bill, which is the same direction as the old flat-60 behavior and is
// customer-favourable.
export const MAX_SAMPLE_SECS = 900;

// Keyset page size and a hard loop stop, so one pathological cycle can neither
// blow the server-side statement timeout nor spin forever.
// SQL literal for the CAS VALUES list. drizzle cannot parameterise a VALUES join,
// so these are inlined — which means they MUST be validated, not merely quoted.
// Sandbox ids are `sbx_<ulid>` and the timestamps are ISO strings we generated a
// few lines earlier, so anything outside that charset is a bug and is refused
// rather than escaped.
function lit(v: string): string {
  // Sandbox ids (`sbx_<ulid>`) and timestamptz text (`2026-07-25 18:52:03.123456+00`)
  // only. Anything else is a bug in the caller, so refuse rather than escape.
  if (!/^[A-Za-z0-9_:.+ -]+$/.test(v)) throw new Error(`billing: refusing to inline unexpected literal ${JSON.stringify(v)}`);
  return `'${v}'`;
}

const SAMPLE_BATCH = 1000;
const SAMPLE_MAX_BATCHES = 200;

export type SamplePrices = { cpu: number; ram: number; storage: number };

export type SampleCandidate = {
  id: string;
  orgId: string;
  userId: string | null;
  state: string;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  /** billed_through: everything before this is billed for COMPUTE. */
  anchorMs: number | null;
  /** storage_billed_through: tracked separately, since a stopped rootfs accrues. */
  storageAnchorMs?: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
};

export type SampleRow = {
  orgId: string;
  sandboxId: string;
  userId: string | null;
  sizeClass: 'cpu' | 'ram_gib' | 'storage';
  storageTier: string | null;
  quantity: number;
  unitPriceMicros: number;
  /** µ$ this row is worth, using the SAME scaling every reader applies. */
  micros: number;
};

/**
 * Seconds to bill for one sandbox this cycle.
 *
 * base = the sandbox's last billing row, falling back to created_at (emitCreate
 * always writes a row, so the fallback is defensive only). For compute the base
 * is additionally floored at started_at, which is bumped on every transition to
 * running, so a stopped gap is not billed as cpu/ram. Storage has no such clamp:
 * a stopped rootfs still occupies NVMe.
 *
 * `sampledAtMs` MUST be the database clock (the query's now()), never Date.now():
 * the same instant is written as the row's ts, so any skew between the two would
 * drift the anchor a little further every single cycle.
 */
export function computeSampleSecs(args: {
  sampledAtMs: number;
  anchorMs: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
  kind: 'compute' | 'storage';
}): number {
  let base = args.anchorMs ?? args.createdAtMs;
  if (!Number.isFinite(base)) return 0;
  if (args.kind === 'compute' && args.startedAtMs != null && Number.isFinite(args.startedAtMs)) {
    base = Math.max(base, args.startedAtMs);
  }
  const secs = Math.floor((args.sampledAtMs - base) / 1000);
  if (!Number.isFinite(secs)) return 0;
  return Math.min(Math.max(secs, 0), MAX_SAMPLE_SECS);
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Rows for one candidate, byte-identical in shape to emitUptimeRow /
 * emitStorageRow so all four usage readers keep working. size_class MUST stay
 * 'ram_gib' — 'ram_mb' trips the legacy ×10 branch in the readers and misprices
 * by ~102x.
 */
export function buildSampleRows(
  c: SampleCandidate,
  opts: { sampledAtMs: number; prices: SamplePrices; billStorage: boolean },
): { rows: SampleRow[]; capped: boolean } {
  const { sampledAtMs, prices, billStorage } = opts;
  const rows: SampleRow[] = [];
  let capped = false;
  const common = { orgId: c.orgId, sandboxId: c.id, userId: c.userId ?? null };

  // 'stopping' bills compute too: the guest is alive until the host confirms, and
  // prod has had rows wedged there for ~11h. This MUST agree with
  // billingFinalize's COMPUTE_STATES, or the sampler and the flushes disagree
  // about who owns those seconds.
  if (isComputeState(c.state)) {
    const secs = computeSampleSecs({
      sampledAtMs, anchorMs: c.anchorMs, createdAtMs: c.createdAtMs,
      startedAtMs: c.startedAtMs, kind: 'compute',
    });
    if (secs >= MAX_SAMPLE_SECS) capped = true;
    if (secs > 0) {
      const cpuQty = secs * num(c.cpu);
      if (cpuQty > 0) {
        rows.push({ ...common, sizeClass: 'cpu', storageTier: null, quantity: cpuQty,
                    unitPriceMicros: prices.cpu, micros: cpuQty * prices.cpu });
      }
      const ramQty = Math.round(secs * num(c.ramMb) / 1024);
      if (ramQty > 0) {
        rows.push({ ...common, sizeClass: 'ram_gib', storageTier: null, quantity: ramQty,
                    unitPriceMicros: prices.ram, micros: ramQty * prices.ram });
      }
    }
  }

  if (billStorage && num(c.diskGb) > 0) {
    // Storage has its OWN watermark. Feeding it the COMPUTE anchor re-billed the
    // whole span since the last compute sample every cycle for a stopped box,
    // because no compute row is built then, so the compute watermark never moves.
    // Steady state was a 15x over-bill on stopped storage.
    const secs = computeSampleSecs({
      sampledAtMs, anchorMs: c.storageAnchorMs ?? c.anchorMs, createdAtMs: c.createdAtMs,
      startedAtMs: c.startedAtMs, kind: 'storage',
    });
    if (secs >= MAX_SAMPLE_SECS) capped = true;
    const qty = secs * num(c.diskGb);   // GiB-SECONDS
    if (qty > 0) {
      // µ$ = GiB-seconds × per-GiB-HOUR price ÷ 3600 (the readers' scaling).
      rows.push({ ...common, sizeClass: 'storage', storageTier: 'local-nvme', quantity: qty,
                  unitPriceMicros: prices.storage, micros: qty * prices.storage / 3600 });
    }
  }

  return { rows: rows.filter((r) => Number.isFinite(r.quantity) && r.quantity > 0), capped };
}

// Exported for tests only. Nothing else may call it: it runs under
// globalLeader.runAsLeader, so there is exactly one sampler fleet-wide, and a
// second concurrent caller would split intervals (harmless for totals) but
// muddy the per-cycle counters below.
export async function sampleUptime(flags?: GateFlags): Promise<void> {
  // cpu+ram are billed for RUNNING sandboxes only. Storage (disk_gb) is billed
  // only when flags.bill_storage is on, and then for STOPPED sandboxes too —
  // their rootfs.ext4 still occupies host NVMe (standby storage).
  // Flag OFF == prior behavior exactly: running sandboxes, cpu+ram only.
  const billStorage = cfgBool(K.BILL_STORAGE);
  // Prices read ONCE per cycle: a mid-cycle price change applies next cycle,
  // same as before. Rounded because quantity/unit_price_micros are bigint
  // columns and a fractional price would abort the whole insert.
  const prices: SamplePrices = {
    cpu: Math.round(cfgNumber(K.CPU_PRICE)),
    ram: Math.round(cfgNumber(K.RAM_PRICE)),
    storage: Math.round(cfgNumber(K.STORAGE_PRICE)),
  };

  const t0 = Date.now();
  const owed = new Map<string, { micros: number; boxes: number }>();
  let cursor = '';
  let candidates = 0, written = 0, capped = 0, zeroSecs = 0, batches = 0, lost = 0, debited = 0;

  for (; batches < SAMPLE_MAX_BATCHES; batches++) {
    // The LATERAL is this sandbox's billing anchor. HARD CONSTRAINT for any
    // future billing_events retention purge (a rollup table, DATA-B2): it MUST
    // preserve the latest sandbox.uptime/sandbox.create row for every live
    // sandbox, or each one retro-bills up to MAX_SAMPLE_SECS on the next cycle.
    // The anchor is sandbox_billing_watermark, NOT MAX(billing_events.ts). The old
    // LATERAL was a read-then-write with no atomicity, so two concurrent samplers
    // both read the same anchor and both billed the same seconds. The watermark is
    // claimed by compare-and-swap below, in the same transaction as the insert, and
    // it is the SAME anchor the stop and delete flushes advance — one source of
    // truth, so a flush and a sample can never bill overlapping intervals.
    // finalized_at excludes sandboxes that have been closed out for good.
    const found = await db.execute(sql`
      SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state,
             s.started_at, s.created_at,
             w.billed_through         AS anchor_ts,
             w.storage_billed_through AS storage_anchor_ts,
             -- Exact text renderings for the compare-and-swap. Postgres keeps
             -- MICROSECOND precision while a JS Date truncates to milliseconds, so
             -- fencing on a round-tripped Date silently never matches and every
             -- interval is dropped as a lost race. Comparing the DB's own text back
             -- to itself is exact by construction.
             w.billed_through::text         AS anchor_txt,
             w.storage_billed_through::text AS storage_anchor_txt,
             now()                    AS sampled_at
        FROM ${sandboxes} s
        JOIN sandbox_billing_watermark w
          ON w.sandbox_id = s.id AND w.finalized_at IS NULL
       WHERE s.state ${billStorage ? sql`IN ('running', 'stopping', 'stopped')` : sql`IN ('running', 'stopping')`}
         AND s.deleted_at IS NULL
         AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
         AND s.id > ${cursor}
       ORDER BY s.id
       LIMIT ${SAMPLE_BATCH}
    `) as any[];
    if (found.length === 0) break;
    cursor = found[found.length - 1].id;
    candidates += found.length;

    const pending: SampleRow[] = [];
    const batchOwed = new Map<string, { micros: number; boxes: number }>();
    // Per-sandbox CAS tuples: (id, observed watermark, new watermark, new storage
    // watermark). Only sandboxes whose observed value still matches at UPDATE time
    // get their rows written.
    const claims: Array<{ id: string; observed: string; storageObserved: string; next: string; nextStorage: string; orgId: string }> = [];
    const rowsBySandbox = new Map<string, SampleRow[]>();
    for (const r of found) {
      const built = buildSampleRows({
        id: r.id,
        orgId: r.org_id,
        userId: r.created_by ?? null,
        state: r.state,
        cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb,
        anchorMs: r.anchor_ts ? new Date(r.anchor_ts).getTime() : null,
        storageAnchorMs: r.storage_anchor_ts ? new Date(r.storage_anchor_ts).getTime() : null,
        createdAtMs: new Date(r.created_at).getTime(),
        startedAtMs: r.started_at ? new Date(r.started_at).getTime() : null,
      }, { sampledAtMs: new Date(r.sampled_at).getTime(), prices, billStorage });
      if (built.capped) capped++;
      if (built.rows.length === 0) { zeroSecs++; continue; }
      rowsBySandbox.set(r.id, built.rows);
      const sampledIso = new Date(r.sampled_at).toISOString();
      const observed = String(r.anchor_txt);
      // Compute advances only when compute was billed; storage only when storage
      // was billed. A running box bills both, a stopped box (bill_storage on)
      // bills storage alone, so the two watermarks legitimately diverge.
      const billedCompute = built.rows.some((x) => x.sizeClass === 'cpu' || x.sizeClass === 'ram_gib');
      const billedStorage = built.rows.some((x) => x.sizeClass === 'storage');
      // The storage watermark we READ, under the same COALESCE the SET uses. It
      // has to be part of the CAS: for a stopped box nothing compute-side was
      // billed, so `next === observed` and a predicate on billed_through alone
      // stays true after the winning UPDATE — both samplers would match and both
      // would debit the same GiB-hours. Fencing on the storage watermark too
      // makes the compare-and-swap actually swap something in that case.
      const storageObserved = r.storage_anchor_txt ? String(r.storage_anchor_txt) : observed;
      claims.push({
        id: r.id,
        orgId: r.org_id,
        observed,
        storageObserved,
        next: billedCompute ? sampledIso : observed,
        nextStorage: billedStorage ? sampledIso : storageObserved,
      });
    }

    if (claims.length > 0) {
      const sampledAt = new Date(found[0].sampled_at);
      // Whose debits are in scope. Resolved BEFORE the transaction opens:
      // billingEnforcedFor is fail-open and swallows its own lookup errors, and
      // a statement that errored inside an open transaction poisons it (25P02) —
      // one bad scope lookup would otherwise defer the whole batch's metering.
      const enforced = new Map<string, boolean>();
      for (const orgId of new Set(claims.map((c) => c.orgId))) {
        enforced.set(orgId, await debitEnabledFor(orgId, flags));
      }
      let claimedIds: string[] = [];
      let batchDebited = 0;
      try {
        // CLAIM-THEN-WRITE-THEN-SETTLE, one transaction. The UPDATE only matches
        // rows whose watermark is still what we read, so a concurrent sampler (or
        // a stop / delete flush that ran in between) loses and its interval is
        // simply not written twice. Rows are inserted for the winners ONLY, and
        // the debit that pays for them commits with them.
        await db.transaction(async (tx) => {
          // Build per sandbox so ONE unexpected literal defers ONE sandbox instead of
          // aborting the whole batch. lit() throws by design (it refuses to escape
          // rather than risk an injection), and timestamptz text rendering depends
          // on the session DateStyle, so a single odd row must not stop the fleet
          // from being billed this cycle and every cycle after.
          const usable: typeof claims = [];
          const parts: string[] = [];
          for (const c of claims) {
            try {
              parts.push(`(${lit(c.id)},${lit(c.observed)}::timestamptz,${lit(c.storageObserved)}::timestamptz,${lit(c.next)}::timestamptz,${lit(c.nextStorage)}::timestamptz)`);
              usable.push(c);
            } catch (e: any) {
              console.warn(`[billing] skipping ${c.id} this cycle: ${e.message}`);
            }
          }
          if (parts.length === 0) return;
          claims.length = 0; claims.push(...usable);
          const values = parts.join(',');
          const won = await tx.execute(sql`
            UPDATE sandbox_billing_watermark w
               SET billed_through = GREATEST(w.billed_through, v.next),
                   storage_billed_through = GREATEST(COALESCE(w.storage_billed_through, w.billed_through), v.next_storage),
                   updated_at = now()
              FROM (VALUES ${sql.raw(values)}) AS v(sandbox_id, observed, storage_observed, next, next_storage)
             WHERE w.sandbox_id = v.sandbox_id
               AND w.billed_through = v.observed
               AND COALESCE(w.storage_billed_through, w.billed_through) = v.storage_observed
               AND w.finalized_at IS NULL
            RETURNING w.sandbox_id
          `) as any[];
          claimedIds = won.map((x: any) => x.sandbox_id as string);
          if (claimedIds.length === 0) return;
          const winners = new Set(claimedIds);
          const toWrite: SampleRow[] = [];
          for (const id of winners) toWrite.push(...(rowsBySandbox.get(id) ?? []));
          if (toWrite.length === 0) return;
          await tx.insert(billingEvents).values(toWrite.map((r) => ({
            id: `bill_${ulid()}`,
            orgId: r.orgId,
            sandboxId: r.sandboxId,
            userId: r.userId,
            eventType: 'sandbox.uptime' as const,
            sizeClass: r.sizeClass,
            storageTier: r.storageTier,
            quantity: r.quantity,
            unitPriceMicros: r.unitPriceMicros,
            ts: sampledAt,
          })));
          pending.push(...toWrite);

          // Settle what was just written, aggregated per org, in THIS
          // transaction. Only winners are charged, and only for the rows the
          // insert above actually persisted.
          const wonSet = new Set(claimedIds);
          for (const c of claims) {
            if (!wonSet.has(c.id)) continue;
            const agg = batchOwed.get(c.orgId) ?? { micros: 0, boxes: 0 };
            agg.boxes++;
            for (const row of rowsBySandbox.get(c.id) ?? []) agg.micros += row.micros;
            batchOwed.set(c.orgId, agg);
          }
          // Largest org first, purely so the log reads in the order that matters;
          // the transaction makes all of them all-or-nothing anyway. The key is
          // the batch's own database-clock sample instant, so a replay of this
          // exact batch collapses to one ledger row.
          for (const [orgId, agg] of [...batchOwed.entries()].sort((a, b) => b[1].micros - a[1].micros)) {
            if (!enforced.get(orgId)) continue;
            await debitCredits(tx, orgId, agg.micros,
              { sampledSandboxes: agg.boxes, source: 'sampler' },
              `cycle:${orgId}:${sampledAt.toISOString()}:b${batches}`);
            batchDebited += Math.round(agg.micros);
          }
        });
      } catch (e: any) {
        // The claim, the rows AND the debit rolled back together, so these
        // seconds are simply billed next cycle. Nothing is metered-but-free.
        console.warn(`[billing] sample batch err (${claims.length} sandboxes deferred, nothing billed or charged): ${e.message}`);
        continue;
      }
      if (claimedIds.length < claims.length) {
        lost += claims.length - claimedIds.length;
      }
      written += pending.length;
      debited += batchDebited;   // committed, so it counts
      for (const [orgId, agg] of batchOwed) {
        const cur = owed.get(orgId) ?? { micros: 0, boxes: 0 };
        owed.set(orgId, { micros: cur.micros + agg.micros, boxes: cur.boxes + agg.boxes });
      }
    }

    if (found.length < SAMPLE_BATCH) break;
  }
  if (batches >= SAMPLE_MAX_BATCHES) {
    console.warn(`[billing] sample cycle hit the ${SAMPLE_MAX_BATCHES}-batch stop — some sandboxes were not sampled this cycle`);
  }

  // Debits already happened, inside each batch's own claim transaction. There is
  // no window here any more: a crash between metering and charging cannot exist,
  // because there is no "between".
  let totalMicros = 0;
  for (const [, agg] of owed) totalMicros += agg.micros;

  // capped and zeroSecs are the silent-revenue-hole detectors: a climbing
  // zeroSecs means a fleet-wide started_at bump is eating whole intervals with
  // no error anywhere, and a climbing capped means samples are arriving late.
  // `lost` counts intervals another biller claimed first (a stop/delete flush, or a
  // second sampler during a failover window). Non-zero is normal and healthy; a
  // CLIMBING value means two samplers are running concurrently.
  console.log(`[billing] sample cycle: candidates=${candidates} rows=${written} orgs=${owed.size} ` +
              `micros=${Math.round(totalMicros)} debited=${debited} capped=${capped} zeroSecs=${zeroSecs} ` +
              `lost=${lost} ms=${Date.now() - t0}`);
  if (candidates === 0) {
    const live = await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes} WHERE state = 'running' AND deleted_at IS NULL
    `) as any[];
    if (Number(live[0]?.n ?? 0) > 0) {
      console.warn(`[billing] sample cycle billed nothing while ${live[0].n} sandbox(es) are running`);
    }
  }
}

// GET handler — returns this org's usage for an optional time window.
// `ex` lets a background scan run on the CONTROL pool instead of the request
// pool. db/client.ts reserves that second pool precisely so timer loops cannot
// starve request traffic, and the follower gate refresh is a timer loop issuing
// one month-to-date aggregate per opted-in org.
export async function getOrgUsage(orgId: string, sinceMs?: number, ex: { execute: (q: any) => Promise<any> } = db): Promise<any> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // default 30d
  const rows = await ex.execute(sql`
    SELECT
      event_type,
      size_class,
      SUM(quantity) AS units,
      -- storage rows store GiB-seconds × per-GiB-HOUR price, so /3600 → µ$.
      SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
               ELSE quantity * unit_price_micros END) AS micros_total,
      COUNT(*)::int AS rows
    FROM ${billingEvents}
    WHERE org_id = ${orgId}
      AND ts >= ${since.toISOString()}::timestamptz
    GROUP BY event_type, size_class
    ORDER BY event_type, size_class
  `);
  const out: any = { since: since.toISOString(), by_event: {}, total_micros: 0 };
  for (const r of (rows as any[])) {
    const k = `${r.event_type}/${r.size_class ?? '-'}`;
    out.by_event[k] = { units: Number(r.units ?? 0), micros: Number(r.micros_total ?? 0), rows: r.rows };
    out.total_micros += Number(r.micros_total ?? 0);
  }
  out.total_usd = out.total_micros / 1_000_000;
  return out;
}

// Total µ$ a single user has accrued in an org since `sinceMs` — same cost
// formula as getOrgUsage (storage rows are GiB-seconds × per-GiB-HOUR price, so
// /3600), filtered to billing_events.user_id. Powers per-user spend limits
// (userSpendLimits.ts). Returns 0 when the user has no attributed events.
export async function getUserSpendMicros(orgId: string, userId: string, sinceMs: number, ex: { execute: (q: any) => Promise<any> } = db): Promise<number> {
  const since = new Date(sinceMs);
  const rows = await ex.execute(sql`
    SELECT COALESCE(SUM(
      CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
           ELSE quantity * unit_price_micros END
    ), 0) AS micros
    FROM ${billingEvents}
    WHERE org_id = ${orgId}
      AND user_id = ${userId}
      AND ts >= ${since.toISOString()}::timestamptz
  `);
  return Math.round(Number((rows as any[])[0]?.micros ?? 0));
}

// ── Per-sandbox usage ────────────────────────────────────────────────────
// Derived entirely from the billing_events rows the uptime sampler already
// writes every 60s — no new collection, no host overhead. cpu-seconds are
// vCPU-seconds (quantity = seconds × vcpu); the ram_mb rows were stored ÷10
// (see emitUptimeRow's bigint workaround) so we ×10 to recover MB-seconds.

export type SandboxUsage = {
  since: string;
  cpu_seconds: number;     // vCPU-seconds
  ram_mb_seconds: number;  // MB-seconds
  cpu_hours: number;       // vCPU-hours
  ram_gb_hours: number;    // GB-hours
  storage_gb_hours: number; // GiB-hours of disk (0 unless flags.bill_storage on)
  cost_usd: number;
  cost_breakdown_usd: { cpu: number; ram: number; storage: number };
};

// Single-sandbox roll-up. Caller MUST org-scope the sandbox first (so a leaked
// id can't read another org's spend); we still pass org_id into the WHERE as
// defence-in-depth.
export async function getSandboxUsage(orgId: string, sandboxId: string, sinceMs?: number): Promise<SandboxUsage> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await db.execute(sql`
    SELECT size_class,
           COALESCE(SUM(quantity), 0)                     AS units,
           COALESCE(SUM(quantity * unit_price_micros), 0) AS micros
      FROM ${billingEvents}
     WHERE org_id = ${orgId}
       AND sandbox_id = ${sandboxId}
       AND event_type = 'sandbox.uptime'
       AND ts >= ${since.toISOString()}::timestamptz
     GROUP BY size_class
  `);
  let cpuSec = 0, ramMbSec = 0, cpuMicros = 0, ramMicros = 0, storGibSec = 0, storMicros = 0;
  for (const r of (rows as any[])) {
    if (r.size_class === 'cpu')     { cpuSec = Number(r.units); cpuMicros = Number(r.micros); }
    // RAM: accumulate both the legacy MB-second rows (×10) and the new
    // GiB-second rows (×1024) into MB-seconds; cost (micros) sums either way.
    if (r.size_class === 'ram_mb')  { ramMbSec += Number(r.units) * 10;   ramMicros += Number(r.micros); }
    if (r.size_class === 'ram_gib') { ramMbSec += Number(r.units) * 1024; ramMicros += Number(r.micros); }
    // storage: quantity is GiB-seconds, price is per GiB-HOUR → micros is ×3600.
    if (r.size_class === 'storage') { storGibSec = Number(r.units); storMicros = Number(r.micros) / 3600; }
  }
  return {
    since: since.toISOString(),
    cpu_seconds: cpuSec,
    ram_mb_seconds: ramMbSec,
    cpu_hours: +(cpuSec / 3600).toFixed(4),
    ram_gb_hours: +(ramMbSec / 1024 / 3600).toFixed(4),
    storage_gb_hours: +(storGibSec / 3600).toFixed(4),
    cost_usd: +((cpuMicros + ramMicros + storMicros) / 1_000_000).toFixed(6),
    cost_breakdown_usd: {
      cpu: +(cpuMicros / 1_000_000).toFixed(6),
      ram: +(ramMicros / 1_000_000).toFixed(6),
      storage: +(storMicros / 1_000_000).toFixed(6),
    },
  };
}

// Org-wide breakdown grouped BY sandbox (the thing getOrgUsage never did) —
// "which of my sandboxes cost what". Ordered by spend, capped so a noisy org
// can't return 10k rows. Uses bill_sbx_ts_idx (sandbox_id, ts).
export async function getOrgUsageBySandbox(orgId: string, sinceMs?: number, limit = 200): Promise<any> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const lim = Math.min(Math.max(1, limit), 1000);
  // LEFT JOIN sandboxes for the human display name. LEFT (not INNER) because
  // billing rows outlive their sandbox — the reconciler hard-deletes sandbox
  // rows ~30d after soft-delete while these usage rows stay for audit, so
  // s.name is NULL for long-gone sandboxes (the client falls back to the id).
  // org_id exists on BOTH tables, so it must be qualified (be.org_id).
  const rows = await db.execute(sql`
    SELECT be.sandbox_id,
           s.name AS sandbox_name,
           COALESCE(SUM(CASE WHEN be.size_class = 'cpu' THEN be.quantity END), 0) AS cpu_seconds,
           COALESCE(SUM(CASE WHEN be.size_class = 'ram_mb'  THEN be.quantity * 10
                             WHEN be.size_class = 'ram_gib' THEN be.quantity * 1024 END), 0) AS ram_mb_seconds,
           COALESCE(SUM(CASE WHEN be.size_class = 'storage' THEN be.quantity * be.unit_price_micros / 3600.0
                             ELSE be.quantity * be.unit_price_micros END), 0)              AS micros
      FROM ${billingEvents} be
      LEFT JOIN ${sandboxes} s ON be.sandbox_id = s.id
     WHERE be.org_id = ${orgId}
       AND be.sandbox_id IS NOT NULL
       AND be.event_type = 'sandbox.uptime'
       AND be.ts >= ${since.toISOString()}::timestamptz
     GROUP BY be.sandbox_id, s.name
     ORDER BY micros DESC
     LIMIT ${lim}
  `);
  return {
    since: since.toISOString(),
    by_sandbox: (rows as any[]).map((r) => ({
      sandbox_id: r.sandbox_id,
      sandbox_name: r.sandbox_name ?? null,
      cpu_seconds: Number(r.cpu_seconds),
      cpu_hours: +(Number(r.cpu_seconds) / 3600).toFixed(4),
      ram_gb_hours: +(Number(r.ram_mb_seconds) / 1024 / 3600).toFixed(4),
      cost_usd: +(Number(r.micros) / 1_000_000).toFixed(6),
    })),
  };
}

// Time-bucketed usage series for charting "usage over time". Same billing_events
// rows the sampler already writes, grouped by a date_trunc bucket. `bucket` is
// whitelisted to 'hour' | 'day' — NEVER interpolate raw user input into
// date_trunc. Returns one point per non-empty bucket (ascending); the client
// zero-fills gaps so idle hours/days still render on the chart.
export async function getOrgUsageSeries(orgId: string, sinceMs: number | undefined, bucket: 'hour' | 'day'): Promise<any> {
  const b: 'hour' | 'day' = bucket === 'hour' ? 'hour' : 'day';
  const defaultWindowMs = b === 'hour' ? 24 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000;
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - defaultWindowMs);
  // Bucket in UTC explicitly. date_trunc(.., ts) would honour the DB session
  // timezone (prod runs Asia/Kolkata) and emit non-UTC day boundaries the
  // UTC-aligned client gap-fill can't match — so truncate `ts AT TIME ZONE
  // 'UTC'` and hand back a clean ...T..:00:00Z string, bucket-tz-agnostic.
  const rows = await db.execute(sql`
    SELECT to_char(date_trunc(${b}, ts AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket,
           COALESCE(SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu' THEN quantity END), 0) AS cpu_seconds,
           -- ram_gib rows store GiB-seconds directly; legacy ram_mb rows store
           -- MB-seconds ÷10, so ×10÷1024 recovers GiB-seconds. Keep both.
           COALESCE(SUM(CASE WHEN size_class = 'ram_gib' THEN quantity
                             WHEN size_class = 'ram_mb'  THEN quantity * 10 / 1024.0 END), 0) AS ram_gib_seconds,
           -- cost: storage rows are GiB-seconds × per-GiB-HOUR price → /3600 → µ$.
           COALESCE(SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                             ELSE quantity * unit_price_micros END), 0) AS micros
      FROM ${billingEvents}
     WHERE org_id = ${orgId}
       AND ts >= ${since.toISOString()}::timestamptz
     GROUP BY 1
     ORDER BY 1
  `);
  return {
    since: since.toISOString(),
    bucket: b,
    points: (rows as any[]).map((r) => ({
      bucket: new Date(r.bucket).toISOString(),
      cpu_seconds: Number(r.cpu_seconds ?? 0),
      ram_gib_seconds: +Number(r.ram_gib_seconds ?? 0).toFixed(2),
      cost_usd: +(Number(r.micros ?? 0) / 1_000_000).toFixed(6),
    })),
  };
}
