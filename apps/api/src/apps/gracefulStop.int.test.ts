// An app's program is asked to end before its VM is deleted or stopped without
// its memory (askToEnd.ts): over the real routes and a real Postgres
// (apps/testRig.ts, whose `ends` says whether the program has).
// Run: bun test src/apps/gracefulStop.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');
let monitor: typeof import('./monitor');
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000, orphanMs: 0 });
  Object.assign((await import('./askToEnd')).ASK, { againMs: 100 });
  monitor = await import('./monitor');
});
afterEach(() => { rig.answers.clear(); rig.ends = () => true; rig.asked.length = 0; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const live = async (extra: Record<string, unknown> = {}) => {
  const a = await rig.create('web:1', 'v1', extra), d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  return { ...a, vm: d.sandbox_id as string };
};
const edit = async (id: string, v: string) => (await rig.call('PATCH', `/${id}`, { runtime_env: { RELEASE: { value: v } } })).body.deployment.id as string;
const state = async (vm: string) => { const s = (await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${vm}`)[0]!; return s.deleted_at ? 'deleted' : s.state as string; };
const isIn = (vm: string, s: string) => rig.until(`${vm} to be ${s}`, async () => await state(vm) === s);
const askedTimes = (vm: string) => rig.asked.filter((x) => x === vm).length;
const askedAgain = (vm: string, n = 3) => rig.until('it to be asked again', async () => askedTimes(vm) >= n);
const starts = async (vm: string) => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.start'`).length;
const remove = async (id: string) => { rig.ends = () => true; await rig.call('DELETE', `/${id}`); await rig.settled(id); expect(await rig.vms()).toEqual([]); };

dbTest('a deploy goes live without waiting for the program before, whose VM goes once that has ended', async () => {
  const a = await live();
  rig.ends = () => false;
  const b = await rig.ended(await edit(a.id, 'v2'));
  expect(b.status).toBe('live');
  await askedAgain(a.vm);
  expect(await state(a.vm)).toBe('running');
  expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${b.sandbox_id}` });
  expect(askedTimes(b.sandbox_id)).toBe(0);
  rig.ends = () => true;
  await isIn(a.vm, 'deleted');
  await remove(a.id);
});

dbTest('a release that never served is not asked', async () => {
  const a = await live();
  rig.answers.set('bad', { status: 500 });
  const d = await rig.ended(await edit(a.id, 'bad'));
  expect(d.status).toBe('failed');
  await rig.settled(a.id);
  expect(rig.asked).toEqual([]);
  await remove(a.id);
});

dbTest('deleted, every VM of the app is asked, and none is deleted before its own program has ended', async () => {
  const a = await live({ replicas: 2 });
  await rig.until('two VMs', async () => (await rig.call('GET', `/${a.id}`)).body.vms.filter((v: any) => v.state === 'running').length === 2);
  const [x, y] = (await rig.vms()).map((v) => v.id as string);
  rig.ends = (vm) => vm === x;
  await rig.call('DELETE', `/${a.id}`);
  await isIn(x!, 'deleted');
  await askedAgain(y!);
  expect(await state(y!)).toBe('running');
  rig.ends = () => true;
  await rig.settled(a.id);
  expect(await rig.vms()).toEqual([]);
});

dbTest('stop answers at once and the VM stops when the program has ended, also if nothing is left of the process that was asked to', async () => {
  const a = await live();
  rig.ends = () => false;
  expect((await rig.call('POST', `/${a.id}/stop`)).body).toMatchObject({ state: 'stopped', sandbox: null });
  await askedAgain(a.vm);
  expect(await state(a.vm)).toBe('running');
  rig.ends = () => true;
  await isIn(a.vm, 'stopped');
  await remove(a.id);

  // The control plane that was asked died: the monitor's look asks, and a later one stops it.
  const b = await live();
  await pg`UPDATE apps SET stopped_at = now() WHERE id = ${b.id}`;
  rig.ends = () => false;
  await monitor.monitorPass();
  expect([await state(b.vm), askedTimes(b.vm)]).toEqual(['running', 1]);
  rig.ends = () => true;
  await monitor.monitorPass();
  await isIn(b.vm, 'stopped');
  await remove(b.id);
});

dbTest('started again while its program ends: it is stopped after all and boots afresh, never left without its program', async () => {
  const a = await live();
  rig.ends = () => false;
  await rig.call('POST', `/${a.id}/stop`);
  expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
  await askedAgain(a.vm);
  rig.ends = () => true;
  await rig.until('it to boot', async () => { await monitor.monitorPass(); return await starts(a.vm) === 1 && await state(a.vm) === 'running'; });
  await rig.until('it to be healthy', async () => { await monitor.monitorPass(); return (await rig.call('GET', `/${a.id}`)).body.health === 'healthy'; });
  expect(await starts(a.vm)).toBe(1);
  await remove(a.id);
});

dbTest('a restart, and a recovery, wait for it as well', async () => {
  const a = await live();
  rig.ends = () => false;
  expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
  await askedAgain(a.vm);
  expect([await state(a.vm), await starts(a.vm)]).toEqual(['running', 0]);
  rig.ends = () => true;
  await rig.until('it to boot', async () => await starts(a.vm) === 1 && await state(a.vm) === 'running');
  await rig.until('it to be healthy', async () => { await monitor.monitorPass(); return (await rig.call('GET', `/${a.id}`)).body.health === 'healthy'; });

  rig.asked.length = 0;
  rig.answers.set('v1', { status: 500 });
  const at = (ms: number) => new Date(Date.now() + ms);
  await monitor.monitorPass(at(0));
  let n = 0;
  rig.ends = () => ++n >= 3;
  await monitor.monitorPass(at(monitor.HEALTH.unhealthyMs + 1000));
  await rig.until('it to be stopped', async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${a.vm} AND op = 'sandbox.stop'`).length === 2);
  expect(askedTimes(a.vm)).toBe(3);
  rig.answers.clear();
  await remove(a.id);
});

dbTest('a VM nobody has a release for any more is asked by one sweep and deleted by a later one', async () => {
  const a = await live();
  const b = await rig.ended(await edit(a.id, 'v2'));
  await rig.settled(a.id);
  // As a control plane from before app_vms leaves it: the release gave its VM back, and the row and the VM are there.
  worker.TUNING.perProcess = 0;
  try {
    const c = await live0(a.id);
    rig.ends = () => false;
    expect(await worker.sweepVms()).toBe(0);
    expect(await state(c)).toBe('running');
    rig.ends = () => true;
    expect(await worker.sweepVms()).toBe(1);
    expect([await state(c), await state(b.sandbox_id)]).toEqual(['deleted', 'running']);
  } finally { worker.TUNING.perProcess = 4; }
  await remove(a.id);
});
/** A VM of a retired release of the app: the first release's, there again. */
async function live0(app: string): Promise<string> {
  const [d] = await pg`SELECT id, sandbox_id FROM app_deployments WHERE app_id = ${app} AND seq = 1`;
  await pg`UPDATE sandboxes SET state = 'running', deleted_at = NULL WHERE id = ${d!.sandbox_id}`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state, state_at) VALUES (${`avm_s${app}`}, ${app}, ${d!.id}, ${d!.sandbox_id}, 'draining', now() - interval '1 hour')`;
  return d!.sandbox_id;
}
