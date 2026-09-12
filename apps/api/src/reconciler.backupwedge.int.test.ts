// A LOST COMPLETION MUST NOT REMOVE A SANDBOX FROM BACKUP FOR EVER.
//
// THE BUG, measured on prod 2026-08-13 (read-only). This is the exact query
// that identifies the wedged rows:
//
//   SELECT count(*) AS wedged,
//          round(max(EXTRACT(epoch FROM now() - COALESCE(s.last_backup_at, s.created_at))/86400)::numeric, 2) AS max_days
//     FROM sandboxes s
//    WHERE s.state = 'running' AND s.deleted_at IS NULL
//      AND COALESCE(s.backup_state,'none') IN ('pending','in_progress')
//      AND NOT EXISTS (SELECT 1 FROM host_commands hc
//                       WHERE hc.sandbox_id = s.id AND hc.op = 'sandbox.backup'
//                         AND hc.finished_at IS NULL
//                         AND COALESCE(hc.picked_at, hc.created_at) > now() - make_interval(secs => hc.visibility_timeout_s));
//   → 12 sandboxes, worst 4.81 DAYS without a backup
//
// (The cruder `hc.status IN ('pending','in_progress')` form returns the same 12
// today, because no sandbox.backup command was sitting non-terminal past its
// window at that moment — 0 of them fleet-wide. The self-expiring form is the
// one the fix uses, for the reason spelled out in LIVE_BACKUP_CMDS.)
//
// THAT QUERY FINDS THE WEDGE, NOT UNBACKED SANDBOXES — do not run it as a
// monitor (2026-08-14). Now that the claim self-heals, the MARKER it keys on is
// the ordinary gap between hourly backups: the claim writes 'pending', the
// command lands, the callback clears it. Measured on prod 2026-08-14
// 22:45:48-22:48:49 UTC (read-only), ten samples 20 s apart over 81-82 running
// rows — backup_state='pending' climbed 0 → 4 rows while the query above stayed
// at 0 in all ten, every 'pending' row having a live sandbox.backup command
// behind it, against 2,540 backups done / 2 failed in the preceding 24 h.
//
// "Is this sandbox unprotected" is an OUTCOME question, and the outcome is not a
// timestamp either: it is how much RUNNING time the box has accumulated since
// its newest copy. THAT NUMBER CANNOT BE COMPUTED FROM WHAT THIS PLATFORM
// RECORDS — no running-seconds counter exists (billing.write_mode has read
// "disabled" since 2026-08-10, and all 4,119 sandbox_billing_watermark rows read
// life_cpu_secs=0), there is no state-transition log, and reconstructing it from
// host_commands recovers 1.4 % of real park time. The measurements are in
// hostCommandPolicy.ts above LIVE_BACKUP_CMDS. Until a counter exists,
// alert-cron's backup_stale stays on copy age, which is wrong LOUDLY.
//
// backup_state='pending' is written by the CP when it claims a backup and is
// cleared ONLY by the host's completion callback (POST /commands/complete). The
// CP-side visibility reaper marks the COMMAND failed and never touches the
// sandbox row; a host roll restarts the agent and drops its in-flight work; a CP
// restart loses the callback mid-request. Both claim sites excluded 'pending',
// so any lost completion pinned the row permanently — and the 7-day
// host_commands purge then erased the evidence a backup was ever attempted.
//
// Compounding, which is why it is the top priority: the reconciler's destructive
// paths are survivable only where a completed backup exists. A sandbox wedged
// out of backup is a deletion that cannot be walked back.
//
// THE FIX IS THE SHAPE, NOT ANOTHER CLEARER. The claim now reads a fact that
// EXPIRES BY ITSELF — an unfinished sandbox.backup command inside its own
// visibility window (LIVE_BACKUP_CMDS). Nothing has to remember to clean up, so
// no future code path can re-create the wedge, and the 12 existing rows heal on
// the next cycles with no migration and no manual UPDATE.
//
// Drives the REAL claimDueBackups() against real Postgres, never a copy.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY, parkAmbientBackups } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { claimDueBackups } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];
/** Undo for the ambient-backup park taken in beforeAll (see parkAmbientBackups). */
let unpark: (() => Promise<void>) | null = null;

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${id}`;
  return id;
}

/** A running sandbox, overdue for backup, already flagged backup_state='pending'. */
async function wedgedSbx(hostId: string, lastBackupMin = 4 * 24 * 60): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET created_at          = now() - make_interval(mins => ${lastBackupMin + 60}),
           last_backup_at      = now() - make_interval(mins => ${lastBackupMin}),
           backup_interval_min = 60,
           backup_state        = 'pending'
     WHERE id = ${id}`;
  return id;
}

