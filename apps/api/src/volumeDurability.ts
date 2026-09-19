import { juicefsNamespace } from './juicefsEnvironment';
/**
 * Volume durability: what an acknowledged write has actually reached, and the
 * barrier that proves it.
 *
 * WHAT A BARRIER IS HERE, AND WHAT IT IS NOT.
 *
 * On this deployment a shared Volume's write path has no local write-back
 * tier: the storage client is run with write-back disabled, so a `close()` or
 * `fsync()` that returns has already been accepted by the remote object store.
 * There is no staging queue behind it and nothing to drain.
 *
 * A barrier is therefore NOT a flush-and-wait. It is a VERIFICATION and
 * IDENTIFICATION primitive:
 *
 *   • it names exactly what it covers — one volume, one generation, and the
 *     set of live read-write attachments that existed at the instant it was
 *     accepted, frozen into the row so later writers cannot be folded into it;
 *   • it re-checks, against machine-reported state, that every one of those
 *     attachments is served by a machine still bound to the same storage the
 *     control plane considers authoritative; and
 *   • it records the result as a receipt whose state is never optimistic.
 *
 * It covers writes that were CLOSED OR FSYNCED BEFORE it was accepted. It
 * cannot and does not cover bytes still sitting in a sandbox's page cache:
 * nothing in the control plane can see a guest page cache, so the receipt says
 * `buffered: not-observable` rather than implying zero.
 *
 * It takes no lease and no lock. Writers continue throughout, and their later
 * writes are outside the frozen set by construction.
 *
 * VOCABULARY. Three words, used identically everywhere a durability state is
 * reported, so a reader cannot take one for another:
 *
 *   buffered    bytes a sandbox has written but not closed or fsynced. Not
 *               observable from here. NEVER covered by a barrier.
 *   durable     a closed/fsynced write the storage accepted. `on-close` when a
 *               machine confirms its binding; `unconfirmed` when it does not.
 *   replicated  unavailable. One region, one bucket, one copy. Reported as
 *               UNAVAILABLE, never as 0 and never by omission.
 *
 * Nothing here dispatches a machine command. A verification that needed a new
 * machine-side operation would be unavailable on machines that do not
 * advertise it, and an unavailable check that reports success is the exact
 * failure this feature exists to prevent.
 */

import { ulid } from 'ulid';
import { and, desc, eq, inArray, isNull, sql as sqlExpr } from 'drizzle-orm';
import { db } from './db/client';
import { hosts, juicefsFilesystemRecoveryEpochs, volumeAttachments, volumeBarriers, volumes } from './db/schema';
import { canonicalJson, sha256hex, IDEM_KEY_MAX, IDEM_KEY_MIN, idemKeyInvalid } from './idempotency';
import { isUniqueViolation } from './db/pgErrors';
import { readyJuicefsConfigFingerprint, hostSupportsJuicefs } from './juicefsHostCapability';
import { configuredSharedVolumeFingerprint, hostSupportsSharedVolumeConfig } from './sharedVolumeHostCapability';
import { volumeDurability } from './api/volumeApiModels';

/** The projection itself is PURE and lives with the other public Volume
 *  projections, so it can be asserted without a database. Re-exported here so
 *  every durability caller has one import. */
export { volumeDurability };

function rowDriver(row: { type?: string | null; driver?: string | null }): string {
  return row.driver ?? (row.type === 'shared' ? 'object_fuse' : 'local');
}

/** How long a barrier may stay `pending` before it is reported as `uncertain`.
 *  A timeout is never a failure and never a success. */
export const VOLUME_BARRIER_SETTLE_WINDOW_MS = 30_000;

/** How long the same Idempotency-Key replays to the same receipt. Past this a
 *  fresh key is required, so a day-old receipt can never be handed back as if
 *  it had just been taken. */
export const VOLUME_BARRIER_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A machine that has not beaten within this window cannot confirm anything. */
const MACHINE_FRESH_SECONDS = 60;

export type VolumeBarrierState = 'pending' | 'settled' | 'failed' | 'uncertain';

/**
 * Stable reason codes. These are codes, not prose: the dashboard and the SDKs
 * own the words a person reads, and a sentence shipped from here could not be
 * reworded without a control-plane deploy.
 */
