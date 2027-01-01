// What a lost host took with it: the unsaved writes of the mounts it served.
//
// Under the commit durability (the default) a guest fsync is acknowledged
// before a commit holds the write (docs/volumes.md "durability"). A host lost
// in between loses those writes: the next generation opens at the volume's
// last commit and cannot know what was acknowledged. The host's last report
// can: every heartbeat's volSave puts its dirty bytes and the age of its
// oldest unsaved write on the mount row (hostApi.ts hostVolSave).
//
// When the control plane marks a host's mounts lost (mounts.ts
// markHostMountsLost, endSoleMountsOnLostHosts), each writable mount whose last
// report held unsaved writes is recorded here as a host_events row (kind vol_mount_host_lost),
// once per mount and generation, with those figures. The row's own figures
// and error are the next generation's from its takeover on, so this is what
// is left to tell the user: GET /v1/volumes/:v/health names it as a notice and
// GET /v1/sandboxes/:id/events as unsaved_writes_lost, for the table's
// retention. A host that comes back still serving the mount at that
// generation (hostVolSave's revive) lost nothing: the record is withdrawn.
//
// A peer mount is never recorded: what its fsyncs acknowledged is replayed
// onto its next generation (replay.go).

import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';

export const HOST_LOST_WRITES_KIND = 'vol_mount_host_lost';

/** A mount the host held, as it was found when the host was lost. */
export type LostMountRow = {
  id: string; volumeId: string; sandboxId: string | null; mountPath: string; generation: number;
  readOnly: boolean; prevState: string; openedDurability: string | null;
  dirtyBytes: number; unsavedSince: Date | null; lastCommitId: string | null; lastCommitAt: Date | null;
};

export type HostLostWrites = {
  at: Date; hostId: string; sandboxId: string | null; mountId: string; mountPath: string; generation: number;
  bytes: number; unsavedSince: Date | null; lastReportAt: Date | null; lastCommitId: string | null; lastCommitAt: Date | null;
};

/** Mount generations recorded and their bytes (this process). */
export const hostLostWrites = { mounts: 0, bytes: 0 };

const toDate = (v: unknown): Date | null => (v === null || v === undefined || v === '' ? null : v instanceof Date ? v : new Date(String(v)));
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Whether the row held writes no commit had when its host went: a writable, non-peer mount with unsaved figures. */
export function heldUnsavedWrites(r: Pick<LostMountRow, 'readOnly' | 'prevState' | 'openedDurability' | 'dirtyBytes' | 'unsavedSince'>): boolean {
  if (r.readOnly || r.openedDurability === 'peer') return false;
  if (!['mounted', 'pulling', 'unmounting', 'unflushed'].includes(r.prevState)) return false;
  return Number(r.dirtyBytes) > 0 || r.unsavedSince !== null;
}

/** The sentence for a person: how much, since when, and that it is gone. */
export function hostLostWritesMessage(w: Pick<HostLostWrites, 'mountId' | 'mountPath' | 'sandboxId' | 'bytes' | 'unsavedSince' | 'lastReportAt' | 'lastCommitId' | 'lastCommitAt'>): string {
  const since = w.unsavedSince ? `written since ${iso(w.unsavedSince)}` : `written since its last save${w.lastCommitAt ? ` at ${iso(w.lastCommitAt)}` : ''}`;
  const report = w.lastReportAt ? ` at its last report (${iso(w.lastReportAt)})` : '';
  const at = w.lastCommitId ? `commit ${w.lastCommitId}${w.lastCommitAt ? ` (${iso(w.lastCommitAt)})` : ''}` : 'its last commit';
  return `the host of mount ${w.mountId} (${w.mountPath}${w.sandboxId ? ` on ${w.sandboxId}` : ''}) was lost; ` +
    `${w.bytes} bytes ${since} were not saved${report} and are gone, with anything written after that report, ` +
    `fsynced or not; the volume is at ${at}`;
}

