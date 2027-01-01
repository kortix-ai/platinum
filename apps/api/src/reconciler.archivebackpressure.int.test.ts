// The auto-archive sweep must be BOUNDED per host.
//
// It wasn't: it flipped every eligible row to 'archiving' in a single tick and
// enqueued an archive for each. The host ran 2 at a time (archiveGate, the
// 2026-07-21 archive-storm fix), so 254 enqueued at once — reproduced on prod
// 2026-07-27 — means the tail waits ~2.5 h, blows sandbox.archive's 1800 s
// visibility timeout, gets re-enqueued by the stuck-command reaper, and burns
// max_attempts until it is marked failed. Healthy boxes, no work done, and the
// fleet's archive throughput spent on retry churn.
//
// Real Postgres, own fixtures, cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { enforceAutoArchive } from './reconciler';
import { setConfig, resetConfig, K } from './config';

const CAP = 4;  // the sweep's per-host bound (reconciler.ts); archiveGate is 4 wide

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** A stopped sandbox that has been idle long past its auto_archive_days. */
async function idleStopped(hostId: string, daysIdle = 30): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  await pg!`UPDATE sandboxes
               SET state = 'stopped', auto_archive_days = 7,
                   stopped_at = now() - (${daysIdle} || ' days')::interval,
                   deleted_at = NULL
             WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

const archivingCount = async (ids: string[]) =>
  Number((await pg!`SELECT count(*)::int n FROM sandboxes
                     WHERE id = ANY(${ids}) AND state = 'archiving'`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  // This file exercises the PER-HOST archive distribution, which is orthogonal to
  // the per-org background heavy-op cap (limits.org_max_heavy_inflight, default
  // 8). These cases enqueue >8 archives for ONE org across hosts/ticks, which the
  // per-org cap would correctly defer — so disable it here to isolate per-host
  // behaviour. The real default (8) is unchanged; only this suite opts out.
  await setConfig(K.ORG_MAX_HEAVY_INFLIGHT, 1000, 'archivebackpressure.int');
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.ORG_MAX_HEAVY_INFLIGHT, 'archivebackpressure.int');
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a backlog of idle boxes is drained a few at a time, not all at once', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) ids.push(await idleStopped(host, 30 + i));

  await enforceAutoArchive();
  const first = await archivingCount(ids);
  // The whole point: 20 eligible, at most CAP moved.
  expect(first).toBeLessThanOrEqual(CAP);
  expect(first).toBeGreaterThan(0);           // ...but it must still make progress

  // With those still in flight, a second tick must not pile more on.
  await enforceAutoArchive();
  expect(await archivingCount(ids)).toBeLessThanOrEqual(CAP);

  // Exactly one archive command per moved sandbox — no duplicates.
  const cmds = await pg!`SELECT sandbox_id, count(*)::int n FROM host_commands
                          WHERE op = 'sandbox.archive' AND sandbox_id = ANY(${ids})
                          GROUP BY 1 HAVING count(*) > 1`;
  expect(cmds.length).toBe(0);
});

dbTest('the cap is PER host — one busy host cannot starve another', async () => {
  const a = await makeHost(pg!, { state: 'ready' }); hostIds.push(a);
  const b = await makeHost(pg!, { state: 'ready' }); hostIds.push(b);
  const idsA: string[] = [], idsB: string[] = [];
  for (let i = 0; i < 8; i++) idsA.push(await idleStopped(a, 40 + i));
  for (let i = 0; i < 8; i++) idsB.push(await idleStopped(b, 40 + i));

  await enforceAutoArchive();
  const na = await archivingCount(idsA), nb = await archivingCount(idsB);
  expect(na).toBeGreaterThan(0);
  expect(nb).toBeGreaterThan(0);
  expect(na).toBeLessThanOrEqual(CAP);
  expect(nb).toBeLessThanOrEqual(CAP);
});

dbTest('a host already saturated with in-flight archives gets nothing new', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  // CAP archives already queued for this host, for OTHER sandboxes.
  for (let i = 0; i < CAP; i++) {
    const other = await idleStopped(host, 60);
    await pg!`UPDATE sandboxes SET state = 'archiving' WHERE id = ${other}`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_bp_' + Math.random().toString(36).slice(2)}, ${host}, ${other},
                      'sandbox.archive', '{}'::jsonb, 'in_progress', now(), 3)`;
  }
  const fresh: string[] = [];
  for (let i = 0; i < 5; i++) fresh.push(await idleStopped(host, 30));

  await enforceAutoArchive();
  expect(await archivingCount(fresh)).toBe(0);   // gate is full — wait for a slot
});

dbTest('oldest-idle goes first, so nothing starves behind newer boxes', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const oldest = await idleStopped(host, 400);
  const newer: string[] = [];
  for (let i = 0; i < 10; i++) newer.push(await idleStopped(host, 10 + i));

  await enforceAutoArchive();
  expect(await archivingCount([oldest])).toBe(1);
});