export type VolumeBarrierReason =
  /** A machine serving a covered attachment is not currently reporting the
   *  same storage binding the control plane holds. Nothing is known to be
   *  lost; the claim simply cannot be made. */
  | 'storage_binding_unconfirmed'
  /** That machine owes a heartbeat and has not sent one. */
  | 'machine_unreachable'
  /** A fleet-wide storage recovery is in progress; coverage cannot be
   *  attested while it runs. */
  | 'storage_recovery_in_progress'
  /** The volume's content was replaced (a restore) under a barrier that had
   *  not settled. What it would have covered no longer exists. */
  | 'generation_advanced'
  /** The volume was deleted while the barrier was pending. */
  | 'volume_deleted'
  /** The settle window elapsed with no more specific reason available. */
  | 'settle_window_elapsed';

export class VolumeBarrierRequestError extends Error {
  constructor(
    readonly code:
      | 'idempotency_key_required'
      | 'idempotency_key_invalid'
      | 'idempotency_key_reused'
      | 'idempotency_key_expired',
    message: string,
    readonly status: 400 | 409,
  ) {
    super(message);
    this.name = 'VolumeBarrierRequestError';
  }
}

/**
 * The key is REQUIRED. A barrier is a receipt a caller keeps and quotes later;
 * a caller that cannot re-ask for the same receipt after a lost response would
 * mint a second one and then have two receipts covering two different instants
 * with no way to tell which it already acted on.
 */
export function volumeBarrierKey(header: string | undefined): string {
  const supplied = header?.trim();
  if (!supplied) {
    throw new VolumeBarrierRequestError(
      'idempotency_key_required',
      'Idempotency-Key is required; keep it and resend it to recover this same receipt after a lost response',
      400,
    );
  }
  if (idemKeyInvalid(supplied) || !/^[A-Za-z0-9:_.-]+$/.test(supplied)) {
    throw new VolumeBarrierRequestError(
      'idempotency_key_invalid',
      `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters and contain only A-Z a-z 0-9 : _ . -`,
      400,
    );
  }
  return supplied;
}

export type BarrierAttachment = {
  attachment_id: string;
  sandbox_id: string;
  host_id: string | null;
  mount_path: string;
  mode: string;
  state_at_barrier: string;
  /** Filled in when the barrier settles, never at admission. */
  verification?: 'confirmed' | 'unconfirmed';
  reason?: VolumeBarrierReason | null;
};

type VolumeRow = typeof volumes.$inferSelect;
type BarrierRow = typeof volumeBarriers.$inferSelect;

/**
 * What a barrier covers, written into the receipt itself rather than left to
 * documentation. A caller reading only this object must be able to see both
 * halves: what is included, and what is deliberately not.
 */
function coversFor(volume: VolumeRow, acceptedAt: Date) {
  const durability = volumeDurability(volume);
  return {
    // The one-line version of the whole contract.
    writes: 'closed-or-fsynced-before-accepted-at',
    accepted_at: acceptedAt.toISOString(),
    generation: Number(volume.generation ?? 1),
    durability: {
      buffered: 'not-observable',
      durable: 'on-close',
      replicated: 'unavailable',
    },
    class: durability.class,
    scope: durability.scope,
    excludes: [
      'bytes a sandbox has written but not yet closed or fsynced',
      'any write closed after accepted_at, including writes by other attachments that continued throughout',
    ],
    not_implied: [
      'a checkpoint or restore point receipt is not a capture of every write to this volume',
      'no atomic multi-file snapshot is taken or implied; files are covered individually',
      'a database data directory on a shared volume is not made crash-safe by this receipt',
    ],
    verified_by: 'control-plane attestation over machine-reported state; no file contents were read back',
  };
}

export function publicVolumeBarrier(row: BarrierRow) {
  const settled = row.state === 'settled';
  return {
    barrier_id: row.id,
    volume_id: row.volumeId,
    generation: Number(row.generation),
    state: row.state as VolumeBarrierState,
    covers: row.covers as Record<string, unknown>,
    attachments_at_barrier: (row.attachments ?? []) as BarrierAttachment[],
    // Null while settled: a receipt that proved its claim has no complaint.
    reason: settled ? null : (row.reason as VolumeBarrierReason | null) ?? null,
    created_at: iso(row.createdAt),
    settled_at: iso(row.settledAt),
  };
}

