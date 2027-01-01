// Persist profiles. A browser created with `persist: true` and a `profile_id` holds that profile
// (profileLease.ts takeLease) until it is deleted, and every stop the API makes saves it
// into the profile first, in the profile's format, then stops it:
//   - pause and delete (service.ts pauseBrowser, deleteBrowser) call saveBeforeStop around their stop;
//   - max_duration_minutes, pause or delete (expiry.ts), runs the same off the sweep's pass;
//   - the idle timeout: the reconciler's idle sweep leaves a live persist browser's sandbox out
//     (persistSql.ts), and stopIdlePersistBrowsers here stops it, after the save, with the same
//     predicate (reconciler.ts idleStopEligibleSql).
//
// ONE SAVE AT A TIME. A save-before-stop holds a claim on the browser's row (persist_claim) from
// before the save until after the stop. A second pause or delete, a retried DELETE, or a sweep that
// finds it held waits for it, then finds the browser no longer running and stops it without saving
// again. A claim older than PERSIST_SAVE_BUDGET_MS plus a minute (its holder died) is taken over.
//
// TIME. A pause or a delete answers a request the edge cuts off at 90 s, so its save gets
// REQUEST_SAVE_BUDGET_MS; a sweep's save gets PERSIST_SAVE_BUDGET_MS. Past its budget the browser
// stops without the save. The stop always happens: a save that fails or runs out of time is recorded
// on the browser (last_persist_error) and never keeps it running or blocks a delete. A crash, a host
// loss, or a stop made outside the browsers API (the sandbox API, a spending limit) saves nothing:
// the profile keeps its last good save.

import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { BrowserError } from './service';
import { CAPTURE_TIMEOUT_MS, persistSave } from './profiles';
import { persistBrowserSandboxSql } from './persistSql';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { idleStopEligibleSql } from '../reconciler';
import { auditRaw } from '../audit';

type Row = typeof browsers.$inferSelect;
export type Persisting = Pick<Row, 'id' | 'orgId' | 'profileId' | 'persist' | 'sandboxId'>;

/**
 * A sweep's save: save-profile's own limits. A state capture is one exec of at most 60 s
 * (profiles.ts GUEST_STEP_TIMEOUT_MS); a full save copies for at most CAPTURE_TIMEOUT_MS and gets
 * as long again to move the archive into storage. Past it, the browser stops without it.
 */
export const PERSIST_SAVE_BUDGET_MS = 2 * CAPTURE_TIMEOUT_MS;
/** A pause's or a delete's save, inside the edge's 90 s request limit with the stop after it. */
export const REQUEST_SAVE_BUDGET_MS = 45_000;
/** A claim this old was left by a holder that died: the next stop takes it over. */
const CLAIM_STALE_MS = PERSIST_SAVE_BUDGET_MS + 60_000;
/** Test seams: the budgets in force, and a wait for every save-then-stop a sweep started. */
export const __persistTest = {
  // invmAgent.ts EXEC_HEARTBEAT_MS: an exec running this long refreshes last_activity_at itself.
  sweepBudgetMs: PERSIST_SAVE_BUDGET_MS, requestBudgetMs: REQUEST_SAVE_BUDGET_MS, heartbeatMs: 30_000,
  settle: () => Promise.all([...running.values()].map((r) => r.done)),
};

type Outcome = { code: string; message: string } | null;
const outcomeOf = (e: unknown): NonNullable<Outcome> => e instanceof BrowserError
  ? { code: e.code, message: e.message }
  : { code: 'browser_profile_save_failed', message: `the browser could not be saved into its profile: ${(e as Error)?.message ?? e}` };

