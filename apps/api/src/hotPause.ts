// HOT PAUSE: a granted org's /pause keeps the VM paused in place for a few
// seconds instead of writing a memory image and stopping it.
//
// The grant is limits.org_overrides[org].hotPause (whole seconds, at most
// HOT_PAUSE_MAX_S = 60), behind the kill switch flags.hot_pause; nothing changes
// for any other org. The host side is hosts/host-agent hot_pause.go.
//
// ── the lifecycle ──────────────────────────────────────────────────────────
//
//   POST /pause     claimAndEnqueueSandboxStop with hint hotPauseS → sandbox.stop
//                   {hotPauseSec}. The host pauses the vCPUs (ch-remote pause)
//                   and completes the stop at once: state 'stopped', capture
//                   token = the stop command (as today), result.hotPause.
//                   Billing settles the compute interval exactly as for any
//                   stop. The row gets hot_paused_until; the host's capacity
//                   stays booked (below). /pause answers as today, plus
//                   hot_pause_until.
//   POST /resume    a resident start, as today (no capacity booked on this path),
//   (/start)        except that a hot row is never moved for capacity or CPU
//                   load: its room on its host is still booked. /start of a hot
//                   row takes /resume's path for the same reason (its own
//                   booking would count the box twice). The host resumes the
//                   vCPUs; result.hotPause marks the start's record (hot_resume).
//   window ends     the host runs the stop the pause would have been (pauseAndSave
//   (or pressure,   with the pause's token) and reports POST /internal/hosts/:id/
//   agent restart,  sandboxes/:sbx/hot-pause-ended: hot_paused_until is cleared,
//   another op)     the booked capacity is given back if the row is still
//                   stopped, and last_stop records what that stop saved.
//
// ── states, as clients see them ────────────────────────────────────────────
//
// A hot-paused box IS a stopped box: state 'stopped' throughout, exec and
// files answer 409 sandbox_not_running as for any stopped box, idle and
// auto-stop timers do not apply to it, a stop of it answers as a stop of a
// stopped box, a delete deletes it. Nothing ever writes a state the API did not
// have; the reconciler sees a stopped row whose VM its host still lists, which
// is not stale (staleAmong) and not a phantom, so nothing flaps.
//
// ── capacity ───────────────────────────────────────────────────────────────
//
// A paused VM still holds its RAM, so the box keeps its host booked until its
// stop has run. Its completion does not release the capacity (every other stop
// does) and records a hold instead: a host_recent_reservations row dated the
// end of the window. The capacity recomputes keep a host's booking up to
// live + recent reservations, and count a row as recent until RESERVATION_GRACE_S
// after its date, so the hold survives every recompute until window + 15 s and
// then ends on its own, report or no report. hot_paused_until is the window's
// end; the box counts as hot-paused until 15 s after it (hotPauseHeld). When the
// host reports the stop ran, the booking is given back at once while the hold
// still counts (one that ran out was taken back by a recompute already); a
// resume before that inherits it (the box is live again, and a resident resume
// books nothing). A delete of a hot-paused box gives it back the same way. The
// hold is at the guest's RAM (GUEST_RAM_SQL), as the recomputes count a live box.
//
// Exits other than a resume or the end report (an archive, a migration, a
// resize or a restore of the stopped box) book their own capacity while the hold
// still counts: counted twice for at most the window + 15 s, then the recompute
// takes the hold back.
//
// ── billing ────────────────────────────────────────────────────────────────
//
// Compute stops at the pause, as today (the stop completion settles the
// interval). The RAM a hot-paused VM holds for its window is not billed: the
// box is stopped, and the window is bounded (60 s at most). Storage is billed as
// for any stopped box.

import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostRecentReservations, sandboxes } from './db/schema';
import { RESERVATION_GRACE_S, guestRamMb, releaseCapacity } from './scheduler';
import { HOT_PAUSE_MAX_S } from './config';
import { LAST_STOP_KEY, lastStopRecord } from './startRestore';

/** The host's answer to a hot pause, from a sandbox.stop completion result, or null for any other stop. */
export function hotPauseFromResult(result: unknown): { windowS: number } | null {
  if (!result || typeof result !== 'object') return null;
  const h = (result as Record<string, unknown>).hotPause;
  if (!h || typeof h !== 'object') return null;
  const w = (h as Record<string, unknown>).windowS;
  if (typeof w !== 'number' || !Number.isSafeInteger(w) || w < 1) return null;
  return { windowS: Math.min(w, HOT_PAUSE_MAX_S) };
}

