// An app's size, from the request to the VM, over the real routes and a real
// Postgres (apps/testRig.ts says what stands in for a host).
// Run: bun test src/apps/size.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const { K, resetConfig, setConfig } = await import('../config');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) { await resetConfig(K.MIN_RAM_MB, 'size-test'); await rig.down(); } await pg.end(); });

const done = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
const sizeOf = async (d: any) => (await pg`SELECT cpu, ram_mb, disk_gb FROM sandboxes WHERE id = ${d.sandbox_id}`)[0];
const releases = async (app: string) => (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${app}`)[0]!.n;

dbTest('an app of the smallest size goes live in a VM of that size; one that names none gets the usual', async () => {
  const [small, usual] = await Promise.all([
    rig.create('web:1', 'small', { cpu: 1, ram_mb: 256, disk_gb: 1 }), rig.create('web:1', 'usual')]);
  const [s, u] = [await rig.ended(small.d), await rig.ended(usual.d)];
  expect([s.status, s.error]).toEqual(['live', null]);
  expect(await sizeOf(s)).toEqual({ cpu: 1, ram_mb: 256, disk_gb: 1 });
  expect(u.status).toBe('live');
  expect(await sizeOf(u)).toEqual({ cpu: 1, ram_mb: 512, disk_gb: 2 });
  await Promise.all([done(small.id), done(usual.id)]);
});

dbTest('too small a size is refused on create and on edit, before anything is queued', async () => {
  const a = await rig.create('web:1', 'one');
  expect((await rig.ended(a.d)).status).toBe('live');
  const before = [await releases(a.id), (await rig.templates()).length];
  for (const [field, n, least, says] of [
    ['ram_mb', 128, 256, 'ram_mb is 128, but an app needs at least 256 MB of memory'],
    ['cpu', 0, 1, 'cpu is 0, but an app needs at least 1 vCPU of CPU'],
    ['disk_gb', 0, 1, 'disk_gb is 0, but an app needs at least 1 GB of disk'],
  ] as const) {
    const refusal = { error: says, code: 'spec_below_minimum', field, requested: n, minimum: least };
    const slug = rig.slug();
    const made = await rig.call('POST', '/', { slug, port: 80, source: { kind: 'image', image: 'web:1' }, [field]: n });
    expect([made.status, made.body]).toEqual([400, refusal]);
    expect(await pg`SELECT 1 FROM apps WHERE slug = ${slug}`).toHaveLength(0);
    const edited = await rig.call('PATCH', `/${a.id}`, { [field]: n });
    expect([edited.status, edited.body]).toEqual([400, refusal]);
  }
  expect([await releases(a.id), (await rig.templates()).length]).toEqual(before);
  await done(a.id);
});

dbTest('an app made smaller does not run on a template that takes only bigger VMs; one that fits it is used again', async () => {
  const a = await rig.create('web:1', 'one');
  const first = await rig.ended(a.d);
  // As every template built before this was: 512 MB and 2 GB at least.
  await pg`UPDATE templates SET default_ram_mb = 512, default_disk_gb = 2 WHERE id = ${first.template_id}`;
  const edit = async (body: any) => {
    const r = await rig.call('PATCH', `/${a.id}`, body);
    expect(r.status).toBe(200);
    return rig.ended(r.body.deployment.id);
  };
  const same = await edit({ ram_mb: 1024 });
  expect([same.status, same.template_id]).toEqual(['live', first.template_id]);
  const smaller = await edit({ ram_mb: 256 });
  expect([smaller.status, smaller.error]).toEqual(['live', null]);
  expect(smaller.template_id).not.toBe(first.template_id);
  expect((await sizeOf(smaller))!.ram_mb).toBe(256);
  const again = await edit({ disk_gb: 1 });
  expect([again.status, again.template_id]).toEqual(['live', smaller.template_id]);
  await done(a.id);
});

dbTest('a release too small by the time it runs says which setting to change, and builds nothing', async () => {
  const a = await rig.create('web:1', 'one', { ram_mb: 256 });
  const live = await rig.ended(a.d);
  expect(live.status).toBe('live');
  const templates = (await rig.templates()).length;
  await setConfig(K.MIN_RAM_MB, 512, 'size-test');
  const hint = "Set the app's memory (ram_mb) to at least 512 MB, then deploy again.";
  const built = await rig.ended(await rig.deploy(a.id, 'web:2'));
  expect([built.status, built.error]).toEqual(['failed', { code: 'build_failed', step: 'build', message: 'ram_mb is 256, but an app needs at least 512 MB of memory', hint }]);
  expect(await rig.templates()).toHaveLength(templates);
  // One with nothing to build is refused by the sandbox API, and says the same.
  const env = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'two' } } });
  const boot = await rig.ended(env.body.deployment.id);
  expect([boot.status, boot.error.code, boot.error.hint]).toEqual(['failed', 'boot_failed', hint]);
  expect((await rig.app(a.id)).current_sandbox_id).toBe(live.sandbox_id);
  await resetConfig(K.MIN_RAM_MB, 'size-test');
  await done(a.id);
});
