// Node share runtime (docs/internal/volume-node-share-plan.md, P1d): the
// control plane side of a volume's node replica and the attachments served
// from it.
//
// A node replica is one read/write mount of a volume on one host, mounted by
// that host's kernel (vold, volume.replica.open/close). Every node
// attachment on that host is a volume_mounts row with share_effective 'node'
// and replica_id set, and no device: the host serves it into the guest over
// nodefs (volume.share.attach/detach). The replica, not the attachment, is
// the commit participant: its commits, intents and reports arrive under the
// replica id as the mount id and its epoch as the generation (vol/hostApi.ts).
//
// Placement: one replica per (volume, host). In P1 a volume has node share on
// at most one host at a time, and a node request on any other host runs
// private (replica_elsewhere). With P2 (volNodeShareXnode for the org, every
// host involved at VOL_V_REPLICA_SYNC) each host opens its own replica, and
// the replicas converge as drive-sync participants: each appends its commits'
// changes to the drive change log and receives the others' through
// volume.logapply and volume.sync (vol/driveLog.ts, vol/driveSync.ts), applied
// into its host filesystem by the host agent. The replica opens with the
// first attachment on its host and closes, with a final commit, when its last
// attachment ends (a reaper closes any the immediate path missed).
//
// Host command contracts:
//   volume.replica.open  {replica: {replicaId, volumeId, orgId, epoch, commit,
//                         baseCommitId, s3Prefix, policy}}
//                     -> {replicaId, epoch, mountpoint, mountedCommitId}
//   volume.replica.close {replicaId, epoch, commit: true} -> {commit}
//   volume.share.attach  {sandboxId, attachmentId, replicaId, volumeId,
//                         mountPath, subPath, readOnly} -> {attachmentId}
//   volume.share.detach  {sandboxId, attachmentId, mountPath, convert?} -> {}
// Boot ops list a node attachment in volMounts as {share: 'node', mountId,
// attachmentId, replicaId, volumeId, orgId, mountPath, subPath, readOnly,
// generation}: no commit, no device.

import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, volumeMounts, volumeNodeReplicas, volumes } from '../db/schema';
import { volLimits, volNodeShareDraining, volNodeShareXnode } from '../config';
import { commitById, refOf } from './commits';
import { headKey, mountKey, notifyVol } from './events';
import { hostVolV } from './fastack';
import { VOL_V_DRIVE_LOG, VOL_V_NODE_REPLICA, VOL_V_REPLICA_SYNC } from './meta';
import { enforceShareFallback, shareColumns, type ShareColumns, type ShareFallback, type ShareMode } from './nodeShare';

type Tx = any;
export type ReplicaRow = typeof volumeNodeReplicas.$inferSelect;

const REPLICA_OPEN_OP = 'volume.replica.open';
const REPLICA_CLOSE_OP = 'volume.replica.close';
export const SHARE_ATTACH_OP = 'volume.share.attach';
export const SHARE_DETACH_OP = 'volume.share.detach';
export const NODE_SHARE_OPS = new Set([REPLICA_OPEN_OP, REPLICA_CLOSE_OP, SHARE_ATTACH_OP, SHARE_DETACH_OP]);

export const newReplicaId = () => `vnr_${ulid()}`;
/** A mount id that names a node replica (the id vold commits and reports under). */
export const isReplicaId = (id: string | null | undefined): id is string => typeof id === 'string' && id.startsWith('vnr_');

