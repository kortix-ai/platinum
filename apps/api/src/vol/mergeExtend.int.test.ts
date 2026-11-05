// A running merge that makes progress asks for more time (hostExtendMerge), so a
// healthy merge longer than the deadline its side commits were sized to is not
// reaped mid-apply and started over (prod 2026-11-04: "merge ran past the
// control plane's 600s deadline"). The extension is this host's running merge
// only, never shortens the deadline, and stops at MERGE_VISIBILITY_MAX_S.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg } from '../test/integration';
import { makeHost, makeHostCommand } from '../test/factories';
import { hostExtendMerge } from './hostApi';
import { reapExpiredHostCommands } from '../hostCommandReaper';
import { MERGE_VISIBILITY_MAX_S } from '../hostCommandPolicy';

const pg = intPg();
const hosts: string[] = [];
afterAll(async () => {
  if (hosts.length) {
    await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hosts)}`;
    await pg`DELETE FROM hosts WHERE id IN ${pg(hosts)}`;
  }
  await pg.end();
});

async function runningMerge(pickedSecondsAgo: number, visibilityS = 600) {
  const hostId = await makeHost(pg);
  hosts.push(hostId);
  const id = await makeHostCommand(pg, { hostId }, { op: 'volume.gateway.merge', status: 'in_progress' });
  await pg`UPDATE host_commands SET picked_at = now() - make_interval(secs => ${pickedSecondsAgo}), visibility_timeout_s = ${visibilityS}
            WHERE id = ${id}`;
  return { hostId, id };
}

const vis = async (id: string) => Number((await pg`SELECT visibility_timeout_s FROM host_commands WHERE id = ${id}`)[0].visibility_timeout_s);

dbTest('a merge running past most of its deadline is extended, and the reaper leaves it running', async () => {
  const { hostId, id } = await runningMerge(590);
  const r = await hostExtendMerge(hostId, id, { seconds: 600 });
  expect(r.status).toBe(200);
  expect(r.body.remainingS as number).toBeGreaterThanOrEqual(595);
  expect(await vis(id)).toBeGreaterThanOrEqual(1190);
  // Ten minutes after the pick: without the extension this is the reap that
  // failed the merge mid-apply.
  await pg`UPDATE host_commands SET picked_at = picked_at - interval '20 seconds' WHERE id = ${id}`;
  await reapExpiredHostCommands();
  const [row] = await pg`SELECT status FROM host_commands WHERE id = ${id}`;
  expect(row.status).toBe('in_progress');
});

dbTest('an extension never shortens a deadline and stops at the cap', async () => {
  const early = await runningMerge(10, 1200);
  expect((await hostExtendMerge(early.hostId, early.id, { seconds: 60 })).status).toBe(200);
  expect(await vis(early.id)).toBe(1200);

  const late = await runningMerge(MERGE_VISIBILITY_MAX_S - 30, MERGE_VISIBILITY_MAX_S - 20);
  const r = await hostExtendMerge(late.hostId, late.id, { seconds: 600 });
  expect(r.status).toBe(200);
  expect(await vis(late.id)).toBe(MERGE_VISIBILITY_MAX_S);
  expect(r.body.remainingS as number).toBeLessThanOrEqual(31);
});

dbTest('only the host running the merge can extend it, and only while it runs', async () => {
  const { hostId, id } = await runningMerge(100);
  const other = await makeHost(pg);
  hosts.push(other);
  expect((await hostExtendMerge(other, id, { seconds: 600 })).status).toBe(409);
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${id}`;
  const r = await hostExtendMerge(hostId, id, { seconds: 600 });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('not_running');
  // Not a merge: a sandbox command's deadline is not the gateway's to move.
  const cmd = await makeHostCommand(pg, { hostId }, { op: 'sandbox.stop', status: 'in_progress' });
  await pg`UPDATE host_commands SET picked_at = now() WHERE id = ${cmd}`;
  expect((await hostExtendMerge(hostId, cmd, { seconds: 600 })).status).toBe(409);
  expect((await hostExtendMerge(hostId, id, { seconds: 0 })).status).toBe(400);
});
