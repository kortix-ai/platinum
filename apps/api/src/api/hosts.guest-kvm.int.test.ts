// flags.guest_kvm reaches every host on its heartbeat answer (host-agent guest_kvm.go).
// Real route + migrated Postgres; no live host.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeHost } from '../test/factories';
import { hostsRoute } from './hosts';
import { K, __setConfigValueForTest } from '../config';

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
  return await res.json() as { guestKvm?: unknown };
};
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); host = await makeHost(pg);
});
afterAll(async () => {
  __setConfigValueForTest(K.GUEST_KVM, undefined);
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});
describe('flags.guest_kvm on the heartbeat', () => {
  dbTest('off by default, then exactly the stored value', async () => {
    __setConfigValueForTest(K.GUEST_KVM, undefined);
    expect((await beat()).guestKvm).toBe(false);
    for (const on of [true, false]) {
      __setConfigValueForTest(K.GUEST_KVM, on);
      expect((await beat()).guestKvm).toBe(on);
    }
  });
});