// The replica lock, `vol-replica:<volume>`, in two modes.
//
// Exclusive: whatever opens, reopens or closes a replica of the volume
// (placeReplica's open path, releaseReplica). Shared: an attachment joining
// a replica already live on its host (placeReplica's attach path). Attaches
// never wait for one another; each waits only for an open or close of the
// volume in flight, and holds the shared lock to the end of its
// transaction, so a close waits for every attachment row that is not yet
// committed. What it keeps (the invariants the exclusive-only lock kept):
//
// 1. No attachment on a closing or closed replica. releaseReplica, under the
//    exclusive lock, sees every attachment committed before it and closes
//    only an unused replica; an attach that gets its shared lock after a
//    close re-reads the replica under it and finds it closing (fallback
//    replica_closing). The close's completion only moves closing -> closed.
// 2. One live replica per (volume, host), and with P2 off one replica host
//    per volume: only the exclusive open path creates or reopens a replica,
//    and it reads the volume's live replicas again under the lock. The
//    unique index volume_node_replicas_live_volume_host_uq backs it.
// 3. Attach vs volume delete, and vs a fence of a lost host, never relied on
//    this lock: delete is ordered by the volume's rootvol lock and row lock
//    (service.ts deleteVolumeRow, rootVolume.ts), and the fence is one
//    UPDATE whose epoch refuses the old replica's commits (commits.ts
//    givenOf). Both are as they were.
const lockVolume = (tx: Tx, volumeId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol-replica:${volumeId}`}))`);
const lockVolumeShared = (tx: Tx, volumeId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`vol-replica:${volumeId}`}))`);

/** The live replica of a volume on one host, if any (the unique index's row). */
async function liveReplicaOn(tx: Tx, volumeId: string, hostId: string): Promise<ReplicaRow | null> {
  const [r] = await tx.select().from(volumeNodeReplicas)
    .where(and(eq(volumeNodeReplicas.volumeId, volumeId), eq(volumeNodeReplicas.hostId, hostId), isNull(volumeNodeReplicas.closedAt))).limit(1);
  return r ?? null;
}
const attachable = (r: ReplicaRow | null): r is ReplicaRow => !!r && r.state !== 'closing';

/**
 * Take the replica lock a node attachment on `hostId` needs, in the mode
 * placeReplica will: shared when a replica it can join is live there (read
 * without a lock), exclusive when one must be opened. Returns the mode.
 * The two-step order matters: a transaction holding the shared lock cannot
 * then take the exclusive one without deadlocking a second such transaction.
 */
export async function lockReplicaFor(tx: Tx, volumeId: string, hostId: string): Promise<'shared' | 'exclusive'> {
  if (attachable(await liveReplicaOn(tx, volumeId, hostId))) {
    await lockVolumeShared(tx, volumeId);
    return 'shared';
  }
  await lockVolume(tx, volumeId);
  return 'exclusive';
}

async function enqueue(tx: Tx, hostId: string, sandboxId: string | null, op: string, payload: unknown): Promise<string> {
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  return enqueueHostCommand({ hostId, sandboxId, op, payload } as any, tx);
}
async function wake(hostId: string | null | undefined): Promise<void> {
  if (!hostId) return;
  const { wakeHost } = await import('../commandWake');
  wakeHost(hostId);
}


export async function replicaById(id: string, ex: Tx = db): Promise<ReplicaRow | null> {
  const [r] = await ex.select().from(volumeNodeReplicas).where(eq(volumeNodeReplicas.id, id)).limit(1);
  return r ?? null;
}

/** volume.replica.open's payload: the replica at the volume's head, with the commit policy of a whole-volume writer. */
async function replicaOpenPayload(r: ReplicaRow, ex: Tx = db): Promise<Record<string, unknown> | null> {
  const [vol] = await ex.select().from(volumes).where(eq(volumes.id, r.volumeId)).limit(1);
  if (!vol?.headCommitId) return null;
  const head = await commitById(vol.headCommitId, ex);
  if (!head) return null;
  const { mountPolicy, s3PrefixFor } = await import('./mounts');
  const { volumeFormat } = await import('./service');
  const volV = await hostVolV(r.hostId, ex);
  const policy = mountPolicy(r.orgId, volV, false, volumeFormat(vol));
  // A replica is a writable whole-volume drive writer: it appends its
  // closed-file changes to the drive log like any such mount.
  if (vol.syncMode === 'drive' && volV >= VOL_V_DRIVE_LOG) policy.driveLog = true;
  return {
    replica: {
      replicaId: r.id, volumeId: r.volumeId, orgId: r.orgId, epoch: r.epoch,
      commit: refOf(head), baseCommitId: head.id, s3Prefix: s3PrefixFor(r.orgId), policy,
    },
  };
}

type Placement = { replica: ReplicaRow } | { reason: 'replica_elsewhere' | 'replica_closing' | 'replica_host_full' };

/** Live node attachments a replica serves. */
async function replicaAttachments(tx: Tx, r: ReplicaRow): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(volumeMounts)
    .where(and(eq(volumeMounts.volumeId, r.volumeId), eq(volumeMounts.replicaId, r.id), isNull(volumeMounts.unmountedAt)));
  return Number(row?.n ?? 0);
}

/** The live replicas of a volume, every host. */
export async function liveReplicas(volumeId: string, ex: Tx = db): Promise<ReplicaRow[]> {
  return ex.select().from(volumeNodeReplicas)
    .where(and(eq(volumeNodeReplicas.volumeId, volumeId), isNull(volumeNodeReplicas.closedAt)));
}

/**
 * Whether a volume with live replicas on `others` may open one on `hostId`
 * too (P2): node share across nodes is on for the org, and this host and
 * every other replica's host run replicas as sync participants
 * (VOL_V_REPLICA_SYNC). A replica on an older host would never receive the
 * new one's changes until it reopened.
 */
export async function mayReplicateOn(tx: Tx, orgId: string, hostId: string, others: ReplicaRow[]): Promise<boolean> {
  if (!volNodeShareXnode(orgId)) return false;
  for (const h of new Set([hostId, ...others.map((r) => r.hostId)])) {
    if ((await hostVolV(h, tx)) < VOL_V_REPLICA_SYNC) return false;
  }
  return true;
}

/**
 * The replica a node attachment on `hostId` is served from: the volume's live
 * one on this host, a reopened one (epoch + 1) when this host had one before,
 * else a new one (epoch 1). Opening enqueues volume.replica.open in the
 * caller's transaction. One closing here is a fallback reason, and so is a
 * live replica on another host unless the volume may be replicated here too
 * (mayReplicateOn).
 */
export async function placeReplica(tx: Tx, vol: { id: string; orgId: string }, hostId: string): Promise<Placement> {
  if (await lockReplicaFor(tx, vol.id, hostId) === 'shared') {
    // Read again under the lock: a close that held it before us has
    // committed, and this is the state it left.
    const here = await liveReplicaOn(tx, vol.id, hostId);
    if (attachable(here)) return { replica: here };
    // Closing, or closed since: this attach is ordered after that close, when
    // the replica was closing. It cannot open one under a shared lock.
    return { reason: 'replica_closing' };
  }
  const live = await liveReplicas(vol.id, tx);
  const here = live.find((r) => r.hostId === hostId);
  if (here && here.state === 'closing') return { reason: 'replica_closing' };
  if (here) return { replica: here };
  const elsewhere = live.filter((r) => r.hostId !== hostId);
  if (elsewhere.length && !(await mayReplicateOn(tx, vol.orgId, hostId, elsewhere))) {
    // A spill (P4): placement passed the replica's host over because it is at
    // its cap (mounts.ts volumeAffinityHosts). Recorded apart from a plain
    // elsewhere so the fallback breakdown shows when fan-outs outgrow a host.
    const { replicaHostCap } = await import('./mounts');
    const full = (await Promise.all(elsewhere.map((r) => replicaAttachments(tx, r)))).every((n) => n >= replicaHostCap());
    return { reason: full ? 'replica_host_full' : 'replica_elsewhere' };
  }
  const now = new Date();
  const [prev] = await tx.select().from(volumeNodeReplicas)
    .where(and(eq(volumeNodeReplicas.volumeId, vol.id), eq(volumeNodeReplicas.hostId, hostId), isNotNull(volumeNodeReplicas.closedAt)))
    .orderBy(desc(volumeNodeReplicas.updatedAt)).limit(1);
  let r: ReplicaRow;
  if (prev) {
    // The same replica id, one epoch on: anything the old epoch still sends is
    // fenced. Its change-log cursor goes with the old filesystem: the new one
    // opens at head. So does everything the old epoch was given (commits.ts
    // givenBase): the new epoch holds only what it opens at and is handed.
    [r] = await tx.update(volumeNodeReplicas).set({
      epoch: sql`${volumeNodeReplicas.epoch} + 1`, state: 'opening', closedAt: null, mountedCommitId: null, appliedSeq: null, hbAt: null, updatedAt: now,
      openCommitId: null, syncedHeadSeq: null, driveLogReadSeq: null,
    }).where(eq(volumeNodeReplicas.id, prev.id)).returning();
  } else {
    [r] = await tx.insert(volumeNodeReplicas).values({ id: newReplicaId(), volumeId: vol.id, orgId: vol.orgId, hostId, epoch: 1, state: 'opening' }).returning();
  }
  const payload = await replicaOpenPayload(r!, tx);
  if (!payload) throw new Error(`volume ${vol.id} has no head to open a replica at`);
  // What this epoch is given, recorded with it before any host has it: a
  // commit naming a newer base is merged against this one (commits.ts givenBase).
  const opened = (payload.replica as { commit: { commitId: string } }).commit.commitId;
  [r] = await tx.update(volumeNodeReplicas).set({ openCommitId: opened })
    .where(and(eq(volumeNodeReplicas.id, r!.id), eq(volumeNodeReplicas.epoch, r!.epoch))).returning();
  await enqueue(tx, hostId, null, REPLICA_OPEN_OP, payload);
  return { replica: r! };
}

/**
 * shareColumns, and for a mount that runs node its replica: placed (and
 * opened when needed) in the caller's transaction, or a fallback to private
 * with the placement's reason. A fallback the request's `share_fallback`
 * (or the volume's default, nodeShare.ts enforceShareFallback) refuses
 * throws share_unavailable; the caller's transaction then writes nothing.
 */
export async function nodeShareColumns(orgId: string, requested: ShareMode | undefined, ctx: {
  hostId: string | null | undefined; templateId: string | null | undefined;
  vol: { id: string; orgId: string; syncMode: string | null | undefined; name?: string | null }; mountPath: string;
  fallback?: ShareFallback;
}, tx: Tx): Promise<ShareColumns> {
  const cols = await shareColumns(orgId, requested, { hostId: ctx.hostId, templateId: ctx.templateId, syncMode: ctx.vol.syncMode, mountPath: ctx.mountPath }, tx);
  if (cols.shareEffective !== 'node' || !ctx.hostId) return enforceShareFallback(cols, ctx.fallback, ctx.vol, tx);
  const placed = await placeReplica(tx, ctx.vol, ctx.hostId);
  if ('reason' in placed) return enforceShareFallback({ ...cols, shareEffective: 'private', shareFallbackReason: placed.reason }, ctx.fallback, ctx.vol, tx);
  return { ...cols, replicaId: placed.replica.id };
}

/** volume.share.attach's payload for a node attachment row. */
export function shareAttachPayload(row: typeof volumeMounts.$inferSelect): Record<string, unknown> {
  return {
    sandboxId: row.sandboxId, attachmentId: row.id, replicaId: row.replicaId, volumeId: row.volumeId,
    mountPath: row.mountPath, subPath: row.subPath, readOnly: row.readOnly,
    ...(row.required === false ? { optional: true } : {}),
  };
}

/** A node attachment as a boot op lists it in volMounts: no commit, no device. */
export type VolShareMount = {
  share: 'node'; mountId: string; attachmentId: string; replicaId: string; volumeId: string; orgId: string;
  mountPath: string; subPath: string; readOnly: boolean; generation: number;
  /** The caller marked it required: false: a host that cannot serve it boots without it (VolMount.optional). */
  optional?: boolean;
};

function volShareMount(row: typeof volumeMounts.$inferSelect): VolShareMount {
  return {
    share: 'node', mountId: row.id, attachmentId: row.id, replicaId: row.replicaId!, volumeId: row.volumeId, orgId: row.orgId,
    mountPath: row.mountPath, subPath: row.subPath, readOnly: row.readOnly, generation: row.generation,
    ...(row.required === false ? { optional: true } : {}),
  };
}

/**
 * Close a replica that has no live attachment left: state closing, and a
 * volume.replica.close with a final commit to its host. A replica that
 * still serves an attachment, or is already closing, is left alone. Never
 * throws; returns whether a close was sent.
 */
export async function releaseReplica(replicaId: string | null | undefined): Promise<boolean> {
  if (!replicaId) return false;
  try {
    const sent = await db.transaction(async (tx: Tx) => {
      const r0 = await replicaById(replicaId, tx);
      if (!r0) return null;
      await lockVolume(tx, r0.volumeId);
      const r = await replicaById(replicaId, tx);
      if (!r || r.closedAt || (r.state !== 'open' && r.state !== 'opening')) return null;
      const [use] = await tx.select({ id: volumeMounts.id }).from(volumeMounts)
        .where(and(eq(volumeMounts.replicaId, r.id), isNull(volumeMounts.unmountedAt))).limit(1);
      if (use) return null;
      await tx.update(volumeNodeReplicas).set({ state: 'closing', updatedAt: new Date() }).where(eq(volumeNodeReplicas.id, r.id));
      await enqueue(tx, r.hostId, null, REPLICA_CLOSE_OP, { replicaId: r.id, epoch: r.epoch, commit: true });
      return r;
    });
    if (!sent) return false;
    await wake(sent.hostId);
    // A mount waiting for departing writers (the closing replica is one) looks again.
    notifyVol(headKey(sent.volumeId));
    return true;
  } catch (e: any) {
    console.warn(`[vol] release replica ${replicaId}: ${e?.message ?? e}`);
    return false;
  }
}

/** releaseReplica for each distinct replica of these rows. */
export async function releaseReplicasOf(rows: Array<{ replicaId?: string | null }>): Promise<void> {
  for (const id of new Set(rows.map((r) => r.replicaId).filter((x): x is string => !!x))) await releaseReplica(id);
}

/** End a node attachment's row (it is no longer served) and release its replica. */
async function endAttachment(mountId: string, state: 'unmounted' | 'failed', error: string | null): Promise<void> {
  const now = new Date();
  const ended = await db.update(volumeMounts).set({ state, unmountedAt: now, updatedAt: now, error })
    .where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt))).returning({ replicaId: volumeMounts.replicaId, volumeId: volumeMounts.volumeId });
  notifyVol(mountKey(mountId));
  await releaseReplicasOf(ended);
}

// ── command completion ────────────────────────────────────────────────────

type Cmd = { id: string; op: string; hostId: string; sandboxId: string | null; payload: unknown };
type Completion = { status: 'done' | 'failed'; result?: any; errorMessage?: string };

/** The CP's reaction to a node-share host command finishing (vol/hostApi.ts onVolCommandComplete). */
export async function onNodeShareCommandComplete(cmd: Cmd, body: Completion): Promise<void> {
  const p = (cmd.payload ?? {}) as any;
  const r = (body.result ?? {}) as any;
  const now = new Date();
  switch (cmd.op) {
    case REPLICA_OPEN_OP: {
      const id = p.replica?.replicaId as string | undefined;
      const epoch = Number(p.replica?.epoch);
      if (!id || !Number.isFinite(epoch)) return;
      if (body.status === 'done') {
        const got = await db.update(volumeNodeReplicas).set({ state: 'open', mountedCommitId: r.mountedCommitId ?? null, hbAt: now, updatedAt: now })
          .where(and(eq(volumeNodeReplicas.id, id), eq(volumeNodeReplicas.epoch, epoch), eq(volumeNodeReplicas.state, 'opening'), isNull(volumeNodeReplicas.closedAt)))
          .returning({ id: volumeNodeReplicas.id });
        // Opened after the CP closed it (its last attachment left before the
        // open ran): close it again, or it stays mounted on the host for good.
        if (!got.length) {
          const cur = await replicaById(id);
          if (cur && (cur.epoch !== epoch || cur.closedAt || cur.state === 'closing')) {
            await enqueue(db, cmd.hostId, null, REPLICA_CLOSE_OP, { replicaId: id, epoch, commit: true });
            await wake(cmd.hostId);
          }
          return;
        }
        await releaseReplica(id); // nothing attached any more: close it again
        return;
      }
      const failed = await db.update(volumeNodeReplicas).set({ state: 'failed', closedAt: now, updatedAt: now })
        .where(and(eq(volumeNodeReplicas.id, id), eq(volumeNodeReplicas.epoch, epoch), isNull(volumeNodeReplicas.closedAt))).returning({ id: volumeNodeReplicas.id });
      if (!failed.length) return;
      // Nothing can serve its attachments: they end, as a mount whose device never opened does.
      const ended = await db.update(volumeMounts).set({ state: 'failed', unmountedAt: now, updatedAt: now, error: `the volume's node replica did not open: ${body.errorMessage ?? r.code ?? 'unknown error'}`.slice(0, 1000) })
        .where(and(eq(volumeMounts.replicaId, id), isNull(volumeMounts.unmountedAt))).returning({ id: volumeMounts.id });
      for (const m of ended) notifyVol(mountKey(m.id));
      return;
    }
    case REPLICA_CLOSE_OP: {
      const id = p.replicaId as string | undefined;
      const epoch = Number(p.epoch);
      if (!id) return;
      const cur = await replicaById(id);
      if (!cur) return;
      if (body.status === 'done' || r.code === 'replica_fenced') {
        await db.update(volumeNodeReplicas).set({ state: 'closed', closedAt: now, updatedAt: now, lastCommitId: r.commit?.commitId ?? cur.lastCommitId })
          .where(and(eq(volumeNodeReplicas.id, id), eq(volumeNodeReplicas.epoch, epoch), eq(volumeNodeReplicas.state, 'closing'), isNull(volumeNodeReplicas.closedAt)));
      } else if (r.code !== 'commit_failed') {
        // Busy or refused: still mounted on the host. Back to open; the idle
        // reaper closes it again (or a new attachment uses it).
        await db.update(volumeNodeReplicas).set({ state: 'open', updatedAt: now })
          .where(and(eq(volumeNodeReplicas.id, id), eq(volumeNodeReplicas.epoch, epoch), eq(volumeNodeReplicas.state, 'closing'), isNull(volumeNodeReplicas.closedAt)));
      }
      // commit_failed: the replica closed on the host and its overlays keep
      // committing under this epoch; it stays closing until it reports unmounted.
      notifyVol(headKey(cur.volumeId));
      return;
    }
    case SHARE_ATTACH_OP: {
      const mountId = p.attachmentId as string | undefined;
      if (!mountId) return;
      if (body.status === 'done') {
        const [got] = await db.update(volumeMounts).set({ state: 'mounted', error: null, errorCode: null, updatedAt: now })
          .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.state, 'pending'))).returning();
        notifyVol(mountKey(mountId));
        if (got && got.required === false) (await import('./optionalMounts')).emitMountState(got.orgId, got.sandboxId, got.id);
      } else if (!(await (await import('./optionalMounts')).holdAfterHostFailure(mountId, { code: r.code, error: body.errorMessage }))) {
        // An optional attachment is held instead (its replica let go there).
        await endAttachment(mountId, 'failed', (body.errorMessage ?? r.code ?? 'node share attach failed').slice(0, 1000));
      }
      return;
    }
    case SHARE_DETACH_OP: {
      const mountId = p.attachmentId as string | undefined;
      if (!mountId) return;
      if (body.status !== 'done') {
        // Busy (files open in the guest) or refused: still served.
        await db.update(volumeMounts).set({ state: 'mounted', commandId: null, error: body.errorMessage ?? r.code ?? null, updatedAt: now })
          .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.state, 'unmounting')));
        notifyVol(mountKey(mountId));
        return;
      }
      if (p.convert === true) await convertDetachedToPrivate(mountId);
      else await endAttachment(mountId, 'unmounted', null);
      return;
    }
  }
}