/** The save's outcome on the browser: a success stamps last_persist_at and clears the error. */
async function record(b: Persisting, outcome: Outcome): Promise<void> {
  const now = new Date();
  try {
    await db.update(browsers).set(outcome
      ? { lastPersistError: { ...outcome, at: now.toISOString() }, updatedAt: now }
      : { lastPersistAt: now, lastPersistError: null, updatedAt: now }).where(eq(browsers.id, b.id));
  } catch (e) { console.warn(`[browsers] persist outcome of ${b.id} not recorded: ${(e as Error).message}`); }
  // A profile written by the system, as save-profile's audit row records one written by a caller.
  void auditRaw({
    orgId: b.orgId, action: 'browser.save_profile', resourceType: 'browser_profile', resourceId: b.profileId,
    actorType: 'system', status: outcome ? 'error' : 'ok', metadata: { browser_id: b.id, persist: true, ...(outcome ? { code: outcome.code } : {}) },
  });
}

// ── the claim ───────────────────────────────────────────────────────────────

/** Take the browser's save claim, waiting up to `waitMs` for a holder to let it go. Null: not taken. */
async function claim(id: string, waitMs: number): Promise<string | null> {
  const token = ulid();
  const end = Date.now() + waitMs;
  for (;;) {
    const [won] = await db.update(browsers).set({ persistClaim: token, persistClaimAt: new Date() })
      .where(and(eq(browsers.id, id), or(isNull(browsers.persistClaim), lt(browsers.persistClaimAt, new Date(Date.now() - CLAIM_STALE_MS)))))
      .returning({ id: browsers.id });
    if (won) return token;
    if (Date.now() >= end) return null;
    await Bun.sleep(250);
  }
}
const releaseClaim = (id: string, token: string) =>
  db.update(browsers).set({ persistClaim: null, persistClaimAt: null }).where(and(eq(browsers.id, id), eq(browsers.persistClaim, token)))
    .then(() => {}, (e) => console.warn(`[browsers] persist claim of ${id} not released: ${(e as Error).message}`));

const noop = async () => {};

/**
 * Save a persist browser into its profile before it stops; call the returned function once the stop
 * is done. One at a time per browser (the claim above): a stop that finds another one running waits
 * for it, and then has nothing left to save. Never throws, and returns within `budgetMs` (plus the
 * wait), however the save goes. Saves only a ready, live browser whose sandbox runs: a paused one
 * saved when it paused, and a starting one has nothing of its own yet.
 */
export async function saveBeforeStop(b: Persisting, budgetMs = __persistTest.requestBudgetMs): Promise<() => Promise<void>> {
  if (!b.persist || !b.profileId || !b.sandboxId) return noop;
  const token = await claim(b.id, budgetMs).catch(() => null);
  // Still held after the wait: stop without saving (the holder's save is cut short by the stop), and say so.
  if (!token) {
    await record(b, { code: 'save_in_progress', message: 'another save of this browser was still running; it stopped without saving again' });
    return noop;
  }
  const release = () => releaseClaim(b.id, token);
  const [live] = await db.select({ state: sandboxes.state }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.id, b.id), isNotNull(browsers.readyAt), isNull(browsers.failedAt), isNull(browsers.deletedAt), isNull(sandboxes.deletedAt)))
    .limit(1).catch(() => []);
  if (live?.state !== 'running') return release;
  // An archive slot is waited for at most half the budget, so the copy still has its time.
  const save = persistSave(b.orgId, b.profileId, b.id, b.sandboxId, Date.now() + budgetMs / 2)
    .then(() => record(b, null), (e) => record(b, outcomeOf(e)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), budgetMs); });
  const first = await Promise.race([save.then(() => 'done' as const), late]);
  clearTimeout(timer);
  // Out of time: recorded now, and the browser stops. A save that still finishes records its own
  // outcome over this one (its guest reads fail once the browser has stopped, so it rarely does). The
  // claim is held until that save settles, not just until the stop: a resume and a second stop meanwhile
  // wait for it, so two captures never run at once and an older one never lands after a newer one.
  if (first === 'late') {
    await record(b, { code: 'browser_profile_save_failed', message: `the save did not finish within ${Math.round(budgetMs / 1000)} s; the browser stopped without it` });
    return async () => { void save.finally(release); };
  }
  return release;
}

// ── sweeps ──────────────────────────────────────────────────────────────────

