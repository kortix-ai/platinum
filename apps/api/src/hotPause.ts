// HOT PAUSE: a granted org's /pause keeps the VM paused in place for a few
// seconds instead of writing a memory image and stopping it.
//
// The grant is limits.org_overrides[org].hotPause (whole seconds, at most
// HOT_PAUSE_MAX_S = 60), behind flags.hot_pause (off by default: both are
// needed); nothing changes for any other org. The host side is hosts/host-agent
// hot_pause.go.
//
// A granted org may also opt its plain POST /stop in (limits.org_overrides[org].
// hotPauseStop true, config.ts hotPauseStopSecondsFor): a /stop that keeps memory
// then pauses in place and answers exactly as /pause does below. For a client
// whose pause is an SDK's stop() (it keeps memory by default). Every stop the
// control plane makes on its own stays a full stop (hotPause.test.ts pins both).
//
// ── the lifecycle ──────────────────────────────────────────────────────────
//
//   POST /pause     claimAndEnqueueSandboxStop with hint hotPauseS → sandbox.stop
//                   {hotPauseSec}. The host pauses the vCPUs (ch-remote pause)
//                   and completes the stop at once: state 'stopped', capture
//                   token = the stop command (as today), result.hotPause, which
//                   counts only for a command that asked for it. Billing settles
//                   the compute interval exactly as for any stop. The row gets
//                   hot_paused_until; the host's capacity stays booked (below).
//                   /pause answers state stopped, memory_saved null (nothing is
//                   saved yet: the memory is only in the paused VM),
//                   memory_in_place true and hot_pause_until; GET shows
//                   memory_saved once the stop that ends the pause has run.
//   POST /resume    a resident start, as today (no capacity booked on this path),
//   (/start)        except that a hot row is never moved for capacity or CPU
//                   load: its room on its host is still booked. /start of a hot
//                   row takes /resume's path for the same reason (its own
//                   booking would count the box twice). The host resumes the
//                   vCPUs; result.hotPause marks the start's record (hot_resume).
//                   A start that arrives while the host is stopping the box
//                   waits for that stop, then restores what it saved.
//                   flags.hot_resume_fast (per org hotResumeFast): a client's
//                   resume (or /start) of it takes /start's fast path instead,
//                   with the same rule: its claim takes the box only while it
//                   is still hot, and its command goes out behind that claim
//                   booking nothing (sandboxStartTerminal.ts
//                   prepareHotResidentTerminal); its report may commit in one
//                   round trip. Anything else goes /resume's own way.
//   window ends     the host runs the stop the pause would have been (pauseAndSave
//   (or pressure,   with the pause's token) and reports POST /internal/hosts/:id/
//   agent restart,  sandboxes/:sbx/hot-pause-ended: hot_paused_until is cleared,
//   another op)     last_stop records what that stop saved, and the booked
//                   capacity is given back if the row is still stopped.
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
// stop has run, however long that stop takes. Its completion does not release
// the capacity (every other stop does) and records a hold instead: a
// host_recent_reservations row of that box, dated far enough ahead that the
// capacity recomputes (which keep a host's booking up to live + recent
// reservations) count it for the window plus HOT_PAUSE_HOLD_MAX_S. The hold ends
// when the host reports the stop ran (hot-pause-ended: the row is deleted and
// the booking given back in one transaction), when the box runs again (it
// inherits the booking; a resident resume books nothing), when it is deleted or
// leaves the host (its completion drops the hold; a delete gives the booking
// back), or, when no report ever comes, at the bound. The hold is at the guest's
// RAM (GUEST_RAM_SQL), as the recomputes count a live box.
//
// An archive, a migration, a resize or a restore of the stopped box books its
// own capacity while the hold still counts, until its completion drops it.
//
// ── what is kept, and what a granted org takes on ──────────────────────────
//
// Before the vCPUs pause, the host syncs the guest's disk (fs_freeze + fs_thaw,
// or sync); a guest that cannot sync in time is stopped as before. Until the
// window ends (60 s at most, the grant's value) the memory is only in the
// paused VM. A host crash, or that VM's hypervisor dying, inside the window
// loses the memory and at most the writes of the milliseconds between that
// sync and the pause: the disk as of the sync is kept and the next start
// cold-boots it (memory_saved false), where today's pause has the memory on
// disk at once. A host going down cleanly (a reboot, a poweroff) has its hot
// pauses spilled by the agent before the VM scopes stop, within the agent's
// 45 s drain; an agent restart (a roll) or crash keeps the paused VM (adopted
// with what is left of its window). The /pause answer says so: memory_saved
// null, memory_in_place true, hot_pause_until.
//
// A boot of the box (a start, a resize, an in-place restore: HOT_PAUSE_KEPT_OPS)
// that cannot go on, and whose stop then rolls back on the host, fails with the
// box still stopped and hot (result.hotPauseKept: its mark and its hold stay,
// nothing is given back but a resize's own booking); any other command that
// needed it stopped fails, and is retried. Each such rollback counts as one of
// the host's two retries, after which the box is stopped disk-only: the hold
// never outlives the VM it books.
//
// ── billing ────────────────────────────────────────────────────────────────
//
// Compute stops at the pause, as today (the stop completion settles the
// interval). The RAM a hot-paused VM holds for its window is not billed: the
// box is stopped, and the window is bounded (60 s at most). Storage is billed as
// for any stopped box.

