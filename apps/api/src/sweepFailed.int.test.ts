// "Clear failed" must not be able to destroy another tenant's restorable data.
//
// THE INCIDENT (2026-08-01 14:40 UTC), reconstructed exactly below:
//
//   14:32  node-2 hard-resets; its VMs die with it.
//   14:37  the phantom reaper marks those rows 'failed-start' — on purpose NOT
//          deleted, so an operator can inspect them.
//   14:40  a platform admin clicks "Clear failed" from their OWN workspace.
//          The handler's admin branch dropped the org filter entirely:
//
//            auth.role === 'admin'
//              ? sql`state = 'failed-start' AND deleted_at IS NULL`
//              : sql`... AND org_id = ${auth.orgId}`
//
//          10 sandboxes across 4 organizations were tombstoned. FOUR had
//          complete backups in S3, minutes old, and were fully restorable. One
//          had been running for a week and belonged to someone else.
//
// Both defects are pinned here, because either one alone loses the data:
//   • admin must not silently mean fleet-wide
//   • a restorable sandbox must never be swept, at ANY scope
//
// Real Postgres, owned fixtures, drives the REAL sweepFailedSandboxes().

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sweepFailedSandboxes } from './sweepFailed';

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
let tplId = '';
const orgIds: string[] = [];
const sbxIds: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  orgIds.push(id);
  return id;
}

/**
 * A failed-start sandbox, as the phantom reaper leaves one.
 *   backup: 'completed' — a finished S3 object (restorable)
 *           'pending' / 'error' — an older backup is in S3 and the latest
 *                         attempt is in flight / failed (still restorable)
 *           null        — never backed up
 */
async function failed(
  orgId: string,
  o: { backup?: 'completed' | 'pending' | 'error' | null; state?: string } = {},
): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.state ?? 'failed-start' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET error_message = 'reaped: VM not in host ownedSandboxes for >60s',
           backup_state  = ${o.backup ?? null},
           backup_s3_key = ${o.backup ? `prod/backups/${id}.tar.zst` : null},
           last_backup_at = ${o.backup === 'completed' ? pg!`now() - interval '28 minutes'` : null}
     WHERE id = ${id}`;
  return id;
}

const isDeleted = async (id: string) => {
  const [r] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  return r.state === 'deleted' && r.deleted_at !== null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // An all_orgs sweep is fleet-wide by definition, so ambient failed-start rows
  // would be swept too and make the assertions unreadable. Park them.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE state = 'failed-start' AND deleted_at IS NULL`;
  hostId = await makeHost(pg, { state: 'ready' });
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  for (const id of orgIds) await cleanupOrg(pg, id);
  await pg.end();
});

describe('scope: admin-ness must not widen the blast radius', () => {
  dbTest('THE INCIDENT: an admin sweep does NOT touch another org', async () => {
    const mine = await org();
    const theirs = await org();
    const a = await failed(mine);
    const b = await failed(theirs);           // Vukasin's box, in the real event
    const { swept } = await sweepFailedSandboxes({ orgId: mine, allOrgs: false });
    expect(swept).toContain(a);
    expect(swept).not.toContain(b);
    expect(await isDeleted(b)).toBe(false);
  });

  dbTest('all_orgs=true still sweeps across orgs — the capability is kept', async () => {
    // The fix removes the SILENT fleet-wide sweep, not the ability to do one.
    const one = await org();
    const two = await org();
    const a = await failed(one);
    const b = await failed(two);
    const { swept } = await sweepFailedSandboxes({ orgId: one, allOrgs: true });
    expect(swept).toContain(a);
    expect(swept).toContain(b);
  });

  dbTest('no org and no explicit all_orgs sweeps NOTHING — fails closed', async () => {
    // A token with no org (bare ADMIN_TOKEN) must not degrade into "everything".
    // Treating a missing org as "all" is exactly the original bug.
    const o = await org();
    const a = await failed(o);
    const { swept } = await sweepFailedSandboxes({ orgId: null, allOrgs: false });
    expect(swept).toEqual([]);
    expect(await isDeleted(a)).toBe(false);
  });
});

