// Automation may FREE RESOURCES on suspicion. It may only DESTROY DATA on proof.
//
// #606 established that for host loss ("unreachable for 10 minutes is not
// gone"). On 2026-08-13 the same class was found running unfixed through the
// reconciler's own convergence passes, and it had deleted customer sandboxes:
//
//   sbx_01KZP370WDB8DGYNAQM1B875VR
//     08-12 08:03:42  sandbox.stop → done      Kortix parked it cleanly
//     08-12 09:31:25  POST /start flips the row to 'starting'; the enqueue then
//                     hits a read-only backend and 503s, so NO start command
//                     ever exists
//     08-12 09:31:33  reconcileStuckTransitions: "stuck starting, guest dead"
//                     → failed-start + deleted_at + sandbox.delete
//
// The row had been "stuck" for EIGHT SECONDS, and the guest was "dead" because
// the box was correctly stopped. Both guards measured something adjacent to
// their own names: `cmd_settled` measured the age of the 88-minute-old STOP,
// because `latest` is the most recent lifecycle command rather than the command
// driving this state. The longer a sandbox sat safely parked, the more eligible
// for deletion it became.
//
// This file replays that timeline BY TIMESTAMP against the production
// predicates, and pins the four properties the fix has to hold:
//   1. a completed stop can never take the destructive branch
//   2. a genuinely stuck start still is cleaned up (don't blind the reconciler)
//   3. the row survives, un-tombstoned, and stays addressable by its org
//      (mirrors hostLossNoTombstone.int.test.ts)
//   4. what we now retain is bounded, and the bound is reachable
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost } from './test/factories';
import { START_OPS, neverHeldData as neverHeldDataRow } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_ndwp_ams1';
const PREFIX = 'sbx_ndwp_';
let ORG = '';
let TPL = '';

// The incident's wall-clock, kept as real timestamps so the "88 minutes vs 8
// seconds" asymmetry is in the fixture rather than in a comment.
const STOP_DONE = new Date('2026-08-12T08:03:42Z');
const START_CLAIM = new Date('2026-08-12T09:31:25Z');
const RECONCILE_AT = new Date('2026-08-12T09:31:33Z');

/**
 * reconcileStuckTransitions' selection, verbatim in shape: `latest` is the most
 * recent LIFECYCLE command by created_at, joined to a row in a transitional
 * state, with the two guards the pass reasons from. `at` stands in for NOW() so
 * the 2026-08-12 clock can be replayed.
 */
async function stuckTransitionRow(id: string, at: Date) {
  const rows = await pg!`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, finished_at
        FROM host_commands
       WHERE sandbox_id IS NOT NULL
         AND op IN ('sandbox.stop','sandbox.start','sandbox.resume','sandbox.resize_boot','sandbox.clone','sandbox.restore')
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.state, l.op AS cmd_op, l.status AS cmd_status,
           (l.finished_at IS NOT NULL AND l.finished_at < ${at}::timestamptz - INTERVAL '3 minutes') AS cmd_settled
      FROM sandboxes s
      JOIN latest l ON l.sandbox_id = s.id
     WHERE s.id = ${id}
       AND s.state IN ('stopping','starting','resuming')
       AND s.deleted_at IS NULL
       AND l.status IN ('done','failed','timeout','cancelled')`;
  return rows[0] as any;
}

/**
 * The production branch selector. START_OPS is imported, not re-declared: a copy
 * here would keep passing after someone put 'sandbox.stop' back into the real one.
 */
function branchFor(row: any): 'revert-stopped' | 'destructive-eligible' {
  if ((row.state === 'starting' || row.state === 'resuming') && !START_OPS.has(row.cmd_op)) return 'revert-stopped';
  return 'destructive-eligible';
}

/** The write the fixed revert branch makes. */
async function revertToStopped(id: string, row: any) {
  await pg!`UPDATE sandboxes
               SET state='stopped',
                   error_message = COALESCE(error_message, ${'reconcile: starting with no start command in existence (latest lifecycle cmd is a ' + row.cmd_status + ' ' + row.cmd_op + ') — reverted, data intact'}),
                   stopped_at = NOW()
             WHERE id = ${id} AND state IN ('starting','resuming')`;
}

/**
 * The proof gate. Evaluates NEVER_HELD_DATA_SQL's shape in the database AND the
 * exported TS twin on the same row, and fails if they disagree — the two are
 * used on different paths (bulk UPDATE vs per-row decision) and a drift between
 * them is a silent hole in exactly one of them.
 */
