// The volume work inside the sandbox spawn transaction, kept from stalling it.
//
// That transaction holds the org's advisory lock and a spawn slot while it takes
// the volumes' locks (assertSingleWriter's rootvol advisory lock and row lock,
// a node share's replica lock). Under only the 30 s statement timeout, one stuck
// volume row stalled every create in the org and ate the spawn slots. Here the
// mount work runs under a short lock_timeout.
//
// The rows and the single-writer checks are written in ONE pass over the whole
// set (insertMountRows decides the private-mount cap and the node-share parking
// over the set it is given, assertSingleWriter takes every lock once in volume
// id order), exactly as without optional mounts. When the set holds optional
// mounts the pass runs in one savepoint; if it dies of a lock timeout, each
// volume is probed in id order and an optional mount whose volume is locked is
// held (volume_locked) with every other optional mount of that volume, then the
// pass runs again without them. A required mount, or any other error, fails the
// create as it always did. A deadlock (40P01) is left for the spawn retry.
import { sql } from 'drizzle-orm';
import { startQuery } from '../db/startQuery';
import { inOrder, pipelinedSavepoint } from '../db/pipeline';
import { VolConflict } from './commits';
import { bootReads, holdFor, insertMountRows, specOfPrepared, type CreateBootSnapshot, type HeldMount, type PreparedMount } from './mounts';
import { scratchForCommand } from '../scratchDisk';
import { assertSingleWriter } from './rootVolume';
import { lockReplicaFor } from './nodeReplicas';

type Tx = any;

export const MOUNT_LOCK_TIMEOUT_MS = 2_000;
/** After one pass timed out the stuck volume is known: the probe only needs to see it is still locked. */
const PROBE_LOCK_TIMEOUT_MS = 200;
export const VOLUME_LOCKED = 'volume_locked';