// ── drain: node attachments back to private ───────────────────────────────

/**
 * A node attachment whose share the guest has let go (or never had: the
 * sandbox is stopped): the same row becomes a private mount at the same path.
 * It leaves its replica first, so the replica's final commit is a departing
 * writer the private mount waits for. A running sandbox then gets a
 * volume.mount at head; a stopped one mounts it at its next start.
 */
async function convertDetachedToPrivate(mountId: string): Promise<void> {
  const [before] = await db.select({ replicaId: volumeMounts.replicaId }).from(volumeMounts).where(eq(volumeMounts.id, mountId)).limit(1);
  const conv = await db.update(volumeMounts).set({
    shareEffective: 'private', shareFallbackReason: 'draining', replicaId: null, state: 'parked', commandId: null, updatedAt: new Date(),
  }).where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt), eq(volumeMounts.shareEffective, 'node'),
    sql`NOT EXISTS (SELECT 1 FROM volumes sv WHERE sv.id = ${volumeMounts.volumeId} AND sv.fs_type = 'sharedfs')`))
    .returning({ id: volumeMounts.id });
  if (!conv.length) return;
  notifyVol(mountKey(mountId));
  await releaseReplica(before?.replicaId);
  // Off the completion path: it waits for the replica's final commit, which
  // is the host's next command, and the host is waiting on this completion.
  void mountPrivateAfterDrain(mountId);
}

