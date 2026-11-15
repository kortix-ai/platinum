// The ext4 features a volume's guest turned on that the host does not handle.
//
// pt-volfs mkfs makes every volume without them (fast_commit, inline_data,
// encrypt, casefold: hosts/host-agent/internal/volimg/ext4features.go), and
// the kernel never sets one on a mounted filesystem, so a volume carries one
// only if its guest ran tune2fs or mke2fs. Such a volume is saved block for
// block like any other. What the host cannot do with the last three is read,
// write or merge its files: the gateway answers those calls 409
// ext4_feature_unsupported (a small file kept in its inode would read as
// zeros, an encrypted one as ciphertext; a write would put plaintext into an
// encrypted directory; a merge would read a renamed case as a delete).
//
// Each writer's host reads its image's superblock as commits land and reports
// the set the first time and whenever it changes (vold ext4features.go). The
// current set is one row per writer in volume_ext4_features (none: no row),
// written only when it changes. Images are per writer, so GET
// /v1/volumes/:v/health names the union of the rows of the volume's live
// writers, and of any other written in the last week (health.ts): one writer
// reporting none never hides another's.

import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { isReplicaId } from './nodeReplicas';

/** The features the host does not handle, in the order the host lists them. */
export const EXT4_UNREAD = ['fast_commit', 'inline_data', 'encrypt', 'casefold'] as const;
export type Ext4Unread = (typeof EXT4_UNREAD)[number];

const Body = z.object({ features: z.array(z.enum(EXT4_UNREAD)).max(16) });

/** One writer's latest report. */
export type Ext4Report = { at: Date; hostId: string; mountId: string; features: Ext4Unread[] };

/** The volume and host of the writer a report names: a mount, or a node replica. */
async function writerOf(mountId: string): Promise<{ volumeId: string; sandboxId: string | null; hostId: string | null } | null> {
  if (isReplicaId(mountId)) {
    const [r] = await db.execute(sql`SELECT volume_id, host_id FROM volume_node_replicas WHERE id = ${mountId}`) as any[];
    return r ? { volumeId: r.volume_id, sandboxId: null, hostId: r.host_id ?? null } : null;
  }
  const [m] = await db.execute(sql`SELECT volume_id, sandbox_id, host_id FROM volume_mounts WHERE id = ${mountId}`) as any[];
  return m ? { volumeId: m.volume_id, sandboxId: m.sandbox_id ?? null, hostId: m.host_id ?? null } : null;
}

// Postgres' undefined_table for this table alone: a control plane running
// before its migration. Any other missing relation is an error as before.
const isMissingTable = (e: unknown) => {
  const x = e as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  return [x, x?.cause].some((y) => y?.code === '42P01' && /"volume_ext4_features"/.test(String(y?.message)));
};

/**
 * Records a host's report of the unhandled ext4 features its writer's image
 * carries (none: it carries none, or no longer does). Only from the host that
 * serves the mount or replica. The writer's row is written only when its set
 * changes, and removed when it is empty.
 * 'bad': not a report; 'denied': not this host's writer; 'not_stored': the
 * table is not there yet (the host asks again after its backoff).
 */
export async function recordExt4Features(hostId: string, mountId: string, raw: unknown): Promise<'ok' | 'bad' | 'denied' | 'not_stored'> {
  const b = Body.safeParse(raw);
  if (!b.success) return 'bad';
  const w = await writerOf(mountId);
  if (!w || w.hostId !== hostId) return 'denied';
  const features = EXT4_UNREAD.filter((f) => b.data.features.includes(f));
  try {
    if (!features.length) {
      await db.execute(sql`DELETE FROM volume_ext4_features WHERE volume_id = ${w.volumeId} AND mount_id = ${mountId}`);
      return 'ok';
    }
    const rows = await db.execute(sql`
      INSERT INTO volume_ext4_features (volume_id, mount_id, host_id, features, updated_at)
      VALUES (${w.volumeId}, ${mountId}, ${hostId}, ${sql.raw(`ARRAY[${features.map((f) => `'${f}'`).join(',')}]::text[]`)}, now())
      ON CONFLICT (volume_id, mount_id) DO UPDATE SET features = EXCLUDED.features, host_id = EXCLUDED.host_id, updated_at = now()
       WHERE volume_ext4_features.features IS DISTINCT FROM EXCLUDED.features
      RETURNING mount_id`) as unknown as Array<{ mount_id: string }>;
    if (rows.length) console.warn(`[vol] volume ${w.volumeId} (writer ${mountId}) carries ext4 ${features.join(', ')}, which the host does not handle (host ${hostId})`);
  } catch (e) {
    if (isMissingTable(e)) return 'not_stored';
    throw e;
  }
  return 'ok';
}