/** claimDueBackups(), then undo the flip so each test starts from the wedge. */
async function claim(): Promise<string[]> {
  const rows = await claimDueBackups();
  if (rows.length) await pg!`UPDATE sandboxes SET backup_state = 'pending' WHERE id IN ${pg!(rows.map((r) => r.id))}`;
  return rows.map((r) => r.id);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Opt every ambient row out of continuous backup so only this suite's
  // fixtures can be claimed. NOT via backup_state — that is precisely the
  // exclusion this file proves is gone.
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
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;   // cascades host_commands
  if (orgId) await cleanupOrg(pg, orgId);
  await unpark?.();
  await pg.end();
});

describe('a lost completion does not permanently exclude a sandbox', () => {
  dbTest('THE 12: pending with NO command at all is claimed again', async () => {
    // The exact prod shape. The driving command is gone — either the reaper
    // failed it and the 7-day purge deleted the row, or it never landed.
    const h = await host();
    const id = await wedgedSbx(h);
    expect(await claim()).toContain(id);
  });

  dbTest('pending whose command FAILED (the visibility reaper) is claimed again', async () => {
    // reconciler §3.1 marks the command failed on visibility timeout and never
    // touches backup_state. This is the host-roll path: the agent restarts, the
    // in-flight backup is dropped, the reaper terminalizes the command.
    //
    // The failed row is aged past the failure backoff on purpose. A backup that
    // failed MOMENTS ago now backs the sandbox off for its own interval (capped
    // at BACKUP_FAILURE_BACKOFF_MAX_MIN) — the fix for the 2026-08-29 chain that
    // re-queued a doomed backup every 64 s for 9.4 hours. That backoff expires
    // on its own; the wedge this file is about never did, which is the whole
    // distinction. What must still be true is that a terminalized command
    // NEVER excludes permanently, and that is what this asserts.
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.backup', status: 'failed',
      createdAt: new Date(Date.now() - 3 * 60 * 60_000),
      finishedAt: new Date(Date.now() - 2 * 60 * 60_000),
    });
    expect(await claim()).toContain(id);
  });

  dbTest('pending whose command is DONE but whose callback never updated the row is claimed again', async () => {
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id },
      { op: 'sandbox.backup', status: 'done', finishedAt: new Date() });
    expect(await claim()).toContain(id);
  });

  dbTest('pending whose command is still status=pending but PAST its window is claimed again', async () => {
    // The reason liveness is finished_at + a window and not status. A command
    // nothing ever picks up keeps status='pending' with no clock on it at all —
    // gating on status would move the permanent wedge one table over.
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.backup', status: 'pending',
      createdAt: new Date(Date.now() - 2 * 1800 * 1000),   // 2× visibility_timeout_s
    });
    expect(await claim()).toContain(id);
  });

  dbTest('a sandbox that has NEVER been backed up and is wedged is claimed again', async () => {
    // The worst case: no copy exists anywhere, and the flag says one is coming.
    const h = await host();
    const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: h }, { state: 'running' });
    sbxIds.push(id);
    await pg!`UPDATE sandboxes
                 SET created_at = now() - interval '2 days', last_backup_at = NULL,
                     backup_interval_min = 60, backup_state = 'pending'
               WHERE id = ${id}`;
    expect(await claim()).toContain(id);
  });
});

