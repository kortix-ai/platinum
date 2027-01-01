/** Durable, opt-in metering for Volumes and their snapshots.
 *
 * Lifecycle intervals preserve old sizes and deletions; configuration epochs
 * preserve historical prices and disabled time. Only daily receipts grow with
 * retention; a closed interval is reclaimed once it is fully settled.
 *
 * A v1 volume (driver 'vold') bills its UNIQUE STORED BYTES: the compressed
 * size of the distinct objects its retained commits reach, which only the daily
 * block sweep measures and writes (vol/service.ts recordSweep), so commits
 * never fragment an interval. The measured growth is billed back to when its
 * commits landed through closed catch-up intervals, one per UTC day and price
 * epoch; upload sizes are estimates and are never billed. Rows
 * of the retired engines bill nothing (migration 0112 ended their intervals).
 * The interval trigger (volume_billing_record) makes that choice; this module
 * only settles intervals into daily receipts and debits.
 *
 * The receipts are REGIONAL; the money is not. credit_ledger and
 * billing_usage_period_org are global tables (db/ownership.ts), which a regional
 * database holds as read-only copies, so the debit and the period accrual leave
 * the settlement as billing_settlement_outbox rows committed with the receipts
 * and are shipped home by billingSettlementShip, like every other meter's.
 */
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { lockBillingConfig, REGISTRY, configValidationError } from './config';
import { billingEnforcedFor } from './billingGate';
import { ledgerDedupReady } from './billingGuard';
import { recordSettlementRows, shipKeys, type SettlementRow } from './billingSettlementShip';
import { PT_REGION, PT_HOME_REGION } from './cpRegion';

type VolumeBillingKind = 'volume' | 'volume_snapshot' | 'scratch' | 'worker_storage' | 'browser_recording';
type Settings = Record<string, unknown>;
type Epoch = { id: string; effective_at: Date | string; settings: Settings };
type Interval = {
  id: string; org_id: string; resource_id: string; resource_kind: VolumeBillingKind;
  billable_bytes: string; started_at: Date | string; ended_at: Date | string | null;
  settled_through: Date | string;
  /** The member the volume is attributed to (volumes.created_by); NULL bills the org alone. */
  created_by?: string | null;
  /** The resource's name for the billing event (volumes.name, the worker's name). */
  resource_name?: string | null;
  /** The billing event being accumulated (migration 0165); event_from NULL = none. */
  event_from?: Date | string | null;
  event_to?: Date | string | null;
  event_byte_ms?: string;
  event_rate?: string | null;
  event_micros?: string | number;
  event_debited_micros?: string | number;
};

const ms = (v: Date | string) => new Date(v).getTime();
const DAY = 86_400_000;
const LOCK = 'volume-billing-config';
/** 1 GiB in bytes × 1 hour in ms. byte-ms ÷ this = GiB-hours, exactly. */
const GIB_HOUR_DIVISOR = '3865470566400000';
const value = (s: Settings, key: string, fallback: unknown): any => s[key] ?? fallback;

/** An epoch is only a price if every key in it still validates against the
 *  registry. A setting that no longer parses was never an authorized price. */
export function volumeBillingSettingsError(settings: Settings): string | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'volume billing settings must be an object';
  for (const [key, stored] of Object.entries(settings)) {
    const def = REGISTRY[key];
    if (!def) return `Unknown volume billing setting: ${key}`;
    const why = configValidationError(def, stored);
    if (why) return `${key}: ${why}`;
  }
  return null;
}

const enabled = (s: Settings) => value(s, 'flags.bill_volumes', false) === true
  && value(s, 'billing.write_mode', 'events') !== 'disabled';

