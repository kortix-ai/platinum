// A BACKUP THAT KEEPS FAILING MUST NOT BE RE-QUEUED EVERY 64 SECONDS.
//
// THE INCIDENT (prod, 2026-08-29). sandboxes.last_backup_at is stamped ONLY by a
// 'done' completion. Everything else — a failed tar, a refused upload, a box the
// host cannot read — leaves it exactly where it was. The due-predicate reads
// that column, so a sandbox whose backup fails for a reason that will not go
// away is due on EVERY cycle, for ever. Measured on one box,
// sbx_01M12R2XWZNZSJHTTF09Y279D1 (org Kortix Dev):
//
//   475 failed sandbox.backup commands / 1,425 attempts in 9.4 hours
//   ≈ one fresh chain every 64 seconds
//   1,428 Better Stack pages
//
// The retry budget (max_attempts=3) bounds ONE chain and says nothing about the
// next chain a minute later, which is why nothing stopped it.
//
// THE FIX IS A FACT THAT EXPIRES BY ITSELF, for the reason LIVE_BACKUP_CMDS
// (hostCommandPolicy.ts) spells out at length and backup_state was removed as a
// claim gate for: a terminally-failed chain consumes the interval it failed in,
// capped at BACKUP_FAILURE_BACKOFF_MAX_MIN, read straight off the failed row's
// finished_at. finished_at is written once — by the finalize in api/hosts.ts or
// by the visibility reaper — and is never refreshed, so the exclusion decays on
// its own from the moment it appears. No new column, no clearer to forget.
//
// The self-expiry is the load-bearing assertion here: a backoff that could be
// extended, or that needed clearing, would be the permanent-wedge bug this
// subsystem has already paid for twice.
//
// AND IT MUST ONLY CATCH REAL FAILURES. status='failed' alone is too wide: the
// auto-stop race ends a backup the same way, and api/hosts.ts deliberately calls
// that one "not a backup failure — the box is simply no longer running". Backing
// THAT off would put a stopped-then-restarted sandbox up to 6 hours from its
// next off-host copy and past FIRST_BACKUP_AFTER_MIN entirely — the node-2
// data-loss shape, reintroduced by the fix for a paging storm. The separator is
// the retry budget already on the row: benign failures skip the retry and
// finalize at attempt 1 of 3, everything else only goes terminal by exhausting
// all three. The 2026-08-29 chains were 1,425/475 = 3.0 attempts each, so the
// incident is caught exactly and no message text is read.
//
// Drives the REAL claimDueBackups() against real Postgres — never a copy of the
// SQL, which is how a predicate quietly drifts.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY, parkAmbientBackups } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { BACKUP_FAILURE_BACKOFF_MAX_MIN, FIRST_BACKUP_AFTER_MIN, claimDueBackups } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];
/** Undo for the ambient-backup park taken in beforeAll (see parkAmbientBackups). */
let unpark: (() => Promise<void>) | null = null;

/** A ready, heartbeating host in the region the reconciler scopes to. */
async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${id}`;
  return id;
}

/**
 * A running sandbox that is OVERDUE by the plain interval rule, so the only
 * thing that can keep it out of the claim is the failure backoff.
 */
async function overdueSbx(hostId: string, intervalMin = 60): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET created_at          = now() - make_interval(mins => ${intervalMin * 100}),
           last_backup_at      = now() - make_interval(mins => ${intervalMin * 50}),
           backup_interval_min = ${intervalMin},
           backup_state        = NULL
     WHERE id = ${id}`;
  return id;
}

/**
 * A terminal sandbox.backup row that finished `minAgo` minutes ago.
 *
 * `attempts` is NOT decoration. Production enqueues sandbox.backup with
 * max_attempts=3 (hostCommandPolicy.ts) and a row only reaches status='failed'
 * two ways: it burned all three (api/hosts.ts retries while
 * attempts+1 < max_attempts, and the §3.1 reaper re-enqueues on the same test),
 * or isBenignCommandFailure short-circuited the retry and it finalized on
 * attempt 1. That pair IS the predicate's classifier, so every fixture here
 * states which of the two it is. The factory defaults (attempts 0,
 * max_attempts 1) match neither, which is why they are never relied on: a
 * default-shaped row is one no production path produces, and a backoff test
 * built on it asserts nothing.
 */