/**
 * How long past hot_paused_until (the window's end, when the host runs the stop) the box still counts as
 * hot-paused: the stop's own time. The capacity hold ends at the same instant (RESERVATION_GRACE_S after its
 * reservation's date, the window's end).
 */
export const HOT_PAUSE_STOP_GRACE_S = RESERVATION_GRACE_S;

/** sandboxes.hot_paused_until for a hot pause completing now: the end of its window. */
export function hotPausedUntilSql(windowS: number) {
  return sql`NOW() + make_interval(secs => ${Math.min(windowS, HOT_PAUSE_MAX_S)})`;
}

/**
 * Keep a hot-paused box's capacity booked on its host in place of the release every other stop does: a
 * reservation the recomputes keep until the hold ends (see the capacity note above), at the guest's RAM, as
 * the recomputes count a live box (scheduler.ts GUEST_RAM_SQL).
 */
export async function holdHotPauseCapacity(
  tx: any, hostId: string, box: { cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number; gpus?: number | null }, windowS: number,
): Promise<void> {
  const at = Math.min(windowS, HOT_PAUSE_MAX_S);
  await tx.insert(hostRecentReservations).values({
    hostId, cpu: box.cpu, ramMb: guestRamMb(box), diskGb: box.diskGb, gpus: box.gpus ?? 0,
    at: sql`clock_timestamp() + make_interval(secs => ${at})`,
  });
}

/**
 * Whether a row is a hot-paused box whose VM may still hold its place on its host: stopped, its window not
 * over by more than the stop's own time, and its end not reported yet.
 */
export function hotPauseHeld(row: { state?: string | null; hotPausedUntil?: Date | string | null }, now = Date.now()): boolean {
  if (row.state !== 'stopped' || !row.hotPausedUntil) return false;
  const until = new Date(row.hotPausedUntil).getTime();
  return Number.isFinite(until) && until + HOT_PAUSE_STOP_GRACE_S * 1000 > now;
}

/**
 * The host reports a hot pause ended with the box stopped (its stop ran, or its VM was gone): clear the mark,
 * record what that stop saved, and give back the capacity the pause kept booked, but only while the row is
 * still stopped under the pause's capture. A box started again since has the booking (its resume booked
 * nothing); one stopped again by a later stop has a newer capture and is left alone.
 */
export async function endHotPause(
  hostId: string, sandboxId: string, captureToken: string, memorySaved: boolean | null,
): Promise<{ ended: boolean; released: boolean }> {
  const rec = memorySaved === null ? null : lastStopRecord(memorySaved, captureToken);
  const set: Record<string, unknown> = { hotPausedUntil: null };
  // What the stop saved, on the record the pause wrote, while the box is still that stop's.
  if (rec) {
    set.metadata = sql`CASE WHEN ${sandboxes.state} = 'stopped'
        THEN jsonb_set(COALESCE(${sandboxes.metadata}, '{}'::jsonb), ${'{' + LAST_STOP_KEY + '}'}::text[], ${JSON.stringify(rec)}::jsonb)
        ELSE ${sandboxes.metadata} END`;
  }
  const rows = await db.update(sandboxes)
    .set(set)
    .where(and(
      eq(sandboxes.id, sandboxId), eq(sandboxes.hostId, hostId), isNotNull(sandboxes.hotPausedUntil),
      eq(sandboxes.snapCaptureToken, captureToken), sql`${sandboxes.deletedAt} IS NULL`,
    ))
    .returning({
      state: sandboxes.state, cpu: sandboxes.cpu, ramMb: sandboxes.ramMb, burstRamMb: sandboxes.burstRamMb,
      diskGb: sandboxes.diskGb, gpus: sandboxes.gpus,
      // Whether the hold still counts (the statement's snapshot: the mark before this UPDATE cleared it). One
      // that ran out has been taken back by a recompute already; giving it back again would book the host
      // below what it runs.
      held: sql<boolean>`(SELECT p.hot_paused_until > NOW() - make_interval(secs => ${HOT_PAUSE_STOP_GRACE_S})
                            FROM ${sandboxes} p WHERE p.id = ${sandboxId})`,
    });
  const row = rows[0];
  if (!row) return { ended: false, released: false };
  if (row.state !== 'stopped' || row.held !== true) return { ended: true, released: false };
  await releaseCapacity(hostId, row.cpu, guestRamMb(row), row.diskGb, row.gpus ?? 0);
  return { ended: true, released: true };
}
