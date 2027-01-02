// Optional mounts, the life-cycle half (vol/mountHolds.ts is the decision).
//
// A mount a create or attach marked `required: false` never fails that
// request. When it cannot be prepared (vol/mounts.ts prepareMountSet) or its
// host cannot attach it (a boot, a volume.mount, a volume.share.attach), it is
// HELD: its row stays live with retry_at set and no device, state 'pending'
// (retried with backoff) or 'failed' (retried when the volume's head
// changes), error_code and error saying why.
//
// The retry loop (retryHeldMounts, every 5 s on the region leader) takes the
// held mounts of running sandboxes that are due, prepares each again, and
// attaches it through the same path a hot attach takes: one transaction under
// the sandbox's row lock that re-reads the row, decides the share, writes the
// new generation and enqueues the host command. From then on it is an ordinary
// pending mount; the command's completion makes it mounted, or holds it again.
//
// A held mount is never part of a boot (volMountsForCommand skips it): its
// share is not decided and it has no image. A stop parks it like any mount; a
// start makes it due, and the loop attaches it once the sandbox runs.
//
// Every transition of an optional mount fires the sandbox.volume_mount_updated
// webhook with the mount as GET /v1/sandboxes/:id/volumes shows it.

import { and, eq, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes, volumeMounts } from '../db/schema';
import { volLimits } from '../config';
import { VolConflict } from './commits';
import { resolveVolume, volumeFormat } from './service';
import { mountKey, notifyVol } from './events';
import { createPhaseClock } from '../createPhaseClock';
import { classifyMountFailure, holdBackoffMs, withHoldCode, type HoldDecision } from './mountHolds';
import {
  assertMountedImagesCurrent, hostCanMount, hostServesSharedfs, hostVolFacts, isHeld, mountedImages, mountsWithNames, OPTIONAL_DEPARTING_WAIT_MS,
  optionalSubimageWaitMs, prepareOne, privateMountRefusal, runsPrivate, volMountPayload, type HeldRequest, type MountRow, type MountSpec,
} from './mounts';
import type { ShareMode } from './nodeShare';
import { fenceSql, type MountFence } from './volumeMountState';

type Tx = any;

/** Optional-mount transitions in this process (the /metrics scrape). */
export const optionalMountStats = { held: 0, retried: 0, attached: 0, hostFailed: 0 };

/** How many held mounts one tick takes, and how many it prepares at once. */
const RETRY_BATCH = 64;
const RETRY_CONCURRENCY = 8;
/**
 * A claimed row is not due again for this long: a CP that dies mid-retry
 * leaves it to the next tick after the lease, never to a hot loop.
 */
const CLAIM_LEASE_S = 120;
/** The volume's one writer closed it less than a minute ago: a sandbox that replaces that one comes before a held mount. */
const justClosed = (volumeId: SQL) => sql`EXISTS (SELECT 1 FROM volume_mounts e
  WHERE e.volume_id = ${volumeId} AND (e.mount_path = '/' OR e.exclusive) AND e.unmounted_at > now() - interval '1 minute')`;

/** Fire the mount's webhook (never throws, never waits). */
export function emitMountState(orgId: string, sandboxId: string, mountId: string): void {
  void (async () => {
    const [mount] = await mountsWithNames(eq(volumeMounts.id, mountId));
    if (!mount) return;
    const { fireWebhook } = await import('../webhookEmitter');
    fireWebhook(orgId, 'sandbox.volume_mount_updated', { sandbox_id: sandboxId, mount });
  })().catch(() => {});
}

/** The fields a hold writes, from its decision and the attempts already taken. */
function holdSet(d: HoldDecision, attempts: number, request: HeldRequest, headCommitId: string | null | undefined) {
  const now = Date.now();
  return {
    state: d.state, errorCode: d.code, error: d.error,
    errorDetail: { ...d.detail, ...(headCommitId ? { head_commit_id: headCommitId } : {}), request },
    // A failed hold is due at once, and the loop takes it only when its head
    // or cap changed; a pending one after the backoff step.
    retryAt: new Date(now + (d.state === 'pending' ? holdBackoffMs(attempts) : 0)), attempts,
    updatedAt: new Date(now),
  };
}

