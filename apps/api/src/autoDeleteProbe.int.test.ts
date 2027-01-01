// enforceAutoDelete asks autoDeleteMaybeDueSql first and stops when nothing
// opted in could be due (reconciler.ts). It must never stop a sweep that had a
// box to delete. (That it names the index's predicate is autoDeleteSweepIndex.test.ts;
// which plan it gets depends on the database's statistics, so prod's EXPLAIN is
// in the PR, not here.)
//
// Prod 2026-11-20: the index held 0 rows, last scanned 2026-11-19 09:48; the
// sweep's UPDATE read every archived live box through sandboxes_live_state_idx
// instead (74.6k rows) on every 10 s cycle, 8-17 s when cold.
//
// Real Postgres, own fixtures, cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { autoDeleteMaybeDueSql, enforceAutoDelete } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];

async function archived(days: number, stoppedAgo: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archived' });
  await pg!`UPDATE sandboxes SET state = 'archived', auto_delete_days = ${days}, deleted_at = NULL,
              stopped_at = now() - ${stoppedAgo}::interval WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}
const stateOf = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state;
/** Only this file's rows are archived and live, so the probe sees exactly them. */
async function onlyMine() {
  const others = await pg!`SELECT count(*)::int n FROM sandboxes
                            WHERE state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0
                              AND NOT (id = ANY(${sbxIds}))`;
  return Number(others[0]!.n) === 0;
}
const probe = async () => ((await db.execute(autoDeleteMaybeDueSql())) as any[]).length > 0;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a due box is found and deleted; opted-out and too-young boxes do not wake the sweep', async () => {
  const optedOut = await archived(0, '30 days');
  const young = await archived(1, '2 hours');
  if (await onlyMine()) expect(await probe()).toBe(false);   // nothing could be due: the UPDATE is skipped
  await enforceAutoDelete();
  expect(await stateOf(optedOut)).toBe('archived');
  expect(await stateOf(young)).toBe('archived');

  const due = await archived(1, '3 days');
  expect(await probe()).toBe(true);
  await enforceAutoDelete();
  expect(await stateOf(due)).toBe('deleted');
  expect(await stateOf(optedOut)).toBe('archived');
  expect(await stateOf(young)).toBe('archived');
}, 60_000);

dbTest('a box due by its own longer window is still deleted (the 1-day bound only skips the impossible)', async () => {
  const due = await archived(7, '8 days');
  const notYet = await archived(7, '3 days');   // past 1 day, so the probe wakes; the UPDATE still judges it
  expect(await probe()).toBe(true);
  await enforceAutoDelete();
  expect(await stateOf(due)).toBe('deleted');
  expect(await stateOf(notYet)).toBe('archived');
}, 60_000);
