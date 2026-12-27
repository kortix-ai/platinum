// A sandbox whose host REBOOTED must come back on its own.
//
// THE GAP (node-2, 2026-08-01 14:32). §1.5's host-loss failover restores a
// sandbox from S3 when its host is lost — gated on `hosts.state = 'lost'` plus
// HOST_LOST_GRACE_MS with no heartbeat. A host that hard-resets does not qualify:
// it re-heartbeats within seconds, reports an ownedSandboxes list that no longer
// contains its VMs, and the phantom reaper flips those rows to 'failed-start'.
// The host is healthy, so §1.5 never considers them.
//
// The rows then sit in 'failed-start' with complete, minutes-old backups in S3
// until a human notices. What noticed them on 2026-08-01 was an admin clicking
// "Clear failed" three minutes later, which tombstoned 10 sandboxes across 4
// orgs — four of them restorable, one running for a week.
//
// So the SELECT below is the fix, and this pins its exact eligibility rules:
// what qualifies, what must never be auto-revived, and that it cannot loop.
//
// Real Postgres, owned fixtures, drives reconciler's REAL query.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { gpuBootAllowedSql } from './gpu';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
let hostId = '';
const sbxIds: string[] = [];

const REAPED = 'reaped: VM not in host ownedSandboxes for >60s (host=h1)';

/**
 * A sandbox as the phantom reaper leaves one, with knobs for every rule.
 *   backup      'completed' | 'pending' | null
 *   backupMin   minutes since the backup completed
 *   stoppedMin  minutes since the reap
 *   err         the error_message the reaper wrote
 *   restoredAgo minutes since a previous auto-restore attempt (the fence)
 */
async function reaped(o: {
  backup?: 'completed' | 'pending' | null; backupMin?: number; stoppedMin?: number;
  err?: string; state?: string; intervalMin?: number; restoredAgo?: number | null;
} = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.state ?? 'failed-start' });
  sbxIds.push(id);
  const bk = o.backup === undefined ? 'completed' : o.backup;
  await pg!`
    UPDATE sandboxes
       SET error_message = ${o.err ?? REAPED},
           backup_state  = ${bk},
           backup_s3_key = ${bk ? `prod/backups/${id}.tar.zst` : null},
           last_backup_at = ${bk ? pg!`now() - make_interval(mins => ${o.backupMin ?? 20})` : null},
           backup_interval_min = ${o.intervalMin ?? 60},
           stopped_at = now() - make_interval(mins => ${o.stoppedMin ?? 5}),
           metadata = ${o.restoredAgo == null ? null
                         : pg!`jsonb_build_object('autoRestoredAt', (now() - make_interval(mins => ${o.restoredAgo}))::text)`}
     WHERE id = ${id}`;
  return id;
}

/**
 * The reconciler's REAL eligibility query, read from source so the test cannot
 * drift from the shipped predicate: everything between the SELECT and LIMIT of
 * restorePhantomReaped(), with the region guard dropped (the fixture host is in
 * the test DC and regionScope is a no-op single-region).
 */
function eligibilitySql(): string {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function restorePhantomReaped'));
  const q = fn.slice(fn.indexOf('SELECT s.id'), fn.indexOf('LIMIT 20'));
  // RECOVERABLE_MARKS_SQL is inlined from source too (2026-08-13): the mark gate
  // stopped being one literal string when every automation path that now stops
  // short of destroying had to land in this walk-back. Read, never re-typed —
  // a copy here would let the shipped list grow past what this file tests.
  const marks = src.slice(src.indexOf('const RECOVERABLE_MARKS_SQL'));
  const marksSql = marks.slice(marks.indexOf('sql`') + 4, marks.indexOf('`;'));
  const exclusive = src.slice(src.indexOf('const LIVE_EXCLUSIVE_MOUNT_SQL'));
  const exclusiveSql = exclusive.slice(exclusive.indexOf('sql`') + 4, exclusive.indexOf('`;'));
  const ended = src.slice(src.indexOf('const GPU_LIMIT_ENDED_SQL'));
  const failure = src.slice(src.indexOf('const FAILURE_SQL'));
  return q
    .replace(/\$\{GPU_LIMIT_ENDED_SQL\}/g, ended.slice(ended.indexOf('sql`') + 4, ended.indexOf('`;')))
    .replace(/\$\{FAILURE_SQL\}/g, failure.slice(failure.indexOf('sql`') + 4, failure.indexOf('`;')))
    .replace(/\$\{RECOVERABLE_MARKS_SQL\}/g, marksSql)
    .replace(/\$\{LIVE_EXCLUSIVE_MOUNT_SQL\}/g, exclusiveSql)
    .replace(/\$\{gpuBootAllowedSql\(\)\}/g, new PgDialect().sqlToQuery(gpuBootAllowedSql()).sql)
    .replace(/\$\{sandboxes\}/g, 'sandboxes')
    .replace(/AND EXISTS \(SELECT 1 FROM \$\{hosts\}[\s\S]*?\)\n/, '')
    .replace(/\$\{PHANTOM_RESTORE_WINDOW_MS \/ 1000\}/, '3600');
}

