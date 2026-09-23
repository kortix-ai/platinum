// A lost stop-snapshot must not cost the user their sandbox — and recovering it
// must not cost them their work.
//
// pauseAndSave has two paths that tear the VM down and report the stop as
// SUCCESSFUL while knowingly leaving no snapshot: `pause` failing on a wedged
// VMM (pause.go:427) and snapshot-then-resume both failing (pause.go:443). Both
// `return nil`, so the CP records 'stopped' and every later /start hard-fails:
//
//   [failed_start] read stop-meta: open …/stop-snap/stop-meta.json:
//   no such file or directory
//
// Two prod sandboxes were bricked this way on 2026-08-09. The stop-snap cannot
// simply be kept across a failed stop — it holds guest RAM, the disk advances
// past it, and resuming one against a newer rootfs is the corruption
// postSnapRefsCleared() exists to prevent. So recovery comes from the BACKUP.
//
// THE GATE IS THE WHOLE POINT. Restoring a backup discards everything since it
// was taken. The two real sandboxes:
//
//   sbx_01KZKG767…  interval 60m, last backup 4h16m before the failure
//   sbx_01KZKTH94…  interval 60m, last backup 1h22m before the failure
//
// Auto-restoring the first would have destroyed four hours of work.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost } from './test/factories';
import { restoreLostStopSnap } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_loststopsnap_';
const HOST = 'host_loststopsnap_h1';
const TARGET_HOST = 'host_loststopsnap_h2';
let ORG = '';
let TPL = '';
const STOP_META_ERR =
  'read stop-meta: open /var/platinum/data/vms/sbx_x/stop-snap/stop-meta.json: no such file or directory';

async function seedSandbox(id: string, o: {
  err?: string; backupKey?: string | null; intervalMin?: number; backupAgeMin?: number | null;
}) {
  const { err = STOP_META_ERR, backupKey = 'prod/backups/x.tar.zst',
          intervalMin = 60, backupAgeMin = 10 } = o;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                           region, error_message, backup_s3_key, backup_interval_min,
                           last_backup_at, created_at)
    VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'failed-start', 1, 512, 2,
            'test-dc', ${err}, ${backupKey}, ${intervalMin},
            ${backupAgeMin === null ? null : pg!`NOW() - (${backupAgeMin} * INTERVAL '1 minute')`},
            NOW())`;
}

const stateOf = async (id: string) => {
  const [r] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${id}`;
  return r as { state: string; error_message: string | null };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  // A SCHEDULABLE host, deliberately. An earlier version of this suite seeded
  // it 'lost' so nothing could be scheduled — which made every test pass for
  // the wrong reason: the restore bailed at "no capacity" before doing
  // anything, so "refused the backup" and "would have restored it" looked
  // identical. Mutation testing caught it (removing the stop-meta filter and
  // the deleted-at guard both survived). With real capacity the positive path
  // actually runs and the assertions can tell the two apart.
  await makeHost(pg, { id: HOST, state: 'lost' });
  await makeHost(pg, { id: TARGET_HOST, state: 'ready' });
  // Same shape scheduler.ramweight.int.test.ts uses to get a host past the
  // real placement gates (disk usage, cpu_used_pct, fresh heartbeat).
  await pg`UPDATE hosts
              SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
                  cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                  proxy_reachable = true, last_heartbeat = now(),
                  metadata = jsonb_build_object(
                    'cpu_used_pct', 1.0::float,
                    'diskUsage', jsonb_build_object(
                      'fsTotalBytes', 7450000000000::float,
                      'fsAvailBytes', 4000000000000::float))
            WHERE id = ${TARGET_HOST}`;
  // Park every OTHER host so placement is deterministic — schedule() weighs the
  // whole fleet and a leftover from another suite would compete.
  await pg`UPDATE hosts SET state = 'lost' WHERE id <> ${TARGET_HOST} AND state NOT IN ('lost','gone')`;
  ORG = await makeOrg(pg, { id: 'org_loststopsnap' });
  TPL = await makeTemplate(pg, { id: 'tpl_loststopsnap' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${TARGET_HOST})`;
  await pg.end();
});
beforeEach(async () => { if (pg) await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`; });

