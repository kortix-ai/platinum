// A HOST CREDENTIAL ACTS ONLY AS ITS OWN HOST.
//
// Every host route (/register aside) runs hostSelfGuard: the credential's bound
// host id must equal the id in the path. Two test files exercised the auth
// layer's BINDING and both stayed green with the guard deleted (measured
// 2026-09-05) — so the route-level rule had no claim. These go through the real
// router with a fake host auth and need no database: a mismatch is refused
// before any query, and a match is proven by reaching body validation.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { hostsRoute } from './hosts';

function appAs(hostId: string) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
  app.route('/h', hostsRoute);
  app.onError((_err, c) => c.json({ error: 'invalid body' }, 400));
  return app;
}
const post = (app: Hono<any>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a host credential posting state for ANOTHER host id is refused with 403 before anything is read or written', async () => {
  const res = await post(appAs('host_A'), '/h/host_B/state', { state: 'quarantined' });
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'host credential not authorized for this host id' });
});

test('the same rule guards heartbeat, vsock-cert and capability routes — not just state', async () => {
  const app = appAs('host_A');
  for (const path of ['/h/host_B/heartbeat', '/h/host_B/vsock-cert', '/h/host_B/state']) {
    const res = await post(app, path, {});
    expect({ path, status: res.status }).toEqual({ path, status: 403 });
  }
});

test("a host credential acting as ITSELF passes the guard — the request goes on to body validation (400 for garbage), not 403", async () => {
  const res = await post(appAs('host_A'), '/h/host_A/heartbeat', { ownedSandboxes: 'not-an-array' });
  expect(res.status).toBe(400);
});
