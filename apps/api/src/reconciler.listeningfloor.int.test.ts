// The listening floor, exercised against real Postgres.
//
// prod us-east 2026-11-19: the provider powered the region's only CP off for
// 95 min. Its first cycle back read the single host's last heartbeat as 95 min
// old, demoted it to 'lost' and failed over every running sandbox on it in the
// same cycle. The host had been healthy throughout; its next beat was told the
// boxes were stale and killed 12 live VMs. The fleet-blackout guard needs two
// hosts and did not apply.
//
// A CP may only judge silence it was running to hear: no demotion in its first
// HOST_SILENT_MS (5 min), no failover in its first HOST_LOST_GRACE_MS (10 min).
//
// Takes control of the hosts table like the blackout suite (demotion is
// fleet-wide); safe because CI runs one test file per process.

import { expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { demoteSilentHosts, reconcileLostHostSandboxes, heardSilenceFor, __setListeningSinceForTest } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'host_listenfloor_';
let ORG = '', TPL = '';
const sbxIds: string[] = [];
const MIN = 60_000;

async function seedHost(id: string, state: string, ageMin: number) {
  await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.73', ${state}, 8, 16384, 500,
                    NOW() - (${ageMin} * INTERVAL '1 minute'),
                    NOW() - (${ageMin} * INTERVAL '1 minute'))`;
}
const hostState = async (id: string): Promise<string> => {
  const [r] = await pg!`SELECT state FROM hosts WHERE id = ${id}`;
  return r?.state as string;
};
const sbxState = async (id: string): Promise<string> => {
  const [r] = await pg!`SELECT state FROM sandboxes WHERE id = ${id}`;
  return r?.state as string;
};

const clean = async () => {
  await pg!`DELETE FROM host_events WHERE host_id LIKE ${PREFIX + '%'}`;
  for (const id of sbxIds.splice(0)) {
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg!`DELETE FROM hosts WHERE id LIKE ${PREFIX + '%'}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  __setListeningSinceForTest(null);
  if (!pg) return;
  await clean();
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});
beforeEach(async () => {
  if (!pg) return;
  await clean();
  await pg`UPDATE hosts SET state = 'lost' WHERE id NOT LIKE ${PREFIX + '%'} AND state != 'lost'`;
});
afterEach(() => __setListeningSinceForTest(null));

dbTest('heardSilenceFor: ungated until the reconciler starts, then only after the window', () => {
  __setListeningSinceForTest(null);
  expect(heardSilenceFor(5 * MIN)).toBe(true);
  const t0 = 1_000_000_000_000;
  __setListeningSinceForTest(t0);
  expect(heardSilenceFor(5 * MIN, t0 + 4 * MIN)).toBe(false);
  expect(heardSilenceFor(5 * MIN, t0 + 5 * MIN)).toBe(true);
});

dbTest('THE INCIDENT: a CP that just came back does not demote the single host it could not hear', async () => {
  const host = `${PREFIX}single`;
  await seedHost(host, 'ready', 95);
  __setListeningSinceForTest(Date.now() - 20_000); // CP process 20 s old

  expect(await demoteSilentHosts()).toEqual([]);
  expect(await hostState(host)).toBe('ready');
});

dbTest('once the CP has listened 5 min, a still-silent host IS demoted', async () => {
  // The floor delays the verdict; it must not disable single-host failover.
  const host = `${PREFIX}dead`;
  await seedHost(host, 'ready', 95);
  __setListeningSinceForTest(Date.now() - 6 * MIN);

  const demoted = await demoteSilentHosts();
  expect(demoted.map((r: any) => r.id)).toEqual([host]);
  expect(await hostState(host)).toBe('lost');
});

dbTest('THE INCIDENT: no failover of a lost host\'s running boxes in the CP\'s first 10 min', async () => {
  const host = `${PREFIX}lost`;
  await seedHost(host, 'lost', 95);
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { state: 'running' });
  sbxIds.push(id);
  __setListeningSinceForTest(Date.now() - 6 * MIN);

  await reconcileLostHostSandboxes(id);
  expect(await sbxState(id)).toBe('running');
});

dbTest('after 10 min of listening the same box IS failed over', async () => {
  const host = `${PREFIX}lost2`;
  await seedHost(host, 'lost', 95);
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { state: 'running' });
  sbxIds.push(id);
  __setListeningSinceForTest(Date.now() - 11 * MIN);

  await reconcileLostHostSandboxes(id);
  expect(await sbxState(id)).not.toBe('running');
});
