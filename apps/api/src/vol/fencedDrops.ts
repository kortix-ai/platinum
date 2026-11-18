// What a fenced mount generation dropped, kept where the volume's owner can
// find it.
//
// A generation is fenced when another one took its mount over (the sandbox
// started on another host while this one was cut off, a restore or migrate
// that moved it on, a lost host's node replica): its commits are refused
// (mount_fenced), and what it held that no commit took is dropped with its
// overlays. Its host reports that once (vold commit.go, the mount_fenced
// branch): the bytes and 1 MiB blocks of its unsaved epochs, counted from
// their dirty bitmaps at the fence, and the commit they are unsaved since.
//
// The report is kept as a host_events row (kind vol_mount_fenced) for the
// table's retention, and GET /v1/volumes/:v/health names each one of the last
// week as a notice (health.ts). Nothing about the mount's row changes: it
// belongs to the generation that took over.

import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { isReplicaId } from './nodeReplicas';

/** Fenced generations recorded and the bytes they dropped (this process), for /metrics. */
export const fencedDrops = { reports: 0, bytes: 0 };

export type FencedDropReport = {
  generation?: number; dirtyBytes?: number; droppedBlocks?: number; lastCommitId?: string | null; error?: string | null;
};

export type FencedDrop = {
  at: Date; hostId: string; sandboxId: string | null; mountId: string; generation: number;
  bytes: number; blocks: number; sinceCommitId: string | null;
};

/** The writer row the reporting host must have held the generation of. */
async function fencedWriter(mountId: string): Promise<{ volumeId: string; sandboxId: string | null; generation: number; hosts: Array<string | null> } | null> {
  if (isReplicaId(mountId)) {
    const [r] = await db.execute(sql`SELECT volume_id, host_id, epoch FROM volume_node_replicas WHERE id = ${mountId}`) as any[];
    return r ? { volumeId: r.volume_id, sandboxId: null, generation: Number(r.epoch), hosts: [r.host_id] } : null;
  }
  const [m] = await db.execute(sql`
    SELECT m.volume_id, m.sandbox_id, m.generation, m.host_id, s.prev_host_id
      FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
     WHERE m.id = ${mountId}`) as any[];
  return m ? { volumeId: m.volume_id, sandboxId: m.sandbox_id ?? null, generation: Number(m.generation), hosts: [m.host_id, m.prev_host_id] } : null;
}

/**
 * Records a host's report that its generation of a mount was fenced and what
 * it dropped. Only from the host that held it: the mount's (or replica's)
 * host, or the host its sandbox left, at a generation no newer than the
 * row's. Once per (mount, generation): a resent report changes nothing.
 * Reports whether the report was taken (a refusal is final for the host).
 */
export async function recordFencedDrop(hostId: string, mountId: string, r: FencedDropReport): Promise<boolean> {
  const gen = Number(r.generation);
  if (!Number.isSafeInteger(gen) || gen <= 0) return false;
  const w = await fencedWriter(mountId);
  if (!w || !w.hosts.includes(hostId) || gen > w.generation) return false;
  const bytes = Math.max(0, Math.trunc(Number(r.dirtyBytes) || 0));
  const blocks = Math.max(0, Math.trunc(Number(r.droppedBlocks) || 0));
  const since = r.lastCommitId || null;
  const context = {
    volumeId: w.volumeId, mountId, generation: gen, currentGeneration: w.generation,
    droppedBytes: bytes, droppedBlocks: blocks, sinceCommitId: since, error: r.error?.slice(0, 1000) ?? null,
  };
  const message = `mount ${mountId} generation ${gen} of volume ${w.volumeId} was fenced; ${bytes} bytes in ${blocks} blocks unsaved since commit ${since ?? 'unknown'} were dropped`;
  const rows = await db.execute(sql`
    INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message, context)
    SELECT ${`evt_${ulid()}`}, ${hostId}, ${w.sandboxId}, 'vol_mount_fenced', 'warn', ${message}, ${JSON.stringify(context)}::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM host_events
        WHERE kind = 'vol_mount_fenced' AND context->>'mountId' = ${mountId} AND context->>'generation' = ${String(gen)})
    RETURNING id`) as unknown as Array<{ id: string }>;
  if (rows.length) {
    fencedDrops.reports++;
    fencedDrops.bytes += bytes;
    console.warn(`[vol] ${message} (host ${hostId})`);
  }
  return true;
}

/** The fenced generations of a volume recorded within the last `withinS` seconds, newest first. */
export async function readFencedDrops(volumeId: string, withinS: number, limit = 20): Promise<FencedDrop[]> {
  // host_events_kind_time_idx: (kind, ts).
  const rows = await db.execute(sql`
    SELECT ts, host_id, sandbox_id, context FROM host_events
     WHERE kind = 'vol_mount_fenced' AND ts > now() - make_interval(secs => ${withinS}) AND context->>'volumeId' = ${volumeId}
     ORDER BY ts DESC LIMIT ${limit}`) as any[];
  return rows.map((r) => {
    const c = (typeof r.context === 'string' ? JSON.parse(r.context) : r.context) ?? {};
    return {
      at: r.ts instanceof Date ? r.ts : new Date(r.ts), hostId: r.host_id, sandboxId: r.sandbox_id ?? null,
      mountId: String(c.mountId ?? ''), generation: Number(c.generation ?? 0),
      bytes: Number(c.droppedBytes ?? 0), blocks: Number(c.droppedBlocks ?? 0), sinceCommitId: c.sinceCommitId ?? null,
    };
  });
}
