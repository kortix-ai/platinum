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
let platform: typeof import('./platform').platform;
let ASK: typeof import('./askToEnd').ASK;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000, orphanMs: 0 });
  ASK = (await import('./askToEnd')).ASK;
  ASK.againMs = 100;
  platform = (await import('./platform')).platform;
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

/** As a control plane that asks and is then gone, or whose signal comes late: nothing here remembers it. */
const askedByAnother = async (vm: string) => { rig.ends = () => false; expect(await platform.askToEnd(vm)).toBe(false); };
const booted = (id: string, vm: string, n = 1) => rig.until('it to boot, and be healthy', async () => {
  await monitor.monitorPass();
  return await starts(vm) === n && await state(vm) === 'running' && (await rig.call('GET', `/${id}`)).body.health === 'healthy';
});

dbTest('an app that is up, whose program a stop that came too late asked to end, is booted again though its health check passes', async () => {
  const a = await live();
  await monitor.monitorPass();
  expect((await rig.call('GET', `/${a.id}`)).body.health).toBe('healthy');
  await askedByAnother(a.vm);
  rig.ends = () => true;
  await booted(a.id, a.vm);
  // Once: from here on it is an app like any other.
  for (let i = 0; i < 3; i++) await monitor.monitorPass();
  expect(await starts(a.vm)).toBe(1);
  await remove(a.id);
});

dbTest('of several VMs, started again, those are booted that were asked, and none waits for another that is not well', async () => {
  const a = await live({ replicas: 2 });
  await rig.until('two VMs', async () => (await rig.call('GET', `/${a.id}`)).body.vms.filter((v: any) => v.state === 'running').length === 2);
  const [x, y] = (await rig.vms()).map((v) => v.id as string);
  await pg`UPDATE app_vms SET restart = CASE WHEN sandbox_id = ${x!} THEN 'start' ELSE 'check' END WHERE app_id = ${a.id}`;
  rig.answers.set('v1', { status: 500 });
  await askedByAnother(x!);
  rig.ends = () => true;
  await rig.until('it to boot', async () => { await monitor.monitorPass(); return await starts(x!) === 1; });
  expect(await starts(y!)).toBe(0);
  rig.answers.clear();
  await remove(a.id);
});

