// The volume directory: where each volume lives, readable from every region.
//
// A volume belongs to one region: its row, its commits and its blocks are in
// that region's database and bucket, and only that region's hosts can mount it.
// Asked about a volume it does not hold, a control plane used to answer
// volume_not_found, which is wrong (the volume exists) and unfixable for the
// caller (a retry lands in the same place). The directory is the template
// model applied to volumes: the catalogue entry is global, the bytes stay home.
//
//   write  the owning region, through dbGlobal, after its own commit. Best
//          effort: a failed write never fails or slows the volume call, and
//          reconcileVolumeDirectory() puts every drift right on its next pass.
//   read   any region, from its local replica of the global table. Only a
//          row in a region this control plane does not serve means anything:
//          a local volume always wins, and a single-region deployment never
//          reads the directory at all (every region is served here).

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { volumeDirectory, volumes } from '../db/schema';
import { PT_HOME_REGION, PT_REGION } from '../cpRegion';
import { apiOriginForRegion, landingRegionFor, myDatacenters, normalizeToPublicRegion, resolveRegionToDatacenters } from '../regions';
import { VOLUME_ID_RE } from './paths';
import { VolConflict, type VolumeRecord } from './commits';

type DirectoryRow = typeof volumeDirectory.$inferSelect;

/** The public region a volume of this control plane belongs to. */
function homeRegionOf(v: Pick<VolumeRecord, 'region'>): string {
  return landingRegionFor(null, PT_REGION) ?? normalizeToPublicRegion(v.region) ?? v.region ?? PT_HOME_REGION;
}

/**
 * Only v1 volumes with a stable name are routable; temporary ones never leave
 * their caller, and a cache entry's volume (kind 'cache', api/caches.ts) is
 * reached only through its cache: listed, it made another region answer
 * volume_in_other_region for a name no caller can use.
 */
function listed(v: VolumeRecord): boolean {
  return v.driver === 'vold' && !v.temporary && v.kind !== 'cache';
}

function entryOf(v: VolumeRecord) {
  return {
    volumeId: v.id, orgId: v.orgId, name: v.name, region: homeRegionOf(v),
    storageFingerprint: v.storageConfigFingerprint ?? null,
    createdAt: v.createdAt, updatedAt: new Date(), deletedAt: v.deletedAt ?? null,
  };
}

/**
 * Record a created, renamed or deleted volume. Never throws and is meant to be
 * called without awaiting: the volume call has already succeeded, and the
 * reconcile repairs whatever this misses.
 */
export async function publishVolume(v: VolumeRecord | null | undefined): Promise<void> {
  if (!v || !listed(v)) return;
  const e = entryOf(v);
  try {
    await dbGlobal.insert(volumeDirectory).values(e).onConflictDoUpdate({
      target: volumeDirectory.volumeId,
      set: { name: e.name, region: e.region, storageFingerprint: e.storageFingerprint, updatedAt: e.updatedAt, deletedAt: e.deletedAt },
    });
  } catch (err: any) {
    console.warn(`[vol] directory publish ${v.id}: ${err?.message ?? err}`);
  }
}

/** Record a deletion by id (the row is gone or soft-deleted locally). */
export async function unpublishVolume(volumeId: string, at = new Date()): Promise<void> {
  try {
    await dbGlobal.update(volumeDirectory).set({ deletedAt: at, updatedAt: at })
      .where(and(eq(volumeDirectory.volumeId, volumeId), isNull(volumeDirectory.deletedAt)));
  } catch (err: any) {
    console.warn(`[vol] directory unpublish ${volumeId}: ${err?.message ?? err}`);
  }
}

const BATCH = 500;

/** How often a pass checks every volume instead of the ones that changed. */
const DIRECTORY_FULL_MS = 86_400_000;
/** How far a pass reads back before the last one began: a change whose transaction was still open then. */
const DIRECTORY_OVERLAP_MS = 10 * 60_000;

let lastPass: { fullAt: number; startedAt: number } | null = null;

/**
 * One timer's pass: the volumes changed since the last pass, and all of them
 * on a control plane's first pass and once a day (a volume removed without
 * passing through deleted_at, or a change no timestamp shows). A failed pass
 * leaves the mark, so the next one reads the same changes again.
 */
export async function directoryPass(now = Date.now()): Promise<{ upserted: number; tombstoned: number }> {
  const since = lastPass && now - lastPass.fullAt < DIRECTORY_FULL_MS ? new Date(lastPass.startedAt - DIRECTORY_OVERLAP_MS) : undefined;
  const r = await reconcileVolumeDirectory(since);
  lastPass = { fullAt: since ? lastPass!.fullAt : now, startedAt: now };
  return r;
}

/** Tests only: the next pass is a control plane's first. */
export function resetDirectoryPassForTests(): void { lastPass = null; }

/**
 * Make the directory agree with this region's volumes: every live listed
 * volume has a current entry, and every entry this region owns whose volume
 * is gone is tombstoned. The first run is the backfill. Runs under the region
 * leader (vol/gc.ts startVolumeLoops). `since` limits it to volumes changed
 * or deleted from then on.
 */