describe('restorability: a sandbox that can come back is never swept', () => {
  dbTest('THE FOUR: a completed backup is kept, not tombstoned', async () => {
    // Four of the ten had exactly this shape and were destroyed anyway.
    const o = await org();
    const restorable = await failed(o, { backup: 'completed' });
    const junk = await failed(o, { backup: null });
    const { swept, kept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(swept).toContain(junk);
    expect(swept).not.toContain(restorable);
    expect(await isDeleted(restorable)).toBe(false);
    expect(kept.map((k) => k.id)).toContain(restorable);
  });

  dbTest('an all_orgs sweep does not override restorability either', async () => {
    // The two guards are independent: the fleet-wide escape hatch must not
    // reopen the data loss.
    const o = await org();
    const restorable = await failed(o, { backup: 'completed' });
    const { swept } = await sweepFailedSandboxes({ orgId: null, allOrgs: true });
    expect(swept).not.toContain(restorable);
    expect(await isDeleted(restorable)).toBe(false);
  });

  dbTest('a newer backup attempt in flight or failed does not void the older backup', async () => {
    // backup_s3_key is written only when a backup completes; backup_state is the
    // LATEST attempt's status. A row with a key and backup_state 'pending' or
    // 'error' still holds the earlier, complete object, and is kept.
    const o = await org();
    const pending = await failed(o, { backup: 'pending' });
    const errored = await failed(o, { backup: 'error' });
    const { swept, kept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(swept).not.toContain(pending);
    expect(swept).not.toContain(errored);
    expect(kept.map((k) => k.id)).toEqual(expect.arrayContaining([pending, errored]));
    expect(await isDeleted(pending)).toBe(false);
  });

  dbTest('a failed-start row holding only an archive tarball is kept: /start unarchives it', async () => {
    // /start keys its unarchive on archive_s3_key for a failed-start row, and
    // storageLeakReap.ts deletes the backup of an archived box that holds a
    // tarball, so for a legacy-ref box the tarball can be the only copy.
    const o = await org();
    const tarballOnly = await failed(o, { backup: null });
    await pg!`UPDATE sandboxes SET archive_s3_key = ${`prod/archives/${tarballOnly}.tar.zst`} WHERE id = ${tarballOnly}`;
    const { swept, kept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(swept).not.toContain(tarballOnly);
    expect(await isDeleted(tarballOnly)).toBe(false);
    expect(kept.map((k) => k.id)).toContain(tarballOnly);
  });

  dbTest('kept rows carry a reason pointing at the restore route', async () => {
    // An operator who cannot see WHY a row survived will reach for a manual
    // DELETE and cause the same loss by hand.
    const o = await org();
    await failed(o, { backup: 'completed' });
    const { kept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(kept[0].reason).toContain('restore-from-backup');
  });
});

describe('the sweep stays narrow', () => {
  dbTest('only failed-start rows are touched', async () => {
    const o = await org();
    const running = await failed(o, { state: 'running' });
    const stopped = await failed(o, { state: 'stopped' });
    const { swept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(swept).not.toContain(running);
    expect(swept).not.toContain(stopped);
  });

  dbTest('an already-tombstoned row is not swept twice', async () => {
    const o = await org();
    const a = await failed(o);
    await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    const { swept } = await sweepFailedSandboxes({ orgId: o, allOrgs: false });
    expect(swept).not.toContain(a);
  });
});

// Structural. The old shape is a one-line edit away and nothing fails when it
// comes back — it just quietly deletes other tenants' recoverable sandboxes.
dbTest('the admin branch that dropped the org filter cannot return', () => {
  const route = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const i = route.indexOf("post('/sweep-failed'");
  const handler = route.slice(i, i + 1400);
  // The exact construct that caused the incident.
  expect(handler).not.toMatch(/role\s*===\s*'admin'\s*\n?\s*\?/);
  expect(handler).toContain('sweepFailedSandboxes');

  // The restorability guard has to be BOTH defined and applied. It used to be a
  // local const here, so one file carried both halves; it now lives in
  // destruction.ts so every destructive path reaches for the same one (a local
  // copy protecting one function is precisely how 08-01 became 08-12). Assert
  // each half where it actually lives rather than dropping the definition check.
  const src = readFileSync(join(import.meta.dir, 'sweepFailed.ts'), 'utf8');
  expect(src).toContain("from './destruction'");         // the ONE predicate...
  expect(src).toContain('NOT ${RESTORABLE}');            // ...actually applied
  const shared = readFileSync(join(import.meta.dir, 'destruction.ts'), 'utf8');
  expect(shared).toContain('backup_s3_key IS NOT NULL'); // ...and still real
});
