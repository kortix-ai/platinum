// Idle sessions END for the vendors whose contract says so (Kernel timeout_seconds, Anchor
// session.timeout.idle_timeout): after that long with no client activity, the session is
// released as an SDK release would release it (its profile saved first when this layer saves it,
// then the browser deleted) instead of paused. A native idle timeout only pauses: a paused
// browser keeps its disk and memory snapshot and is outside the org's running-browser cap, so a
// forgotten session would be kept (and billed for its storage) for good, its profile never saved.
//
// Activity is what those vendors count: anything a client sends (the native idle clock,
// sandboxProxy.ts), and an OPEN CDP or live-view connection. Open connections are known from the
// held-socket registry (heldActivity.ts): a session any live API process holds is never ended, and
// nothing is ended while any live process's beat is stale. A browser a person holds (an active
// handoff) is never ended.
//
// The vendor create stores the idle minutes in the browser's metadata (BOOK.idleEnd, reserved to
// this layer: a native create carrying any pt.compat. key is refused, api/browsers.ts). This
// sweep, on the region leader every minute, for this region's sandboxes:
//   1. reads candidates whose idle clock ran out (the auto-stop clock of reconciler.ts
//      enforceIdleStop: GREATEST(last_activity_at, created_at), with a fresh start's grace),
//      least recently tried first;
//   2. CLAIMS each one, atomically with that same condition, by taking the browser delete mark
//      (browsers/lifetimeKey.ts deletingSql) that the start and resume claims refuse, so an owner's
//      resume or an edge auto-resume and this end never both win;
//   3. re-checks, before the profile save and again before the delete, that the mark is still its
//      own, the state unchanged and no activity came after the claim; any doubt releases the mark
//      and leaves the browser as it was (a save that outlives the exec heartbeat reads as activity,
//      and that browser is ended one idle window later);
//   4. checks it still leads before each browser, so a pass that outlives its lease stops.
//
// The browser also carries a native idle timeout IDLE_BACKSTOP_MIN longer: if this sweep cannot
// run, the browser pauses rather than running on. A paused one is ended on a later pass, unless
// this layer saves its profile at release (a paused browser's profile cannot be read): that one
// stays paused, its state kept, until a client wakes it (its idle clock then runs again) or its
// owner deletes it. Nothing is ever deleted unsaved that this layer was to save.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client';
import { auditRaw } from '../../audit';
import type { AuthCtx } from '../../auth';
import { regionScope } from '../../regionSql';
import { BrowserError, deleteBrowser } from '../../browsers/service';
import { saveProfile } from '../../browsers/profiles';
import { HANDOFF_KEY_PREFIX } from '../../browsers/live';
import { LIFETIME_KEY, deletingSql } from '../../browsers/lifetimeKey';
import { BOOK, IDLE_BACKSTOP_MIN } from './core/mapping';
import { HELD_EXPIRE_MS, HELD_KEY_PREFIX, HELD_STALE_MS } from './heldActivity';
import { persistOf } from './core/session';
import type { NativeBrowser } from './core/types';

export { IDLE_BACKSTOP_MIN };
export const IDLE_END_SWEEP_MS = 60_000;
/** Idle this much longer than asked before a session is ended: the activity clock is written at
 *  most every 30 s (and a held socket's every 15 s), so a session just past its timeout by the
 *  clock may have been in use a moment ago. */
export const IDLE_SLACK_MIN = 1;
/** After any sign the database lost writes (a failed or slow pass, a gap between passes), the sweep
 *  ends a session only once it has run healthy for that session's idle window and this much more:
 *  activity written while the database was down is lost, and the clock reads stale until clients
 *  write again. */
export const HEALTH_MARGIN_MS = 60_000;
/** A pass whose candidate read took longer than this, or that comes this long after the last
 *  healthy one, counts as unhealthy. */
export const HEALTH_SLOW_MS = 5_000;
export const HEALTH_GAP_MS = 150_000;
/** Candidates read per pass; the next pass takes the rest. */
export const IDLE_END_BATCH = 200;
/** A browser whose delete was refused (a live child sandbox) is tried again after this long. */
export const IDLE_END_RETRY_MS = 10 * 60_000;
/** When this sweep last tried to end a browser it could not delete (epoch ms), on the browser. */
export const IDLE_END_TRIED = 'pt.compat.idle_end_tried';

