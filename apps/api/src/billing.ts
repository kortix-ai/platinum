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
import { billingEnforcedFor } from './billingGate';
import { evaluateSpendLimits } from './spendLimits';
import { evaluateUserSpendLimits } from './userSpendLimits';

// Per-unit prices (micro-dollars) are runtime config now — see src/config.ts
// REGISTRY pricing.* (defaults: cpu 10 µ$/cpu-s, ram 0.1 µ$/MB-s, storage 200
// µ$/GB-h). Read at emit time, so a price change applies to future usage only,
// never retroactively (already-written rows keep their unit_price_micros).

let started = false;

export function startBillingSampler(): void {
  if (started) return;
  started = true;
  console.log('[billing] uptime sampler starting (cycle=60s)');
  (async () => {
    while (true) {
      try { await sampleUptime(); } catch (e: any) { console.warn(`[billing] sample err: ${e.message}`); }
      try { await sampleHostSpend(); } catch (e: any) { console.warn(`[billing] host-spend err: ${e.message}`); }
      // Spend-limit sweep runs AFTER uptime sampling so it sees this cycle's
      // fresh usage rows when deciding whether an org has crossed its limit.
      try { await evaluateSpendLimits(); } catch (e: any) { console.warn(`[billing] spend-limit err: ${e.message}`); }
      try { await evaluateUserSpendLimits(); } catch (e: any) { console.warn(`[billing] user-spend-limit err: ${e.message}`); }
      await Bun.sleep(60_000);
    }
  })();
}