export function volumeBarrierSettled(row: Pick<BarrierRow, 'state'>): boolean {
  return row.state !== 'pending';
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return null;
}

/** Live read-write attachments, in the order a receipt should list them. */
async function liveRwAttachments(executor: any, volumeId: string) {
  return executor.select().from(volumeAttachments).where(and(
    eq(volumeAttachments.volumeId, volumeId),
    eq(volumeAttachments.mode, 'rw'),
    isNull(volumeAttachments.detachedAt),
    inArray(volumeAttachments.state, ['pending', 'attached', 'detaching']),
  )).orderBy(volumeAttachments.id) as Promise<Array<typeof volumeAttachments.$inferSelect>>;
}

/**
 * ADMIT A BARRIER.
 *
 * Takes no lease, sets no lock and blocks nobody: it reads the live
 * read-write attachment set, freezes it, and commits. Every write closed after
 * this commit is outside the receipt by construction — there is no later step
 * that could widen it.
 */
export async function createVolumeBarrier(input: {
  orgId: string;
  volume: VolumeRow;
  idempotencyKey: string;
}): Promise<{ row: BarrierRow; replayed: boolean }> {
  const requestHash = sha256hex(canonicalJson({ volume_id: input.volume.id, kind: 'volume_barrier' }));

  const existing = await findBarrierReplay(input.orgId, input.idempotencyKey, requestHash);
  if (existing) return { row: existing, replayed: true };

  const acceptedAt = new Date();
  const id = `vbar_${ulid()}`;
  try {
    return await insertBarrier(id, acceptedAt, requestHash, input);
  } catch (error) {
    // Two concurrent requests carrying the same key: the unique index is the
    // arbiter, and the loser reads back the winner's receipt rather than
    // reporting a conflict for a request that is genuinely the same one.
    if (!isUniqueViolation(error)) throw error;
    const winner = await findBarrierReplay(input.orgId, input.idempotencyKey, requestHash);
    if (!winner) throw error;
    return { row: winner, replayed: true };
  }
}

async function insertBarrier(
  id: string,
  acceptedAt: Date,
  requestHash: string,
  input: { orgId: string; volume: VolumeRow; idempotencyKey: string },
): Promise<{ row: BarrierRow; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const replay = await findBarrierReplay(input.orgId, input.idempotencyKey, requestHash, tx);
    if (replay) return { row: replay, replayed: true };
    const live = await liveRwAttachments(tx, input.volume.id);
    const attachments: BarrierAttachment[] = live.map((a) => ({
      attachment_id: a.id,
      sandbox_id: a.sandboxId,
      host_id: a.hostId ?? null,
      mount_path: a.mountPath,
      mode: a.mode,
      state_at_barrier: a.state,
    }));
    const [row] = await tx.insert(volumeBarriers).values({
      id,
      orgId: input.orgId,
      volumeId: input.volume.id,
      generation: Number(input.volume.generation ?? 1),
      idempotencyKey: input.idempotencyKey,
      requestHash,
      state: 'pending',
      covers: coversFor(input.volume, acceptedAt),
      attachments,
      acceptedAt,
      settleDeadlineAt: new Date(acceptedAt.getTime() + VOLUME_BARRIER_SETTLE_WINDOW_MS),
    }).returning();
    return { row: row as BarrierRow, replayed: false };
  });
}

async function findBarrierReplay(
  orgId: string,
  idempotencyKey: string,
  requestHash: string,
  executor: any = db,
): Promise<BarrierRow | null> {
  const [row] = await executor.select().from(volumeBarriers).where(and(
    eq(volumeBarriers.orgId, orgId),
    eq(volumeBarriers.idempotencyKey, idempotencyKey),
  )).limit(1) as BarrierRow[];
  if (!row) return null;
  if (row.requestHash !== requestHash) {
    throw new VolumeBarrierRequestError(
      'idempotency_key_reused',
      'this Idempotency-Key already identifies a barrier on a different volume',
      409,
    );
  }
  const acceptedAt = row.acceptedAt instanceof Date ? row.acceptedAt : new Date(String(row.acceptedAt));
  if (Date.now() - acceptedAt.getTime() > VOLUME_BARRIER_REPLAY_WINDOW_MS) {
    // Deliberately NOT a fresh barrier under the old key, and deliberately not
    // the old receipt either: handing back a day-old receipt for a request
    // made now is the dishonesty this whole surface exists to avoid.
    throw new VolumeBarrierRequestError(
      'idempotency_key_expired',
      'this Idempotency-Key identifies a receipt older than 24 hours; take a new barrier with a new key',
      409,
    );
  }
  return row;
}

