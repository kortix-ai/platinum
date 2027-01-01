// Runners as compute: named caches. A runner VM made through POST /v1/sandboxes
// { runner: { caches: [{ tag, path }] } } mounts, at each path, its OWN copy of
// the org's cache `tag`. Nothing the VM writes reaches the cache until its
// owner says the work succeeded:
//
//   POST /v1/sandboxes/:id/runner/finish { success: true }
//     the VM stops writing cleanly (finishRunner: the clean-stop marker at each
//     copy's root, a sync, then the filesystem frozen), its copies are marked
//     succeeded, and the VM is deleted. Once the VM's mount has saved its last
//     writes, the sweep makes each copy the cache's next version: the last
//     writer wins, by finish time, whole (sticky.ts promote).
//   { success: false }, a delete without finish, or the TTL deleting the VM
//     every copy is discarded; the cache keeps the version it had.
//
// It is the GitHub runners' sticky disk machinery (runners/sticky.ts), not a
// second one: each (org, tag) is a runner_sticky_disks row (repo API_CACHE_REPO,
// key = tag), each VM's copy a runner_sticky_leases row and an ordinary block
// volume of the org (stickyVolumes.ts), and promote, the clean-stop check and
// the discard drain are sticky.ts's own. What differs is only who decides: a
// GitHub copy is judged by its job's conclusion, event and branch; a named
// cache's by its owner's finish call.

import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, volumes } from '../db/schema';
import { runnerStickyDisks, runnerStickyLeases } from './schema';
import {
  API_CACHE_REPO, CLEAN_STOP, LEASE_STALE_MS, cleanStopRefusal, deleteDisk, drainDiscards, leaseVolumeName, promote, setLease, type StickyVolumes,
} from './sticky';
import { stickyVolumes } from './stickyVolumes';
import { VOL_GROW_MAX_GIB, VOL_SIZE_CLASSES_GIB, volLimits } from '../config';

/** A cache tag: what the API names a cache by. */
export const CACHE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/** Caches one runner VM may mount. */
export const MAX_CACHES_PER_RUNNER = 8;
/** Copies (forking or leased) of the org's named caches alive at once: each is a volume against the org's limits. */
export const MAX_OPEN_API_COPIES = 64;
/** How often the leader settles the copies of runner VMs that are gone. */
export const API_CACHE_SWEEP_MS = 15_000;
/** Copies settled per pass, and orgs whose discards are drained per pass. */
export const SETTLE_BATCH = 500;
export const DRAIN_ORGS = 50;

export class CacheError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 429 | 503, readonly code: string, message: string) { super(message); }
}

export type CacheRequest = { tag: string; path: string; size_gb?: number };

/**
 * The size (GiB) a copy asked for with size_gb is made at: the smallest volume
 * size class that holds it (config.ts VOL_SIZE_CLASSES_GIB), never past what a
 * volume grows to (VOL_GROW_MAX_GIB) or the org's per-volume limit
 * (volLimits volMaxGiB). Undefined without size_gb: the volume layer's own
 * size for a new volume or a fork. A volume cannot grow while it is mounted,
 * so this is all the room a runner's first session on the copy gets.
 */
export function cacheSizeGiB(orgId: string, sizeGb: number | undefined): number | undefined {
  if (sizeGb === undefined) return undefined;
  const ceiling = Math.min(volLimits(orgId).volMaxGiB, VOL_GROW_MAX_GIB);
  const cls = VOL_SIZE_CLASSES_GIB.find((c) => c >= sizeGb && c <= VOL_GROW_MAX_GIB);
  if (cls === undefined || cls > ceiling) {
    throw new CacheError(400, 'cache_size_over_limit',
      `a cache of ${sizeGb} GiB is over this organization's volume size limit (${ceiling} GiB)`);
  }
  return cls;
}
export type CacheCopy = {
  leaseId: string; tag: string; path: string;
  /** The copy this VM mounts. */
  forkVolumeId: string;
  /** The cache's current version when the copy was made; null before a first promotion (the copy started empty). */
  cacheVolumeId: string | null;
};

