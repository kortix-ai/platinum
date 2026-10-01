// A running sandbox must get an off-host copy within MINUTES of being created,
// not within backup_interval_min.
//
// THE INCIDENT (node-2, hard reset): 10 running sandboxes went down with the
// host. Only 4 could be restored. The other 6 had never been backed up — not
// because backups were disabled, but because the due-predicate was
//
//     COALESCE(last_backup_at, created_at) < NOW() - backup_interval_min
//
// so a sandbox that has NEVER been backed up waits a full interval (default 60
// min) before its first copy. During that hour the host's local disk is the only
// copy in the world. Worse, the ORDER BY was
//
//     COALESCE(last_backup_at, created_at) ASC
//
// which ranks a never-backed-up sandbox (recent created_at) BELOW one that
// already has an hour-old copy in S3 — so under the one-backup-per-host cap the
// platform preferentially re-backed the sandboxes that were already safe.
//
// Both halves are pinned here, plus every exclusion the old query had, so the
// fix can't be traded for a regression elsewhere. Drives reconciler's REAL
// claimDueBackups() against real Postgres — not a copy of the SQL, which is how
// a predicate quietly drifts back.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY, parkAmbientBackups } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { BACKUP_INFLIGHT_PER_HOST, FIRST_BACKUP_AFTER_MIN, BACKUP_CRITICAL_INTERVAL_MULTIPLE, claimDueBackups } from './reconciler';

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
 * A running sandbox on `hostId`, aged as specified.
 *   createdMinAgo   — how long ago it was created
 *   lastBackupMin   — minutes since its last completed backup, or null for NEVER
 *   intervalMin     — backup_interval_min (0 = one-shot / no continuous backup)
 */