type MachineVerdict = { verification: 'confirmed' | 'unconfirmed'; reason: VolumeBarrierReason | null };

/**
 * Can this machine confirm it is still bound to the storage the control plane
 * considers authoritative?
 *
 * This is the only external evidence a barrier rests on, and it is
 * machine-reported, not assumed. A machine whose binding hash has moved, or
 * which has stopped beating, confirms nothing — so the barrier says so instead
 * of claiming the write is safe because the configuration once said it would
 * be.
 */
export async function machineStorageVerdicts(hostIds: string[], driver: string): Promise<Map<string, MachineVerdict>> {
  const out = new Map<string, MachineVerdict>();
  if (!hostIds.length) return out;
  const rows = await db.select({
    id: hosts.id,
    fresh: sqlExpr<boolean>`(${hosts.lastHeartbeat} > NOW() - make_interval(secs => ${MACHINE_FRESH_SECONDS}))`,
    juicefsVolumeV: hosts.juicefsVolumeV,
    juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
    sharedVolumeV: hosts.sharedVolumeV,
    sharedVolumeConfigFingerprint: hosts.sharedVolumeConfigFingerprint,
  }).from(hosts).where(inArray(hosts.id, hostIds));

  const expected = driver === 'juicefs'
    ? await readyJuicefsConfigFingerprint()
    : configuredSharedVolumeFingerprint();

  for (const id of hostIds) {
    const row = rows.find((r) => r.id === id);
    if (!row) { out.set(id, { verification: 'unconfirmed', reason: 'machine_unreachable' }); continue; }
    if (!row.fresh) { out.set(id, { verification: 'unconfirmed', reason: 'machine_unreachable' }); continue; }
    const bound = driver === 'juicefs'
      ? hostSupportsJuicefs(row, expected)
      : hostSupportsSharedVolumeConfig(row, expected);
    out.set(id, bound
      ? { verification: 'confirmed', reason: null }
      : { verification: 'unconfirmed', reason: 'storage_binding_unconfirmed' });
  }
  return out;
}

/** A fleet-wide storage recovery makes every coverage claim unsafe to state. */
async function storageRecoveryActive(): Promise<boolean> {
  const [recovery] = await db.select({ state: juicefsFilesystemRecoveryEpochs.state })
    .from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
  return Boolean(recovery) && recovery!.state !== 'completed';
}

/**
 * SETTLE ONE BARRIER — the whole decision, in one place, so the route and the
 * reconciler cannot drift into two different notions of "proved".
 *
 * Idempotent and safe to run repeatedly. A barrier that is already terminal is
 * returned untouched: a receipt never changes its mind after the fact.
 */