/** The wire form of one of a runner's caches. */
export const cacheJson = (c: CacheCopy) => ({ tag: c.tag, path: c.path, volume_id: c.cacheVolumeId, fork_volume_id: c.forkVolumeId });

/** The name a group of copies is filed under before its sandbox exists (runner_sticky_leases.runner_name). */
export const copyGroupName = () => `api:${ulid().toLowerCase()}`;

/** The org's cache `tag`, made on first use, touched as used. */
async function cacheDisk(orgId: string, tag: string) {
  const [d] = await db.insert(runnerStickyDisks).values({ id: `rsd_${ulid()}`, orgId, repo: API_CACHE_REPO, key: tag })
    .onConflictDoUpdate({ target: [runnerStickyDisks.orgId, runnerStickyDisks.repo, runnerStickyDisks.key], set: { lastUsedAt: new Date() } })
    .returning();
  return d!;
}

/**
 * A copy of each requested cache for one runner VM, made before its sandbox
 * is created (the create body mounts them). All or nothing: a copy that cannot
 * be made fails the whole set, and every copy already made is discarded.
 */
export async function leaseCaches(orgId: string, reqs: CacheRequest[], group: string, vols: StickyVolumes = stickyVolumes): Promise<CacheCopy[]> {
  if (!reqs.length) return [];
  // Sizes first: a size the org may not have refuses the set before any copy is made.
  const sizes = reqs.map((r) => cacheSizeGiB(orgId, r.size_gb));
  const [{ open }] = await db.select({ open: sql<number>`count(*)::int` }).from(runnerStickyLeases).where(and(
    eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.repo, API_CACHE_REPO), inArray(runnerStickyLeases.state, ['forking', 'leased'])));
  if (Number(open) + reqs.length > MAX_OPEN_API_COPIES) {
    throw new CacheError(429, 'cache_copies_exhausted',
      `this organization has ${open} cache copies open (at most ${MAX_OPEN_API_COPIES}): finish or delete runners before creating more with caches`);
  }
  const made: CacheCopy[] = [];
  let current: string | null = null;
  try {
    for (const [i, r] of reqs.entries()) {
      const disk = await cacheDisk(orgId, r.tag);
      current = `rsl_${ulid()}`;
      await db.insert(runnerStickyLeases).values({
        id: current, orgId, diskId: disk.id, repo: API_CACHE_REPO, key: r.tag, baseGeneration: disk.generation,
        runnerName: group, state: 'forking', mountPath: r.path,
      });
      const name = leaseVolumeName(current);
      const vol = disk.volumeId ? await vols.fork(orgId, disk.volumeId, name, sizes[i]) : await vols.create(orgId, name, sizes[i]);
      if (!await setLease(current, orgId, { volumeId: vol.id, state: 'leased' }, ['forking'])) throw new Error('the copy was given up while it was being made');
      made.push({ leaseId: current, tag: r.tag, path: r.path, forkVolumeId: vol.id, cacheVolumeId: disk.volumeId });
      current = null;
    }
    return made;
  } catch (e: any) {
    const why = `copy failed: ${String(e?.message ?? e).slice(0, 200)}`;
    if (current) await setLease(current, orgId, { state: 'discarding', reason: why }, ['forking', 'leased']).catch(() => {});
    await dropCaches(orgId, made.map((m) => m.leaseId), why).catch(() => {});
    if (e instanceof CacheError) throw e;
    throw new CacheError(503, 'cache_unavailable', `a cache copy could not be made: ${String(e?.message ?? e).slice(0, 300)}`);
  }
}

