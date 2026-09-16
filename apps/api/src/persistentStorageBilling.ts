/** Durable, opt-in storage accounting. Lifecycle intervals preserve old sizes and
 * deletions; configuration epochs preserve historical prices and disabled time.
 * Only daily receipts grow with retention; closed transition rows are reclaimed.
 */
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { lockBillingConfig, REGISTRY, configValidationError } from './config';
import { billingEnforcedFor } from './billingGate';
import { ledgerDedupReady } from './billingGuard';
import { useCredits } from './credits';

export type StorageKind = 'local_volume' | 'shared_volume' | 'snapshot_retention' | 'backup_retention';
type Settings = Record<string, unknown>;
type Epoch = { id: string; effective_at: Date | string; settings: Settings };
type Interval = {
  id: string; org_id: string; resource_id: string; resource_kind: StorageKind;
  capacity_bytes: string; used_bytes: string | null; measured_at: Date | string | null;
  measured_until: Date | string | null; retained_at: Date | string | null; started_at: Date | string; ended_at: Date | string | null;
  settled_through: Date | string;
};
const ms = (v: Date | string) => new Date(v).getTime();
const DAY = 86_400_000;
const LOCK = 'persistent-storage-config';
const value = (s: Settings, key: string, fallback: unknown): any => s[key] ?? fallback;
export function storageSettingsError(settings: Settings): string | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'storage settings must be an object';
  for (const [key, stored] of Object.entries(settings)) {
    const def = REGISTRY[key];
    if (!def) return `Unknown storage billing setting: ${key}`;
    const why = configValidationError(def, stored);
    if (why) return `${key}: ${why}`;
  }
  return null;
}
const enabled = (s: Settings) => value(s, 'flags.bill_persistent_storage', false) === true
  && value(s, 'billing.write_mode', 'events') !== 'disabled';
const numeric = (s: Settings, key: string, fallback = 0) => {
  const n = Number(value(s, key, fallback));
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid persistent storage setting: ${key}`);
  return n;
};

export type StorageSlice = { from: number; to: number; bytes: string; rate: number; day: string; epoch: number };
/** Pure planner: newer measurements never size old intervals; stale observation
 * time is forgiven. Day boundaries keep monthly attribution exact. */
export function planStorageSlices(interval: Interval, epochs: Epoch[], endMs: number): StorageSlice[] {
  const out: StorageSlice[] = [];
  const base = Math.max(ms(interval.started_at), ms(interval.settled_through));
  for (let i = 0; i < epochs.length; i++) {
    const e = epochs[i];
    if (!enabled(e.settings)) continue;
    const invalid = storageSettingsError(e.settings);
    if (invalid) throw new Error(`Invalid storage billing epoch: ${invalid}`);
    let from = Math.max(base, ms(e.effective_at));
    let to = Math.min(endMs, epochs[i + 1] ? ms(epochs[i + 1].effective_at) : endMs);
    let bytes = interval.capacity_bytes;
    const retention = interval.resource_kind === 'snapshot_retention' || interval.resource_kind === 'backup_retention';
    if (retention) {
      if (!interval.retained_at) continue;
      from = Math.max(from, Math.ceil(ms(interval.retained_at) + numeric(e.settings, 'billing.snapshot_retention_grace_hours', 24) * 3_600_000));
    }
    if (interval.resource_kind === 'shared_volume' && value(e.settings, 'billing.shared_volume_basis', 'used') === 'used') {
      if (interval.used_bytes == null || interval.measured_at == null) continue;
      bytes = interval.used_bytes;
      from = Math.max(from, ms(interval.measured_at));
      if (interval.measured_until != null) to = Math.min(to, ms(interval.measured_until));
    }
    if (BigInt(bytes) <= 0n) continue;
    const rateKey = retention ? 'snapshot_retention' : interval.resource_kind;
    const rate = numeric(e.settings, `billing.${rateKey}_gib_hour_micros`);
    if (!Number.isSafeInteger(rate)) throw new Error('Storage price must be integer microdollars');
    while (from < to) {
      const stop = Math.min(to, (Math.floor(from / DAY) + 1) * DAY);
      out.push({ from, to: stop, bytes, rate, day: new Date(from).toISOString().slice(0, 10), epoch: i });
      from = stop;
    }
  }
  return out;
}

/** Enroll resources that predate opt-in. Source locks serialize with lifecycle
 * triggers; initial enrollment begins now, never at a historical creation date. */
async function enrollExisting(limit: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`);
    const epochs = await tx.execute(sql`SELECT settings FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1`) as any[];
    if (!epochs[0] || !enabled(epochs[0].settings)) return;
    const invalid = storageSettingsError(epochs[0].settings);
    if (invalid) throw new Error(`Invalid storage billing settings: ${invalid}`);
    const sources = [
      ['volumes', "r.state NOT IN ('pending','deleted','failed') AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL"],
      ['volume_snapshots', "r.state='ready' AND r.deleted_at IS NULL"],
      ['snapshots', 'r.billing_retained=true AND EXISTS (SELECT 1 FROM sandboxes s WHERE s.id=r.sandbox_id AND s.deleted_at IS NULL)'],
      ['retained_sandbox_backups', "r.state='ready' AND r.deleted_at IS NULL"],
    ];
    for (const [source, filter] of sources) {
      const rows = await tx.execute(sql`
        SELECT to_jsonb(r) AS resource FROM ${sql.raw(source!)} r
        WHERE ${sql.raw(filter!)} AND NOT EXISTS (
          SELECT 1 FROM persistent_storage_intervals i WHERE i.source_kind=${source} AND i.resource_id=r.id AND i.ended_at IS NULL
        ) ORDER BY r.id LIMIT ${limit} FOR UPDATE OF r SKIP LOCKED
      `) as any[];
      for (const row of rows) {
        await tx.execute(sql`SELECT persistent_storage_record(${source},${JSON.stringify(row.resource)}::jsonb,false)`);
      }
    }
  });
}

