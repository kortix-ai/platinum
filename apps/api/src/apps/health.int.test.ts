// An app that is not asked over HTTP: by a command of its own, or only whether its program runs. The real routes, worker
// and monitor over a real Postgres; what the VM says is made up (the asking itself: health.test.ts).
// Run: bun test src/apps/health.int.test.ts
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
/** Set without a release. */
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
  await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { KEY: { value: 'hunter2-made-up', secret: true } } })).body.deployment.id);
  rig.inside = { is: 'cmd_failed', detail: 'the health command exited 2: no response', exit: 2, printed: { stdout: `${'x'.repeat(5000)}\nasked with hunter2-made-up\n`, stderr: 'no response\n' } };
  const d = await rig.ended((await rig.call('PATCH', `/${a.id}`, { health_cmd: ['pg_isready'] })).body.deployment.id);
  expect([d.status, d.error_message]).toEqual(['failed', 'the health command exited 2: no response']);
  // Both of what it printed, with no secret in it, and no more than the end of a long one.
  const [log] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d.id}`, said = log!.build_log.slice(log!.build_log.indexOf('\n[health] '));
  expect(said).toStartWith('\n[health] $ pg_isready\n…\nxxx');
  expect(said).toMatch(/xxx\nasked with \S+\nno response\n\[health\] the health command exited 2: no response\n$/);
  expect([said.includes('hunter2'), Buffer.byteLength(said)]).toEqual([false, 3072]);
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

dbTest('the API takes a command, or no path, and a rollback brings back what that release was asked', async () => {
  const a = await rig.create('web:1', 'x', { health_cmd: READY.cmd }), first = await rig.ended(a.d);
  expect([first.status, rig.looks[0]!.health]).toEqual(['live', { by: 'cmd', cmd: READY.cmd }]);
  const view = async () => { const { healthPath, health_cmd } = (await rig.call('GET', `/${a.id}`)).body; return [healthPath, health_cmd]; };
  expect(await view()).toEqual(['/', READY.cmd]);
  const p = await rig.ended((await rig.call('PATCH', `/${a.id}`, { health_cmd: null, health_path: null })).body.deployment.id);
  expect([p.status, p.template_id, rig.looks.at(-1)!.health, await view()]).toEqual(['live', first.template_id, { by: 'program' }, [null, null]]);
  await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: first.seq })).body.deployment.id);
  expect(await view()).toEqual(['/', READY.cmd]);
  for (const bad of [[], [''], ['-q'], 'pg_isready']) expect((await rig.call('PATCH', `/${a.id}`, { health_cmd: bad })).status).toBe(400);
  const e = await rig.ended((await rig.call('PATCH', `/${a.id}`, { health_cmd: ['ask', ''] })).body.deployment.id);
  expect([e.status, (await view())[1]]).toEqual(['live', ['ask', '']]);
  const d = await rig.call('POST', `/${a.id}/deploy`, { health_cmd: ['true'] });
  expect([d.status, JSON.stringify(d.body)]).toEqual([400, expect.stringContaining('change that with PATCH')]);
  await remove(a.id);
});

dbTest('an app with no address needs no port: it is well while its program runs, and told a port that any user may take', async () => {
  const make = (extra: object) => rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'image', image: 'web:1' }, ...extra });
  const w = await make({ access_mode: 'none' });
  expect(w.status).toBe(201);
  const d = await rig.ended(w.body.deployment.id);
  expect([d.status, d.config.port, d.config.health_path, rig.looks[0]!.health]).toEqual(['live', 8080, null, { by: 'program' }]);
  expect((await rig.call('GET', `/${w.body.id}`)).body).toMatchObject({ state: 'running', url: '', healthPath: null, health_cmd: null });
  await remove(w.body.id);
  for (const extra of [{}, { access_mode: 'token', access_secret: 'made-up-token' }, { access_mode: 'none', health_path: '/up' }]) {
    const no = await make(extra);
    expect([no.status, no.body.issues[0].path]).toEqual([400, ['port']]);
  }
});