/** Mount a converted (parked, private) row on its running sandbox. */
async function mountPrivateAfterDrain(mountId: string): Promise<void> {
  try {
    const [m] = await db.select().from(volumeMounts).where(eq(volumeMounts.id, mountId)).limit(1);
    if (!m || m.unmountedAt || m.state !== 'parked') return;
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
    if (!vol || vol.deletedAt) return;
    const { waitForDepartingWriters, DEPARTING_WAIT_MS, ensureSubimage, volMountPayload, keepGivenOnRepoint } = await import('./mounts');
    const { volumeFormat } = await import('./service');
    await waitForDepartingWriters({ id: vol.id, name: vol.name }, DEPARTING_WAIT_MS, m.subPath);
    const [fresh] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
    const head = fresh?.headCommitId ? await commitById(fresh.headCommitId) : null;
    if (!fresh || !head) return;
    const ref = m.subPath ? await ensureSubimage(fresh as any, head, m.subPath, 30_000) : refOf(head);
    if (!ref) return; // the next start mounts it
    let hostId: string | null = null;
    await db.transaction(async (tx: Tx) => {
      const [sbx] = await tx.select().from(sandboxes).where(eq(sandboxes.id, m.sandboxId)).limit(1).for('update');
      if (!sbx || sbx.deletedAt || sbx.state !== 'running' || !sbx.hostId) return;
      // A disk past the private cap cannot be hot-plugged: the row stays
      // parked, and the next start mounts it where there is room (mounts.ts).
      const { privateMountCount } = await import('./nodeShareMove');
      const max = volLimits(sbx.orgId).volMaxMountsPerSandbox;
      if (await privateMountCount(sbx.id, tx) > max) {
        await tx.update(volumeMounts).set({ error: `no room: the sandbox already has ${max} private mounts`, updatedAt: new Date() }).where(eq(volumeMounts.id, m.id));
        return;
      }
      const [updated] = await tx.update(volumeMounts).set({
        ...keepGivenOnRepoint(), state: 'pending', hostId: sbx.hostId, generation: sql`${volumeMounts.generation} + 1`, baseCommitId: head.id,
        mountedCommitId: ref.commitId, deviceId: null, serial: null, openedDurability: null, error: null, updatedAt: new Date(),
      }).where(and(eq(volumeMounts.id, m.id), eq(volumeMounts.state, 'parked'), isNull(volumeMounts.unmountedAt))).returning();
      if (!updated) return;
      const cmd = await enqueue(tx, sbx.hostId, sbx.id, 'volume.mount', { sandboxId: sbx.id, mount: volMountPayload(updated, ref, await hostVolV(sbx.hostId, tx), fresh.syncMode, volumeFormat(fresh), undefined, fresh.forkedFromVolumeId != null) });
      await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, m.id));
      hostId = sbx.hostId;
    });
    await wake(hostId);
  } catch (e: any) {
    console.warn(`[vol] drain: private mount of ${mountId}: ${e?.message ?? e}`);
  }
}

