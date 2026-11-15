// The ext4 features a volume's guest turned on that the host does not read.
//
// pt-volfs mkfs makes every volume without them (fast_commit, inline_data,
// encrypt, casefold: hosts/host-agent/internal/volimg/ext4features.go), and
// the kernel never sets one on a mounted filesystem, so a volume carries one
// only if its guest ran tune2fs or mke2fs. Such a volume is still saved block
// for block. What each one costs: fast_commit, a commit taken without freezing
// the guest replays the journal, and that replay refuses it (it would drop the
// fast-commit blocks); the other three, the file index (the files API, file
// history, drive sync) does not read what they change.
//
// A mount's host reads the superblock as it commits and reports the set when
// it differs from what it reported last (vold ext4features.go). The report is
// kept as a host_events row (kind vol_ext4_features), one per change of the
// volume's set, for the table's retention; GET /v1/volumes/:v/health names
// the latest one (health.ts).

import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { z } from 'zod';
import { db } from '../db/client';
import { isReplicaId } from './nodeReplicas';

/** The features the host does not read, in the order the host lists them. */
export const EXT4_UNREAD = ['fast_commit', 'inline_data', 'encrypt', 'casefold'] as const;
export type Ext4Unread = (typeof EXT4_UNREAD)[number];

const Body = z.object({ features: z.array(z.enum(EXT4_UNREAD)).max(16) });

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
 * Records a host's report of the unread ext4 features its writer's image
 * carries (none: the guest turned them off). Only from the host that serves
 * the mount or replica; a report that repeats the volume's latest set adds
 * nothing. 'bad': not a report; 'denied': not this host's writer.
 */
export async function recordExt4Features(hostId: string, mountId: string, raw: unknown): Promise<'ok' | 'bad' | 'denied'> {
  const b = Body.safeParse(raw);
  if (!b.success) return 'bad';
  const w = await writerOf(mountId);
  if (!w || w.hostId !== hostId) return 'denied';
  const features = EXT4_UNREAD.filter((f) => b.data.features.includes(f));
  const set = JSON.stringify(features);
  const message = features.length
    ? `volume ${w.volumeId} (mount ${mountId}) carries ext4 ${features.join(', ')}, which the host does not read`
    : `volume ${w.volumeId} (mount ${mountId}) no longer carries an ext4 feature the host does not read`;
  const context = { volumeId: w.volumeId, mountId, features };
  // host_events_kind_time_idx: (kind, ts).
  const rows = await db.execute(sql`
    INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message, context)
    SELECT ${`evt_${ulid()}`}, ${hostId}, ${w.sandboxId}, 'vol_ext4_features', ${features.length ? 'warn' : 'info'}, ${message}, ${JSON.stringify(context)}::jsonb
     WHERE (SELECT context->'features' FROM host_events
             WHERE kind = 'vol_ext4_features' AND context->>'volumeId' = ${w.volumeId}
             ORDER BY ts DESC LIMIT 1) IS DISTINCT FROM ${set}::jsonb
    RETURNING id`) as unknown as Array<{ id: string }>;
  if (rows.length && features.length) console.warn(`[vol] ${message} (host ${hostId})`);
  return 'ok';
}

/** The volume's latest report of the last `withinS` seconds, or null. */
export async function readExt4Features(volumeId: string, withinS: number): Promise<Ext4Report | null> {
  const [r] = await db.execute(sql`
    SELECT ts, host_id, context FROM host_events
     WHERE kind = 'vol_ext4_features' AND ts > now() - make_interval(secs => ${withinS}) AND context->>'volumeId' = ${volumeId}
     ORDER BY ts DESC LIMIT 1`) as any[];
  if (!r) return null;
  const c = (typeof r.context === 'string' ? JSON.parse(r.context) : r.context) ?? {};
  const features = (Array.isArray(c.features) ? c.features : []).filter((f: unknown): f is Ext4Unread => (EXT4_UNREAD as readonly string[]).includes(f as string));
  return { at: r.ts instanceof Date ? r.ts : new Date(r.ts), hostId: r.host_id, mountId: String(c.mountId ?? ''), features };
}

/** What a feature does to the file index, for the health notice. */
const INDEX_COST: Record<Exclude<Ext4Unread, 'fast_commit'>, string> = {
  inline_data: 'inline_data keeps small files inside their inodes',
  encrypt: 'encrypt makes names and contents unreadable to it',
  casefold: 'casefold makes names match without case',
};

/** The health notices of a report: none when it lists no feature. */
export function ext4Notices(r: Ext4Report): Array<{ code: string; severity: 'degraded' | 'notice'; message: string }> {
  const out: Array<{ code: string; severity: 'degraded' | 'notice'; message: string }> = [];
  if (r.features.includes('fast_commit')) {
    out.push({
      code: 'ext4_fast_commit_unsaveable', severity: 'degraded',
      message: `the volume's ext4 has fast_commit on (turned on inside the guest, seen on mount ${r.mountId}): a commit taken without freezing the guest replays the journal, and that replay refuses fast_commit because it would drop the fast-commit blocks, so those commits fail until it is off; unmount the filesystem in the guest and run tune2fs -O ^fast_commit on it`,
    });
  }
  const idx = r.features.filter((f): f is Exclude<Ext4Unread, 'fast_commit'> => f !== 'fast_commit');
  if (idx.length) {
    out.push({
      code: 'ext4_index_partial', severity: 'notice',
      message: `the volume's ext4 has ${idx.join(', ')} on (turned on inside the guest, seen on mount ${r.mountId}): its blocks are saved as before, but the host's file index does not read them (${idx.map((f) => INDEX_COST[f]).join('; ')}), so the files API, file history and drive sync can miss or misname the files they touch; copy the data to a volume made without ${idx.length === 1 ? 'it' : 'them'} to read every file through the host`,
    });
  }
  return out;
}
