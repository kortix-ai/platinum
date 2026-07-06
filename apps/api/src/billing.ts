// Billing — emits events on lifecycle transitions + periodic uptime sampling.
//
// Pricing model (v1, $0.000NN per unit-second; tunable):
//   - cpu-second:  $0.00001 per vCPU-second  ($0.036 / cpu-hour)
//   - ram-mb-sec:  $0.0000001 per MB-second  (~$0.36 / GB-hour)
//   - storage-gb-h: $0.0000002 per GB-hour   (~$0.000005 / hour for typical 1GB)
//
// Events written:
//   - sandbox.create   one event with size class and starting timestamp
//   - sandbox.uptime   one event per minute per running sandbox (quantity = 60s)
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

// Per-cycle host spend roll-up. Every 60 s, each ready host accumulates
// (60 / 3600) * price_per_hour_cents into lifetime_cost_cents. The number
// surfaces in /v1/admin/spend so the admin panel can show "you've burned
// $X on cloud hosts since they were provisioned" without scraping AWS / Scaleway
// billing APIs. Hosts with price=0 (on-prem / unknown) are skipped silently.
async function sampleHostSpend(): Promise<void> {
  await db.execute(sql`
    UPDATE hosts
       SET lifetime_cost_cents = lifetime_cost_cents + (price_per_hour_cents / 60)
     WHERE price_per_hour_cents > 0
       AND state NOT IN ('lost', 'gone')
  `);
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
// Writes a final uptime fragment for whatever time has elapsed since the last uptime sample.
export async function emitDelete(orgId: string, sandboxId: string, cpu: number, ramMb: number): Promise<void> {
  // Last uptime sample time = max(billing_events.ts for this sandbox, eventType=uptime) OR created_at.
  const last = await db.execute(sql`
    SELECT
      COALESCE(
        (SELECT MAX(ts) FROM ${billingEvents} WHERE sandbox_id = ${sandboxId} AND event_type IN ('sandbox.uptime', 'sandbox.create')),
        (SELECT created_at FROM ${sandboxes} WHERE id = ${sandboxId})
      ) AS last_ts,
      (SELECT created_by FROM ${sandboxes} WHERE id = ${sandboxId}) AS created_by
  `);
  const lastTs = (last as any[])[0]?.last_ts;
  const createdBy = (last as any[])[0]?.created_by ?? null;
  if (!lastTs) return;
  const elapsedSec = Math.max(0, Math.floor((Date.now() - new Date(lastTs).getTime()) / 1000));
  if (elapsedSec === 0) return;
  await emitUptimeRow(orgId, sandboxId, createdBy, cpu, ramMb, elapsedSec);
}

async function emitUptimeRow(orgId: string, sandboxId: string, userId: string | null, cpu: number, ramMb: number, seconds: number): Promise<void> {
  const cpuQty = seconds * cpu;
  const cpuPrice = cfgNumber(K.CPU_PRICE);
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
    console.warn(`[billing] insert err: ${e.message}`);
  }
  // Draw the same µ$ down from the org's prepaid credit balance. Gated by
  // flags.billing_enforced so OFF == today's behavior exactly (events still
  // written above, balance untouched). Never let an accounting failure break
  // the sampler — catch + log like the inserts above.
  await debitCredits(orgId, cpuQty * cpuPrice + ramQty * ramPrice, sandboxId);
}

// Shared credit-debit for a computed µ$ amount. No-op unless billing is enforced.
async function debitCredits(orgId: string, micros: number, sandboxId: string): Promise<void> {
  if (!cfgBool(K.BILLING_ENFORCED)) return;
  if (!(micros > 0)) return;
  try {
    await useCredits({ orgId, amountMicros: Math.round(micros), description: 'sandbox usage', metadata: { sandboxId } });
  } catch (e: any) {
    console.warn(`[billing] credit debit err: ${e.message}`);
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
  await debitCredits(orgId, qty * price / 3600, sandboxId);
}

async function sampleUptime(): Promise<void> {
  // cpu+ram are billed for RUNNING sandboxes only. Storage (disk_gb) is billed
  // only when flags.bill_storage is on, and then for STOPPED sandboxes too —
  // their rootfs.ext4 still occupies host NVMe (standby storage).
  // Flag OFF == prior behavior exactly: running sandboxes, cpu+ram only.
  const billStorage = cfgBool(K.BILL_STORAGE);
  const rows = await db.execute(sql`
    SELECT id, org_id, created_by, cpu, ram_mb, disk_gb, state FROM ${sandboxes}
     WHERE state ${billStorage ? sql`IN ('running', 'stopped')` : sql`= 'running'`}
       AND deleted_at IS NULL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
  `);
  for (const row of (rows as any[])) {
    if (row.state === 'running') await emitUptimeRow(row.org_id, row.id, row.created_by ?? null, row.cpu, row.ram_mb, 60).catch(() => {});
    if (billStorage) await emitStorageRow(row.org_id, row.id, row.created_by ?? null, Number(row.disk_gb ?? 0), 60).catch(() => {});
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