function finishedBackup(
  hostId: string,
  sandboxId: string | null,
  status: 'failed' | 'done',
  minAgo: number,
  o: { attempts?: number; maxAttempts?: number; errorMessage?: string } = {},
): Promise<string> {
  const finishedAt = new Date(Date.now() - minAgo * 60_000);
  return makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.backup',
    status,
    // Well outside its own visibility window either way, so LIVE_BACKUP_CMDS
    // is not what any assertion below is really testing.
    createdAt: new Date(finishedAt.getTime() - 60_000),
    finishedAt,
    attempts:    o.attempts    ?? 3,      // the exhausted chain, unless a test says otherwise
    maxAttempts: o.maxAttempts ?? 3,
  });
}

/**
 * The prod shape this whole file exists for: a chain that ran out of retries.
 * 2026-08-29 measured 1,425 attempts across 475 commands — 3.0 per chain, every
 * one of them exhausted — so this is what the backoff must catch.
 */
const exhaustedBackup = (hostId: string, sandboxId: string | null, minAgo: number) =>
  finishedBackup(hostId, sandboxId, 'failed', minAgo, { attempts: 3, maxAttempts: 3 });

/**
 * The auto-stop race: the host answered "not running on this host",
 * isBenignCommandFailure declined the retry ("nothing a retry can do except send
 * the host another no-op"), and the command finalized on attempt 1 of 3. Not a
 * backup failure — api/hosts.ts files it as backup_state='none' — and it must
 * not cost the sandbox its next copy.
 */
const benignBackupFailure = (hostId: string, sandboxId: string, minAgo: number) =>
  finishedBackup(hostId, sandboxId, 'failed', minAgo, {
    attempts: 1, maxAttempts: 3,
    errorMessage: `sandbox ${sandboxId} not running on this host`,
  });

/** Run the reconciler's real claim, then undo the flip so tests stay independent. */
async function claim(): Promise<string[]> {
  const rows = await claimDueBackups();
  if (rows.length) await pg!`UPDATE sandboxes SET backup_state = NULL WHERE id IN ${pg!(rows.map((r) => r.id))}`;
  return rows.map((r) => r.id);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Opt every ambient row out of continuous backup so only this suite's
  // fixtures can be claimed. NOT via backup_state — that flag deliberately
  // gates nothing any more (see LIVE_BACKUP_CMDS).
  //
  // Through the shared helper, which refuses a database that is not obviously
  // disposable and hands back the undo — the raw statement this replaces left
  // 456 sandboxes at backup_interval_min = 0 on a local dev Postgres.
  unpark = await parkAmbientBackups(pg);
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  // Fixtures first, then the ambient rows this suite parked: restoring the
  // parked intervals before deleting the fixtures would hand a live claim
  // window to rows the next statement is about to remove.
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;  // cascades host_commands
  if (orgId) await cleanupOrg(pg, orgId);
  await unpark?.();
  await pg.end();
});

