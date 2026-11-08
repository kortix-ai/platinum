// POST /v1/admin/hosts/:id/uncordon is the sanctioned way out of a host_reset
// cordon: it clears the cordon keys AND acknowledges the phantom_reaped burst
// the reconciler derives the cordon from, so the next cycle does not put it
// back (prod 2026-09-16: cleared by hand twice, re-derived twice).
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';

const { clusterRoute } = await import('./api/cluster');

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', userId: 'usr_test_operator', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/v1/admin', clusterRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"cordoned":"true","cordonReason":"host_reset","cordonedAt":"x","autoDrainedAt":"y","probationBlocked":"z","probationBlockedAt":"w","edgeOk":"true"}'::jsonb WHERE id = ${hostId}`;
  for (let i = 0; i < 4; i++) {
    await pg`INSERT INTO host_events (id, ts, host_id, sandbox_id, kind, severity, message, context)
             VALUES (${'evt_test_' + hostId + '_' + i}, now(), ${hostId}, ${'sbx_test_' + i}, 'phantom_reaped', 'error', 'test burst', '{}'::jsonb)`;
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

dbTest('uncordon clears every cordon key, keeps unrelated metadata, and acknowledges the reset burst', async () => {
  const res = await app.request(`/v1/admin/hosts/${hostId}/uncordon`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'VMs were alive — one heartbeat list omission' }),
  });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.previous_reason).toBe('host_reset');
  expect(body.acknowledged_reset_events).toBe(4);
  const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(h.metadata.cordoned).toBeUndefined();
  expect(h.metadata.cordonReason).toBeUndefined();
  expect(h.metadata.autoDrainedAt).toBeUndefined();
  // A probation block names a cordon that no longer exists once lifted.
  expect(h.metadata.probationBlocked).toBeUndefined();
  expect(h.metadata.probationBlockedAt).toBeUndefined();
  expect(h.metadata.edgeOk).toBe('true');
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_events WHERE host_id = ${hostId} AND kind = 'phantom_reaped' AND (context->>'acknowledged')::boolean = true`;
  expect(n).toBe(4);
  // The reconciler's burst query skips acknowledged events: nothing left to derive from.
  const [{ bursts }] = await pg!`SELECT count(*)::int AS bursts FROM (
      SELECT date_trunc('minute', ts) FROM host_events
       WHERE host_id = ${hostId} AND kind = 'phantom_reaped' AND ts > now() - interval '30 days'
         AND COALESCE((context->>'acknowledged')::boolean, false) = false
       GROUP BY 1 HAVING count(*) >= 4) b`;
  expect(bursts).toBe(0);
  // A second call is a no-op that still answers 200.
  const again = await app.request(`/v1/admin/hosts/${hostId}/uncordon`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'again' }),
  });
  expect(again.status).toBe(200);
  expect(((await again.json()) as any).acknowledged_reset_events).toBe(0);
});

dbTest('a reason is required', async () => {
  const res = await app.request(`/v1/admin/hosts/${hostId}/uncordon`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(400);
});