async function neverHeldData(id: string): Promise<boolean> {
  const [r] = await pg!`
    SELECT (started_at IS NULL AND backup_s3_key IS NULL AND archive_s3_key IS NULL
            AND snap_refs_rootfs_key IS NULL) AS proven,
           started_at, backup_s3_key, archive_s3_key, snap_refs_rootfs_key
      FROM sandboxes WHERE id = ${id}`;
  expect(neverHeldDataRow(r as any), 'SQL gate and TS gate disagree on the same row')
    .toBe((r as any).proven);
  return (r as any).proven;
}

async function seedParked(id: string) {
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  // A sandbox that RAN and was then cleanly stopped: started_at set, a completed
  // backup in S3, a stop-snap manifest. Everything the customer's work lives in.
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                           region, created_at, started_at, stopped_at,
                           backup_s3_key, backup_state, last_backup_at, snap_refs_rootfs_key)
    VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'starting', 1, 512, 2, 'test-dc',
            ${'2026-08-11T15:00:00Z'}, ${'2026-08-11T15:00:12Z'}, ${STOP_DONE},
            'backups/sbx.tar.zst', 'completed', ${STOP_DONE}, 'snaps/sbx/rootfs.json')`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST });
  ORG = await makeOrg(pg, { id: 'org_ndwp' });
  TPL = await makeTemplate(pg, { id: 'tpl_ndwp' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});
beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
});

// ── 1. THE INCIDENT ─────────────────────────────────────────────────────────

dbTest('2026-08-12: a completed stop never takes the destructive branch', async () => {
  const id = `${PREFIX}kzp370`;
  await seedParked(id);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${PREFIX + 'cmd_stop'}, ${HOST}, ${id}, 'sandbox.stop', '{}'::jsonb, 'done',
                    ${STOP_DONE}, ${STOP_DONE})`;
  // 09:31:25 — /start claims the row. Its enqueue 503s, so no start cmd exists.
  await pg!`UPDATE sandboxes SET state='starting' WHERE id = ${id}`;

  const row = await stuckTransitionRow(id, RECONCILE_AT);
  // The pass DOES still select it — the bug was never "it looked at the row".
  expect(row, 'the row is still selected 8 s after the claim').toBeTruthy();
  // And every guard the old code reasoned from still says "go ahead":
  expect(row.cmd_settled, 'cmd_settled is TRUE — it measures the 88-minute-old STOP').toBe(true);
  expect(row.cmd_status).toBe('done');
  // The one thing that changed is the only thing that could have: the driving
  // command cannot explain 'starting'.
  expect(row.cmd_op).toBe('sandbox.stop');
  expect(branchFor(row)).toBe('revert-stopped');
});

dbTest('the reverted row keeps its data: no tombstone, no delete, still the org\'s', async () => {
  const id = `${PREFIX}revert`;
  await seedParked(id);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${PREFIX + 'cmd_stop2'}, ${HOST}, ${id}, 'sandbox.stop', '{}'::jsonb, 'done',
                    ${STOP_DONE}, ${STOP_DONE})`;
  await pg!`UPDATE sandboxes SET state='starting' WHERE id = ${id}`;

  const row = await stuckTransitionRow(id, RECONCILE_AT);
  await revertToStopped(id, row);

  const [r] = await pg!`SELECT state, deleted_at, backup_s3_key, error_message FROM sandboxes WHERE id = ${id}`;
  expect((r as any).state).toBe('stopped');            // converged, not stranded
  expect((r as any).deleted_at).toBeNull();            // nothing scheduled for destruction
  expect((r as any).backup_s3_key).not.toBeNull();     // the recovery source survives
  expect((r as any).error_message).toContain('data intact');
  // deleted_at is also what hides a row from the tenant API — the customer's
  // sandbox must still be theirs to list and to /start again.
  const visible = await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG} AND deleted_at IS NULL AND id = ${id}`;
  expect(visible.length).toBe(1);
  // No sandbox.delete was enqueued, so removeSandboxLocalArtifacts never runs.
  const dels = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.delete'`;
  expect(dels.length).toBe(0);
});

dbTest('the SAME row is destructive-eligible once a real start exists — the reconciler is not blinded', async () => {
  // Guards against this suite passing because nothing is ever eligible.
  const id = `${PREFIX}genuine`;
  await seedParked(id);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${PREFIX + 'cmd_stop3'}, ${HOST}, ${id}, 'sandbox.stop', '{}'::jsonb, 'done',
                    ${STOP_DONE}, ${STOP_DONE})`;
  // A start that was actually dispatched and reported done, 10 minutes ago.
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${PREFIX + 'cmd_start'}, ${HOST}, ${id}, 'sandbox.start', '{}'::jsonb, 'done',
                    NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes')`;
  await pg!`UPDATE sandboxes SET state='starting' WHERE id = ${id}`;

  const row = await stuckTransitionRow(id, new Date());
  expect(row.cmd_op).toBe('sandbox.start');
  expect(row.cmd_settled).toBe(true);
  expect(branchFor(row)).toBe('destructive-eligible');
});

