// Which exit a managed browser leaves from, when the first one is outside the
// country it asked for.
//
// The provider picks an exit in the country by its own geo database; the sites a
// browser visits use theirs, and the two disagree for some addresses
// (proxy.ts EXIT_TRIES has the one seen on Dev). The exit check (proxy.ts
// managedExit) finds those before the browser is handed out, and asks for
// another exit here: the provider keeps one exit per session key, so another
// exit is another key. The key carries the sandbox's session number
// (sandboxes.metadata.residentialSession, residentialGrants.ts), so moving on is:
//
//   1. the next number on the sandbox row, which every grant from now on is made
//      with (residentialGrants.ts);
//   2. the sandbox's policy pushed to its host again (api/secrets.ts
//      pushEffectivePolicy). Every push re-registers the sandbox's egress proxy,
//      which drops the grant the host holds and every connection made through it
//      (host-agent egressproxy.go proxyRegister), so the next connection fetches
//      a grant for the new key. Measured on Dev 2026-12-04: 0.18-0.23 s for the
//      push through the public API, then ~1 s for the lookup through the new exit.
//      The push takes an exit-move slot (policyApplyGate.ts withExitMoveSlot),
//      never one of the slots tenants' /network and secret pushes share.
//
// A browser started from a saved profile keeps its profile's exit
// (residentialProxy.ts residentialSessionKey), but only while that exit is in the
// country: the number the profile's last accepted exit had is recorded per
// (org, profile, country) in region_state, and the profile's next browser is
// created on it (sandboxes.ts serviceMetadataOf carries it into the create). A
// create that found no exit in the country records the number after the last one
// it tried, so the next starts on keys not tried (the provider keeps a key's exit
// for days: IPRoyal's lifetime is 7 days). Only ever forward, so two browsers of
// one profile that moved on at once agree.
//
// An exit no lookup can place (proxy.ts proxy_exit_unverified) is not given up at
// once: a lookup outage must not move a profile's IP. But an exit no lookup will
// ever place would refuse the profile for as long as the provider keeps it. So the
// record counts such refusals on its number, `u`; the EXIT_UNVERIFIED_MOVE_AFTER-th
// in a row moves it to the next number. A browser that moved before its exit went
// unplaced records the number it reached. An accepted exit clears the count.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pushEffectivePolicy } from '../api/secrets';
import { withExitMoveSlot } from '../policyApplyGate';
import { EXIT_SESSION_STATE_PREFIX, MAX_RESIDENTIAL_SESSION, RESIDENTIAL_EXIT_KEY, RESIDENTIAL_SESSION_KEY, profileSessionKeyFor } from '../residentialGrants';
import type { ResidentialTarget } from '../residentialTargeting';

/** How long a move waits for the host to take the policy again (an nftables apply is sub-100 ms;
 *  Dev measured 0.18-0.23 s end to end). It holds a transaction that long, so it is short. */
export const PUSH_WAIT_MS = 3_000;
/** A push the exit-move gate sheds (policyApplyGate.ts withExitMoveSlot: shed, not queued) is
 *  tried this many times in all, after jittered waits: 75-225 ms times the attempt number, so
 *  moves shed together do not come back together. At most 2.25 s of waiting in all. */
export const PUSH_SHED_TRIES = 5;
const jitteredWait = (attempt: number): number => Math.round(75 * attempt * (1 + 2 * Math.random()));
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The move's push: on its own slots. */
const movePush = (id: string, waitMs: number, out?: { shed: boolean }) => pushEffectivePolicy(id, waitMs, out, { slot: withExitMoveSlot });

/** The profile's record for one target (a country alone, or a state, city, ASN or the mobile pool in
 *  it), under the profile's first session key for that target (residentialGrants.ts
 *  profileSessionKeyFor; for a country alone, the key it always was): the row names neither the
 *  profile nor the org in its key. Per target, so a targeted browser that moves its exit never moves
 *  the record its profile's untargeted browsers start on, and two cities of one profile keep two
 *  (residentialExitRecord.guard.test.ts). */
export function profileExitStateKey(orgId: string, profileId: string, target: ResidentialTarget): string {
  return EXIT_SESSION_STATE_PREFIX + profileSessionKeyFor({ orgId, profileId }, target);
}