async function sbx(
  hostId: string,
  o: { createdMinAgo: number; lastBackupMin?: number | null; intervalMin?: number;
       state?: string; pool?: boolean; deleted?: boolean; backupState?: string | null } = { createdMinAgo: 0 },
): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.state ?? 'running' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET created_at         = now() - make_interval(mins => ${o.createdMinAgo}),
           last_backup_at     = ${o.lastBackupMin == null ? null
                                   : pg!`now() - make_interval(mins => ${o.lastBackupMin})`},
           backup_interval_min = ${o.intervalMin ?? 60},
           backup_state       = ${o.backupState ?? null},
           deleted_at         = ${o.deleted ? pg!`now()` : null},
           metadata           = ${o.pool ? pg!.json({ pool: 'true' }) : null}
     WHERE id = ${id}`;
  return id;
}

/** Run the reconciler's real claim, then undo the flip so tests stay independent. */
async function claimRows(): Promise<{ id: string; host_id: string }[]> {
  const rows = await claimDueBackups();
  if (rows.length) await pg!`UPDATE sandboxes SET backup_state = NULL WHERE id IN ${pg!(rows.map((r) => r.id))}`;
  return rows;
}
const claim = async (): Promise<string[]> => (await claimRows()).map((r) => r.id);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Ambient rows in a dev DB would be claimed alongside the fixtures and make
  // "only my sandbox came back" unprovable. Park every other sandbox.
  //
  // Parking used to be `backup_state = 'in_progress'`, and that stopped working
  // on 2026-08-13: backup_state no longer excludes anything, because a row whose
  // completion callback was lost kept it set for ever and was never backed up
  // again (12 running prod sandboxes, worst 4.81 days). Opting the ambient rows
  // OUT of continuous backup is the exclusion that is actually load-bearing.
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
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await unpark?.();
  await pg.end();
});

describe('the first copy is a durability floor, not the tuning interval', () => {
  dbTest('THE NODE-2 CASE: a 5-min-old sandbox with no backup is due NOW', async () => {
    // Under the old predicate this waited until minute 60. node-2 reset at
    // minute ~20 and it was gone.
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 5, lastBackupMin: null, intervalMin: 60 });
    expect(await claim()).toContain(id);
  });

  dbTest('a brand-new sandbox is NOT claimed instantly — the boot is left alone', async () => {
    // Backing up during create would compete with the boot it's meant to protect.
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 0, lastBackupMin: null });
    expect(await claim()).not.toContain(id);
  });

  dbTest('the floor is crossed at FIRST_BACKUP_AFTER_MIN, from either side', async () => {
    const a = await host();
    const b = await host();
    const early = await sbx(a, { createdMinAgo: FIRST_BACKUP_AFTER_MIN - 1, lastBackupMin: null });
    const late  = await sbx(b, { createdMinAgo: FIRST_BACKUP_AFTER_MIN + 1, lastBackupMin: null });
    const got = await claim();
    expect(got).not.toContain(early);
    expect(got).toContain(late);
  });

  dbTest('the floor is well under the default interval — otherwise it changes nothing', () => {
    expect(FIRST_BACKUP_AFTER_MIN).toBeGreaterThan(0);
    expect(FIRST_BACKUP_AFTER_MIN).toBeLessThan(60);
  });
});

describe('steady state still obeys backup_interval_min', () => {
  dbTest('a sandbox backed up 10 min ago on a 60-min interval is not due', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 600, lastBackupMin: 10, intervalMin: 60 });
    expect(await claim()).not.toContain(id);
  });

  dbTest('...and IS due once the interval elapses', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 600, lastBackupMin: 61, intervalMin: 60 });
    expect(await claim()).toContain(id);
  });

  dbTest('a short custom interval is honoured, not overridden by the floor', async () => {
    // The floor must not become a de-facto minimum interval for everyone.
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 600, lastBackupMin: 2, intervalMin: 1 });
    expect(await claim()).toContain(id);
  });
});

describe('priority: the sandbox with NO copy goes first', () => {
  /** Occupy one archiveGate slot on `hostId` with an unfinished backup command.
   *  Deliberately not attached to a sandbox row — these exist to consume the
   *  HOST's slots, and a real sandbox would join the ORDER BY and make the
   *  priority assertions below depend on a tie-break instead of the rule. */
  const inflight = (hostId: string, ageS = 60) =>
    makeHostCommand(pg!, { hostId }, {
      op: 'sandbox.backup', status: 'in_progress',
      createdAt: new Date(Date.now() - ageS * 1000), finishedAt: null,
    });

  dbTest('THE INVERSION: never-backed-up beats a stale-but-backed-up peer', async () => {
    // The old ordering picked staleButSafe (older COALESCE value) and left the
    // sandbox that would actually be destroyed by a host loss waiting.
    //
    // ONE FREE SLOT, STATED RATHER THAN ASSUMED. This used to rely on the claim
    // taking exactly one row per host per cycle; it now fills archiveGate, so
    // with two free slots both peers are claimed and the ordering is no longer
    // observable. Occupying all but one slot restores the choice the assertion
    // is about, and says out loud which property it depends on.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const staleButSafe = await sbx(h, { createdMinAgo: 600, lastBackupMin: 300, intervalMin: 60 });
    const noCopyAtAll  = await sbx(h, { createdMinAgo: 10,  lastBackupMin: null, intervalMin: 60 });
    const got = await claim();
    expect(got).toContain(noCopyAtAll);
    expect(got).not.toContain(staleButSafe);
  });

  dbTest('among never-backed-up peers, the oldest goes first', async () => {
    // Same single-free-slot setup as above, and for the same reason.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const newer = await sbx(h, { createdMinAgo: 5,  lastBackupMin: null });
    const older = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    const got = await claim();
    expect(got).toContain(older);
    expect(got).not.toContain(newer);
  });

  dbTest('the cap is per host — every host fills in the same cycle', async () => {
    // The cap is per host, not global, so a big fleet is not serialised behind
    // one machine. What changed is how much each host gets: archiveGate's free
    // slots, not one. 3 hosts x a full gate's worth due = 3 x the cap, evenly.
    const hs = [await host(), await host(), await host()];
    const made: string[] = [];
    for (const h of hs) {
      for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST; i++) {
        made.push(await sbx(h, { createdMinAgo: 20 - i, lastBackupMin: null }));
      }
    }
    // Scoped to the hosts this test owns: other suites' fixtures are legitimately
    // claimed in the same cycle, and counting them would assert about the machine
    // rather than about the cap.
    const mine = (await claimRows()).filter((r) => hs.includes(r.host_id));
    for (const id of made) expect(mine.map((r) => r.id)).toContain(id);
    expect(mine.length).toBe(3 * BACKUP_INFLIGHT_PER_HOST);
    for (const h of hs) expect(mine.filter((r) => r.host_id === h).length).toBe(BACKUP_INFLIGHT_PER_HOST);
  });
});

describe('the per-host IN-FLIGHT cap (not just one claim per cycle)', () => {
  /** An unfinished sandbox.backup command on `hostId`, created `ageS` ago.
   *  Deliberately not attached to a sandbox row: these exist to occupy the
   *  HOST's slots, and giving them real sandboxes would put fixtures with the
   *  same age and the same NULL last_backup_at into the ORDER BY, where
   *  DISTINCT ON breaks the tie arbitrarily and the assertion below turns
   *  flaky. LIVE_BACKUP_CMDS counts them for exactly that reason — a backup
   *  command holds an archiveGate slot whether or not we can attribute it. */
  const inflight = (hostId: string, ageS = 60) =>
    makeHostCommand(pg!, { hostId }, {
      op: 'sandbox.backup', status: 'in_progress',
      createdAt: new Date(Date.now() - ageS * 1000), finishedAt: null,
    });

  dbTest('THE PILEUP: at the cap, a due peer on that host is NOT claimed', async () => {
    // What prod did on 2026-08-13: DISTINCT ON caps NEW CLAIMS at one per host
    // per CYCLE, and the pending/in_progress exclusion is per SANDBOX — so each
    // cycle picked a DIFFERENT sandbox on ams-1 and the in-flight count reached
    // 9 pending / 5 unfinished commands (oldest 1,179 s) on one machine.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST; i++) await inflight(h);
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    expect(await claim()).not.toContain(id);
  });

  dbTest('BELOW the cap it still claims — the bound must not become serial', async () => {
    // Sizing guard. At cap 1 this test fails, and prod ams-1 would drop from
    // 23.5 backups/h to ~17.6 against 28/h of demand: sandboxes go without an
    // off-host copy, which is the node-2 data-loss incident, not a fix for it.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    expect(await claim()).toContain(id);
  });

  dbTest('the cap is per host — a busy host does not stop its neighbours', async () => {
    const busy = await host();
    const idle = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST; i++) await inflight(busy);
    const blocked = await sbx(busy, { createdMinAgo: 30, lastBackupMin: null });
    const free    = await sbx(idle, { createdMinAgo: 30, lastBackupMin: null });
    const got = await claim();
    expect(got).not.toContain(blocked);
    expect(got).toContain(free);
  });

  dbTest('STARVATION IS IMPOSSIBLE: commands past their visibility timeout stop counting', async () => {
    // The reason the count comes from host_commands and not from
    // sandboxes.backup_state. backup_state is cleared ONLY by the host's
    // completion callback (api/hosts.ts), so a lost callback pins a row at
    // 'pending' for ever — two of those would stop every backup on the host
    // permanently, and nothing would say so. A command's window expires on its
    // own visibility_timeout_s (1800 s for sandbox.backup) whatever happened to
    // it, so the host always resumes backing up.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST + 3; i++) await inflight(h, 31 * 60);
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    expect(await claim()).toContain(id);
  });

  dbTest('a FINISHED backup command does not hold a slot', async () => {
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST + 3; i++) {
      await makeHostCommand(pg!, { hostId: h }, {
        op: 'sandbox.backup', status: 'done',
        createdAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      });
    }
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    expect(await claim()).toContain(id);
  });

  dbTest('only sandbox.backup counts — an archive or a build does not block backups', async () => {
    // Different gate on the host (archiveGate is shared, but buildGate is not),
    // and counting foreign ops here would silently throttle durability.
    const h = await host();
    for (const op of ['sandbox.archive', 'template.build_from_image', 'sandbox.warm_chunks']) {
      await makeHostCommand(pg!, { hostId: h }, {
        op, status: 'in_progress', createdAt: new Date(Date.now() - 60_000), finishedAt: null,
      });
    }
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    expect(await claim()).toContain(id);
  });

  dbTest('the cap matches what the host can actually run at once', () => {
    // hosts/host-agent/cmd/host-agent/buildio.go: archiveGate = make(chan struct{}, N)
    // covers sandbox.archive AND sandbox.backup end-to-end (clone+tar+upload).
    // Enqueuing beyond it does not start work, it only grows a queue the CP then
    // reports as in-flight. Above N is pointless; below N costs throughput.
    const goSrc = readFileSync(
      join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent/buildio.go'), 'utf8');
    const m = goSrc.match(/var archiveGate = make\(chan struct\{\}, (\d+)\)/);
    expect(m).not.toBeNull();
    expect(BACKUP_INFLIGHT_PER_HOST).toBe(Number(m![1]));
  });
});

describe('every pre-existing exclusion survives the change', () => {
  dbTest('a backup already in flight is not claimed again', async () => {
    // "In flight" is a LIVE sandbox.backup command, not backup_state — the flag
    // alone excluded for ever once a completion was lost. Both are set here so
    // this asserts the exclusion still holds for a genuinely running backup.
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null, backupState: 'in_progress' });
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.backup', status: 'in_progress' });
    expect(await claim()).not.toContain(id);
  });

  dbTest('backup_interval_min = 0 means one-shot — never auto-queued', async () => {
    // Setting 0 is how a caller opts OUT of continuous backup. The floor must
    // not resurrect it.
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 600, lastBackupMin: null, intervalMin: 0 });
    expect(await claim()).not.toContain(id);
  });

  dbTest('a warm-pool sandbox is not backed up', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null, pool: true });
    expect(await claim()).not.toContain(id);
  });

  dbTest('a stopped sandbox is not backed up', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null, state: 'stopped' });
    expect(await claim()).not.toContain(id);
  });

  dbTest('a deleted sandbox is not backed up', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null, deleted: true });
    expect(await claim()).not.toContain(id);
  });

  dbTest('claiming flips backup_state to pending, and the COMMAND is what skips it next cycle', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    const rows = await claimDueBackups();               // real claim, NOT undone
    expect(rows.map((r) => r.id)).toContain(id);
    const [row] = await pg!`SELECT backup_state FROM sandboxes WHERE id = ${id}`;
    expect(row.backup_state).toBe('pending');
    // The flag is display state. The reason the next cycle skips it is the
    // command cycle() enqueues immediately after the claim — modelled here,
    // because claimDueBackups() alone does not enqueue.
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.backup', status: 'pending' });
    expect(await claim()).not.toContain(id);            // idempotent across cycles
  });
});

// Structural. Nothing FAILS when the predicate reverts — sandboxes just quietly
// stop having a copy for their first hour, and nobody finds out until a host
// dies. So the broken shape has to fail here.
describe('the claim FILLS archiveGate, it does not top up by one', () => {
  // THE DEFECT. The claim selected DISTINCT ON (host_id) — exactly one new
  // backup per host per reconciler cycle — while BACKUP_INFLIGHT_PER_HOST said
  // the host can run 2. Two bounds, and the weaker one bound.
  //
  // Measured on prod 2026-09-23, gap between consecutive backup claims:
  //
  //   host            claims/h   avg gap   running sandboxes
  //   SW2ZMSRPPY…         30      117.0 s         49
  //   12592VNS…           29      119.5 s         36
  //   TEGMFJ2D…           25      136.5 s         23
  //
  // The gap is the same on every host regardless of its load — a host with 49
  // sandboxes and one with 23 were fed at one claim per cycle each. That is the
  // cycle showing through, not the hosts saturating (min gap was 9-19 s). Fleet
  // supply capped near 150/h against 221/h of demand, and the tail of the queue
  // aged past the 6 h backup_stale line.

  const live = (hostId: string, sandboxId: string) =>
    makeHostCommand(pg!, { hostId, sandboxId }, { op: 'sandbox.backup', status: 'in_progress', finishedAt: null });

  /** Occupy one archiveGate slot, unattached to any sandbox so it cannot
   *  enter the ordering the tests below are asserting about. */
  const inflight = (hostId: string) =>
    makeHostCommand(pg!, { hostId }, { op: 'sandbox.backup', status: 'in_progress', finishedAt: null });

  dbTest('an idle host is filled to the cap in ONE cycle, not over it', async () => {
    const h = await host();
    for (let i = 0; i < 5; i++) await sbx(h, { createdMinAgo: 600, lastBackupMin: 300 + i });
    const rows = (await claimRows()).filter((r) => r.host_id === h);
    expect(rows.length).toBe(BACKUP_INFLIGHT_PER_HOST);
  });

  dbTest('a host already working gets only its FREE slots', async () => {
    const h = await host();
    const busy = await sbx(h, { createdMinAgo: 600, lastBackupMin: 999 });
    await live(h, busy);                       // one archiveGate slot taken
    for (let i = 0; i < 4; i++) await sbx(h, { createdMinAgo: 600, lastBackupMin: 300 + i });
    const rows = (await claimRows()).filter((r) => r.host_id === h);
    expect(rows.length).toBe(BACKUP_INFLIGHT_PER_HOST - 1);
    expect(rows.map((r) => r.id)).not.toContain(busy);
  });

  dbTest('a host at the cap is still claimed for NOTHING', async () => {
    // The pileup guard this replaces must survive the change: the whole point
    // of BACKUP_INFLIGHT_PER_HOST is that beyond it the CP is only growing a
    // queue it then reads back as load (prod 2026-08-13, 9 pending on one host).
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST; i++) {
      const b = await sbx(h, { createdMinAgo: 600, lastBackupMin: 900 + i });
      await live(h, b);
    }
    for (let i = 0; i < 3; i++) await sbx(h, { createdMinAgo: 600, lastBackupMin: 300 + i });
    expect((await claimRows()).filter((r) => r.host_id === h).length).toBe(0);
  });

  dbTest('it still claims OLDEST COPY FIRST within the host', async () => {
    // DISTINCT ON carried that order for free. The rank has to keep it, or
    // filling the host just starves a different sandbox faster.
    const h = await host();
    // One gate's worth of old copies, then three newer ones that must wait.
    const oldest: string[] = [];
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST; i++) {
      oldest.push(await sbx(h, { createdMinAgo: 900, lastBackupMin: 800 - 10 * i }));
    }
    for (let i = 0; i < 3; i++) await sbx(h, { createdMinAgo: 900, lastBackupMin: 100 + i });
    const ids = (await claimRows()).filter((r) => r.host_id === h).map((r) => r.id);
    expect(ids.sort()).toEqual([...oldest].sort());
  });

  dbTest('a NEVER-backed-up sandbox still outranks every aged copy', async () => {
    // FIRST_BACKUP_AFTER_MIN exists because the newest sandboxes are the ones
    // most likely to be lost with their host (node-2). Filling must not let a
    // pile of merely-stale boxes push the unprotected one out of the cycle.
    const h = await host();
    // Stale but BELOW the critical line: above it they outrank the virgin on
    // purpose, which is the starvation fix and has its own tests.
    for (let i = 0; i < 5; i++) await sbx(h, { createdMinAgo: 900, lastBackupMin: 120 + i });
    const virgin = await sbx(h, { createdMinAgo: FIRST_BACKUP_AFTER_MIN + 1, lastBackupMin: null });
    const ids = (await claimRows()).filter((r) => r.host_id === h).map((r) => r.id);
    expect(ids).toContain(virgin);
  });

  dbTest('hosts are filled independently of one another', async () => {
    const a = await host(), b = await host();
    for (let i = 0; i < 4; i++) await sbx(a, { createdMinAgo: 600, lastBackupMin: 300 + i });
    for (let i = 0; i < 4; i++) await sbx(b, { createdMinAgo: 600, lastBackupMin: 300 + i });
    const rows = await claimRows();
    expect(rows.filter((r) => r.host_id === a).length).toBe(BACKUP_INFLIGHT_PER_HOST);
    expect(rows.filter((r) => r.host_id === b).length).toBe(BACKUP_INFLIGHT_PER_HOST);
  });

  // STARVATION: novelty must not win forever.
  //
  // "Never backed up first" is the node-2 durability floor and it is right. It
  // was also UNCONDITIONAL, and on a host taking new work faster than it can
  // back up, that starves every box that already has a copy.
  //
  // PROD 2026-09-23, host_SW2ZMSRPPY: 63 new sandboxes/h against 31 claims/h,
  // and 42% of claims (26 of 62 over 2 h) were a new box's FIRST backup.
  // Arrivals exceeded the whole claim rate, so the never-backed-up queue never
  // drained and seven boxes with copies crossed the 6 h backup_stale line,
  // oldest 8.5 h, while the host appeared to rotate every 2 h.
  dbTest('a CRITICALLY stale copy outranks a brand-new sandbox', async () => {
    const h = await host();
    // Fill every free slot but one so the ordering is what decides.
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const critical = await sbx(h, { createdMinAgo: 900, lastBackupMin: 60 * BACKUP_CRITICAL_INTERVAL_MULTIPLE + 30 });
    const brandNew = await sbx(h, { createdMinAgo: FIRST_BACKUP_AFTER_MIN + 1, lastBackupMin: null });
    const got = (await claimRows()).filter((r) => r.host_id === h).map((r) => r.id);
    expect(got).toContain(critical);
    expect(got).not.toContain(brandNew);
  });

  dbTest('below the critical line the node-2 floor still holds', async () => {
    // A merely-stale copy must NOT outrank a new box, or the fix would undo the
    // incident it was built for: the newest sandboxes are the ones a host loss
    // destroys, because they have no copy at all.
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const merelyStale = await sbx(h, { createdMinAgo: 900, lastBackupMin: 120 });
    const brandNew = await sbx(h, { createdMinAgo: FIRST_BACKUP_AFTER_MIN + 1, lastBackupMin: null });
    const got = (await claimRows()).filter((r) => r.host_id === h).map((r) => r.id);
    expect(got).toContain(brandNew);
    expect(got).not.toContain(merelyStale);
  });

  dbTest('among critical boxes the oldest copy still goes first', async () => {
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST - 1; i++) await inflight(h);
    const older = await sbx(h, { createdMinAgo: 900, lastBackupMin: 900 });
    await sbx(h, { createdMinAgo: 900, lastBackupMin: 60 * BACKUP_CRITICAL_INTERVAL_MULTIPLE + 10 });
    const got = (await claimRows()).filter((r) => r.host_id === h).map((r) => r.id);
    expect(got).toEqual([older]);
  });

  dbTest('THE STARVATION SHAPE: arrivals outrunning the claim rate cannot bury a critical box', async () => {
    // The prod ratio, scaled down: more brand-new boxes than there are slots,
    // plus one box that has gone critical. Before the fix the new ones took
    // every slot, every cycle, for ever.
    const h = await host();
    const critical = await sbx(h, { createdMinAgo: 900, lastBackupMin: 60 * BACKUP_CRITICAL_INTERVAL_MULTIPLE + 45 });
    for (let i = 0; i < 10; i++) await sbx(h, { createdMinAgo: FIRST_BACKUP_AFTER_MIN + 1, lastBackupMin: null });
    expect((await claimRows()).filter((r) => r.host_id === h).map((r) => r.id)).toContain(critical);
  });

  dbTest('the source no longer carries the one-per-cycle bound', () => {
    const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
    const fn = src.slice(src.indexOf('export async function claimDueBackups'));
    const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
    expect(body).not.toContain('DISTINCT ON (host_id)');
    expect(body).toContain('BACKUP_INFLIGHT_PER_HOST} - busy');
  });
});

dbTest('the due-predicate does not regress to the bare COALESCE form', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const claimFn = src.slice(src.indexOf('export async function claimDueBackups'));
  const body = claimFn.slice(0, claimFn.indexOf('\n}\n') + 3);

  // The exact predicate that lost node-2's sandboxes.
  expect(body).not.toMatch(/COALESCE\(last_backup_at,\s*created_at\)\s*<\s*NOW\(\)/);
  // The first-backup floor and the no-copy-first ordering must both be present.
  expect(body).toContain('FIRST_BACKUP_AFTER_MIN');
  expect(body).toMatch(/PARTITION BY s\.host_id/);
  // Three tiers, in this order: critical staleness, then the node-2
  // never-backed-up floor, then oldest copy. Collapsing them back to two is the
  // starvation that let seven boxes pass the 6 h line on 2026-09-23.
  expect(body).toContain('BACKUP_CRITICAL_INTERVAL_MULTIPLE');
  expect(body).toMatch(/ORDER BY \(s\.last_backup_at IS NULL[\s\S]*\(s\.last_backup_at IS NOT NULL\)/);
  // And the cap that keeps this from becoming an archive storm. It is now the
  // ONLY per-host bound: DISTINCT ON used to sit in front of it at one claim
  // per cycle, which is a tighter number than archiveGate's capacity and was
  // the one that actually bound (prod 2026-09-23: 117-137 s between claims on
  // every host irrespective of load).
  expect(body).toContain('BACKUP_INFLIGHT_PER_HOST} - busy');
  expect(body).not.toContain('DISTINCT ON (host_id)');
});

dbTest('the claim rechecks a tombstone after its candidate scan', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const claimFn = src.slice(src.indexOf('export async function claimDueBackups'));
  const body = claimFn.slice(0, claimFn.indexOf('\n}\n') + 3);

  // A DELETE may commit while this statement waits on the row lock after `due`
  // was evaluated. The outer UPDATE must re-check live state, not blindly apply
  // its stale candidate list and let the caller enqueue a backup for a tombstone.
  expect(body).toMatch(/UPDATE \$\{sandboxes\} SET backup_state = 'pending'[\s\S]*AND state = 'running'[\s\S]*AND deleted_at IS NULL/);
});

// Structural, for the same reason: nothing FAILS when the in-flight cap is
// dropped. Backups keep being enqueued, the host quietly queues them behind
// archiveGate, and the only symptom is 9 'pending' rows on one machine and
// in-flight counts that mislead every consumer of them.
dbTest('the in-flight cap counts the SHARED live-command definition, never backup_state', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const claimFn = src.slice(src.indexOf('export async function claimDueBackups'));
  const body = claimFn.slice(0, claimFn.indexOf('\n}\n') + 3);

  expect(body).toContain('BACKUP_INFLIGHT_PER_HOST');
  // The per-host count and the per-sandbox exclusion must be the SAME rows.
  // (drizzle interpolates the tag, so this is the identifier as written in the
  // source, not the rendered SQL.)
  expect(body).toContain('WITH live AS (${LIVE_BACKUP_CMDS})');
  const inflightCte = body.slice(body.indexOf('inflight AS'), body.indexOf('due AS'));
  expect(inflightCte).toContain('FROM live');
  // A future "simplification" to COUNT(*) over sandboxes.backup_state
  // re-introduces the permanent wedge, one host at a time instead of one
  // sandbox at a time. A second hand-written window over host_commands is the
  // same defect more slowly: two definitions of "live" eventually disagree.
  expect(inflightCte).not.toContain('backup_state');
  expect(inflightCte).not.toContain('${hostCommands}');

  // And that shared definition has to stay self-expiring, or two stuck commands
  // pin the count at the cap and stop every backup on the host for ever.
  const pol = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
  const def = pol.slice(pol.indexOf('export const LIVE_BACKUP_CMDS'));
  const defBody = def.slice(0, def.indexOf('`;') + 2);
  expect(defBody).toContain('finished_at IS NULL');
  expect(defBody).toContain('make_interval(secs => visibility_timeout_s)');
  // host_id is what makes the count possible without a second query.
  expect(defBody).toContain('host_id');
});