/**
 * Records the unsaved writes each of `rows` held on lost host `hostId`, last
 * reported at `lastReportAt`. Once per (mount, generation). Returns how many
 * were recorded.
 */
export async function recordHostLostWrites(hostId: string, lastReportAt: Date | null, rows: LostMountRow[], ex: { execute: typeof db.execute } = db): Promise<number> {
  let n = 0;
  for (const r of rows) {
    if (!heldUnsavedWrites(r)) continue;
    const w = {
      mountId: r.id, mountPath: r.mountPath, sandboxId: r.sandboxId, bytes: Math.max(0, Math.trunc(Number(r.dirtyBytes) || 0)),
      unsavedSince: toDate(r.unsavedSince), lastReportAt, lastCommitId: r.lastCommitId, lastCommitAt: toDate(r.lastCommitAt),
    };
    const context = {
      volumeId: r.volumeId, mountId: r.id, mountPath: r.mountPath, generation: r.generation,
      durability: r.openedDurability ?? 'commit', dirtyBytes: w.bytes,
      unsavedSince: iso(w.unsavedSince), unsavedSinceS: w.unsavedSince ? Math.floor(w.unsavedSince.getTime() / 1000) : null,
      lastReportAt: iso(lastReportAt), lastCommitId: w.lastCommitId, lastCommitAt: iso(w.lastCommitAt),
    };
    const message = hostLostWritesMessage(w);
    const got = await ex.execute(sql`
      INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message, context)
      SELECT ${`evt_${ulid()}`}, ${hostId}, ${r.sandboxId}, ${HOST_LOST_WRITES_KIND}, 'warn', ${message.slice(0, 1024)}, ${JSON.stringify(context)}::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM host_events
          WHERE kind = ${HOST_LOST_WRITES_KIND} AND host_id = ${hostId}
            AND context->>'mountId' = ${r.id} AND context->>'generation' = ${String(r.generation)})
      RETURNING id`);
    if ((got as unknown as unknown[]).length) {
      n++;
      hostLostWrites.mounts++;
      hostLostWrites.bytes += w.bytes;
      console.warn(`[vol] ${message} (host ${hostId})`);
    }
  }
  return n;
}

/** The host came back serving these generations: nothing they held was lost. */
export async function withdrawHostLostWrites(hostId: string, revived: Array<{ id: string; generation: number }>): Promise<void> {
  if (!revived.length) return;
  await db.execute(sql`
    DELETE FROM host_events e
     USING jsonb_to_recordset(${JSON.stringify(revived)}::jsonb) AS x(id text, generation int)
     WHERE e.kind = ${HOST_LOST_WRITES_KIND} AND e.host_id = ${hostId}
       AND e.context->>'mountId' = x.id AND e.context->>'generation' = x.generation::text`);
}

/** A volume's records of the last `withinS` seconds, newest first. */
export async function readHostLostWrites(volumeId: string, withinS: number, limit = 20): Promise<HostLostWrites[]> {
  // host_events_kind_time_idx: (kind, ts).
  const rows = await db.execute(sql`
    SELECT ts, host_id, sandbox_id, context FROM host_events
     WHERE kind = ${HOST_LOST_WRITES_KIND} AND ts > now() - make_interval(secs => ${withinS}) AND context->>'volumeId' = ${volumeId}
     ORDER BY ts DESC LIMIT ${limit}`) as any[];
  return rows.map((r) => {
    const c = (typeof r.context === 'string' ? JSON.parse(r.context) : r.context) ?? {};
    return {
      at: toDate(r.ts)!, hostId: r.host_id, sandboxId: r.sandbox_id ?? null,
      mountId: String(c.mountId ?? ''), mountPath: String(c.mountPath ?? ''), generation: Number(c.generation ?? 0),
      bytes: Number(c.dirtyBytes ?? 0), unsavedSince: toDate(c.unsavedSince), lastReportAt: toDate(c.lastReportAt),
      lastCommitId: c.lastCommitId ?? null, lastCommitAt: toDate(c.lastCommitAt),
    };
  });
}
