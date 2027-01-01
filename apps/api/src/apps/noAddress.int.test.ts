// An app without an address (access `none`), over the real /v1/apps routes, proxy and Postgres (apps/testRig.ts says
// what stands in for a host). Run: bun test src/apps/noAddress.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig, openAppSocket, serveAppSockets } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING, monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const live = async (extra = {}) => { const a = await rig.create('web:1', 'x', extra), d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return { ...a, vm: d.sandbox_id as string }; };
const view = async (id: string) => (await rig.call('GET', `/${id}`)).body;
const vm = async (id: string) => (await pg`SELECT state, auto_stop_minutes FROM sandboxes WHERE id = ${id}`)[0]!;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };

dbTest('it goes live, its health path is still asked, and its name and domains lead nowhere', async () => {
  const a = await live({ access_mode: 'none' });
  expect(await view(a.id)).toMatchObject({ access_mode: 'none', url: '', state: 'running', has_access_secret: false });
  const nobody = await rig.visit(rig.slug()), seen = rig.seen.length;
  expect(await rig.visit(a.slug)).toEqual({ status: nobody.status, body: nobody.body });
  expect([nobody.status, rig.seen.length]).toEqual([404, seen]);

  expect(await rig.call('POST', `/${a.id}/domains`, { hostname: 'queue.example.com' })).toMatchObject({ status: 409, body: { code: 'app_has_no_address' } });
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status) VALUES (${`dom_${a.slug}`}, ${a.id}, ${rig.org}, ${`${a.slug}.example.com`}, 'x', 'active')`;
  const { sql } = await import('../db/client'), { ORG_BY_HOSTNAME, ROUTES_BY_HOSTNAME } = await import('./routeSql');
  const asked = async () => [(await sql(ROUTES_BY_HOSTNAME, `${a.slug}.example.com`)).length, (await sql(ORG_BY_HOSTNAME, `${a.slug}.example.com`)).length];
  expect(await asked()).toEqual([0, 0]);
  // Given an address again it answers on both, with nothing deployed.
  expect((await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' })).body).toMatchObject({ redeploy_queued: false, url: expect.stringContaining(a.slug) });
  expect([(await rig.visit(a.slug)).status, await asked()]).toEqual([200, [1, 1]]);
  await remove(a.id);
});

dbTest('taking the address away applies at once: to the next visitor, and to a socket that is open', async () => {
  const a = await live({ access_mode: 'token', access_secret: 'made-up-token' }), srv = await serveAppSockets();
  try {
    const s = await openAppSocket(srv.port!, a.slug, { authorization: 'Bearer made-up-token' });
    await s.echo('hello');
    expect((await rig.call('PATCH', `/${a.id}`, { access_mode: 'none' })).body).toMatchObject({ redeploy_queued: false, url: '', has_access_secret: false });
    await rig.until('the socket to close', async () => s.closed);
    expect((await rig.request(a.slug, '/', { headers: { authorization: 'Bearer made-up-token' } })).status).toBe(404);
  } finally { await srv.stop(true); }
  expect(await rig.call('PATCH', `/${a.id}`, { access_secret: 'made-up-token' })).toMatchObject({ status: 400, body: { code: 'access_secret_unused' } });
  await remove(a.id);
});

dbTest('it never sleeps, and one that sleeps as its address goes is woken', async () => {
  const { enforceIdleStop } = await import('../reconciler');
  const idle = (id: string) => pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${id}`;
  const a = await live({ access_mode: 'none', sleep_after_minutes: 5 }), b = await live({ sleep_after_minutes: 5 });
  await monitorPass();
  expect([(await vm(a.vm)).auto_stop_minutes ?? 0, (await vm(b.vm)).auto_stop_minutes]).toEqual([0, 5]);
  await idle(a.vm); await idle(b.vm);
  await enforceIdleStop();
  await rig.until('the other to sleep', async () => (await vm(b.vm)).state === 'stopped');
  expect((await vm(a.vm)).state).toBe('running');

  expect((await rig.call('PATCH', `/${b.id}`, { access_mode: 'none' })).status).toBe(200);
  await rig.until('it to run', async () => (await vm(b.vm)).state === 'running');
  await monitorPass();
  expect([(await view(b.id)).state, (await vm(b.vm)).auto_stop_minutes ?? 0]).toEqual(['running', 0]);
  await remove(a.id); await remove(b.id);
});

dbTest('the VM a deploy replaces is deleted at once: no visitor has a request under way', async () => {
  TUNING.drainMs = 20_000;
  try {
    const a = await live({ access_mode: 'none' });
    expect((await rig.ended(await rig.deploy(a.id, 'web:2'))).status).toBe('live');
    await rig.until('the old VM to go', async () => !(await rig.vms()).some((v) => v.id === a.vm), 5_000);
    await remove(a.id);
  } finally { TUNING.drainMs = 0; }
});

dbTest('an app with previews keeps its address', async () => {
  const a = await live();
  const previews = { on_since: new Date().toISOString(), on_by: null, repo: { repositoryId: 1, installationId: 1 }, address: '', connection_id: '', runtime_env: {}, build_env: {} };
  await pg`UPDATE apps SET previews = ${pg.json(previews)} WHERE id = ${a.id}`;
  expect(await rig.call('PATCH', `/${a.id}`, { access_mode: 'none' })).toMatchObject({ status: 400, body: { code: 'previews_need_address' } });
  expect((await rig.app(a.id)).access_mode).toBe('public');
  await pg`UPDATE apps SET previews = NULL WHERE id = ${a.id}`;
  await remove(a.id);
});
