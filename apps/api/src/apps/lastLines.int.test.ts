// What a VM printed last is asked for before it is deleted or stopped, and who waits for the answer: a failed release's
// VM, 3 s at most and once. Whole deploys over the real routes (testRig.ts); the telemetry process is a socket that
// answers, or takes the call and says nothing.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { rmSync } from 'node:fs';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { LastLines } from '../telemetry/logs';
import { Rig } from './testRig';

setDefaultTimeout(40_000);
const pg = intPg(4), rig = new Rig(pg), socket = `/tmp/last-lines-${process.pid}.sock`;
/** What was asked, and how long each question was open that got no answer, in ms. */
let asked: LastLines[] = [], held: number[] = [], silent = true, process_: ReturnType<typeof Bun.serve>;
/** The rig's VMs have no agent: a call for a failed app's own log, or its ports, would be tried again for 12 s, as while a host's agent restarts. */
const noAgent = { appLog: async () => '', listening: async () => null };
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING, __setAppsPlatformForTests } = await import('./worker');
  __setAppsPlatformForTests(noAgent);
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 500, leaseMs: 3000 });
  process_ = Bun.serve({ unix: socket, fetch: async (req) => {
    if (!new URL(req.url).pathname.endsWith('/last-lines')) return Response.json({});
    asked.push(await req.json() as LastLines);
    const at = Date.now();
    if (silent) await new Promise<void>((done) => req.signal.addEventListener('abort', () => { held.push(Date.now() - at); done(); }));
    return Response.json({ read: true });
  } });
  process.env.PT_TELEMETRY_SOCKET = socket;
  process.env.PT_TELEMETRY_WRITE_URL = 'http://writer:x@127.0.0.1:9/telemetry';
});
afterEach(async () => { rig.answers.clear(); asked = []; silent = true; });
afterAll(async () => {
  delete process.env.PT_TELEMETRY_WRITE_URL; delete process.env.PT_TELEMETRY_SOCKET;
  if (DB_READY) { await rig.down(); process_.stop(true); rmSync(socket, { force: true }); }
  await pg.end();
});
/** From the end of a release to its VM's delete command, in ms. */
const deletedAfter = (d: any) => rig.until('the delete', async () => (await pg`SELECT extract(epoch FROM created_at) * 1000 AS at FROM host_commands WHERE sandbox_id = ${d.sandbox_id} AND op = 'sandbox.delete'`)[0]?.at, 15_000)
  .then((at) => Number(at) - Date.parse(d.finished_at));
/** One VM's state, whatever else the org has; undefined = it was deleted. */
const stateOf = async (vm: string) => (await rig.vms()).find((v) => v.id === vm)?.state;

dbTest('a failed release\'s VM waits for its last lines: 3 s when nobody answers, once, and not at all when they were read', async () => {
  rig.answers.set('bad', { down: true });
  const { __setAppsPlatformForTests } = await import('./worker'), { platform } = await import('./platform');
  const waits: (boolean | undefined)[] = [];
  __setAppsPlatformForTests({ ...noAgent, deleteVm: async (d, id, wait) => { waits.push(wait); if (waits.length === 1) { await platform.deleteVm(d, 'sbx_none', wait); throw new Error('the host is away'); } return platform.deleteVm(d, id, wait); } });
  try {
    const a = await rig.create('web:1', 'bad', { runtime_env: { RELEASE: { value: 'bad' }, TOKEN: { value: 'the-token-value', secret: true } } });
    const d = await rig.ended(a.d);
    expect(d.status).toBe('failed');
    await deletedAfter(d);
    // The delete that had to be done again did not wait a second time.
    expect(waits).toEqual([true, false]);
    // It asked all the same, and nothing waited for that: it may come after the delete.
    await rig.until('the question', async () => asked.some((x) => x.vm.sandbox === d.sandbox_id));
  } finally { __setAppsPlatformForTests(noAgent); }

  asked = []; held = [];
  const b = await rig.create('web:1', 'bad', { runtime_env: { RELEASE: { value: 'bad' }, TOKEN: { value: 'the-token-value', secret: true } } }), e = await rig.ended(b.d);
  expect(await deletedAfter(e)).toBeGreaterThan(2_900);
  // The rest of that time is the database's.
  const open = await rig.until('the question to be given up', async () => held[0]);
  expect(open).toBeGreaterThan(2_900);
  expect(open).toBeLessThan(4_000);
  expect(asked).toEqual([{ runs: true, secrets: ['the-token-value'], vm: { sandbox: e.sandbox_id, org: rig.org, app: b.id, release: 1, deployment: b.d, started: expect.any(String), leaving: true, host: 'https://127.0.0.1:18048' } }]);

  silent = false;
  const c = await rig.create('web:1', 'bad'), f = await rig.ended(c.d);
  expect(await deletedAfter(f)).toBeLessThan(2_900);
  expect(asked.at(-1)!.vm.sandbox).toBe(f.sandbox_id);
});

dbTest('a stop, an app\'s delete and a replaced release wait for nobody, and still ask', async () => {
  const a = await rig.create('web:1', 'one'), one = await rig.ended(a.d);
  const d2 = await rig.deploy(a.id, 'web:2'), two = await rig.ended(d2);
  expect(two.status).toBe('live');
  await rig.until('the first VM to go', async () => !await stateOf(one.sandbox_id), 2_500);
  let at = Date.now();
  expect((await rig.call('POST', `/${a.id}/stop`)).status).toBeLessThan(300);
  expect(Date.now() - at).toBeLessThan(1_500);
  await rig.until('the VM to stop', async () => await stateOf(two.sandbox_id) === 'stopped', 2_500);
  expect((await rig.call('POST', `/${a.id}/start`)).status).toBeLessThan(300);
  await rig.until('the VM to run', async () => await stateOf(two.sandbox_id) === 'running');
  at = Date.now();
  await rig.call('DELETE', `/${a.id}`);
  expect(Date.now() - at).toBeLessThan(1_500);
  await rig.until('the VM to go', async () => !await stateOf(two.sandbox_id), 2_500);
  expect(asked.filter((x) => x.vm.app === a.id).map((x) => x.vm.sandbox)).toEqual([one.sandbox_id, two.sandbox_id, two.sandbox_id]);
  await rig.settled(a.id);
});