dbTest('THE 4-HOUR CASE: a stale backup is NOT restored', async () => {
  // sbx_01KZKG767… exactly: 60-min interval, backup 4h16m old. Auto-restoring
  // would have silently discarded four hours of the customer's work.
  const id = `${PREFIX}stale`;
  await seedSandbox(id, { intervalMin: 60, backupAgeMin: 256 });
  await restoreLostStopSnap();
  const s = await stateOf(id);
  expect(s.state).toBe('failed-start');
  expect(s.error_message).toContain('would discard everything since');
  // The message has to state the age, or a human cannot make the call.
  expect(s.error_message).toMatch(/\d+ min old/);
});

dbTest('a FRESH backup is accepted for restore', async () => {
  // Inside the window §1.5 uses (interval x 1.5). It stops at scheduling here
  // because the suite seeds no capacity — the point is that it got that far.
  const id = `${PREFIX}fresh`;
  await seedSandbox(id, { intervalMin: 60, backupAgeMin: 10 });
  await restoreLostStopSnap();
  const s = await stateOf(id);
  // It must actually restore, not merely decline to refuse.
  expect(s.state).toBe('restoring');
  expect(s.error_message).toBeNull();
  const [cmd] = await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at DESC LIMIT 1`;
  expect((cmd as any)?.op).toBe('sandbox.restore_from_backup');
});

dbTest('the freshness boundary holds on both sides', async () => {
  // 60 x 1.5 = 90 minutes.
  const ok = `${PREFIX}under`, stale = `${PREFIX}over`;
  await seedSandbox(ok, { intervalMin: 60, backupAgeMin: 85 });
  await seedSandbox(stale, { intervalMin: 60, backupAgeMin: 95 });
  await restoreLostStopSnap();
  expect((await stateOf(ok)).state).toBe('restoring');
  expect((await stateOf(stale)).error_message).toContain('would discard');
});

dbTest('a ONE-SHOT backup (interval 0) is never auto-restored', async () => {
  // The user chose that point in time deliberately; only they know whether it
  // is still the right one. Staleness is not even defined here.
  const id = `${PREFIX}oneshot`;
  await seedSandbox(id, { intervalMin: 0, backupAgeMin: 5 });
  await restoreLostStopSnap();
  expect((await stateOf(id)).error_message).toContain('would discard everything since');
});

dbTest('a sandbox that never completed a backup is never restored', async () => {
  const id = `${PREFIX}neverbacked`;
  await seedSandbox(id, { backupAgeMin: null });
  await restoreLostStopSnap();
  const s = await stateOf(id);
  expect(s.state).toBe('failed-start');
  expect(s.error_message).toContain('never taken');
});

dbTest('NARROWNESS: an unrelated failed-start is left completely alone', async () => {
  // This path restores from a backup, so it must never fire on a failure it
  // does not specifically understand. A boot failure with a fresh backup is
  // exactly the shape that would be wrongly rolled back.
  const id = `${PREFIX}unrelated`;
  await seedSandbox(id, { err: 'guest kernel panic on boot', backupAgeMin: 5 });
  await restoreLostStopSnap();
  const s = await stateOf(id);
  expect(s.state).toBe('failed-start');   // NOT 'restoring'
  expect(s.error_message).toBe('guest kernel panic on boot');
});

dbTest('a sandbox with NO backup is left alone, not rewritten', async () => {
  const id = `${PREFIX}nobackup`;
  await seedSandbox(id, { backupKey: null });
  await restoreLostStopSnap();
  expect((await stateOf(id)).error_message).toBe(STOP_META_ERR);
});

dbTest('a DELETED sandbox is never resurrected', async () => {
  const id = `${PREFIX}deleted`;
  await seedSandbox(id, { backupAgeMin: 5 });
  await pg!`UPDATE sandboxes SET deleted_at = NOW() WHERE id = ${id}`;
  await restoreLostStopSnap();
  const [r] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  expect((r as any).state).toBe('failed-start');
  expect((r as any).deleted_at).not.toBeNull();
  // Assert the ACTION, not just the row. deleted_at is guarded in both the
  // SELECT and the UPDATE, so dropping either one alone still leaves the row
  // intact — and a test that only checks the row cannot see that a restore was
  // attempted and a host command enqueued against a tombstone.
  const cmds = await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}`;
  expect(cmds.length).toBe(0);
});

