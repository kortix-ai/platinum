// Which VM of an app a command runs in and a log is read from, and what the
// metrics add up, over the real routes and a real Postgres (apps/testRig.ts).
// The guest agent is stood in for by one that says which VM it is.
// Run: bun test src/apps/vmChoice.int.test.ts
import { afterAll, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

const real = { ...(await import('../invmAgent')) };
const asked: string[] = [];
mock.module('../invmAgent', () => ({ ...real, execInvm: async (vm: string) => { asked.push(vm); return { ok: true, exit_code: 0, stdout: `from ${vm}`, stderr: '' }; } }));

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 60_000, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const of = (id: string, vm?: string) => `/${id}${vm ? `/vms/${vm}` : ''}`;
const run = (id: string, vm?: string) => rig.call('POST', `${of(id, vm)}/exec`, { cmd: ['hostname'] });
const logs = (id: string, vm?: string) => rig.call('GET', `${of(id, vm)}/logs`);
const vmsOf = async (id: string) => (await rig.call('GET', `/${id}`)).body.vms as { id: string; state: string; health: string }[];
async function live(n: number): Promise<{ id: string; d: string; vms: string[] }> {
  const a = await rig.create('web:1', 'v1');
  expect((await rig.ended(a.d)).status).toBe('live');
  await pg`UPDATE apps SET replicas = ${n} WHERE id = ${a.id}`;
  await monitorPass();
  const vms = await rig.until(`${n} healthy VMs`, async () => { await monitorPass(); const v = await vmsOf(a.id); return v.length === n && v.every((x) => x.state === 'running' && x.health === 'healthy') && v.map((x) => x.id); });
  return { ...a, vms };
}
/** Without a telemetry store nothing says how full the disks are. */
const noDisk = { disk_used_mb: null, disk_limit_mb: null };
/** What a VM's host last reported of it. */
const uses = (vm: string, cpuPct: number, memMb: number, limitMb: number) => pg`
  UPDATE sandboxes SET metadata = COALESCE(metadata, '{}') || ${pg.json({ res: { cpuPct, memCurrentBytes: memMb * 1048576, memLimitBytes: limitMb * 1048576, at: new Date().toISOString() } })} WHERE id = ${vm}`;

dbTest('an app with one VM: as before, and the answer names it', async () => {
  const a = await live(1), [vm] = a.vms;
  expect((await rig.app(a.id)).current_sandbox_id).toBe(vm);
  expect((await run(a.id)).body).toMatchObject({ exit_code: 0, stdout: `from ${vm}`, vm, other_vms: 0 });
  expect((await logs(a.id)).body).toEqual({ logs: `from ${vm}`, truncated: false, exit_code: 0, vm, other_vms: 0 });
  await uses(vm!, 40, 100, 512);
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await monitorPass();
  const m = (await rig.call('GET', `/${a.id}/metrics`)).body;
  expect(m).toEqual({ points: [{ t: expect.any(Number), cpu_pct: 40, mem_mb: 100, vms: 1, mem_limit_mb: 512, ...noDisk }], step_s: 60, disk_unavailable: false, mem_limit_mb: 512, vms: 1 });
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('of three: a healthy one, the same each time; or the one that is named, and never one that is not the app\'s', async () => {
  const a = await live(3), other = await live(1);
  const current = (await rig.app(a.id)).current_sandbox_id;
  asked.length = 0;
  for (let i = 0; i < 3; i++) expect((await run(a.id)).body.vm).toBe(current);
  expect((await logs(a.id)).body).toMatchObject({ vm: current, other_vms: 2 });
  for (const vm of a.vms) {
    expect((await run(a.id, vm)).body).toMatchObject({ stdout: `from ${vm}`, vm });
    expect((await logs(a.id, vm)).body).toMatchObject({ logs: `from ${vm}`, vm });
  }
  // The usual one fails its check: another. All of them do: one that runs, all the same.
  await pg`UPDATE app_vms SET health = 'unhealthy' WHERE sandbox_id = ${current}`;
  expect((await run(a.id)).body.vm).not.toBe(current);
  await pg`UPDATE app_vms SET health = 'unhealthy' WHERE app_id = ${a.id}`;
  expect((await run(a.id)).status).toBe(200);
  // Named, it is that one or none: down, the answer is about it.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vms[1]!}`;
  asked.length = 0;
  expect((await run(a.id, a.vms[1]!)).body).toMatchObject({ code: 'not_running', state: 'stopped' });
  // Another app's, one that is on its way out, and no VM at all: refused with those there are, and nothing is run.
  await pg`UPDATE app_vms SET state = 'draining', drain_until = now() + interval '1 hour' WHERE sandbox_id = ${a.vms[2]!}`;
  const left = a.vms.slice(0, 2);
  for (const vm of [other.vms[0]!, a.vms[2]!, 'sbx_nobody']) for (const r of [await run(a.id, vm), await logs(a.id, vm)]) {
    expect([r.status, r.body.code, r.body.vms]).toEqual([404, 'vm_not_found', left]);
  }
  expect(asked).toEqual([]);
  for (const x of [a, other]) await rig.call('DELETE', `/${x.id}`);
});

/** A request whose body is still on its way when `during` runs. */
async function late(path: string, body: unknown, during: () => Promise<void>): Promise<{ status: number; body: any }> {
  let send!: () => void;
  const text = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(text.slice(0, 1)); send = () => { c.enqueue(text.slice(1)); c.close(); }; } });
  const answer = rig.api.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
  await Bun.sleep(100); // the app is found, and the body waited for
  await during();
  send();
  const r = await answer;
  return { status: r.status, body: await r.json() };
}