export type IdleRow = { id: string; org_id: string; sandbox_id: string; metadata: Record<string, string> | null; state: string };
/** A claimed browser: the delete mark this pass holds (the database clock, epoch ms). */
export type Claim = { mark: number; state: string };
export type IdleOutcome = {
  id: string; ended: boolean; saved: 'saved' | 'not_saved' | 'native' | 'none';
  why?: string;
  /** Not ended: another pass or its owner had it, a client came back, or the sweep has not yet
   *  run healthy for the session's idle window since the database last failed. */
  skipped?: 'not_claimed' | 'active_again' | 'has_children' | 'not_leader' | 'unhealthy';
};

/** The browser's own org acting on its own browser, as the expiry sweep acts (browsers/expiry.ts). */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

const idleMinutes = sql`(b.metadata ->> ${BOOK.idleEnd})::int`;
const nowMs = sql`floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint`;
const markOf = sql`(s.metadata -> ${LIFETIME_KEY} -> 'deleting')`;
const handoffActive = sql`EXISTS (SELECT 1 FROM region_state r
  WHERE r.key = ${HANDOFF_KEY_PREFIX} || s.id AND (r.value ->> 'status') = 'active')`;

// The held-socket registry (heldActivity.ts): one beat row per API process. A beat younger than
// HELD_EXPIRE_MS is a live process; one younger than that but older than HELD_STALE_MS is a live
// process that stopped beating (its writes fail, its pool is saturated, its loop is stuck). One
// older than HELD_EXPIRE_MS holds nothing: a live process whose beat has not landed for
// HELD_FENCE_MS closed what it held (heldActivity.ts fence).
const beatAt = sql`(CASE WHEN (h.value ->> 'at') ~ '^[0-9]{1,15}$' THEN (h.value ->> 'at')::bigint ELSE 0 END)`;
const liveBeat = sql`h.key LIKE ${`${HELD_KEY_PREFIX}%`} AND ${beatAt} >= ${nowMs} - ${HELD_EXPIRE_MS}`;
/** A live process holds an open socket to the browser. */
const heldByAny = sql`EXISTS (SELECT 1 FROM region_state h WHERE ${liveBeat}
  AND ((h.value ->> 'all') = 'true' OR (h.value -> 'held') @> jsonb_build_array(s.id)))`;
/** Some live process has not beaten for HELD_STALE_MS: what it holds is unknown, so nothing ends. */
const staleBeat = sql`EXISTS (SELECT 1 FROM region_state h WHERE ${liveBeat} AND ${beatAt} < ${nowMs} - ${HELD_STALE_MS})`;

/** Whether every live process's beat is fresh. */
export async function beatsFresh(): Promise<boolean> {
  const rows = await db.execute(sql`SELECT NOT ${staleBeat} AS fresh`) as unknown as { fresh: boolean }[];
  return rows[0]?.fresh === true;
}

/** Beat rows of processes gone for an hour are removed (they already block nothing). */
export async function pruneBeats(): Promise<void> {
  await db.execute(sql`DELETE FROM region_state h WHERE h.key LIKE ${`${HELD_KEY_PREFIX}%`} AND ${beatAt} < ${nowMs} - 3600000`);
}

/** The browser's idle clock ran out, by the condition every step re-reads. Aliases b and s. */
export function idleSql(): SQL {
  return sql`b.ready_at IS NOT NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL AND s.deleted_at IS NULL
    AND (b.metadata ->> ${BOOK.vendor}) IN ('kernel', 'anchor')
    AND (b.metadata ->> ${BOOK.idleEnd}) ~ '^[1-9][0-9]{0,4}$'
    AND s.state IN ('running', 'stopped', 'archived')
    AND GREATEST(s.last_activity_at, s.created_at) < NOW() - make_interval(mins => ${idleMinutes} + ${IDLE_SLACK_MIN})
    AND (s.state <> 'running' OR COALESCE(s.started_at, s.created_at) < NOW() - make_interval(mins => ${idleMinutes} + ${IDLE_SLACK_MIN}))
    AND (s.state = 'running' OR (b.metadata ->> ${BOOK.persist}) IS DISTINCT FROM 'release')
    AND NOT ${handoffActive}
    AND NOT ${heldByAny} AND NOT ${staleBeat}
    AND (s.region IS NULL OR s.region = '' OR ${regionScope(sql`s.region`)})`;
}