export async function reconcileVolumeDirectory(since?: Date): Promise<{ upserted: number; tombstoned: number }> {
  const live = await db.select().from(volumes)
    .where(and(eq(volumes.driver, 'vold'), isNull(volumes.deletedAt), eq(volumes.temporary, false),
      sql`${volumes.kind} IS DISTINCT FROM 'cache'`,
      since ? sql`COALESCE(${volumes.updatedAt}, ${volumes.createdAt}) >= ${since.toISOString()}::timestamptz` : undefined));

  // Upsert only what differs, so a quiet region writes nothing.
  const current = new Map<string, DirectoryRow>();
  for (let i = 0; i < live.length; i += BATCH) {
    const ids = live.slice(i, i + BATCH).map((v) => v.id);
    for (const r of await dbGlobal.select().from(volumeDirectory).where(inArray(volumeDirectory.volumeId, ids))) current.set(r.volumeId, r);
  }
  const stale = live.filter((v) => {
    const r = current.get(v.id);
    const e = entryOf(v);
    return !r || r.deletedAt || r.name !== e.name || r.region !== e.region || r.storageFingerprint !== e.storageFingerprint || r.orgId !== e.orgId;
  });
  for (let i = 0; i < stale.length; i += BATCH) {
    const rows = stale.slice(i, i + BATCH).map(entryOf);
    await dbGlobal.insert(volumeDirectory).values(rows).onConflictDoUpdate({
      target: volumeDirectory.volumeId,
      set: {
        orgId: sql`excluded.org_id`, name: sql`excluded.name`, region: sql`excluded.region`,
        storageFingerprint: sql`excluded.storage_fingerprint`, updatedAt: sql`excluded.updated_at`, deletedAt: sql`NULL`,
      },
    });
  }

  // Tombstone this region's entries whose volume is no longer live here. A
  // single-region deployment owns every entry.
  const gone = since ? await deletedSince(since) : await ownedWithoutVolume(new Set(live.map((v) => v.id)));
  const now = new Date();
  for (let i = 0; i < gone.length; i += BATCH) {
    await dbGlobal.update(volumeDirectory).set({ deletedAt: now, updatedAt: now })
      .where(and(inArray(volumeDirectory.volumeId, gone.slice(i, i + BATCH)), isNull(volumeDirectory.deletedAt)));
  }
  return { upserted: stale.length, tombstoned: gone.length };
}

async function deletedSince(since: Date): Promise<string[]> {
  const rows = await db.select({ id: volumes.id }).from(volumes)
    .where(and(eq(volumes.driver, 'vold'), sql`${volumes.deletedAt} >= ${since.toISOString()}::timestamptz`));
  return rows.map((r) => r.id);
}

async function ownedWithoutVolume(liveIds: Set<string>): Promise<string[]> {
  const mine = landingRegionFor(null, PT_REGION);
  const owned = await dbGlobal.select({ volumeId: volumeDirectory.volumeId }).from(volumeDirectory)
    .where(and(isNull(volumeDirectory.deletedAt), mine ? eq(volumeDirectory.region, mine) : undefined));
  return owned.map((r) => r.volumeId).filter((id) => !liveIds.has(id));
}

/** False on a single-region deployment, where no volume can live anywhere else. */
export function directoryMatters(): boolean { return !!myDatacenters(); }

/** True when this control plane serves `region` (mirrors crossRegionProxy.servedHere). */
function servedHere(region: string): boolean {
  const mine = myDatacenters();
  if (!mine) return true;
  const target = resolveRegionToDatacenters(region);
  if (!target || !target.length) return true;
  return target.some((dc) => mine.includes(dc));
}

/**
 * The directory entry of a volume of `orgId` that lives in a region this
 * control plane does not serve, or null. Call it only after a local lookup
 * found nothing: a local volume always wins.
 */
export async function volumeElsewhere(orgId: string, v: string): Promise<DirectoryRow | null> {
  if (!directoryMatters()) return null;  // single region: nothing lives anywhere else
  const byId = VOLUME_ID_RE.test(v);
  const rows = await db.select().from(volumeDirectory).where(and(
    eq(volumeDirectory.orgId, orgId), isNull(volumeDirectory.deletedAt),
    byId ? eq(volumeDirectory.volumeId, v) : sql`lower(${volumeDirectory.name}) = lower(${v})`,
  )).limit(5);
  return rows.find((r) => !servedHere(r.region)) ?? null;
}

export function volumeInOtherRegion(e: DirectoryRow, asked: string): VolConflict {
  const api_url = apiOriginForRegion(e.region);
  return new VolConflict(409, 'volume_in_other_region',
    `volume ${asked} lives in region ${e.region}; call ${api_url} or create the sandbox in ${e.region}`,
    { volume: e.name, volume_id: e.volumeId, region: e.region, api_url });
}

/** Throw volume_in_other_region when `v` is not here but lives in another region. */
export async function throwIfElsewhere(orgId: string, v: string): Promise<void> {
  const e = await volumeElsewhere(orgId, v);
  if (e) throw volumeInOtherRegion(e, v);
}