/** The copies' sandbox, once it exists: from here the sweep judges them by it. Answers the lease ids it could not bind. */
export async function bindCaches(orgId: string, leaseIds: string[], sandboxId: string): Promise<string[]> {
  if (!leaseIds.length) return [];
  // Retryable for the same VM: a lease already bound to it binds again; one
  // bound to another VM, or no longer leased (swept, discarded), never does.
  const bound = await db.update(runnerStickyLeases).set({ sandboxId, updatedAt: new Date() }).where(and(
    eq(runnerStickyLeases.orgId, orgId), inArray(runnerStickyLeases.id, leaseIds), eq(runnerStickyLeases.state, 'leased'),
    or(isNull(runnerStickyLeases.sandboxId), eq(runnerStickyLeases.sandboxId, sandboxId))))
    .returning({ id: runnerStickyLeases.id });
  const got = new Set(bound.map((r) => r.id));
  return leaseIds.filter((id) => !got.has(id));
}

/** No VM got these copies (its create failed, or answered a replay): delete them now. */
export async function dropCaches(orgId: string, leaseIds: string[], reason: string): Promise<void> {
  if (!leaseIds.length) return;
  await db.update(runnerStickyLeases).set({ state: 'discarding', reason: reason.slice(0, 300), updatedAt: new Date() }).where(and(
    eq(runnerStickyLeases.orgId, orgId), inArray(runnerStickyLeases.id, leaseIds), inArray(runnerStickyLeases.state, ['forking', 'leased'])));
}

/** The caches a runner VM mounts (a replayed create answers with these). */
export async function cachesOf(orgId: string, sandboxId: string): Promise<CacheCopy[]> {
  const rows = await db.select({ lease: runnerStickyLeases, cacheVolumeId: runnerStickyDisks.volumeId }).from(runnerStickyLeases)
    .leftJoin(runnerStickyDisks, eq(runnerStickyDisks.id, runnerStickyLeases.diskId))
    .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.sandboxId, sandboxId), eq(runnerStickyLeases.repo, API_CACHE_REPO)))
    .orderBy(asc(runnerStickyLeases.createdAt));
  return rows.map(({ lease, cacheVolumeId }) => ({
    leaseId: lease.id, tag: lease.key, path: lease.mountPath ?? '', forkVolumeId: lease.volumeId ?? '', cacheVolumeId: cacheVolumeId ?? null,
  }));
}

/** The VM's copies still open (leased), for its finish. */
export async function openCopiesOf(orgId: string, sandboxId: string) {
  return db.select().from(runnerStickyLeases).where(and(
    eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.sandboxId, sandboxId),
    eq(runnerStickyLeases.repo, API_CACHE_REPO), eq(runnerStickyLeases.state, 'leased'), isNull(runnerStickyLeases.finishedAt)));
}

/**
 * The guest commands that stop writers on the copies cleanly: the clean-stop
 * marker at each copy's root (sticky.ts CLEAN_STOP, the same marker a GitHub
 * runner's run-job.sh writes), every write flushed, then each filesystem
 * frozen so nothing the VM does after this point lands in a copy. A failure of
 * any marker or the sync fails the whole script; a freeze the guest cannot do
 * (no fsfreeze) is not one.
 */
export function cleanStopScript(paths: string[]): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const marks = paths.map((p) => `date -u +%s > ${q(`${p.replace(/\/+$/, '')}/${CLEAN_STOP}`)}`).join(' && ');
  const freeze = paths.map((p) => `(fsfreeze -f ${q(p)} 2>/dev/null || true)`).join('; ');
  return `set -e; ${marks} && sync; ${freeze}`;
}

/**
 * Record the owner's verdict on the VM's copies: succeeded (promoted once the
 * VM is gone and its mount saved) or failed (discarded). `finishedAt` orders
 * last-writer-wins. Only copies still open are marked, so a second finish
 * changes nothing.
 */
export async function markFinished(orgId: string, leaseIds: string[], success: boolean, finishedAt: Date, reason?: string): Promise<number> {
  if (!leaseIds.length) return 0;
  const rows = await db.update(runnerStickyLeases)
    .set({ conclusion: success ? 'success' : 'failure', finishedAt, updatedAt: new Date(), ...(reason ? { reason: reason.slice(0, 300) } : {}) })
    .where(and(eq(runnerStickyLeases.orgId, orgId), inArray(runnerStickyLeases.id, leaseIds), eq(runnerStickyLeases.state, 'leased'), isNull(runnerStickyLeases.finishedAt)))
    .returning({ id: runnerStickyLeases.id });
  return rows.length;
}