export async function settleVolumeBarrier(barrierId: string): Promise<BarrierRow | null> {
  const [peek] = await db.select().from(volumeBarriers).where(eq(volumeBarriers.id, barrierId)).limit(1) as BarrierRow[];
  if (!peek) return null;
  if (peek.state !== 'pending') return peek;

  const [volume] = await db.select().from(volumes).where(eq(volumes.id, peek.volumeId)).limit(1) as VolumeRow[];
  const recovery = volume ? await storageRecoveryActive() : false;

  const recorded = ((peek.attachments ?? []) as BarrierAttachment[]);
  const hostIds = [...new Set(recorded.map((a) => a.host_id).filter((id): id is string => Boolean(id)))];
  // A missing volume settles as `failed` below and needs no machine evidence.
  const verdicts = volume ? await machineStorageVerdicts(hostIds, rowDriver(volume)) : new Map<string, MachineVerdict>();

  // A recorded attachment that has since completed its detach needed no live
  // machine: an unmount closes and flushes everything the mount held, and the
  // detach only completes after that. Re-read the current states once.
  const attachmentIds = recorded.map((a) => a.attachment_id);
  const live = attachmentIds.length
    ? await db.select({ id: volumeAttachments.id, state: volumeAttachments.state, detachedAt: volumeAttachments.detachedAt })
      .from(volumeAttachments).where(inArray(volumeAttachments.id, attachmentIds))
    : [];
  const currentState = new Map(live.map((a) => [a.id, a]));

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(volumeBarriers)
      .where(eq(volumeBarriers.id, barrierId)).limit(1).for('update') as BarrierRow[];
    if (!row || row.state !== 'pending') return row ?? null;

    const now = new Date();
    const deadline = row.settleDeadlineAt instanceof Date ? row.settleDeadlineAt : new Date(String(row.settleDeadlineAt));
    const expired = now.getTime() >= deadline.getTime();

    const finish = async (state: VolumeBarrierState, reason: VolumeBarrierReason | null, attachments: BarrierAttachment[]) => {
      const [updated] = await tx.update(volumeBarriers).set({
        state,
        reason,
        attachments,
        settledAt: state === 'settled' ? now : null,
        updatedAt: now,
      }).where(and(eq(volumeBarriers.id, barrierId), eq(volumeBarriers.state, 'pending'))).returning() as BarrierRow[];
      return updated ?? row;
    };

    // Positive evidence that the claim can never be made: state it as failed,
    // which is a different thing from "we could not check".
    //
    // Re-read the volume INSIDE the transaction rather than trusting the read
    // above. A restore that commits between the two would otherwise let a
    // receipt settle against a generation that had already been replaced —
    // which is exactly the false `verified` this whole surface exists to stop.
    const [current] = await tx.select().from(volumes).where(eq(volumes.id, row.volumeId)).limit(1) as VolumeRow[];
    if (!current || current.deletedAt) return finish('failed', 'volume_deleted', recorded);
    if (Number(current.generation ?? 1) !== Number(row.generation)) {
      return finish('failed', 'generation_advanced', recorded);
    }

    const evaluated: BarrierAttachment[] = recorded.map((a) => {
      const current = currentState.get(a.attachment_id);
      if (current?.detachedAt) return { ...a, verification: 'confirmed', reason: null };
      const verdict = a.host_id
        ? verdicts.get(a.host_id) ?? { verification: 'unconfirmed' as const, reason: 'machine_unreachable' as const }
        : { verification: 'unconfirmed' as const, reason: 'machine_unreachable' as const };
      return { ...a, verification: verdict.verification, reason: verdict.reason };
    });

    const blocked: VolumeBarrierReason | null = recovery
      ? 'storage_recovery_in_progress'
      : evaluated.find((a) => a.verification === 'unconfirmed')?.reason ?? null;

    if (!blocked) return finish('settled', null, evaluated);
    // Not settled, not failed. Wait inside the window; past it, say uncertain
    // and say why — a timeout is never reported as either outcome.
    if (!expired) {
      await tx.update(volumeBarriers).set({ attachments: evaluated, updatedAt: now })
        .where(and(eq(volumeBarriers.id, barrierId), eq(volumeBarriers.state, 'pending')));
      return { ...row, attachments: evaluated } as BarrierRow;
    }
    return finish('uncertain', blocked ?? 'settle_window_elapsed', evaluated);
  });
}

/**
 * Re-drive barriers a control-plane restart left pending.
 *
 * The receipt is durable before the response is written, so a process that
 * dies between the two loses nothing: this pass picks the row up and reaches
 * the same decision the request would have.
 */
export async function reconcileVolumeBarriers(): Promise<void> {
  const pending = await db.select({ id: volumeBarriers.id }).from(volumeBarriers)
    .where(eq(volumeBarriers.state, 'pending'))
    .orderBy(volumeBarriers.createdAt)
    .limit(100);
  for (const row of pending) {
    try { await settleVolumeBarrier(row.id); }
    catch (error: any) { console.warn(`[barriers] settle ${row.id}: ${error?.message}`); }
  }
}