const sessionNumber = (v: unknown): number =>
  (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_RESIDENTIAL_SESSION ? v : 0);
const validNumber = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_RESIDENTIAL_SESSION;

/** Consecutive proxy_exit_unverified refusals on one number that move a profile past it. */
export const EXIT_UNVERIFIED_MOVE_AFTER = 2;

/** A profile's record in one country: the number its next browser starts on, and how many
 *  refusals in a row that number's exit has had because no lookup could place it. */
export async function profileExitState(orgId: string, profileId: string, target: ResidentialTarget): Promise<{ n: number; unverified: number }> {
  try {
    const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${profileExitStateKey(orgId, profileId, target)}`) as unknown as Array<{ value: unknown }>;
    const v = rows[0]?.value;
    const parsed = (typeof v === 'string' ? JSON.parse(v) : v) as { n?: unknown; u?: unknown } | null | undefined;
    const u = parsed?.u;
    return { n: sessionNumber(parsed?.n), unverified: typeof u === 'number' && Number.isSafeInteger(u) && u > 0 ? u : 0 };
  } catch (e) {
    console.warn(`[browsers] could not read a profile's exit session: ${(e as Error)?.message ?? e}`);
    return { n: 0, unverified: 0 };
  }
}

/** The session number a browser from this profile starts on in this country: its last accepted
 *  exit's, else 0. A failed read is 0 too: the exit is checked either way. */
export async function profileExitSession(orgId: string, profileId: string, target: ResidentialTarget): Promise<number> {
  return (await profileExitState(orgId, profileId, target)).n;
}

// The stored number and count, read as 0 when they are not numbers.
const STORED_N = sql.raw(`(CASE WHEN jsonb_typeof(region_state.value->'n') = 'number' THEN (region_state.value->>'n')::numeric ELSE 0 END)`);
const STORED_U = sql.raw(`(CASE WHEN jsonb_typeof(region_state.value->'u') = 'number' THEN (region_state.value->>'u')::numeric ELSE 0 END)`);

/**
 * Records `n` as the profile's exit in this country, with no unplaced refusals against it, unless
 * a higher one is recorded. Best effort: a failed write leaves the profile's next browser on the
 * older exit, which its own check moves on from again if that exit is still elsewhere. Pruned with
 * the session records after residentialGrants.ts RECORD_TTL_DAYS, by when no provider keeps the
 * exit anyway (IPRoyal's sessions, the longest, last 7 days).
 */
export async function recordProfileExitSession(orgId: string, profileId: string, target: ResidentialTarget, n: number): Promise<void> {
  if (!validNumber(n)) return;
  const value = JSON.stringify({ n, orgId });
  try {
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${profileExitStateKey(orgId, profileId, target)}, ${value}::jsonb, 'browsers-exit-session', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
       WHERE ${STORED_N} < ${n}::numeric OR (${STORED_N} = ${n}::numeric AND ${STORED_U} > 0)`);
  } catch (e) {
    console.warn(`[browsers] could not record a profile's exit session: ${(e as Error)?.message ?? e}`);
  }
}

/**
 * Records a proxy_exit_unverified refusal of the profile's exit `n`: the first on a number past
 * the record moves the record there with a count of 1; one on the recorded number counts, and the
 * EXIT_UNVERIFIED_MOVE_AFTER-th in a row moves the record to n + 1; one behind the record changes
 * nothing. Best effort, like recordProfileExitSession.
 */
export async function recordProfileExitUnverified(orgId: string, profileId: string, target: ResidentialTarget, n: number): Promise<void> {
  if (!validNumber(n)) return;
  const first = JSON.stringify({ n, u: 1, orgId });
  const next = JSON.stringify({ n: Math.min(n + 1, MAX_RESIDENTIAL_SESSION), orgId });
  try {
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${profileExitStateKey(orgId, profileId, target)}, ${first}::jsonb, 'browsers-exit-session', now())
      ON CONFLICT (key) DO UPDATE SET value = CASE
          WHEN ${STORED_N} < ${n}::numeric THEN EXCLUDED.value
          WHEN ${STORED_U} + 1 >= ${EXIT_UNVERIFIED_MOVE_AFTER}::numeric THEN ${next}::jsonb
          ELSE region_state.value || jsonb_build_object('u', ${STORED_U}::numeric + 1)
        END, updated_by = EXCLUDED.updated_by, updated_at = now()
       WHERE ${STORED_N} <= ${n}::numeric`);
  } catch (e) {
    console.warn(`[browsers] could not record a profile's unplaced exit: ${(e as Error)?.message ?? e}`);
  }
}

