// A stop whose volumes' final commits land behind it (host-agent volLanding,
// vold AwaitFlushedBehind): the stop returned once each commit's blocks were
// on its host's L1 and the L2, and its request (a landing record) was pinned
// on the L2 too. The host's own head CAS normally follows within a second.
//
// If the host goes silent first, the commit would be lost with it: nothing
// else knows its image, index or metadata. So, like a silent writer's
// fast-acked blocks (fastack.ts reconcileFastAck), another host of the same
// L2 ring lands it: volume.land reads the landing record back from the L2
// and submits it for the silent host (hostSubmitCommit landFor), and its
// completion ends the row as that host's own landing report would.
//
// Until then the row stays a departing writer of its volume even though its
// host is silent (mounts.ts departingColumns, LANDING_RESCUE_S): no mount
// elsewhere opens a head without the stop's last writes.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { notifyVol, headKey, mountKey } from './events';
import { VOL_V_INLINE_META } from './meta';
import { heartbeatsJudgeable, FAST_ACK_SILENT_MS } from './fastack';
import { LANDING_ERROR, LANDING_RESCUE_S } from './mounts';
import { guardedMountUpdate } from './volumeMountState';

/**
 * Landing rows whose host went silent (FAST_ACK_SILENT_MS, judged as the
 * fast-ack reconciler judges it): one volume.land per commit in flight, to
 * another vol host of the same region and L2 ring.
 */
export async function reconcileLandings(opts: { now?: number } = {}): Promise<{ dispatched: number }> {
  const judged = await heartbeatsJudgeable(opts.now ?? Date.now());
  const rows = await db.execute(sql`
    SELECT m.id, m.volume_id, m.org_id, m.generation, m.host_id, m.sandbox_id, e.entry
      FROM volume_mounts m
      JOIN hosts h ON h.id = m.host_id
      CROSS JOIN LATERAL (
        SELECT x AS entry FROM host_commands hc, jsonb_array_elements(
                 CASE WHEN jsonb_typeof(hc.result->'volLanding') = 'array' THEN hc.result->'volLanding' ELSE '[]'::jsonb END) x
         WHERE hc.sandbox_id = m.sandbox_id AND hc.host_id = m.host_id AND hc.op = 'sandbox.stop'
           AND x->>'mountId' = m.id AND (x->>'generation')::int = m.generation
         ORDER BY hc.created_at DESC LIMIT 1) e
     WHERE m.state = 'unflushed' AND m.error = ${LANDING_ERROR} AND m.unmounted_at IS NULL
       AND m.updated_at < now() - make_interval(secs => ${FAST_ACK_SILENT_MS / 1000})
       AND m.updated_at > now() - make_interval(secs => ${LANDING_RESCUE_S})
       AND (h.state = 'gone' OR (${judged}::boolean AND (h.state = 'lost' OR h.last_heartbeat IS NULL
            OR h.last_heartbeat < now() - make_interval(secs => ${FAST_ACK_SILENT_MS / 1000}))))
     LIMIT 100
  `) as Array<{ id: string; volume_id: string; org_id: string; generation: number; host_id: string; sandbox_id: string; entry: any }>;
  let dispatched = 0;
  for (const r of rows) {
    const e = r.entry ?? {};
    if (typeof e.commitId !== 'string' || typeof e.l2Sha !== 'string' || !/^[0-9a-f]{64}$/.test(e.l2Sha)) {
      console.warn(`[vol] mount ${r.id} on silent host ${r.host_id} is landing commit ${e.commitId ?? '?'} with no landing record; it waits for its host`);
      continue;
    }
    const [busy] = await db.execute(sql`
      SELECT 1 FROM host_commands WHERE op = 'volume.land' AND status IN ('pending', 'in_progress') AND finished_at IS NULL
         AND payload->>'volumeId' = ${r.volume_id} AND payload->>'commitId' = ${e.commitId} LIMIT 1
    `) as any[];
    if (busy) continue;
    const [target] = await db.execute(sql`
      SELECT id FROM hosts WHERE state = 'ready' AND vol_v >= ${VOL_V_INLINE_META} AND id <> ${r.host_id}
         AND last_heartbeat > now() - interval '30 seconds'
         AND regional_cache_enabled
         AND region IS NOT DISTINCT FROM (SELECT region FROM hosts WHERE id = ${r.host_id})
       ORDER BY random() LIMIT 1
    `) as Array<{ id: string }>;
    if (!target) continue;
    await enqueueHostCommand({
      hostId: target.id, sandboxId: null, op: 'volume.land',
      payload: {
        orgId: r.org_id, volumeId: r.volume_id, mountId: r.id, generation: Number(r.generation), commitId: e.commitId,
        fromHostId: r.host_id, l2Node: typeof e.l2Node === 'string' ? e.l2Node : '', l2Sha: e.l2Sha,
      },
    } as any);
    wakeHost(target.id);
    console.warn(`[vol] mount ${r.id}: host ${r.host_id} went silent before its stop commit ${e.commitId} landed; host ${target.id} lands it from the L2`);
    dispatched++;
  }
  return { dispatched };
}

/**
 * Whether hostId may submit commitId for fromHostId: a volume.land asked it to
 * and is still live.
 */
export async function landAllowed(hostId: string, fromHostId: string, volumeId: string, commitId: string): Promise<boolean> {
  const [row] = await db.execute(sql`
    SELECT 1 FROM host_commands WHERE host_id = ${hostId} AND op = 'volume.land' AND status IN ('pending', 'in_progress')
       AND finished_at IS NULL AND payload->>'volumeId' = ${volumeId} AND payload->>'commitId' = ${commitId}
       AND payload->>'fromHostId' = ${fromHostId} LIMIT 1
  `) as any[];
  return !!row;
}

/**
 * volume.land finished: the commit is on the head (or merging), so the row
 * ends as its host's own landing report would have ended it: parked while
 * its sandbox lives, unmounted once it is gone. A failed land changes
 * nothing; the reconciler sends another.
 */
export async function onLandComplete(cmd: { id: string; hostId: string; payload: unknown }, status: 'done' | 'failed', result: any): Promise<void> {
  const p = (cmd.payload ?? {}) as { mountId?: string; generation?: number; fromHostId?: string; volumeId?: string; commitId?: string };
  if (!p.mountId || !p.fromHostId || !Number.isInteger(p.generation)) return;
  if (status !== 'done' || typeof result?.outcome !== 'string') {
    console.warn(`[vol] volume.land ${cmd.id} of commit ${p.commitId} for host ${p.fromHostId} failed; retried`);
    return;
  }
  const [row] = await db.execute(sql`
    SELECT (s.id IS NULL OR s.deleted_at IS NOT NULL) AS gone FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
     WHERE m.id = ${p.mountId}
  `) as Array<{ gone: boolean }>;
  const now = new Date();
  const state = row?.gone ? 'unmounted' : 'parked';
  const moved = await guardedMountUpdate(db, p.mountId, ['unflushed'], {
    state, error: null, dirtyBytes: 0, updatedAt: now, ...(state === 'unmounted' ? { unmountedAt: now } : {}),
  }, { hostId: p.fromHostId, generation: p.generation }) as Array<{ volumeId: string }>;
  if (moved[0]) {
    notifyVol(mountKey(p.mountId));
    notifyVol(headKey(moved[0].volumeId));
  }
}

