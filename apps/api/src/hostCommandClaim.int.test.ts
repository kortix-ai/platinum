// An archive burst must queue in the control plane, not on the host.
//
// Prod 2026-09-22: one org called POST /v1/sandboxes/:id/archive after every
// stop and every host ended up holding ~80 archives. The host runs 2 at a time
// but each one's deadline starts on delivery, so the tail spent its whole 3180 s
// window waiting for a slot and failed with "no time left to upload", and the
// backups queued behind them failed the same way.
//
// Real Postgres, real claim, own fixtures.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { claimHostCommands, OFFLOAD_CLAIM_INFLIGHT_PER_HOST as CAP } from './hostCommandClaim';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];
let seq = 0;

async function enqueue(op: string, ageS: number): Promise<string> {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(sbx);
  const id = `cmd_claimtest_${Date.now().toString(36)}_${seq++}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${id}, ${HOST}, ${sbx}, ${op}, ${pg!.json({ sandboxId: sbx })}, 'pending',
                    now() - (${ageS} || ' seconds')::interval)`;
  return id;
}

/** One agent poll: claim, then ack what arrived (main.go acks every batch). */
async function poll(max = 8): Promise<{ id: string; op: string }[]> {
  const rows = await claimHostCommands(HOST, max);
  const ids = rows.map((r: any) => r.id as string);
  if (ids.length) await pg!`UPDATE host_commands SET acked_at = now() WHERE id = ANY(${ids})`;
  return rows.map((r: any) => ({ id: r.id, op: r.op }));
}

const held = async (op = 'sandbox.archive') => Number((await pg!`
  SELECT count(*)::int n FROM host_commands
   WHERE host_id = ${HOST} AND op = ${op} AND status = 'in_progress'`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('an archive burst reaches the host CAP at a time, and other work is not held behind it', async () => {
  const archives: string[] = [];
  for (let i = 0; i < 20; i++) archives.push(await enqueue('sandbox.archive', 600 - i));
  // Queued AFTER the whole burst: under oldest-first they would sit behind it.
  const backup = await enqueue('sandbox.backup', 100);
  const stop = await enqueue('sandbox.stop', 50);

  // The agent polls in a loop with max=4 (main.go). Keep polling as it would.
  const got: { id: string; op: string }[] = [];
  for (let i = 0; i < 10; i++) got.push(...await poll(4));

  // UPDATE ... RETURNING has no order; which ones matters, not how they list.
  // The backup shares the offload budget, so archives get what it leaves.
  const gotArchives = got.filter((r) => r.op === 'sandbox.archive').map((r) => r.id).sort();
  expect(gotArchives).toEqual(archives.slice(0, CAP - 1).sort()); // oldest first, and no more
  expect(got.map((r) => r.id)).toContain(backup);
  expect(got.map((r) => r.id)).toContain(stop);
  expect(await held()).toBe(CAP - 1);

  // The rest wait as 'pending', where no visibility clock is running.
  const [{ n: pending }] = await pg!`SELECT count(*)::int n FROM host_commands
     WHERE id = ANY(${archives}) AND status = 'pending' AND picked_at IS NULL`;
  expect(pending).toBe(20 - (CAP - 1));

  // The backup finishes: exactly one more archive is handed out, the next oldest.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${backup}`;
  const next = (await poll(8)).filter((r) => r.op === 'sandbox.archive').map((r) => r.id);
  expect(next).toEqual([archives[CAP - 1]]);
  expect(await held()).toBe(CAP);

  // A delivery the host never acked is redelivered, not counted as held AND
  // re-sent alongside a fresh one.
  const lost = archives[1]!;
  await pg!`UPDATE host_commands SET acked_at = NULL, picked_at = now() - interval '10 seconds' WHERE id = ${lost}`;
  const redelivered = (await poll(8)).filter((r) => r.op === 'sandbox.archive').map((r) => r.id);
  expect(redelivered).toEqual([lost]);
  expect(await held()).toBe(CAP);
});

dbTest('archives and backups share one budget: backups first, but an archive still gets out', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  // Archives queued BEFORE the backups, so oldest-first alone would favour them.
  const archives: string[] = [];
  for (let i = 0; i < 6; i++) archives.push(await enqueue('sandbox.archive', 900 - i));
  const backups: string[] = [];
  for (let i = 0; i < 6; i++) backups.push(await enqueue('sandbox.backup', 300 - i));

  const got = (await poll(8)).map((r) => r.id);
  // Budget full, never past it.
  expect(await held('sandbox.archive') + await held('sandbox.backup')).toBe(CAP);
  // Backups first, one slot left for the oldest archive.
  expect(got.filter((id) => backups.includes(id)).sort()).toEqual(backups.slice(0, CAP - 1).sort());
  expect(got.filter((id) => archives.includes(id))).toEqual([archives[0]]);

  // Full budget: nothing more goes out however often the host polls.
  expect(await poll(8)).toEqual([]);

  // A backup finishes: the freed slot goes to the next backup, not an archive
  // (an archive is already held, so none is reserved).
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${backups[0]}`;
  expect((await poll(8)).map((r) => r.id)).toEqual([backups[CAP - 1]]);

  // The only archive finishes while backups still wait: an archive is
  // reserved one slot again, so the backup queue cannot starve them.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${archives[0]}`;
  expect((await poll(8)).map((r) => r.id)).toEqual([archives[1]]);
  expect(await held('sandbox.archive') + await held('sandbox.backup')).toBe(CAP);
});

dbTest('an archive fenced behind a delete does not take a slot from one that can run', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  // CAP sandboxes each with an unfinished delete, then an archive queued behind
  // it: the oldest archives on the host, and none of them may run.
  const fenced: string[] = [];
  for (let i = 0; i < CAP; i++) {
    const del = await enqueue('sandbox.delete', 900 - i);
    const [{ sandbox_id: sbx }] = await pg!`SELECT sandbox_id FROM host_commands WHERE id = ${del}`;
    await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${del}`;
    const id = `cmd_claimtest_fenced_${seq++}`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${id}, ${HOST}, ${sbx}, 'sandbox.archive', ${pg!.json({ sandboxId: sbx })}, 'pending',
                      now() - (${800 - i} || ' seconds')::interval)`;
    fenced.push(id);
  }
  const runnable = await enqueue('sandbox.archive', 10);

  const got = (await poll(8)).map((r) => r.id);
  expect(got).toEqual([runnable]);
  for (const id of fenced) expect(got).not.toContain(id);
});
