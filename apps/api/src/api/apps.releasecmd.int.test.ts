// release_cmd in the API: what is accepted, and what setting, clearing and
// rolling it back deploy (apps/releaseCmd.int.test.ts has the run itself).
// Run: bun test src/api/apps.releasecmd.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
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
const cmdOf = async (id: string) => (await rig.call('GET', `/${id}`)).body.release_cmd;

dbTest('is an argv of 1 to 64 arguments of 1 to 4096 characters, 16 KiB in all, on create and on edit', async () => {
  const a = await rig.call('POST', '/', { slug: rig.slug(), port: 8080 });
  expect(a.body).toMatchObject({ release_cmd: null });
  expect(a.body).not.toHaveProperty('releaseCmd');
  for (const release_cmd of [[], [''], Array(65).fill('x'), ['x'.repeat(4097)], Array(4).fill('é'.repeat(4096)), ['a\0b'], 'npm run migrate', [1]]) {
    expect((await rig.call('POST', '/', { slug: rig.slug(), port: 8080, release_cmd })).status).toBe(400);
    expect((await rig.call('PATCH', `/${a.body.id}`, { release_cmd })).status).toBe(400);
  }
  const most = Array(64).fill('x'.repeat(256));
  expect((await rig.call('PATCH', `/${a.body.id}`, { release_cmd: most })).body.release_cmd).toEqual(most);
  await rig.call('DELETE', `/${a.body.id}`);
});

dbTest('setting it runs it without a build; clearing it deploys without; a rollback brings the old one back and does not run it', async () => {
  const first = ['npm', 'run', 'migrate'], second = ['sh', '-c', 'npm run migrate:v2'];
  const a = await rig.create('web:api', 'api', { release_cmd: first });
  const v1 = await rig.ended(a.d);
  expect([v1.status, step(v1, 'release'), await cmdOf(a.id)]).toEqual(['live', 'done', first]);

  const patch = async (release_cmd: unknown) => {
    const r = await rig.call('PATCH', `/${a.id}`, { release_cmd });
    expect(r.body).toMatchObject({ release_cmd, redeploy_queued: true });
    return rig.ended(r.body.deployment.id);
  };
  const v2 = await patch(second);
  expect([v2.status, step(v2, 'build'), step(v2, 'release'), v2.template_id, v2.build_key]).toEqual(['live', 'skipped', 'done', v1.template_id, v1.build_key]);
  expect((await rig.call('PATCH', `/${a.id}`, { release_cmd: second })).body.redeploy_queued).toBe(false);
  const v3 = await patch(null);
  expect([v3.status, step(v3, 'release')]).toEqual(['live', 'skipped']);
  expect(rig.ran.map((r) => r.cmd)).toEqual([first, second]);
  // A deploy takes none: it was ignored, and the app's own ran instead.
  for (const release_cmd of [second, null]) {
    const r = await rig.call('POST', `/${a.id}/deploy`, { release_cmd });
    expect([r.status, JSON.stringify(r.body).includes('PATCH')]).toEqual([400, true]);
  }

  await rig.settled(a.id);
  const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
  expect([back.status, step(back, 'release'), await cmdOf(a.id)]).toEqual(['live', 'skipped', first]);
  expect(rig.ran).toHaveLength(2);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
});
