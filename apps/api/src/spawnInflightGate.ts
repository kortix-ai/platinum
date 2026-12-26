// The per-org in-flight cap AND aggregate resource pool for a create that skips
// the per-org spawn lock.
//
// THE POOL (2026-11-02). The org's aggregate CPU/RAM/disk pool used to be
// counted only inside the create transaction, which is race-free only under the
// spawn lock, so only orgs with an UNLIMITED pool could skip the lock. There are
// no unlimited orgs now (config.ts orgPoolLimits), so the same admission
// statement checks the pool too: sandbox_spawn_admit_pool (migration 0168)
// sums the org's allocated sandboxes plus its live admissions' resources and
// records this create's resources on its admission row.
//
// THE BUG THIS CLOSES. The create transaction enforces orgLimits().inflight by
// counting the org's provisioning/starting sandboxes and refusing at the cap.
// That count is only race-free while the transaction holds
// pg_advisory_xact_lock('sbx-spawn:<org>:<region>'). With
// limits.spawn_skip_lock_unlimited_orgs on, an unlimited-pool org skips that
// lock (shouldSkipSpawnLock), and under READ COMMITTED a concurrent create's
// sandbox row is invisible until it commits, so every concurrent create counts
// the same number and passes. The giga load lane admitted 40 of 40 against a
// cap of 20 (L19, 2026-10-18).
//
// THE FIX, AND WHY THIS SHAPE. Taking the old lock back would serialize the
// whole create transaction per org (~10 round trips), which is what the flag
// removed. Instead the admission is its own short statement, run before the
// create transaction, on its own connection:
//
//   sandbox_spawn_admit(id, org, cap, ttl)   (drizzle migration 0142)
//
// It takes a per-org advisory lock, counts the org's provisioning/starting rows
// plus its live admission rows, and inserts one admission row when the count is
// below the cap, all server side in one autocommit statement. The lock is held
// for a count and an insert, never across a network round trip, so same-org
// creates serialize for well under a millisecond each instead of for a whole
// transaction.
//
// A plain conditional INSERT ... WHERE (SELECT count(*) ...) < cap would not
// do: its snapshot is taken before it could wait for anything, so concurrent
// ones still all see the same count. A free-standing counter row
// (UPDATE ... SET n = n + 1 WHERE n < cap) would need a decrement on every way
// a sandbox leaves provisioning/starting (host completions, the reconciler,
// deletes, starts of stopped boxes), and one missed path leaks the cap forever.
// Here the sandbox rows stay the source of truth; an admission row only covers
// the seconds between admission and the create's commit.
//
// HOW A SLOT IS GIVEN BACK, ON EVERY EXIT.
//   - success: consumeInflight() deletes the admission inside the create
//     transaction, pipelined with the sandbox INSERT. The commit swaps the
//     admission for the provisioning row atomically: no gap, no double count.
//   - any refusal or error after admission (pool, capacity, name, policy,
//     shed, exception): releaseInflight() deletes it right after.
//   - a crash or a failed release: the row stops counting at expires_at
//     (ADMISSION_TTL_S) and is deleted by the org's next admission, and by the
//     reconciler's hourly sweep for orgs that never create again.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { pipelinedTransaction } from './db/pipeline';
import { ADMIT_BATCH_MAX, fulfilled, KeyedBatcher, logBatchFailure, provenRolledBack } from './gateBatch';
import { sandboxSpawnAdmissions } from './db/schema';
import { cfgBool, K } from './config';

/**
 * How long an admission counts without its create committing or giving it back.
 *
 * Long enough to cover a legitimate create from admission to commit: the spawn
 * slot wait (750 ms, spawnAdmission.ts), a spawn transaction (~170 ms from an EU
 * control plane, ~900 ms from the US), withRetry's backoffs and one deferred
 * capacity recompute and retry, which together stay in single-digit seconds.
 * Short enough that a control plane dying mid-create holds the slot for a
 * minute, not until someone notices.
 */
const ADMISSION_TTL_S = 60;

type InflightAdmission =
  // gated=false: the admission statement failed and this create was let
  // through without it (see admitInflight); the caller keeps its old counts.
  | { admitted: true; id: string; inflight: number; gated: boolean }
  | { admitted: false; kind?: 'inflight'; inflight: number; cap: number }
  | { admitted: false; kind: 'pool'; resource: 'cpu' | 'ram_mb' | 'disk_gb'; used: number; adding: number; cap: number };

/** What one create asks for, and the org's pool it must fit in. */
type PoolAsk = {
  cpu: number; ramMb: number; diskGb: number;
  maxTotalCpu: number; maxTotalRamMb: number; maxTotalDiskGb: number;
};

let lastFailLogAt = 0;

/**
 * Admit one create against the org's in-flight cap, or refuse it.
 *
 * FAILS OPEN on a database error: the create proceeds as it did before this
 * gate existed (gated=false, so the caller falls back to its in-transaction
 * count), with a rate-limited error. The in-flight cap is a stampede
 * guard, not a resource or billing cap, and a create path that refuses every
 * create when this one statement fails would turn a guard into an outage. The
 * admission id is still returned, so a statement that committed but lost its
 * answer is consumed or given back like any other.
 *
 * With `batch` (flags.create_gate_batch, gateBatch.ts) an admission that arrives
 * while two of its org's are in flight goes out with the others that queued
 * meanwhile, in one transaction (admitBatcher). Any other is its own statement,
 * unchanged.
 */