describe('a recent FAILED backup backs the sandbox off', () => {
  dbTest('THE 64-SECOND CHAIN: an overdue sandbox whose backup just failed is NOT claimed', async () => {
    // Exactly what prod did 1,425 times in 9.4 h. The box is overdue by the
    // interval rule and would be picked again on the very next 10 s cycle.
    const h = await host();
    const id = await overdueSbx(h);
    await exhaustedBackup(h, id, 1);
    expect(await claim()).not.toContain(id);
  });

  dbTest('SELF-EXPIRY: the SAME row, aged past the window, stops excluding', async () => {
    // The whole design. Nothing cleared anything and no column was added — the
    // fact simply got old. A backoff that needed clearing would be the
    // permanent wedge backup_state already was.
    const h = await host();
    const id = await overdueSbx(h);                       // interval 60
    const cmd = await exhaustedBackup(h, id, 1);
    expect(await claim()).not.toContain(id);

    await pg!`UPDATE host_commands SET finished_at = now() - interval '61 minutes' WHERE id = ${cmd}`;
    expect(await claim()).toContain(id);
  });

  dbTest('the window is the sandbox\'s OWN interval, not a fixed number', async () => {
    // A 5-minute interval waits 5 minutes, not an hour: the backoff must never
    // become a de-facto minimum interval for everyone.
    const a = await host();
    const b = await host();
    const quick = await overdueSbx(a, 5);
    const slow  = await overdueSbx(b, 5);
    await exhaustedBackup(a, quick, 6);   // past its 5-min window
    await exhaustedBackup(b, slow,  2);   // still inside it
    const got = await claim();
    expect(got).toContain(quick);
    expect(got).not.toContain(slow);
  });

  dbTest('a long interval is CAPPED — durability is not deferred for a whole day', async () => {
    // A 24 h interval must not mean a 24 h wait after one failure that may well
    // have been transient. The cap is what bounds the damage in both directions.
    const a = await host();
    const b = await host();
    const past   = await overdueSbx(a, 24 * 60);
    const inside = await overdueSbx(b, 24 * 60);
    await exhaustedBackup(a, past,   BACKUP_FAILURE_BACKOFF_MAX_MIN + 5);
    await exhaustedBackup(b, inside, BACKUP_FAILURE_BACKOFF_MAX_MIN - 5);
    const got = await claim();
    expect(got).toContain(past);
    expect(got).not.toContain(inside);
  });

  dbTest('a SELF-HEALING-class message still backs off once it has exhausted 3 attempts', async () => {
    // The unfrozen-capture refusal is the one failure with measured self-healing
    // — every observed case on 2026-08-21/22 uploaded clean on retry within ~2
    // minutes — and it is deliberately NOT special-cased here, because
    // api/hosts.ts keeps its full retry budget for exactly that reason. So the
    // retry counter already spends the self-heal: a row that reaches this
    // predicate has re-rolled the dice three times and lost three times, which
    // is no longer the healing case. errReflinkBusy ("saturated, not broken ...
    // retry elsewhere") is the same story, and re-queueing a saturated host 64 s
    // later only adds queue to the thing that is queue-bound.
    const h = await host();
    const id = await overdueSbx(h);
    await finishedBackup(h, id, 'failed', 1, {
      attempts: 3, maxAttempts: 3,
      errorMessage: 'backup rootfs integrity gate (unfrozen capture, retrying): refusing to upload '
        + `/var/platinum/data/backups/${id}.rootfs.ext4: e2fsck corrected structural damage: `
        + 'Multiply-claimed block(s) in inode 393402',
    });
    expect(await claim()).not.toContain(id);
  });

  dbTest('the cap is a bound on the WAIT, not a new interval floor', () => {
    // Sizing guard. At 0 the backoff does nothing and prod pages 1,428 times
    // again; at a day it defers the off-host copy the node-2 incident was about.
    expect(BACKUP_FAILURE_BACKOFF_MAX_MIN).toBeGreaterThan(60);
    expect(BACKUP_FAILURE_BACKOFF_MAX_MIN).toBeLessThanOrEqual(24 * 60);
  });
});

