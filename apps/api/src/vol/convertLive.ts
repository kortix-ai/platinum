// Format 1 to 2 conversion of a volume a running sandbox writes to
// (vol/convert.ts has the flip and the move; this drives one volume through
// them and says what happened at each step):
//
//   1. convert the head while the sandbox writes (volume.gateway.convert);
//   2. the control plane flips the volume on the verified answer and sends
//      volume.format to its live writers in the same transaction;
//   3. wait until every live writer has moved at the generation it runs
//      (each answers at its next commit boundary): a start that raced the
//      flip, or a move that failed, is sent volume.format again;
//   4. finish: convert the head again, which stores recipes for the whole
//      blocks the writers committed before they moved.
//
// Every step leaves a correct volume when it fails: before the flip it is
// format 1 as before; after it, a whole block reads on a format 2 row.
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { resolveVolume } from './service';
import { blockingSql, finishConversion, liveWriterMoves, moveLiveWriters, startConversion, VOL_CONVERT_OP, VOL_FORMAT_OP } from './convert';

/** Use the flip's own blocker predicate: parked rows and read-only mounts do
 * not block a live writer, while a lost writer in a running sandbox still does. */
export async function listLiveCandidates(orgs: string[]): Promise<Array<any>> {
  if (!orgs.length) return [];
  return await db.execute(sql`
    SELECT v.id, v.org_id, v.name, v.sync_mode, v.mount_path, v.logical_bytes,
           count(m.id) FILTER (WHERE m.state = 'mounted' AND NOT m.read_only) AS writers,
           ${blockingSql('v.id')} AS blocking
      FROM volumes v JOIN volume_mounts m ON m.volume_id = v.id AND m.unmounted_at IS NULL
     WHERE v.deleted_at IS NULL AND v.driver = 'vold' AND COALESCE(v.vol_format, 1) = 1
       AND v.org_id = ANY(ARRAY[${sql.join(orgs.map((o) => sql`${o}`), sql`, `)}]::text[])
     GROUP BY v.id
    HAVING count(m.id) FILTER (WHERE m.state = 'mounted' AND NOT m.read_only) > 0
     ORDER BY v.logical_bytes
  `) as Array<any>;
}

type LiveOutcome = {
  volumeId: string;
  /** Where it ended: 'done' (format 2, writers moved, finish verified), or the step that stopped it. */
  result: 'done' | 'refused' | 'convert_failed' | 'not_flipped' | 'not_moved' | 'finish_failed' | 'gone';
  detail?: string;
  convertMs?: number;
  /** From the flip to the last writer's move answering. */
  moveMs?: number;
  writers?: number;
  finishMs?: number;
  /** Distinct blocks the finish converted (the delta the writers committed whole). */
  finishConverted?: number;
};

type Hooks = { sleep?: (ms: number) => Promise<void>; log?: (s: string) => void; pollMs?: number; timeoutMs?: number; hostId?: string | null };

type Cmd = { id: string; status: string; result: any; error_message: string | null; created_at: Date; finished_at: Date | null };

async function command(id: string): Promise<Cmd | undefined> {
  const [c] = await db.execute(sql`SELECT id, status, result, error_message, created_at, finished_at FROM host_commands WHERE id = ${id}`) as Cmd[];
  return c;
}

/** The newest conversion command of the volume (the CP may have started a later round itself). */
async function latestConvert(volumeId: string): Promise<Cmd | undefined> {
  const [c] = await db.execute(sql`SELECT id, status, result, error_message, created_at, finished_at FROM host_commands
     WHERE op = ${VOL_CONVERT_OP} AND payload->>'volumeId' = ${volumeId} ORDER BY created_at DESC LIMIT 1`) as Cmd[];
  return c;
}

async function format(volumeId: string): Promise<number | null> {
  const [v] = await db.execute(sql`SELECT vol_format, deleted_at FROM volumes WHERE id = ${volumeId}`) as Array<{ vol_format: number | null; deleted_at: unknown }>;
  return !v || v.deleted_at ? null : Number(v.vol_format ?? 1);
}

const finished = (c: Cmd | undefined) => !!c && !['pending', 'in_progress'].includes(c.status);

