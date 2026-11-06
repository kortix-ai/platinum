// reapTombstonedOrgs() — a soft-deleted org's running sandboxes get stopped.
//
// Deleting an org writes org_tombstones and refuses new compute, but nothing
// stopped what was already running: a deleted org's boxes kept running and
// billing until (for a prepaid org) the balance went negative, and forever for
// a postpaid or internal one. The sweep stops them on the same terms as the
// suspension cleanup: STOP only, never archive or delete, the same pool and
// builder exemptions, and the same claim-then-enqueue CAS.
//
// Run: `bun test src/reconciler.tombstonecleanup.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { reapTombstonedOrgs } from './reconciler';

const pg = intPg(2);

const orgs: string[] = [];
const sandboxes: string[] = [];
const templates: string[] = [];
const hosts: string[] = [];

async function scenario(opts: { tombstoned?: boolean; postpaid?: boolean; state?: string; pool?: boolean } = {}) {
  const orgId = await makeOrg(pg, { postpaid: opts.postpaid });
  orgs.push(orgId);
  const hostId = await makeHost(pg, { state: 'ready' });
  hosts.push(hostId);
  const templateId = await makeTemplate(pg, { hostId });
  templates.push(templateId);
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: opts.state ?? 'running' });
  sandboxes.push(sandboxId);
  if (opts.pool) await pg`UPDATE sandboxes SET metadata = '{"pool":"true"}'::jsonb WHERE id = ${sandboxId}`;
  if (opts.tombstoned) {
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${orgId}, 'gone', now(), 'test')`;
  }
  return { orgId, sandboxId };
}

const stateOf = async (id: string) => {
  const [r] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  return r;
};
const stopCommands = async (id: string) => {
  const [r] = await pg`SELECT count(*)::int AS n FROM host_commands
                        WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
  return r.n as number;
};

afterAll(async () => {
  if (DB_READY) {
    for (const id of sandboxes) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    for (const id of templates) await pg`DELETE FROM templates WHERE id = ${id}`;
    for (const id of hosts) await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    for (const id of hosts) await pg`DELETE FROM hosts WHERE id = ${id}`;
    for (const id of orgs) await cleanupOrg(pg, id);
  }
  await pg.end();
});

describe('reapTombstonedOrgs', () => {
  dbTest('stops a running sandbox of a deleted org', async () => {
    const { sandboxId } = await scenario({ tombstoned: true });
    await reapTombstonedOrgs();
    const s = await stateOf(sandboxId);
    expect(s.state).toBe('stopping');
    expect(s.deleted_at).toBeNull();          // stopped, never deleted
    expect(await stopCommands(sandboxId)).toBe(1);
  });

  // Postpaid and internal orgs are exactly the ones the negative-balance reaper
  // never reaches, so they must not be exempt here.
  dbTest('stops a postpaid deleted org too', async () => {
    const { sandboxId } = await scenario({ tombstoned: true, postpaid: true });
    await reapTombstonedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('stopping');
  });

  dbTest('a second pass enqueues nothing more', async () => {
    const { sandboxId } = await scenario({ tombstoned: true });
    await reapTombstonedOrgs();
    await reapTombstonedOrgs();
    expect(await stopCommands(sandboxId)).toBe(1);
  });

  dbTest('never touches a live org', async () => {
    const { sandboxId } = await scenario({});
    await reapTombstonedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
    expect(await stopCommands(sandboxId)).toBe(0);
  });

  dbTest('never touches a pool VM', async () => {
    const { sandboxId } = await scenario({ tombstoned: true, pool: true });
    await reapTombstonedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
  });
});