const DRAIN_BATCH = 200;
const SETTLED_STOPPED = ['stopped', 'paused', 'archived', 'failed-start'];

/**
 * flags.vol_node_share_drain (or an admin's `force`): every live node
 * attachment becomes private. A running sandbox's share is detached in the
 * guest first (volume.share.detach {convert: true}); its completion converts
 * the row and mounts it privately. A settled stopped sandbox's row converts
 * in place and mounts at the next start. Sandboxes between states are left
 * for the next pass. Idempotent: one already detaching is skipped.
 */
export async function reconcileNodeShareDrain(opts: { force?: boolean; volumeId?: string } = {}): Promise<{ detaching: number; converted: number }> {
  const out = { detaching: 0, converted: 0 };
  if (!opts.force && !volNodeShareDraining()) return out;
  const rows = await db.select({ m: volumeMounts, sState: sandboxes.state, sHost: sandboxes.hostId, sDeleted: sandboxes.deletedAt })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .where(and(eq(volumeMounts.shareEffective, 'node'), isNull(volumeMounts.unmountedAt),
      // A shared volume's attachment (vol/sharedfs.ts) has no replica and no
      // private form: draining node share never converts it.
      sql`NOT EXISTS (SELECT 1 FROM volumes sv WHERE sv.id = ${volumeMounts.volumeId} AND sv.fs_type = 'sharedfs')`,
      opts.volumeId ? eq(volumeMounts.volumeId, opts.volumeId) : sql`true`))
    .limit(DRAIN_BATCH);
  const woken = new Set<string>();
  for (const { m, sState, sHost, sDeleted } of rows) {
    try {
      if (m.state === 'unmounting') continue; // a detach (maybe ours) is running
      if (sState === 'running' && sHost && !sDeleted && m.state === 'mounted') {
        const sent = await db.transaction(async (tx: Tx) => {
          const moved = await tx.update(volumeMounts).set({ state: 'unmounting', updatedAt: new Date() })
            .where(and(eq(volumeMounts.id, m.id), eq(volumeMounts.state, 'mounted'), isNull(volumeMounts.unmountedAt))).returning({ id: volumeMounts.id });
          if (!moved.length) return false;
          const id = await enqueue(tx, sHost, m.sandboxId, SHARE_DETACH_OP, { sandboxId: m.sandboxId, attachmentId: m.id, mountPath: m.mountPath, convert: true });
          await tx.update(volumeMounts).set({ commandId: id }).where(eq(volumeMounts.id, m.id));
          return true;
        });
        if (sent) { out.detaching++; woken.add(sHost); }
        continue;
      }
      if (!sDeleted && sState && !SETTLED_STOPPED.includes(sState)) continue; // between states
      const conv = await db.update(volumeMounts).set({ shareEffective: 'private', shareFallbackReason: 'draining', replicaId: null, updatedAt: new Date() })
        .where(and(eq(volumeMounts.id, m.id), eq(volumeMounts.state, m.state), eq(volumeMounts.shareEffective, 'node'), isNull(volumeMounts.unmountedAt)))
        .returning({ id: volumeMounts.id });
      if (!conv.length) continue;
      out.converted++;
      notifyVol(mountKey(m.id));
      await releaseReplica(m.replicaId);
    } catch (e: any) {
      console.warn(`[vol] drain ${m.id}: ${e?.message ?? e}`);
    }
  }
  for (const h of woken) await wake(h);
  return out;
}

