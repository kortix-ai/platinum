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
// reports are kept as host_events rows (kind vol_ext4_features), one per
// change of a writer's set, and none for a writer that never carried one, for
// the table's retention. Images are per writer, so GET /v1/volumes/:v/health
// names the union of every writer's latest report (health.ts): one writer
// reporting none never hides another's.

import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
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

/**
 * Records a host's report of the unhandled ext4 features its writer's image
 * carries (none: it carries none, or no longer does). Only from the host that
 * serves the mount or replica; a report that repeats the writer's latest set
 * adds nothing, and a first report of none adds nothing either.
 * 'bad': not a report; 'denied': not this host's writer.
 */
export async function recordExt4Features(hostId: string, mountId: string, raw: unknown): Promise<'ok' | 'bad' | 'denied'> {
  const b = Body.safeParse(raw);
  if (!b.success) return 'bad';
  const w = await writerOf(mountId);
  if (!w || w.hostId !== hostId) return 'denied';
  const features = EXT4_UNREAD.filter((f) => b.data.features.includes(f));
  const set = JSON.stringify(features);
  const message = features.length
    ? `volume ${w.volumeId} (writer ${mountId}) carries ext4 ${features.join(', ')}, which the host does not handle`
    : `volume ${w.volumeId} (writer ${mountId}) no longer carries an ext4 feature the host does not handle`;
  const context = { volumeId: w.volumeId, mountId, features };
  // host_events_kind_time_idx: (kind, ts).
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT (SELECT context->'features' FROM host_events
                WHERE kind = 'vol_ext4_features' AND context->>'mountId' = ${mountId}
                ORDER BY ts DESC LIMIT 1) AS f)
    INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message, context)
    SELECT ${`evt_${ulid()}`}, ${hostId}, ${w.sandboxId}, 'vol_ext4_features', ${features.length ? 'warn' : 'info'}, ${message}, ${JSON.stringify(context)}::jsonb
      FROM latest
     WHERE latest.f IS DISTINCT FROM ${set}::jsonb AND (${features.length > 0} OR latest.f IS NOT NULL)
    RETURNING id`) as unknown as Array<{ id: string }>;
  if (rows.length && features.length) console.warn(`[vol] ${message} (host ${hostId})`);
  return 'ok';
}

/** Each writer's latest report of the last `withinS` seconds that names a feature, newest first. */
export async function readExt4Features(volumeId: string, withinS: number): Promise<Ext4Report[]> {
  const rows = await db.execute(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (context->>'mountId') ts, host_id, context FROM host_events
       WHERE kind = 'vol_ext4_features' AND ts > now() - make_interval(secs => ${withinS}) AND context->>'volumeId' = ${volumeId}
       ORDER BY context->>'mountId', ts DESC) w
     WHERE jsonb_array_length(COALESCE(w.context->'features', '[]'::jsonb)) > 0
     ORDER BY ts DESC LIMIT 64`) as any[];
  return rows.map((r) => {
    const c = (typeof r.context === 'string' ? JSON.parse(r.context) : r.context) ?? {};
    const features = (Array.isArray(c.features) ? c.features : []).filter((f: unknown): f is Ext4Unread => (EXT4_UNREAD as readonly string[]).includes(f as string));
    return { at: r.ts instanceof Date ? r.ts : new Date(r.ts), hostId: r.host_id, mountId: String(c.mountId ?? ''), features };
  });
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
      message: `the volume's ext4 has ${files.join(', ')} on (turned on inside the guest, ${seen(rs)}): its blocks are saved as before, but the host cannot handle that format (${files.map((f) => FILES_COST[f]).join('; ')}), so reads of the files it changes, writes and uploads through the files API, and drive merges are refused with 409 ext4_feature_unsupported. Copy the data to a volume made without ${files.length === 1 ? 'it' : 'them'} to use the files API on it`,
    });
  }
  return out;
}