export async function convertLive(orgId: string, volumeId: string, hooks: Hooks = {}): Promise<LiveOutcome> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = hooks.log ?? ((s: string) => console.log(s));
  const poll = hooks.pollMs ?? 2000;
  const deadline = Date.now() + (hooks.timeoutMs ?? 4 * 3600_000);
  const out: LiveOutcome = { volumeId, result: 'done' };
  const stop = (result: LiveOutcome['result'], detail: string) => { out.result = result; out.detail = detail; log(`[live] ${volumeId}: ${result}: ${detail}`); return out; };
  const vol = await resolveVolume(orgId, volumeId);
  if (!vol) return stop('gone', 'no such volume');

  // 1-2: convert, flip (the control plane flips as it records the answer).
  const t0 = Date.now();
  if ((await format(volumeId)) === 1) {
    // A writer that commits every few seconds has a head not yet durable
    // now and then: asked again.
    let s = await startConversion(vol, { hostId: hooks.hostId ?? null });
    while (!s.ok && s.refusal.code === 'head_not_durable' && Date.now() < deadline) {
      await sleep(poll);
      s = await startConversion(vol, { hostId: hooks.hostId ?? null });
    }
    if (!s.ok) return stop('refused', `${s.refusal.code}: ${s.refusal.error}`);
    log(`[live] ${volumeId}: converting (${s.state}${'commitId' in s ? ` ${s.commitId}` : ''})`);
    let asks = 0;
    for (;;) {
      const f = await format(volumeId);
      if (f === null) return stop('gone', 'deleted meanwhile');
      if (f >= 2) break;
      const c = await latestConvert(volumeId);
      if (finished(c) && Date.now() - new Date(c!.finished_at ?? Date.now()).getTime() > 3 * poll) {
        if (c!.status !== 'done') return stop('convert_failed', c!.error_message ?? c!.status);
        if (c!.result?.verified !== true) return stop('convert_failed', `${c!.result?.failed ?? '?'} blocks failed verification`);
        // Verified, not flipped: a holder the flip cannot move was there at
        // the answer, or the control plane that took it restarted (or runs
        // an older flip). Asking again flips on the verified commit, or
        // converts what changed.
        if (++asks > 3) return stop('not_flipped', 'verified, but not flipped after 3 asks (see the volume\'s mounts)');
        const again = await startConversion((await resolveVolume(orgId, volumeId))!, { hostId: hooks.hostId ?? null });
        if (!again.ok && again.refusal.code !== 'head_not_durable') return stop('not_flipped', `${again.refusal.code}: ${again.refusal.error}`);
        if (again.ok) log(`[live] ${volumeId}: asked again: ${again.state}`);
      }
      if (Date.now() > deadline) return stop('convert_failed', 'timed out');
      await sleep(poll);
    }
  }
  const conv = await latestConvert(volumeId);
  const flippedAt = conv?.finished_at ? new Date(conv.finished_at) : new Date();
  out.convertMs = conv?.finished_at ? new Date(conv.finished_at).getTime() - new Date(conv.created_at).getTime() : Date.now() - t0;
  log(`[live] ${volumeId}: format 2 (convert ${(out.convertMs / 1000).toFixed(1)} s)`);

  // 3: every live writer moves, at the generation it runs.
  const since = conv ? new Date(conv.created_at) : new Date(t0);
  let sends = 0;
  for (;;) {
    const m = await liveWriterMoves(volumeId);
    out.writers = m.live;
    if (m.moved === m.live) break;
    if (m.pending === 0) {
      if (sends >= 3) return stop('not_moved', `${m.live - m.moved} writer(s) not moved after ${sends} sends; they write whole blocks (correct) until their next start`);
      sends++;
      if (sends > 1) log(`[live] ${volumeId}: ${m.live - m.moved} writer(s) not moved (${m.failed} failed); sending volume.format`);
      await moveLiveWriters(volumeId);
    } else if (Date.now() > deadline) return stop('not_moved', 'timed out waiting for volume.format');
    await sleep(poll);
  }
  const [last] = await db.execute(sql`SELECT max(finished_at) AS at FROM host_commands WHERE op = 'volume.format' AND payload->>'volumeId' = ${volumeId} AND created_at >= ${since.toISOString()}::timestamptz`) as Array<{ at: Date | null }>;
  out.moveMs = last?.at ? Math.max(0, new Date(last.at).getTime() - flippedAt.getTime()) : 0;
  log(`[live] ${volumeId}: ${out.writers} writer(s) moved (${out.moveMs} ms after the flip)`);

  // 4: finish. A head not yet durable is asked for again.
  const tf = Date.now();
  let fid: string | null = null;
  while (!fid) {
    const r = await finishConversion((await resolveVolume(orgId, volumeId))!, { hostId: hooks.hostId ?? null });
    if (r.ok && 'commandId' in r) fid = r.commandId;
    else if (!r.ok && r.refusal.code !== 'head_not_durable') return stop('finish_failed', `${r.refusal.code}: ${r.refusal.error}`);
    else if (Date.now() > deadline) return stop('finish_failed', 'head never durable');
    else await sleep(poll);
  }
  for (;;) {
    const c = await command(fid);
    if (finished(c)) {
      out.finishMs = Date.now() - tf;
      out.finishConverted = Number(c!.result?.converted ?? 0);
      if (c!.status !== 'done' || c!.result?.verified !== true) return stop('finish_failed', c!.error_message ?? `${c!.result?.failed ?? '?'} blocks failed verification`);
      break;
    }
    if (Date.now() > deadline) return stop('finish_failed', 'timed out');
    await sleep(poll);
  }
  log(`[live] ${volumeId}: done (finish converted ${out.finishConverted} blocks in ${((out.finishMs ?? 0) / 1000).toFixed(1)} s)`);
  return out;
}

