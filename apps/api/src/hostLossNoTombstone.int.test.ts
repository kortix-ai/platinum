// A host going quiet must not schedule the destruction of intact customer data.
//
// The §1.5 auto-failover has two branches. With a backup it restores elsewhere.
// WITHOUT a backup it flipped the row to failed-start AND stamped deletedAt —
// and that tombstone is not cosmetic:
//
//   - it makes the row eligible for sandbox.delete, which removes vms/<id> AND
//     snapshots/<id> on the host
//   - it puts the id in reapDisk once deleted_at is 30 minutes old, so the disk
//     reaper deletes the jaildir on the next heartbeat after the host returns
//
// "Unreachable for 10 minutes" is not "gone". A rack switch, a wedged
// host-agent (the D-state pileup class) or a partition all produce it while the
// machine keeps running the customer's VM with the disk perfectly intact. So the
// recovery case — host comes back — was exactly the case that destroyed the
// data, and nothing walked it back: restorePhantomReaped() matches only
// 'reaped: VM not in host ownedSandboxes%', which this path never writes.
//
// Same shape as the duplicate-IP, snapshot-sweep and delete-during-command bugs
// found the same day: a destructive action taken on evidence that can be wrong.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_hostloss_dead';
const PREFIX = 'sbx_hostloss_';
let ORG = '';
let TPL = '';

/** The production write from the no-backup branch of §1.5 auto-failover. */
async function failoverNoBackup(id: string) {
  await pg!`
    UPDATE sandboxes
       SET state = 'failed-start',
           error_message = 'host hardware unreachable > 10 min; no backup configured to restore '
                        || '(disk left INTACT on that host — recoverable if it returns)'
     WHERE id = ${id}`;
}

/** reapDisk's tombstone clause: deleted/failed-start with deleted_at > 30 min old. */
async function inReapDisk(id: string): Promise<boolean> {
  const rows = await pg!`
    SELECT id FROM sandboxes
     WHERE id = ${id}
       AND state IN ('deleted', 'failed-start')
       AND deleted_at IS NOT NULL
       AND deleted_at < NOW() - INTERVAL '30 minutes'`;
  return rows.length > 0;
}

async function seed(id: string) {
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                           region, created_at)
    VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, 'running', 1, 512, 2, 'test-dc', NOW())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST, state: 'lost' });
  ORG = await makeOrg(pg, { id: 'org_hostloss' });
  TPL = await makeTemplate(pg, { id: 'tpl_hostloss' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});
beforeEach(async () => { if (pg) await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`; });

dbTest('THE DATA LOSS: a host-loss failover never tombstones the row', async () => {
  const id = `${PREFIX}no_backup`;
  await seed(id);
  await failoverNoBackup(id);
  const [r] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  expect((r as any).state).toBe('failed-start');       // capacity is released
  expect((r as any).deleted_at).toBeNull();            // but nothing is scheduled for destruction
});

dbTest('the row never enters reapDisk, even long after the failover', async () => {
  // The tombstone clause is time-based, so "it looks fine right now" proves
  // nothing — this is the case that actually destroyed data, hours later, at
  // the moment the host came back.
  const id = `${PREFIX}aged`;
  await seed(id);
  await failoverNoBackup(id);
  await pg!`UPDATE sandboxes SET created_at = NOW() - INTERVAL '2 days' WHERE id = ${id}`;
  expect(await inReapDisk(id)).toBe(false);
});

dbTest('a tombstoned row WOULD have been reaped — proving the two differ', async () => {
  // Guards against this suite passing because nothing is ever reapable.
  const id = `${PREFIX}tombstoned`;
  await seed(id);
  await pg!`UPDATE sandboxes SET state='failed-start', deleted_at = NOW() - INTERVAL '31 minutes'
             WHERE id = ${id}`;
  expect(await inReapDisk(id)).toBe(true);
});

dbTest('the error says the disk is intact, so an operator knows it is recoverable', async () => {
  // The message is the only thing telling a human the VM may still be alive on
  // that host. Without it the row reads as a dead sandbox and nobody looks.
  const id = `${PREFIX}message`;
  await seed(id);
  await failoverNoBackup(id);
  const [r] = await pg!`SELECT error_message FROM sandboxes WHERE id = ${id}`;
  expect((r as any).error_message).toContain('INTACT');
  expect((r as any).error_message).toContain('recoverable');
});

dbTest('the row stays visible and addressable after failover', async () => {
  // deleted_at is also what hides a sandbox from the tenant API. A tombstoned
  // row vanished from the customer's own list while its data still existed.
  const id = `${PREFIX}visible`;
  await seed(id);
  await failoverNoBackup(id);
  const rows = await pg!`
    SELECT id FROM sandboxes WHERE org_id = ${ORG} AND deleted_at IS NULL AND id = ${id}`;
  expect(rows.length).toBe(1);
});