describe('a genuinely in-flight backup is not double-claimed', () => {
  dbTest('an unfinished command inside its visibility window still excludes', async () => {
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.backup', status: 'in_progress' });
    expect(await claim()).not.toContain(id);
  });

  dbTest('an unpicked command inside its window still excludes — a queued backup is in flight', async () => {
    // Backups queue behind the host's archiveGate; waiting is not lost.
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.backup', status: 'pending',
      createdAt: new Date(Date.now() - 60 * 1000),
    });
    expect(await claim()).not.toContain(id);
  });

  dbTest('a RETRIED backup, picked up moments ago, is live despite an old created_at', async () => {
    // sandbox.backup has max_attempts=3, so the reaper re-enqueues and a host
    // picks the SAME row up again. Measured over 7 days of prod: judging from
    // created_at alone would have re-claimed 42 of 10,415 completed backups —
    // ~6 wasted full rootfs tar+uploads a day — against 8 from the reaper's own
    // COALESCE(picked_at, created_at) clock.
    const h = await host();
    const id = await wedgedSbx(h);
    const cmd = await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress',
      createdAt: new Date(Date.now() - 3 * 1800 * 1000),
    });
    await pg!`UPDATE host_commands SET picked_at = now() - interval '30 seconds' WHERE id = ${cmd}`;
    expect(await claim()).not.toContain(id);
  });

  dbTest('...but once THAT pick is past the window too, the sandbox is claimable again', async () => {
    // The bound: picked_at only moves when a host takes the work, and at
    // max_attempts the command is failed with finished_at set. No refresh loop.
    const h = await host();
    const id = await wedgedSbx(h);
    const cmd = await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress',
      createdAt: new Date(Date.now() - 3 * 1800 * 1000),
    });
    await pg!`UPDATE host_commands SET picked_at = now() - make_interval(secs => 2 * 1800) WHERE id = ${cmd}`;
    expect(await claim()).toContain(id);
  });

  dbTest('a live command for a DIFFERENT op does not shield the sandbox', async () => {
    // Only sandbox.backup counts. An exec or a stop in flight says nothing about
    // whether an off-host copy exists.
    const h = await host();
    const id = await wedgedSbx(h);
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.exec', status: 'in_progress' });
    expect(await claim()).toContain(id);
  });

  dbTest("a live backup of ANOTHER sandbox on the same host does not shield this one", async () => {
    const h = await host();
    const mine  = await wedgedSbx(h, 4 * 24 * 60);
    const other = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: h }, { state: 'running' });
    sbxIds.push(other);
    await makeHostCommand(pg!, { hostId: h, sandboxId: other }, { op: 'sandbox.backup', status: 'in_progress' });
    expect(await claim()).toContain(mine);
  });
});