/** What a held row kept of its request (heldRowValues). */
const requestOf = (m: Pick<MountRow, 'errorDetail'>): HeldRequest => {
  const r = ((m.errorDetail ?? {}) as Record<string, unknown>).request;
  return r && typeof r === 'object' ? r as HeldRequest : {};
};

/**
 * A host could not attach an optional mount (its boot left it out, its
 * volume.mount or volume.share.attach failed, or it reported it failed):
 * the mount is held pending for the retry loop instead of ended. True when
 * the row was optional and is now held; false for a required mount (the
 * caller ends it, and its request fails), a mount already ended, or a
 * deleted sandbox. A required mount the retry loop attached (attempts > 0:
 * it was held before) has no request waiting for it: held again too.
 * Its device, share and replica are let go: the next attach decides them
 * again. Only while the row is still the attempt that failed (`tried`): the
 * answer can be late, and a start since then gave the row a newer device,
 * which a hold would hide from everything that counts the volume's mounts.
 */
export async function holdAfterHostFailure(mountId: string, f: { code?: string | null; error?: string | null }, tried: MountFence = {}): Promise<boolean> {
  const still = and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt), ...fenceSql(tried));
  const [row] = await db.select({ m: volumeMounts, deleted: sql<boolean>`(${sandboxes.id} IS NULL OR ${sandboxes.deletedAt} IS NOT NULL)` })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId)).where(still).limit(1);
  // A detach in flight owns the row (hostApi volume.mount): its completion ends it.
  if (!row || (row.m.required !== false && !row.m.attempts) || row.deleted || row.m.state === 'unmounting') return false;
  const code = f.code && /^[a-z0-9_]{1,64}$/.test(f.code) ? f.code : 'attach_failed';
  // A guest built before volumes cannot mount anything, and no retry changes
  // the guest: held failed once and never retried (retry_at null), with the fix
  // in the message. prod saw ~2,100 retries a week from ~18 such sandboxes.
  // So is a guest whose agent predates shared volumes (vol/sharedfs.ts GUEST_LACKS_SHARE).
  const noShare = code === 'template_lacks_shared_volume_support';
  const noSupport = code === 'template_lacks_volume_support' || noShare;
  const d: HoldDecision = noShare
    ? { state: 'failed', code, error: (await import('./sharedfs')).GUEST_LACKS_SHARE_MSG, detail: {} }
    : noSupport
    ? { state: 'failed', code, error: "this sandbox's template was built before volumes were available; build a new template from any image and create the sandbox from it", detail: {} }
    : { state: 'pending', code, error: String(f.error ?? 'the host could not attach the mount').slice(0, 1000), detail: {} };
  const attempts = Number(row.m.attempts ?? 0) + 1;
  const [got] = await db.update(volumeMounts).set({
    ...holdSet(d, attempts, requestOf(row.m), null), ...(noSupport ? { retryAt: null } : {}), deviceId: null, serial: null, commandId: null,
    shareEffective: null, shareFallbackReason: null, replicaId: null,
  }).where(and(still, ne(volumeMounts.state, 'unmounting'))).returning({ id: volumeMounts.id });
  if (!got) return false;
  optionalMountStats.hostFailed++;
  console.warn(`[vol] optional mount ${mountId} (${row.m.mountPath} on ${row.m.sandboxId}) held ${d.state} after its host failed it: ${code}: ${d.error}`);
  notifyVol(mountKey(mountId));
  emitMountState(row.m.orgId, row.m.sandboxId, mountId);
  return true;
}

