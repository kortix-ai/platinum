// start_cmd in the API: what is accepted, and what setting, clearing and rolling
// it back deploy (apps/startCmd.int.test.ts has what a VM is started with).
// Run: bun test src/api/apps.startcmd.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { ptAppCmd } from '../apps/startCmd';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('../apps/worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const step = (d: any, name: string) => d.steps.find((s: any) => s.name === name).status;
const cmdOf = async (id: string) => (await rig.call('GET', `/${id}`)).body.start_cmd;
const startedWith = async (vm: string) => (await pg`SELECT env_vars->>'PT_APP_CMD' AS cmd FROM sandboxes WHERE id = ${vm}`)[0]!.cmd;

dbTest('is a program and up to 63 arguments of up to 4096 characters, 16 KiB in all, on create and on edit', async () => {
  const a = await rig.call('POST', '/', { slug: rig.slug(), port: 8080 });
  expect(a.body).toMatchObject({ start_cmd: null });
  expect(a.body).not.toHaveProperty('startCmd');
  for (const start_cmd of [[], [''], ['', 'x'], ['-x'], ['node', 'a\0b'], ['node', 1], ['x', ...Array(64).fill('x')], ['x'.repeat(4097)], Array(4).fill('é'.repeat(4096)), 'node server.js', { cmd: ['node'] }]) {
    expect([start_cmd, (await rig.call('POST', '/', { slug: rig.slug(), port: 8080, start_cmd })).status]).toEqual([start_cmd, 400]);
    expect([start_cmd, (await rig.call('PATCH', `/${a.body.id}`, { start_cmd })).status]).toEqual([start_cmd, 400]);
  }
  // Every word is kept as it was given, the empty ones too.
  for (const start_cmd of [['node', '', ' ', "it's", 'two\nlines', '$HOME', '*', '-x', 'é'], Array(64).fill('x'.repeat(256))]) {
    expect((await rig.call('PATCH', `/${a.body.id}`, { start_cmd })).body.start_cmd).toEqual(start_cmd);
    const made = await rig.call('POST', '/', { slug: rig.slug(), port: 8080, start_cmd });
    expect([made.status, made.body.start_cmd, await cmdOf(made.body.id)]).toEqual([201, start_cmd, start_cmd]);
    await rig.call('DELETE', `/${made.body.id}`);
  }
  await rig.call('DELETE', `/${a.body.id}`);
});

dbTest('setting it starts the app with it and builds nothing; clearing it brings back the image\'s own; a rollback brings back the one of that release', async () => {
  const first = ['node', 'server.js', "it's"], second = ['node', 'other.js'];
  const a = await rig.create('web:start', 'start', { start_cmd: first });
  const v1 = await rig.ended(a.d);
  expect([v1.status, await startedWith(v1.sandbox_id), await cmdOf(a.id)]).toEqual(['live', ptAppCmd(first), first]);

  const patch = async (start_cmd: unknown) => {
    const r = await rig.call('PATCH', `/${a.id}`, { start_cmd });
    expect(r.body).toMatchObject({ start_cmd, redeploy_queued: true });
    return rig.ended(r.body.deployment.id);
  };
  const v2 = await patch(second);
  expect([v2.status, step(v2, 'build'), v2.template_id, await startedWith(v2.sandbox_id)]).toEqual(['live', 'skipped', v1.template_id, ptAppCmd(second)]);
  expect((await rig.call('PATCH', `/${a.id}`, { start_cmd: second })).body.redeploy_queued).toBe(false);
  const v3 = await patch(null);
  expect([v3.status, await startedWith(v3.sandbox_id)]).toEqual(['live', null]);

  // A deploy takes none: it would be ignored, and the app would start as it did.
  for (const start_cmd of [second, null]) {
    const r = await rig.call('POST', `/${a.id}/deploy`, { start_cmd });
    expect([r.status, JSON.stringify(r.body).includes('PATCH')]).toEqual([400, true]);
  }

  await rig.settled(a.id);
  const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
  expect([back.status, await startedWith(back.sandbox_id), await cmdOf(a.id)]).toEqual(['live', ptAppCmd(first), first]);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
});