/**
 * The volume's writers whose image carries an unhandled feature: every live
 * mount's and replica's row, and any other written within `withinS` seconds,
 * newest first. The key is the table's primary key (volume_id first).
 */
export async function readExt4Features(volumeId: string, withinS: number): Promise<Ext4Report[]> {
  let rows: any[];
  try {
    rows = await db.execute(sql`
      SELECT f.mount_id, f.host_id, f.features, f.updated_at FROM volume_ext4_features f
        LEFT JOIN volume_mounts m ON m.id = f.mount_id
        LEFT JOIN volume_node_replicas r ON r.id = f.mount_id
       WHERE f.volume_id = ${volumeId}
         AND ((m.id IS NOT NULL AND m.unmounted_at IS NULL) OR r.id IS NOT NULL OR f.updated_at > now() - make_interval(secs => ${withinS}))
       ORDER BY f.updated_at DESC LIMIT 64`) as any[];
  } catch (e) {
    if (isMissingTable(e)) return [];
    throw e;
  }
  return rows.map((r) => ({
    at: r.updated_at instanceof Date ? r.updated_at : new Date(r.updated_at), hostId: r.host_id, mountId: String(r.mount_id),
    features: (Array.isArray(r.features) ? r.features : []).filter((f: unknown): f is Ext4Unread => (EXT4_UNREAD as readonly string[]).includes(f as string)),
  }));
}

/** What the files path would do, for the health notice. */
const FILES_COST: Record<Exclude<Ext4Unread, 'fast_commit'>, string> = {
  inline_data: 'inline_data keeps small files inside their inodes',
  encrypt: 'encrypt stores names and contents as ciphertext',
  casefold: 'casefold matches names without case',
};

export type Ext4Notice = { code: string; severity: 'degraded' | 'notice'; message: string; mounts: string[]; at: Date };

/** The health notices of the writers' latest reports (the union of their sets): none when no report names a feature. */
export function ext4Notices(reports: Ext4Report[]): Ext4Notice[] {
  const by = (f: Ext4Unread) => reports.filter((r) => r.features.includes(f));
  const seen = (rs: Ext4Report[]) => `seen on ${rs.map((r) => r.mountId).join(', ')}`;
  const newest = (rs: Ext4Report[]) => new Date(Math.max(...rs.map((r) => r.at.getTime())));
  const out: Ext4Notice[] = [];
  const fc = by('fast_commit');
  if (fc.length) {
    out.push({
      code: 'ext4_fast_commit_on', severity: 'notice', mounts: fc.map((r) => r.mountId), at: newest(fc),
      message: `the volume's ext4 has fast_commit on (turned on inside the guest, ${seen(fc)}): the host's journal replay of a commit taken without freezing the guest does not apply fast commits; turn it off: unmount the filesystem in the guest and run tune2fs -O ^fast_commit on it`,
    });
  }
  const files = (['inline_data', 'encrypt', 'casefold'] as const).filter((f) => by(f).length);
  if (files.length) {
    const rs = reports.filter((r) => r.features.some((f) => f !== 'fast_commit'));
    out.push({
      code: 'ext4_files_api_refused', severity: 'degraded', mounts: rs.map((r) => r.mountId), at: newest(rs),
      message: `the volume's ext4 has ${files.join(', ')} on (turned on inside the guest, ${seen(rs)}): its blocks are saved as before, but the host cannot handle that format (${files.map((f) => FILES_COST[f]).join('; ')}), so reads of the files it changes, writes and uploads through the files API, and drive merges are refused with 409 ext4_feature_unsupported, and changes inside encrypted or case-folded folders are not passed to the volume's other mounts. Copy the data to a volume made without ${files.length === 1 ? 'it' : 'them'} to use the files API on it`,
    });
  }
  return out;
}