/**
 * One tick of the retry loop: claim the held mounts of running sandboxes that
 * are due and try each again. Due: a pending hold whose retry_at passed; a
 * failed hold whose volume has a new head since it failed, or one held
 * as sub_path_too_large (nothing refuses a mount for its folder's size any
 * more: those rows mount at their next try); any hold whose volume was
 * deleted (it ends failed). Claimed with SKIP LOCKED and a lease, so two
 * leaders for a moment never retry one mount twice. Not when its volume was
 * just closed by its one writer (justClosed).
 */
export async function retryHeldMounts(): Promise<{ claimed: number; attached: number }> {
  const claimed = await db.execute(sql`
    WITH due AS (
      SELECT m.id FROM volume_mounts m
        JOIN sandboxes s ON s.id = m.sandbox_id
        JOIN volumes v ON v.id = m.volume_id
       WHERE m.retry_at IS NOT NULL AND m.unmounted_at IS NULL AND m.retry_at <= now()
         AND s.deleted_at IS NULL AND s.state = 'running' AND s.host_id IS NOT NULL
         AND NOT ${justClosed(sql`m.volume_id`)}
         AND (m.state = 'pending' OR v.deleted_at IS NOT NULL
           OR (m.state = 'failed' AND (v.head_commit_id IS DISTINCT FROM (m.error_detail->>'head_commit_id')
             OR m.error_code = 'sub_path_too_large')))
       ORDER BY m.retry_at LIMIT ${RETRY_BATCH}
       FOR UPDATE OF m SKIP LOCKED)
    UPDATE volume_mounts m SET retry_at = now() + make_interval(secs => ${CLAIM_LEASE_S})
      FROM due WHERE m.id = due.id
    RETURNING m.id
  `) as Array<{ id: string }>;
  if (!claimed.length) return { claimed: 0, attached: 0 };
  let attached = 0;
  const ids = claimed.map((r) => r.id);
  for (let i = 0; i < ids.length; i += RETRY_CONCURRENCY) {
    const done = await Promise.all(ids.slice(i, i + RETRY_CONCURRENCY).map((id) => retryHeld(id).catch((e) => {
      console.warn(`[vol] optional mount ${id}: retry failed: ${(e as Error)?.message ?? e}`);
      return false;
    })));
    attached += done.filter(Boolean).length;
  }
  return { claimed: claimed.length, attached };
}

/** The spec a held row asks for, as the caller gave it. */
function specOfHeld(m: MountRow): MountSpec {
  const req = requestOf(m);
  const share = m.shareRequested === 'node' || m.shareRequested === 'private' ? m.shareRequested as ShareMode : undefined;
  return {
    mountPath: m.mountPath, volume: m.volumeId, readOnly: m.readOnly, subdir: m.subPath, required: false,
    ...(req.ref ? { ref: req.ref } : {}), ...(share ? { share } : {}), ...(req.share_fallback ? { shareFallback: req.share_fallback } : {}),
  };
}

/**
 * Try one held mount again: prepare it, then attach it through the attach
 * path. True when a host command now owns it; otherwise it is held again
 * with its next retry time (or ended, when its sandbox or volume is gone).
 */
