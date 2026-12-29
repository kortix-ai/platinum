// A second port of an app over the real routes and a real Postgres (apps/testRig.ts says what stands in for a host and
// a guest). The API takes none yet, so the tests write it. Which VM a visit goes to: sandboxProxy.appports.test.ts.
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

const wants = (id: string, ports: Record<string, number> | null) => pg`UPDATE apps SET ports = ${ports && pg.json(ports)} WHERE id = ${id}`;
const edit = async (id: string, body: unknown) => rig.ended((await rig.call('PATCH', `/${id}`, body)).body.deployment.id);
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
/** The port a visit to `label` arrived at in the VM, and the name the app was told is its own; else the status. */
async function reached(label: string): Promise<[string, string] | number> {
  const r = await rig.visit(label), last = rig.seen.at(-1);
  return r.status === 200 ? [last!.received.host!.split('-')[0]!, last!.forwardedHost!] : r.status;
}

dbTest('it goes with its release: edited it changes nothing yet, deployed it builds nothing, and a rollback brings back the one of that release', async () => {
  const a = await rig.create('web:ports', 'one'), first = await rig.ended(a.d), admin = `${a.slug}--admin`, at = (port: string) => [port, `${admin}.apps.sbx.test`] as [string, string];
  await wants(a.id, { admin: 9000 });
  expect(await reached(admin)).toBe(404);
  const second = await edit(a.id, { health_path: '/two' });
  expect([second.status, second.template_id, second.config.ports]).toEqual(['live', first.template_id, { admin: 9000 }]);
  expect([await reached(admin), await reached(a.slug)]).toEqual([at('9000'), ['8080', `${a.slug}.apps.sbx.test`]]);

  await wants(a.id, { admin: 9001 });
  await edit(a.id, { health_path: '/three' });
  expect(await reached(admin)).toEqual(at('9001'));
  await rig.until('what was replaced to be deleted', async () => (await rig.vms()).length === 1);
  for (const [to, there, kept] of [[second, at('9000'), { admin: 9000 }], [first, 404, null]] as const) {
    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq })).body.deployment.id);
    expect([back.status, await reached(admin), (await rig.app(a.id)).ports]).toEqual(['live', there as any, kept as any]);
  }
  await remove(a.id);
  expect(await reached(admin)).toBe(404);
});

dbTest('it asks its visitors for what the app asks for', async () => {
  const a = await rig.create('web:ports-token', 'token', { access_mode: 'token', access_secret: 'let-me-in-please' });
  await rig.ended(a.d);
  await wants(a.id, { admin: 9000 });
  await edit(a.id, { health_path: '/two' });
  const ask = async (headers: Record<string, string>) => (await rig.request(`${a.slug}--admin`, '/', { headers })).status;
  expect([await ask({}), await ask({ authorization: 'Bearer let-me-in-please' })]).toEqual([401, 200]);
  await remove(a.id);
});

dbTest('the API refuses ports until every control plane answers on them, does not show them, and gives no new app a "--"', async () => {
  const a = await rig.create('web:ports-api', 'api');
  await rig.ended(a.d);
  const says = async (r: Promise<{ status: number; body: any }>) => { const { status, body } = await r; return [status, JSON.stringify(body)] as const; };
  for (const r of [
    rig.call('POST', '/', { slug: rig.slug(), port: 8080, ports: { admin: 9000 } }), rig.call('PATCH', `/${a.id}`, { ports: { admin: 9000 } }), rig.call('POST', `/${a.id}/deploy`, { ports: { admin: 9000 } }),
  ]) {
    const [status, body] = await says(r);
    expect(status).toBe(400);
    expect(body).toContain('not available yet; the app answers on its main port');
  }
  const [status, body] = await says(rig.call('POST', '/', { slug: `${rig.slug()}--admin`, port: 8080 }));
  expect(status).toBe(400);
  expect(body).toContain('kept for the other ports of an app');
  await wants(a.id, { admin: 9000 });
  expect((await rig.call('GET', `/${a.id}`)).body).not.toHaveProperty('ports');

  // One that has such a slug from before is edited, deployed and visited as ever.
  const old = `${a.slug}--old`;
  await pg`UPDATE apps SET slug = ${old} WHERE id = ${a.id}`;
  expect((await edit(a.id, { health_path: '/two' })).status).toBe('live');
  expect(await reached(old)).toEqual(['8080', `${old}.apps.sbx.test`]);
  await remove(a.id);
});