/** Candidates, least recently tried first; one whose delete was refused waits IDLE_END_RETRY_MS. */
export async function idleRows(limit = IDLE_END_BATCH): Promise<IdleRow[]> {
  const tried = sql`(b.metadata ->> ${IDLE_END_TRIED})`;
  return await db.execute(sql`
    SELECT b.id, b.org_id, s.id AS sandbox_id, b.metadata, s.state
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE ${idleSql()} AND NOT ${deletingSql('s.')}
       AND (${tried} IS NULL OR ${tried} !~ '^[0-9]{1,15}$' OR ${tried}::bigint < ${nowMs} - ${IDLE_END_RETRY_MS})
     ORDER BY (CASE WHEN ${tried} ~ '^[0-9]{1,15}$' THEN ${tried}::bigint ELSE 0 END), b.id
     LIMIT ${limit}`) as unknown as IdleRow[];
}

/** Takes the delete mark on the browser's sandbox, only while it is still idle and unmarked. */
export async function claimIdle(row: IdleRow): Promise<Claim | null> {
  const rows = await db.execute(sql`
    UPDATE sandboxes s
       SET metadata = jsonb_set(
             CASE WHEN jsonb_typeof(s.metadata -> ${LIFETIME_KEY}) = 'object' THEN s.metadata
                  ELSE jsonb_set(COALESCE(s.metadata, '{}'::jsonb), ${`{${LIFETIME_KEY}}`}::text[], '{}'::jsonb) END,
             ${`{${LIFETIME_KEY},deleting}`}::text[], to_jsonb(${nowMs}::bigint))
      FROM browsers b
     WHERE b.id = ${row.id} AND s.id = b.sandbox_id AND ${idleSql()} AND NOT ${deletingSql('s.')}
    RETURNING (s.metadata -> ${LIFETIME_KEY} ->> 'deleting')::bigint AS mark, s.state`) as unknown as { mark: string | number; state: string }[];
  return rows[0] ? { mark: Number(rows[0].mark), state: rows[0].state } : null;
}