describe('the healer is the claim itself — idempotent, and it skips live work', () => {
  dbTest('re-running the claim converges: once the command exists the row is left alone', async () => {
    // This is the whole remediation for the 12. No migration, no manual UPDATE:
    // a wedged row is exactly a row this predicate claims, and cycle() enqueues
    // the command that then excludes it. Re-running is harmless at every step.
    const h = await host();
    const id = await wedgedSbx(h);
    expect(await claim()).toContain(id);                 // pass 1: heals
    expect(await claim()).toContain(id);                 // pass 2: same row, no side effect
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.backup', status: 'pending' });
    expect(await claim()).not.toContain(id);             // converged
    expect(await claim()).not.toContain(id);
  });

  dbTest('healing one host does not disturb a live backup on another', async () => {
    const wedgedHost = await host();
    const busyHost   = await host();
    const wedged = await wedgedSbx(wedgedHost);
    const busy   = await wedgedSbx(busyHost);
    await makeHostCommand(pg!, { hostId: busyHost, sandboxId: busy }, { op: 'sandbox.backup', status: 'in_progress' });
    const got = await claim();
    expect(got).toContain(wedged);
    expect(got).not.toContain(busy);
  });

  dbTest('the claim never resurrects a row the platform would not back up anyway', async () => {
    // Stopped / deleted / opted-out / pool rows stay excluded even when wedged,
    // so "self-healing" cannot become "backs up things it should not".
    const h1 = await host(); const h2 = await host(); const h3 = await host(); const h4 = await host();
    const stopped = await wedgedSbx(h1); await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${stopped}`;
    const deleted = await wedgedSbx(h2); await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${deleted}`;
    const optOut  = await wedgedSbx(h3); await pg!`UPDATE sandboxes SET backup_interval_min = 0 WHERE id = ${optOut}`;
    const pool    = await wedgedSbx(h4); await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ pool: 'true' })} WHERE id = ${pool}`;
    const got = await claim();
    for (const id of [stopped, deleted, optOut, pool]) expect(got).not.toContain(id);
  });
});

// ── source guards ───────────────────────────────────────────────────────────
// Nothing FAILS when these revert. Backups keep being claimed for every sandbox
// that never had a lost completion, and the ones that did just quietly stop
// having a copy — which is how this ran for at least 4.81 days unnoticed. So the
// broken shapes have to fail here.

/** `src` with // line comments stripped: a guard must read the CODE, not a
 *  comment that happens to quote the shape it forbids. */
function code(src: string): string {
  return src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
}

function claimBody(): string {
  const src = code(readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8'));
  const fn = src.slice(src.indexOf('export async function claimDueBackups'));
  return fn.slice(0, fn.indexOf('\n}\n') + 3);
}

dbTest('MUTANT: the claim must not gate on backup_state again', () => {
  const body = claimBody();
  // The exact predicate that wedged 12 running customer sandboxes.
  expect(body).not.toMatch(/backup_state.*NOT IN|NOT IN.*backup_state/);
  expect(body).not.toContain("COALESCE(backup_state, 'none')");
  // Liveness comes from the shared definition, so a second claim site cannot
  // drift to its own answer.
  expect(body).toContain('LIVE_BACKUP_CMDS');
});

dbTest('MUTANT: liveness is finished_at + the visibility window, never status', () => {
  const src = code(readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8'));
  const def = src.slice(src.indexOf('export const LIVE_BACKUP_CMDS'));
  const body = def.slice(0, def.indexOf('`;') + 2);
  // Self-expiring, so nothing has to remember to clear it.
  expect(body).toContain('finished_at IS NULL');
  expect(body).toContain('make_interval(secs => visibility_timeout_s)');
  // The reaper's own clock, so the two cannot disagree about one command.
  expect(body).toContain('COALESCE(picked_at, created_at)');
  // status='pending' has no clock: a command nothing ever picks up would wedge
  // the sandbox exactly as backup_state did.
  expect(body).not.toContain('status');
  // Scoped to the op that actually produces an off-host copy.
  expect(body).toContain("op = 'sandbox.backup'");
});

dbTest('MUTANT: POST /:id/backup must not answer 409 from backup_state', () => {
  // The operator's manual escape hatch was wedged shut by the same flag: a row
  // stuck at 'pending' answered "backup already in flight" for ever.
  const src = code(readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8'));
  const route = src.slice(src.indexOf(".post('/:id/backup'"));
  const body = route.slice(0, route.indexOf("\n  .post('") > 0 ? route.indexOf("\n  .post('") : 4000);
  expect(body).not.toMatch(/backupState === 'pending'|backupState === 'in_progress'/);
  expect(body).not.toMatch(/backup_state\s+NOT IN/);
  expect(body).toContain('LIVE_BACKUP_CMDS');
  // Claim and enqueue in ONE transaction: 'pending' must never be observable
  // without the command that justifies it, or the reconciler's claim reads it as
  // wedged (correctly, by its own rule) and queues a second backup.
  expect(body).toContain('db.transaction');
  expect(body).toMatch(/enqueueHostCommand\([^]*\}, tx\)/);
});

dbTest('MUTANT: a throwing backup enqueue must not abort the rest of the cycle', () => {
  // enqueueHostCommand throws (withEgressReplay refuses a host that cannot carry
  // the sandbox's live secrets). Under the old flag that throw silenced ITSELF —
  // the row stayed 'pending' for ever and was never re-claimed, the bug paying
  // for the missing catch. Now the row self-heals, so an uncaught throw would
  // abort capacity reconciliation, drains and GC every 30 s instead.
  const src = code(readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8'));
  const loop = src.slice(src.indexOf('const backupRows = await claimDueBackups();'));
  // Bound the assertion to this loop semantically. Attachment-manifest capture
  // adds queries before enqueue and must not make the safety guard depend on a
  // magic character count.
  const body = loop.slice(0, loop.indexOf('// 4) Capacity reconciliation'));
  expect(body).toMatch(/try\s*\{[^]*enqueueHostCommand/);
  expect(body).toMatch(/catch/);
});
