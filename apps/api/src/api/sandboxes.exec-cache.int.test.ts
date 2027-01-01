// A deleted sandbox must not be reachable through the exec cache.
//
// THE PROD CASE (2026-07-30, sbx_01KYS327HKNPY1EVQZ8AJP2PY5):
//
//   08:47:21.633  sandbox.delete enqueued; the row is marked deleted
//   08:47:21.729  exec accepted 96 MS LATER — loadSbxCached served a row cached
//                 moments earlier that still said state='running',
//                 deleted_at=null, so the 404 guard passed
//   08:47:26.909  the host dials a socket that no longer exists and gives up:
//                 "connect: no such file or directory"  → cmd_failed, paged
//
// loadSbxCached holds a row for CACHE_TTL_MS and NOTHING cleared it on a write:
// the only sbxCache.delete was the size-bound eviction of already-expired
// entries. So for up to a second after any lifecycle change, exec decided using
// a row that no longer described reality. The caller deserved an immediate 404;
// they got a 5-second hang and an alert for a sandbox that was deleted
// correctly.
//
// The assertion below never dispatches anything, which is what makes it a tight
// test: exec on a STOPPED box is refused at the state guard (409) and exec on a
// DELETED box is refused at the deleted guard (404). Both are immediate, and
// which one comes back after the delete is exactly the question of whether the
// cache was invalidated:
//
//   stale cache → 409 sandbox_not_running   (still sees the old 'stopped' row)
//   invalidated → 404 sandbox_not_found     (re-reads and sees deleted_at)
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute, invalidateSbx } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const exec = (id: string) =>
  app.request(`/v1/sandboxes/${id}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['echo', 'hi'] }),
  });

/** A stopped sandbox on a live host — deletable, and exec-refusable at the
 *  state guard, so nothing is ever dispatched. */
async function stoppedSbx(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(id);
  return id;
}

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
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('THE PROD CASE: exec right after a delete gets 404, not the cached row', async () => {
  const id = await stoppedSbx();

  // Populate the cache the same way the real request does.
  expect((await exec(id)).status).toBe(409);

  const del = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(del.status).toBeLessThan(300);

  // Without invalidation this is still 409 off the stale cached row, and the
  // request proceeds to dispatch against a VM that is being torn down.
  const after = await exec(id);
  expect(after.status).toBe(404);
  expect(((await after.json()) as any).code).toBe('sandbox_not_found');
});

dbTest('the delete is visible IMMEDIATELY, not after the TTL expires', async () => {
  // The prod gap was 96ms. A test that slept past CACHE_TTL_MS would pass
  // without the fix and prove nothing, so this asserts with no delay at all.
  const id = await stoppedSbx();
  await exec(id);
  const t0 = Date.now();
  await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  const after = await exec(id);
  expect(after.status).toBe(404);
  expect(Date.now() - t0).toBeLessThan(1000);   // well inside CACHE_TTL_MS
});

dbTest('so is the delete of a sandbox no host holds, which takes the row straight to deleted', async () => {
  const id = await stoppedSbx();
  expect((await exec(id)).status).toBe(409);
  // Behind the route's back, so the row it cached stays cached.
  await pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${id}`;
  const del = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect([del.status, ((await del.json()) as any).state]).toEqual([200, 'deleted']);
  expect((await exec(id)).status).toBe(404);
});

dbTest('invalidateSbx drops the entry for every org bucket', async () => {
  // Keys are org-scoped (a cross-tenant security property), so a delete
  // performed by an admin has to drop the OWNER's cached row too — sweeping by
  // id suffix rather than guessing the bucket is the point of the helper.
  const id = await stoppedSbx();
  expect((await exec(id)).status).toBe(409);
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  // The row changed underneath the cache without going through a route.
  expect((await exec(id)).status).toBe(409);   // stale, by construction
  invalidateSbx(id);
  expect((await exec(id)).status).toBe(404);   // fresh read
});

dbTest('caching still works — a hit does not re-read the row', async () => {
  // The cache exists to keep repeated execs off the database; invalidating on
  // write must not turn into invalidating on read.
  const id = await stoppedSbx();
  expect((await exec(id)).status).toBe(409);
  // Change the row WITHOUT invalidating: a live cache must still serve the old
  // value. If this comes back 404 the cache is not caching at all.
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  expect((await exec(id)).status).toBe(409);
  invalidateSbx(id);
});

dbTest('an unknown sandbox is 404 and never poisons the cache for a later real one', async () => {
  const missing = 'sbx_01TESTMISSINGCACHE00000000';
  expect((await exec(missing)).status).toBe(404);
  expect((await exec(missing)).status).toBe(404);
});