// ── reaper ────────────────────────────────────────────────────────────────

/**
 * The backstop for every path that ends attachments without releasing their
 * replica (a reaper ending a deleted sandbox's rows, a lost completion): a
 * live replica with no live attachment for a minute closes. A close that
 * never completed (its command failed with the agent) is sent again.
 */
export async function reapIdleReplicas(): Promise<number> {
  const idle = await db.execute(sql`
    SELECT r.id FROM volume_node_replicas r
     WHERE r.closed_at IS NULL AND r.state IN ('open', 'opening') AND r.updated_at < now() - interval '1 minute'
       AND NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.replica_id = r.id AND m.unmounted_at IS NULL)
     LIMIT 200
  `) as Array<{ id: string }>;
  let n = 0;
  for (const r of idle) if (await releaseReplica(r.id)) n++;
  // Not to a lost host: it cannot answer, and the close was sent to it again
  // every ten minutes for good (which also kept the replica reading as a
  // departing writer). One that comes back is sent it again.
  const stuck = await db.execute(sql`
    SELECT r.id, r.host_id, r.epoch FROM volume_node_replicas r
     WHERE r.closed_at IS NULL AND r.state = 'closing' AND r.updated_at < now() - interval '10 minutes'
       AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.id = r.host_id AND h.state = 'lost')
       AND NOT EXISTS (SELECT 1 FROM host_commands c WHERE c.host_id = r.host_id AND c.op = ${REPLICA_CLOSE_OP}
         AND c.status IN ('pending', 'in_progress') AND c.payload->>'replicaId' = r.id)
     LIMIT 50
  `) as Array<{ id: string; host_id: string; epoch: number }>;
  for (const r of stuck) {
    await db.transaction(async (tx: Tx) => {
      await tx.update(volumeNodeReplicas).set({ updatedAt: new Date() }).where(eq(volumeNodeReplicas.id, r.id));
      await enqueue(tx, r.host_id, null, REPLICA_CLOSE_OP, { replicaId: r.id, epoch: Number(r.epoch), commit: true });
    });
    await wake(r.host_id);
  }
  return n;
}

