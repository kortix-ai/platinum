// The VMs of one app on different hosts (scheduler.ts KEPT APART), so that a host
// that dies takes as few of them as can be: over the real routes, the real deploy
// worker and the real placement on a real Postgres. Hosts, builds and boots are
// stood in for (apps/testRig.ts), so nothing here says how long a VM takes there.
// Run: bun test src/apps/apart.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { K, resetConfig, setConfig } from '../config';
import * as scheduler from '../scheduler';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const USUAL = { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000, bootMaxMs: 10 * 60_000, perProcess: 4 };
const pg = intPg(4);
const rig = new Rig(pg);
let hosts: string[] = [];
let worker: typeof import('./worker');
let TUNING: typeof import('./worker').TUNING;
let platform: typeof import('./platform').platform;
let monitorPass: typeof import('./monitor').monitorPass;
let reconciler: typeof import('../reconciler');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  hosts = [rig.host, await rig.addHost(), await rig.addHost()];
  worker = await import('./worker');
  ({ TUNING } = worker);
  Object.assign(TUNING, USUAL);
  ({ platform } = await import('./platform'));
  ({ monitorPass } = await import('./monitor'));
  reconciler = await import('../reconciler');
  rig.builds.set('*', { ms: 500 });
});
afterEach(async () => {
  rig.full.clear(); rig.dark.clear(); rig.answers.clear();
  rig.boot = () => 'runs'; rig.holdDeletes = false;
  if (!DB_READY) return;
  fake(null); worker.__setAppsPauseForTests(null);
  Object.assign(TUNING, USUAL);
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
  await pg`UPDATE hosts SET disk_total_gb = 10000000 WHERE id = ANY(${hosts})`;
  await taking(hosts);
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

/** Stand in for some of the platform. */
const fake = (p: Partial<typeof platform> | null) => worker.__setAppsPlatformForTests({ runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd), ...p });
/** Another worker has the release from here on: the lease of whoever had it is over. */
async function another(d: string): Promise<void> {
  await pg`UPDATE app_deployments SET lease_owner = 'gone', lease_expires_at = now() - interval '1 second', run_at = now() WHERE id = ${d} AND run_at IS NOT NULL`;
  worker.kickApps();
}
/** These hosts take new VMs and builds, and no other does. */
async function taking(some: string[]): Promise<void> {
  rig.full.clear();
  for (const h of hosts) if (!some.includes(h)) rig.full.add(h);
  await rig.until('the hosts to say so', async () => (await pg`SELECT 1 FROM hosts WHERE id = ANY(${hosts}) AND (state = 'ready') = (id = ANY(${some}))`).length === hosts.length);
}
/** What a build leaves: the image on the host that made it, which says so, and on no other. It still runs when this is called. */
async function image(d: string): Promise<string> {
  const b = await rig.until('the build', async () => (await pg`SELECT c.host_id AS host, t.rootfs_path AS path, t.state FROM app_deployments d
    JOIN templates t ON t.id = d.template_id JOIN host_commands c ON c.payload->>'templateId' = t.id AND c.op LIKE 'template.build%' WHERE d.id = ${d}`)[0]);
  expect(b.state).toBe('building');
  const has = { templatePresence: { templates: [{ name: scheduler.templateDirFromRootfsPath(b.path), hasRootfs: true }] } };
  await pg`UPDATE hosts SET metadata = metadata || ${pg.json(has)} WHERE id = ${b.host}`;
  return b.host;
}
const vms = (app: string) => pg`SELECT v.sandbox_id AS vm, v.deployment_id AS d, s.host_id AS host FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id AND s.deleted_at IS NULL
  WHERE v.app_id = ${app} AND v.state = 'serving' ORDER BY v.created_at, v.id` as Promise<any[]>;
/** How many of the app's VMs each host runs, most first, once `n` serve. */
async function spread(app: string, n: number): Promise<number[]> {
  const on = await rig.until(`${n} VMs to serve`, async () => { const v = await vms(app); return v.length === n && v; });
  return hosts.map((h) => on.filter((v) => v.host === h).length).sort((a, b) => b - a);
}
async function live(replicas: number, extra: Record<string, unknown> = {}): Promise<{ id: string; d: string; home: string }> {
  const a = await rig.create('web:1', 'x', { replicas, ...extra });
  const home = await image(a.d);
  expect((await rig.ended(a.d)).status).toBe('live');
  return { ...a, home };
}

// As production has them. The last one spreads an organization's burst of creates, but ranks the image above that.
const EARLY = [K.SPAWN_RESERVE_BEFORE_TX, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.COLLAPSE_SPAWN_TX, K.SCHED_BURST_SPREAD_ADAPTIVE];
for (const early of [false, true]) describe(`with a create's host reserved ${early ? 'before' : 'in'} its transaction`, () => {
  beforeAll(async () => { if (DB_READY && early) for (const k of EARLY) await setConfig(k, true, 'apart-test'); });
  afterAll(async () => { if (DB_READY && early) for (const k of EARLY) await resetConfig(k, 'apart-test'); });

  dbTest('a first deploy asks for all of them at once: one on each host, though one host has the image; and of more, as many on each', async () => {
    const a = await live(3);
    expect(await spread(a.id, 3)).toEqual([1, 1, 1]);
    const first = (await vms(a.id)).map((v) => v.vm);
    await rig.call('PATCH', `/${a.id}`, { replicas: 5 });
    expect(await spread(a.id, 5)).toEqual([2, 2, 1]);
    // What runs stays where it is.
    expect((await vms(a.id)).map((v) => v.vm)).toEqual(expect.arrayContaining(first));
  });

  dbTest('it refuses nothing: where one host has room they all run there, and one with room for one more gets one', async () => {
    await taking([hosts[1]!]);
    const a = await live(3);
    expect(await spread(a.id, 3)).toEqual([3, 0, 0]);
    await taking(hosts);
    await pg`UPDATE hosts SET disk_total_gb = disk_allocated_gb + 15 WHERE id = ${hosts[0]!}`;
    await pg`UPDATE hosts SET disk_total_gb = disk_allocated_gb + 5 WHERE id = ${hosts[2]!}`;
    const b = await live(4, { disk_gb: 10 });
    expect(await spread(b.id, 4)).toEqual([3, 1, 0]);
    expect((await rig.release(b.d)).error_message).toBeNull();
  });
});

dbTest('the next deploy, while the old VMs serve: the new ones are apart from each other, wherever the old ones are', async () => {
  const a = await live(2);
  const old = (await vms(a.id)).map((v) => v.host);
  const free = hosts.filter((h) => !old.includes(h));
  expect(free).toHaveLength(1);
  // Built on the one host without a VM of the app: the image draws both there, and so would staying clear of the old ones.
  await taking(free);
  const d = await rig.deploy(a.id, 'web:2');
  expect(await image(d)).toBe(free[0]!);
  await taking(hosts);
  expect((await rig.ended(d)).status).toBe('live');
  await rig.settled(a.id);
  expect((await vms(a.id)).map((v) => v.d)).toEqual([d, d]);
  expect(await spread(a.id, 2)).toEqual([1, 1, 0]);
});

dbTest('a live app gets its second VM on another host than its first', async () => {
  const a = await live(1);
  expect((await vms(a.id)).map((v) => v.host)).toEqual([a.home]);
  await rig.call('PATCH', `/${a.id}`, { replicas: 2 });
  expect(await spread(a.id, 2)).toEqual([1, 1, 0]);
});

dbTest('a host is lost: the VM made in place of the one there goes to the host that has none, not to the one with the image', async () => {
  const a = await live(2);
  expect(await spread(a.id, 2)).toEqual([1, 1, 0]);
  const [stays, lost] = [a.home, (await vms(a.id)).find((v) => v.host !== a.home)];
  await rig.loseHost(lost.host);
  await reconciler.reconcileLostHostSandboxes(lost.vm);
  await monitorPass();
  await rig.until('another VM', async () => { const v = await vms(a.id); return v.length === 2 && v.every((x) => x.vm !== lost.vm); });
  expect((await vms(a.id)).map((v) => v.host).sort()).toEqual([stays, hosts.find((h) => h !== stays && h !== lost.host)!].sort());
});

/** Every VM that was made for release `d`, the oldest first. `gone`: it was deleted. `ended`: and its host said so. */
const made = (d: string) => pg`SELECT s.id AS vm, s.host_id AS host, s.deleted_at IS NOT NULL AS gone,
    EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = s.id AND c.op = 'sandbox.delete' AND c.status = 'done') AS ended
  FROM app_deployments d JOIN sandboxes s ON s.template_id = d.template_id WHERE d.id = ${d} ORDER BY s.created_at, s.id` as Promise<any[]>;
/** A deploy, and what becomes of its VMs on the host that built the image and on every other. */
async function deployed(replicas: number, home: ReturnType<Rig['boot']>, others: ReturnType<Rig['boot']>): Promise<{ id: string; d: string; home: string }> {
  const a = await rig.create('web:1', 'x', { replicas });
  const at = await image(a.d);
  rig.boot = (h) => (h === at ? home : others);
  return { ...a, home: at };
}
/** The next try of a live app's VM is minutes away (monitor.ts backoffMs), but not here. */
async function noWait(app: string): Promise<void> {
  await rig.until('a try to fail', async () => (await pg`UPDATE app_vms SET next_restart_at = now() WHERE app_id = ${app} AND state = 'starting' AND sandbox_id IS NULL AND next_restart_at > now() RETURNING id`)[0]);
  await monitorPass();
}

/** Something waits for a lock in the database, in a statement like this. */
const waits = (like: string) => rig.until(`${like} to wait`, async () => (await pg`SELECT 1 FROM pg_stat_activity
  WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0 AND query ILIKE ${like}`)[0]);
/** A transaction has what `lock` locks while `during` runs. `after`: what that started, and what has to wait for the lock too. */
async function locked(lock: (t: any) => Promise<unknown>, during: () => Promise<{ after: Promise<unknown> } | void>): Promise<void> {
  const t = await pg.reserve();
  let started: { after: Promise<unknown> } | void;
  try { await t`BEGIN`; await lock(t); started = await during(); } finally { await t`ROLLBACK`; t.release(); }
  await started?.after;
}

for (const [why, others] of [['cannot fetch the image', 'no image'], ['have not fetched it in time', 'fetching']] as const) describe(`the other hosts ${why}`, () => {
  const inTime = others === 'no image';
  beforeEach(() => { if (DB_READY && !inTime) TUNING.bootMaxMs = 3000; });

  dbTest(inTime ? 'a deploy goes live all the same: the VM that was to be apart is made once more, where any sandbox goes'
    : 'a deploy fails once the time to start is over, and makes no other: whether that VM has ended is not known', async () => {
    const a = await deployed(2, 'runs', others);
    expect((await rig.ended(a.d)).status).toBe(inTime ? 'live' : 'failed');
    if (inTime) expect(await spread(a.id, 2)).toEqual([2, 0, 0]);
    await rig.settled(a.id);
    const all = await made(a.d);
    expect(all.filter((v) => v.host !== a.home).map((v) => v.gone)).toEqual([true]);
    expect(all).toHaveLength(inTime ? 3 : 2);
    expect(await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id}`).toHaveLength(inTime ? 2 : 0);
  });

  dbTest('a live app gets its second VM all the same, at the next try, and another when that is lost, though that is its last', async () => {
    const a = await deployed(1, 'runs', others);
    expect((await rig.ended(a.d)).status).toBe('live');
    await rig.call('PATCH', `/${a.id}`, { replicas: 2 });
    await noWait(a.id);
    expect(await spread(a.id, 2)).toEqual([2, 0, 0]);
    const { vm } = (await vms(a.id))[1];
    await pg`UPDATE app_vms SET restarts = 3 WHERE sandbox_id = ${vm}`;
    expect((await rig.sandbox('DELETE', `/${vm}`)).status).toBeLessThan(300);
    await monitorPass();
    await rig.until('another VM', async () => { const v = await vms(a.id); return v.length === 2 && v.every((x) => x.vm !== vm); });
    expect(await spread(a.id, 2)).toEqual([2, 0, 0]);
    await rig.settled(a.id);
    expect((await made(a.d)).filter((v) => v.host !== a.home).map((v) => v.gone)).toEqual([true]);
  });
});

for (const [what, replicas, boot, answers, code, times] of [
  ['no host can fetch the image: no VM is made more than twice', 2, 'no image', {}, 'boot_failed', 2],
  ['its VMs ran, and ended: none is made again', 2, 'ran', {}, 'boot_failed', 1],
  ['the app does not answer: none is made again', 2, 'runs', { down: true }, 'health_failed', 1],
  ['the only VM of an app: it is not made again', 1, 'no image', {}, 'boot_failed', 1],
] as const) dbTest(`a deploy fails, and what it made is deleted. ${what}`, async () => {
  rig.answers.set('*', answers);
  const a = await deployed(replicas, boot, boot);
  expect(await rig.ended(a.d)).toMatchObject({ status: 'failed', error: { code } });
  await rig.settled(a.id);
  const all = await made(a.d);
  expect(all).toHaveLength(replicas * times);
  expect(all.every((v) => v.gone)).toBe(true);
});

dbTest('the second try has as long to start as any VM, from when it is made, and there is no third', async () => {
  const a = await deployed(2, 'runs', 'no image');
  let first = '';
  rig.boot = (h, vm) => (h !== a.home ? 'no image' : (first ||= vm) === vm ? 'runs' : 'fetching');
  await rig.until('the second try', async () => (await made(a.d)).length === 3);
  TUNING.bootMaxMs = 1;
  expect(await rig.ended(a.d)).toMatchObject({ status: 'failed', error: { code: 'boot_failed', message: 'the VM did not start in time' } });
  expect(await made(a.d)).toHaveLength(3);
});

describe('no VM takes the place of one that may still run', () => {
  dbTest('until its host says that it ended, none is made, whichever worker looks and whatever became of the delete', async () => {
    rig.holdDeletes = true;
    let refused = 0;
    fake({ deleteFailedVm: async (...args) => { if (refused++ < 3) throw new Error('the delete failed'); return platform.deleteFailedVm(...args); } });
    const a = await deployed(2, 'runs', 'no image');
    await rig.until('a delete to fail', async () => refused > 0);
    for (let i = 0; i < 4; i++) { await another(a.d); await Bun.sleep(150); }
    expect(await made(a.d)).toHaveLength(2);
    const lost = await rig.until('the failed VM to be deleted', async () => (await made(a.d)).find((v) => v.gone));
    // Its host fails to, and the platform calls it deleted all the same, and sends another delete.
    rig.holdDeletes = 'failed';
    await rig.until('its host to fail', async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${lost.vm} AND op = 'sandbox.delete' AND status = 'failed'`)[0]);
    rig.holdDeletes = true;
    await reconciler.reconcileDriftedTombstones();
    expect(await platform.vmEnded(lost.vm)).toBe(true);
    for (let i = 0; i < 4; i++) { await another(a.d); await Bun.sleep(150); }
    expect((await made(a.d)).map((v) => v.ended)).toEqual([false, false]);
    expect(await rig.release(a.d)).toMatchObject({ status: 'booting', error_message: expect.stringMatching(/^template materialize failed.* once this one has ended/) });
    rig.holdDeletes = false;
    expect(await rig.ended(a.d)).toMatchObject({ status: 'live', error_message: null });
    const all = await made(a.d);
    expect(all).toHaveLength(3);
    expect(all.find((v) => v.vm === lost.vm)).toMatchObject({ ended: true });
  });

  dbTest('that is not known in time: the deploy fails for what was wrong with the VM, as it does with none in its place', async () => {
    rig.holdDeletes = true;
    TUNING.bootMaxMs = 1500;
    const a = await deployed(2, 'runs', 'no image');
    expect(await rig.ended(a.d)).toMatchObject({ status: 'failed', error: { code: 'boot_failed', message: 'template materialize failed: manifest: 403 Forbidden' } });
    expect(await made(a.d)).toHaveLength(2);
  });

  // The platform boots a VM whose agent did not answer once more, on another host. Here it does that while the worker that gives
  // the VM up is held: after its last look at the VM, and at each lock it has to wait for from there until the delete is committed.
  const DELETE = '%"app_deployments" inner join "app_vms"%for update', BOOT = 'update "sandboxes" set%';
  type Held = { d: string; vm: string; goOn: () => void; boot: () => Promise<void> };
  for (const [where, kept, during] of [
    ['before it asks for the delete, and another makes the release live meanwhile', true, async ({ d, goOn, boot }) => {
      await boot(); await another(d); await rig.ended(d); goOn();
    }],
    ['at its release', true, ({ d, goOn, boot }) => locked((t) => t`SELECT 1 FROM app_deployments WHERE id = ${d} FOR UPDATE`, async () => { goOn(); await waits(DELETE); await boot(); })],
    ['at the row of that VM', true, ({ vm, goOn, boot }) => locked((t) => t`SELECT 1 FROM app_vms WHERE sandbox_id = ${vm} FOR UPDATE`, async () => { goOn(); await waits(DELETE); await boot(); })],
    ['at the VM, behind the platform', true, ({ vm, goOn, boot }) => locked((t) => t`SELECT 1 FROM sandboxes WHERE id = ${vm} FOR UPDATE`, async () => { const after = boot(); await waits(BOOT); goOn(); await waits(DELETE); return { after }; })],
    ['at the VM, before the platform', false, ({ vm, goOn, boot }) => locked((t) => t`SELECT 1 FROM sandboxes WHERE id = ${vm} FOR UPDATE`, async () => { goOn(); await waits(DELETE); const after = boot(); await waits(BOOT); return { after }; })],
    // The first statement of the delete that writes.
    ['in the delete, which is allowed and not committed', false, ({ goOn, boot }) => locked((t) => t`LOCK TABLE sandbox_secret_bindings IN EXCLUSIVE MODE`, async () => { goOn(); await waits('%sandbox_secret_bindings%'); const after = boot(); await waits(BOOT); return { after }; })],
  ] as [string, boolean, (h: Held) => Promise<void>][]) dbTest(`nor one that the platform boots elsewhere while the worker is held ${where}: ${kept ? 'that one serves, and stays' : 'it is deleted, and not booted again'}`, async () => {
    let vm = '', is = false, goOn = () => {};
    const held = new Promise<void>((r) => { goOn = r; });
    fake({
      neverUp: async (x) => { vm ||= x; return platform.neverUp(x); },
      vmState: async (x) => { const s = await platform.vmState(x); if (x === vm && !is) { is = true; await held; } return s; },
    });
    const a = await deployed(2, 'runs', 'runs');
    const failed = new Set<string>();
    rig.boot = (h, x) => (h === a.home || failed.has(x) ? 'runs' : (failed.add(x), 'no agent'));
    await rig.until('a worker to give a VM up', async () => is);
    await during({ d: a.d, vm, goOn, boot: () => reconciler.reconcileFailedColdBoots() });
    expect((await rig.ended(a.d)).status).toBe('live');
    await Bun.sleep(300);
    const all = await made(a.d);
    expect(all.filter((v) => v.gone).map((v) => v.vm)).toEqual(kept ? [] : [vm]);
    expect(all).toHaveLength(kept ? 2 : 3);
    expect(await vms(a.id)).toHaveLength(2);
    expect(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.create'`).toHaveLength(kept ? 2 : 1);
  });

  dbTest('its delete is refused once the release, its row or the VM itself is not what it was', async () => {
    const said: string[] = [];
    fake({ deleteFailedVm: async (d, v) => {
      // With no time to run at, no other worker takes the release meanwhile.
      const release = (set: any) => pg`UPDATE app_deployments SET run_at = NULL, ${set} WHERE id = ${d.id}`;
      const row = (set: any) => pg`UPDATE app_vms SET ${set} WHERE id = ${v.id}`;
      const vm = (set: any) => pg`UPDATE sandboxes SET ${set} WHERE id = ${v.sandboxId}`;
      if (!said.length) for (const [change, back] of [
        [release(pg`lease_owner = 'another'`), release(pg`lease_owner = ${d.leaseOwner}`)],
        [release(pg`lease_expires_at = now()`), release(pg`lease_expires_at = now() + interval '1 minute'`)],
        [release(pg`status = 'cancelled'`), release(pg`status = ${d.status}`)],
        [row(pg`state = 'draining'`), row(pg`state = 'starting'`)],
        [row(pg`sandbox_id = NULL`), row(pg`sandbox_id = ${v.sandboxId}`)],
        [vm(pg`state = 'provisioning'`), vm(pg`state = 'failed-start'`)],
        [vm(pg`started_at = now()`), vm(pg`started_at = NULL`)],
      ] as const) {
        await change;
        await platform.deleteFailedVm(d, v).then(() => said.push('deleted'), (e) => said.push(e.message.replace(v.sandboxId, '…')));
        await back;
      }
      return platform.deleteFailedVm(d, v);
    } });
    const a = await deployed(2, 'runs', 'no image');
    // Not looked at before all of it is as it was again.
    await rig.until('the seven', async () => said.length === 7);
    expect((await rig.ended(a.d)).status).toBe('live');
    expect(said).toEqual(Array(7).fill('VM …: it has changed since its delete was decided on, and was not deleted'));
    expect((await made(a.d)).filter((v) => v.gone)).toHaveLength(1);
  });

  dbTest('both are late, no delete works, and then they come up after all: they are the only two there ever were', async () => {
    TUNING.bootMaxMs = 1500;
    fake({ deleteVm: async () => { throw new Error('the delete failed'); } });
    const a = await deployed(2, 'fetching', 'fetching');
    await rig.until('their time to be over', async () => (await pg`SELECT 1 FROM sandboxes s JOIN app_deployments d ON d.template_id = s.template_id WHERE d.id = ${a.d} AND s.created_at < now() - interval '2 seconds'`).length >= 2);
    rig.boot = () => 'runs';
    const end = await rig.ended(a.d);
    await rig.until('both to run', async () => (await rig.vms()).filter((v) => v.state === 'running').length >= 2);
    expect(await made(a.d)).toHaveLength(2);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'boot_failed', message: 'the VM did not start in time' } });
    fake(null);
    await another(a.d);
  });
});

