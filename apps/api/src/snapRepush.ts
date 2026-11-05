// Re-push the memory images whose first push failed before the host learned
// to retry (hosts/host-agent snappush_retry.go, snappush_repush.go).
//
// A stopped row whose refs are older than its stop (snap_refs_uploaded_at <
// stopped_at, or never uploaded) holds the ONLY copy of that stop's RAM on its
// host: the evictor is offered pushed images only, no migration can move it,
// and until the host-side retry landed nothing tried again. 2026-09-16: 585
// such images on node-6 (998 GiB) took it over the 90 % disk floor; node-5
// carried 292.
//
// The stop command that took the capture is on the row (snap_capture_token),
// and the host re-enters its ordinary push path with it, so a re-push that
// lands is judged by the same freshness rules as a first push. Hosts
// advertise snapRepushV in their heartbeat; an older agent is never sent the
// op. Pace: a few per host per pass, a bounded number open per host (a push
// takes one of the host's 16 slots; live stops must not queue behind a
// backfill), and a box that was asked recently is left alone for two hours —
// the host's own retry chain covers the first eighty minutes after a failure.
import { sql } from 'drizzle-orm';
// The control pool, never the request pool. This pass runs every 60 s outside
// any request; on a request connection its statement holds up every user query
// postgres.js pipelines behind it. Prod 2026-11-05: [db.background.slow]
// 1.0-5.6 s "on the request pool, outside any request" all night, and 6.6 s in
// IO/DataFileRead at 07:24:30 ([db.silent]). Same move as ghostCommands (#2779).
import { dbControl as db } from './db/client';
import { hostCommands, hosts, sandboxes } from './db/schema';
import { regionScope } from './regionSql';

/** A stop younger than this may still be uploading through the normal path. */
export const SNAP_REPUSH_STALE_MIN = 20;
/** push_snap commands a host may have open at once. */
export const SNAP_REPUSH_OPEN_PER_HOST = 6;
/** New push_snap commands per host per pass. */
export const SNAP_REPUSH_PER_HOST_PER_PASS = 4;
/** A host cordoned for disk_pressure gets this multiple of both caps: its
 *  stranded images ARE the pressure, and no new work lands on it anyway. */
export const SNAP_REPUSH_PRESSURED_BOOST = 2;
/** A box asked within this window is not asked again. */
export const SNAP_REPUSH_RETRY_AFTER_MIN = 120;
/** The pass runs at most this often (the reconciler cycles faster). */
export const SNAP_REPUSH_INTERVAL_MS = 60_000;

export type StaleStopSnap = { id: string; host_id: string; snap_capture_token: string; open: number; pressured: boolean };

/** Rows a host may be asked about per pass, pressured pace included. */
export const SNAP_REPUSH_SELECT_PER_HOST = SNAP_REPUSH_PER_HOST_PER_PASS * SNAP_REPUSH_PRESSURED_BOOST;

/**
 * Stopped rows whose latest stop never published its refs, on hosts that can
 * re-push — the oldest few PER HOST. A single fleet-wide window ordered by
 * stopped_at starved the host that mattered: on 2026-09-16 the 200 oldest
 * stale rows were all on node-1/4/2r, so node-6 — the one on the disk floor —
 * was never asked at all.
 */
export async function selectStaleStopSnaps(): Promise<StaleStopSnap[]> {
  return await db.execute(staleStopSnapsQuery()) as unknown as StaleStopSnap[];
}

