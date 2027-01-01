// A second port of an app over the real routes and a real Postgres (apps/testRig.ts says what stands in for a host and
// a guest). Which VM a visit goes to: sandboxProxy.appports.test.ts.
// Run: bun test src/apps/ports.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const edit = async (id: string, body: unknown) => rig.ended((await rig.call('PATCH', `/${id}`, body)).body.deployment.id);
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
/** The port a visit to `label` arrived at in the VM, and the name the app was told is its own; else the status. */
async function reached(label: string): Promise<[string, string] | number> {
  const r = await rig.visit(label), last = rig.seen.at(-1);
  return r.status === 200 ? [last!.received.host!.split('-')[0]!, last!.forwardedHost!] : r.status;
}

dbTest('setting it builds nothing and answers with the release, a rollback brings back the one of that release, and cleared it answers no more', async () => {
  const a = await rig.create('web:ports', 'one'), first = await rig.ended(a.d), admin = `${a.slug}--admin`, at = (port: string) => [port, `${admin}.apps.sbx.test`] as [string, string];
  expect(await reached(admin)).toBe(404);
  const second = await edit(a.id, { ports: { admin: 9000 } });
  expect([second.status, second.template_id, second.config.ports]).toEqual(['live', first.template_id, { admin: 9000 }]);
  expect([await reached(admin), await reached(a.slug)]).toEqual([at('9000'), ['8080', `${a.slug}.apps.sbx.test`]]);
  expect((await rig.call('PATCH', `/${a.id}`, { ports: { admin: 9000 } })).body.redeploy_queued).toBe(false);

  await edit(a.id, { ports: { admin: 9001 } });
  expect(await reached(admin)).toEqual(at('9001'));
  await rig.until('what was replaced to be deleted', async () => (await rig.vms()).length === 1);
  for (const [to, there, kept] of [[second, at('9000'), { admin: 9000 }], [first, 404, {}]] as const) {
    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq })).body.deployment.id);
    expect([back.status, await reached(admin), (await rig.call('GET', `/${a.id}`)).body.ports]).toEqual(['live', there as any, kept as any]);
  }
  await edit(a.id, { ports: { admin: 9000 } });
  expect(await reached(admin)).toEqual(at('9000'));
  await edit(a.id, { ports: null });
  expect([await reached(admin), (await reached(a.slug) as [string, string])[0]]).toEqual([404, '8080']);
  await remove(a.id);
});

dbTest('it asks its visitors for what the app asks for, and forgets them with it', async () => {
  const a = await rig.create('web:ports-token', 'token', { ports: { admin: 9000 }, access_mode: 'token', access_secret: 'let-me-in-please' });
  await rig.ended(a.d);
  const ask = async (headers: Record<string, string> = {}) => (await rig.request(`${a.slug}--admin`, '/', { headers })).status;
  expect([await ask(), await ask({ authorization: 'Bearer let-me-in-please' })]).toEqual([401, 200]);
  await rig.call('PATCH', `/${a.id}`, { access_mode: 'password', access_secret: 'another-long-one' });
  expect([await ask(), await ask({ authorization: 'Bearer let-me-in-please' })]).toEqual([401, 401]);
  await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' });
  expect(await ask()).toBe(200);
  await remove(a.id);
  expect(await ask()).toBe(404);
});