const numeric = (s: Settings, key: string, fallback = 0) => {
  const n = Number(value(s, key, fallback));
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid volume billing setting: ${key}`);
  return n;
};

const RATE_KEY: Record<VolumeBillingKind, string> = {
  volume: 'billing.volume_gib_hour_micros',
  volume_snapshot: 'billing.volume_snapshot_gib_hour_micros',
  // A scratch disk's allocated bytes (sandbox_scratch_disks, migration 0159).
  scratch: 'pricing.scratch_gb_hour_micros',
  // A Worker folder's listed bytes (worker_storage_usage, migration 0165): the
  // object store bills Platinum for them like a volume's, so they bill at the
  // volume rate.
  worker_storage: 'billing.volume_gib_hour_micros',
  // A browser recording's sealed bytes in the region's bucket (browser_recordings, migration
  // 0229): object storage, billed like a Worker folder.
  browser_recording: 'billing.volume_gib_hour_micros',
};

/** A new storage charge recorded in every epoch and charged only in one that turned its flag on
 *  (shipped off): its hours settle at $0 until then and keep that price after. */
const CHARGE_FLAG: Partial<Record<VolumeBillingKind, string>> = {
  worker_storage: 'billing.worker_storage_charge_enabled',
  browser_recording: 'billing.browser_recording_charge_enabled',
};

/** The rate an epoch that never recorded a kind's key settles at. The volume
 *  prices are always projected rows (PROJECTED_POLICY), so a missing one means
 *  "not priced then" (0). The scratch price is an ordinary registry setting
 *  with a code default (PROPOSED, pending founder sign-off): without an
 *  operator row it settles at that default. */
function rateFallback(kind: VolumeBillingKind): number {
  if (kind !== 'scratch') return 0;
  const d = Number(REGISTRY[RATE_KEY.scratch]?.default ?? 0);
  return Number.isFinite(d) && d >= 0 ? d : 0;
}

type VolumeBillingSlice = { from: number; to: number; bytes: string; rate: number; day: string; epoch: number };

/** Pure planner. Splits one interval into per-epoch, per-UTC-day slices so a
 *  price change mid-day and a month boundary are both exact. Disabled epochs
 *  contribute nothing rather than billing at zero, which keeps "we were not
 *  charging then" distinguishable from "the rate happened to be 0". */
export function planVolumeBillingSlices(interval: Interval, epochs: Epoch[], endMs: number): VolumeBillingSlice[] {
  const out: VolumeBillingSlice[] = [];
  const base = Math.max(ms(interval.started_at), ms(interval.settled_through));
  for (let i = 0; i < epochs.length; i++) {
    const e = epochs[i]!;
    if (!enabled(e.settings)) continue;
    const invalid = volumeBillingSettingsError(e.settings);
    if (invalid) throw new Error(`Invalid volume billing epoch: ${invalid}`);
    let from = Math.max(base, ms(e.effective_at));
    const to = Math.min(endMs, epochs[i + 1] ? ms(epochs[i + 1]!.effective_at) : endMs);
    const bytes = interval.billable_bytes;
    if (BigInt(bytes) <= 0n) continue;
    // Worker storage and browser recordings are recorded in every epoch and charged only in one
    // that turned their CHARGE_FLAG on (a new charge, shipped off).
    const flag = CHARGE_FLAG[interval.resource_kind];
    const rate = flag && value(e.settings, flag, false) !== true
      ? 0 : numeric(e.settings, RATE_KEY[interval.resource_kind], rateFallback(interval.resource_kind));
    if (!Number.isSafeInteger(rate)) throw new Error('Volume price must be integer microdollars');
    while (from < to) {
      const stop = Math.min(to, (Math.floor(from / DAY) + 1) * DAY);
      out.push({ from, to: stop, bytes, rate, day: new Date(from).toISOString().slice(0, 10), epoch: i });
      from = stop;
    }
  }
  return out;
}

/** Enroll resources that predate opt-in. The source row lock serializes with
 *  the lifecycle trigger; enrollment begins NOW, never at a historical date, so
 *  turning the meter on can never produce a retroactive bill. */
async function enrollExisting(limit: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`);
    const epochs = await tx.execute(sql`SELECT settings FROM volume_billing_config_epochs ORDER BY id DESC LIMIT 1`) as any[];
    if (!epochs[0] || !enabled(epochs[0].settings)) return;
    const invalid = volumeBillingSettingsError(epochs[0].settings);
    if (invalid) throw new Error(`Invalid volume billing settings: ${invalid}`);
    // Only v1 volumes bill. The retired engines' rows (and their snapshots)
    // are unreachable through the API and bill nothing (migration 0112).
    const sources: [string, string][] = [
      ['volumes', "r.driver = 'vold' AND r.state NOT IN ('pending','deleted','failed') AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL"],
      // A scratch disk bills while its host holds it (migration 0159).
      ['sandbox_scratch_disks', "r.state = 'present'"],
      // A Worker folder bills while it holds anything (migration 0165).
      ['worker_storage_usage', 'r.gone_at IS NULL'],
      // A browser recording bills while it is not deleted (migration 0229).
      ['browser_recordings', 'r.deleted_at IS NULL'],
    ];
    for (const [source, filter] of sources) {
      const rows = await tx.execute(sql`
        SELECT to_jsonb(r) AS resource FROM ${sql.raw(source)} r
        WHERE ${sql.raw(filter)} AND NOT EXISTS (
          SELECT 1 FROM volume_billing_intervals i WHERE i.source_kind=${source} AND i.resource_id=r.id AND i.ended_at IS NULL
        ) ORDER BY r.id LIMIT ${limit} FOR UPDATE OF r SKIP LOCKED
      `) as any[];
      for (const row of rows) {
        await tx.execute(sql`SELECT volume_billing_record(${source},${JSON.stringify(row.resource)}::jsonb,false)`);
      }
    }
  });
}