describe('what the backoff must NOT swallow', () => {
  dbTest('a DONE backup does not back anything off — last_backup_at governs', async () => {
    // The success path is untouched: a completed backup excludes by having
    // moved last_backup_at, and a completed backup whose callback never landed
    // must still be re-claimable (the 2026-08-13 wedge).
    const h = await host();
    const id = await overdueSbx(h);
    await finishedBackup(h, id, 'done', 1);
    expect(await claim()).toContain(id);
  });

  dbTest('...and once last_backup_at IS fresh, the same sandbox is not due', async () => {
    const h = await host();
    const id = await overdueSbx(h);
    await pg!`UPDATE sandboxes SET last_backup_at = now() WHERE id = ${id}`;
    expect(await claim()).not.toContain(id);
  });

  dbTest('THE NOT-EXISTS PIN: a failed row with NULL sandbox_id blanks nothing', async () => {
    // sandbox_id is nullable and a single NULL makes `id NOT IN (…)` answer NULL
    // for every row — the claim would match nothing AT ALL, fleet-wide, which is
    // the wedge again at maximum blast radius. NOT EXISTS simply never matches a
    // NULL. See the caller note on LIVE_BACKUP_CMDS.
    const h = await host();
    const id = await overdueSbx(h);
    await exhaustedBackup(h, null, 1);
    expect(await claim()).toContain(id);
  });

  dbTest('one sandbox\'s failure does not back off its neighbour on the same host', async () => {
    const a = await host();
    const b = await host();
    const failing = await overdueSbx(a);
    const healthy = await overdueSbx(b);
    await exhaustedBackup(a, failing, 1);
    const got = await claim();
    expect(got).not.toContain(failing);
    expect(got).toContain(healthy);
  });

  dbTest('a failed command for a DIFFERENT op does not back off backups', async () => {
    // Only sandbox.backup produces an off-host copy. A failed exec or stop says
    // nothing about whether one exists, and counting it would defer durability
    // for unrelated reasons.
    const h = await host();
    const id = await overdueSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.exec', status: 'failed',
      createdAt: new Date(Date.now() - 120_000), finishedAt: new Date(),
    });
    expect(await claim()).toContain(id);
  });

  dbTest('a purged failure cannot hold a backoff open — the 7-day purge is fail-OPEN', async () => {
    // host_commands is purged at 7 days. A deleted row excludes nothing, so the
    // purge can only ever SHORTEN a backoff. It must never be able to lengthen
    // one, and it must never leave a residue that outlives the row.
    const h = await host();
    const id = await overdueSbx(h);
    const cmd = await exhaustedBackup(h, id, 1);
    expect(await claim()).not.toContain(id);
    await pg!`DELETE FROM host_commands WHERE id = ${cmd}`;
    expect(await claim()).toContain(id);
  });

  dbTest('THE AUTO-STOP RACE: a benign "not running" failure backs NOTHING off', async () => {
    // The regression this clause exists to avoid. backup_interval_min=60 and the
    // auto-stop reaper at 60 min collide deterministically; the host answers
    // "not running on this host"; api/hosts.ts files it as backup_state='none'
    // — "not a backup failure — the box is simply no longer running" — and
    // isBenignCommandFailure declines the retry, so the row terminalizes on
    // attempt 1 of 3. Prod over 7 days: 26 of these, 25 against a box already
    // stopped or deleted.
    //
    // Under a status='failed'-only backoff, a box that stopped and came back
    // would sit up to a whole interval (6 h at the cap) with no off-host copy.
    // That is the node-2 data-loss shape, and it would have been introduced by
    // the fix for a paging storm.
    const h = await host();
    const id = await overdueSbx(h);
    await benignBackupFailure(h, id, 1);
    expect(await claim()).toContain(id);
  });

  dbTest('...and the restarted box still gets its FIRST copy at the 3-minute floor', async () => {
    // The worst version of the same bug: a sandbox that has NEVER been backed
    // up, stopped inside its first interval, restarted, and now has a benign
    // failure on record. FIRST_BACKUP_AFTER_MIN is a durability floor precisely
    // because the newest boxes are the ones a host loss destroys outright, so
    // nothing about a stop/start race may defer it.
    const h = await host();
    const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: h }, { state: 'running' });
    sbxIds.push(id);
    await pg!`UPDATE sandboxes
                 SET created_at = now() - make_interval(mins => ${FIRST_BACKUP_AFTER_MIN + 1}),
                     last_backup_at = NULL, backup_interval_min = 60
               WHERE id = ${id}`;
    await benignBackupFailure(h, id, 1);
    expect(await claim()).toContain(id);
  });

  dbTest('THE COUNTER PIN: an unexhausted failure of ANY wording backs nothing off', async () => {
    // The rule is the retry budget, not the message text, and this is what makes
    // the difference observable. A row still holding budget cannot be terminal by
    // any route except the benign short-circuit — the completion path retries
    // while attempts+1 < max_attempts and the §3.1 reaper re-enqueues on exactly
    // the same test — so "failed with budget left" IS "the platform decided this
    // was not worth retrying", whatever the host wrote in error_message.
    //
    // Keeping this text-free is the point: matching the host's exact wording in
    // a SQL template literal that no compiler checks would go stale the day the
    // host rewords it, and the failure mode of that drift is a durability
    // regression with no symptom.
    const h = await host();
    const id = await overdueSbx(h);
    await finishedBackup(h, id, 'failed', 1, { attempts: 2, maxAttempts: 3 });
    expect(await claim()).toContain(id);
  });

  dbTest('a never-backed-up sandbox still gets its first copy at the floor', async () => {
    // The backoff sits alongside FIRST_BACKUP_AFTER_MIN, it does not replace it:
    // a box with NO copy anywhere and no failure history is claimed as before.
    const h = await host();
    const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: h }, { state: 'running' });
    sbxIds.push(id);
    await pg!`UPDATE sandboxes
                 SET created_at = now() - interval '30 minutes', last_backup_at = NULL,
                     backup_interval_min = 60
               WHERE id = ${id}`;
    expect(await claim()).toContain(id);
  });
});

// ── source guards ───────────────────────────────────────────────────────────
// Nothing FAILS when these revert. The platform just goes back to queueing a
// doomed backup every 64 s, and the only symptom is a pager nobody can act on —
// which is how the 2026-08-29 chain ran for 9.4 hours. So the broken shapes have
// to fail here.