/**
 * The open (or opening) replicas of hosts declared lost are fenced: closed,
 * in the state the replica table keeps for "its epoch may no longer commit".
 * Their attachments were marked lost with the host's other mounts
 * (markHostMountsLost): the uncommitted data went with the host, and a node
 * attachment is never revived when it comes back (hostVolSave), so neither is
 * its replica; anything it later sends under that epoch is mount_fenced.
 * Left open, the replica held its (volume, host) slot and, once its
 * attachments ended, was closed by the idle reaper with a close sent to the
 * dead host every ten minutes for good. A closing one is left as it is: like
 * an unflushed mount, its last writes may still be on that host's overlay,
 * and a host that only reboots drains them.
 */
export async function fenceLostHostReplicas(): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE volume_node_replicas r SET state = 'fenced', closed_at = now(), updated_at = now()
      FROM hosts h
     WHERE h.id = r.host_id AND h.state = 'lost' AND r.closed_at IS NULL AND r.state IN ('opening', 'open')
    RETURNING r.id, r.volume_id, r.host_id
  `) as unknown as Array<{ id: string; volume_id: string; host_id: string }>;
  for (const r of rows) console.warn(`[vol] node replica ${r.id} (volume ${r.volume_id}) fenced: its host ${r.host_id} is lost`);
  for (const v of new Set(rows.map((r) => r.volume_id))) notifyVol(headKey(v));
  return rows.length;
}

/** Live replicas' commits, pinned against retention (vol/gc.ts pinnedCommitIds). */
export async function replicaPinnedCommits(volumeId: string): Promise<string[]> {
  // open_commit_id too: a replica's commits are merged against it (commits.ts givenBase).
  const rows = await db.select({ m: volumeNodeReplicas.mountedCommitId, l: volumeNodeReplicas.lastCommitId, o: volumeNodeReplicas.openCommitId })
    .from(volumeNodeReplicas).where(and(eq(volumeNodeReplicas.volumeId, volumeId), isNull(volumeNodeReplicas.closedAt)));
  return rows.flatMap((r: { m: string | null; l: string | null; o: string | null }) => [r.m, r.l, r.o]).filter((x: string | null): x is string => !!x);
}

/**
 * A node attachment in a boot op (vol/mounts.ts volMountsForCommand). On the
 * replica's host it stays node: re-pointed to pending, listed with no device.
 * Anywhere else (a start or restore on another host) it is placed again, which
 * opens a replica on the new host when the volume has none live elsewhere;
 * when that is not possible the row becomes private in place, and the caller
 * mounts it as any private mount (its old replica is closed by the idle reaper).
 */
export async function nodeBootEntry(tx: Tx, row: typeof volumeMounts.$inferSelect, hostId: string, op: string): Promise<{ share: VolShareMount } | { row: typeof volumeMounts.$inferSelect }> {
  // A fresh create's row, written pending on this host with its replica. A
  // parked row a stop left (a root-volume start's sandbox.create) is placed
  // again below, like a start's: its replica may be on its last host.
  if (op === 'sandbox.create' && row.replicaId && row.state === 'pending' && row.hostId === hostId) return { share: volShareMount(row) };
  const r = row.replicaId ? await replicaById(row.replicaId, tx) : null;
  let replicaId: string | null = null;
  let reason: string | null = null;
  if (r && !r.closedAt && r.hostId === hostId && r.state !== 'closing') replicaId = r.id;
  else if (volNodeShareDraining()) reason = 'draining';
  else if ((await hostVolV(hostId, tx)) < VOL_V_NODE_REPLICA) reason = 'host_too_old';
  else {
    const [vol] = await tx.select({ id: volumes.id, orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, row.volumeId)).limit(1);
    const placed = vol ? await placeReplica(tx, vol, hostId) : { reason: 'replica_elsewhere' as const };
    if ('replica' in placed) replicaId = placed.replica.id;
    else reason = placed.reason;
  }
  const now = new Date();
  if (replicaId) {
    const [updated] = await tx.update(volumeMounts).set({ state: 'pending', hostId, replicaId, error: null, updatedAt: now })
      .where(eq(volumeMounts.id, row.id)).returning();
    return { share: volShareMount(updated) };
  }
  const [updated] = await tx.update(volumeMounts).set({ shareEffective: 'private', shareFallbackReason: reason, replicaId: null, updatedAt: now })
    .where(eq(volumeMounts.id, row.id)).returning();
  return { row: updated };
}
