// flags.snapshot_warm_capture reaches every host on its heartbeat answer (host-agent snapshot_warm.go), and so does
// snapshotWarmCaptureAny: the flag, or any org's snapshotWarmCapture override on (the host claims its builder address).
// Real route + migrated Postgres; no live host.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeHost } from '../test/factories';
import { hostsRoute } from './hosts';
import { K, REGISTRY, __setConfigValueForTest } from '../config';

let pg: ReturnType<typeof intPg>;
let host = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', role: 'host', hostId: host, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);
const beat = async () => {
  const res = await app.request(`/${host}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as { snapshotWarmCapture?: unknown; snapshotWarmCaptureAny?: unknown };
};
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); host = await makeHost(pg);
});
afterAll(async () => {
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});
describe('flags.snapshot_warm_capture on the heartbeat', () => {
  dbTest('off by default, then exactly the stored value', async () => {
    expect(REGISTRY[K.SNAPSHOT_WARM_CAPTURE]?.default).toBe(false);
    __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
    expect((await beat()).snapshotWarmCapture).toBe(false);
    for (const on of [true, false]) {
      __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, on);
      expect((await beat()).snapshotWarmCapture).toBe(on);
    }
  });
  dbTest('snapshotWarmCaptureAny: the flag or one org\'s override on; the flag field stays the flag alone', async () => {
    const seen: Record<string, unknown> = {};
    for (const [label, flag, overrides] of [
      ['default', undefined, undefined],
      ['one org on, flag off', false, { org_a: { snapshotWarmCapture: true } }],
      ['one org off, flag off', false, { org_a: { snapshotWarmCapture: false } }],
      ['flag on, one org off', true, { org_a: { snapshotWarmCapture: false } }],
    ] as const) {
      __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, flag);
      __setConfigValueForTest(K.ORG_OVERRIDES, overrides);
      const b = await beat();
      seen[label] = [b.snapshotWarmCapture, b.snapshotWarmCaptureAny];
    }
    expect(seen).toEqual({
      default: [false, false],
      'one org on, flag off': [false, true],
      'one org off, flag off': [false, false],
      'flag on, one org off': [true, true],
    });
  });
});