export async function admitInflight(orgId: string, cap: number, pool?: PoolAsk, opts: { batch?: boolean } = {}): Promise<InflightAdmission> {
  const item: AdmitItem = { id: `spa_${ulid()}`, orgId, cap, pool };
  // Only the pool form batches: the create passes its pool, and one batch must
  // not mix the two functions.
  return opts.batch && pool ? admitBatcher.submit(orgId, item) : admitOne(item);
}

type AdmitItem = { id: string; orgId: string; cap: number; pool?: PoolAsk };
type AdmitRow = { admitted: boolean; inflight: number; resource?: string | null; used?: number | string | null; cap?: number | string | null };

const admitStatement = ({ id, orgId, cap, pool }: AdmitItem) => pool
  ? sql`
      SELECT admitted, inflight, resource, used, cap FROM sandbox_spawn_admit_pool(
        ${id}, ${orgId}, ${cap}, ${ADMISSION_TTL_S},
        ${pool.cpu}, ${pool.ramMb}, ${pool.diskGb},
        ${pool.maxTotalCpu}, ${pool.maxTotalRamMb}, ${pool.maxTotalDiskGb})
    `
  : sql`
      SELECT admitted, inflight FROM sandbox_spawn_admit(${id}, ${orgId}, ${cap}, ${ADMISSION_TTL_S})
    `;

function admissionOf({ id, cap, pool }: AdmitItem, r: AdmitRow | undefined): InflightAdmission {
  if (!r) throw new Error('sandbox_spawn_admit returned no row');
  if (r.admitted) return { admitted: true, id, inflight: Number(r.inflight), gated: true };
  if (pool && (r.resource === 'cpu' || r.resource === 'ram_mb' || r.resource === 'disk_gb')) {
    const adding = r.resource === 'cpu' ? pool.cpu : r.resource === 'ram_mb' ? pool.ramMb : pool.diskGb;
    return { admitted: false, kind: 'pool', resource: r.resource, used: Number(r.used), adding, cap: Number(r.cap) };
  }
  return { admitted: false, kind: 'inflight', inflight: Number(r.inflight), cap };
}

/** One admission in its own autocommit statement: the gate as it always ran. Fails open (above). */
async function admitOne(item: AdmitItem): Promise<InflightAdmission> {
  try {
    const rows = await db.execute(admitStatement(item)) as unknown as AdmitRow[];
    return admissionOf(item, rows[0]);
  } catch (e) {
    return failOpen(item, e);
  }
}

function failOpen(item: AdmitItem, e: any): InflightAdmission {
  if (Date.now() - lastFailLogAt > 10_000) {
    lastFailLogAt = Date.now();
    console.error(`[spawn] in-flight admission failed for org=${item.orgId}, falling back to the in-transaction count: ${e?.message ?? e}`);
  }
  return { admitted: true, id: item.id, inflight: -1, gated: false };
}

