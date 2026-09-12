// The auto_delete_days sweep must be BOUNDED per host.
//
// It wasn't. It was the one lifecycle sweep in the cycle with no cap, so an org
// switching auto_delete_days off 0 made every archived row it had ever kept
// eligible in the SAME tick. Measured on prod 2026-08-25: setting it to 2 on
// kortix-dev would have tombstoned 1,171 rows at once and queued 524/329/318
// sandbox.delete commands against three hosts holding one in-flight command each.
//
// The queue does not just drain slowly, it rots. A host claims 4 per poll
// (?max=4), while the stuck-command reaper measures the window from
// COALESCE(picked_at, created_at) — created_at while a row is still pending. So a
// delete that waits past its 120 s visibility is reaped before the host ever sees
// it, and maxAttempts 2 means the tail of a 500-deep queue lands 'failed'. The
// rows are tombstoned either way, so the disk those deletes were sent to reclaim
// is never reclaimed and no longer has a live row pointing at it.
//
// Real Postgres, own fixtures, cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { enforceAutoDelete } from './reconciler';

const CAP = 16;  // 4x the host's ?max=4 poll batch

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** An archived sandbox whose auto_delete_days window has long since elapsed. */
async function expiredArchived(hostId: string | null, daysArchived = 30): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'archived' });
  await pg!`UPDATE sandboxes
               SET state = 'archived', auto_delete_days = 2,
                   stopped_at = now() - (${daysArchived} || ' days')::interval,
                   deleted_at = NULL
             WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

const deletedCount = async (ids: string[]) =>
  Number((await pg!`SELECT count(*)::int n FROM sandboxes
                     WHERE id = ANY(${ids}) AND state = 'deleted' AND deleted_at IS NOT NULL`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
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

dbTest('a backlog of expired archives is drained a few at a time, not all at once', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const ids: string[] = [];
  for (let i = 0; i < CAP + 12; i++) ids.push(await expiredArchived(host, 30 + i));

  await enforceAutoDelete();
  const first = await deletedCount(ids);
  // The whole point: CAP + 12 eligible, at most CAP tombstoned.
  expect(first).toBeLessThanOrEqual(CAP);
  expect(first).toBeGreaterThan(0);           // ...but it must still make progress

  // Exactly one delete command per tombstoned sandbox — no duplicates.
  const dupes = await pg!`SELECT sandbox_id, count(*)::int n FROM host_commands
                           WHERE op = 'sandbox.delete' AND sandbox_id = ANY(${ids})
                           GROUP BY 1 HAVING count(*) > 1`;
  expect(dupes.length).toBe(0);

  // Every tombstoned row got its purge command — a tombstone without one is the
  // orphan-jaildir leak this sweep exists to prevent.
  const queued = Number((await pg!`SELECT count(*)::int n FROM host_commands
                                    WHERE op = 'sandbox.delete' AND sandbox_id = ANY(${ids})`)[0]!.n);
  expect(queued).toBe(first);
});

dbTest('a host already saturated with in-flight deletes gets nothing new', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  // CAP deletes already outstanding for this host, for OTHER sandboxes.
  for (let i = 0; i < CAP; i++) {
    const other = await expiredArchived(host, 60);
    await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${other}`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_dbp_' + Math.random().toString(36).slice(2)}, ${host}, ${other},
                      'sandbox.delete', '{}'::jsonb, 'in_progress', now(), 2)`;
  }
  const fresh: string[] = [];
  for (let i = 0; i < 5; i++) fresh.push(await expiredArchived(host, 30));

  await enforceAutoDelete();
  expect(await deletedCount(fresh)).toBe(0);   // queue is full — wait for a slot
});

dbTest('the cap is PER host — one busy host cannot starve another', async () => {
  const a = await makeHost(pg!, { state: 'ready' }); hostIds.push(a);
  const b = await makeHost(pg!, { state: 'ready' }); hostIds.push(b);
  const idsA: string[] = [], idsB: string[] = [];
  for (let i = 0; i < CAP + 4; i++) idsA.push(await expiredArchived(a, 40 + i));
  for (let i = 0; i < CAP + 4; i++) idsB.push(await expiredArchived(b, 40 + i));

  await enforceAutoDelete();
  const na = await deletedCount(idsA), nb = await deletedCount(idsB);
  expect(na).toBeGreaterThan(0);
  expect(nb).toBeGreaterThan(0);
  expect(na).toBeLessThanOrEqual(CAP);
  expect(nb).toBeLessThanOrEqual(CAP);
});

dbTest('oldest-archived goes first, so nothing starves behind newer rows', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const oldest = await expiredArchived(host, 400);
  for (let i = 0; i < CAP + 8; i++) await expiredArchived(host, 10 + i);

  await enforceAutoDelete();
  expect(await deletedCount([oldest])).toBe(1);
});

dbTest('host-less rows are not capped — they queue no command to protect', async () => {
  const ids: string[] = [];
  for (let i = 0; i < CAP + 14; i++) ids.push(await expiredArchived(null, 30 + i));

  await enforceAutoDelete();
  // No host, no queue, no reason to slow-walk a pure DB tombstone.
  expect(await deletedCount(ids)).toBe(ids.length);
});

dbTest('auto_delete_days = 0 is still an absolute opt-out', async () => {
  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const pinned = await expiredArchived(host, 500);
  await pg!`UPDATE sandboxes SET auto_delete_days = 0 WHERE id = ${pinned}`;

  await enforceAutoDelete();
  expect(await deletedCount([pinned])).toBe(0);
});