/** debitedMicros: taken from wallets by this call, not merely charged on the receipts. */
type VolumeBillingSample = { intervals: number; usageMicros: number; debitedMicros: number; deferred: number };

/** Intervals settled per transaction. Each is held FOR UPDATE until its batch
 *  commits: at prod's ~6 intervals a second, under two seconds, where one
 *  transaction per pass held 200 for 30-50 s. */
const CHUNK = 10;
/** The key the volumes trigger takes shared while it records a close the meter
 *  holds the interval for (migration 0163). */
const CLOSE_LOCK = 'volume-billing-close';

/** Suitable for the leader billing loop. A pass settles up to `limit`
 *  intervals in short transactions of CHUNK, each claimed FOR UPDATE SKIP
 *  LOCKED, so the meter never waits on a commit or delete holding an interval
 *  and never holds one for longer than its own batch; a skipped interval is
 *  settled by the next pass. Concurrent or replayed invocations are fenced by
 *  the claim and one advisory transaction lock per batch. A receipt commits
 *  together with the outbox rows that pay for it, so it never outlives its
 *  debit: the pass ships them, in commit order, after its last batch, or the
 *  region's shipper loop does. At most one day per selected interval is
 *  settled per invocation. */
export async function sampleVolumeBilling(
  opts: { now?: Date; limit?: number } = {},
): Promise<VolumeBillingSample> {
  const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 200)));
  const result: VolumeBillingSample = { intervals: 0, usageMicros: 0, debitedMicros: 0, deferred: 0 };
  await enrollExisting(limit);
  const guardsReady = await ledgerDedupReady();
  const pass: Pass = { end: null, claimed: [], enforceCache: new Map(), keys: [] };
  try {
    while (pass.claimed.length < limit) {
      const claimed = await db.transaction((tx) => settleBatch(tx, pass, result, guardsReady, opts, Math.min(CHUNK, limit - pass.claimed.length)));
      if (!claimed) break;
    }
  } finally {
    // What actually left wallets in this call. A debit the shipper could not
    // land (a held wallet row, the home database away) is still owed in the
    // outbox and is not reported as debited until it ships. Batches that
    // committed before a failing one are shipped too.
    if (pass.keys.length) result.debitedMicros = (await shipKeys(pass.keys)).debitedMicros;
  }
  return result;
}

type Pass = {
  /** The settlement time, read once, under the locks, by the first batch. */
  end: number | null;
  /** Every interval a batch of this pass claimed: none is claimed twice. */
  claimed: string[];
  enforceCache: Map<string, boolean>;
  /** Outbox keys of the committed batches, in commit order. */
  keys: string[];
};