async function retryHeld(mountId: string): Promise<boolean> {
  const [m] = await db.select().from(volumeMounts).where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt))).limit(1) as MountRow[];
  if (!m || !isHeld(m)) return false;
  const [sbx] = await db.select({ state: sandboxes.state, hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt, templateId: sandboxes.templateId })
    .from(sandboxes).where(eq(sandboxes.id, m.sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt || sbx.state !== 'running' || !sbx.hostId) return false;
  optionalMountStats.retried++;
  const spec = specOfHeld(m);
  const vol = await resolveVolume(m.orgId, m.volumeId);
  if (!vol) {
    // Deleted under its hold: nothing to retry, ever.
    await rehold(m, { state: 'failed', code: 'volume_not_found', error: `volume ${m.volumeId} no longer exists`, detail: {} }, null, { final: true });
    return false;
  }
  try {
    const { hostVolV } = await import('./fastack');
    const { DRIVE_SYNC_MIN_VOL_V } = await import('./driveSync');
    // An attach to a running box may open behind its head only on a host
    // that runs volume.sync: the catch-up is sent when it reports mounted.
    const volV = await hostVolV(sbx.hostId);
    const prepared = await prepareOne(m.orgId, spec, Date.now() + OPTIONAL_DEPARTING_WAIT_MS, {
      subimageWaitMs: optionalSubimageWaitMs(), mayCreateSubdirs: requestOf(m).create_subdirs === true,
      openBehindHead: volV >= DRIVE_SYNC_MIN_VOL_V, optional: true,
    }, createPhaseClock());
    if (!(await hostCanMount(sbx.hostId, prepared.vol.storageConfigFingerprint))) {
      throw withHoldCode(new VolConflict(409, 'conflict', "this sandbox's host cannot mount this volume; a stop and start moves it to one that can"), 'host_cannot_mount');
    }
    if (prepared.sharedfs && !hostServesSharedfs(await hostVolFacts(sbx.hostId))) {
      throw withHoldCode(new VolConflict(503, 'sharedfs_unavailable', "this sandbox's host does not serve Drives right now"), 'host_cannot_mount');
    }
    if (prepared.sharedfs) {
      // A guest that cannot mount shares never will: held failed for good.
      const sfs = await import('./sharedfs');
      if (!(await sfs.guestCanShare(m.sandboxId, sbx.templateId))) {
        await rehold(m, { state: 'failed', code: sfs.GUEST_LACKS_SHARE, error: sfs.GUEST_LACKS_SHARE_MSG, detail: {} }, null, { final: true });
        return false;
      }
    }
    const { shareColumns } = await import('./nodeShare');
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    const hostId = sbx.hostId;
    const sent = await db.transaction(async (tx: Tx) => {
      const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, m.sandboxId)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.state !== 'running' || locked.hostId !== hostId) return false;
      // The volume before its mount row, as whatever locks both takes them
      // (a move that changes its type, a rewind); assertAttachBeside reads it.
      await tx.execute(sql`SELECT 1 FROM volumes WHERE id = ${prepared.vol.id} FOR KEY SHARE`);
      const [cur] = await tx.select().from(volumeMounts).where(eq(volumeMounts.id, m.id)).limit(1).for('update') as MountRow[];
      if (!cur || cur.unmountedAt || !isHeld(cur) || (cur.state !== 'pending' && cur.state !== 'failed')) return false;
      // The one-writer checks a hot attach makes, under the same lock.
      await (await import('./rootVolume')).assertAttachBeside(tx, prepared.vol, { pinned: !!prepared.pinnedCommitId });
      // Claimed while a one-writer mount had the volume, and that one closed since: it goes on waiting, until its lease runs out.
      const [closed] = await tx.execute(sql`SELECT ${justClosed(sql`${prepared.vol.id}`)} AS just`) as any[];
      if (closed.just) return false;
      // The image it was prepared with is still its version's, read as an
      // attach reads it (mounts.ts mountedImages): the held row names no
      // version, so a redaction does not see it as a blocker until this
      // transaction gives it one.
      await assertMountedImagesCurrent(tx, mountedImages([prepared]));
      const sfs = prepared.sharedfs ? await import('./sharedfs') : null;
      if (sfs) await sfs.admitSharedfsWriter(tx, prepared.vol.id, prepared.readOnly, [m.id]);
      const share = sfs ? { ...sfs.SHAREDFS_SHARE_COLUMNS } : shareColumns(spec.share);
      if (runsPrivate(share)) {
        const live = await tx.select().from(volumeMounts).where(and(eq(volumeMounts.sandboxId, m.sandboxId), isNull(volumeMounts.unmountedAt))) as MountRow[];
        const max = volLimits(m.orgId).volMaxMountsPerSandbox;
        if (live.filter((r) => r.id !== m.id && !isHeld(r) && runsPrivate(r)).length >= max) throw privateMountRefusal(max);
      }
      const [row] = await tx.update(volumeMounts).set({
        state: 'pending', hostId, generation: cur.generation + 1, baseCommitId: sfs ? null : prepared.baseCommitId, mountedCommitId: sfs ? null : prepared.commit.commitId,
        pinnedCommitId: prepared.pinnedCommitId ?? null, subCurrentCommitId: null, openedDurability: null, ...share,
        retryAt: null, errorCode: null, error: null, errorDetail: { request: requestOf(cur) }, attempts: cur.attempts + 1, updatedAt: new Date(),
        // It has the volume from here on, behind every one-writer mount that had it while this one waited
        // (commits.ts keptLateSave): dated under the lock that lets such a mount in only alone.
        createdAt: sql`clock_timestamp()`,
      }).where(eq(volumeMounts.id, m.id)).returning() as MountRow[];
      const cmd = sfs
        ? await enqueueHostCommand({ hostId, sandboxId: m.sandboxId, op: sfs.SHARE_ATTACH_OP, payload: sfs.sharedfsAttachPayload(row!) } as any, tx)
        : await enqueueHostCommand({ hostId, sandboxId: m.sandboxId, op: 'volume.mount', payload: { sandboxId: m.sandboxId, mount: volMountPayload(row!, prepared.commit, volV, prepared.vol.syncMode, volumeFormat(prepared.vol), undefined, prepared.vol.forkedFromVolumeId != null) } } as any, tx);
      await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, m.id));
      return true;
    });
    if (!sent) return false;
    const { wakeHost } = await import('../commandWake');
    wakeHost(hostId);
    optionalMountStats.attached++;
    console.log(`[vol] optional mount ${m.id} (${m.mountPath} on ${m.sandboxId}) attached after ${m.attempts + 1} attempt(s); was ${m.errorCode ?? 'held'}`);
    notifyVol(mountKey(m.id));
    emitMountState(m.orgId, m.sandboxId, m.id);
    return true;
  } catch (e) {
    await rehold(m, classifyMountFailure(e), vol.headCommitId);
    return false;
  }
}