/** Why a copy whose VM is gone may not become its cache's next version, or null when it may. Pure. */
export function copyRefusal(l: { conclusion: string | null; finishedAt: Date | null; diskId: string | null }): string | null {
  if (!l.finishedAt || !l.conclusion) return 'the runner was deleted without POST /runner/finish';
  if (l.conclusion !== 'success') return 'the runner finished with success: false';
  if (!l.diskId) return 'the cache was deleted';
  return null;
}

// ── the sweep ───────────────────────────────────────────────────────────────

export type SettlePass = { promoted: number; discarded: number; skipped?: true };
let inFlight = false;
/**
 * Where the last pass stopped, so the next one goes on from there: copies a
 * pass leaves as they are (a mount still saving, a settle that failed) and
 * orgs whose drain keeps failing never hold the head of every batch.
 */
let settleAfter: { updatedAt: Date; id: string } | null = null;
let drainAfter: string | null = null;
/** Tests: start the next pass from the beginning. */
export const resetSettleCursor = () => { settleAfter = null; drainAfter = null; };

/**
 * One pass over every org's named-cache copies: give up copies whose fork never
 * finished or whose VM was never made, judge each copy whose VM is deleted and
 * whose mount has saved, and delete what is discarding. Each step is safe to
 * repeat. Only copies whose VM is gone are read (a live VM's are not judged),
 * so long-lived runners never fill a batch; the batch and the drained orgs
 * each go on from where the last pass stopped, and start over once a pass
 * reaches the end.
 */
export async function settleCaches(vols: StickyVolumes = stickyVolumes, at = Date.now(), batch = SETTLE_BATCH, drainOrgs = DRAIN_ORGS): Promise<SettlePass> {
  if (inFlight) return { promoted: 0, discarded: 0, skipped: true };
  inFlight = true;
  try {
    let promoted = 0, discarded = 0;
    const stale = new Date(at - LEASE_STALE_MS);
    await db.update(runnerStickyLeases).set({ state: 'discarding', reason: 'the copy was never finished being made', updatedAt: new Date() })
      .where(and(eq(runnerStickyLeases.repo, API_CACHE_REPO), eq(runnerStickyLeases.state, 'forking'), lt(runnerStickyLeases.createdAt, stale)));
    await db.update(runnerStickyLeases).set({ state: 'discarding', reason: 'no runner VM was created with this copy', updatedAt: new Date() })
      .where(and(eq(runnerStickyLeases.repo, API_CACHE_REPO), eq(runnerStickyLeases.state, 'leased'), isNull(runnerStickyLeases.sandboxId), lt(runnerStickyLeases.createdAt, stale)));

    const after = settleAfter;
    const gone = await db.select({ lease: runnerStickyLeases }).from(runnerStickyLeases)
      .where(and(
        eq(runnerStickyLeases.repo, API_CACHE_REPO), eq(runnerStickyLeases.state, 'leased'), sql`${runnerStickyLeases.sandboxId} IS NOT NULL`,
        // Its VM is gone: no row (reads as gone), deleted, or tombstoned. A live VM keeps its copy.
        sql`NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = ${runnerStickyLeases.sandboxId} AND s.org_id = ${runnerStickyLeases.orgId}
                          AND s.deleted_at IS NULL AND s.state <> 'deleted')`,
        after ? or(gt(runnerStickyLeases.updatedAt, after.updatedAt), and(eq(runnerStickyLeases.updatedAt, after.updatedAt), gt(runnerStickyLeases.id, after.id))) : undefined,
      ))
      .orderBy(asc(runnerStickyLeases.updatedAt), asc(runnerStickyLeases.id)).limit(batch);
    const last = gone[gone.length - 1]?.lease;
    settleAfter = gone.length < batch || !last ? null : { updatedAt: last.updatedAt, id: last.id };
    for (const { lease } of gone) {
      try {
        // Its VM is deleted; the mount may still be saving its last writes.
        if (lease.volumeId && await vols.mounted(lease.orgId, lease.volumeId)) continue;
        let why = copyRefusal(lease);
        if (!why) why = await cleanStopRefusal(lease.orgId, lease, vols);
        if (!why) why = await promote(lease.orgId, lease.id, lease.diskId!, { finishedAt: lease.finishedAt, sha: null, runAt: null });
        if (why) await setLease(lease.id, lease.orgId, { state: 'discarding', reason: why }, ['leased']);
        else promoted++;
      } catch (e: any) {
        console.warn(`[runners] cache copy ${lease.id}: settle failed (retried next pass): ${e?.message ?? e}`);
      }
    }

    const from = drainAfter;
    const orgs = await db.selectDistinct({ orgId: runnerStickyLeases.orgId }).from(runnerStickyLeases)
      .where(and(eq(runnerStickyLeases.repo, API_CACHE_REPO), eq(runnerStickyLeases.state, 'discarding'), from ? gt(runnerStickyLeases.orgId, from) : undefined))
      .orderBy(asc(runnerStickyLeases.orgId)).limit(drainOrgs);
    drainAfter = orgs.length < drainOrgs ? null : orgs[orgs.length - 1]!.orgId;
    for (const { orgId } of orgs) {
      try { discarded += await drainDiscards(orgId, vols); }
      catch (e: any) { console.warn(`[runners] cache copies of ${orgId}: drain failed: ${e?.message ?? e}`); }
    }
    if (promoted || discarded) console.log(`[runners] named caches: promoted ${promoted}, discarded ${discarded}`);
    return { promoted, discarded };
  } finally {
    inFlight = false;
  }
}