dbTest('a genuinely stuck start with nothing to lose IS still fully reaped', async () => {
  // The end of the destructive branch: mark, release, and only THEN delete —
  // and only because the row proves it never held anything.
  const id = `${PREFIX}nodata`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'starting', 1, 512, 2, 'test-dc', NOW())`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${PREFIX + 'cmd_start2'}, ${HOST}, ${id}, 'sandbox.start', '{}'::jsonb, 'done',
                    NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes')`;
  const row = await stuckTransitionRow(id, new Date());
  expect(branchFor(row)).toBe('destructive-eligible');
  expect(await neverHeldData(id), 'never booted, no backup, no archive, no snap → provably nothing to lose').toBe(true);
});

dbTest('the proof is falsifiable: ANY surviving artifact withholds the delete', async () => {
  // Mutation guards for NEVER_HELD_DATA_SQL — drop any one column from the
  // conjunction and one of these flips.
  const cols = ['started_at', 'backup_s3_key', 'archive_s3_key', 'snap_refs_rootfs_key'] as const;
  const vals: Record<string, string> = {
    started_at: '2026-08-12T08:00:00Z', backup_s3_key: 'backups/x.tar.zst',
    archive_s3_key: 'archives/x.tar.zst', snap_refs_rootfs_key: 'snaps/x/rootfs.json',
  };
  for (const col of cols) {
    const id = `${PREFIX}proof_${col}`;
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at)
              VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'failed-start', 1, 512, 2, 'test-dc', NOW())`;
    expect(await neverHeldData(id), `${col}: bare row is destructible`).toBe(true);
    await pg!.unsafe(`UPDATE sandboxes SET ${col} = $1 WHERE id = $2`, [vals[col], id]);
    expect(await neverHeldData(id), `${col} alone must withhold the delete`).toBe(false);
  }
});

// ── 2. SLOWNESS MUST NOT BECOME DATA LOSS ───────────────────────────────────

dbTest('a slow-but-successful create is not force-failed at the old 180 s line', async () => {
  // 16 of the 16 'creating cmd terminal' victims whose command row survived were
  // force-failed by §3.1's visibility-timeout reaper, never by a host. Measured
  // 2026-08-13 over 14 days of prod host_commands: a SUCCESSFUL sandbox.create
  // has taken up to 1987.1 s (p99 746.4 s). This is that create, 700 s in.
  const id = `${PREFIX}slowcreate`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'provisioning', 1, 512, 2, 'test-dc', NOW())`;
  const { policyFor } = await import('./hostCommandPolicy');
  const vis = policyFor('sandbox.create').visibilityTimeoutS;
  expect(vis, 'the flat floor must clear the measured 1987 s worst success').toBeGreaterThan(1987);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, visibility_timeout_s, max_attempts)
            VALUES (${PREFIX + 'cmd_slow'}, ${HOST}, ${id}, 'sandbox.create', '{}'::jsonb, 'in_progress',
                    NOW() - INTERVAL '700 seconds', NOW() - INTERVAL '700 seconds', ${vis}, 1)`;
  // §3.1's reaper, verbatim.
  const reaped = await pg!`
    UPDATE host_commands SET status='failed', finished_at=NOW()
     WHERE status = 'in_progress'
       AND sandbox_id = ${id}
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
     RETURNING id`;
  expect(reaped.length, 'the host is still working — our own timer must not call it dead').toBe(0);
  // …so reconcileProvisioningRows never sees a terminal cmd for this row.
  const seen = await pg!`
    SELECT s.id FROM sandboxes s
      JOIN host_commands l ON l.sandbox_id = s.id
     WHERE s.id = ${id} AND s.state = 'provisioning'
       AND l.status IN ('done','failed','timeout','cancelled')`;
  expect(seen.length).toBe(0);
});

dbTest('and if it IS force-failed later, the row is marked — never tombstoned', async () => {
  const id = `${PREFIX}forcefailed`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'provisioning', 1, 512, 2, 'test-dc', NOW())`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at, error_message)
            VALUES (${PREFIX + 'cmd_ff'}, ${HOST}, ${id}, 'sandbox.create', '{}'::jsonb, 'failed', NOW(), NOW(),
                    ' [reconcile: in_progress past visibility_timeout, host-agent crash?]')`;
  // reconcileProvisioningRows' UPDATE, as shipped: no deleted_at.
  await pg!`
    UPDATE sandboxes s SET state='failed-start',
           error_message = COALESCE(error_message, 'reconcile: creating cmd terminal, state never transitioned'),
           stopped_at = NOW()
     WHERE s.id = ${id} AND s.state = 'provisioning' AND s.deleted_at IS NULL`;
  const [r] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  expect((r as any).state).toBe('failed-start');   // capacity is released
  expect((r as any).deleted_at).toBeNull();        // the host's later 'running' is not clobbered
});

// ── 3. RETENTION IS BOUNDED ─────────────────────────────────────────────────

/** The shipped failed-start TTL: only rows that PROVABLY never held data. */
async function failedStartTTL(hours: number) {
  return pg!`
    DELETE FROM sandboxes
     WHERE id LIKE ${PREFIX + '%'}
       AND state = 'failed-start'
       AND (started_at IS NULL AND backup_s3_key IS NULL AND archive_s3_key IS NULL
            AND snap_refs_rootfs_key IS NULL)
       AND COALESCE(deleted_at, stopped_at, created_at) < NOW() - (${hours} || ' hours')::INTERVAL
     RETURNING id`;
}

/** The shipped bound on what "keep the data" retains: age OR count, oldest first. */
async function retentionBound(days: number, max: number) {
  return pg!`
    DELETE FROM sandboxes
     WHERE id IN (
       SELECT id FROM sandboxes s
        WHERE s.id LIKE ${PREFIX + '%'}
          AND s.state = 'failed-start'
          AND NOT (started_at IS NULL AND backup_s3_key IS NULL AND archive_s3_key IS NULL
                   AND snap_refs_rootfs_key IS NULL)
          AND (COALESCE(s.deleted_at, s.stopped_at, s.created_at) < NOW() - (${days} || ' days')::INTERVAL
               OR s.id NOT IN (
                 SELECT id FROM sandboxes
                  WHERE id LIKE ${PREFIX + '%'} AND state = 'failed-start'
                    AND NOT (started_at IS NULL AND backup_s3_key IS NULL AND archive_s3_key IS NULL
                             AND snap_refs_rootfs_key IS NULL)
                  ORDER BY COALESCE(deleted_at, stopped_at, created_at) DESC
                  LIMIT ${max})))
     RETURNING id`;
}

dbTest('THE AMPLIFIER: the 24 h TTL no longer hard-deletes a row that holds data', async () => {
  // This is why #606 never actually saved anything. Every mark above leaves
  // deleted_at NULL so the row stays visible and reapDisk keeps the jail dir —
  // and then this statement hard-deleted it a day later, after which no
  // walk-back can find the row and the disk is no longer in the keep-set.
  const keep = `${PREFIX}ttl_data`;
  const drop = `${PREFIX}ttl_nodata`;
  for (const id of [keep, drop]) {
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at, stopped_at)
              VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'failed-start', 1, 512, 2, 'test-dc',
                      NOW() - INTERVAL '3 days', NOW() - INTERVAL '3 days')`;
  }
  await pg!`UPDATE sandboxes SET backup_s3_key='backups/keep.tar.zst', started_at=NOW() - INTERVAL '3 days' WHERE id = ${keep}`;

  const gone = (await failedStartTTL(24)).map((r: any) => r.id);
  expect(gone).toContain(drop);       // failed creates still age out at 24 h
  expect(gone).not.toContain(keep);   // a box that ran, with a backup, does not
});

