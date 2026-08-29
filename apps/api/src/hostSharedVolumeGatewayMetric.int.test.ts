// Host-local RW gateway telemetry is deliberately aggregate and ephemeral.
// Exercise the real heartbeat route so an older/rolled-back agent cannot leave
// stale counters or byte gauges looking current in hosts.metadata.
//
// Run: DATABASE_URL=... bun test src/hostSharedVolumeGatewayMetric.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let host = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: host, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

const metrics = {
  requests: 17,
  readRequests: 9,
  writeRequests: 8,
  errors: 2,
  rejectedWrites: 1,
  latencyMicros: 123456,
  activeUploads: 1,
  spoolBytes: 4096,
  cacheBytes: 8192,
};

async function beat(sharedVolumeGatewayMetrics?: unknown, agentVersion?: string): Promise<Response> {
  return app.request(`/h/${host}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ownedSandboxes: [],
      agentVersion,
      sharedVolumeWriteGatewayV: sharedVolumeGatewayMetrics === undefined ? undefined : 1,
      sharedVolumeGatewayMetrics,
    }),
  });
}

dbTest('heartbeat persists the exact in-place agent candidate and omission does not invent drift', async () => {
  expect((await beat(undefined, 'git:0123456789ab')).status).toBe(200);
  let [row] = await pg!`SELECT agent_version FROM hosts WHERE id = ${host}`;
  expect(row.agent_version).toBe('git:0123456789ab');
  expect((await beat()).status).toBe(200);
  [row] = await pg!`SELECT agent_version FROM hosts WHERE id = ${host}`;
  expect(row.agent_version).toBe('git:0123456789ab');
  expect((await beat(undefined, 'x'.repeat(129))).status).toBe(400);
});

async function metadata(): Promise<any> {
  const [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${host}`;
  return row?.metadata ?? {};
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  host = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${host}`.catch(() => {});
  await pg.end();
});

dbTest('persists bounded aggregate gateway metrics without sensitive fields', async () => {
  expect((await beat({ ...metrics, endpoint: 'https://provider.invalid', secretKey: 'never-store' })).status).toBe(200);
  const md = await metadata();
  expect(md.sharedVolumeGatewayMetrics).toEqual(metrics);
  expect(md.sharedVolumeGatewayMetrics.endpoint).toBeUndefined();
  expect(md.sharedVolumeGatewayMetricsAt).toBeString();
});

dbTest('heartbeat absence clears gateway metrics and timestamp on rollback', async () => {
  expect((await beat()).status).toBe(200);
  const md = await metadata();
  expect(md.sharedVolumeGatewayMetrics).toBeUndefined();
  expect(md.sharedVolumeGatewayMetricsAt).toBeUndefined();
});

dbTest('invalid or unbounded gateway metrics reject the complete heartbeat', async () => {
  expect((await beat(metrics)).status).toBe(200);
  for (const invalid of [
    { ...metrics, errors: -1 },
    { ...metrics, cacheBytes: Number.MAX_SAFE_INTEGER + 1 },
    { ...metrics, latencyMicros: 1.5 },
    { ...metrics, activeUploads: -1 },
  ]) {
    expect((await beat(invalid)).status).not.toBe(200);
    expect((await metadata()).sharedVolumeGatewayMetrics).toEqual(metrics);
  }
});