// Per-cycle host spend roll-up. Each ready host accumulates
// (elapsed_secs / 3600) * price_per_hour_cents into lifetime_cost_cents, where
// elapsed is the real time since the previous roll-up (not a hard-coded 1/60 of
// an hour, which drifted with the cycle's true period). The number surfaces in
// /v1/admin/spend so the admin panel can show "you've burned $X on cloud hosts
// since they were provisioned" without scraping AWS / Scaleway billing APIs.
// Hosts with price=0 (on-prem / unknown) are skipped silently.
//
// The watermark is process-local and deliberately so: this figure is
// admin-informational, never charged to a customer. First cycle after boot
// falls back to 60s, and the watermark only advances after the UPDATE lands, so
// a failed cycle is rolled into the next one (bounded by MAX_SAMPLE_SECS).
let lastHostSpendAt = 0;
async function sampleHostSpend(): Promise<void> {
  const now = Date.now();
  const secs = lastHostSpendAt === 0
    ? 60
    : Math.min(Math.max(Math.floor((now - lastHostSpendAt) / 1000), 0), MAX_SAMPLE_SECS);
  if (secs > 0) {
    await db.execute(sql`
      UPDATE hosts
         SET lifetime_cost_cents = lifetime_cost_cents + (price_per_hour_cents * ${secs} / 3600)
       WHERE price_per_hour_cents > 0
         AND state NOT IN ('lost', 'gone')
    `);
  }
  lastHostSpendAt = now;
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

// Called from POST /v1/sandboxes/:id (delete handler).
// Writes a final uptime fragment for whatever running time has elapsed since
// the last uptime sample. For an already-stopped sandbox, the end-time is
// stoppedAt (not now) — the stopped→delete window is NOT consumption. Without
// this bound, a box stopped for days then deleted was billed cpu+ram for every
// idle second at running rates.
export async function emitDelete(orgId: string, sandboxId: string, cpu: number, ramMb: number): Promise<void> {
  const last = await db.execute(sql`
    SELECT
      COALESCE(
        (SELECT MAX(ts) FROM ${billingEvents} WHERE sandbox_id = ${sandboxId} AND event_type IN ('sandbox.uptime', 'sandbox.create')),
        (SELECT created_at FROM ${sandboxes} WHERE id = ${sandboxId})
      ) AS last_ts,
      (SELECT created_by FROM ${sandboxes} WHERE id = ${sandboxId}) AS created_by,
      (SELECT state      FROM ${sandboxes} WHERE id = ${sandboxId}) AS state,
      (SELECT stopped_at FROM ${sandboxes} WHERE id = ${sandboxId}) AS stopped_at
  `);
  const row = (last as any[])[0];
  const lastTs = row?.last_ts;
  const createdBy = row?.created_by ?? null;
  const state = row?.state ?? null;
  const stoppedAt = row?.stopped_at ?? null;
  if (!lastTs) return;
  // Non-running states are terminal for compute — bill up to stoppedAt only.
  // Running deletes bill up to now (whatever time has elapsed since the last
  // sample IS legitimate uptime that just wasn't sampled yet). failed-start
  // rows never actually ran; treated as stopped for safety (stoppedAt may
  // still be null there, in which case no fragment is billed).
  const runningStates = new Set(['running', 'stopping', 'starting', 'provisioning', 'resuming']);
  const endMs = runningStates.has(state)
    ? Date.now()
    : (stoppedAt ? new Date(stoppedAt).getTime() : Date.now());
  const elapsedSec = Math.max(0, Math.floor((endMs - new Date(lastTs).getTime()) / 1000));
  if (elapsedSec === 0) return;
  await emitUptimeRow(orgId, sandboxId, createdBy, cpu, ramMb, elapsedSec);
}

async function emitUptimeRow(orgId: string, sandboxId: string, userId: string | null, cpu: number, ramMb: number, seconds: number): Promise<void> {
  const cpuQty = seconds * cpu;
  // quantity/unit_price_micros are bigint columns, so the price MUST be an
  // integer. Round like ramPrice below, emitStorageRow, and the periodic sampler
  // (buildSampleRows) all do. A fractional config price — e.g. a modeled target
  // rate accidentally written to pricing.cpu_second_micros — would otherwise make
  // Postgres reject the whole two-row batch ("invalid input syntax for type
  // bigint"), silently dropping BOTH the cpu and ram delete-flush fragments.
  const cpuPrice = Math.round(cfgNumber(K.CPU_PRICE));
  const ramQty = Math.round(seconds * ramMb / 1024);
  const ramPrice = Math.round(cfgNumber(K.RAM_PRICE));
  try {
    await db.insert(billingEvents).values([
      {
        id: `bill_${ulid()}`,
        orgId, sandboxId, userId: userId ?? null, eventType: 'sandbox.uptime',
        sizeClass: 'cpu',
        storageTier: null,
        quantity: cpuQty,
        unitPriceMicros: cpuPrice,
        ts: new Date(),
      },
      {
        id: `bill_${ulid()}`,
        orgId, sandboxId, userId: userId ?? null, eventType: 'sandbox.uptime',
        sizeClass: 'ram_gib',
        storageTier: null,
        // RAM billed in GiB-SECONDS with an integer µ$/GiB-second price. The old
        // 'ram_mb' rows used MB-seconds with a ×10 price scale whose integer
        // unit_price floored to 0 below 0.1 µ$/MB-s (= $0.369/GiB-hr) — too
        // expensive to undercut the market. GiB-seconds keeps full precision in
        // quantity and lets the price be a clean small integer (cost = gib_s ×
        // price µ$). Read-back handles both 'ram_mb' (×10) and 'ram_gib' (×1024).
        quantity: ramQty,
        unitPriceMicros: ramPrice,
        ts: new Date(),
      },
    ]);
  } catch (e: any) {
    // Insert failed → no billing_events row was written. Return WITHOUT debiting:
    // charging the balance for usage we could not record leaves the ledger drawn
    // down with no backing event row (the same invariant the periodic sampler
    // keeps — "never debit an org whose insert failed"). This is the delete-flush
    // path, so there is no next cycle to retry on; the fragment is simply lost.
    console.warn(`[billing] insert err: ${e.message}`);
    return;
  }
  // Draw the same µ$ down from the org's prepaid credit balance. Gated by
  // flags.billing_enforced so OFF == today's behavior exactly (events still
  // written above, balance untouched). Never let an accounting failure break
  // the sampler — catch + log like the inserts above.
  await debitCredits(orgId, cpuQty * cpuPrice + ramQty * ramPrice, { sandboxId });
}

// Shared credit-debit for a computed µ$ amount. No-op unless billing is
// enforced FOR THIS ORG — the same allowlist + internal-org scoping the spend
// gate and the reaper honor (billingEnforcedFor). Without the org-level check,
// a pilot rollout (allowlist=[org_x]) would silently drain the purchased
// balances of every OUT-of-scope org each sampler cycle, while their dashboard
// shows enforced=false and no banner. Scope lookups are cached for 60s so this
// stays one query per org per minute, not one per sandbox per cycle.
const scopeCache = new Map<string, { v: boolean; exp: number }>();
async function orgEnforced(orgId: string): Promise<boolean> {
  const hit = scopeCache.get(orgId);
  if (hit && hit.exp > Date.now()) return hit.v;
  const v = await billingEnforcedFor(orgId);
  scopeCache.set(orgId, { v, exp: Date.now() + 60_000 });
  return v;
}
// `meta` lands verbatim in credit_ledger.metadata. Per-sandbox emitters pass
// { sandboxId }; the grouped sampler debit passes { sampledSandboxes: n } since
// one debit now covers many sandboxes. Per-sandbox cost attribution is NOT lost:
// it lives in billing_events.sandbox_id / user_id, which is what the usage
// readers and the spend limits read (getLedger doesn't even select metadata).
async function debitCredits(orgId: string, micros: number, meta: Record<string, unknown>): Promise<void> {
  if (!cfgBool(K.BILLING_ENFORCED)) return;   // fast path, no query
  if (!(micros > 0)) return;
  try {
    if (!(await orgEnforced(orgId))) return;
    await useCredits({ orgId, amountMicros: Math.round(micros), description: 'sandbox usage', metadata: meta });
  } catch (e: any) {
    // Log the un-applied amount: the billing_events rows are already written, so
    // a human can replay this debit from the org id + micros in this line.
    console.warn(`[billing] credit debit err org=${orgId} micros=${Math.round(micros)}: ${e.message}`);
  }
}

// Storage uptime fragment. quantity is GiB-SECONDS; unit_price_micros is the
// per-GiB-HOUR price (STORAGE_PRICE). So quantity*unit_price = µ$ × 3600, and
// readers divide the storage class by 3600 — the SAME per-size_class read-time
// scaling the ram_mb (×10) / ram_gib (×1024) rows already use. Keeping the
// per-HOUR price as the integer unit avoids the 0.025-µ$/GiB-second floor-to-
// zero that bit the old ram_mb rows (storage at 90 µ$/GiB-h = 0.025 µ$/GiB-s).
export async function emitStorageRow(orgId: string, sandboxId: string, userId: string | null, diskGb: number, seconds: number): Promise<void> {
  if (diskGb <= 0 || seconds <= 0) return;
  const qty = seconds * diskGb;          // GiB-seconds
  const price = Math.round(cfgNumber(K.STORAGE_PRICE)); // µ$ per GiB-HOUR
  try {
    await db.insert(billingEvents).values({
      id: `bill_${ulid()}`,
      orgId, sandboxId, userId: userId ?? null,
      eventType: 'sandbox.uptime',
      sizeClass: 'storage',
      storageTier: 'local-nvme',
      quantity: qty,
      unitPriceMicros: price,
      ts: new Date(),
    });
  } catch (e: any) {
    console.warn(`[billing] storage insert err: ${e.message}`);
  }
  // µ$ = GiB-seconds × per-GiB-HOUR price ÷ 3600 (same scaling the readers use).
  await debitCredits(orgId, qty * price / 3600, { sandboxId });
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
  /** MAX(ts) of this sandbox's own billing rows, or null when it has none. */
  anchorMs: number | null;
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

  if (c.state === 'running') {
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
    const secs = computeSampleSecs({
      sampledAtMs, anchorMs: c.anchorMs, createdAtMs: c.createdAtMs,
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
export async function sampleUptime(): Promise<void> {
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
  let candidates = 0, written = 0, capped = 0, zeroSecs = 0, batches = 0;

  for (; batches < SAMPLE_MAX_BATCHES; batches++) {
    // The LATERAL is this sandbox's billing anchor. HARD CONSTRAINT for any
    // future billing_events retention purge (a rollup table, DATA-B2): it MUST
    // preserve the latest sandbox.uptime/sandbox.create row for every live
    // sandbox, or each one retro-bills up to MAX_SAMPLE_SECS on the next cycle.
    const found = await db.execute(sql`
      SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state,
             s.started_at, s.created_at,
             anchor.ts AS anchor_ts,
             now()     AS sampled_at
        FROM ${sandboxes} s
        LEFT JOIN LATERAL (
          SELECT MAX(be.ts) AS ts FROM ${billingEvents} be
           WHERE be.sandbox_id = s.id
             AND be.event_type IN ('sandbox.uptime', 'sandbox.create')
        ) anchor ON true
       WHERE s.state ${billStorage ? sql`IN ('running', 'stopped')` : sql`= 'running'`}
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
    for (const r of found) {
      const built = buildSampleRows({
        id: r.id,
        orgId: r.org_id,
        userId: r.created_by ?? null,
        state: r.state,
        cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb,
        anchorMs: r.anchor_ts ? new Date(r.anchor_ts).getTime() : null,
        createdAtMs: new Date(r.created_at).getTime(),
        startedAtMs: r.started_at ? new Date(r.started_at).getTime() : null,
      }, { sampledAtMs: new Date(r.sampled_at).getTime(), prices, billStorage });
      if (built.capped) capped++;
      if (built.rows.length === 0) { zeroSecs++; continue; }
      pending.push(...built.rows);
      const agg = batchOwed.get(r.org_id) ?? { micros: 0, boxes: 0 };
      agg.boxes++;
      for (const row of built.rows) agg.micros += row.micros;
      batchOwed.set(r.org_id, agg);
    }

    if (pending.length > 0) {
      try {
        const sampledAt = new Date(found[0].sampled_at);
        await db.insert(billingEvents).values(pending.map((r) => ({
          id: `bill_${ulid()}`,
          orgId: r.orgId,
          sandboxId: r.sandboxId,
          userId: r.userId,
          eventType: 'sandbox.uptime',
          sizeClass: r.sizeClass,
          storageTier: r.storageTier,
          quantity: r.quantity,
          unitPriceMicros: r.unitPriceMicros,
          ts: sampledAt,
        })));
      } catch (e: any) {
        // The anchor did not move, so these seconds are billed next cycle.
        // Never debit an org whose insert failed.
        console.warn(`[billing] sample insert err (batch of ${pending.length} rows dropped): ${e.message}`);
        continue;
      }
      written += pending.length;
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

  // Largest org first: a crash part-way through this loop then leaves the least
  // money un-debited. The debit is still a separate transaction from the insert
  // above, so a crash between them loses this cycle's debits (the events survive
  // and the un-applied micros are logged per org by debitCredits).
  let totalMicros = 0;
  for (const [, agg] of owed) totalMicros += agg.micros;
  for (const [orgId, agg] of [...owed.entries()].sort((a, b) => b[1].micros - a[1].micros)) {
    await debitCredits(orgId, agg.micros, { sampledSandboxes: agg.boxes });
  }

  // capped and zeroSecs are the silent-revenue-hole detectors: a climbing
  // zeroSecs means a fleet-wide started_at bump is eating whole intervals with
  // no error anywhere, and a climbing capped means samples are arriving late.
  console.log(`[billing] sample cycle: candidates=${candidates} rows=${written} orgs=${owed.size} ` +
              `micros=${Math.round(totalMicros)} capped=${capped} zeroSecs=${zeroSecs} ms=${Date.now() - t0}`);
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
export async function getOrgUsage(orgId: string, sinceMs?: number): Promise<any> {
  const since = sinceMs ? new Date(sinceMs) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // default 30d
  const rows = await db.execute(sql`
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
export async function getUserSpendMicros(orgId: string, userId: string, sinceMs: number): Promise<number> {
  const since = new Date(sinceMs);
  const rows = await db.execute(sql`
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