/** `src` with line comments stripped — both TS `//` and, because the predicate
 *  is a SQL template literal that carries most of its rationale inline, SQL
 *  `--`. A guard must read the CODE, not a comment that quotes the shape it
 *  forbids (this file's own comments name backup_state and NOT IN repeatedly). */
function code(src: string): string {
  return src.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('--'))
    .join('\n');
}

function claimBody(): string {
  const src = code(readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8'));
  const fn = src.slice(src.indexOf('export async function claimDueBackups'));
  return fn.slice(0, fn.indexOf('\n}\n') + 3);
}

dbTest('MUTANT: the backoff is NOT EXISTS, never NOT IN', () => {
  const body = claimBody();
  expect(body).toContain('NOT EXISTS');
  // One NULL sandbox_id and NOT IN answers NULL for every row.
  expect(body).not.toMatch(/sandbox_id\s+NOT IN|id\s+NOT IN\s*\(\s*SELECT/);
  expect(body).toContain('BACKUP_FAILURE_BACKOFF_MAX_MIN');
  expect(body).toContain("f.status = 'failed'");
  // The window is bounded by the sandbox's own interval AND the cap.
  expect(body).toMatch(/LEAST\(s\.backup_interval_min,\s*\$\{BACKUP_FAILURE_BACKOFF_MAX_MIN\}\)/);
});

dbTest('MUTANT: the backoff needs an EXHAUSTED chain, not merely a failed row', () => {
  const body = claimBody();
  // Dropping this conjunct is invisible in every steady-state test — the
  // predicate still catches the incident — and its only symptom is a sandbox
  // that stopped and restarted quietly losing up to 6 hours of durability,
  // because api/hosts.ts terminalizes the auto-stop race on attempt 1 by design.
  expect(body).toMatch(/f\.attempts\s*>=\s*f\.max_attempts/);
});

dbTest('MUTANT: the backoff reads finished_at, so it can only decay', () => {
  const body = claimBody();
  // The backoff's own subquery, not the in-flight NOT EXISTS that precedes it.
  //
  // DELIMITED BY ITS OWN CLOSING PAREN, not by whatever happens to follow it.
  // This used to end the slice at 'ORDER BY host_id', which stopped existing
  // when the claim moved that ordering into a window function — indexOf gave
  // -1, slice(start, -1) swallowed the rest of the statement including the
  // outer UPDATE ... SET backup_state, and this test failed for a reason that
  // had nothing to do with the backoff. A landmark in someone else's clause is
  // not a boundary.
  const start = body.indexOf('SELECT 1 FROM ${hostCommands} f');
  expect(start).toBeGreaterThan(-1);
  const end = body.indexOf('\n         )', start);
  expect(end).toBeGreaterThan(start);
  const clause = body.slice(start, end);
  // And the slice must stay SMALL. If it ever swallows the statement again the
  // assertions below pass or fail on text they were never about — the
  // vacuous-pass shape this suite exists to catch.
  expect(clause).not.toContain('UPDATE ${sandboxes}');
  expect(clause.split('\n').length).toBeLessThan(12);
  // finished_at is written once (finalize, or the visibility reaper) and never
  // refreshed. Keying on created_at or picked_at instead would be a clock a
  // re-enqueue can move forward — a backoff that extends itself.
  expect(clause).toContain('f.finished_at >');
  expect(clause).not.toContain('picked_at');
  // A dedicated column would need a clearer, and the next clearer gets
  // forgotten exactly as the last one was.
  expect(clause).not.toContain('backup_state');
});

dbTest('MUTANT: LIVE_BACKUP_CMDS must not learn about failures', () => {
  // The shared definition answers "is a backup in flight", and it is read by the
  // MANUAL POST /:id/backup claim site and by the per-host in-flight count.
  // Folding the backoff into it would refuse a user who explicitly asked for a
  // backup, and would make a finished command keep occupying an archiveGate slot.
  const src = code(readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8'));
  const def = src.slice(src.indexOf('export const LIVE_BACKUP_CMDS'));
  const body = def.slice(0, def.indexOf('`;') + 2);
  expect(body).toContain('finished_at IS NULL');
  expect(body).not.toContain('status');
  expect(body).not.toContain('BACKUP_FAILURE_BACKOFF_MAX_MIN');
});