import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hostRecentReservations, sandboxes } from './db/schema';
import { guestRamMb, releaseCapacity } from './scheduler';
import { HOT_PAUSE_MAX_S } from './config';
import { LAST_STOP_KEY, lastStopRecord } from './startRestore';

/**
 * The ops that boot the box they are for. One that fails because the box's hot pause could not be stopped (the
 * host paused the VM in place again) reports state 'stopped' with result.hotPauseKept: the box stays stopped and
 * hot (mark, hold, booked room), never failed-start (host hot_pause.go hotKeptOps).
 */
export const HOT_PAUSE_KEPT_OPS: ReadonlySet<string> = new Set(['sandbox.start', 'sandbox.resize_boot', 'sandbox.restore']);

/**
 * The host's answer to a hot pause, from a sandbox.stop completion result: only for a stop whose command
 * asked for one (payload.hotPauseSec), and never for longer than it asked. Null for any other stop, whatever
 * its result says.
 */
export function hotPauseFromResult(result: unknown, payload: unknown): { windowS: number } | null {
  const asked = (payload as Record<string, unknown> | null | undefined)?.hotPauseSec;
  if (typeof asked !== 'number' || !Number.isSafeInteger(asked) || asked < 1) return null;
  if (!result || typeof result !== 'object') return null;
  const h = (result as Record<string, unknown>).hotPause;
  if (!h || typeof h !== 'object') return null;
  const w = (h as Record<string, unknown>).windowS;
  if (typeof w !== 'number' || !Number.isSafeInteger(w) || w < 1) return null;
  return { windowS: Math.min(w, asked, HOT_PAUSE_MAX_S) };
}

/**
 * How long past hot_paused_until (the window's end, when the host starts the stop) a hot-paused box keeps its
 * host booked if no end report comes: the longest that stop may take (pauseAndSave: up to 150 s behind the
 * previous stop's upload, up to 900 s for an on-demand restore's prefault, then the image itself), and the
 * host's report retries. The hold ends at the report, or at this bound when the report never comes (the host
 * is gone).
 */
export const HOT_PAUSE_HOLD_MAX_S = 1200;

/** sandboxes.hot_paused_until for a hot pause completing now: the end of its window. */
export function hotPausedUntilSql(windowS: number) {
  return sql`NOW() + make_interval(secs => ${Math.min(windowS, HOT_PAUSE_MAX_S)})`;
}

/**
 * Keep a hot-paused box's capacity booked on its host in place of the release every other stop does: a
 * reservation of that box (sandbox_id) the recomputes count until its end is reported, or HOT_PAUSE_HOLD_MAX_S
 * past the window, at the guest's RAM as the recomputes count a live box (scheduler.ts GUEST_RAM_SQL).
 */
export async function holdHotPauseCapacity(
  tx: any, hostId: string,
  box: { id: string; cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number; gpus?: number | null },
  windowS: number,
): Promise<void> {
  await tx.insert(hostRecentReservations).values({
    hostId, sandboxId: box.id, cpu: box.cpu, ramMb: guestRamMb(box), diskGb: box.diskGb, gpus: box.gpus ?? 0,
    // Counted while at > now() - RESERVATION_GRACE_S: the window, the bound, and that grace.
    at: sql`clock_timestamp() + make_interval(secs => ${Math.min(windowS, HOT_PAUSE_MAX_S) + HOT_PAUSE_HOLD_MAX_S})`,
  });
}