/** Save-then-stop runs a sweep started, by browser id: never two for one browser, at most
 *  SWEEP_CONCURRENCY at once in this process and PER_ORG of one organization, so one org's many
 *  stopping browsers never hold up another's. A sweep never waits on one; the next pass takes
 *  whatever did not fit. Each is bounded by PERSIST_SAVE_BUDGET_MS, then stops without the save.
 *  The price of fairness: an org whose many persist browsers reach max_duration at once stops them
 *  PER_ORG at a time, so the last can run a few minutes past its expiry (n / PER_ORG saves of a few
 *  seconds each, at most PERSIST_SAVE_BUDGET_MS each). */
const running = new Map<string, { orgId: string; done: Promise<void> }>();
const SWEEP_CONCURRENCY = 16;
const PER_ORG = 2;

/** Start `work` for browser `id` off the sweep's pass. False when it runs already, or no slot is free. */
export function startPersistStop(id: string, orgId: string, work: () => Promise<unknown>): boolean {
  if (running.has(id) || running.size >= SWEEP_CONCURRENCY) return false;
  let mine = 0;
  for (const r of running.values()) if (r.orgId === orgId) mine++;
  if (mine >= PER_ORG) return false;
  const done = work().then(() => {}, (e) => console.warn(`[browsers] persist stop of ${id} failed (retried next pass): ${(e as Error)?.message ?? e}`))
    .finally(() => running.delete(id));
  running.set(id, { orgId, done });
  return true;
}

/** Idle persist browsers read per pass. */
const IDLE_BATCH = 100;

/**
 * The idle timeout of persist browsers: the reconciler's predicate on exactly the sandboxes its own
 * sweep leaves out. Each is saved, then stopped only if it is still running on the start the sweep
 * saw, and nothing used it during the save (last_activity_at unchanged). A save of 30 s or more may
 * refresh last_activity_at itself, so after one only the start is checked. Region leader, from the
 * expiry sweep's pass. Returns the browsers it started on.
 */
export async function stopIdlePersistBrowsers(): Promise<string[]> {
  const eligible = sql`${idleStopEligibleSql()} AND ${persistBrowserSandboxSql(sql`${sandboxes}.id`)}`;
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, b.profile_id, b.persist, b.sandbox_id, e.host_id, e.started_at, e.last_activity_at
      FROM (SELECT id, host_id, started_at::text AS started_at, last_activity_at::text AS last_activity_at
              FROM ${sandboxes} WHERE ${eligible} LIMIT ${IDLE_BATCH}) e
      JOIN browsers b ON b.sandbox_id = e.id AND b.persist AND b.deleted_at IS NULL`) as unknown as
    { id: string; org_id: string; profile_id: string | null; persist: boolean; sandbox_id: string; host_id: string | null; started_at: string | null; last_activity_at: string | null }[];
  const started: string[] = [];
  for (const r of rows) {
    if (!r.host_id) continue;
    const b: Persisting = { id: r.id, orgId: r.org_id, profileId: r.profile_id, persist: r.persist, sandboxId: r.sandbox_id };
    const ok = startPersistStop(r.id, r.org_id, async () => {
      const t0 = Date.now();
      const release = await saveBeforeStop(b, __persistTest.sweepBudgetMs);
      try {
        // A save this long may have refreshed last_activity_at itself (invmAgent.ts execHeartbeat, every 30 s of an exec).
        const unused = Date.now() - t0 >= __persistTest.heartbeatMs ? sql`TRUE` : sql`last_activity_at IS NOT DISTINCT FROM ${r.last_activity_at}::timestamptz`;
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: r.sandbox_id, hostId: r.host_id!,
          extraWhere: sql`started_at IS NOT DISTINCT FROM ${r.started_at}::timestamptz AND ${unused}`,
        });
        if (commandId) {
          await db.update(browsers).set({ updatedAt: new Date() }).where(eq(browsers.id, r.id));
          console.log(`[browsers] idle persist browser ${r.id}: saved, then stopped`);
        }
      } finally { await release(); }
    });
    if (ok) started.push(r.id);
  }
  return started;
}
