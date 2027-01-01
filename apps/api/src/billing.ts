import { flushRequestUsage } from './requestMeter';
// Billing — emits events on lifecycle transitions + periodic uptime sampling.
//
// Pricing model (runtime config, whole µ$ per unit; defaults in config.ts):
//   - cpu-second:   9 µ$ per vCPU-second  ($0.0324 / vCPU-hour)
//   - ram-gib-sec:  3 µ$ per GiB-second   ($0.0108 / GiB-hour)
//   - storage-gb-h: 72 µ$ per GB-hour     ($0.0526 / GB-month)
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
import { billingReadDb } from './billingReadDb';
import { billingEvents, sandboxes } from './db/schema';
import { usagePeriod, usageWindow, usageSeries, usageMicros, USAGE_DIVISORS } from './usageSource';
import { HOUR_MS, rollupCoverage } from './adminRollups';
import { sql } from 'drizzle-orm';
export { billingReadDb };
import { ulid } from 'ulid';
import { cfgNumber, cfgBool, billingSinks, configLoaded, K, lockBillingConfig } from './config';
import { gpuPriceVersions } from './gpuPricing';
import { gpuTypeOf } from './gpuModels';
import { useCredits } from './credits';
import { ledgerDedupReady } from './billingGuard';
import type { GateFlags } from './billingGate';
import { evaluateSpendLimits } from './spendLimits';
import { evaluateUserSpendLimits } from './userSpendLimits';
import { sweepAutoTopups } from './autoTopup';
import { sweepBalanceNotifications } from './billingNotify';
import { expireStaleOrders } from './billingOrders';
import { isComputeState, debitEnabledFor, writerBoundaryMs } from './billingFinalize';
import { closeOpenSegments } from './billingSegmentWriter';
import { noteSampleCycle } from './billingSamplerCounters';
import { noteBillingSamplerHere, refreshBillingCycleGaugesIfDue } from './billingCycleGauges';
import { sampleVolumeBilling } from './volumeMetering';
import { sampleEgressBilling, pruneEgressMetering } from './egressMetering';
import { pruneResidentialSessions } from './residentialGrants';
import { sampleSnapshotBilling } from './snapshotMetering';
import { measureWorkerStorage, WORKER_STORAGE_MEASURE_MS } from './workerStorageMeter';
import { catchUpHostCommandCosts } from './internalCosts';
import { volumePeriodSpend, volumeWindowSpend, volumeSeriesSpend, volumeUsageKey, type VolumeSpend } from './volumeMeteringUsage';
import { appsOfSandboxes } from './apps/charges';

