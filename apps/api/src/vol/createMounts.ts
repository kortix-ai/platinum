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
import { db } from '../db/client';
import { startQuery } from '../db/startQuery';
import { VolConflict } from './commits';
import { holdFor, insertMountRows, specOfPrepared, type HeldMount, type PreparedMount } from './mounts';
import { assertSingleWriter } from './rootVolume';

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

export type CreateMounts = { prepared: PreparedMount[]; held: HeldMount[] };

export async function writeCreateMounts(
  tx: Tx, sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[], templateId: string | null | undefined,
  held: HeldMount[], mayCreateSubdirs: boolean,
): Promise<CreateMounts> {
  // One round trip: the value to restore, and the new one.
  const [{ v: prior }] = await tx.execute(sql`SELECT current_setting('lock_timeout') AS v, set_config('lock_timeout', ${`${MOUNT_LOCK_TIMEOUT_MS}ms`}, true)`) as Array<{ v: string }>;
  const restore = () => {
    // Sent with the next statements, answered with them: one connection runs them in order.
    startQuery(tx.execute(sql`SELECT set_config('lock_timeout', ${prior}, true)`)).catch(() => {});
  };
  const pass = async (mounts: PreparedMount[], heldRows: HeldMount[], tx2: Tx) => {
    await insertMountRows(tx2, sandboxId, orgId, hostId, mounts, templateId, heldRows);
    await assertSingleWriter(tx2, mounts, sandboxId);
  };
  const optional = prepared.filter((p) => p.optional);
  if (!optional.length) {
    try { await pass(prepared, held, tx); } catch (e) { throw isLockTimeout(e) ? volumeLocked() : e; }
    restore();
    return { prepared, held };
  }

  try {
    await tx.transaction((sp: Tx) => pass(prepared, held, sp));
    restore();
    return { prepared, held };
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
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${id}`}))`);
      // The lock the mount row's foreign key and the ownership update wait on. A shared mount only
      // needs FOR KEY SHARE (conflicts with a delete or FOR UPDATE, not with a commit's NO KEY
      // UPDATE); a root or exclusive mount takes the row for the create, as assertSingleWriter does.
      await t.execute(soleVols.has(id)
        ? sql`SELECT 1 FROM volumes WHERE id = ${id} FOR NO KEY UPDATE`
        : sql`SELECT 1 FROM volumes WHERE id = ${id} FOR KEY SHARE`);
      if (shareVols.has(id)) await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol-replica:${id}`}))`);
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
  // A hold needs its row; one that cannot be written now (the volume row is locked) is written after
  // the commit (writeDeferredHolds). Short wait: the volume is known to be stuck.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${PROBE_LOCK_TIMEOUT_MS}ms`}, true)`);
  const rowed: HeldMount[] = [];
  for (const h of holds) {
    if (!h.vol) { rowed.push(h); continue; }
    try { await tx.transaction((sp: Tx) => insertMountRows(sp, sandboxId, orgId, hostId, [], templateId, [h])); rowed.push(h); }
    catch { rowed.push({ ...h, rowDeferred: true }); }
  }
  restore();
  return { prepared: keep, held: [...held, ...rowed] };
}

/**
 * Write, after the create committed, the rows of holds whose volume row was
 * locked at the create, so the retry loop (optionalMounts.ts) owns them like any
 * other held mount. Retried in the background while the lock lasts; a sandbox
 * deleted meanwhile, or any other error, ends it.
 */
export function writeDeferredHolds(sandboxId: string, orgId: string, hostId: string | null, holds: HeldMount[]): void {
  const todo = holds.filter((h) => h.rowDeferred && h.vol);
  if (!todo.length) return;
  void (async () => {
    for (let attempt = 0; todo.length && attempt < 60; attempt++) {
      await Bun.sleep(attempt ? 5_000 : 500);
      for (const h of [...todo]) {
        try {
          await db.transaction(async (tx: Tx) => {
            await tx.execute(sql`SELECT set_config('lock_timeout', '1000ms', true)`);
            await insertMountRows(tx, sandboxId, orgId, hostId as string, [], null, [h]);
          });
          todo.splice(todo.indexOf(h), 1);
        } catch (e) {
          if (isLockTimeout(e)) continue;
          console.warn(`[spawn] deferred hold of ${h.spec.mountPath} on ${sandboxId} dropped: ${(e as Error)?.message}`);
          todo.splice(todo.indexOf(h), 1);
        }
      }
    }
  })().catch(() => {});
}