dbTest('a VM resumed with its memory still lacks its program, one that came up without it has it, whatever its stop was', async () => {
  const a = await live();
  /** Stopped so, and started: what its host says of it is written with the start, `agoS` before it for one of an earlier start. */
  const again = async (stop: object, ram?: boolean, agoS = 0) => {
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status) SELECT ${`cmd_${crypto.randomUUID()}`}, host_id, id, 'sandbox.stop', ${pg.json(stop as any)}, 'done' FROM sandboxes WHERE id = ${a.vm}`;
    const at = new Date(Date.now() + 1000);
    await pg`UPDATE sandboxes SET started_at = ${at}, metadata = metadata - 'last_start' || ${pg.json(ram === undefined ? {} : { last_start: { ram_restored: ram, at: new Date(at.getTime() - agoS * 1000).toISOString() } })} WHERE id = ${a.vm}`;
    return (await platform.vmState(a.vm)).askedMs === undefined;
  };
  const COLD = { discardMemory: true };
  await askedByAnother(a.vm);
  expect(await again({}, true)).toBe(false);
  // Stopped with its memory, and it came up without: on another host, or its memory was not to be used. No command is left to ask.
  expect(await again({}, false)).toBe(true);
  expect((await pg`SELECT metadata FROM sandboxes WHERE id = ${a.vm}`)[0]!.metadata).not.toHaveProperty('app_asked');
  // Nothing was written with this start, or only with an earlier one: by the stop.
  await askedByAnother(a.vm);
  expect([await again({}), await again({}, false, 60), await again(COLD, true, 60)]).toEqual([false, false, true]);
  await remove(a.id);
});

dbTest('a VM that was booted again since it was looked at is neither marked nor asked for what it was then', async () => {
  const a = await live(), seen = await platform.vmState(a.vm), look = platform.vmState;
  await pg`UPDATE sandboxes SET started_at = now() + interval '1 second' WHERE id = ${a.vm}`;
  rig.ends = () => false;
  // The look of a worker that then stood still for a while.
  platform.vmState = async () => seen;
  try { expect([await platform.askToEnd(a.vm), rig.asked]).toEqual([false, []]); } finally { platform.vmState = look; }
  expect((await pg`SELECT metadata FROM sandboxes WHERE id = ${a.vm}`)[0]!.metadata).not.toHaveProperty('app_asked');
  expect([await platform.askToEnd(a.vm), rig.asked]).toEqual([false, [a.vm]]);
  await remove(a.id);
});

dbTest('going back to a release does not take over its VM once the program there was asked to end', async () => {
  const a = await live();
  worker.TUNING.drainMs = 60_000;
  try {
    await askedByAnother(a.vm);
    await rig.ended(await edit(a.id, 'v2'));
    const r = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
    const back = await rig.ended(r.body.deployment.id);
    expect([back.status, back.sandbox_id === a.vm]).toEqual(['live', false]);
  } finally { worker.TUNING.drainMs = 0; }
  await remove(a.id);
});

dbTest('the ten seconds are counted from when it was first asked, by whichever control plane, and the VM is not asked after them', async () => {
  const a = await live();
  await askedByAnother(a.vm);
  await askedByAnother(a.vm);
  await pg`UPDATE sandboxes SET metadata = metadata || jsonb_build_object('app_asked', (metadata->>'app_asked')::bigint - 10000) WHERE id = ${a.vm}`;
  rig.asked.length = 0;
  expect(await platform.askToEnd(a.vm)).toBe(true);
  expect(rig.asked).toEqual([]);
  await remove(a.id);
});

dbTest('VMs nobody has a release for any more go in one sweep, also where the program never ends, and those keep no other waiting', async () => {
  const a = await live(), others = await Promise.all([live(), live(), live()]);
  const b = await rig.ended(await edit(a.id, 'v2'));
  await rig.settled(a.id);
  for (const o of others) { await rig.ended(await edit(o.id, 'v2')); await rig.settled(o.id); }
  // As a control plane from before app_vms leaves it: the release gave its VM back, and the row and the VM are there.
  worker.TUNING.perProcess = 0;
  ASK.maxMs = 2_000;
  try {
    const hostile = [];
    for (const o of others) hostile.push(await live0(o.id));
    const c = await live0(a.id);
    let gone = 0;
    // Each answers late, and never that it has ended.
    rig.ends = (vm) => vm === c || Bun.sleep(300).then(async () => { if (await state(c) === 'deleted') gone++; return false; });
    const at = Date.now();
    expect(await worker.sweepVms()).toBe(4);
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(gone).toBeGreaterThan(0);
    expect(await Promise.all([...hostile, c, b.sandbox_id].map(state))).toEqual(['deleted', 'deleted', 'deleted', 'deleted', 'running']);
  } finally { worker.TUNING.perProcess = 4; ASK.maxMs = 10_000; }
  for (const x of [a, ...others]) { rig.ends = () => true; await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id); }
});

dbTest('the sweep says how many went, also when several go at the same moment', async () => {
  const all = await Promise.all([live(), live()]);
  for (const o of all) { await rig.ended(await edit(o.id, 'v2')); await rig.settled(o.id); }
  worker.TUNING.perProcess = 0;
  let rows: Promise<boolean> | undefined;
  try {
    for (const o of all) await live0(o.id);
    // Nobody can delete a row until both are at it.
    const both = async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'delete from "app_vms"%'`).length === 2;
    rig.ends = () => rows ??= new Promise((held) => void pg.begin(async (tx) => { await tx`SELECT 1 FROM app_vms WHERE state = 'draining' FOR UPDATE`; held(true); await rig.until('both to be at it', both); }));
    expect(await worker.sweepVms()).toBe(2);
  } finally { worker.TUNING.perProcess = 4; }
  for (const x of all) { rig.ends = () => true; await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id); }
});
/** A VM of a retired release of the app: the first release's, there again. */
async function live0(app: string): Promise<string> {
  const [d] = await pg`SELECT id, sandbox_id FROM app_deployments WHERE app_id = ${app} AND seq = 1`;
  await pg`UPDATE sandboxes SET state = 'running', deleted_at = NULL WHERE id = ${d!.sandbox_id}`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state, state_at) VALUES (${`avm_s${app}`}, ${app}, ${d!.id}, ${d!.sandbox_id}, 'draining', now() - interval '1 hour')`;
  return d!.sandbox_id;
}