/** The claim still stands: the mark is this pass's, the state as claimed, nobody held or used it since. */
export async function stillIdle(row: IdleRow, c: Claim): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 AS yes FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.id = ${row.id} AND b.deleted_at IS NULL AND s.deleted_at IS NULL
       AND ${markOf} = to_jsonb(${c.mark}::bigint) AND s.state = ${c.state}
       AND GREATEST(s.last_activity_at, s.created_at) <= to_timestamp(${c.mark}::bigint / 1000.0)
       AND NOT ${handoffActive} AND NOT ${heldByAny} AND NOT ${staleBeat}`) as unknown as unknown[];
  return rows.length > 0;
}

/** Gives the mark back (only this pass's), leaving no empty lifetime object behind. */
export async function releaseClaim(row: IdleRow, c: Claim): Promise<void> {
  await db.execute(sql`
    UPDATE sandboxes s
       SET metadata = CASE WHEN (s.metadata -> ${LIFETIME_KEY}) - 'deleting' = '{}'::jsonb
                           THEN s.metadata - ${LIFETIME_KEY}
                           ELSE s.metadata #- ${`{${LIFETIME_KEY},deleting}`}::text[] END
     WHERE s.id = ${row.sandbox_id} AND ${markOf} = to_jsonb(${c.mark}::bigint)`);
}

/** last_error of a browser this sweep ended. */
export const idleEndReason = (vendor: string, minutes: string) =>
  `ended after ${minutes} idle minute${minutes === '1' ? '' : 's'} (${vendor === 'kernel' ? 'Kernel timeout_seconds' : 'Anchor idle_timeout'})`;

/** Records why the browser ended, only when this pass's delete is what ended it (its deleted_at
 *  is from after `before`): an owner's DELETE or another pass that got there first records nothing. */
export async function recordEnded(row: IdleRow, outcome: IdleOutcome, before: Date): Promise<boolean> {
  const m = row.metadata ?? {};
  const marked = await db.execute(sql`
    UPDATE browsers SET last_error = ${idleEndReason(m[BOOK.vendor] ?? '', m[BOOK.idleEnd] ?? '')}
     WHERE id = ${row.id} AND deleted_at >= ${before.toISOString()}::timestamptz AND last_error IS NULL
    RETURNING id`) as unknown as { id: string }[];
  if (!marked.length) return false;
  void auditRaw({
    orgId: row.org_id, action: 'browser.compat_idle_end', resourceType: 'browser', resourceId: row.id,
    actorType: 'system', status: 'ok',
    metadata: { vendor: m[BOOK.vendor], idle_minutes: Number(m[BOOK.idleEnd]), state: row.state, profile: outcome.saved, ...(outcome.why ? { why: outcome.why } : {}) },
  });
  return true;
}

/** A delete refused for now: the browser waits IDLE_END_RETRY_MS before it is tried again. */
export async function markTried(row: IdleRow): Promise<void> {
  await db.execute(sql`UPDATE browsers SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), ${`{${IDLE_END_TRIED}}`}::text[], to_jsonb(${nowMs}::text))
                        WHERE id = ${row.id}`);
}

export type IdleDeps = {
  rows: () => Promise<IdleRow[]>;
  /** Every live process's held-socket beat is fresh (heldActivity.ts). */
  beatsFresh: () => Promise<boolean>;
  claim: (row: IdleRow) => Promise<Claim | null>;
  stillIdle: (row: IdleRow, c: Claim) => Promise<boolean>;
  release: (row: IdleRow, c: Claim) => Promise<void>;
  save: (auth: AuthCtx, browserId: string, profileId: string) => Promise<unknown>;
  remove: (auth: AuthCtx, browserId: string) => Promise<unknown>;
  record: (row: IdleRow, outcome: IdleOutcome, before: Date) => Promise<boolean>;
  tried: (row: IdleRow) => Promise<void>;
};

export const productionIdleDeps: IdleDeps = {
  rows: () => idleRows(),
  beatsFresh,
  claim: claimIdle,
  stillIdle,
  release: releaseClaim,
  save: (auth, id, profileId) => saveProfile(auth, id, profileId),
  // DESTROY(browser-compat-idle-end): the vendor's own contract, asked for at create (BOOK.idleEnd); claimed under the delete mark, deleted as DELETE /v1/browsers/:id.
  remove: (auth, id) => deleteBrowser(auth, id),
  record: recordEnded,
  tried: markTried,
};

/**
 * Ends one idle browser: claims it, re-checks, saves its profile first when this layer saves it
 * (BOOK.persist "release"; only a running browser reaches here with one), re-checks, then deletes
 * it whether or not the save worked (as an SDK release does). A delete the sandbox API refuses for
 * now (a live child) gives the mark back and is tried again IDLE_END_RETRY_MS later.
 */
export async function endIdle(row: IdleRow, deps: IdleDeps): Promise<IdleOutcome> {
  const auth = ownerOf(row.org_id);
  const p = persistOf({ metadata: row.metadata ?? {}, profile_id: null } as unknown as NativeBrowser);
  let saved: IdleOutcome['saved'] = p ? (p.by === 'native' ? 'native' : 'not_saved') : 'none';
  const claim = await deps.claim(row);
  if (!claim) return { id: row.id, ended: false, saved, skipped: 'not_claimed' };
  let why: string | undefined;
  try {
    if (p?.by === 'release') {
      if (claim.state !== 'running') {
        // The query keeps such a browser paused; a state that changed under the claim lands here.
        await deps.release(row, claim);
        return { id: row.id, ended: false, saved, skipped: 'active_again' };
      }
      if (!await deps.stillIdle(row, claim)) {
        await deps.release(row, claim);
        return { id: row.id, ended: false, saved, skipped: 'active_again' };
      }
      try { await deps.save(auth, row.id, p.profileId); saved = 'saved'; }
      catch (e) { why = `profile save failed: ${(e as Error).message}`.slice(0, 300); }
    }
    if (!await deps.stillIdle(row, claim)) {
      await deps.release(row, claim);
      return { id: row.id, ended: false, saved, skipped: 'active_again', ...(why ? { why } : {}) };
    }
    const before = new Date();
    try {
      await deps.remove(auth, row.id);
    } catch (e) {
      if (!(e instanceof BrowserError) || e.code !== 'sandbox_has_children') throw e;
      await deps.release(row, claim);
      await deps.tried(row);
      return { id: row.id, ended: false, saved, skipped: 'has_children' };
    }
    const outcome: IdleOutcome = { id: row.id, ended: true, saved, ...(why ? { why } : {}) };
    await deps.record(row, outcome, before);
    return outcome;
  } catch (e) {
    await deps.release(row, claim).catch(() => {});
    throw e;
  }
}

/** The sweep's view of the database: since when it has run healthy, and when it last did. The
 *  clock starts at this process's first pass as leader (lastHealthy 0), and again whenever it
 *  regains the lead: a standby that booted hours ago and takes the lease after an outage cannot
 *  vouch for the outage, so it waits out a full window too. */
export type IdleHealth = { healthySince: number; lastHealthy: number };
export const sweepHealth: IdleHealth = { healthySince: 0, lastHealthy: 0 };

/** Whether the sweep has run healthy long enough to end a session with this idle window. */
export const healthyFor = (h: IdleHealth, idleMinutes: number, now: number) =>
  now - h.healthySince >= idleMinutes * 60_000 + IDLE_SLACK_MIN * 60_000 + HEALTH_MARGIN_MS;

/** The database deps, each marking the sweep unhealthy when it throws (a save or a delete that
 *  fails for its own reasons does not: that browser is retried later, the others go on). */
const DB_DEPS = ['rows', 'beatsFresh', 'claim', 'stillIdle', 'release', 'record', 'tried'] as const;
function watched(deps: IdleDeps, sick: () => void): IdleDeps {
  const out = { ...deps } as Record<string, unknown>;
  for (const k of DB_DEPS) {
    const f = deps[k] as (...a: unknown[]) => Promise<unknown>;
    out[k] = async (...a: unknown[]) => { try { return await f(...a); } catch (e) { sick(); throw e; } };
  }
  return out as IdleDeps;
}

let inFlight = false;

/** One pass; null when a pass is still running. Stops as soon as this process no longer leads. */
export async function endIdleSessions(
  deps: IdleDeps = productionIdleDeps, isLeader: () => boolean = () => true,
  health: IdleHealth = sweepHealth, now: () => number = Date.now,
): Promise<IdleOutcome[] | null> {
  if (inFlight) return null;
  inFlight = true;
  let sick = false;
  const d = watched(deps, () => { sick = true; });
  try {
    const t0 = now();
    // This process's first pass as leader, or passes that did not run (a stalled leader, a lease
    // handed over): what came before is unknown, so the clock starts now.
    if (!health.lastHealthy || t0 - health.lastHealthy > HEALTH_GAP_MS) health.healthySince = t0;
    const rows = await d.rows();
    if (now() - t0 > HEALTH_SLOW_MS) sick = true;
    // A live process that stopped beating may hold sessions, or have lost their activity writes.
    if (!sick && !await d.beatsFresh()) sick = true;
    if (sick) health.healthySince = now();
    const out: IdleOutcome[] = [];
    let lostLead = false;
    for (const row of rows) {
      if (!isLeader()) {
        lostLead = true;
        out.push({ id: row.id, ended: false, saved: 'none', skipped: 'not_leader' });
        break;
      }
      if (sick || !healthyFor(health, Number(row.metadata?.[BOOK.idleEnd] ?? 0), now())) {
        out.push({ id: row.id, ended: false, saved: 'none', skipped: 'unhealthy' });
        continue;
      }
      try { out.push(await endIdle(row, d)); }
      catch (e: any) {
        // Any failed end waits IDLE_END_RETRY_MS: it neither holds the head of the batch nor
        // reads the browser's profile again every minute.
        await d.tried(row).catch(() => {});
        console.warn(`[compat-browsers] idle end of ${row.id} failed (retried in ${IDLE_END_RETRY_MS / 60_000} min): ${e?.message ?? e}`);
      }
    }
    if (lostLead) health.lastHealthy = 0;
    else if (sick) health.healthySince = now();
    else health.lastHealthy = now();
    const ended = out.filter((o) => o.ended).length;
    if (ended) console.log(`[compat-browsers] idle sessions ended: ${ended}`);
    return out;
  } catch (e) {
    health.healthySince = now();
    throw e;
  } finally {
    inFlight = false;
  }
}

let started = false;
/** Region leader only, every IDLE_END_SWEEP_MS: browsers and sandboxes are regional. */
export function startCompatIdleSweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  let pruned = 0;
  setInterval(() => {
    // Not leading: the health clock starts over when this process leads again.
    if (!isLeader()) { sweepHealth.lastHealthy = 0; return; }
    endIdleSessions(productionIdleDeps, isLeader).catch((e: any) => console.warn(`[compat-browsers] idle sweep failed: ${e?.message ?? e}`));
    if (Date.now() - pruned > 3_600_000) { pruned = Date.now(); pruneBeats().catch(() => {}); }
  }, IDLE_END_SWEEP_MS).unref?.();
}
