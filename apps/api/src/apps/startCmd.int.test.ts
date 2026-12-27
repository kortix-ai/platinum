// The start command over the real routes and a real Postgres (apps/testRig.ts says what stands in for a host and a
// guest). What it does in a VM: startCmd.test.ts. Run: bun test src/apps/startCmd.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { ptAppCmd } from './startCmd';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');
const TUNED = { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 };

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, TUNED);
});
afterEach(() => { rig.ran = []; worker?.__setAppsPauseForTests(null); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const CMD = ['node', 'server.js', '--title', "it's $HOME", ''];
const wants = (appId: string, cmd: string[] | null) => pg`UPDATE apps SET start_cmd = ${cmd && pg.json(cmd)} WHERE id = ${appId}`;
const startedWith = async (vm: string) => (await pg`SELECT env_vars->>'PT_APP_CMD' AS cmd FROM sandboxes WHERE id = ${vm}`)[0]!.cmd;
const vmsEver = async (appId: string) => (await pg`SELECT id, deleted_at FROM sandboxes WHERE metadata->>'app_id' = ${appId}`);
const edit = async (appId: string, body: unknown) => (await rig.call('PATCH', `/${appId}`, body)).body.deployment.id as string;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('starts every VM that serves the release, whatever PT_APP_CMD its variables have; its release command\'s VM starts nothing; it builds nothing', async () => {
  const a = await rig.create('web:sc', 'one', { runtime_env: { RELEASE: { value: 'one' }, PT_APP_CMD: { value: 'node old.js' } }, replicas: 2 });
  const v1 = await rig.ended(a.d);
  expect(await startedWith(v1.sandbox_id)).toBe('node old.js');

  await wants(a.id, CMD);
  await pg`UPDATE apps SET release_cmd = ${pg.json(['migrate'])} WHERE id = ${a.id}`;
  const v2 = await rig.ended(await edit(a.id, { health_path: '/up' }));
  expect([v2.status, v2.template_id, v2.config.start_cmd]).toEqual(['live', v1.template_id, CMD]);
  const mine = await pg`SELECT sandbox_id FROM app_vms WHERE deployment_id = ${v2.id}`;
  expect(await Promise.all(mine.map((v) => startedWith(v.sandbox_id)))).toEqual([ptAppCmd(CMD), ptAppCmd(CMD)]);
  expect(await startedWith(rig.ran[0]!.sandboxId)).toBe('true');
  await remove(a.id);
});

dbTest('belongs to its release: a rollback brings back the one that release had, and the app keeps that', async () => {
  const a = await rig.create('web:sc-back', 'back');
  const v1 = await rig.ended(a.d);
  await wants(a.id, CMD);
  const v2 = await rig.ended(await edit(a.id, { health_path: '/two' }));
  await wants(a.id, ['node', 'three.js']);
  const v3 = await rig.ended(await edit(a.id, { health_path: '/three' }));
  await rig.until('what was replaced to be deleted', async () => (await rig.vms()).length === 1);
  for (const [to, cmd] of [[v2, CMD], [v1, null]] as const) {
    const r = await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq });
    const back = await rig.ended(r.body.deployment.id);
    expect([back.status, await startedWith(back.sandbox_id), (await rig.app(a.id)).start_cmd]).toEqual(['live', cmd && ptAppCmd([...cmd]), cmd as any]);
  }
  expect(v3.status).toBe('live');
  await remove(a.id);
});

dbTest('a control plane that dies as the VM is made leaves one VM: the create is the same when it is asked again', async () => {
  const a = await rig.create('web:sc-dies', 'dies');
  await rig.ended(a.d);
  await wants(a.id, CMD);
  let dies = 1;
  worker.__setAppsPauseForTests((p) => { if (p === 'boot:created' && dies-- > 0) throw new Error('the control plane died'); });
  const d = await rig.ended(await edit(a.id, { health_path: '/up' }));
  expect([d.status, await startedWith(d.sandbox_id), (await vmsEver(a.id)).length]).toEqual(['live', ptAppCmd(CMD), 2]);
  await remove(a.id);
});

dbTest('the API does not take one yet, and says so: on create, edit and deploy', async () => {
  const a = await rig.create('web:sc-api', 'api');
  await rig.ended(a.d);
  const made = async () => (await pg`SELECT id FROM apps WHERE org_id = ${rig.org}`).length, had = await made();
  const slug = rig.slug();
  for (const [method, path, body] of [['POST', '/', { slug, port: 8080 }], ['PATCH', `/${a.id}`, { health_path: '/up' }], ['POST', `/${a.id}/deploy`, {}]] as const) {
    const r = await rig.call(method, path, { ...body, start_cmd: CMD });
    expect([method, path, r.status, JSON.stringify(r.body)]).toEqual([method, path, 400, expect.stringContaining('start_cmd: not available yet')]);
  }
  expect([await made(), (await rig.app(a.id)).health_path, (await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id}`).length]).toEqual([had, '/', 1]);
  // Without one is how every app starts now.
  expect((await rig.call('PATCH', `/${a.id}`, { start_cmd: null })).body.redeploy_queued).toBe(false);
  await remove(a.id);
});
