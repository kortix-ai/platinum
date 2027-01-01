// An operator PATCH cannot re-enable a cache node that was disabled under it.
//
// PATCH /v1/admin/cache-nodes/:id read the row, refused if it was 'disabled',
// then wrote with WHERE id only. A disable (credential revocation) committing
// between the read and the write was overwritten by state='ready': a node whose
// keys were just revoked went back into topology. The refusal now travels in
// the UPDATE's WHERE.
//
// The interleaving is forced, not hoped for: a transaction disables the node
// and holds the row lock, the PATCH reads the committed 'ready' and then blocks
// on that lock, and the disable commits. Postgres re-checks the PATCH's WHERE
// against the committed row, so only a guarded UPDATE can refuse.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { cacheNodesAdminRoute } from './cacheNodes';
import { DB_READY, dbTest, intPg } from '../test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const NODE = `cn_patchrace_${process.pid}_${Date.now().toString(36)}`;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: null, userId: 'patchrace', role: 'admin' }); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/v1/admin', cacheNodesAdminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  await pg`INSERT INTO cache_nodes (id, label, region, endpoint, state, capacity_bytes)
           VALUES (${NODE}, 'patchrace', 'test-dc', ${`https://${NODE}.invalid`}, 'draining', 1000000000)`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM cache_nodes WHERE id = ${NODE}`;
  await pg.end();
});

dbTest('a disable that commits mid-PATCH is not overwritten by state=ready', async () => {
  const locker = await pg!.reserve();
  try {
    await locker`BEGIN`;
    await locker`UPDATE cache_nodes SET state = 'disabled' WHERE id = ${NODE}`;

    const patch = app.request(`/v1/admin/cache-nodes/${NODE}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'ready' }),
    });
    // Wait until the PATCH's UPDATE is queued behind our row lock: its read
    // (of the committed 'draining') is then behind it.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [w] = await pg!`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND query ILIKE 'update "cache_nodes"%'`;
      if (w!.n > 0) break;
      if (Date.now() > deadline) throw new Error('PATCH never blocked on the disable lock');
      await Bun.sleep(20);
    }
    await locker`COMMIT`;

    const res = await patch;
    expect(res.status).toBe(409);
    const [r] = await pg!`SELECT state FROM cache_nodes WHERE id = ${NODE}`;
    expect(r!.state).toBe('disabled');
  } finally {
    await locker`ROLLBACK`.catch(() => {});
    locker.release();
  }
});

dbTest('a PATCH on a live node still applies', async () => {
  await pg!`UPDATE cache_nodes SET state = 'draining' WHERE id = ${NODE}`;
  const res = await app.request(`/v1/admin/cache-nodes/${NODE}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'ready', weight: 7 }),
  });
  expect(res.status).toBe(200);
  const [r] = await pg!`SELECT state, weight FROM cache_nodes WHERE id = ${NODE}`;
  expect(r).toEqual({ state: 'ready', weight: 7 });
});