const pgCode = (e: unknown): string | undefined => {
  for (let x: any = e, i = 0; x && i < 4; x = x.cause, i++) if (typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
  return undefined;
};
/** lock_not_available: a lock_timeout expired. A deadlock (40P01) is not this: it is retried whole. */
export const isLockTimeout = (e: unknown): boolean => pgCode(e) === '55P03';

/** The refusal for a volume whose lock could not be taken in time; no database message in it (it names backend pids). */
export const volumeLocked = (): VolConflict =>
  new VolConflict(503, VOLUME_LOCKED, 'a volume this sandbox mounts is locked by another operation; retry shortly', { retry_after: 2 });

/** ms: insert is the combined INSERT/check pass; writer overlaps it (queue-to-check completion), not an additive phase. The rest is lock_timeout/savepoints. */
export type CreateMounts = { prepared: PreparedMount[]; held: HeldMount[]; ms?: { insert: number; writer: number; rows: number }; bootSnapshot?: CreateBootSnapshot };

export async function writeCreateMounts(
  tx: Tx, sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[], templateId: string | null | undefined,
  held: HeldMount[], mayCreateSubdirs: boolean,
): Promise<CreateMounts> {
  // The value to restore, and the new one: sent, not waited for. One
  // connection runs a transaction's statements in the order they are sent, so
  // the timeout is set before the pass's first statement, and the old value
  // is in hand long before restore reads it. Waited for alone it was a round
  // trip inside every create with a mount (prod 2026-11-03).
  const [priorRead] = inOrder(tx, [sql`SELECT current_setting('lock_timeout') AS v, set_config('lock_timeout', ${`${MOUNT_LOCK_TIMEOUT_MS}ms`}, true)`]) as [Promise<Array<{ v: string }>>];
  priorRead.catch(() => {}); // a failed set fails the pass's statements behind it: that error is the one reported
  const restore = async () => {
    const [{ v: prior }] = await priorRead;
    // Sent with the next statements, answered with them: one connection runs them in order.
    startQuery(tx.execute(sql`SELECT set_config('lock_timeout', ${prior}, true)`)).catch(() => {});
  };
  // INSERTs and writer checks now share the pass: insert includes both;
  // writer measures the overlapping checks, not an additional serial wait.
  // rows: from the pass's start to the INSERTs' replies, alone. The checks ride behind them on
  // the same connection, so insert - rows is what the checks added. Prod 2026-11-07: Kortix
  // wm_insert p50 194 ms with wm_writer 0, against 29 ms on the lane at the same round trip;
  // this says whether the INSERT itself is what waits.
  const ms = { insert: 0, writer: 0, rows: 0 };
  let bootSnapshot: CreateBootSnapshot | undefined;
  const pass = async (mounts: PreparedMount[], heldRows: HeldMount[], tx2: Tx) => {
    const t0 = performance.now();
    let data: CreateBootSnapshot['data'] | undefined;
    let scratch: CreateBootSnapshot['scratch'] = null;
    await insertMountRows(tx2, sandboxId, orgId, hostId, mounts, templateId, heldRows, async () => {
      const t1 = performance.now();
      try {
        // The narrow shared path queues only SQL checks synchronously. Root,
        // exclusive and ownership-changing mounts keep the original later read:
        // their async helpers can still be issuing writes after this callback.
        const simple = mounts.every((p) => !p.exclusive && p.mountPath !== '/' && p.vol.deleteWithSandbox === false);
        await assertSingleWriter(tx2, mounts, sandboxId, simple ? async () => {
          // The same command preparation also moves/reads scratch. Send both
          // behind checks: leaving either at enqueue retains its reply barrier.
          const results = await Promise.allSettled([
            scratchForCommand(tx2, sandboxId, hostId), bootReads(tx2, sandboxId, hostId),
          ]);
          for (const r of results) if (r.status === 'rejected') throw r.reason;
          scratch = (results[0] as PromiseFulfilledResult<CreateBootSnapshot['scratch']>).value;
          data = (results[1] as PromiseFulfilledResult<CreateBootSnapshot['data']>).value;
        } : undefined);
      }
      finally { ms.writer += performance.now() - t1; }
    }, () => { ms.rows += performance.now() - t0; });
    // Only a wholly successful pass publishes its snapshot; timed-out optional
    // passes are rolled back and their snapshots are discarded.
    bootSnapshot = data ? { sandboxId, hostId, data, scratch } : undefined;
    ms.insert += performance.now() - t0;
  };
  const optional = prepared.filter((p) => p.optional);
  if (!optional.length) {
    try { await pass(prepared, held, tx); } catch (e) { throw isLockTimeout(e) ? volumeLocked() : e; }
    await restore();
    return { prepared, held, ms, bootSnapshot };
  }

  // The pass in a savepoint, so a lock timeout leaves the transaction usable
  // for the probe below. It must be a driver-owned child scope, not a SAVEPOINT
  // sent by hand: postgres.js keeps the first failed statement of a scope and
  // throws it when the scope ends even when the caller caught it. A lock timeout
  // in the spawn's own scope failed the create (optionalMounts.int, "a locked
  // volume"). The opt-in child queues admission and the first pass together,
  // after the parent's writes and timeout set, without waiting for admission's
  // reply. It still joins admission before success or rollback.
  try {
    await pipelinedSavepoint(tx, (sp: Tx) => pass(prepared, held, sp));
    await restore();
    return { prepared, held, ms, bootSnapshot };
  } catch (e) {
    if (!isLockTimeout(e)) throw e;
  }

  // Probe every volume in id order (the order assertSingleWriter locks in). A
  // locked volume that only optional mounts use drops those mounts, all of
  // them, without waiting again; a required mount's volume fails the create.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${PROBE_LOCK_TIMEOUT_MS}ms`}, true)`);
  const requiredVols = new Set(prepared.filter((p) => !p.optional).map((p) => p.vol.id));
  const soleVols = new Set(prepared.filter((p) => p.exclusive || p.mountPath === '/').map((p) => p.vol.id));
  const shareVols = new Set(prepared.filter((p) => p.share).map((p) => p.vol.id));
  const dropped = new Set<string>();
  for (const id of [...new Set(prepared.map((p) => p.vol.id))].sort()) {
    // The locks a mount of this volume waits on, one volume at a time in id order: the single-writer
    // advisory lock, the volume row (a held FOR UPDATE blocks the mount row's foreign key and the
    // ownership update), and the replica lock a node-share mount takes.
    const take = async (t: Tx) => {
      // The same mode the pass takes (rootVolume.ts assertSingleWriter): shared unless root or exclusive.
      await t.execute(soleVols.has(id)
        ? sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${id}`}))`
        : sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`rootvol:${id}`}))`);
      // The lock the mount row's foreign key and the ownership update wait on. A shared mount only
      // needs FOR KEY SHARE (conflicts with a delete or FOR UPDATE, not with a commit's NO KEY
      // UPDATE); a root or exclusive mount takes the row for the create, as assertSingleWriter does.
      await t.execute(soleVols.has(id)
        ? sql`SELECT 1 FROM volumes WHERE id = ${id} FOR NO KEY UPDATE`
        : sql`SELECT 1 FROM volumes WHERE id = ${id} FOR KEY SHARE`);
      // The replica lock in the mode the pass takes it (nodeReplicas.ts lockReplicaFor).
      if (shareVols.has(id)) await lockReplicaFor(t, id, hostId);
    };
    try {
      if (requiredVols.has(id)) await take(tx); else await tx.transaction(take);
    } catch (e) {
      if (!isLockTimeout(e)) throw e;
      if (requiredVols.has(id)) throw volumeLocked();
      dropped.add(id);
    }
  }
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${MOUNT_LOCK_TIMEOUT_MS}ms`}, true)`);
  const keep = prepared.filter((p) => !(p.optional && dropped.has(p.vol.id)));
  const holds: HeldMount[] = [];
  for (const p of prepared.filter((q) => q.optional && dropped.has(q.vol.id))) {
    console.warn(`[spawn] optional mount ${p.mountPath} (${p.vol.id}) held: volume lock timed out`);
    holds.push(await holdFor(orgId, specOfPrepared(p), volumeLocked(), mayCreateSubdirs));
  }
  try { await pass(keep, held, tx); } catch (e) { throw isLockTimeout(e) ? volumeLocked() : e; }
  // A hold needs its row. When the volume row itself is locked it cannot be written, so the create
  // fails like a required mount's (503 volume_locked, the client retries); short wait, the volume is known to be stuck.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${PROBE_LOCK_TIMEOUT_MS}ms`}, true)`);
  const rowed: HeldMount[] = [];
  for (const h of holds) {
    if (!h.vol) { rowed.push(h); continue; }
    try { await tx.transaction((sp: Tx) => insertMountRows(sp, sandboxId, orgId, hostId, [], templateId, [h])); rowed.push(h); }
    catch (e) {
      if (isLockTimeout(e)) throw volumeLocked();
      rowed.push({ ...h, vol: null });
    }
  }
  await restore();
  return { prepared: keep, held: [...held, ...rowed], ms };
}