/** One short settlement transaction. Returns how many intervals it claimed. */
async function settleBatch(
  tx: any, pass: Pass, result: VolumeBillingSample, guardsReady: boolean,
  opts: { now?: Date }, take: number,
): Promise<number> {
  // Preserve lock ordering with admin changes to billing.write_mode.
  const billing = await lockBillingConfig(tx, 'shared');
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`);
  const epochs = await tx.execute(sql`SELECT id::text,effective_at,settings FROM volume_billing_config_epochs ORDER BY effective_at,id`) as unknown as Epoch[];
  if (billing?.mode === 'disabled' || !epochs.length || !enabled(epochs[epochs.length - 1]!.settings)) return 0;
  if (pass.end === null) {
    const [{ at }] = await tx.execute(sql`SELECT date_trunc('milliseconds',clock_timestamp()) AS at`) as any[];
    pass.end = opts.now ? opts.now.getTime() : ms(at);
  }
  const end = pass.end;
  if (!Number.isFinite(end)) throw new Error('Invalid volume settlement time');
  const currentSettings = epochs[epochs.length - 1]!.settings;
  const invalid = volumeBillingSettingsError(currentSettings);
  if (invalid) throw new Error(`Invalid volume billing settings: ${invalid}`);
  // A malformed historical override was never an authorized price. Forgive
  // that epoch rather than reprice it after an operator repairs the setting.
  for (let i = 0; i < epochs.length - 1; i++) {
    if (volumeBillingSettingsError(epochs[i]!.settings)) epochs[i] = { ...epochs[i]!, settings: { 'flags.bill_volumes': false } };
  }
  const claimed = await tx.execute(sql`
    SELECT i.id::text,i.org_id,i.resource_id,i.resource_kind,i.billable_bytes::text,i.started_at,i.ended_at,i.settled_through,
           i.event_from,i.event_to,i.event_byte_ms::text,i.event_rate::text,i.event_micros::text,i.event_debited_micros::text,
           COALESCE((SELECT v.created_by FROM volumes v WHERE i.source_kind = 'volumes' AND v.id = i.resource_id),
                    (SELECT d.created_by FROM sandbox_scratch_disks d WHERE i.source_kind = 'sandbox_scratch_disks' AND d.id = i.resource_id)) AS created_by,
           COALESCE((SELECT v.name FROM volumes v WHERE i.source_kind = 'volumes' AND v.id = i.resource_id),
                    (SELECT w.worker FROM worker_storage_usage w WHERE i.source_kind = 'worker_storage_usage' AND w.id = i.resource_id),
                    (SELECT r.browser_id FROM browser_recordings r WHERE i.source_kind = 'browser_recordings' AND r.id = i.resource_id)) AS resource_name
    FROM volume_billing_intervals i WHERE i.settled_through < ${new Date(end).toISOString()}::timestamptz
      AND NOT (i.id = ANY(${`{${pass.claimed.join(',')}}`}::bigint[]))
    ORDER BY i.last_attempt_at,i.settled_through,i.id LIMIT ${take} FOR UPDATE OF i SKIP LOCKED
  `) as unknown as Interval[];
  if (!claimed.length) return 0;
  pass.claimed.push(...claimed.map((r) => r.id));
  // A close the volumes trigger is still recording (it found the interval held,
  // migration 0163) is not visible yet: leave that interval for the next pass
  // rather than settle past it. The try lock is released at once, so the
  // trigger never waits on this batch.
  const clear = await tx.execute(sql`
    SELECT id::text FROM unnest(${`{${claimed.map((r) => r.id).join(',')}}`}::bigint[]) AS id
     WHERE CASE WHEN pg_try_advisory_lock(hashtext(${CLOSE_LOCK}),(id % 2147483647)::int)
                THEN pg_advisory_unlock(hashtext(${CLOSE_LOCK}),(id % 2147483647)::int) ELSE false END
  `) as Array<{ id: string }>;
  const ready = new Set(clear.map((r) => r.id));
  const rows = claimed.filter((r) => ready.has(r.id));
  // A close recorded while an earlier batch held the interval ends it now.
  if (rows.length) {
    const closes = await tx.execute(sql`
      WITH c AS (DELETE FROM volume_billing_interval_closes WHERE interval_id = ANY(${`{${rows.map((r) => r.id).join(',')}}`}::bigint[])
                 RETURNING interval_id, ended_at)
      UPDATE volume_billing_intervals i SET ended_at=greatest(c.ended_at,i.started_at)
        FROM c WHERE i.id=c.interval_id AND i.ended_at IS NULL
      RETURNING i.id::text, i.ended_at
    `) as Array<{ id: string; ended_at: Date | string }>;
    const ended = new Map(closes.map((c) => [c.id, c.ended_at]));
    for (const r of rows) if (ended.has(r.id)) r.ended_at = ended.get(r.id)!;
  }
  const amounts = new Map<string, { org: string; period: string; accrued: number; debit: number }>();
  // The same accruals split by the member each volume is attributed to, for
  // that member's period total (per-member caps). The org wallet still pays.
  const userAmounts = new Map<string, { org: string; period: string; user: string; accrued: number }>();
  const owed: SettlementRow[] = [];
  const enforceCache = pass.enforceCache;
  const batch = ulid();
  for (const row of rows) {
    // Skip disabled epochs in one step; a year with the meter off is not a
    // year of one-day catch-up ticks. Earlier enabled usage still settles first.
    const firstEnabled = epochs.findIndex((e, i) => enabled(e.settings) && (!epochs[i + 1] || ms(epochs[i + 1]!.effective_at) > ms(row.settled_through)));
    const cursor = firstEnabled < 0 ? end : Math.max(ms(row.settled_through), ms(epochs[firstEnabled]!.effective_at));
    const through = Math.min(end, row.ended_at ? ms(row.ended_at) : end, cursor + DAY);
    const slices = planVolumeBillingSlices(row, epochs, through);
    const currentAllow = value(currentSettings, 'billing.enforce_org_allowlist', []);
    const currentScope = value(currentSettings, 'flags.billing_enforced', false) === true
      && (!Array.isArray(currentAllow) || !currentAllow.length || currentAllow.includes(row.org_id));
    let mustDefer = false;
    for (const slice of slices) {
      const settings = epochs[slice.epoch]!.settings;
      const enforcementKey = `${row.org_id}:${epochs[slice.epoch]!.id}`;
      let historicalEnforce = enforceCache.get(enforcementKey);
      if (historicalEnforce === undefined) {
        const allow = value(settings, 'billing.enforce_org_allowlist', []);
        // 'throw': a failed lookup rolls this sweep back and the next tick
        // retries it. Fail-open would settle the slice as never debited.
        historicalEnforce = await billingEnforcedFor(row.org_id, tx, {
          enforced: value(settings, 'flags.billing_enforced', false) === true,
          allowlist: Array.isArray(allow) ? allow : null,
        }, 'throw');
        enforceCache.set(enforcementKey, historicalEnforce);
      }
      if (historicalEnforce && !currentScope && slice.rate > 0) mustDefer = true;
    }
    // A current kill switch pauses collection; it does not forgive intervals
    // already owed. Attempt time is tracked separately so a paused cohort
    // cannot starve other orgs at the head of the queue.
    await tx.execute(sql`UPDATE volume_billing_intervals SET last_attempt_at=clock_timestamp() WHERE id=${row.id}::bigint`);
    if (mustDefer) { result.deferred++; continue; }
    const acc = openEvent(row);
    for (const slice of slices) {
      // A gap (a disabled epoch), a new rate or a new UTC day starts a new event.
      if (acc.from !== null && (acc.to !== slice.from || acc.rate !== slice.rate || utcDayOf(acc.from) !== slice.day)) {
        await flushEvent(tx, row, acc);
      }
      if (acc.from === null) { acc.from = slice.from; acc.rate = slice.rate; }
      const enforce = enforceCache.get(`${row.org_id}:${epochs[slice.epoch]!.id}`) === true;
      const byteMs = (BigInt(slice.bytes) * BigInt(slice.to - slice.from)).toString();
      const [delta] = await tx.execute(sql`
        WITH old AS MATERIALIZED (
          SELECT amount_micros,debited_micros FROM volume_billing_usage
          WHERE org_id=${row.org_id} AND resource_kind=${row.resource_kind} AND resource_id=${row.resource_id} AND usage_day=${slice.day}
        ), increment AS (
          SELECT ${byteMs}::numeric / ${sql.raw(GIB_HOUR_DIVISOR)}::numeric AS hours,
                 ${byteMs}::numeric * ${slice.rate}::numeric AS numerator,
                 ${byteMs}::numeric * ${slice.rate}::numeric / ${sql.raw(GIB_HOUR_DIVISOR)}::numeric AS cost
        ), receipt AS (
          INSERT INTO volume_billing_usage(org_id,resource_kind,resource_id,usage_day,gib_hours,cost_numerator,chargeable_numerator,exact_micros,chargeable_micros,amount_micros,debited_micros,uniform,last_bytes,last_rate,started_at,settled_through)
          SELECT ${row.org_id},${row.resource_kind},${row.resource_id},${slice.day},hours,numerator,CASE WHEN ${enforce} THEN numerator ELSE 0 END,cost,
                 CASE WHEN ${enforce} THEN cost ELSE 0 END,div(numerator,${sql.raw(GIB_HOUR_DIVISOR)}::numeric),CASE WHEN ${enforce} THEN div(numerator,${sql.raw(GIB_HOUR_DIVISOR)}::numeric) ELSE 0 END,true,${slice.bytes}::bigint,${slice.rate}::numeric,
                 ${new Date(slice.from).toISOString()}::timestamptz,${new Date(slice.to).toISOString()}::timestamptz FROM increment
          ON CONFLICT(org_id,resource_kind,resource_id,usage_day) DO UPDATE SET
            gib_hours=volume_billing_usage.gib_hours+excluded.gib_hours,
            cost_numerator=volume_billing_usage.cost_numerator+excluded.cost_numerator,
            chargeable_numerator=volume_billing_usage.chargeable_numerator+excluded.chargeable_numerator,
            exact_micros=(volume_billing_usage.cost_numerator+excluded.cost_numerator)/${sql.raw(GIB_HOUR_DIVISOR)}::numeric,
            chargeable_micros=(volume_billing_usage.chargeable_numerator+excluded.chargeable_numerator)/${sql.raw(GIB_HOUR_DIVISOR)}::numeric,
            amount_micros=div(volume_billing_usage.cost_numerator+excluded.cost_numerator,${sql.raw(GIB_HOUR_DIVISOR)}::numeric),
            debited_micros=div(volume_billing_usage.chargeable_numerator+excluded.chargeable_numerator,${sql.raw(GIB_HOUR_DIVISOR)}::numeric),
            uniform=volume_billing_usage.uniform
              AND volume_billing_usage.settled_through=excluded.started_at
              AND volume_billing_usage.last_bytes=excluded.last_bytes
              AND volume_billing_usage.last_rate=excluded.last_rate,
            last_bytes=excluded.last_bytes,last_rate=excluded.last_rate,
            started_at=least(volume_billing_usage.started_at,excluded.started_at),
            settled_through=greatest(volume_billing_usage.settled_through,excluded.settled_through)
          RETURNING amount_micros,debited_micros
        ) SELECT receipt.amount_micros-coalesce(old.amount_micros,0) AS accrued,
                 receipt.debited_micros-coalesce(old.debited_micros,0) AS debit
          FROM receipt LEFT JOIN old ON true
      `) as any[];
      const key = `${row.org_id}:${slice.day.slice(0, 7)}`;
      const amount = amounts.get(key) ?? { org: row.org_id, period: `${slice.day.slice(0, 7)}-01T00:00:00.000Z`, accrued: 0, debit: 0 };
      amount.accrued += Number(delta.accrued); amount.debit += Number(delta.debit);
      if (!Number.isSafeInteger(amount.accrued) || !Number.isSafeInteger(amount.debit)) throw new Error('Volume charge exceeds safe integer range');
      amounts.set(key, amount);
      if (row.created_by) {
        const ukey = `${key}:${row.created_by}`;
        const u = userAmounts.get(ukey) ?? { org: row.org_id, period: amount.period, user: row.created_by, accrued: 0 };
        u.accrued += Number(delta.accrued);
        userAmounts.set(ukey, u);
      }
      acc.to = slice.to;
      acc.byteMs += BigInt(byteMs);
      acc.micros += Number(delta.accrued);
      acc.debited += Number(delta.debit);
      if (slice.to % DAY === 0 || (row.ended_at && slice.to >= ms(row.ended_at))) await flushEvent(tx, row, acc);
    }
    const finished = !!row.ended_at && through >= ms(row.ended_at);
    // An event whose day ended while nothing was billed (a disabled epoch) is
    // complete too; so is every event of an interval that is done.
    if (acc.from !== null && (finished || through >= (Math.floor(acc.from / DAY) + 1) * DAY)) await flushEvent(tx, row, acc);
    await tx.execute(sql`UPDATE volume_billing_intervals SET settled_through=${new Date(through).toISOString()}::timestamptz,
      event_from=${acc.from === null ? null : new Date(acc.from).toISOString()}::timestamptz,
      event_to=${acc.to === null ? null : new Date(acc.to).toISOString()}::timestamptz,
      event_byte_ms=${acc.byteMs.toString()}::numeric, event_rate=${acc.rate === null ? null : String(acc.rate)}::numeric,
      event_micros=${acc.micros}, event_debited_micros=${acc.debited}
      WHERE id=${row.id}::bigint`);
    if (finished) {
      await tx.execute(sql`DELETE FROM volume_billing_intervals WHERE id=${row.id}::bigint`);
    }
    result.intervals++;
  }
  for (const amount of [...amounts.values()].sort((a, b) => a.org.localeCompare(b.org) || a.period.localeCompare(b.period))) {
    if (amount.debit > 0 && !guardsReady) throw new Error('Volume debit deferred: credit ledger uniqueness guard unavailable');
    // The debit key is the ledger idempotency key the in-place debit used.
    // The region is stamped so each region's reconcile matches its own
    // receipts (billingReconcile.ts).
    const key = `volume-storage:${batch}:${amount.org}:${amount.period}`;
    // Accrual first: shipKeys stops at the first failure, so a debit never
    // lands without the accrual it pays for. settles: 0 keeps settle_count
    // the sandbox meters' own.
    owed.push({ key: `${key}#org`, kind: 'volume', target: 'org', orgId: amount.org,
      periodStart: amount.period, micros: amount.accrued, settles: 0 });
    for (const u of userAmounts.values()) {
      if (u.org !== amount.org || u.period !== amount.period) continue;
      owed.push({ key: `${key}#user:${u.user}`, kind: 'volume', target: 'user', orgId: u.org, userId: u.user,
        periodStart: u.period, micros: u.accrued, settles: 0 });
    }
    owed.push({ key, kind: 'volume', target: 'debit', orgId: amount.org, periodStart: amount.period,
      micros: amount.debit, metadata: { meter: 'volume_storage', period: amount.period, region: PT_REGION || PT_HOME_REGION } });
    result.usageMicros += amount.accrued;
  }
  pass.keys.push(...await recordSettlementRows(tx, owed));
  return claimed.length;
}