dbTest('start is pressed when a deploy has given up on its VMs and not made the next: there is still no third for either', async () => {
  const a = await live(2);
  // The same again: of an app that was changed since, start makes one more release.
  const d = await rig.deploy(a.id, 'web:1');
  rig.boot = () => 'no image';
  let pressed = 0;
  worker.__setAppsPauseForTests(async (at, x) => {
    if (at === 'vm:asked' && x.id === d && pressed < 2 && (await made(d)).length >= 2) { pressed++; expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200); }
  });
  expect((await rig.ended(d)).status).toBe('failed');
  expect(pressed).toBe(2);
  expect(await made(d)).toHaveLength(4);
});

dbTest('a release names a VM that serves, from the moment it is live, though the first two it made are gone', async () => {
  const lost = new Set<string>();
  rig.boot = (_, vm) => (lost.has(vm) || lost.size < 2 ? (lost.add(vm), 'no image') : 'runs');
  const a = await rig.create('web:1', 'x', { replicas: 2 });
  expect((await rig.ended(a.d)).status).toBe('live');
  const shown = (await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body.sandboxId;
  expect((await vms(a.id)).map((v) => v.vm)).toContain(shown);
  expect((await rig.app(a.id)).current_sandbox_id).toBe(shown);
  expect(lost.size).toBe(2);
});

/** mulberry32: the same seed, the same draws. */
function dice(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** More of them by hand, each with a word on how it went: APART_STORMS=30 bun test src/apps/apart.int.test.ts -t 'whatever happens'. APART_SEED: the first one's. */
const STORMS = Number(process.env.APART_STORMS ?? 4), FIRST = Number(process.env.APART_SEED ?? 1);
dbTest('whatever happens to a deploy of two VMs: never more than two at once, nor more than two made for either, and those that serve when it is live stay, one of them named by it', async () => {
  const a = await live(2);
  rig.builds.set('*', { ms: 50 });
  let serves = a.d;
  const wrong: unknown[] = [];
  for (let seed = FIRST; seed < FIRST + STORMS; seed++) {
    const roll = dice(seed), chance = (p: number) => roll() < p;
    Object.assign(TUNING, { pollMs: 30, bootMaxMs: 1200, perProcess: 10_000 });
    // A worker dies before or after any call it makes, or at any point of its work, and another has the release. What it was
    // at is never finished, or not before the storm is over. Or it was only held up, for a moment or until the other is
    // through, and goes on: most often where it gives a VM up.
    let deaths = 0, stalls = 0, stalled = 0, over = false, bury: () => void = () => {};
    const buried = new Promise<void>((r) => { bury = r; });
    const die = async (d: string): Promise<never> => { deaths++; await another(d); await buried; throw new Error('dead'); };
    const stall = async (d: string): Promise<void> => {
      stalls++; stalled++;
      await another(d);
      if (chance(0.5)) await Bun.sleep(roll() * 1000); else await rig.until('the storm to be over', async () => over);
      stalled--;
    };
    const releaseOf = async (vm: string): Promise<string> => (await pg`SELECT d.id FROM app_deployments d JOIN sandboxes s ON s.template_id = d.template_id WHERE s.id = ${vm}`)[0]!.id;
    const hit = async (d: () => string | Promise<string>, held = 0.03): Promise<void> => { if (chance(0.03)) await die(await d()); if (chance(held)) await stall(await d()); };
    const mortal = <A extends any[], R>(call: (...args: A) => Promise<R>, release: (...args: A) => string | Promise<string>, held?: number) => async (...args: A): Promise<R> => {
      await hit(() => release(...args), held);
      const r = await call(...args);
      await hit(() => release(...args));
      return r;
    };
    // Whoever dies in a transaction takes back what it did there.
    worker.__setAppsPauseForTests(async (at, x) => { if (at !== 'switch:moved') await hit(() => x.id); else if (chance(0.05)) throw new Error('dead'); });
    const fails = <A extends any[]>(del: (...args: A) => Promise<void>) => async (...args: A): Promise<void> => {
      if (chance(0.4)) throw new Error('the delete was refused');
      await del(...args);
      if (chance(0.2)) throw new Error('the answer to the delete was lost');
    };
    fake({
      createVm: mortal(platform.createVm, (_, d) => d.id), vmState: mortal(platform.vmState, releaseOf), hostEndedVm: mortal(platform.hostEndedVm, releaseOf),
      neverUp: mortal(platform.neverUp, releaseOf), probe: mortal(platform.probe, releaseOf),
      deleteVm: mortal(fails(platform.deleteVm), (_, vm) => releaseOf(vm), 0.3), deleteFailedVm: mortal(fails(platform.deleteFailedVm), (d) => d.id, 0.3),
    });
    // Each VM runs, fails to, or ran and ended: at once, late, or when it is too late. One that is booted once more mostly runs.
    const fates = new Map<string, { at: number; what: ReturnType<Rig['boot']> }>();
    rig.boot = (h, vm) => {
      const boot = `${vm} on ${h}`, once = [...fates.keys()].some((k) => k.startsWith(vm));
      if (!fates.has(boot)) fates.set(boot, { at: Date.now() + roll() * (chance(0.2) ? 3000 : 400), what: chance(once ? 0.8 : 0.5) ? 'runs' : chance(0.6) ? 'no agent' : chance(0.9) ? 'no image' : 'ran' });
      const f = fates.get(boot)!;
      return Date.now() < f.at ? 'fetching' : f.what;
    };

    const d = await rig.deploy(a.id, 'web:1');
    let settled = false, most = 0, presses = 0;
    let first: string[] | null = null;
    const serving = async () => (await vms(a.id)).map((v) => v.vm).sort();
    const watch = (async () => {
      while (!settled) {
        most = Math.max(most, (await made(d)).filter((v) => !v.ended).length);
        if (!first && (await rig.release(d)).status === 'live') first = await serving();
        await Bun.sleep(3);
      }
    })();
    const passes: Promise<void>[] = [];
    const storm = (async () => {
      while (!over) {
        rig.holdDeletes = chance(0.3) || (chance(0.4) && 'failed');
        await reconciler.reconcileDriftedTombstones();
        // It boots some of the failed ones on another host, whatever the workers are at.
        if (chance(0.5)) passes.push(reconciler.reconcileFailedColdBoots());
        if (chance(0.3)) { presses++; await rig.call('POST', `/${a.id}/start`); }
        // The one that is at work goes on beside another. And what waits for longer after an error does not here.
        if (chance(0.1)) await another(d);
        await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${d} AND run_at > now() + interval '1 second'`;
        await Bun.sleep(20 + roll() * 150);
      }
    })();
    const end = await rig.ended(d);
    over = true;
    await storm;
    await Promise.all(passes);
    await rig.until('those held up to go on', async () => stalled === 0);
    await Bun.sleep(200);
    rig.holdDeletes = false; rig.boot = () => 'runs';
    fake(null); worker.__setAppsPauseForTests(null);
    bury();
    for (const r of await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id} AND run_at IS NOT NULL`) await another(r.id);
    await rig.until('two VMs to serve and no other to be left', async () => (await vms(a.id)).length === 2 && (await rig.vms()).length === 2);
    settled = true;
    await watch;

    if (end.status === 'live') serves = d;
    const now = await vms(a.id), named = (await rig.call('GET', `/${a.id}/deployments/${serves}`)).body.sandboxId, all = (await made(d)).length;
    const booted = Number((await pg`SELECT count(*) AS n FROM host_commands c JOIN sandboxes s ON s.id = c.sandbox_id JOIN app_deployments d ON d.template_id = s.template_id WHERE d.id = ${d} AND c.op = 'sandbox.create'`)[0]!.n);
    const went = { seed, end: end.status, why: end.error?.message, deaths, stalls, presses, made: all, booted, most };
    if (process.env.APART_STORMS) console.log(`storm ${JSON.stringify(went)}`);
    if (most > 2 || all > 4 || now.some((v) => v.d !== serves) || !now.some((v) => v.vm === named) || (first && String(first) !== String(await serving()))) wrong.push({ ...went, serves, named, first, now });
  }
  expect(wrong).toEqual([]);
}, 60_000 + STORMS * 5000);

dbTest('every other sandbox is placed as ever, where the image is: an app\'s only VM, the VM of a release command, one somebody makes', async () => {
  const asked = spyOn(scheduler, 'reserveHost');
  let made = '';
  try {
    rig.ran = [];
    const a = await rig.createWithCmd('web:1', 'x', ['migrate']);
    const home = await image(a.d);
    expect((await rig.ended(a.d)).status).toBe('live');
    const [t] = await pg`SELECT template_id AS id FROM app_deployments WHERE id = ${a.d}`;
    made = (await rig.sandbox('POST', '/', { template: t!.id })).body.id;
    const at = await pg`SELECT host_id FROM sandboxes WHERE id = ANY(${[rig.ran[0]!.sandboxId, (await vms(a.id))[0].vm, made]})`;
    expect(at.map((s) => s.host_id)).toEqual([home, home, home]);
    expect(asked.mock.calls.map(([req]) => req.burstSpread ?? null)).toEqual([null, null, null]);
  } finally {
    asked.mockRestore();
    await rig.sandbox('DELETE', `/${made}`);
  }
});