dbTest('but retention IS bounded — by age, and by count, oldest first', async () => {
  // Requirement 5: do not trade a data-loss bug for an unbounded leak. Both
  // arms of the bound have to actually fire, or "bounded" is a comment.
  const old = `${PREFIX}bound_old`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at, stopped_at, started_at, backup_s3_key)
            VALUES (${old}, ${ORG}, ${TPL}, ${HOST}, 'failed-start', 1, 512, 2, 'test-dc',
                    NOW() - INTERVAL '31 days', NOW() - INTERVAL '31 days', NOW() - INTERVAL '31 days', 'backups/old.tar.zst')`;
  expect((await retentionBound(30, 200)).map((r: any) => r.id), 'age arm').toContain(old);

  // Count arm: 3 retained rows, cap 2 → the OLDEST goes, the newest two stay.
  const ids = ['a', 'b', 'c'].map(s => `${PREFIX}bound_${s}`);
  for (let i = 0; i < ids.length; i++) {
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at, stopped_at, started_at, backup_s3_key)
              VALUES (${ids[i]}, ${ORG}, ${TPL}, ${HOST}, 'failed-start', 1, 512, 2, 'test-dc',
                      NOW(), NOW() - ((${i + 1}) || ' hours')::INTERVAL, NOW(), 'backups/x.tar.zst')`;
  }
  const dropped = (await retentionBound(30, 2)).map((r: any) => r.id);
  expect(dropped).toEqual([ids[2]]);  // stopped 3 h ago — the oldest of the three
  const left = await pg!`SELECT id FROM sandboxes WHERE id LIKE ${PREFIX + 'bound_%'} ORDER BY id`;
  expect(left.map((r: any) => r.id)).toEqual([ids[0], ids[1]]);
});