const eligible = async (): Promise<string[]> =>
  (await pg!.unsafe(eligibilitySql())).map((r: any) => r.id);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE state = 'failed-start' AND deleted_at IS NULL`;
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('what gets auto-restored', () => {
  dbTest('THE NODE-2 CASE: reaped 5 min ago, 20-min-old backup ⇒ eligible', async () => {
    // This is the exact row that sat in failed-start until it was swept.
    const id = await reaped({ stoppedMin: 5, backupMin: 20 });
    expect(await eligible()).toContain(id);
  });

  dbTest('a one-shot backup (interval 0) is eligible at any age', async () => {
    // interval=0 means the user took ONE backup deliberately; it has no
    // staleness concept, so age must not exclude it here. (The age gate for
    // periodic backups is applied in JS, not in this predicate.)
    const id = await reaped({ intervalMin: 0, backupMin: 5000 });
    expect(await eligible()).toContain(id);
  });

  dbTest('a newer backup attempt in flight does not hide the completed one', async () => {
    // backup_s3_key and last_backup_at are written only by a completed backup;
    // backup_state 'pending' is the NEXT attempt, claimed before the reap.
    const id = await reaped({ backup: 'pending' });
    expect(await eligible()).toContain(id);
  });
});

describe('what must never be auto-restored', () => {
  dbTest('no backup at all — nothing to restore from', async () => {
    const id = await reaped({ backup: null });
    expect(await eligible()).not.toContain(id);
  });

  dbTest('a FAILED BOOT is not a phantom — restoring it would loop', async () => {
    // The decisive scope rule. A sandbox that failed to boot is failed-start too,
    // and auto-restoring it would re-fail forever. Only the reaper's own marker
    // qualifies.
    for (const err of [
      'runtime_not_ready_timeout',
      'ch api.sock never reached pingable state',
      'reconcile: stuck starting, guest dead',
    ]) {
      const id = await reaped({ err });
      expect(await eligible(), err).not.toContain(id);
    }
  });

  dbTest('a reap older than the window is left for an operator', async () => {
    // Reviving a box someone stopped caring about hours ago is its own surprise.
    const id = await reaped({ stoppedMin: 90 });
    expect(await eligible()).not.toContain(id);
  });

  dbTest('a deleted row is never revived', async () => {
    const id = await reaped();
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    expect(await eligible()).not.toContain(id);
  });

  dbTest('a running sandbox is untouched', async () => {
    const id = await reaped({ state: 'running' });
    expect(await eligible()).not.toContain(id);
  });

  dbTest('a sandbox that mounts a volume exclusively: its backup holds the volume as it was then', async () => {
    const id = await reaped();
    const vol = `vol_excl_${id.slice(-12)}`;
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
              VALUES (${vol}, ${orgId}, ${vol}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 0)`;
    await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, exclusive)
              VALUES (${`vm_${id.slice(-20)}`}, ${vol}, ${orgId}, ${id}, ${hostId}, '/workspace', 1, 'lost', true)`;
    try {
      expect(await eligible()).not.toContain(id);
    } finally {
      await pg!`DELETE FROM volume_mounts WHERE volume_id = ${vol}`;
      await pg!`DELETE FROM volumes WHERE id = ${vol}`;
    }
  });
});

describe('the fence: one attempt per reap, so it cannot spin the fleet', () => {
  dbTest('already auto-restored AFTER this reap ⇒ not eligible again', async () => {
    const id = await reaped({ stoppedMin: 10, restoredAgo: 5 });   // restored after the reap
    expect(await eligible()).not.toContain(id);
  });

  dbTest('a LATER reap re-arms it', async () => {
    // Restored at T-10, reaped again at T-5: the box lost its host a second
    // time and deserves a second restore. Comparing the fence against the
    // CURRENT stopped_at is what makes that work.
    const id = await reaped({ stoppedMin: 5, restoredAgo: 10 });
    expect(await eligible()).toContain(id);
  });
});

// Structural: the wiring is what makes any of this run.
dbTest('restorePhantomReaped is called from the reconciler cycle', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const cycleBody = src.slice(src.indexOf('async function cycle()'), src.indexOf('// 3.6) Continuous backup'));
  expect(cycleBody).toContain('await restorePhantomReaped()');
  // The claim must re-check the failure it selected on, or two CPs restore the
  // same sandbox onto two hosts.
  const fn = src.slice(src.indexOf('export async function restorePhantomReaped'));
  const claim = fn.slice(fn.indexOf('backupStillGood('), fn.indexOf("op: 'sandbox.restore_from_backup'"));
  expect(claim).toContain('backupStillGood(tx, row, BACKUP_STALE_MULTIPLIER, true)) return;');
  expect(claim).toContain('.where(sameFailure(row))');
  expect(claim).toContain('if (!moved.length) return;');
});