/**
 * Moves a running sandbox to the next exit of its residential session (steps 1 and 2 above) and
 * returns the new session number. Throws when the sandbox is gone or its host did not take the
 * push: the exit could not be changed, and the create fails closed. The number has moved on
 * either way, which only matters to a sandbox that is about to be deleted.
 */
export async function rotateResidentialSession(
  sandboxId: string, push: typeof movePush = movePush, sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE sandboxes
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${RESIDENTIAL_SESSION_KEY}::text, LEAST(${MAX_RESIDENTIAL_SESSION}::bigint,
             CASE WHEN jsonb_typeof(metadata -> ${RESIDENTIAL_SESSION_KEY}::text) = 'number'
                  THEN floor((metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::numeric)::bigint ELSE 0 END + 1))
     WHERE id = ${sandboxId} AND deleted_at IS NULL
    RETURNING (metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::bigint AS n`) as unknown as Array<{ n: string | number }>;
  if (!rows.length) throw new Error('the sandbox is gone');
  await pushMove(sandboxId, push, sleep);
  return Number(rows[0]!.n);
}

/**
 * A create's exit given up for a fresh one (service.ts exitStep: the race found none, or the exit it
 * had carried nothing or reached no DNS-over-HTTPS resolver). The exit race's key goes (every grant of
 * the sandbox then uses its own session: residentialGrants.ts residentialGrantKey), the session number
 * moves on past every number the sandbox had, and the policy is pushed as a rotation is. Returns the
 * new number. Throws as rotateResidentialSession does.
 */
export async function freshResidentialExit(
  sandboxId: string, push: typeof movePush = movePush, sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE sandboxes
       SET metadata = (COALESCE(metadata, '{}'::jsonb) - ${RESIDENTIAL_EXIT_KEY}::text)
             || jsonb_build_object(${RESIDENTIAL_SESSION_KEY}::text, LEAST(${MAX_RESIDENTIAL_SESSION}::bigint,
             CASE WHEN jsonb_typeof(metadata -> ${RESIDENTIAL_SESSION_KEY}::text) = 'number'
                  THEN floor((metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::numeric)::bigint ELSE 0 END + 1))
     WHERE id = ${sandboxId} AND deleted_at IS NULL
    RETURNING (metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::bigint AS n`) as unknown as Array<{ n: string | number }>;
  if (!rows.length) throw new Error('the sandbox is gone');
  await pushMove(sandboxId, push, sleep);
  return Number(rows[0]!.n);
}

/**
 * Moves a running sandbox back to session `n` it was on before (browsers/captcha.ts
 * rotateCaptchaExit: no new exit kept the browser's identity, so it returns to the one it had;
 * the provider keeps a key's exit for days, so the same number is the same exit). As a rotation:
 * the number on the row, then the push. Throws as rotateResidentialSession does.
 */
export async function setResidentialSession(
  sandboxId: string, n: number, push: typeof movePush = movePush, sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<void> {
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_RESIDENTIAL_SESSION) throw new Error('not a session number');
  const rows = await db.execute(sql`
    UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${RESIDENTIAL_SESSION_KEY}::text, ${n}::bigint)
     WHERE id = ${sandboxId} AND deleted_at IS NULL RETURNING id`) as unknown as Array<{ id: string }>;
  if (!rows.length) throw new Error('the sandbox is gone');
  await pushMove(sandboxId, push, sleep);
}

/** The push of a move, tried again while the exit-move gate sheds it. */
async function pushMove(sandboxId: string, push: typeof movePush, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const out = { shed: false };
    if (await push(sandboxId, PUSH_WAIT_MS, out)) return;
    if (!out.shed) throw new Error('the host did not take the new exit in time');
    if (attempt >= PUSH_SHED_TRIES) throw new Error('the sandbox\'s policy could not be pushed (busy)');
    await sleep(jitteredWait(attempt));
  }
}