/**
 * Hold a row again after a retry failed: the next retry after one more
 * backoff step. `final`: nothing will ever clear it (its volume is gone).
 */
async function rehold(m: MountRow, d: HoldDecision, headCommitId: string | null, opts: { final?: boolean } = {}): Promise<void> {
  const attempts = Number(m.attempts ?? 0) + 1;
  const set = holdSet(d, attempts, requestOf(m), headCommitId);
  const [got] = await db.update(volumeMounts).set(opts.final ? { ...set, retryAt: null } : set)
    .where(and(eq(volumeMounts.id, m.id), isNull(volumeMounts.unmountedAt), sql`${volumeMounts.retryAt} IS NOT NULL`))
    .returning({ id: volumeMounts.id });
  if (!got) return;
  if (d.state !== m.state || d.code !== m.errorCode) {
    console.warn(`[vol] optional mount ${m.id} (${m.mountPath} on ${m.sandboxId}) held ${d.state}: ${d.code}: ${d.error}`);
    emitMountState(m.orgId, m.sandboxId, m.id);
  }
  notifyVol(mountKey(m.id));
}

/**
 * Optional mounts a create or attach just held, as the response shows them:
 * counted, logged and announced. One with no row (id null: its volume did not
 * resolve) is only counted and logged.
 */
export function announceHolds(orgId: string, sandboxId: string, mounts: Array<{ id: string | null; mount_path: string; required: boolean; code: string | null; state: string }>): void {
  for (const m of mounts) {
    if (m.required || !m.code || (m.state !== 'pending' && m.state !== 'failed')) continue;
    optionalMountStats.held++;
    console.warn(`[vol] optional mount ${m.id ?? '(no row)'} (${m.mount_path} on ${sandboxId}) held ${m.state}: ${m.code}`);
    if (m.id) emitMountState(orgId, sandboxId, m.id);
  }
}