// Per-unit prices (micro-dollars) are runtime config now — see src/config.ts
// REGISTRY pricing.* (defaults: cpu 9 µ$/vCPU-s, ram 3 µ$/GiB-s, storage 72
// µ$/GB-h — one third under the Daytona/E2B reference). Read at emit time, so a price change applies to future usage only,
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
 * It runs on the leader too (server.ts passes () => false): the sampler that
 * also refreshes these caches runs on the REGION leader, elected separately.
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
  console.log(`[spend-limits] gate refresher starting (cycle=${SPEND_LIMIT_REFRESH_MS / 1000}s)`);
  (async () => {
    while (true) {
      // Skipped only where the caller says this process's own sweep already
      // refreshes the caches. server.ts never does (see the doc comment).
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

const METER_SWEEP_MS = 10 * 60_000;
let lastMeterSweepAt = 0;
let lastInternalCostsAt = 0;
let lastWorkerStorageAt = 0;
let workerStorageRunning = false;

export function startBillingSampler(): void {
  if (started) return;
  started = true;
  noteBillingSamplerHere();
  const boot = billingSinks();
  console.log(boot.metering
    ? `[billing] uptime sampler starting (cycle=60s, mode=${boot.mode})`
    : `[billing] uptime sampler NOT metering (mode=${boot.mode}) — no watermarks, no debits, no rows. ` +
      `Purchases, top-ups and balance notifications still run.`);
  (async () => {
    let unconfiguredSince = 0;
    while (true) {
      // NOTHING RUNS ON A CONFIGURATION WE HAVE NEVER READ.
      //
      // loadConfig never throws: if its first attempt fails, the cache is empty
      // and every cfg* read returns the SHIPPED default. That would start the
      // sampler in 'events' for an operator who set 'disabled', and price every
      // metered second at our default rates rather than theirs — rates that are
      // then frozen into the rows for good. Waiting is the only answer that
      // cannot be wrong: loadConfig retries every 20s, so this self-heals, and
      // an interval not billed this cycle is billed on the next (bounded by
      // MAX_SAMPLE_SECS, the same bound a slow cycle already has).
      //
      // Top-ups and balance notifications wait too. They read their own safety
      // limits — attempts per day, minimum gap, cooldown — from the same
      // unloaded cache, and charging a card against limits the operator never
      // set is worse than charging it a minute later.
      if (!configLoaded()) {
        if (!unconfiguredSince) {
          unconfiguredSince = Date.now();
          console.error('[billing] configuration has never loaded — the sampler is IDLE. '
            + 'No metering, no debits, no top-ups, no notifications. Retrying with the config refresh.');
        }
        await Bun.sleep(10_000);
        continue;
      }
      if (unconfiguredSince) {
        console.log(`[billing] configuration loaded after ${Math.round((Date.now() - unconfiguredSince) / 1000)}s — sampler resuming`);
        unconfiguredSince = 0;
      }
      // Metering (uptime sampling and the spend-limit scans that read its rows)
      // is skipped wholesale in `disabled`. Purchases, top-ups and balance
      // notifications are NOT metering — they move real money in and must keep
      // running regardless.
      const metering = billingSinks().metering;
      if (metering) {
        try { await sampleUptime(); } catch (e: any) { console.warn(`[billing] sample err: ${e.message}`); }
        try { await flushRequestUsage(); } catch (e: any) { console.warn(`[billing] request flush err: ${e.message}`); }
        // Volumes keep their own interval ledger (behind flags.bill_volumes), so
        // this neither reads nor writes usage_events.
        try { await sampleVolumeBilling(); } catch (e: any) { console.warn(`[billing] volume-metering err: ${e.message}`); }
        // Egress and user snapshots settle every 10 minutes, not every cycle:
        // each settlement is a billing_events row, and per-minute rows for a
        // byte counter or a stored snapshot would only multiply the table.
        if (Date.now() - lastMeterSweepAt >= METER_SWEEP_MS) {
          lastMeterSweepAt = Date.now();
          try { await sampleEgressBilling(); } catch (e: any) { console.warn(`[billing] egress-metering err: ${e.message}`); }
          try { await pruneEgressMetering(); } catch (e: any) { console.warn(`[billing] egress-prune err: ${e.message}`); }
          // Residential profile-session records (residentialGrants.ts) idle for 30 days: region_state, like the meter.
          try { await pruneResidentialSessions(); } catch (e: any) { console.warn(`[billing] residential-session prune err: ${e.message}`); }
          try { await sampleSnapshotBilling(); } catch (e: any) { console.warn(`[billing] snapshot-metering err: ${e.message}`); }
        }
        // Worker object storage: listing the bucket can take minutes, so it
        // runs beside the loop, one at a time. Each measurement bills from its
        // own time on (workerStorageMeter.ts).
        if (!workerStorageRunning && Date.now() - lastWorkerStorageAt >= WORKER_STORAGE_MEASURE_MS) {
          lastWorkerStorageAt = Date.now();
          workerStorageRunning = true;
          void measureWorkerStorage()
            .then((r) => console.log(`[billing] worker storage measured: orgs=${r.orgs} folders=${r.folders} bytes=${r.bytes} gone=${r.gone} failed=${r.failedOrgs.length} uploads=${r.uploads.seen} upload_bytes=${r.uploads.bytes} uploads_aborted=${r.uploads.aborted}${r.uploads.failed ? ` uploads_failed=${r.uploads.failed}` : ''}${r.uploads.listFailed ? ' uploads_unlisted' : ''}${r.skipped ? ` skipped=${r.skipped}` : ''}`))
            .catch((e: any) => console.warn(`[billing] worker-storage-metering err: ${e?.message ?? e}`))
            .finally(() => { workerStorageRunning = false; });
        }
      }
      // The two /metrics billing gauges too slow to compute per scrape, read
      // after a cycle's settlement has landed (billingCycleGauges.ts), at most
      // every GAUGES_REFRESH_MS and on the billing loops' own read client, never
      // a request connection (a ~22 s read there, every cycle, on 2026-12-07).
      // Beside the loop, not awaited: a slow read must never delay the next settlement.
      void refreshBillingCycleGaugesIfDue(billingReadDb());
      // Absorbed work per org (internalCosts.ts): not metering, so it runs in
      // every billing mode.
      if (Date.now() - lastInternalCostsAt >= METER_SWEEP_MS) {
        lastInternalCostsAt = Date.now();
        try {
          const r = await catchUpHostCommandCosts();
          if (r.behind) console.log(`[billing] internal-costs behind: through=${r.through} after ${r.steps} steps (${r.commands} commands)`);
        } catch (e: any) { console.warn(`[billing] internal-costs err: ${e.message}`); }
      }
      try { await sampleHostSpend(); } catch (e: any) { console.warn(`[billing] host-spend err: ${e.message}`); }
      // Everything below is ACCOUNT work on global tables — top-ups, spend
      // limits, balance notifications, order expiry (db/ownership.ts). The
      // sampler runs in every region now; these run once, in the home region,
      // where those tables are writable. The period tables they judge hold every
      // region's accruals, landed there by the settlement outbox.
      // Auto top-up runs immediately after this cycle's debits and BEFORE the
      // notification sweep. Ordering is load-bearing: a balance that just crossed
      // its threshold should be recharged first, so the customer is not emailed
      // "you are low on credits" one second before we top them up. Off-session
      // charges are claimed through a partial unique index on topup_attempts, so a
      // cycle that overruns and overlaps the next one cannot double-charge.
      if (isHomeRegion()) try { await sweepAutoTopups(); } catch (e: any) { console.warn(`[billing] auto-topup err: ${e.message}`); }
      // Spend-limit sweep runs AFTER uptime sampling so it sees this cycle's
      // fresh usage rows when deciding whether an org has crossed its limit.
      if (metering) {
        // Both of these aggregate billing_events over a month, per limited org.
        // With metering off there is nothing new to find, and running them is
        // the read amplification this whole effort exists to remove.
        if (isHomeRegion()) try { await evaluateSpendLimits(); } catch (e: any) { console.warn(`[billing] spend-limit err: ${e.message}`); }
        if (isHomeRegion()) try { await evaluateUserSpendLimits(); } catch (e: any) { console.warn(`[billing] user-spend-limit err: ${e.message}`); }
      }
      // Balance notifications last: they read the balance AFTER debits and after
      // any successful top-up, so the state they report is the state the customer
      // would see in the dashboard. Edge-triggered and deduped in
      // billing_notifications, so a persistently low balance mails once, not every
      // 60 seconds.
      if (isHomeRegion()) try { await sweepBalanceNotifications(); } catch (e: any) { console.warn(`[billing] balance-notify err: ${e.message}`); }
      // Housekeeping: mark unpaid purchase quotes past their TTL as expired. One
      // indexed UPDATE, so it is cheap to run on the billing cadence even though
      // the TTL is measured in days. Keeps /orders honest and stops an abandoned
      // quote looking claimable forever.
      if (isHomeRegion()) try { await expireStaleOrders(); } catch (e: any) { console.warn(`[billing] order-expiry err: ${e.message}`); }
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
export { MAX_SAMPLE_SECS, computeSampleSecs } from './billingMeter';
import { recordSettlementRows, shipKeys, type SettlementRow } from './billingSettlementShip';
import { isHomeRegion } from './cpRegion';
import { deltaFor, deltasByPeriod, periodDeltas, periodStartMs, numLit, lit, ZERO_DELTA,
         type SandboxDelta } from './billingAccumulator';
import { planSegments, settlementsFromRows,
         type SegmentPlan, type OpenSegment } from './billingSegments';
import { applySegmentPlans } from './billingSegmentWriter';
import { MAX_SAMPLE_SECS, MAX_ARREARS_SECS_DEFAULT, catchUpCapSecs, num,
         boundedSecs, meterBaseMs, applyArrearsBound, computeSettledThroughMs, anchorSubMs, parkedFloorMs,
         settlementTruncated,
         meterCpuSecs, meterRamGibSecs, meterStorageGibSecs, meterGpu, gpuPriceSpan,
         meterCpuMicros, meterRamMicros, meterStorageMicros, storagePriceFor, archivedSettleSecs } from './billingMeter';

// Keyset page size and a hard loop stop, so one pathological cycle can neither
// blow the server-side statement timeout nor spin forever.
// SQL literal for the CAS VALUES list. drizzle cannot parameterise a VALUES join,
// so these are inlined — which means they MUST be validated, not merely quoted.
// Sandbox ids are `sbx_<ulid>` and the timestamps are ISO strings we generated a
// few lines earlier, so anything outside that charset is a bug and is refused
// rather than escaped.
// `lit` now lives in billingAccumulator.ts, beside numLit, so the segment
// writer can import it without importing billing.ts.

// Now defined in billingSamplerCounters.ts so alert-cron can read the ceiling
// without importing the sampler. Re-exported for the existing call sites here.
import { SAMPLE_BATCH, SAMPLE_MAX_BATCHES } from './billingSamplerCounters';
import type { SamplePrices } from './billingMeter';

// ── THE SCAN CURSOR, AND WHY IT IS PERSISTED ──────────────────────────────
//
// The keyset cursor used to be reset to '' at the top of every cycle, and the
// candidate query orders by s.id. A fleet larger than SAMPLE_BATCH *
// SAMPLE_MAX_BATCHES therefore had a FIXED id-ordered tail that no cycle ever
// reached — not "settled late", never settled. Proven clean-room: 250,000
// uniformly billable sandboxes, 8 cycles, 28 minutes; id-rank <= 200,000
// produced 3,766,656 billing events, id-rank > 200,000 produced ZERO, and their
// watermarks still sat at one distinct updated_at (the seed instant). With
// flags.bill_storage on the predicate includes 'stopped', so the ceiling is on
// total non-deleted sandboxes rather than on live VMs.
//
// Raising the constant is not a fix; it moves the cliff. Carrying the cursor
// across cycles is: the scan becomes a rotation, so a sandbox skipped this cycle
// is at the FRONT of the next one, and the worst case becomes a settlement
// latency of ceil(N / ceiling) cycles rather than starvation. Combined with the
// watermark now advancing only to what was billed, a rotation that takes k
// cycles still bills every second — it is late, not lost.
//
// PERSISTED IN app_config, not just in this process. A leader failover or a
// crash-loop would otherwise reset the rotation to the head of the id order
// every time and re-starve the same tail, which is the failure mode this
// removes. The key is deliberately NOT in the config REGISTRY: it is runtime
// state, not an operator setting, and loadConfig ignores unknown keys. Same
// pattern alert-cron uses for alert.last_delivered and the fleet-breach streak.
/**
 * The API runner VMs (metadata runner=api) among `ids`: one primary-key
 * lookup. Empty for none, so a region with no runners pays one trivial
 * statement per settlement chunk.
 */
async function apiRunnerIdsOf(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await billingReadDb().execute(sql`
    SELECT id FROM ${sandboxes} WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`,`)})
       AND metadata->>'runner' = 'api'`) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/**
 * A cycle debit's API runner share: `runnerMicros` maps each runner VM it paid
 * for to the µ$ of it, rounded as the debit is (billingSettlementShip.ts).
 * Only runner VMs are listed, so an ordinary org's debit carries nothing more.
 */
export function runnerShare(runners: Map<string, number>): { runnerMicros?: Record<string, number> } {
  const out: Record<string, number> = {};
  for (const [id, m] of runners) { const r = Math.round(m); if (r > 0) out[id] = r; }
  return Object.keys(out).length ? { runnerMicros: out } : {};
}

type SettlementClaim = {
  id: string; observed: string; storageObserved: string; next: string; nextStorage: string;
  orgId: string; openVer: number; needsResumeFence: boolean;
};

/**
 * Split one batch's claims into transactions bounded by ORG COUNT.
 *
 * Bounded by orgs rather than by sandboxes because the thing being bounded is a
 * row lock on credit_accounts, and that is one row per org however many
 * sandboxes it owns. A chunk is a whole number of orgs by construction, which
 * is what preserves the invariant the settlement transaction exists for: a
 * sandbox's metering rows and the debit that pays for them commit together.
 * Splitting an org across two transactions would break exactly that.
 *
 * Claims keep their original order inside a chunk, and orgs are visited in the
 * order they first appear, so a run is reproducible and the log still reads in
 * scan order.
 *
 * `maxOrgs <= 0` means "do not chunk" — one transaction for the whole batch,
 * byte-identical to the behaviour this replaces, which is what
 * billing.settle_orgs_per_tx = 0 buys an operator who would rather have the
 * fewest possible commits.
 *
 * Exported for the test that measures the hold time; nothing else calls it.
 */
export function settlementChunks(claims: readonly SettlementClaim[], maxOrgs: number): SettlementClaim[][] {
  if (claims.length === 0) return [];
  if (!Number.isFinite(maxOrgs) || maxOrgs <= 0) return [claims as SettlementClaim[]];
  const byOrg = new Map<string, SettlementClaim[]>();
  for (const c of claims) {
    const a = byOrg.get(c.orgId);
    if (a) a.push(c); else byOrg.set(c.orgId, [c]);
  }
  const out: SettlementClaim[][] = [];
  let cur: SettlementClaim[] = [];
  let orgsInCur = 0;
  for (const group of byOrg.values()) {
    if (orgsInCur >= maxOrgs) { out.push(cur); cur = []; orgsInCur = 0; }
    cur.push(...group);
    orgsInCur++;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

const SAMPLE_CURSOR_KEY = 'billing.sample_cursor';

async function readSampleCursor(): Promise<string> {
  try {
    // region_state, not app_config: the cursor is this REGION's rotation state,
    // and app_config is a global table (a read-only copy outside home).
    const rows = await db.execute(sql`
      SELECT value #>> '{}' AS txt FROM region_state WHERE key = ${SAMPLE_CURSOR_KEY}`) as any[];
    const raw = String(rows[0]?.txt ?? '').trim();
    const v = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    // Only ever a sandbox id. Anything else restarts the rotation from the head,
    // which is correct-but-slow rather than wrong.
    return /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : '';
  } catch {
    return '';
  }
}

async function writeSampleCursor(cursor: string): Promise<void> {
  try {
    // OUTSIDE every settlement transaction. app_config is a hot, tiny, shared
    // row; taking it inside the claim would add a fleet-wide serialisation point
    // to the transaction that already holds credit_accounts.
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${SAMPLE_CURSOR_KEY}, to_jsonb(${cursor}::text), 'billing-sampler', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
  } catch (e: any) {
    // Never fatal: a cycle that cannot persist its cursor has still billed
    // everything it read, and the in-process value carries the rotation until
    // this process ends.
    console.warn(`[billing] could not persist the sample cursor (rotation resets on restart): ${e?.message ?? e}`);
  }
}

export type SampleCandidate = {
  id: string;
  orgId: string;
  userId: string | null;
  state: string;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  gpus?: number | null;
  gpuModel?: string | null;
  /** billed_through: everything before this is billed for COMPUTE. */
  anchorMs: number | null;
  /** storage_billed_through: tracked separately, since a stopped rootfs accrues. */
  storageAnchorMs?: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
  /**
   * The sub-millisecond the driver truncated off each stored watermark (0 or 1).
   * Corrects where a CAPPED settlement ends, so its span is never shorter than
   * the seconds it billed. See anchorSubMs in billingMeter.ts.
   */
  anchorSubMs?: 0 | 1;
  storageAnchorSubMs?: 0 | 1;
};

type SampleRow = {
  orgId: string;
  sandboxId: string;
  userId: string | null;
  sizeClass: 'cpu' | 'ram_gib' | 'gpu' | 'storage';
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
   * Per ROW rather than per cycle because a clamped compute interval and an
   * unclamped storage one on the same sandbox legitimately end at different
   * instants. Every reader treats `ts` as the end of the interval the row
   * covers, and one of them — alert-cron's cutoverUncoveredRows — requires a
   * segment whose span contains it. Stamping the sample instant on a row that
   * only covers part of the way there would make that check page on every
   * capped settlement above the coverage boundary.
   */
  tsMs: number;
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
// `computeSampleSecs` and `num` now live in billingMeter.ts.


/**
 * Rows for one candidate, byte-identical in shape to emitUptimeRow /
 * emitStorageRow so all four usage readers keep working. size_class MUST stay
 * 'ram_gib' — 'ram_mb' trips the legacy ×10 branch in the readers and misprices
 * by ~102x.
 */
export function buildSampleRows(
  c: SampleCandidate,
  opts: {
    sampledAtMs: number; prices: SamplePrices; billStorage: boolean;
    /**
     * Seconds of arrears past which the excess is WRITTEN OFF instead of billed
     * (billing.max_arrears_secs). Defaulted rather than required so the pure
     * meter tests and any caller that predates the knob keep working; the
     * sampler reads the live value once per cycle.
     */
    maxArrearsSecs?: number;
  },
): {
  rows: SampleRow[];
  capped: boolean;
  /**
   * Where each resource is settled THROUGH — the instant the row's ts, the
   * segment's settled_through and the watermark must all carry.
   *
   * Equal to sampledAtMs in an ordinary cycle. When the clamp fired it is
   * `base + billed seconds`, which is the whole fix: the watermark used to
   * advance to the sample instant regardless, so every second past
   * MAX_SAMPLE_SECS was stepped over and could never be billed by anyone.
   */
  computeToMs: number;
  storageToMs: number;
  /** Seconds deliberately written off by the arrears bound, per resource. */
  forgivenSecs: number;
  /**
   * The seconds and the BASE each resource billed from.
   *
   * Returned rather than re-derived by the caller because they cannot be
   * inverted from the rows: cpu is 0 for a 0-vCPU shape and ram rounds to 0
   * below 512/ramMb seconds, so a row's quantity does not tell you how many
   * seconds produced it. The segment writer needs the base to decide whether
   * this settlement continues an open span or breaks it, and that decision is
   * the entire uniformity argument — it may not rest on a guess.
   */
  computeSecs: number;
  storageSecs: number;
  computeFromMs: number;
  storageFromMs: number;
  /**
   * Whether each resource's settlement was TRUNCATED: the arrears bound wrote
   * part of it off, or the cap left a remainder for the next cycle. Only a
   * truncated settlement is isolated in its own segment (billingSegments
   * isolates). `capped` is the catch-up counter and says nothing about this:
   * a 960 s settlement that billed all 960 s is capped and not truncated.
   */
  computeTruncated: boolean;
  storageTruncated: boolean;
  /** The per-GB-hour price this candidate's storage rows carry (archived differs). */
  storagePrice: number;
} {
  const { sampledAtMs, billStorage } = opts;
  const maxArrearsSecs = opts.maxArrearsSecs ?? MAX_ARREARS_SECS_DEFAULT;
  const rows: SampleRow[] = [];
  let capped = false;
  let forgivenSecs = 0;
  let computeSecs = 0, storageSecs = 0;
  let computeTruncated = false, storageTruncated = false;
  // THE BASE COMES FROM THE METER, not from a second expression written here.
  // These two used to be spelled out again, one line apart from the
  // computeSampleSecs calls below that derive the seconds from the same rule —
  // and a settlement whose base and whose seconds disagree bills one span and
  // records another. meterBaseMs is now the single definition, and the arrears
  // bound is applied to it before anything is metered.
  const rawComputeFromMs = meterBaseMs({
    anchorMs: c.anchorMs, createdAtMs: c.createdAtMs, startedAtMs: c.startedAtMs, kind: 'compute',
  }) ?? Number.NaN;
  const rawStorageFromMs = meterBaseMs({
    anchorMs: c.storageAnchorMs ?? c.anchorMs, createdAtMs: c.createdAtMs,
    startedAtMs: c.startedAtMs, kind: 'storage',
  }) ?? Number.NaN;
  const cb = applyArrearsBound(rawComputeFromMs, sampledAtMs, maxArrearsSecs);
  const sb = applyArrearsBound(rawStorageFromMs, sampledAtMs, maxArrearsSecs);
  const computeFromMs = cb.baseMs;
  const storageFromMs = sb.baseMs;
  // Compute stops at a GPU price change; the next cycle settles the rest at the new price.
  const { prices, endMs: computeEndMs } = gpuPriceSpan(c, opts.prices, computeFromMs, sampledAtMs);
  // The arrears bound above already cut the base to within maxArrearsSecs, so
  // this cap lets one settlement retire the whole remaining debt.
  const capSecs = catchUpCapSecs(maxArrearsSecs);
  // Reported even for a resource this cycle does not bill: the write-off is a
  // property of how far behind the watermark is, not of what was metered.
  let computeToMs = sampledAtMs, storageToMs = sampledAtMs;
  const common = { orgId: c.orgId, sandboxId: c.id, userId: c.userId ?? null };
  const storagePrice = storagePriceFor(c.state, prices);

  // 'stopping' bills compute too: the guest is alive until the host confirms, and
  // prod has had rows wedged there for ~11h. This MUST agree with
  // billingFinalize's COMPUTE_STATES, or the sampler and the flushes disagree
  // about who owns those seconds.
  if (isComputeState(c.state)) {
    forgivenSecs += cb.forgivenSecs;
    const secs = boundedSecs(computeFromMs, computeEndMs, capSecs);
    if (secs >= MAX_SAMPLE_SECS) capped = true;
    computeTruncated = cb.forgivenSecs > 0 || settlementTruncated(computeFromMs, computeEndMs, secs);
    computeSecs = secs;
    // The sub-millisecond correction applies only when the base is still the
    // stored watermark. Once the arrears bound has moved it, the base is derived
    // from the sample instant and is exact.
    computeToMs = computeSettledThroughMs(computeFromMs, secs, computeEndMs,
      cb.forgivenSecs > 0 ? 0 : (c.anchorSubMs ?? 0));
    if (secs > 0) {
      const gpu = meterGpu(secs, c, prices);
      const cpuQty = meterCpuSecs(secs, c);
      if (cpuQty > 0) {
        rows.push({ ...common, sizeClass: 'cpu', storageTier: null, quantity: cpuQty,
                    unitPriceMicros: prices.cpu, micros: meterCpuMicros(cpuQty, prices), tsMs: computeToMs, ...gpu.onCpuRow });
      }
      const ramQty = meterRamGibSecs(secs, c);
      if (ramQty > 0) {
        rows.push({ ...common, sizeClass: 'ram_gib', storageTier: null, quantity: ramQty,
                    unitPriceMicros: prices.ram, micros: meterRamMicros(ramQty, prices), tsMs: computeToMs });
      }
      for (const r of gpu.rows) rows.push({ ...common, ...r, tsMs: computeToMs });
    }
  }

  if (billStorage && num(c.diskGb) > 0) {
    // Storage has its OWN watermark. Feeding it the COMPUTE anchor re-billed the
    // whole span since the last compute sample every cycle for a stopped box,
    // because no compute row is built then, so the compute watermark never moves.
    // Steady state was a 15x over-bill on stopped storage.
    forgivenSecs += sb.forgivenSecs;
    const secs = boundedSecs(storageFromMs, sampledAtMs, capSecs);
    if (secs >= MAX_SAMPLE_SECS) capped = true;
    storageTruncated = sb.forgivenSecs > 0 || settlementTruncated(storageFromMs, sampledAtMs, secs);
    storageSecs = secs;
    // Advanced by exactly the seconds billed, like compute: settling through the
    // sample instant stepped over the 0-999 ms floor() remainder every cycle
    // (~0.8% of all storage seconds). The remainder rolls into the next cycle.
    storageToMs = computeSettledThroughMs(storageFromMs, secs, sampledAtMs,
      sb.forgivenSecs > 0 ? 0 : (c.storageAnchorSubMs ?? 0));
    const qty = meterStorageGibSecs(secs, c);   // GiB-SECONDS
    if (qty > 0) {
      // µ$ = GiB-seconds × per-GiB-HOUR price ÷ 3600 (the readers' scaling).
      rows.push({ ...common, sizeClass: 'storage', storageTier: c.state === 'archived' ? 'archive' : 'local-nvme',
                  quantity: qty, unitPriceMicros: storagePrice,
                  micros: meterStorageMicros(qty, { ...prices, storage: storagePrice }), tsMs: storageToMs });
    }
  }

  return {
    rows: rows.filter((r) => Number.isFinite(r.quantity) && r.quantity > 0),
    capped, forgivenSecs, computeSecs, storageSecs,
    computeFromMs, storageFromMs, computeToMs, storageToMs, storagePrice,
    computeTruncated, storageTruncated,
  };
}

/**
 * The open segments the candidate query read back, as the planner wants them.
 *
 * Each segment is a POSITIONAL json array, in the order segJoin in sampleUptime
 * builds it. It used to be a json_build_object, whose key names
 * were ~130 of the ~270 bytes every candidate carried across PlanetScale's
 * egress meter, ~10,000 candidates a minute. The values are the same.
 *
 * Timestamps arrive as ISO text out of json_build_array and are truncated to
 * milliseconds here, which is deliberate and must stay symmetric: the writer
 * stores settled_through from a JS Date, so the value round-trips exactly, and
 * the planner's continuity test (settled_through === this settlement's base) is
 * an equality between two numbers derived the same way. Compare a microsecond
 * value against a millisecond one and every cycle looks like a discontinuity —
 * which would close and reopen a segment every minute and reinstate exactly the
 * per-minute row growth this table removes.
 *
 * Exported for the candidate-read test only.
 */
export function parseOpenSegments(raw: unknown): OpenSegment[] {
  if (raw == null) return [];
  const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(arr)) return [];
  const out: OpenSegment[] = [];
  for (const g of arr) {
    if (!Array.isArray(g)) continue;
    const [id, kind, cpu, ramMb, diskGb, cpuPrice, ramPrice, storagePrice, periodStart, settledThrough,
      gpus, gpuModel, gpuPrice] = g;
    if (kind !== 'compute' && kind !== 'storage') continue;
    out.push({
      id: String(id),
      kind,
      cpu: cpu == null ? null : Number(cpu),
      ramMb: ramMb == null ? null : Number(ramMb),
      diskGb: diskGb == null ? null : Number(diskGb),
      cpuPriceMicros: cpuPrice == null ? null : Number(cpuPrice),
      ramPriceMicros: ramPrice == null ? null : Number(ramPrice),
      storagePriceMicros: storagePrice == null ? null : Number(storagePrice),
      periodStartMs: new Date(periodStart).getTime(),
      settledThroughMs: new Date(settledThrough).getTime(),
      gpus: Number(gpus ?? 0),
      gpuModel: gpuModel ?? null,
      gpuPriceMicros: gpuPrice == null ? null : Number(gpuPrice),
    });
  }
  return out;
}

// Exported for tests only. Nothing else may call it: it runs under
// globalLeader.runAsLeader, so there is exactly one sampler fleet-wide, and a
// second concurrent caller would split intervals (harmless for totals) but
// muddy the per-cycle counters below.
//
// `only` exists for those tests and for nothing else. The sampler is
// fleet-wide by design, which means a suite that calls it on a shared database
// SETTLES AND BILLS EVERY OTHER TENANT IN IT -- measured: seeding one foreign
// org and running an existing settlement suite wrote four billing_events rows
// against an org that suite never created, and would have debited its wallet
// had enforcement covered it. The production call site passes nothing and is
// unchanged.
export async function sampleUptime(
  flags?: GateFlags,
  only?: { orgId?: string; sandboxId?: string },
  // `budget` exists for the same reason `only` does: the rotation this cycle
  // implements is only observable across MORE candidates than one cycle reads,
  // and the production budget is 200,000. Shrinking it is how a test drives a
  // fleet that does not fit. The production call site passes nothing.
  budget?: { batch?: number; maxBatches?: number },
): Promise<void> {
  // cpu+ram are billed for RUNNING sandboxes only. Storage (disk_gb) is billed
  // only when flags.bill_storage is on, and then for STOPPED sandboxes too —
  // their rootfs.ext4 still occupies host NVMe (standby storage).
  // Flag OFF == prior behavior exactly: running sandboxes, cpu+ram only.
  const billStorage = cfgBool(K.BILL_STORAGE);
  // A sandbox that boots from a root volume (vol/rootVolume.ts) keeps its disk
  // in that volume, which the volume meter already bills by stored bytes; its
  // disk_gb is not billed a second time. The live root mount is the marker: it
  // is written by the create itself and lasts until the sandbox is deleted.
  // Its storage is still SETTLED, at zero: the storage watermark advances every
  // cycle exactly as if the disk were billed, so the oldest-unsettled gauges
  // keep watching it and nothing is owed if the mount ever goes away.
  const rootVolumeSbx = sql`EXISTS (SELECT 1 FROM volume_mounts m
                                     WHERE m.sandbox_id = s.id AND m.mount_path = '/' AND m.unmounted_at IS NULL)`;
  // Prices read ONCE per cycle: a mid-cycle price change applies next cycle,
  // same as before. Rounded because quantity/unit_price_micros are bigint
  // columns and a fractional price would abort the whole insert.
  const prices: SamplePrices = {
    cpu: Math.round(cfgNumber(K.CPU_PRICE)),
    ram: Math.round(cfgNumber(K.RAM_PRICE)),
    storage: Math.round(cfgNumber(K.STORAGE_PRICE)),
    requests: Math.round(cfgNumber(K.REQUESTS_PRICE)),
    archivedStorage: Math.round(cfgNumber(K.ARCHIVED_STORAGE_PRICE)),
    gpuVersions: gpuPriceVersions(),
  };
  // Read ONCE per cycle, like the prices and for the same reason: a knob that
  // decides whether a customer is charged for an interval must not change
  // between two sandboxes of the same cycle.
  const maxArrearsSecs = Math.max(0, Math.round(cfgNumber(K.MAX_ARREARS_SECS)));
  // The archived cadence follows from it (an integer: it is inlined in SQL).
  const archivedSecs = archivedSettleSecs(maxArrearsSecs);
  // Read once per cycle, beside the prices: how many orgs one settlement
  // transaction may hold a credit_accounts lock for. See settlementChunks.
  const settleOrgsPerTx = Math.max(0, Math.round(cfgNumber(K.SETTLE_ORGS_PER_TX)));
  // How long one settlement may WAIT for a row lock before deferring its chunk.
  const settleLockTimeoutMs = Math.max(100, Math.round(cfgNumber(K.SETTLE_LOCK_TIMEOUT_MS)));

  const sampleBatch = Math.max(1, Math.floor(budget?.batch ?? SAMPLE_BATCH));
  const maxBatches = Math.max(1, Math.floor(budget?.maxBatches ?? SAMPLE_MAX_BATCHES));
  const t0 = Date.now();
  const owed = new Map<string, { micros: number; boxes: number }>();
  // THE OPERATOR-FACING TOTALS, ROUNDED WHERE THE MONEY IS ROUNDED.
  //
  // `debited` is a sum of per-org-per-batch Math.round()s, because that is the
  // integer handed to useCredits. The cycle line used to print `micros` as ONE
  // Math.round of the unrounded float total, so the two numbers were rounded at
  // different granularities and could not be subtracted: measured drift of +639
  // and +2,942 µ$ on a single cycle, always upward (a sum of N roundings is
  // biased up against one rounding of the sum). An operator reconciling the line
  // reads that as money that vanished.
  //
  // Both are now accumulated the SAME way — per org, per batch, rounded once —
  // so `meteredMicros - enforcedMicros` is exactly the usage belonging to orgs
  // enforcement does not cover, and `enforcedMicros - debited` is exactly the
  // debits that deduped against an existing ledger row. Neither difference is a
  // rounding artefact any more.
  let meteredMicros = 0;    // every org, whether or not it is charged
  let enforcedMicros = 0;   // the subset enforcement covers
  // A SCOPED call (tests, a targeted ops re-run) never touches the rotation:
  // it reads one org or one sandbox, so persisting where it stopped would
  // teleport the fleet-wide scan to an arbitrary point.
  const scoped = !!(only?.orgId || only?.sandboxId);
  let cursor = scoped ? '' : await readSampleCursor();
  const startCursor = cursor;
  /** The rotation may return to the head at most once per cycle. */
  let wrapped = false;
  // `metered` is what the meter produced; `persisted` is what actually reached
  // billing_events. They diverge the moment write_mode stops writing rows, and
  // conflating them would make the cutover log claim rows were still being
  // written — which is precisely the metric an operator watches during it.
  // ONE snapshot for the ENTIRE cycle. Resolving the mode more than once lets a
  // legal transition be observed as two generations — an old accumulator answer
  // and a new rows answer — and that interval advances the watermark while
  // landing in neither sink.
  const sinks = billingSinks();
  // The open segments are read in the SAME query and therefore the same snapshot
  // as `open_ver`, which is the fence that makes them still true at claim time:
  // any writer that closes or opens a segment bumps open_ver, so a settlement
  // holding a stale view loses its compare-and-swap instead of accumulating into
  // a row somebody else already closed. Read only when segments are being
  // written — otherwise this is a per-candidate index probe for nothing.
  //
  // The partial unique index (sandbox_id, bill_state) WHERE ended_at IS NULL is
  // what makes the LATERAL an index scan of at most two rows.
  //
  // Positional, not keyed: parseOpenSegments reads the elements in exactly this
  // order. Key names were half of every candidate's segment bytes.
  const segJoin = sinks.accumulators ? sql`
        LEFT JOIN LATERAL (
          SELECT json_agg(json_build_array(
                   g.id, g.bill_state, g.cpu, g.ram_mb, g.disk_gb,
                   g.cpu_price_micros, g.ram_price_micros, g.storage_price_micros,
                   g.period_start, g.settled_through, g.gpus, g.gpu_model, g.gpu_price_micros)) AS segs
            FROM billing_usage_segments g
           WHERE g.sandbox_id = s.id AND g.ended_at IS NULL
        ) seg ON true` : sql``;
  const segRead = sinks.accumulators ? sql`,
             seg.segs AS open_segs` : sql``;
  // THE BOUNDARY IS READ FROM THE DATABASE, NOT FROM THE CONFIG CACHE.
  //
  // The cache is refreshed on a timer, and loadConfig SWALLOWS a failed refresh
  // and keeps the last-known map -- deliberately, so a database blip cannot
  // reconfigure a live fleet. The consequence here is that a process whose
  // refresh is wedged holds a stale boundary FOREVER, and no amount of lead time
  // before the boundary fixes that. Such a process would extend a segment
  // straight across a boundary it has never heard of, and the lower half of that
  // span is then counted as raw rows AND inside the segment.
  //
  // So the writer asks the database, in the same statement and therefore the
  // same snapshot as the candidates it is about to settle. It costs one
  // uncorrelated subquery per batch, and it makes staleness unrepresentable
  // rather than merely unlikely. Readers may keep using the cache: a reader with
  // a stale boundary reports a consistent older split, which is wrong-ish; a
  // writer with one corrupts the record.
  const segBoundary = sinks.accumulators
    ? sql`,
                      (SELECT value #>> '{}' FROM app_config WHERE key = ${K.COMPACT_READ_FROM}) AS boundary_txt`
    : sql``;
  // The GPUs of the candidates that have any, { id: [gpus, model] }, or null. In the candidate read and so in its snapshot: read
  // after it, a DELETE in between took a sandbox's last GPU interval with it. On the statement's one row and not a
  // column of each candidate, whose walk stays an index-only scan. The EXISTS does not depend on the row, so a fleet
  // without GPUs looks at `hosts` once and at no sandbox.
  const gpuCounts = sql`(SELECT json_object_agg(gpu_s.id, json_build_array(gpu_s.gpus, gpu_s.gpu_model)) FROM c JOIN ${sandboxes} gpu_s ON gpu_s.id = c.id
                          WHERE c.state IN ('running', 'stopping') AND gpu_s.gpus > 0
                            AND EXISTS (SELECT 1 FROM hosts WHERE gpu_total > 0 OR gpu_allocated > 0 OR jsonb_typeof(metadata->'gpus') = 'array'))`;
  // NO METERING AT ALL. Not "meter but do not persist" — nothing runs: no
  // watermark moves, no credit is debited, no row is written. While billing is
  // not live, a per-minute accounting loop over usage nobody is charged for is
  // pure cost, and every second it runs is a row it has to justify later.
  if (!sinks.metering) return;
  const rowWrite = sinks.rows;
  let candidates = 0, metered = 0, persisted = 0, capped = 0, zeroSecs = 0, batches = 0, lost = 0, debited = 0;
  // The write-off ledger for this cycle. Counted and named, never merely dropped.
  let forgivenSecs = 0, forgivenSandboxes = 0;

  for (; batches < maxBatches; batches++) {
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
    //
    // EVERY BYTE HERE CROSSES PLANETSCALE'S EGRESS METER ($0.06/GB, Frankfurt ->
    // Paris), ~10,000 candidates a minute. Prod 2026-11-05 this read was ~725 KB
    // per 1,000-row batch, the largest single source; 442 KB now, for the same
    // values:
    //   - each watermark is read ONCE, as the exact text the CAS fences on. It
    //     was also read as timestamptz, which reaches here as that same text
    //     (drizzle's postgres-js driver passes timestamps through unparsed);
    //   - the statement-wide values (now(), mode, resume epoch, boundary) are
    //     joined to the FIRST row only: still one statement, so still one
    //     snapshot and one now(), but sent once instead of once per row.
    //   - open segments are positional (see segJoin).
    const found = await billingReadDb().execute(sql`
      WITH c AS (
      SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb,
             CASE WHEN ${rootVolumeSbx} THEN 0 ELSE s.disk_gb END AS disk_gb, s.state,
             ${rootVolumeSbx} AS root_volume,
             s.started_at, s.created_at, s.billable_since,
             -- Exact text renderings for the compare-and-swap. Postgres keeps
             -- MICROSECOND precision while a JS Date truncates to milliseconds, so
             -- fencing on a round-tripped Date silently never matches and every
             -- interval is dropped as a lost race. Comparing the DB's own text back
             -- to itself is exact by construction. The arithmetic parses the same
             -- text (anchorMs below).
             w.billed_through::text         AS anchor_txt,
             w.storage_billed_through::text AS storage_anchor_txt,
             -- The staged-bucket fence. Read here so the claim can require that
             -- the open bucket is still the one this settlement reasoned about;
             -- a segment close moves open_* WITHOUT moving billed_through, so
             -- billed_through alone stops being a sufficient fence.
             w.open_ver               AS open_ver${segRead}
        FROM ${sandboxes} s
        JOIN sandbox_billing_watermark w
          ON w.sandbox_id = s.id AND w.finalized_at IS NULL
        ${segJoin}
       WHERE s.state ${billStorage ? sql`IN ('running', 'stopping', 'stopped', 'archived')` : sql`IN ('running', 'stopping')`}
         -- An archived box is settled every archivedSettleSecs (hourly by
         -- default), not every cycle: there are far more of them and nothing
         -- about them changes.
         AND (s.state <> 'archived'
              OR COALESCE(w.storage_billed_through, w.billed_through)
                   <= now() - ${sql.raw(`interval '${archivedSecs} seconds'`)})
         AND s.deleted_at IS NULL
         AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
         -- A browser's sandbox until the browser is handed out (billingHold.ts): its hand-out
         -- moves the watermark to that instant, and a create that fails bills nothing of its start.
         -- On the watermark, not the sandbox: the walk stays an index-only scan of
         -- sandboxes_billable_cover_idx (hotPathIndexes.int.test.ts).
         AND w.held IS NOT TRUE
         -- A SHAPE THAT CAN METER NOTHING IS NOT A CANDIDATE.
         --
         -- cpu=0, ram_mb=0, disk_gb=0 rows are filtered out again a few lines
         -- later (every quantity is zero, so buildSampleRows returns no rows),
         -- but only AFTER they have occupied a slot in a batch that is capped.
         -- Measured: 99,995 of 200,000 slots in one cycle went to rows that
         -- could never be charged for anything, displacing sandboxes that
         -- could. They also pin the oldest-unsettled gauges for ever, because a
         -- watermark that bills nothing never advances.
         --
         -- The two arms mirror what is actually billable, rather than OR-ing the
         -- three columns: compute needs a compute state AND a cpu/ram shape;
         -- storage needs the flag AND a disk. A stopped box with vCPUs and no
         -- disk is billable for neither and is excluded by both.
         AND ((s.state IN ('running', 'stopping') AND (COALESCE(s.cpu, 0) > 0 OR COALESCE(s.ram_mb, 0) > 0))
              ${billStorage ? sql`OR COALESCE(s.disk_gb, 0) > 0` : sql``})
         AND s.id > ${cursor}${only?.orgId ? sql` AND s.org_id = ${only.orgId}` : sql``}${only?.sandboxId ? sql` AND s.id = ${only.sandboxId}` : sql``}
       ORDER BY s.id
       LIMIT ${sampleBatch}
      )
      SELECT c.*, h.*
        FROM c
        LEFT JOIN (SELECT now() AS sampled_at,
                          (SELECT value #>> '{}' FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}) AS mode_txt,
                          (SELECT value #>> '{}' FROM app_config WHERE key = ${K.BILLING_RESUME_AT}) AS resume_txt,
                          ${gpuCounts} AS gpu_counts${segBoundary}) h
          ON c.id = (SELECT min(id) FROM c)
       ORDER BY c.id
    `) as any[];
    if (found.length === 0) {
      // The cursor sits past the last id — the previous cycle ended exactly on a
      // batch boundary, or the rows beyond it have since been deleted. Wrap ONCE
      // and keep working: a cycle that returns home empty-handed would otherwise
      // bill nothing at all while the whole fleet is waiting to be settled.
      if (cursor !== '' && !wrapped) { wrapped = true; cursor = ''; continue; }
      cursor = '';
      break;
    }
    cursor = found[found.length - 1].id;
    candidates += found.length;

    // From the query above, so it is the database's answer at the instant these
    // candidates were read -- never this process's cached idea of it.
    // writerBoundaryMs, not parseBoundaryText: settlements live on the
    // millisecond grid (every ts and settled_through is written from a JS Date),
    // while a boundary stamped by a build older than the grid fix carries
    // microseconds. Date.parse would floor those away, so the planner would place
    // a settlement inside the boundary's own millisecond BELOW C while the
    // readers -- which compare against the stored microsecond value in SQL --
    // place it above, and the resulting segment spans C and double-counts its
    // lower half. Rounding up is the readers' own rule on this grid: for a
    // whole-millisecond t, t >= C iff t >= ceil(C). On a grid-stamped boundary it
    // is the identity; it exists for the boundaries production may already hold.
    const boundaryMs = writerBoundaryMs(found[0]?.boundary_txt);

    const generationText = (raw: unknown) => {
      const v = String(raw ?? '').trim();
      return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).trim() : v;
    };
    const candidateMode = generationText(found[0]?.mode_txt) || 'events';
    const candidateResume = generationText(found[0]?.resume_txt);
    if (candidateMode !== sinks.mode) {
      console.warn('[billing] cache generation differs from database; skipping batch until config refresh');
      break;
    }
    const resumeMs = candidateResume === '' ? null : Date.parse(candidateResume);
    if (candidateResume !== '' && !Number.isFinite(resumeMs)) {
      console.error('[billing] refusing to settle: billing.resume_at is invalid; watermark is untouched');
      break;
    }
    // The statement's now(), carried by the first row only and the same instant
    // for every candidate of the batch (one statement, one transaction).
    const sampledAtMs = new Date(found[0]?.sampled_at).getTime();
    if (!Number.isFinite(sampledAtMs)) {
      console.error('[billing] refusing to settle: the candidate read carried no sample instant; watermark is untouched');
      break;
    }
    // Resolved from the ONE cycle snapshot, before the per-sandbox loop, so a
    // legal mode transition cannot be observed twice within one batch.
    const accWrite = sinks.accumulators;
    // Per-sandbox CAS tuples: (id, observed watermark, new watermark, new storage
    // watermark). Only sandboxes whose observed value still matches at UPDATE time
    // get their rows written. Settled in ORG-BOUNDED CHUNKS — see settlementChunks.
    const allClaims: SettlementClaim[] = [];
    const rowsBySandbox = new Map<string, SampleRow[]>();
    // Everything the segment planner needs about this settlement, kept per
    // sandbox so it can be replayed for the WINNERS only, after the claim.
    const gpus = (found[0]?.gpu_counts ?? {}) as Record<string, [number, string | null]>;
    const segCtx = new Map<string, {
      open: OpenSegment[];
      built: ReturnType<typeof buildSampleRows>;
      billable: { compute: boolean; storage: boolean };
      shape: { cpu: number | null; ramMb: number | null; diskGb: number | null; gpus: number; gpuModel: string | null };
    }>();
    for (const r of found) {
      const [gpuCount, gpuModel] = gpus[r.id] ?? [0, null];
      // `raw` is already a millisecond instant here (see anchorMsCeil at the
      // call site); this only applies the persisted resume epoch as a floor.
      //
      // billable_since is the same kind of floor, per sandbox: the instant it
      // last left a state this sampler does not bill (failed-start, archived,
      // migrating, ...). Without it the watermark, frozen while parked, would
      // catch the whole parked span up on return. Policy, not arrears: the
      // skipped span is never counted as forgiven.
      const billableSinceMs = r.billable_since == null ? null : new Date(r.billable_since).getTime();
      const lo = parkedFloorMs(resumeMs, billableSinceMs);
      const floor = (raw: number | null) => {
        if (raw == null || !Number.isFinite(raw)) return lo;
        return lo == null ? raw : Math.max(raw, lo);
      };
      const built = buildSampleRows({
        id: r.id,
        orgId: r.org_id,
        userId: r.created_by ?? null,
        state: r.state,
        cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb, gpus: gpuCount, gpuModel,
        // The persisted resume epoch floors the arithmetic only.  The CAS below
        // deliberately retains the original DB anchor text: replacing it here
        // would make every claim miss forever.
        anchorMs: floor(r.anchor_txt == null ? null : new Date(r.anchor_txt).getTime()),
        storageAnchorMs: floor(r.storage_anchor_txt == null ? null : new Date(r.storage_anchor_txt).getTime()),
        // The sub-millisecond the driver truncated off the stored watermark. It
        // corrects the END of a capped settlement, never the base — see
        // anchorSubMs for why that distinction is the whole fix.
        anchorSubMs: anchorSubMs(r.anchor_txt),
        storageAnchorSubMs: anchorSubMs(r.storage_anchor_txt ?? r.anchor_txt),
        createdAtMs: new Date(r.created_at).getTime(),
        startedAtMs: r.started_at ? new Date(r.started_at).getTime() : null,
      }, { sampledAtMs, prices, billStorage, maxArrearsSecs });
      if (built.capped) capped++;
      if (built.forgivenSecs > 0) {
        // NAMED, not aggregated away. This is the only place the system destroys
        // billable time on purpose, and an operator reading the alert needs to
        // know which sandbox — a single stuck row and a fleet-wide settlement
        // outage produce the same total and want opposite responses.
        forgivenSecs += built.forgivenSecs;
        forgivenSandboxes++;
        console.error(`[billing] WRITING OFF ${built.forgivenSecs}s of unsettled usage for ${r.id} `
          + `(org=${r.org_id}): it is further behind than billing.max_arrears_secs=${maxArrearsSecs}. `
          + 'These seconds are NOT billed and will never be. This bounds catch-up after a settlement '
          + 'outage; if it is firing in steady state, settlement is broken, not slow.');
      }
      // A root-volume sandbox's storage settles at zero (see rootVolumeSbx): no
      // row, but the storage watermark still advances, so a stopped one with
      // nothing else to bill is still claimed.
      const settleStorageAtZero = billStorage && r.root_volume === true;
      if (built.rows.length === 0 && !settleStorageAtZero) { zeroSecs++; continue; }
      rowsBySandbox.set(r.id, built.rows);
      if (accWrite) {
        segCtx.set(r.id, {
          open: parseOpenSegments(r.open_segs),
          built,
          // "Still billable" is NOT "billed this cycle". A running sandbox whose
          // RAM rounds to zero GiB-seconds produces no compute row and must keep
          // its compute segment open; a STOPPED one must have it closed. Closing
          // on "metered zero" would churn a segment every cycle for small boxes,
          // which is the per-minute growth this table exists to remove.
          billable: {
            compute: isComputeState(r.state),
            storage: billStorage && num(r.disk_gb) > 0,
          },
          shape: { cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb, gpus: gpuCount, gpuModel },
        });
      }
      // THE WATERMARK ADVANCES TO WHAT WAS BILLED, NOT TO WHEN WE LOOKED.
      //
      // This used to be `new Date(r.sampled_at).toISOString()` for both
      // resources. When boundedSecs clamped an interval to MAX_SAMPLE_SECS the
      // settlement covered 900 seconds and the watermark still jumped to the
      // full sample instant, so every second in between was stepped over and
      // could never be billed by this cycle or any later one. Measured under
      // ordinary peak load: 181,972 clamped intervals across 100,000 sandboxes,
      // 1,106,212,767 µ$ forgiven, 9.5% of wall-clock revenue.
      //
      // built.computeToMs / built.storageToMs are the sample instant in an
      // ordinary cycle — byte-identical to the old behaviour — and
      // `base + billed seconds` when the clamp fired, so the remainder stays
      // owed and is billed on the next cycle.
      const computeIso = new Date(built.computeToMs).toISOString();
      const storageIso = new Date(built.storageToMs).toISOString();
      const observed = String(r.anchor_txt);
      // Compute advances only when compute was billed; storage only when storage
      // was billed. A running box bills both, a stopped box (bill_storage on)
      // bills storage alone, so the two watermarks legitimately diverge.
      const billedCompute = built.rows.some((x) => x.sizeClass !== 'storage');
      const billedStorage = built.rows.some((x) => x.sizeClass === 'storage');
      // The storage watermark we READ, under the same COALESCE the SET uses. It
      // has to be part of the CAS: for a stopped box nothing compute-side was
      // billed, so `next === observed` and a predicate on billed_through alone
      // stays true after the winning UPDATE — both samplers would match and both
      // would debit the same GiB-hours. Fencing on the storage watermark too
      // makes the compare-and-swap actually swap something in that case.
      const storageObserved = r.storage_anchor_txt ? String(r.storage_anchor_txt) : observed;
      allClaims.push({
        id: r.id,
        orgId: r.org_id,
        observed,
        storageObserved,
        next: billedCompute ? computeIso : observed,
        nextStorage: (billedStorage || settleStorageAtZero) ? storageIso : storageObserved,
        openVer: Number(r.open_ver ?? 0),
        needsResumeFence: resumeMs != null && (
          new Date(r.anchor_txt).getTime() < resumeMs || new Date(r.storage_anchor_txt ?? r.anchor_txt).getTime() < resumeMs),
      });
    }

    if (allClaims.length > 0) {
      const sampledAt = new Date(found[0].sampled_at);
      // Whose debits are in scope. Resolved BEFORE the transaction opens:
      // billingEnforcedFor is fail-open and swallows its own lookup errors, and
      // a statement that errored inside an open transaction poisons it (25P02) —
      // one bad scope lookup would otherwise defer the whole batch's metering.
      // Read once per batch, not per sandbox: a flag that changed mid-batch
      // would build a VALUES list whose arity disagrees with its column list.
      const enforced = new Map<string, boolean>();
      for (const orgId of new Set(allClaims.map((c) => c.orgId))) {
        enforced.set(orgId, await debitEnabledFor(orgId, flags));
      }
      const anyEnforced = [...enforced.values()].some(Boolean);
      // BELT AND BRACES. The enum makes "neither sink" unrepresentable, but
      // this settlement is the last place that could notice, and the failure
      // is silent and permanent: the watermark would advance past seconds
      // recorded nowhere. Refuse the batch instead — the interval is simply
      // billed next cycle.
      if (!sinks.rows && !sinks.accumulators) {
        console.error('[billing] refusing to settle: billing.write_mode records usage nowhere ' +
                      `(mode=${sinks.mode}); the watermark is NOT advanced and this interval will be retried`);
        break;
      }
      // AND THE SAME REFUSAL FOR REPLAY PROTECTION. This batch is about to
      // debit real balances, and the ONLY thing that stops a replayed debit
      // from applying twice is credit_ledger_idempotency_key_key — an index
      // built solely by the hand-applied migration lane, so a database that
      // only ran `bun run db:migrate` has the column with no unique index and
      // applyCreditAdjustment's targetless ON CONFLICT dedups against nothing.
      // The Stripe webhook has refused to move money in that state since the
      // guard existed; the sampler and the flush — the two paths that move the
      // most money — never asked, which is precisely the scenario the guard
      // was written for.
      //
      // DEFER, do not debit: nothing is written and the watermark is NOT
      // advanced, so these seconds are billed on a later cycle once the index
      // is repaired (bounded by MAX_SAMPLE_SECS, the same bound every other
      // deferral here carries). Only asked when a debit is actually owed —
      // metering with enforcement off touches no ledger row, and halting it on
      // every db:migrate-only dev database would be a far larger regression
      // than the one this prevents.
      if (anyEnforced && !(await ledgerDedupReady())) {
        console.error('[billing] refusing to settle: the ledger dedup guard is NOT enforcing, so a replayed ' +
                      'debit would charge twice; the watermark is NOT advanced and this interval will be retried. ' +
                      'Apply apps/api/migrations/2026-07-25-credit-ledger-indexes.sql');
        break;
      }
      // ONE TRANSACTION PER ORG-BOUNDED CHUNK, NOT PER BATCH.
      //
      // The debit loop below takes a row lock on credit_accounts for every org
      // in the transaction and holds the FIRST one until COMMIT. Measured: 679 ms
      // at 500 orgs in a batch, 942 ms at 1,000. Live request settlement runs
      // with lock_timeout = '500ms' (requestMeter.ts), so it dies 55P03 and rolls
      // its claim back — and its backlog lives in process memory, so a process
      // that is evicted for the whole cycle and then terminates loses exactly
      // that backlog. At production's 13.75 ms round trip the crossover is ~18
      // orgs, because each debit is three statements and every one of them pays
      // the RTT.
      //
      // Chunking bounds the hold at (orgs per chunk) x (debit cost) instead of
      // (orgs per batch) x (debit cost). It preserves the invariant that
      // actually matters — a sandbox's rows and the debit that pays for them
      // commit together — because a chunk is a whole number of ORGS, never a
      // split one. It also improves failure isolation: one poisoned chunk
      // defers its own orgs rather than the batch's.
      //
      // The extra cost is one commit round trip per chunk against ~3 per org, so
      // roughly 7% at the default of 16 — and it is only paid when there is
      // more than one chunk to make.
      for (const claims of settlementChunks(allClaims, settleOrgsPerTx)) {
      // Which of this chunk's charged sandboxes are API runner VMs (metadata
      // runner=api): their share of each cycle debit is recorded on it, for the
      // free runner minutes (runners/allowance.ts). Looked up by primary key,
      // once per chunk and before its transaction, for enforced orgs only: the
      // candidate scan above stays index-only (it never reads metadata).
      let runnerIds: Set<string>;
      try { runnerIds = await apiRunnerIdsOf(claims.filter((c) => enforced.get(c.orgId)).map((c) => c.id)); }
      catch (e: any) {
        // Nothing is claimed yet: these sandboxes are billed next cycle, as a failed chunk's are.
        console.warn(`[billing] runner lookup err (${claims.length} sandboxes deferred, nothing billed or charged): ${e.message}`);
        continue;
      }
      const pending: SampleRow[] = [];
      // Keyed by (org, period), not org: one batch can settle usage that ended
      // in two different months, and each month is its own accrual row and its
      // own ledger debit.
      const batchOwed = new Map<string, { orgId: string; periodMs: number; micros: number; boxes: number; runners: Map<string, number> }>();
      let claimedIds: string[] = [];
      let batchDebited = 0;
      let batchKeys: string[] = [];
      try {
        // CLAIM-THEN-WRITE-THEN-SETTLE, one transaction. The UPDATE only matches
        // rows whose watermark is still what we read, so a concurrent sampler (or
        // a stop / delete flush that ran in between) loses and its interval is
        // simply not written twice. Rows are inserted for the winners ONLY, and
        // the debit that pays for them commits with them.
        await db.transaction(async (tx) => {
          // BOUND THE SAMPLER'S OWN WAIT, not just the hold it imposes.
          //
          // Without this the settlement blocks indefinitely on any row another
          // writer holds — a stop flush mid-debit, an admin credit adjustment, a
          // refund — and while it blocks it is itself holding every lock it has
          // already taken in this transaction. One stuck row therefore froze the
          // whole batch and everything behind it. With a timeout the chunk dies
          // 55P03, defers its own orgs and the rest of the batch settles;
          // deferral is safe because the watermark now advances only to what was
          // billed, so nothing is lost by waiting a cycle.
          await tx.execute(sql`SET LOCAL lock_timeout = ${sql.raw(`'${settleLockTimeoutMs}ms'`)}`);
          // Serialize the claim with a mode transition.  A candidate can be
          // read just before disabled -> enabled -> same-mode completes; mode
          // comparison alone misses that round trip, so the persisted epoch is
          // part of the generation fence too.  This shared lock is taken before
          // any watermark lock, matching the config writer's lock order.
          const liveGeneration = await lockBillingConfig(tx, 'try-shared');
          if (!liveGeneration) {
            console.warn('[billing] config transition in progress; skipping this batch for retry next cycle');
            return;
          }
          if (liveGeneration.mode !== candidateMode || liveGeneration.resumeAt !== candidateResume) {
            console.warn('[billing] skipping stale billing generation; next cycle will replan from the current resume epoch');
            return;
          }
          // Build per sandbox so ONE unexpected literal defers ONE sandbox instead of
          // aborting the whole batch. lit() throws by design (it refuses to escape
          // rather than risk an injection), and timestamptz text rendering depends
          // on the session DateStyle, so a single odd row must not stop the fleet
          // from being billed this cycle and every cycle after.
          const usable: typeof claims = [];
          const parts: string[] = [];
          // Accumulator deltas are derived from the rows this transaction is
          // about to insert — never recomputed from the shape — so while
          // dual-write is on the two representations cannot drift apart.
          const deltaById = new Map<string, SandboxDelta>();
          for (const c of claims) {
            try {
              const srcRows = rowsBySandbox.get(c.id) ?? [];
              const d = accWrite ? deltaFor(srcRows) : ZERO_DELTA;
              // Identity comes from the rows, so it is exactly whoever is being
              // charged. NULL user_id is normal (an org-owned box) and must stay
              // NULL: inventing a user would corrupt per-member caps.
              const uid = srcRows[0]?.userId ?? null;
              const acc = accWrite
                ? `,${lit(c.orgId)},${uid == null ? 'NULL::text' : lit(uid)}` +
                  `,${numLit(d.cpuSecs, 'cpu_secs')},${numLit(d.ramGibSecs, 'ram_gib_secs')},${numLit(d.storageGibSecs, 'storage_gib_secs')}` +
                  `,${numLit(c.openVer, 'open_ver')}`
                : '';
              parts.push(`(${lit(c.id)},${lit(c.observed)}::timestamptz,${lit(c.storageObserved)}::timestamptz,${lit(c.next)}::timestamptz,${lit(c.nextStorage)}::timestamptz${acc})`);
              usable.push(c);
              if (accWrite) deltaById.set(c.id, d);
            } catch (e: any) {
              console.warn(`[billing] skipping ${c.id} this cycle: ${e.message}`);
            }
          }
          if (parts.length === 0) return;
          claims.length = 0; claims.push(...usable);
          const values = parts.join(',');
          // The accumulator increments are extra SET clauses on the EXISTING
          // compare-and-swap, not a second statement. That is the whole point:
          // a settlement that loses the claim updates nothing at all, so `+=` is
          // exactly-once under a fence that already exists rather than one that
          // would have to be argued about. It also adds no statement to a
          // transaction whose catch defers the entire batch on any failure.
          const accSet = accWrite ? sql`,
                   org_id     = COALESCE(w.org_id, v.org_id),
                   user_id    = COALESCE(w.user_id, v.user_id),
                   opened_at  = COALESCE(w.opened_at, now()),
                   life_cpu_secs         = w.life_cpu_secs         + v.cpu_secs::bigint,
                   life_ram_gib_secs     = w.life_ram_gib_secs     + v.ram_gib_secs::bigint,
                   life_storage_gib_secs = w.life_storage_gib_secs + v.storage_gib_secs::bigint,
                   life_sample_count     = w.life_sample_count     + 1,
                   open_ver              = w.open_ver              + 1,
                   -- The fleet-readiness signal. A build without the segment
                   -- writer advances updated_at and leaves this behind, which is
                   -- how the cutover can tell that every process settling is
                   -- one that writes segments -- not merely that some writer is.
                   --
                   -- clock_timestamp(), NOT now(). now() is transaction_timestamp
                   -- and is therefore identical for every statement in a
                   -- transaction, so a second settlement of the SAME watermark
                   -- inside one transaction would write the value already there.
                   -- The fence discriminates on exactly that -- seg_writer_at
                   -- unchanged means "this writer cannot stamp" -- so an
                   -- unmoved stamp reads as an incompatible build and a
                   -- perfectly compatible writer is refused. Measured on PG16:
                   -- UPDATE 0, storage watermark frozen, false evidence row.
                   -- No caller settles one sandbox twice in a transaction
                   -- today, so this is latent rather than live; the readiness
                   -- probe below makes it reachable, which is why it is fixed
                   -- here rather than documented.
                   seg_writer_at         = clock_timestamp()` : sql``;
          // THE STAGED-BUCKET FENCE. billed_through alone stops being sufficient
          // the moment a writer changes open_* without advancing it — closing a
          // staged bucket into a segment is exactly that writer. Without this,
          // two closers can both read the same open bucket and both flush it,
          // double-counting the staged seconds into two segments.
          const accFence = accWrite ? sql` AND w.open_ver = v.open_ver_observed::bigint` : sql``;
          const accCols = accWrite ? sql.raw(', org_id, user_id, cpu_secs, ram_gib_secs, storage_gib_secs, open_ver_observed') : sql``;
          const won = await tx.execute(sql`
            UPDATE sandbox_billing_watermark w
               SET billed_through = GREATEST(w.billed_through, v.next),
                   storage_billed_through = GREATEST(COALESCE(w.storage_billed_through, w.billed_through), v.next_storage),
                   updated_at = now()${accSet}
              FROM (VALUES ${sql.raw(values)}) AS v(sandbox_id, observed, storage_observed, next, next_storage${accCols})
             WHERE w.sandbox_id = v.sandbox_id
               AND w.billed_through = v.observed
               AND COALESCE(w.storage_billed_through, w.billed_through) = v.storage_observed
               AND w.finalized_at IS NULL${accFence}
            RETURNING w.sandbox_id, w.open_ver
          `) as any[];
          claimedIds = won.map((x: any) => x.sandbox_id as string);
          // The open_ver this settlement WON, read back rather than assumed to be
          // observed+1. It is the segment version's only source: a settlement
          // bumps it exactly once under a fence it had to win and opens at most
          // one segment per resource, so (won open_ver, resource) is unique per
          // sandbox by construction — no MAX()+1 subquery, and therefore no
          // second race to lose.
          const wonVer = new Map<string, number>(
            won.map((x: any) => [x.sandbox_id as string, Number(x.open_ver ?? 0)]));
          if (claimedIds.length === 0) return;
          const winners = new Set(claimedIds);
          const toWrite: SampleRow[] = [];
          for (const id of winners) toWrite.push(...(rowsBySandbox.get(id) ?? []));
          // A winner can carry no rows: a root-volume sandbox settling its
          // storage at zero. It still gets its segment plan and resume fence
          // below; only the insert needs something to write.
          if (rowWrite && toWrite.length > 0) await tx.insert(billingEvents).values(toWrite.map((r) => ({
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
            // The END of the interval this row covers, which is the sample
            // instant unless the clamp fired. Readers already treat ts that
            // way; cutoverUncoveredRows asserts it outright by requiring a
            // segment whose span contains it.
            ts: new Date(r.tsMs),
          })));
          pending.push(...toWrite);

          // Resuming into events mode must fence segments written by an earlier
          // dual generation too. There is no segment planner in events mode, so
          // close the winner's stale segments explicitly while the generation
          // lock prevents a concurrent transition to dual.
          if (!accWrite) {
            const fenceIds = claims.filter((c) => winners.has(c.id) && c.needsResumeFence).map((c) => c.id);
            if (fenceIds.length > 0) await closeOpenSegments(tx, 'reanchor', { sandboxIds: fenceIds });
          }

          // The compact representation of exactly what was just written. Built
          // from the ROWS (settlementsFromRows), never re-metered from the shape:
          // two independently metered numbers that disagree are unfalsifiable,
          // so while dual-write is on, segments-vs-rows is a tautology rather
          // than a reconciliation with a tolerance.
          if (accWrite) {
            const plans: SegmentPlan[] = [];
            for (const id of winners) {
              const ctx = segCtx.get(id);
              if (!ctx) continue;
              const c = claims.find((x) => x.id === id);
              if (!c) continue;
              plans.push(planSegments({
                sandboxId: id,
                orgId: c.orgId,
                userId: (rowsBySandbox.get(id) ?? [])[0]?.userId ?? null,
                open: ctx.open,
                settlements: settlementsFromRows({
                  rows: rowsBySandbox.get(id) ?? [],
                  computeFromMs: ctx.built.computeFromMs,
                  computeSecs: ctx.built.computeSecs,
                  storageFromMs: ctx.built.storageFromMs,
                  storageSecs: ctx.built.storageSecs,
                  // Per resource: a clamped compute interval and an unclamped
                  // storage one on the same sandbox end at different instants,
                  // and a segment's settled_through must be the base the NEXT
                  // settlement continues from or the planner reads a gap.
                  computeToMs: ctx.built.computeToMs,
                  storageToMs: ctx.built.storageToMs,
                  computeTruncated: ctx.built.computeTruncated,
                  storageTruncated: ctx.built.storageTruncated,
                  toMs: sampledAt.getTime(),
                  shape: ctx.shape,
                  prices: { cpu: prices.cpu, ram: prices.ram, storage: ctx.built.storagePrice },
                }),
                billable: ctx.billable,
                newOpenVer: wonVer.get(id) ?? 0,
                boundaryMs,
              }));
            }
            await applySegmentPlans(tx, plans);
          }

          // The period a settlement belongs to is the period its INTERVAL ENDS
          // IN, never the period the sampler happened to run in. They were the
          // same until a clamped settlement could cover an interval ending
          // before the sample: an anchor at 23:00 on the 31st sampled at 00:10
          // the next month bills 23:00-23:15, which is last month's usage. The
          // row already carries that instant as its ts, the segment already
          // derives its period from it (planSegments), and both the terminal
          // flush and the request meter already accrue this way. The sampler was
          // the one place that read the clock instead.
          //
          // The fallback exists only for a row whose ts is somehow unusable;
          // that money accrues to the sample's own period rather than vanishing.
          const samplePeriodMs = periodStartMs(sampledAt.getTime());
          const periodOf = (tsMs: number) =>
            Number.isFinite(tsMs) ? periodStartMs(tsMs) : samplePeriodMs;
          const isoPeriod = (ms: number) => new Date(ms).toISOString();

          // Settle what was just written, aggregated per org AND PER PERIOD, in
          // THIS transaction. Only winners are charged, and only for the rows the
          // insert above actually persisted. One debit per (org, period): a
          // single debit carrying one period label cannot pay for two months, and
          // two debits under one idempotency key would silently drop the second.
          const wonSet = new Set(claimedIds);
          for (const c of claims) {
            if (!wonSet.has(c.id)) continue;
            const seen = new Set<number>();
            for (const row of rowsBySandbox.get(c.id) ?? []) {
              const periodMs = periodOf(row.tsMs);
              const k = `${c.orgId} ${periodMs}`;
              const agg = batchOwed.get(k) ?? { orgId: c.orgId, periodMs, micros: 0, boxes: 0, runners: new Map<string, number>() };
              // Counted once per (sandbox, period), matching what `boxes`
              // reports: how many sandboxes this debit is paying for.
              if (!seen.has(periodMs)) { agg.boxes++; seen.add(periodMs); }
              agg.micros += row.micros;
              if (runnerIds.has(c.id)) agg.runners.set(c.id, (agg.runners.get(c.id) ?? 0) + row.micros);
              batchOwed.set(k, agg);
            }
          }
          // Period accumulators: the enforcement read path. TWO statements per
          // BATCH (not per sandbox), aggregated in JS first, so a 1,000-sandbox
          // cycle adds two statements to this transaction rather than 2,000.
          // Only winners contribute — a sandbox whose CAS lost wrote no rows and
          // must accrue nothing.
          //
          // The VALUES list carries a period PER ROW rather than one literal for
          // the batch, so a catch-up settlement that ended last month accrues
          // there. ISO text with an explicit cast throughout: a Date bound
          // through this path is handed to the driver as a value it will not
          // serialise, and that failure only surfaces once enforcement is ON.
          // The money side of this batch — period accrual per org/user and the
          // per-org debit — is written to GLOBAL tables (db/ownership.ts) and
          // cannot join this regional transaction. It is recorded here as
          // settlement rows, committed with the claims, and shipped right after
          // the commit below (billingSettlementShip). The debit keys are the
          // cycle keys the pre-outbox code used, byte for byte.
          const owedRows: SettlementRow[] = [];
          if (accWrite) {
            const winnerRefs = claims.filter((c) => winners.has(c.id)).map((c) => ({
              id: c.id, orgId: c.orgId,
              userId: (rowsBySandbox.get(c.id) ?? [])[0]?.userId ?? null,
            }));
            const periodDeltaById = new Map<string, Map<number, SandboxDelta>>();
            for (const w of winnerRefs) {
              periodDeltaById.set(w.id, deltasByPeriod(rowsBySandbox.get(w.id) ?? [], samplePeriodMs));
            }
            const { org: orgDeltas, user: userDeltas } = periodDeltas(winnerRefs, periodDeltaById);
            const tag = `${sampledAt.toISOString()}:b${batches}`;
            for (const o of orgDeltas) {
              owedRows.push({ key: `acc:${tag}:${o.orgId}:${isoPeriod(o.periodMs)}`, kind: 'sampler', target: 'org',
                orgId: o.orgId, periodStart: isoPeriod(o.periodMs), micros: o.micros, settles: o.settles });
            }
            for (const u of userDeltas) {
              owedRows.push({ key: `accu:${tag}:${u.orgId}:${u.userId}:${isoPeriod(u.periodMs)}`, kind: 'sampler', target: 'user',
                orgId: u.orgId, userId: u.userId, periodStart: isoPeriod(u.periodMs), micros: u.micros, settles: u.settles });
            }
          }
          for (const agg of [...batchOwed.values()].sort((a, b) => b.micros - a.micros)) {
            const orgId = agg.orgId;
            if (!enforced.get(orgId)) continue;
            const periodStart = isoPeriod(agg.periodMs);
            owedRows.push({
              key: `cycle:${orgId}:${sampledAt.toISOString()}:b${batches}:p${periodStart}`,
              kind: 'sampler', target: 'debit', orgId, periodStart, micros: agg.micros, bumpDebited: accWrite,
              metadata: { sampledSandboxes: agg.boxes, source: 'sampler', period: periodStart, ...runnerShare(agg.runners) },
            });
          }
          batchKeys = await recordSettlementRows(tx, owedRows);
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
      metered += pending.length;
      if (sinks.rows) persisted += pending.length;
      // Committed. Ship this batch's settlement rows now so the cycle's totals
      // (and every reader of the ledger after a cycle) see the debits; anything
      // that does not ship stays in the outbox for the shipper loop.
      const shippedBatch = await shipKeys(batchKeys);
      batchDebited = shippedBatch.debitedMicros;
      debited += batchDebited;   // committed, so it counts
      for (const agg of batchOwed.values()) {
        const cur = owed.get(agg.orgId) ?? { micros: 0, boxes: 0 };
        owed.set(agg.orgId, { micros: cur.micros + agg.micros, boxes: cur.boxes + agg.boxes });
        // Rounded HERE — same org, same period, same batch, same rounding as the
        // debit that was just committed for it — so the cycle line's three money
        // numbers are differences of like for like. Per PERIOD now, because the
        // debit is: rounding the merged total would no longer match the sum of
        // the debits it is compared against.
        const rounded = Math.round(agg.micros);
        meteredMicros += rounded;
        if (enforced.get(agg.orgId)) enforcedMicros += rounded;
      }
      }
    }

    if (found.length < sampleBatch) {
      // The id order is exhausted: the rotation wraps to the head so the next
      // cycle starts a fresh pass rather than reading nothing for ever.
      cursor = '';
      break;
    }
  }
  if (!scoped && cursor !== startCursor) await writeSampleCursor(cursor);
  const batchStop = batches >= maxBatches;
  if (batchStop) {
    // A bare console.warn was the ONLY signal this ever produced: no metric, no
    // alert rule, nothing in the database. A fleet that outgrew the scan budget
    // therefore under-settled silently for as long as nobody read the logs.
    // The counter below feeds platinum_billing_sample_batch_stops_total, and
    // alert-cron watches the database-side consequence (see billingSampleCeilingPct)
    // so the condition is still visible when the control plane itself is gone.
    console.warn(`[billing] sample cycle hit the ${maxBatches}-batch stop — ` +
      `${sampleBatch * maxBatches} candidates is one cycle's whole budget, so sandboxes beyond it ` +
      'are settled on a later cycle. Their intervals are DEFERRED, not dropped (the watermark only advances ' +
      'to what was billed), but settlement latency is now a multiple of the cycle. Watch ' +
      'platinum_billing_sample_batch_stops_total and platinum_billing_oldest_unsettled_*_s.');
  }
  noteSampleCycle({ batchStop, capped, forgivenSecs, forgivenSandboxes });

  // Debits already happened, inside each batch's own claim transaction. There is
  // no window here any more: a crash between metering and charging cannot exist,
  // because there is no "between".

  // capped and zeroSecs are the silent-revenue-hole detectors: a climbing
  // zeroSecs means a fleet-wide started_at bump is eating whole intervals with
  // no error anywhere, and a climbing capped means samples are arriving late.
  // `lost` counts intervals another biller claimed first (a stop/delete flush, or a
  // second sampler during a failover window). Non-zero is normal and healthy; a
  // CLIMBING value means two samplers are running concurrently.
  //
  // THE THREE MONEY NUMBERS RECONCILE, and the names say how:
  //   micros    every org's metered µ$ this cycle
  //   enforced  the subset enforcement covers  (micros - enforced = unenforced orgs)
  //   debited   what actually moved            (enforced - debited = deduped replays)
  // All three are accumulated per org per batch and rounded once, so a
  // difference between them is a fact, not a rounding artefact.
  console.log(`[billing] sample cycle: candidates=${candidates} metered=${metered} persisted=${persisted} ` +
    `mode=${sinks.mode} orgs=${owed.size} ` +
              `micros=${meteredMicros} enforced=${enforcedMicros} debited=${debited} ` +
              `capped=${capped} forgivenSecs=${forgivenSecs} forgivenSandboxes=${forgivenSandboxes} ` +
              `zeroSecs=${zeroSecs} ` +
              `lost=${lost} batchStop=${batchStop} rotated=${!scoped && cursor !== ''} ms=${Date.now() - t0}`);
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
      -- storage rows store GiB-seconds × per-GiB-HOUR price, so /3600 → µ$
      -- (usageMicros carries every class's divisor).
      SUM(${usageMicros()}) AS micros_total,
      COUNT(*)::int AS rows
    FROM ${usageWindow(since, null, orgId)} usage_events
    WHERE org_id = ${orgId}
    GROUP BY event_type, size_class
    ORDER BY event_type, size_class
  `);
  const out: any = { since: since.toISOString(), by_event: {}, total_micros: 0 };
  for (const r of (rows as any[])) {
    const k = `${r.event_type}/${r.size_class ?? '-'}`;
    out.by_event[k] = { units: Number(r.units ?? 0), micros: Number(r.micros_total ?? 0), rows: r.rows };
    out.total_micros += Number(r.micros_total ?? 0);
  }
  addVolumeSpend(out, await volumeWindowSpend(orgId, since.getTime(), ex));
  out.total_usd = out.total_micros / 1_000_000;
  return out;
}

// The rollup is final for an hour once the forward rebuild has stopped
// re-writing it: adminRollups.ts redoes the last 2 hours every 30 minutes.
export const USAGE_ROLLUP_SETTLE_MS = 3 * HOUR_MS;
// Below this many rollup hours the raw read is cheap anyway.
const USAGE_ROLLUP_MIN_SPAN_MS = 6 * HOUR_MS;

/** This org's usage rows in [fromMs, toMs) (toMs null: up to now), grouped as getOrgUsage reports them. */
async function rawUsageRows(orgId: string, fromMs: number, toMs: number | null, ex: { execute: (q: any) => Promise<any> }) {
  return await ex.execute(sql`
    SELECT event_type, size_class, SUM(quantity) AS units, SUM(${usageMicros()}) AS micros_total, COUNT(*)::int AS rows
      FROM ${usageWindow(new Date(fromMs), toMs == null ? null : new Date(toMs), orgId)} usage_events
     WHERE org_id = ${orgId}
     GROUP BY event_type, size_class`) as Array<{ event_type: string; size_class: string | null; units: unknown; micros_total: unknown; rows: number }>;
}

/**
 * getOrgUsage for GET /v1/billing/usage: the whole settled hours come from the
 * hourly usage rollup, only the edges are read raw.
 *
 * Prod 2026-11-19: an org that calls the inference proxy has one raw
 * billing_events row per request (inference rows are never compacted; only
 * uptime goes to segments). org …KSF had 46,795 of them in 30 days, and every
 * dashboard load re-aggregated all of them: 10-18 s per GET /v1/billing/usage.
 *
 * admin_usage_hourly (adminRollups.ts) is built by usageSeries(…, 'hour'), the
 * same apportioned reader as usageWindow, so its whole hours add up to the
 * window read (adminRollups.int.test.ts proves the sum on raw events and on a
 * segment spanning hours). The read is three parts that tile [since, now):
 * raw [since, lo), rollup [lo, hi) and raw [hi, now), with lo the first whole
 * hour the rollup covers and hi the last hour it no longer re-writes. Without
 * coverage, or with fewer than six such hours, it is getOrgUsage itself.
 *
 * Same answer, same shape. `rows` counts the records read raw (an operator
 * number the customer view never shows); `rollup` names the hours served from
 * the rollup. Only this route reads it: limits and the follower gate keep the
 * raw read.
 */
export async function getOrgUsageFromRollup(orgId: string, sinceMs?: number,
                                            ex: { execute: (q: any) => Promise<any> } = db, nowMs = Date.now()): Promise<any> {
  const since = sinceMs ? sinceMs : nowMs - 30 * 24 * 60 * 60 * 1000;   // default 30d, as getOrgUsage
  const cov = await rollupCoverage(ex as any, 'usage').catch(() => null);
  const ceilHour = (ms: number) => Math.ceil(ms / HOUR_MS) * HOUR_MS;
  const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
  const lo = cov ? Math.max(ceilHour(since), ceilHour(cov.from)) : NaN;
  const hi = cov ? Math.min(floorHour(cov.to), floorHour(nowMs) - USAGE_ROLLUP_SETTLE_MS) : NaN;
  if (!cov || !(hi - lo >= USAGE_ROLLUP_MIN_SPAN_MS)) return getOrgUsage(orgId, sinceMs, ex);

  const out: any = { since: new Date(since).toISOString(), by_event: {}, total_micros: 0,
                     rollup: { from: new Date(lo).toISOString(), to: new Date(hi).toISOString() } };
  const add = (type: string, cls: string | null, units: unknown, micros: unknown, rows: number) => {
    const k = `${type}/${cls || '-'}`;
    const e = out.by_event[k] ?? (out.by_event[k] = { units: 0, micros: 0, rows: 0 });
    e.units += Number(units ?? 0);
    e.micros += Number(micros ?? 0);
    e.rows += rows;
    out.total_micros += Number(micros ?? 0);
  };
  for (const r of await rawUsageRows(orgId, since, lo, ex)) add(r.event_type, r.size_class, r.units, r.micros_total, r.rows);
  const rolled = await ex.execute(sql`
    SELECT event_type, size_class, SUM(quantity) AS units, SUM(micros) AS micros_total
      FROM admin_usage_hourly
     WHERE org_id = ${orgId} AND bucket >= ${new Date(lo).toISOString()}::timestamptz AND bucket < ${new Date(hi).toISOString()}::timestamptz
     GROUP BY event_type, size_class`) as Array<{ event_type: string; size_class: string; units: unknown; micros_total: unknown }>;
  for (const r of rolled) add(r.event_type, r.size_class, r.units, r.micros_total, 0);
  for (const r of await rawUsageRows(orgId, hi, null, ex)) add(r.event_type, r.size_class, r.units, r.micros_total, r.rows);
  addVolumeSpend(out, await volumeWindowSpend(orgId, since, ex));
  out.total_usd = out.total_micros / 1_000_000;
  return out;
}

/**
 * Sandboxes this org created since `sinceMs`, deleted ones included. Counted
 * from the sandboxes table: no billing event is written per create, so the
 * roll-up's by_event never carried one and the dashboard's count was always 0.
 * Rows are hard-deleted about 30 days after a soft delete, so a window longer
 * than that can undercount sandboxes deleted early in it.
 */
export async function countSandboxesCreated(orgId: string, sinceMs: number, ex: { execute: (q: any) => Promise<any> } = db): Promise<number> {
  const [r] = await ex.execute(sql`
    SELECT count(*)::int AS n FROM ${sandboxes}
     WHERE org_id = ${orgId} AND created_at >= ${new Date(sinceMs).toISOString()}::timestamptz`) as any[];
  return Number(r?.n ?? 0);
}

// Volumes keep their own receipts (volumeMetering.ts) and never write
// usage_events, so the org readers add them as their own resource lines:
// `units` is GiB-hours, `rows` is receipt-days.
function addVolumeSpend(out: { by_event: Record<string, any>; total_micros: number }, spend: VolumeSpend[]): void {
  for (const v of spend) {
    out.by_event[volumeUsageKey(v.resource_kind)] = { units: v.gib_hours, micros: v.micros, rows: v.days };
    out.total_micros += v.micros;
  }
}

// EXACT period-to-date usage — the enforcement/invoice counterpart of
// getOrgUsage. `periodStartMs` MUST be a UTC period start (see usagePeriod in
// usageSource.ts): the read is a SUM over an equality, not an apportionment, so
// a limit built on this number never fires on an estimate. Same shape as
// getOrgUsage so the two are interchangeable to a caller.
export async function getOrgPeriodUsage(orgId: string, periodStartMs: number, ex: { execute: (q: any) => Promise<any> } = db): Promise<any> {
  const since = new Date(periodStartMs);
  const rows = await ex.execute(sql`
    SELECT
      event_type,
      size_class,
      SUM(quantity) AS units,
      -- storage rows store GiB-seconds × per-GiB-HOUR price, so /3600 → µ$
      -- (usageMicros carries every class's divisor).
      SUM(${usageMicros()}) AS micros_total,
      COUNT(*)::int AS rows
    FROM ${usagePeriod(since, orgId)} usage_events
    WHERE org_id = ${orgId}
    GROUP BY event_type, size_class
    ORDER BY event_type, size_class
  `);
  const out: any = { since: since.toISOString(), by_event: {}, total_micros: 0 };
  for (const r of (rows as any[])) {
    const k = `${r.event_type}/${r.size_class ?? '-'}`;
    out.by_event[k] = { units: Number(r.units ?? 0), micros: Number(r.micros_total ?? 0), rows: r.rows };
    out.total_micros += Number(r.micros_total ?? 0);
  }
  addVolumeSpend(out, await volumePeriodSpend(orgId, periodStartMs, ex));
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
    SELECT COALESCE(SUM(${usageMicros()}), 0) AS micros
    FROM ${usagePeriod(since, orgId)} usage_events
    WHERE org_id = ${orgId}
      AND user_id = ${userId}
  `);
  return Math.round(Number((rows as any[])[0]?.micros ?? 0));
}

// ── Per-sandbox usage ────────────────────────────────────────────────────
// Derived entirely from the billing_events rows the uptime sampler already
// writes every 60s — no new collection, no host overhead. cpu-seconds are
// vCPU-seconds (quantity = seconds × vcpu); the ram_mb rows were stored ÷10
// (see emitUptimeRow's bigint workaround) so we ×10 to recover MB-seconds.
//
// The residential proxy is a sandbox's own charge too (egressMetering.ts,
// sandbox.residential_proxy, priced per GiB), and for a browser on the managed
// proxy it is most of what the sandbox costs: on Dev 2026-12-05 a browser that
// pulled 30 MB billed $0.0116 of compute and $0.224 of proxy. Both per-sandbox
// views used to leave it out, so that browser read $0.0117 per sandbox while the
// org total carried the $0.224. Egress (sandbox.egress, $0.04/GiB) stays out: one
// row per sandbox-hour with traffic is most of an org's raw rows (297k in 30
// days on the largest org, 2026-12-05) for a small share of the money.
const PER_SANDBOX_EVENT_TYPES = sql`('sandbox.uptime', 'sandbox.requests', 'sandbox.residential_proxy')`;

type SandboxUsage = {
  since: string;
  cpu_seconds: number;     // vCPU-seconds
  ram_mb_seconds: number;  // MB-seconds
  cpu_hours: number;       // vCPU-hours
  ram_gb_hours: number;    // GB-hours
  storage_gb_hours: number; // GiB-hours of disk (0 unless flags.bill_storage on)
  requests: number;         // external requests through the sandbox proxy (src/requestMeter.ts)
  gpu_seconds: number;      // whole-GPU seconds, priced or not (billingMeter.ts meterGpu)
  gpu_hours: number;        // the same, in GPU-hours
  residential_bytes: number; // bytes through the residential proxy, both directions (egressMetering.ts)
  cost_usd: number;
  cost_breakdown_usd: { cpu: number; ram: number; storage: number; requests: number; residential: number; gpu: number };
};

// Single-sandbox roll-up. Caller MUST org-scope the sandbox first (so a leaked
// id can't read another org's spend); we still pass org_id into the WHERE as
// defence-in-depth.
export async function getSandboxUsage(orgId: string, sandboxId: string, sinceMs?: number): Promise<SandboxUsage> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await db.execute(sql`
    SELECT size_class,
           COALESCE(SUM(quantity), 0)                     AS units,
           COALESCE(SUM(quantity * unit_price_micros), 0) AS micros,
           COALESCE(SUM(gpu_secs), 0)                     AS gpu_secs
      FROM ${usageWindow(since)} usage_events
     WHERE org_id = ${orgId}
       AND sandbox_id = ${sandboxId}
       AND event_type IN ${PER_SANDBOX_EVENT_TYPES}
     GROUP BY size_class
  `);
  let cpuSec = 0, ramMbSec = 0, cpuMicros = 0, ramMicros = 0, storGibSec = 0, storMicros = 0, requests = 0, reqMicros = 0;
  let resiBytes = 0, resiMicros = 0, gpuSec = 0, gpuMicros = 0;
  for (const r of (rows as any[])) {
    gpuSec += Number(r.gpu_secs);
    if (r.size_class === 'cpu')     { cpuSec = Number(r.units); cpuMicros = Number(r.micros); }
    // RAM: accumulate both the legacy MB-second rows (×10) and the new
    // GiB-second rows (×1024) into MB-seconds; cost (micros) sums either way.
    if (r.size_class === 'ram_mb')  { ramMbSec += Number(r.units) * 10;   ramMicros += Number(r.micros); }
    if (r.size_class === 'ram_gib') { ramMbSec += Number(r.units) * 1024; ramMicros += Number(r.micros); }
    // storage: quantity is GiB-seconds, price is per GiB-HOUR → micros is ×3600.
    if (r.size_class === 'storage') { storGibSec = Number(r.units); storMicros = Number(r.micros) / 3600; }
    // gpu: quantity is GPU-seconds (gpu_secs has them, with the unpriced ones), price is per GPU-HOUR.
    if (r.size_class === 'gpu') gpuMicros = Number(r.micros) / USAGE_DIVISORS.gpu;
    if (r.size_class === 'requests') { requests = Number(r.units); reqMicros = Number(r.micros); }
    // residential: quantity is bytes, price is per GiB.
    if (r.size_class === 'residential_bytes') { resiBytes = Number(r.units); resiMicros = Number(r.micros) / USAGE_DIVISORS.residential_bytes; }
  }
  return {
    since: since.toISOString(),
    cpu_seconds: cpuSec,
    ram_mb_seconds: ramMbSec,
    cpu_hours: +(cpuSec / 3600).toFixed(4),
    ram_gb_hours: +(ramMbSec / 1024 / 3600).toFixed(4),
    storage_gb_hours: +(storGibSec / 3600).toFixed(4),
    requests,
    gpu_seconds: Math.round(gpuSec),
    gpu_hours: +(gpuSec / 3600).toFixed(4),
    residential_bytes: resiBytes,
    cost_usd: +((cpuMicros + ramMicros + storMicros + reqMicros + resiMicros + gpuMicros) / 1_000_000).toFixed(6),
    cost_breakdown_usd: {
      cpu: +(cpuMicros / 1_000_000).toFixed(6),
      ram: +(ramMicros / 1_000_000).toFixed(6),
      storage: +(storMicros / 1_000_000).toFixed(6),
      requests: +(reqMicros / 1_000_000).toFixed(6),
      residential: +(resiMicros / 1_000_000).toFixed(6),
      gpu: +(gpuMicros / 1_000_000).toFixed(6),
    },
  };
}

// Org-wide breakdown grouped BY sandbox (the thing getOrgUsage never did) —
// "which of my sandboxes cost what". Ordered by spend, capped so a noisy org
// can't return 10k rows. Uses bill_sbx_ts_idx (sandbox_id, ts).
export async function getOrgUsageBySandbox(orgId: string, sinceMs?: number, limit = 200, ex: { execute: (q: any) => Promise<any> } = db): Promise<any> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const lim = Math.min(Math.max(1, limit), 1000);
  // Read one extra group so callers can say that a bounded response is partial
  // instead of presenting the first page as the organisation's whole history.
  // The extra row is never returned, keeping the public limit exact.
  // LEFT JOIN sandboxes for the human display name. LEFT (not INNER) because
  // billing rows outlive their sandbox — the reconciler hard-deletes sandbox
  // rows ~30d after soft-delete while these usage rows stay for audit, so
  // s.name is NULL for long-gone sandboxes (the client falls back to the id).
  // org_id exists on BOTH tables, so it must be qualified (be.org_id).
  //
  // A runner VM (runners/, the CI runners) is an ordinary sandbox of the org,
  // billed like any other; its runner_vms row (keyed by sandbox id, written by
  // the runner controller, never deleted) marks it, so its row carries the
  // label and repository it ran for, and `runners` totals every runner VM in
  // the window, past the row limit too. An app's VM likewise carries the app it
  // is for (apps/charges.ts).
  const rows = await ex.execute(sql`
    SELECT be.sandbox_id,
           s.name AS sandbox_name,
           s.gpu_model,
           rv.label AS runner_label,
           rv.repo AS runner_repo,
           COALESCE(SUM(CASE WHEN be.size_class = 'cpu' THEN be.quantity END), 0) AS cpu_seconds,
           COALESCE(SUM(CASE WHEN be.size_class = 'requests' THEN be.quantity END), 0) AS requests,
           COALESCE(SUM(be.gpu_secs), 0) AS gpu_seconds,
           COALESCE(SUM(CASE WHEN be.size_class = 'gpu' THEN ${usageMicros('be')} END), 0) AS gpu_micros,
           COALESCE(SUM(CASE WHEN be.size_class = 'ram_mb'  THEN be.quantity * 10
                             WHEN be.size_class = 'ram_gib' THEN be.quantity * 1024 END), 0) AS ram_mb_seconds,
           COALESCE(SUM(CASE WHEN be.event_type = 'sandbox.uptime' AND be.size_class = 'storage' THEN be.quantity / 3600.0 END), 0) AS disk_gib_hours,
           COALESCE(SUM(CASE WHEN be.event_type = 'sandbox.residential_proxy' THEN be.quantity END), 0) AS residential_bytes,
           COALESCE(SUM(${usageMicros('be')}), 0)                                         AS micros
      FROM ${usageWindow(since)} be
      LEFT JOIN ${sandboxes} s ON be.sandbox_id = s.id
      LEFT JOIN runner_vms rv ON rv.sandbox_id = be.sandbox_id AND rv.org_id = be.org_id
     WHERE be.org_id = ${orgId}
       AND be.sandbox_id IS NOT NULL
       AND be.event_type IN ${PER_SANDBOX_EVENT_TYPES}
     GROUP BY be.sandbox_id, s.name, s.gpu_model, rv.label, rv.repo
     ORDER BY micros DESC
     LIMIT ${lim + 1}
  `);
  const [runners] = await ex.execute(sql`
    SELECT count(DISTINCT be.sandbox_id)::int AS sandboxes, COALESCE(SUM(${usageMicros('be')}), 0) AS micros
      FROM ${usageWindow(since)} be
      JOIN runner_vms rv ON rv.sandbox_id = be.sandbox_id AND rv.org_id = be.org_id
     WHERE be.org_id = ${orgId}
       AND be.event_type IN ('sandbox.uptime', 'sandbox.requests')
  `) as any[];
  const truncated = (rows as any[]).length > lim;
  const shown = (rows as any[]).slice(0, lim);
  const byApp = await appsOfSandboxes(orgId, shown.map((r) => r.sandbox_id), ex);
  return {
    since: since.toISOString(),
    truncated,
    runners: { sandboxes: Number(runners?.sandboxes ?? 0), cost_usd: +(Number(runners?.micros ?? 0) / 1_000_000).toFixed(6) },
    by_sandbox: shown.map((r) => ({
      sandbox_id: r.sandbox_id,
      sandbox_name: r.sandbox_name ?? null,
      runner: r.runner_label ? { label: r.runner_label, repo: r.runner_repo } : null,
      app: byApp.get(r.sandbox_id) ?? null,
      cpu_seconds: Number(r.cpu_seconds),
      requests: Number(r.requests ?? 0),
      gpu_seconds: Math.round(Number(r.gpu_seconds)),
      gpu_hours: +(Number(r.gpu_seconds) / 3600).toFixed(4),
      // The model it was last placed on, by the name a create asks for it with.
      // One that ran on several has the hours of all of them under this one.
      gpu_model: r.gpu_model ? gpuTypeOf(r.gpu_model) : null,
      gpu_cost_usd: +(Number(r.gpu_micros) / 1_000_000).toFixed(6), // part of cost_usd
      cpu_hours: +(Number(r.cpu_seconds) / 3600).toFixed(4),
      ram_gb_hours: +(Number(r.ram_mb_seconds) / 1024 / 3600).toFixed(4),
      disk_gb_hours: +Number(r.disk_gib_hours ?? 0).toFixed(4),
      residential_bytes: Number(r.residential_bytes ?? 0),
      cost_usd: +(Number(r.micros) / 1_000_000).toFixed(6),
    })),
  };
}

// Time-bucketed usage series for charting "usage over time". Same billing_events
// rows the sampler already writes, grouped by a date_trunc bucket. `bucket` is
// whitelisted to 'hour' | 'day' — NEVER interpolate raw user input into
// date_trunc. Returns one point per non-empty bucket (ascending); the client
// zero-fills gaps so idle hours/days still render on the chart.
// gpu_seconds has the GPU time that had no price too. It is null for a bucket
// with a rollup hour built before the rollup kept it, which is not read raw.
export async function getOrgUsageSeries(orgId: string, sinceMs: number | undefined, bucket: 'hour' | 'day', ex: { execute: (q: any) => Promise<any> } = db): Promise<any> {
  const b: 'hour' | 'day' = bucket === 'hour' ? 'hour' : 'day';
  const defaultWindowMs = b === 'hour' ? 24 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000;
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - defaultWindowMs);
  // Bucket in UTC explicitly. date_trunc(.., ts) would honour the DB session
  // timezone (prod runs Asia/Kolkata) and emit non-UTC day boundaries the
  // UTC-aligned client gap-fill can't match — so truncate `ts AT TIME ZONE
  // 'UTC'` and hand back a clean ...T..:00:00Z string, bucket-tz-agnostic.
  // Whole settled hours come from the hourly rollup, only the edges are read
  // raw: the same split getOrgUsageFromRollup uses for the totals. A raw read
  // of 30 days apportions every storage segment of every archived sandbox per
  // bucket, which on an org with hundreds of them ran long enough that the
  // chart sat on its loading state.
  const nowMs = Date.now();
  const sinceMs0 = since.getTime();
  const raw = (fromMs: number, toMs: number) => ex.execute(sql`
    SELECT to_char(date_trunc(${b}, ts AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket,
           COALESCE(SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu' THEN quantity END), 0) AS cpu_seconds,
           -- ram_gib rows store GiB-seconds directly; legacy ram_mb rows store
           -- MB-seconds ÷10, so ×10÷1024 recovers GiB-seconds. Keep both.
           COALESCE(SUM(CASE WHEN size_class = 'ram_gib' THEN quantity
                             WHEN size_class = 'ram_mb'  THEN quantity * 10 / 1024.0 END), 0) AS ram_gib_seconds,
           COALESCE(SUM(CASE WHEN event_type = 'sandbox.requests' THEN quantity END), 0) AS requests,
           COALESCE(SUM(gpu_secs), 0) AS gpu_seconds,
           -- cost: storage rows are GiB-seconds × per-GiB-HOUR price → /3600 → µ$.
           COALESCE(SUM(${usageMicros()}), 0) AS micros
      FROM ${usageSeries(fromMs, toMs, b)} usage_events
     WHERE org_id = ${orgId}
     GROUP BY 1`) as Promise<any[]>;
  const cov = await rollupCoverage(ex as any, 'usage').catch(() => null);
  const lo = cov ? Math.max(Math.ceil(sinceMs0 / HOUR_MS) * HOUR_MS, Math.ceil(cov.from / HOUR_MS) * HOUR_MS) : NaN;
  const hi = cov ? Math.min(Math.floor(cov.to / HOUR_MS) * HOUR_MS, Math.floor(nowMs / HOUR_MS) * HOUR_MS - USAGE_ROLLUP_SETTLE_MS) : NaN;
  let rows: any[];
  if (!cov || !(hi - lo >= USAGE_ROLLUP_MIN_SPAN_MS)) {
    rows = await raw(sinceMs0, nowMs);
  } else {
    const rolled = await ex.execute(sql`
      SELECT to_char(date_trunc(${b}, bucket AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket,
             COALESCE(SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu' THEN quantity END), 0) AS cpu_seconds,
             COALESCE(SUM(CASE WHEN size_class = 'ram_gib' THEN quantity
                               WHEN size_class = 'ram_mb'  THEN quantity * 10 / 1024.0 END), 0) AS ram_gib_seconds,
             COALESCE(SUM(CASE WHEN event_type = 'sandbox.requests' THEN quantity END), 0) AS requests,
             CASE WHEN count(*) = count(gpu_seconds) THEN SUM(gpu_seconds) END AS gpu_seconds,
             COALESCE(SUM(micros), 0) AS micros
        FROM admin_usage_hourly
       WHERE org_id = ${orgId} AND bucket >= ${new Date(lo).toISOString()}::timestamptz AND bucket < ${new Date(hi).toISOString()}::timestamptz
       GROUP BY 1`) as any[];
    // A day bucket can hold raw edge hours and rollup hours: sum them per bucket.
    const merged = new Map<string, any>();
    for (const r of [...(await raw(sinceMs0, lo)), ...rolled, ...(await raw(hi, nowMs))]) {
      const m = merged.get(r.bucket) ?? merged.set(r.bucket, { bucket: r.bucket, cpu_seconds: 0, ram_gib_seconds: 0, requests: 0, gpu_seconds: 0, micros: 0 }).get(r.bucket);
      m.cpu_seconds += Number(r.cpu_seconds ?? 0);
      m.ram_gib_seconds += Number(r.ram_gib_seconds ?? 0);
      m.requests += Number(r.requests ?? 0);
      m.gpu_seconds = m.gpu_seconds === null || r.gpu_seconds === null ? null : m.gpu_seconds + Number(r.gpu_seconds);
      m.micros += Number(r.micros ?? 0);
    }
    rows = [...merged.values()];
  }
  // Volume cost joins the cost line only; it has no cpu/ram/request shape.
  const vols = await volumeSeriesSpend(orgId, since.getTime(), b, ex);
  const points = (rows as any[]).map((r) => {
    const bucketIso = new Date(r.bucket).toISOString();
    const micros = Number(r.micros ?? 0) + (vols.get(bucketIso) ?? 0);
    vols.delete(bucketIso);
    return {
      bucket: bucketIso,
      cpu_seconds: Number(r.cpu_seconds ?? 0),
      ram_gib_seconds: +Number(r.ram_gib_seconds ?? 0).toFixed(2),
      requests: Number(r.requests ?? 0),
      gpu_seconds: r.gpu_seconds === null ? null : +Number(r.gpu_seconds).toFixed(2),
      gpu_hours: r.gpu_seconds === null ? null : +(Number(r.gpu_seconds) / 3600).toFixed(4),
      cost_usd: +(micros / 1_000_000).toFixed(6),
    };
  });
  for (const [bucketIso, micros] of vols) {
    points.push({ bucket: bucketIso, cpu_seconds: 0, ram_gib_seconds: 0, requests: 0, gpu_seconds: 0, gpu_hours: 0, cost_usd: +(micros / 1_000_000).toFixed(6) });
  }
  points.sort((x, y) => x.bucket.localeCompare(y.bucket));
  return { since: since.toISOString(), bucket: b, points };
}
