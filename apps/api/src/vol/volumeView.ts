// What GET /v1/volumes/{v} answers about one volume, read in ONE statement.
//
// The handler read the row, then its live mount count, its stored-bytes
// estimate, its mounted folders (two queries, then a third for their sizes),
// its durability on the live writable mounts and its connected bucket: seven
// statements and at least three round trips in a row, each holding a pooled
// connection. It is the most-called public volume route (prod 2026-11-24:
// ~172k calls in 19.5 h, mostly a client re-reading a drive's head every
// 15-60 s), and every read was the same seven. Each part is one indexed read
// of the volume's own rows, so the cost was the statements and the round
// trips, not the plans: here each part is a scalar subquery of the row's own
// select, built by the module that owns it, and the answer is shaped by the
// same code the separate reads used.

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { VOLUME_ID_RE } from './paths';
import type { VolumeRecord } from './commits';
import { liveMountCountSql, storedBytesSql } from './service';
import { durabilityEffectiveOf, durabilityMountsSql, type VolumeDurabilityEffective } from './mounts';
import { mountedFolderSizesOf, mountedFolderSizesSql, type MountedFolderSize } from './folderUsage';

export type VolumeView = {
  vol: VolumeRecord;
  liveMounts: number;
  /** storedBytesEstimate. */
  stored: number;
  folders: MountedFolderSize[];
  durability: VolumeDurabilityEffective;
  /** The connected bucket's id, when one is (vol/source/service.ts sourceView reads it). */
  sourceId: string | null;
};

// The outer row's columns, spelled out: drizzle renders a column of the
// selected table unqualified inside a select field, and an unqualified `id`
// in a subquery is the subquery's own.
const VOLUME_ID = sql.raw('"volumes"."id"');
const VOLUME_ORG = sql.raw('"volumes"."org_id"');

/**
 * A live v1 volume of `orgId` by id or name (resolveVolume's rule), with what
 * its GET answers beside the row; null when there is none.
 */
export async function readVolumeView(orgId: string, v: string): Promise<VolumeView | null> {
  const byId = VOLUME_ID_RE.test(v);
  const [r] = await db.select({
    vol: volumes,
    live: liveMountCountSql(VOLUME_ID),
    stored: storedBytesSql(VOLUME_ID, VOLUME_ORG),
    folders: mountedFolderSizesSql(VOLUME_ID),
    durability: durabilityMountsSql(VOLUME_ID),
    sourceId: sql<string | null>`(SELECT s.id FROM volume_sources s
                                   WHERE s.org_id = ${VOLUME_ORG} AND s.volume_id = ${VOLUME_ID} AND s.disconnected_at IS NULL
                                   LIMIT 1)`,
  }).from(volumes).where(and(
    eq(volumes.orgId, orgId), eq(volumes.driver, 'vold'), isNull(volumes.deletedAt),
    byId ? eq(volumes.id, v) : sql`lower(${volumes.name}) = lower(${v})`,
  )).limit(1);
  if (!r) return null;
  const vol = r.vol as VolumeRecord;
  return {
    vol,
    liveMounts: Number(r.live ?? 0),
    stored: Number(r.stored ?? 0),
    folders: mountedFolderSizesOf(vol, r.folders),
    durability: durabilityEffectiveOf(vol, r.durability),
    sourceId: (r.sourceId as string | null) ?? null,
  };
}