/** The statement selectStaleStopSnaps runs, exported for its plan test. */
export function staleStopSnapsQuery() {
  return sql`
    WITH open AS (
      SELECT host_id, count(*)::int AS n FROM ${hostCommands}
       WHERE op = 'sandbox.push_snap' AND finished_at IS NULL
       GROUP BY host_id),
    stale AS (
    SELECT s.id, s.host_id, s.snap_capture_token, COALESCE(o.n, 0)::int AS open,
           COALESCE((h.metadata->>'cordoned') = 'true' AND (h.metadata->>'cordonReason') = 'disk_pressure', false) AS pressured,
           row_number() OVER (PARTITION BY s.host_id ORDER BY s.stopped_at ASC) AS rn
      FROM ${sandboxes} s
      JOIN ${hosts} h ON h.id = s.host_id
      LEFT JOIN open o ON o.host_id = s.host_id
     WHERE s.deleted_at IS NULL AND s.state = 'stopped'
       AND s.stopped_at IS NOT NULL
       AND s.stopped_at < now() - make_interval(mins => ${SNAP_REPUSH_STALE_MIN})
       AND (s.snap_refs_uploaded_at IS NULL OR s.snap_refs_uploaded_at < s.stopped_at)
       -- Refs published under this stop's capture token are fresh by epoch even
       -- when their upload timestamp trails stopped_at.
       AND s.snap_refs_capture_token IS DISTINCT FROM s.snap_capture_token
       AND s.snap_capture_token IS NOT NULL
       AND h.state IN ('ready', 'draining')
       AND h.last_heartbeat > now() - interval '60 seconds'
       AND COALESCE((h.metadata->>'snapRepushV')::int, 0) >= 1
       AND ${regionScope(sql`h.region`)}
       -- Asked recently: looked up per candidate, through host_commands_sbx_idx.
       -- The LIMIT keeps it a per-row subplan. As a plain NOT EXISTS the planner
       -- costed "finished in the last 2 h" at ~88 rows (a recent-timestamp
       -- misestimate; prod 2026-11-05 had 4,359) and materialized EVERY command
       -- of the last two hours fleet-wide to check two candidates: 2,430 pages
       -- read, 330 ms quiet, 1-6.6 s under load. Per candidate: 32 pages, 10-21 ms.
       AND NOT EXISTS (
         SELECT 1 FROM (SELECT 1 FROM ${hostCommands} hc
          WHERE hc.sandbox_id = s.id AND hc.op = 'sandbox.push_snap'
            AND (hc.finished_at IS NULL OR hc.finished_at > now() - make_interval(mins => ${SNAP_REPUSH_RETRY_AFTER_MIN}))
          LIMIT 1) asked)
    )
    SELECT id, host_id, snap_capture_token, open, pressured FROM stale
     WHERE rn <= ${SNAP_REPUSH_SELECT_PER_HOST}
     ORDER BY host_id, rn
  `;
}

/** Which of the candidates to ask this pass: per host, the room under the open cap, at most the per-pass number. */
export function planRepush(candidates: readonly StaleStopSnap[]): StaleStopSnap[] {
  const taken = new Map<string, number>();
  const out: StaleStopSnap[] = [];
  for (const c of candidates) {
    const n = taken.get(c.host_id) ?? 0;
    const boost = c.pressured ? SNAP_REPUSH_PRESSURED_BOOST : 1;
    const room = Math.max(0, Math.min(SNAP_REPUSH_PER_HOST_PER_PASS * boost, SNAP_REPUSH_OPEN_PER_HOST * boost - c.open) - n);
    if (room <= 0) continue;
    taken.set(c.host_id, n + 1);
    out.push(c);
  }
  return out;
}

let lastPassAt = 0;

export async function repushStaleStopSnaps(now = Date.now()): Promise<number> {
  if (now - lastPassAt < SNAP_REPUSH_INTERVAL_MS) return 0;
  lastPassAt = now;
  const picked = planRepush(await selectStaleStopSnaps());
  if (!picked.length) return 0;
  const { enqueueHostCommand } = await import('./hostCommandPolicy');
  const perHost = new Map<string, number>();
  for (const p of picked) {
    await enqueueHostCommand({
      hostId: p.host_id, sandboxId: p.id, op: 'sandbox.push_snap',
      payload: { sandboxId: p.id, captureToken: p.snap_capture_token },
    });
    perHost.set(p.host_id, (perHost.get(p.host_id) ?? 0) + 1);
  }
  for (const [h, n] of perHost) console.log(`[snap-repush] ${h}: asked for ${n} stale memory image(s) to be re-pushed`);
  return picked.length;
}

export function _resetSnapRepushForTests(): void { lastPassAt = 0; }