// ── billing events (GET /v1/billing/events) ──────────────────────────────
//
// The meter settles every interval each pass (every 60 s), so one event per
// slice would put 1,440 rows a day per volume into the feed. An interval
// instead accumulates its settled slices (the event_* columns, migration 0165)
// and writes ONE immutable volume_billing_events row when the event is
// complete: at a UTC day boundary, at a rate change or a gap, and at the
// interval's end (a resize, a delete). The row commits in the transaction that
// settles its last slice, beside the receipts and the outbox rows that pay for
// it, so the feed and the money never disagree: the events of a closed
// resource-day add up to its receipt exactly (each slice carries the receipt's
// own floor delta).

type OpenEvent = { from: number | null; to: number | null; byteMs: bigint; rate: number | null; micros: number; debited: number };

const utcDayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

function openEvent(row: Interval): OpenEvent {
  if (!row.event_from) return { from: null, to: null, byteMs: 0n, rate: null, micros: 0, debited: 0 };
  return {
    from: ms(row.event_from), to: row.event_to ? ms(row.event_to) : ms(row.event_from),
    byteMs: BigInt(String(row.event_byte_ms ?? '0').split('.')[0]!),
    rate: row.event_rate == null ? null : Number(row.event_rate),
    micros: Number(row.event_micros ?? 0), debited: Number(row.event_debited_micros ?? 0),
  };
}

