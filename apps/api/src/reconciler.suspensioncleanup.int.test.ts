// reapSuspendedOrgs() — the optional cleanup-grace sweep for suspended orgs.
//
// The contract this file pins down is as much about what the reaper does NOT do
// as what it does. A suspension is reversible, so the sweep may only STOP boxes:
// nothing is archived, nothing is deleted, and an org suspended without a grace
// (the default) keeps running exactly as before. Getting that wrong would turn a
// mistaken suspension into permanent data loss, so it is asserted rather than
// assumed.
//
// Integration because the whole reaper is one UPDATE...WHERE with an interval
// predicate; a mocked db proves nothing about it.
//
// Run: `bun test src/reconciler.suspensioncleanup.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { reapSuspendedOrgs } from './reconciler';

const pg = intPg(2);

const orgs: string[] = [];
const sandboxes: string[] = [];
const templates: string[] = [];
const hosts: string[] = [];

/** An org with one running sandbox on a host, optionally suspended. */
async function scenario(opts: { graceHours?: number | null; suspendedHoursAgo?: number; expiresInHours?: number } = {}) {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const hostId = await makeHost(pg, { state: 'ready' });
  hosts.push(hostId);
  const templateId = await makeTemplate(pg, { hostId });
  templates.push(templateId);
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  sandboxes.push(sandboxId);
  if (opts.graceHours !== undefined) {
    await pg`INSERT INTO org_suspensions (org_id, reason, suspended_at, expires_at, cleanup_grace_hours)
             VALUES (${orgId}, 'test', now() - ${`${opts.suspendedHoursAgo ?? 0} hours`}::interval,
                     now() + ${`${opts.expiresInHours ?? 24} hours`}::interval, ${opts.graceHours})`;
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

describe('reapSuspendedOrgs', () => {
  dbTest('stops a running sandbox once the cleanup grace has elapsed', async () => {
    const { sandboxId } = await scenario({ graceHours: 6, suspendedHoursAgo: 8 });
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('stopping');
    expect(await stopCommands(sandboxId)).toBe(1);
    // Stopped, never deleted: unsuspending and starting must give the tenant
    // back exactly what they had.
    expect((await stateOf(sandboxId)).deleted_at).toBeNull();
  });

  dbTest('leaves a sandbox alone while the grace is still running', async () => {
    const { sandboxId } = await scenario({ graceHours: 12, suspendedHoursAgo: 2 });
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
    expect(await stopCommands(sandboxId)).toBe(0);
  });

  // The default. A suspension with no grace freezes new spend and nothing else,
  // so an operator who suspends by mistake costs the tenant only time.
  dbTest('never touches a suspended org that has no cleanup grace', async () => {
    const { sandboxId } = await scenario({ graceHours: null, suspendedHoursAgo: 500 });
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
    expect(await stopCommands(sandboxId)).toBe(0);
  });

  dbTest('never touches an org that is not suspended at all', async () => {
    const { sandboxId } = await scenario({});
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
  });

  // A lapsed suspension is not a suspension. Without `expires_at > now()` in the
  // reaper's predicate, an old row would keep stopping a tenant's boxes forever.
  dbTest('ignores a suspension that has already expired', async () => {
    const { sandboxId } = await scenario({ graceHours: 1, suspendedHoursAgo: 48, expiresInHours: -1 });
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('running');
    expect(await stopCommands(sandboxId)).toBe(0);
  });

  dbTest('a grace of 0 stops immediately', async () => {
    const { sandboxId } = await scenario({ graceHours: 0, suspendedHoursAgo: 1 });
    await reapSuspendedOrgs();
    expect((await stateOf(sandboxId)).state).toBe('stopping');
  });
});