let started = false;
/** Region leader only (the runner tables are regional), every API_CACHE_SWEEP_MS. */
export function startCacheSweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    settleCaches().catch((e: any) => console.warn(`[runners] named cache sweep failed: ${e?.message ?? e}`));
  }, API_CACHE_SWEEP_MS).unref?.();
}

// ── GET / DELETE /v1/runners/caches ─────────────────────────────────────────

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** The org's named caches, most recently used first. */
export async function listCaches(orgId: string) {
  const rows = await db.select({
    disk: runnerStickyDisks, sizeGb: volumes.sizeGb, usageBytes: volumes.usageBytes,
    openCopies: sql<number>`(SELECT count(*)::int FROM runner_sticky_leases l WHERE l.disk_id = ${runnerStickyDisks.id} AND l.state IN ('forking', 'leased'))`,
  }).from(runnerStickyDisks)
    .leftJoin(volumes, and(eq(volumes.id, runnerStickyDisks.volumeId), eq(volumes.orgId, runnerStickyDisks.orgId)))
    .where(and(eq(runnerStickyDisks.orgId, orgId), eq(runnerStickyDisks.repo, API_CACHE_REPO)))
    .orderBy(sql`${runnerStickyDisks.lastUsedAt} DESC`);
  return {
    caches: rows.map(({ disk, sizeGb, usageBytes, openCopies }) => ({
      tag: disk.key, volume_id: disk.volumeId,
      size_gb: sizeGb ?? null, used_bytes: usageBytes == null ? null : Number(usageBytes),
      versions: disk.generation, open_copies: Number(openCopies ?? 0),
      last_used_at: iso(disk.lastUsedAt), committed_at: iso(disk.committedAt), created_at: iso(disk.createdAt),
    })),
  };
}

/** Delete the org's cache `tag`: its current version is discarded by the sweep, and open copies are discarded when their VM ends. */
export async function deleteCache(orgId: string, tag: string): Promise<boolean> {
  const [d] = await db.select({ id: runnerStickyDisks.id }).from(runnerStickyDisks)
    .where(and(eq(runnerStickyDisks.orgId, orgId), eq(runnerStickyDisks.repo, API_CACHE_REPO), eq(runnerStickyDisks.key, tag))).limit(1);
  return d ? deleteDisk(orgId, d.id, { namedCache: true }) : false;
}
