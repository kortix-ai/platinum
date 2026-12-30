// An app that is not asked over HTTP: by a command of its own, or only whether its program runs. The real routes, worker
// and monitor over a real Postgres; what the VM says is made up (the asking itself: health.test.ts). The API takes
// neither yet, so the tests write it. Run: bun test src/apps/health.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import type { Inside } from './health';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), WELL: Inside = { is: 'well' }, ENDED: Inside = { is: 'ended', detail: 'the program ended' };
let monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterEach(() => { rig.inside = WELL; rig.looks.length = 0; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const PROGRAM = { path: null, cmd: null }, READY = { path: '/', cmd: ['pg_isready', '-q'] };
const wants = (id: string, w: { path: string | null; cmd: string[] | null }) => pg`UPDATE apps SET health_path = ${w.path}, health_cmd = ${w.cmd && pg.json(w.cmd)} WHERE id = ${id}`;
let n = 0;
/** An edit, which is a new release of what the app now is. */
const deploy = async (id: string) => rig.ended((await rig.call('PATCH', `/${id}`, { runtime_env: { N: { value: String(++n) } } })).body.deployment.id);
/** Live, and asked as `w` says. */
async function live(w: typeof PROGRAM | typeof READY) {
  const a = await rig.create('web:1', 'x'), first = await rig.ended(a.d);
  await wants(a.id, w);
  const seen = rig.seen.length, d = await deploy(a.id);
  expect([first.status, d.status, rig.seen.length]).toEqual(['live', 'live', seen]);
  await rig.settled(a.id);
  return { ...a, first, d, vm: d.sandbox_id as string };
}
const at = (ms: number) => new Date(Date.now() + ms);
const runtime = async (id: string) => (await pg`SELECT * FROM app_runtime WHERE app_id = ${id}`)[0]!;
const stops = async (vm: string) => (await pg`SELECT id FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.stop'`).length;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };

dbTest('what it is asked goes with its release: a deploy of it builds nothing, and a rollback brings back the one before', async () => {
  const a = await live(READY);
  expect([a.d.template_id, a.d.config.health_cmd]).toEqual([a.first.template_id, READY.cmd]);
  expect(rig.looks[0]).toEqual({ sandboxId: a.vm, health: { by: 'cmd', cmd: READY.cmd } });
  await wants(a.id, PROGRAM);
  const p = await deploy(a.id);
  expect([p.status, p.config.health_path, rig.looks.at(-1)!.health]).toEqual(['live', null, { by: 'program' }]);

  for (const [to, path, cmd] of [[a.d, '/', READY.cmd], [p, null, null], [a.first, '/', null]] as const) {
    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq })).body.deployment.id), row = await rig.app(a.id);
    expect([back.status, row.health_path, row.health_cmd]).toEqual(['live', path, cmd as any]);
  }
  await remove(a.id);
});

dbTest('a program that ends fails its release at once and says why; the one before goes on', async () => {
  const { TUNING } = await import('./worker');
  TUNING.healthMaxMs = 60_000;
  try {
    const a = await live(PROGRAM);
    rig.inside = ENDED;
    const t0 = Date.now(), d = await deploy(a.id);
    expect([d.status, d.error_message]).toEqual(['failed', 'the program ended']);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(a.vm);
    await remove(a.id);
  } finally { TUNING.healthMaxMs = 1500; }
});

dbTest('a health command that keeps failing fails the release when its time is up', async () => {
  const a = await live(READY);
  rig.inside = { is: 'cmd_failed', detail: 'the health command exited 2: no response' };
  const d = await deploy(a.id);
  expect([d.status, d.error_message]).toEqual(['failed', 'the health command exited 2: no response']);
  await remove(a.id);
});

dbTest('a program that ends later is started again at the next look, then after a wait that grows', async () => {
  const a = await live(PROGRAM);
  await monitorPass();
  expect((await runtime(a.id)).health).toBe('healthy');
  rig.inside = ENDED;
  await monitorPass(at(1000));
  await rig.until('the VM to stop', async () => await stops(a.vm) === 1);
  const rt = await runtime(a.id);
  expect(rt.restarts).toBe(1);
  await rig.until('it to run again', async () => { await monitorPass(at(2000)); return (await pg`SELECT state FROM sandboxes WHERE id = ${a.vm}`)[0]!.state === 'running'; });
  await monitorPass(at(3000));
  expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'degraded', health: 'unhealthy' });
  expect([(await runtime(a.id)).detail, await stops(a.vm)]).toEqual(['the program ended', 1]);
  await monitorPass(at(130_000));
  await rig.until('the second stop', async () => await stops(a.vm) === 2);
  rig.inside = WELL;
  await rig.until('it to be well', async () => { await monitorPass(at(140_000)); return (await runtime(a.id)).health === 'healthy'; });
  expect((await runtime(a.id)).restarts).toBe(2);
  await remove(a.id);
});

dbTest('a health command has to fail for a minute, and a host that cannot be reached says nothing of the app', async () => {
  const a = await live(READY);
  await monitorPass();
  rig.inside = { is: 'cmd_failed', detail: 'the health command exited 2' };
  await monitorPass(at(1000));
  expect([(await runtime(a.id)).health, await stops(a.vm)]).toEqual(['healthy', 0]);
  rig.inside = { is: 'unreachable', detail: "the VM's host did not answer" };
  await monitorPass(at(62_000));
  expect([(await runtime(a.id)).health, await stops(a.vm)]).toEqual(['unknown', 0]);
  rig.inside = { is: 'cmd_failed', detail: 'the health command exited 2' };
  await monitorPass(at(63_000)); await monitorPass(at(124_000));
  await rig.until('the VM to stop', async () => await stops(a.vm) === 1);
  await remove(a.id);
});

dbTest('the API takes neither until every control plane asks that way, and shows no command', async () => {
  const a = await rig.create('web:1', 'x');
  await rig.ended(a.d);
  for (const r of [
    rig.call('POST', '/', { slug: rig.slug(), port: 8080, health_cmd: ['true'] }), rig.call('PATCH', `/${a.id}`, { health_cmd: ['true'] }), rig.call('POST', `/${a.id}/deploy`, { health_cmd: ['true'] }),
    rig.call('PATCH', `/${a.id}`, { health_path: null }),
  ]) expect((await r).status).toBe(400);
  const view = (await rig.call('GET', `/${a.id}`)).body;
  expect([view.healthPath, 'healthCmd' in view, 'health_cmd' in view]).toEqual(['/', false, false]);
  await remove(a.id);
});