dbTest('a sandbox already running is not touched', async () => {
  // Guarded on state='failed-start' so a concurrent manual restore or a user
  // action is never clobbered by this sweep.
  const id = `${PREFIX}running`;
  await seedSandbox(id, { backupAgeMin: 5 });
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  await restoreLostStopSnap();
  expect((await stateOf(id)).state).toBe('running');
});

dbTest('THE HANDOFF: the message the host writes at stop time is one this sweep picks up', async () => {
  // The two halves are wired by a STRING. api/hosts.ts (no-stop-snapshot) writes
  // the explanation, restoreLostStopSnap selects on LIKE '%stop-meta%'. If either
  // side is reworded independently the sandbox is silently never recovered —
  // no error, no log, just a box that stays broken. So assert the exact text the
  // endpoint produces flows through this sweep.
  const id = `${PREFIX}handoff`;
  const hostWritten =
    'read stop-meta: no stop snapshot was taken — the VM could not be paused (VMM wedged), so no snapshot could be taken';
  await seedSandbox(id, { err: hostWritten, intervalMin: 60, backupAgeMin: 10 });
  await restoreLostStopSnap();
  expect((await stateOf(id)).state).toBe('restoring');
});

dbTest('the same message with a STALE backup is refused, not restored', async () => {
  const id = `${PREFIX}handoffstale`;
  const hostWritten =
    'read stop-meta: no stop snapshot was taken — the snapshot failed and the VM could not be resumed, so it was torn down without one';
  await seedSandbox(id, { err: hostWritten, intervalMin: 60, backupAgeMin: 600 });
  await restoreLostStopSnap();
  const st = await stateOf(id);
  expect(st.state).toBe('failed-start');
  expect(st.error_message).toContain('would discard everything since');
});

// ── A REFUSAL IS NOT A VERDICT ────────────────────────────────────────────
//
// The freshness gate REWRITES error_message when it declines a sandbox, and the
// replacement does not contain 'stop-meta' — which is what the sweep's own
// SELECT matched on. So a row refused once fell out of its own query for ever:
// a fresher backup landing a minute later changed nothing, because the
// candidate could never be seen again. One-way and silent.
//
// It also hid the population. Prod 2026-09-23 counted 3 sandboxes stranded on
// a lost stop-snap by grepping error_message for 'stop-meta'; the real number
// was 9, and the six missing ones each held a usable backup. The code and the
// operator were misled by the same overloaded field.
dbTest('a sandbox refused as stale is RECONSIDERED once its backup is fresh', async () => {
  const id = `${PREFIX}refusedthenfresh`;
  await seedSandbox(id, { intervalMin: 60, backupAgeMin: 600 });

  // First pass: too stale, so it is refused and its message is rewritten.
  await restoreLostStopSnap();
  const refused = await stateOf(id);
  expect(refused.state).toBe('failed-start');
  expect(refused.error_message).toContain('would discard everything since');
  // The rewrite is the trap: the anchor the sweep used is gone.
  expect(refused.error_message).not.toContain('stop-meta');

  // A fresh backup lands (the hourly cron catching up).
  await pg!`UPDATE sandboxes SET last_backup_at = NOW() - INTERVAL '5 minutes' WHERE id = ${id}`;

  // Second pass MUST pick it up again. Before the fix this stayed failed-start
  // for ever, with a perfectly good backup sitting next to it.
  await restoreLostStopSnap();
  expect((await stateOf(id)).state).toBe('restoring');
});

dbTest('the Local-Volume refusal is NOT re-swept — it can never succeed', async () => {
  // Distinct from the stale refusal on purpose. A host-pinned Local Volume
  // cannot follow the sandbox to a fresh host, so retrying it would re-run
  // something guaranteed to fail; that message says "use explicit same-host
  // recovery" and must stay out of the sweep even with a fresh backup.
  const id = `${PREFIX}localvolrefusal`;
  await seedSandbox(id, {
    err: 'stop snapshot was lost; automatic backup restore was not attempted because a Local Volume is host-pinned. Use explicit same-host recovery.',
    intervalMin: 60, backupAgeMin: 5,
  });
  await restoreLostStopSnap();
  const st = await stateOf(id);
  expect(st.state).toBe('failed-start');
  expect(st.error_message).toContain('Local Volume is host-pinned');
});