/** A Postgres array literal of integers (each sent as text, as a lone statement's parameter is). */
const intArray = (xs: readonly number[]) => `{${xs.map((x) => String(x)).join(',')}}`;
/** A Postgres array literal of text values, each quoted. */
const textArray = (xs: readonly string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;

/**
 * One org's queued admissions as ONE autocommit statement (flags.create_admit_setwise, drizzle 0284):
 * sandbox_spawn_admit_pool_batch takes the org's lock once, counts the org once, and answers each item
 * what its own sandbox_spawn_admit_pool would have, one after the other in this order. Every item has
 * its pool (only the pool form batches, admitInflight).
 */
export const setwiseAdmitStatement = (org: string, items: readonly AdmitItem[]) => sql`
  SELECT ord, admitted, inflight, resource, used, cap FROM sandbox_spawn_admit_pool_batch(
    ${org}, ${ADMISSION_TTL_S},
    ${textArray(items.map((i) => i.id))}::text[],
    ${intArray(items.map((i) => i.cap))}::integer[],
    ${intArray(items.map((i) => i.pool!.cpu))}::integer[],
    ${intArray(items.map((i) => i.pool!.ramMb))}::integer[],
    ${intArray(items.map((i) => i.pool!.diskGb))}::integer[],
    ${intArray(items.map((i) => i.pool!.maxTotalCpu))}::bigint[],
    ${intArray(items.map((i) => i.pool!.maxTotalRamMb))}::bigint[],
    ${intArray(items.map((i) => i.pool!.maxTotalDiskGb))}::bigint[])
`;

/** The set-wise statement's rows, one per item in order (each row names its item: ord). */
async function admitSetwise(org: string, items: readonly AdmitItem[]): Promise<AdmitRow[][]> {
  const out = await db.execute(setwiseAdmitStatement(org, items)) as unknown as Array<AdmitRow & { ord: number | string }>;
  const rows: AdmitRow[][] = items.map(() => []);
  for (const r of out) {
    const i = Number(r.ord);
    if (Number.isInteger(i) && i >= 0 && i < rows.length) rows[i] = [r];
  }
  return rows;
}

/**
 * One org's admissions that queued behind its batches in flight, as one
 * transaction: the same statements in order, so each counts the ones ahead of
 * it (the transaction's own writes) under the org's advisory lock, taken once
 * and held to the one COMMIT. A lone admission keeps its own statement.
 *
 * With flags.create_admit_setwise the batch is instead ONE autocommit statement
 * (admitSetwise) that answers the same: no BEGIN or COMMIT, so it needs no
 * connection to itself and goes out on any the pool has, and its server time is
 * one count, not one per admission. Its failures are judged exactly as the
 * transaction's: a statement the server refused committed nothing; a lost
 * connection may have committed it (settleLostBatch).
 *
 * A batch that failed: when the rollback is proven (gateBatch.ts
 * provenRolledBack) each admission runs again on its own, with its own id.
 * Otherwise the COMMIT may have run, and running them again blindly would
 * count the batch's own rows against the cap and refuse creates that were
 * admitted. settleLostBatch finds out under the org's lock which committed.
 */
const admitBatcher = new KeyedBatcher<AdmitItem, InflightAdmission>(async (org, items) => {
  if (items.length === 1) return fulfilled([await admitOne(items[0]!)]);
  let setwise = false;
  try { setwise = cfgBool(K.CREATE_ADMIT_SETWISE); } catch { /* config unreadable: the transaction, as before */ }
  let rows: AdmitRow[][];
  try {
    rows = setwise
      ? await admitSetwise(org, items)
      : await pipelinedTransaction(db, (t) => t.send(items.map(admitStatement), { commit: true })) as AdmitRow[][];
  } catch (e) {
    admitBatcher.noteFailure();
    const rerun = provenRolledBack(e);
    logBatchFailure('admission', items.length, e, rerun);
    return fulfilled(rerun ? await Promise.all(items.map(admitOne)) : await settleLostBatch(org, items, e));
  }
  return fulfilled(items.map((item, i) => {
    try { return admissionOf(item, rows[i]?.[0]); } catch (e) { return failOpen(item, e); }
  }));
}, ADMIT_BATCH_MAX);

/**
 * An admission batch whose COMMIT may have run (its answer was lost). Under the
 * org's admission lock, which waits for the batch's own backend to commit or
 * roll back if it still holds it, read which of the batch's ids are there:
 *  - some are: the batch committed. Those creates were admitted; the others were
 *    refused in it, and each of those runs again on its own for its refusal;
 *  - none are: nothing was admitted (it rolled back, or refused every one), so
 *    each runs again on its own, with its own id. Should the batch still commit
 *    after this read, a re-run's INSERT of the same id then fails and that
 *    admission fails open holding its id, as a lone lost answer does.
 * If this read fails too, each fails open holding its id, as a lone admission
 * whose statement failed does today.
 */
async function settleLostBatch(org: string, items: AdmitItem[], e: unknown): Promise<InflightAdmission[]> {
  let found: Set<string>;
  try {
    const [, present] = await pipelinedTransaction(db, (t) => t.send([
      sql`SELECT pg_advisory_xact_lock(hashtext(${`sbx-admit:${org}`}))`,
      t.select({ id: sandboxSpawnAdmissions.id }).from(sandboxSpawnAdmissions)
        .where(inArray(sandboxSpawnAdmissions.id, items.map((i) => i.id))),
    ], { commit: true })) as [unknown, Array<{ id: string }>];
    found = new Set(present.map((r) => r.id));
  } catch {
    return items.map((item) => failOpen(item, e));
  }
  if (!found.size) return Promise.all(items.map(admitOne));
  return Promise.all(items.map((item) => found.has(item.id)
    ? Promise.resolve<InflightAdmission>({ admitted: true, id: item.id, inflight: -1, gated: true })
    : admitOne(item)));
}

/** For /metrics and tests: the admission batches sent so far. */
export const admitBatchCounters = () => admitBatcher.counters();

/**
 * Delete the admission inside the create transaction, in the same commit as the
 * sandbox INSERT. Returns the query (lazy) so the caller can pipeline it with
 * that INSERT on the transaction's connection.
 */
export function consumeInflight(tx: any, orgId: string, id: string) {
  return tx.delete(sandboxSpawnAdmissions)
    .where(and(eq(sandboxSpawnAdmissions.id, id), eq(sandboxSpawnAdmissions.orgId, orgId)));
}

/** Give the slot back after a create that did not commit a sandbox. Never throws. */
export async function releaseInflight(id: string): Promise<void> {
  try {
    await db.delete(sandboxSpawnAdmissions).where(eq(sandboxSpawnAdmissions.id, id));
  } catch (e: any) {
    // The row expires on its own (ADMISSION_TTL_S); this only shortens that.
    console.warn(`[spawn] in-flight admission ${id} not released (expires in <= ${ADMISSION_TTL_S}s): ${e?.message ?? e}`);
  }
}