export type VolumeSyncState = 'verified' | 'verifying' | 'unverified' | 'uncertain' | 'unverifiable';

/**
 * THE SYNC SURFACE.
 *
 * The one rule this function exists to enforce: it reports `verified` if and
 * ONLY if a settled barrier receipt of the volume's CURRENT generation says
 * so. No attachment state, no machine health and no elapsed time can produce
 * that word on their own, and a receipt taken before a restore replaced the
 * volume's contents is reported as superseded rather than as proof.
 */
export async function volumeSyncStatus(volume: VolumeRow) {
  const durability = volumeDurability(volume);
  const generation = Number(volume.generation ?? 1);

  const live = await liveRwAttachments(db, volume.id);
  const hostIds = [...new Set(live.map((a) => a.hostId).filter((id): id is string => Boolean(id)))];
  const verdicts = durability.barrier_supported
    ? await machineStorageVerdicts(hostIds, rowDriver(volume))
    : new Map<string, MachineVerdict>();

  const attachments = live.map((a) => {
    const verdict = a.hostId ? verdicts.get(a.hostId) : undefined;
    const confirmed = verdict?.verification === 'confirmed';
    return {
      attachment_id: a.id,
      sandbox_id: a.sandboxId,
      host_id: a.hostId ?? null,
      mount_path: a.mountPath,
      mode: a.mode,
      state: a.state,
      // The three words, the same three everywhere.
      writes: {
        buffered: 'not-observable',
        durable: confirmed ? 'on-close' : 'unconfirmed',
        replicated: 'unavailable',
      },
      verification: confirmed ? 'confirmed' : 'unconfirmed',
      reason: confirmed ? null : verdict?.reason ?? (durability.barrier_supported ? 'machine_unreachable' : null),
    };
  });

  const [latestSettled] = await db.select().from(volumeBarriers).where(and(
    eq(volumeBarriers.volumeId, volume.id),
    eq(volumeBarriers.state, 'settled'),
  )).orderBy(desc(volumeBarriers.settledAt)).limit(1) as BarrierRow[];

  const [latestAny] = await db.select().from(volumeBarriers)
    .where(eq(volumeBarriers.volumeId, volume.id))
    .orderBy(desc(volumeBarriers.createdAt)).limit(1) as BarrierRow[];

  const [pending] = await db.select().from(volumeBarriers).where(and(
    eq(volumeBarriers.volumeId, volume.id),
    eq(volumeBarriers.state, 'pending'),
  )).orderBy(desc(volumeBarriers.createdAt)).limit(1) as BarrierRow[];

  const current = Boolean(latestSettled) && Number(latestSettled!.generation) === generation;
  const covers = (latestSettled?.covers ?? null) as { accepted_at?: string } | null;

  let state: VolumeSyncState;
  if (!durability.barrier_supported) state = 'unverifiable';
  else if (current) state = 'verified';
  else if (pending) state = 'verifying';
  else if (latestAny && (latestAny.state === 'uncertain' || latestAny.state === 'failed')) state = 'uncertain';
  else state = 'unverified';

  const error = latestAny && (latestAny.state === 'uncertain' || latestAny.state === 'failed') && !current
    ? { code: (latestAny.reason as VolumeBarrierReason | null) ?? 'settle_window_elapsed', barrier_id: latestAny.id, state: latestAny.state }
    : null;

  return {
    volume_id: volume.id,
    generation,
    durability,
    state,
    /** The instant a current-generation receipt proved coverage through. Null
     *  whenever `state` is not `verified` — there is nothing to point at. */
    verified_through: current ? covers?.accepted_at ?? null : null,
    last_settled_barrier: latestSettled
      ? {
        barrier_id: latestSettled.id,
        generation: Number(latestSettled.generation),
        settled_at: iso(latestSettled.settledAt),
        covers_through: covers?.accepted_at ?? null,
        // False means the volume's contents were replaced after this receipt
        // was taken; it proves nothing about what is there now.
        current,
      }
      : null,
    pending_barrier_id: pending?.id ?? null,
    attachments,
    error,
    /** Said in the payload, not only in the docs. */
    caveat: 'a verified state covers writes closed before the receipt was taken; it never means every byte a sandbox has written is present',
  };
}