/** Take a box's hot pause hold away (its end was reported, it runs again, or it was deleted or moved). */
export async function dropHotPauseHold(tx: any, hostId: string, sandboxId: string): Promise<void> {
  await tx.delete(hostRecentReservations).where(and(
    eq(hostRecentReservations.hostId, hostId), eq(hostRecentReservations.sandboxId, sandboxId)));
}

/**
 * Whether a row is a hot-paused box whose VM may still hold its place on its host: stopped, its end not
 * reported, its hold not past its bound.
 */
export function hotPauseHeld(row: { state?: string | null; hotPausedUntil?: Date | string | null }, now = Date.now()): boolean {
  if (row.state !== 'stopped' || !row.hotPausedUntil) return false;
  const until = new Date(row.hotPausedUntil).getTime();
  return Number.isFinite(until) && until + HOT_PAUSE_HOLD_MAX_S * 1000 > now;
}

/**
 * The host reports a hot pause ended with the box stopped (its stop ran, or its VM was gone): clear the mark,
 * record what that stop saved, take the hold away and give back the capacity the pause kept booked, in one
 * transaction, but only while the row is still stopped under the pause's capture and its hold still counted.
 * A box started again since has the booking (its resume booked nothing); one stopped again by a later stop
 * has a newer capture and is left alone; a hold past its bound was taken back by a recompute already.
 */
export async function endHotPause(
  hostId: string, sandboxId: string, captureToken: string, memorySaved: boolean | null,
): Promise<{ ended: boolean; released: boolean; pending?: true }> {
  const rec = memorySaved === null ? null : lastStopRecord(memorySaved, captureToken);
  const set: Record<string, unknown> = { hotPausedUntil: null };
  // What the stop saved, on the record of the pause's stop, while the box is still that stop's.
  if (rec) {
    set.metadata = sql`CASE WHEN ${sandboxes.state} = 'stopped'
        THEN jsonb_set(COALESCE(${sandboxes.metadata}, '{}'::jsonb), ${'{' + LAST_STOP_KEY + '}'}::text[], ${JSON.stringify(rec)}::jsonb)
        ELSE ${sandboxes.metadata} END`;
  }
  return db.transaction(async (tx: any) => {
    const rows = await tx.update(sandboxes)
      .set(set)
      .where(and(
        eq(sandboxes.id, sandboxId), eq(sandboxes.hostId, hostId), isNotNull(sandboxes.hotPausedUntil),
        eq(sandboxes.snapCaptureToken, captureToken), sql`${sandboxes.deletedAt} IS NULL`,
      ))
      .returning({
        state: sandboxes.state, cpu: sandboxes.cpu, ramMb: sandboxes.ramMb, burstRamMb: sandboxes.burstRamMb,
        diskGb: sandboxes.diskGb, gpus: sandboxes.gpus,
        // Whether the hold still counted (the statement's snapshot: the mark before this UPDATE cleared it).
        held: sql<boolean>`(SELECT p.hot_paused_until > NOW() - make_interval(secs => ${HOT_PAUSE_HOLD_MAX_S})
                              FROM ${sandboxes} p WHERE p.id = ${sandboxId})`,
      });
    const row = rows[0];
    if (!row) {
      // The report can overtake the pause's own completion (a window of seconds against a completion held up by
      // a control-plane outage): the pause's sandbox.stop is not finalized yet, so nothing is marked to end. The
      // host keeps its report and sends it again (hot_pause.go hotSendEnd); every other miss is final.
      const [cmd] = await tx.select({ id: hostCommands.id }).from(hostCommands).where(and(
        eq(hostCommands.id, captureToken), eq(hostCommands.hostId, hostId), eq(hostCommands.sandboxId, sandboxId),
        eq(hostCommands.op, 'sandbox.stop'), sql`${hostCommands.finishedAt} IS NULL`,
      )).limit(1);
      return cmd ? { ended: false, released: false, pending: true } : { ended: false, released: false };
    }
    await dropHotPauseHold(tx, hostId, sandboxId);
    if (row.state !== 'stopped' || row.held !== true) return { ended: true, released: false };
    await releaseCapacity(hostId, row.cpu, guestRamMb(row), row.diskGb, row.gpus ?? 0, tx);
    return { ended: true, released: true };
  });
}