export type PersistentStorageSample = { intervals: number; usageMicros: number; debitedMicros: number; deferred: number };
/** Suitable for the leader billing loop. Concurrent/replayed invocations are
 * fenced by one advisory transaction lock; a failed debit rolls everything back.
 * At most one day per selected interval is settled per invocation. */
export async function samplePersistentStorageBilling(
  opts: { now?: Date; limit?: number } = {},
): Promise<PersistentStorageSample> {
  const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 200)));
  const result: PersistentStorageSample = { intervals: 0, usageMicros: 0, debitedMicros: 0, deferred: 0 };
  await enrollExisting(limit);
  const guardsReady = await ledgerDedupReady();
  return db.transaction(async (tx) => {
    // Preserve lock ordering with existing billing.write_mode admin changes.
    const billing = await lockBillingConfig(tx, 'shared');
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`);
    const epochs = await tx.execute(sql`SELECT id::text,effective_at,settings FROM persistent_storage_config_epochs ORDER BY effective_at,id`) as unknown as Epoch[];
    if (billing?.mode === 'disabled' || !epochs.length || !enabled(epochs[epochs.length - 1]!.settings)) return result;
    const [{ at }] = await tx.execute(sql`SELECT date_trunc('milliseconds',clock_timestamp()) AS at`) as any[];
    const end = opts.now ? opts.now.getTime() : ms(at);
    const currentSettings = epochs[epochs.length - 1]!.settings;
    const invalid = storageSettingsError(currentSettings);
    if (invalid) throw new Error(`Invalid storage billing settings: ${invalid}`);
    // A malformed historical override was never an authorized price. Forgive
    // that epoch rather than reprice it after an operator repairs the setting.
    for (let i = 0; i < epochs.length - 1; i++) {
      if (storageSettingsError(epochs[i]!.settings)) epochs[i] = { ...epochs[i]!, settings: { 'flags.bill_persistent_storage': false } };
    }
    if (!Number.isFinite(end)) throw new Error('Invalid storage settlement time');
    const rows = await tx.execute(sql`
      SELECT id::text,org_id,resource_id,resource_kind,capacity_bytes::text,used_bytes::text,
             measured_at,measured_until,retained_at,started_at,ended_at,settled_through
      FROM persistent_storage_intervals WHERE settled_through < ${new Date(end).toISOString()}::timestamptz
      ORDER BY last_attempt_at,settled_through,id LIMIT ${limit} FOR UPDATE
    `) as unknown as Interval[];
    const amounts = new Map<string, { org: string; period: string; accrued: number; debit: number }>();
    const enforceCache = new Map<string, boolean>();
    const batch = ulid();
    for (const row of rows) {
      // Skip disabled epochs in one step; a year disabled is not a year of
      // one-day catch-up ticks. Earlier enabled usage is still settled first.
      const firstEnabled = epochs.findIndex((e, i) => enabled(e.settings) && (!epochs[i + 1] || ms(epochs[i + 1]!.effective_at) > ms(row.settled_through)));
      const cursor = firstEnabled < 0 ? end : Math.max(ms(row.settled_through), ms(epochs[firstEnabled]!.effective_at));
      const through = Math.min(end, row.ended_at ? ms(row.ended_at) : end, cursor + DAY);
      const slices = planStorageSlices(row, epochs, through);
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
          historicalEnforce = await billingEnforcedFor(row.org_id, tx, {
            enforced: value(settings, 'flags.billing_enforced', false) === true,
            allowlist: Array.isArray(allow) ? allow : null,
          });
          enforceCache.set(enforcementKey, historicalEnforce);
        }
        if (historicalEnforce && !currentScope && slice.rate > 0) mustDefer = true;
      }
      // A current kill switch pauses collection; it does not forgive already
      // owed intervals. Keep the watermark until collection is authorized again.
      // Attempt time is separate, so a paused cohort cannot starve other orgs.
      await tx.execute(sql`UPDATE persistent_storage_intervals SET last_attempt_at=clock_timestamp() WHERE id=${row.id}::bigint`);
      if (mustDefer) { result.deferred++; continue; }
      for (const slice of slices) {
        const enforce = enforceCache.get(`${row.org_id}:${epochs[slice.epoch]!.id}`) === true;
        const byteMs = (BigInt(slice.bytes) * BigInt(slice.to - slice.from)).toString();
        const [delta] = await tx.execute(sql`
          WITH old AS MATERIALIZED (
            SELECT amount_micros,debited_micros FROM persistent_storage_usage
            WHERE org_id=${row.org_id} AND resource_kind=${row.resource_kind} AND resource_id=${row.resource_id} AND usage_day=${slice.day}
          ), increment AS (
            SELECT ${byteMs}::numeric / 3865470566400000::numeric AS hours,
                   ${byteMs}::numeric * ${slice.rate}::numeric AS numerator,
                   ${byteMs}::numeric * ${slice.rate}::numeric / 3865470566400000::numeric AS cost
          ), receipt AS (
            INSERT INTO persistent_storage_usage(org_id,resource_kind,resource_id,usage_day,gib_hours,cost_numerator,chargeable_numerator,exact_micros,chargeable_micros,amount_micros,debited_micros,uniform,last_bytes,last_rate,started_at,settled_through)
            SELECT ${row.org_id},${row.resource_kind},${row.resource_id},${slice.day},hours,numerator,CASE WHEN ${enforce} THEN numerator ELSE 0 END,cost,
                   CASE WHEN ${enforce} THEN cost ELSE 0 END,div(numerator,3865470566400000::numeric),CASE WHEN ${enforce} THEN div(numerator,3865470566400000::numeric) ELSE 0 END,true,${slice.bytes}::bigint,${slice.rate}::numeric,
                   ${new Date(slice.from).toISOString()}::timestamptz,${new Date(slice.to).toISOString()}::timestamptz FROM increment
            ON CONFLICT(org_id,resource_kind,resource_id,usage_day) DO UPDATE SET
              gib_hours=persistent_storage_usage.gib_hours+excluded.gib_hours,
              cost_numerator=persistent_storage_usage.cost_numerator+excluded.cost_numerator,
              chargeable_numerator=persistent_storage_usage.chargeable_numerator+excluded.chargeable_numerator,
              exact_micros=(persistent_storage_usage.cost_numerator+excluded.cost_numerator)/3865470566400000::numeric,
              chargeable_micros=(persistent_storage_usage.chargeable_numerator+excluded.chargeable_numerator)/3865470566400000::numeric,
              amount_micros=div(persistent_storage_usage.cost_numerator+excluded.cost_numerator,3865470566400000::numeric),
              debited_micros=div(persistent_storage_usage.chargeable_numerator+excluded.chargeable_numerator,3865470566400000::numeric),
              uniform=persistent_storage_usage.uniform
                AND persistent_storage_usage.settled_through=excluded.started_at
                AND persistent_storage_usage.last_bytes=excluded.last_bytes
                AND persistent_storage_usage.last_rate=excluded.last_rate,
              last_bytes=excluded.last_bytes,last_rate=excluded.last_rate,
              started_at=least(persistent_storage_usage.started_at,excluded.started_at),
              settled_through=greatest(persistent_storage_usage.settled_through,excluded.settled_through)
            RETURNING amount_micros,debited_micros
          ) SELECT receipt.amount_micros-coalesce(old.amount_micros,0) AS accrued,
                   receipt.debited_micros-coalesce(old.debited_micros,0) AS debit
            FROM receipt LEFT JOIN old ON true
        `) as any[];
        const key = `${row.org_id}:${slice.day.slice(0, 7)}`;
        const amount = amounts.get(key) ?? { org: row.org_id, period: `${slice.day.slice(0, 7)}-01T00:00:00.000Z`, accrued: 0, debit: 0 };
        amount.accrued += Number(delta.accrued); amount.debit += Number(delta.debit);
        if (!Number.isSafeInteger(amount.accrued) || !Number.isSafeInteger(amount.debit)) throw new Error('Storage charge exceeds safe integer range');
        amounts.set(key, amount);
      }
      await tx.execute(sql`UPDATE persistent_storage_intervals SET settled_through=${new Date(through).toISOString()}::timestamptz WHERE id=${row.id}::bigint`);
      if (row.ended_at && through >= ms(row.ended_at)) {
        await tx.execute(sql`DELETE FROM persistent_storage_intervals WHERE id=${row.id}::bigint`);
      }
      result.intervals++;
    }
    for (const amount of [...amounts.values()].sort((a, b) => a.org.localeCompare(b.org) || a.period.localeCompare(b.period))) {
      if (amount.debit > 0) {
        if (!guardsReady) throw new Error('Storage debit deferred: credit ledger uniqueness guard unavailable');
        const debit = await useCredits({ orgId: amount.org, amountMicros: amount.debit,
          idempotencyKey: `persistent-storage:${batch}:${amount.org}:${amount.period}`,
          description: 'Persistent storage usage', metadata: { meter: 'persistent_storage', period: amount.period }, tx });
        if (!debit.applied) throw new Error('Storage debit unexpectedly deduplicated; settlement rolled back');
      }
      result.usageMicros += amount.accrued; result.debitedMicros += amount.debit;
    }
    return result;
  });
}
