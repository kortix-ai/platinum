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
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { FIRST_BACKUP_AFTER_MIN, claimDueBackups } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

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
  await pg`UPDATE sandboxes SET backup_state = 'in_progress' WHERE backup_state IS DISTINCT FROM 'in_progress'`;
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  if (orgId) await cleanupOrg(pg, orgId);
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
  dbTest('THE INVERSION: never-backed-up beats a stale-but-backed-up peer', async () => {
    // Same host ⇒ only one can be claimed this cycle. The old ordering picked
    // `staleButSafe` (older COALESCE value) and left the sandbox that would
    // actually be destroyed by a host loss waiting.
    const h = await host();
    const staleButSafe = await sbx(h, { createdMinAgo: 600, lastBackupMin: 300, intervalMin: 60 });
    const noCopyAtAll  = await sbx(h, { createdMinAgo: 10,  lastBackupMin: null, intervalMin: 60 });
    const got = await claim();
    expect(got).toContain(noCopyAtAll);
    expect(got).not.toContain(staleButSafe);
  });

  dbTest('among never-backed-up peers, the oldest goes first', async () => {
    const h = await host();
    const newer = await sbx(h, { createdMinAgo: 5,  lastBackupMin: null });
    const older = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    const got = await claim();
    expect(got).toContain(older);
    expect(got).not.toContain(newer);
  });

  dbTest('one per host — but every host progresses in the same cycle', async () => {
    // The cap is per host, not global: 3 hosts ⇒ 3 backups start, so a big fleet
    // isn't serialised behind one machine.
    const hs = [await host(), await host(), await host()];
    const made: string[] = [];
    for (const h of hs) { made.push(await sbx(h, { createdMinAgo: 20, lastBackupMin: null }));
                          await sbx(h, { createdMinAgo: 15, lastBackupMin: null }); }
    // Scoped to the hosts this test owns: other suites' fixtures are legitimately
    // claimed in the same cycle, and counting them would assert about the machine
    // rather than about the cap.
    const mine = (await claimRows()).filter((r) => hs.includes(r.host_id));
    for (const id of made) expect(mine.map((r) => r.id)).toContain(id);
    expect(mine.length).toBe(3);                            // 6 due, 3 claimed
    expect(new Set(mine.map((r) => r.host_id)).size).toBe(3); // one each, not 3 from one host
  });
});

describe('every pre-existing exclusion survives the change', () => {
  dbTest('a backup already in flight is not claimed again', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null, backupState: 'in_progress' });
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

  dbTest('claiming flips backup_state to pending, so the next cycle skips it', async () => {
    const h = await host();
    const id = await sbx(h, { createdMinAgo: 30, lastBackupMin: null });
    const rows = await claimDueBackups();               // real claim, NOT undone
    expect(rows.map((r) => r.id)).toContain(id);
    const [row] = await pg!`SELECT backup_state FROM sandboxes WHERE id = ${id}`;
    expect(row.backup_state).toBe('pending');
    expect(await claim()).not.toContain(id);            // idempotent across cycles
  });
});

// Structural. Nothing FAILS when the predicate reverts — sandboxes just quietly
// stop having a copy for their first hour, and nobody finds out until a host
// dies. So the broken shape has to fail here.
dbTest('the due-predicate does not regress to the bare COALESCE form', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const claimFn = src.slice(src.indexOf('export async function claimDueBackups'));
  const body = claimFn.slice(0, claimFn.indexOf('\n}\n') + 3);

  // The exact predicate that lost node-2's sandboxes.
  expect(body).not.toMatch(/COALESCE\(last_backup_at,\s*created_at\)\s*<\s*NOW\(\)/);
  // The first-backup floor and the no-copy-first ordering must both be present.
  expect(body).toContain('FIRST_BACKUP_AFTER_MIN');
  expect(body).toMatch(/ORDER BY host_id,\s*\(last_backup_at IS NOT NULL\)/);
  // And the cap that keeps this from becoming an archive storm.
  expect(body).toContain('DISTINCT ON (host_id)');
});