/**
 * Volumes of these orgs whose live conversion is not finished: flipped in the
 * last 7 days with volume.format sent to a live writer, and either a live
 * writer not yet moved at the generation it runs, or no verified finish since
 * the flip. Derived from host_commands, so a runner that stopped half way
 * finds them again. A flip that sent no volume.format owes nothing: it took
 * the head it converted, with no writer on it (flipVolumeFormat), so there is
 * no delta for a finish to convert. Every look-up names the volume in
 * payload->>'volumeId', which host_commands_volume_idx serves; mountId alone
 * is a sequential scan.
 */
export async function liveConversionsOwed(orgIds: string[]): Promise<Array<{ id: string; org_id: string; unmoved: number; finished: boolean }>> {
  if (!orgIds.length) return [];
  const rows = await db.execute(sql`
    WITH flipped AS (
      SELECT v.id, v.org_id, max(h.finished_at) AS at FROM volumes v
        JOIN host_commands h ON h.op = ${VOL_CONVERT_OP} AND h.payload->>'volumeId' = v.id AND h.status = 'done'
             AND h.result->>'verified' = 'true' AND COALESCE((h.payload->>'finish')::boolean, false) = false
             AND COALESCE((h.payload->>'verifyOnly')::boolean, false) = false AND h.finished_at > now() - interval '7 days'
       WHERE v.deleted_at IS NULL AND COALESCE(v.vol_format, 1) >= 2
         AND EXISTS (SELECT 1 FROM host_commands x WHERE x.op = ${VOL_FORMAT_OP} AND x.payload->>'volumeId' = v.id)
         AND v.org_id = ANY(ARRAY[${sql.join(orgIds.map((o) => sql`${o}`), sql`, `)}]::text[])
       GROUP BY v.id, v.org_id)
    SELECT f.id, f.org_id,
           (SELECT count(*) FROM volume_mounts m WHERE m.volume_id = f.id AND m.unmounted_at IS NULL AND m.state = 'mounted' AND NOT m.read_only
               AND NOT EXISTS (SELECT 1 FROM host_commands x WHERE x.op = ${VOL_FORMAT_OP} AND x.payload->>'volumeId' = m.volume_id AND x.payload->>'mountId' = m.id
                                AND (x.payload->>'generation')::int = m.generation AND x.status = 'done')) AS unmoved,
           EXISTS (SELECT 1 FROM host_commands x WHERE x.op = ${VOL_CONVERT_OP} AND x.payload->>'volumeId' = f.id AND x.status = 'done'
                    AND x.result->>'verified' = 'true' AND COALESCE((x.payload->>'finish')::boolean, false) AND x.created_at > f.at) AS finished
      FROM flipped f
  `) as Array<{ id: string; org_id: string; unmoved: number | string; finished: boolean }>;
  return rows.map((r) => ({ ...r, unmoved: Number(r.unmoved) })).filter((r) => r.unmoved > 0 || !r.finished);
}