for (const n of [1, 2]) dbTest(`a release that goes live while a command is on its way, ${n} VM${n > 1 ? 's' : ''}: it runs in that one's, never in one that drains`, async () => {
  const a = await live(n);
  const next = async (v: string) => { const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: v } } })).body.deployment.id; expect((await rig.ended(d)).status).toBe('live'); };
  asked.length = 0;
  const r = await late(`${of(a.id)}/exec`, { cmd: ['hostname'] }, () => next('v2'));
  const now = (await vmsOf(a.id)).map((v) => v.id);
  expect([r.status, now.includes(r.body.vm), asked]).toEqual([200, true, [r.body.vm]]);
  expect(a.vms).not.toContain(r.body.vm);
  // Named, it was that one or none.
  asked.length = 0;
  const named = await late(`${of(a.id, now[0]!)}/exec`, { cmd: ['hostname'] }, () => next('v3'));
  expect([named.status, named.body.code, asked]).toEqual([404, 'vm_not_found', []]);
  expect((await logs(a.id, now[0]!)).status).toBe(404);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('a VM is chosen by its own address: as a parameter it is refused, not passed over', async () => {
  const a = await live(1);
  asked.length = 0;
  for (const r of [await rig.call('POST', `/${a.id}/exec`, { cmd: ['x'], vm: a.vms[0] }), await rig.call('GET', `/${a.id}/logs?vm=${a.vms[0]}`),
    await rig.call('POST', `/${a.id}/exec?vm=${a.vms[0]}`, { cmd: ['x'] }), await rig.call('POST', `${of(a.id, a.vms[0])}/exec?vm=sbx_other`, { cmd: ['x'] })]) {
    expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
    expect(r.body.error).toContain('/vms/{vm}/');
  }
  expect(asked).toEqual([]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('the metrics of three: their memory and its limit together, their CPU on average, so that a percentage stays right', async () => {
  const a = await live(3);
  for (const [i, vm] of a.vms.entries()) await uses(vm, 30 * (i + 1), 100 * (i + 1), 512);
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await monitorPass();
  const three = { t: expect.any(Number), cpu_pct: 60, mem_mb: 600, vms: 3, mem_limit_mb: 1536, ...noDisk };
  expect((await rig.call('GET', `/${a.id}/metrics`)).body).toEqual({ points: [three], step_s: 60, disk_unavailable: false, mem_limit_mb: 1536, vms: 3 });
  // One of them goes: the limit is what runs now, and an earlier point still says what it was of.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vms[2]!}`;
  expect((await rig.call('GET', `/${a.id}/metrics`)).body).toEqual({ points: [three], step_s: 60, disk_unavailable: false, mem_limit_mb: 1024, vms: 2 });
  // One reports no memory: that part of the point is of those that do, and its limit theirs.
  await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ res: { cpuPct: 10, at: new Date().toISOString() } })} WHERE id = ${a.vms[1]!}`;
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await uses(a.vms[0]!, 30, 100, 512);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${a.vms[2]!}`;
  await monitorPass();
  expect((await rig.call('GET', `/${a.id}/metrics`)).body.points).toEqual([{ t: expect.any(Number), cpu_pct: 43.33, mem_mb: 400, vms: 2, mem_limit_mb: 1024, ...noDisk }]);
  // What their own kernels count is in the point once each of them says it, and apart from what their hosts see.
  const says = (vm: string, usedMb: number) => pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ vmMem: { totalBytes: 490 * 1048576, availBytes: (490 - usedMb) * 1048576, at: new Date().toISOString() } })} WHERE id = ${vm}`;
  const last = async () => { await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`; await monitorPass(); return (await rig.call('GET', `/${a.id}/metrics`)).body.points; };
  await says(a.vms[0]!, 40);
  const two = { t: expect.any(Number), cpu_pct: 43.33, mem_mb: 400, vms: 2, mem_limit_mb: 1024, ...noDisk };
  expect(await last()).toEqual([two]);
  // Nor is what is no number taken for one: nothing left would be all of it.
  await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ vmMem: { totalBytes: 490 * 1048576, availBytes: null, at: new Date().toISOString() } })} WHERE id = ${a.vms[2]!}`;
  expect(await last()).toEqual([two]);
  await says(a.vms[2]!, 60);
  expect(await last()).toEqual([{ ...two, mem_own_mb: 100, mem_own_limit_mb: 980 }]);
  // None of them does: the point is of no VM's memory.
  for (const vm of a.vms) await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ res: { cpuPct: 10, at: new Date().toISOString() } })} WHERE id = ${vm}`;
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await monitorPass();
  expect((await rig.call('GET', `/${a.id}/metrics`)).body.points).toEqual([{ t: expect.any(Number), cpu_pct: 10, mem_mb: null, vms: 0, mem_limit_mb: null, ...noDisk }]);
  await rig.call('DELETE', `/${a.id}`);
});
