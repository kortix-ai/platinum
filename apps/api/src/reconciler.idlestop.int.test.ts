// Idle-stop fence — auto-stop predicate + hard-idle cap, against the real DB.
//
// These pin the two bugs the sweep found on prod:
//
//   1. AUTO-STOP RAN-FOREVER: a box with auto_stop_minutes set that keeps being
//      resumed (auto-resume-on-preview, a live-migration) had its started_at
//      bumped to ~now every time; the old GREATEST(last_activity_at, started_at,
//      created_at) then treated the fresh started_at as "activity" and the box
//      never auto-stopped even though it was genuinely idle for days. The fix
//      drops started_at from the idle measure (keeping it only as a fresh-resume
//      grace floor). Prod proof: sbx_01KXH8R0 (auto_stop=60, last_activity 93h,
//      started_at 1h) ran for days.
//
//   2. HARD CAP: a box with auto_stop_minutes = 0 has NO auto-stop and would run
//      idle forever. The 7-day hard cap force-stops it regardless — EXCEPT boxes
//      flagged metadata.persistent=true (the canary pair, app VMs).
//
// We call enforceIdleStop() (the real reconciler function running the real SQL)
// and assert on the resulting sandbox state. DB-gated: skips when no DATABASE_URL.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox } from './test/factories';
import { enforceIdleStop, IDLE_HARD_CAP_DAYS } from './reconciler';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const state = async () => (await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0]?.state;

// Reset the sandbox to running with fully controlled timestamps + metadata so
// each case exercises one predicate branch in isolation.
const reset = async (o: {
  autoStopMin?: number | null;
  lastActivityAgoMs?: number | null;   // null → NULL column
  startedAgoMs?: number | null;
  createdAgoMs?: number;
  metadata?: Record<string, unknown> | null;
}) => {
  const now = Date.now();
  const la = o.lastActivityAgoMs === undefined ? null : (o.lastActivityAgoMs === null ? null : new Date(now - o.lastActivityAgoMs));
  const st = o.startedAgoMs === undefined ? null : (o.startedAgoMs === null ? null : new Date(now - o.startedAgoMs));
  const cr = new Date(now - (o.createdAgoMs ?? DAY));
  await pg!`UPDATE sandboxes
               SET state = 'running',
                   auto_stop_minutes = ${o.autoStopMin ?? 0},
                   last_activity_at = ${la},
                   started_at = ${st},
                   created_at = ${cr},
                   metadata = ${o.metadata === undefined ? pg!.json({}) : (o.metadata === null ? null : pg!.json(o.metadata as any))}
             WHERE id = ${SBX}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg);
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg.end();
});

// ── Fix 1: auto-stop predicate ──────────────────────────────────────────────

// THE REGRESSION FENCE. Idle for days (no user activity) with auto_stop set,
// but started_at freshly bumped by a resume/migration. Old GREATEST-with-
// started_at left this running forever; the fix must STOP it (started_at is 2h
// ago, well past a 60-min grace, and genuine idle is 93h).
dbTest('auto-stop STOPS an idle box whose started_at was just bumped (run-forever bug)', async () => {
  await reset({ autoStopMin: 60, lastActivityAgoMs: 93 * HOUR, startedAgoMs: 2 * HOUR });
  await enforceIdleStop();
  expect(await state()).toBe('stopping');
});

// Death-on-resume protection preserved: a box a user JUST resumed (started_at
// now) after being stopped for days (stale last_activity) must NOT stop inside
// the grace window.
dbTest('auto-stop does NOT stop a just-resumed box within the grace window', async () => {
  await reset({ autoStopMin: 60, lastActivityAgoMs: 40 * DAY, startedAgoMs: 30_000 });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// Genuinely active: last_activity within the window → survives.
dbTest('auto-stop does NOT stop a box with recent user activity', async () => {
  await reset({ autoStopMin: 60, lastActivityAgoMs: 5 * 60_000, startedAgoMs: 10 * DAY });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// auto_stop disabled → auto-stop step never touches it (hard cap handles it).
dbTest('auto-stop does NOT stop a box with auto_stop_minutes = 0', async () => {
  await reset({ autoStopMin: 0, lastActivityAgoMs: 2 * HOUR, startedAgoMs: 2 * HOUR });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// ── Fix 2: hard-idle cap ─────────────────────────────────────────────────────

// The never-pile-up guarantee: auto_stop=0 + idle past the cap → force-stopped.
dbTest('hard cap STOPS an auto_stop=0 box idle past the cap', async () => {
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: (IDLE_HARD_CAP_DAYS + 2) * DAY,
    startedAgoMs: (IDLE_HARD_CAP_DAYS + 2) * DAY,
    createdAgoMs: (IDLE_HARD_CAP_DAYS + 3) * DAY,
  });
  await enforceIdleStop();
  expect(await state()).toBe('stopping');
});

// NULL last_activity (never touched) + old created/started → still caught.
dbTest('hard cap STOPS an auto_stop=0 box with NULL last_activity but old created/started', async () => {
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: null,
    startedAgoMs: (IDLE_HARD_CAP_DAYS + 1) * DAY,
    createdAgoMs: (IDLE_HARD_CAP_DAYS + 5) * DAY,
  });
  await enforceIdleStop();
  expect(await state()).toBe('stopping');
});

// Persistent opt-out (canary / app VM): idle for weeks but flagged → NEVER stop.
dbTest('hard cap does NOT stop a metadata.persistent=true box (canary/app escape hatch)', async () => {
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: 40 * DAY,
    startedAgoMs: 40 * DAY,
    createdAgoMs: 41 * DAY,
    metadata: { persistent: true },
  });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// Warm-pool seed excluded too.
dbTest('hard cap does NOT stop a metadata.pool=true warm-pool box', async () => {
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: 40 * DAY,
    startedAgoMs: 40 * DAY,
    createdAgoMs: 41 * DAY,
    metadata: { pool: 'true' },
  });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// Under the cap → survives (a box active within the last week is not a pileup).
dbTest('hard cap does NOT stop an auto_stop=0 box idle under the cap', async () => {
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: (IDLE_HARD_CAP_DAYS - 2) * DAY,
    startedAgoMs: (IDLE_HARD_CAP_DAYS - 2) * DAY,
    createdAgoMs: (IDLE_HARD_CAP_DAYS - 1) * DAY,
  });
  await enforceIdleStop();
  expect(await state()).toBe('running');
});

// The cap emits a host_event so operators see WHY the box stopped.
dbTest('hard cap emits an idle_hard_cap_stop host_event', async () => {
  await pg!`DELETE FROM host_events WHERE sandbox_id = ${SBX}`;
  await reset({
    autoStopMin: 0,
    lastActivityAgoMs: (IDLE_HARD_CAP_DAYS + 2) * DAY,
    startedAgoMs: (IDLE_HARD_CAP_DAYS + 2) * DAY,
    createdAgoMs: (IDLE_HARD_CAP_DAYS + 3) * DAY,
  });
  await enforceIdleStop();
  // recordHostEvent is fire-and-forget; give the async insert a beat.
  await new Promise((r) => setTimeout(r, 250));
  const ev = await pg!`SELECT kind, severity FROM host_events WHERE sandbox_id = ${SBX} AND kind = 'idle_hard_cap_stop'`;
  expect(ev.length).toBeGreaterThan(0);
  expect(ev[0]!.severity).toBe('warn');
});
