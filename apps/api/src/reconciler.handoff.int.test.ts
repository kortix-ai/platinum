// Replays the 2026-09-25 start kills against a real migrated database, through
// the production pass (reconcileStuckTransitions) bounded to one fixture row.
//
// POST /start claims the row ('starting', lifecycle_claimed_at) before it inserts
// the start command. A pass that read the row inside that hand-off saw the stop
// from days earlier as its latest command: the revert kept the fresh claim, then
// the ping asked for a VM that did not exist yet, cmd_settled measured the old
// stop, and the row went failed-start. The host finished the boot seconds later,
// the heartbeat called the row stale, and the host killed the fresh VM. 17 of
// 2,924 prod starts that day, each 1-7 s after its POST /start.
//
// The ping is the one input faked: it answers exactly what production got for a
// VM the host has not been asked for yet.
import { afterAll, afterEach, beforeAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';

let ping: 'host-unreachable' | 'guest-dead' = 'host-unreachable';
const realInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...realInvm, pingInvm: async () => ping }));
const { reconcileStuckTransitions } = await import('./reconciler');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const DAY = 24 * 3_600_000;

if (DB_READY) pg = intPg();
beforeAll(async () => {
  if (!pg) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { orgId: ORG } as any);
  HOST = await makeHost(pg, { state: 'ready', lastHeartbeat: new Date() });
});
afterEach(() => { ping = 'host-unreachable'; });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

/** A data-bearing box claimed for a start `claimAgoMs` ago, as POST /start leaves it. */
async function claimedStart(claimAgoMs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'starting' });
  await pg!`UPDATE sandboxes
               SET lifecycle_claimed_at = NOW() - (${claimAgoMs} || ' milliseconds')::INTERVAL,
                   started_at = NOW() - INTERVAL '3 days'
             WHERE id = ${id}`;
  return id;
}
async function stateOf(id: string): Promise<string> {
  return (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state;
}

dbTest('a start whose command is not issued yet is left to finish (the incident)', async () => {
  const id = await claimedStart(0);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.stop', status: 'done',
    createdAt: new Date(Date.now() - 3 * DAY), finishedAt: new Date(Date.now() - 3 * DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('starting');
});

dbTest('a retry out of failed-start, whose latest command is the PREVIOUS start, is left to finish', async () => {
  const id = await claimedStart(0);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.start', status: 'done',
    createdAt: new Date(Date.now() - DAY), finishedAt: new Date(Date.now() - DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('starting');
});

dbTest('a start that WAS issued and whose guest is dead still fails, as before', async () => {
  const id = await claimedStart(10 * 60_000);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.start', status: 'done',
    createdAt: new Date(Date.now() - 9 * 60_000), finishedAt: new Date(Date.now() - 8 * 60_000),
  });
  ping = 'guest-dead';
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('failed-start');
});

dbTest('an abandoned claim with no start command still reverts to stopped, as before', async () => {
  const id = await claimedStart(91_000);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.stop', status: 'done',
    createdAt: new Date(Date.now() - 3 * DAY), finishedAt: new Date(Date.now() - 3 * DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('stopped');
});