/** Write the accumulated event (when it billed any byte-time) and clear it. The
 *  id derives from the interval and the event's start, so it is stable. */
async function flushEvent(tx: any, row: Interval, acc: OpenEvent): Promise<void> {
  if (acc.from !== null && acc.to !== null && acc.byteMs > 0n) {
    await tx.execute(sql`
      INSERT INTO volume_billing_events (id, org_id, resource_kind, resource_id, resource_name, region, billable_bytes,
                                         started_at, ended_at, gib_hours, unit_price_micros, amount_micros, debited_micros, ts)
      VALUES (${`vbe_${row.id}_${acc.from}`}, ${row.org_id}, ${row.resource_kind}, ${row.resource_id}, ${row.resource_name ?? null},
              ${PT_REGION || PT_HOME_REGION || null}, ${row.billable_bytes}::bigint,
              ${new Date(acc.from).toISOString()}::timestamptz, ${new Date(acc.to).toISOString()}::timestamptz,
              ${acc.byteMs.toString()}::numeric / ${sql.raw(GIB_HOUR_DIVISOR)}::numeric, ${String(acc.rate ?? 0)}::numeric,
              ${acc.micros}, ${acc.debited}, clock_timestamp())
      ON CONFLICT (id) DO NOTHING`);
  }
  acc.from = null; acc.to = null; acc.byteMs = 0n; acc.rate = null; acc.micros = 0; acc.debited = 0;
}
