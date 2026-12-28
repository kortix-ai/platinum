// The VMs of one app on different hosts (scheduler.ts KEPT APART), so that a host
// that dies takes as few of them as can be: over the real routes, the real deploy
// worker and the real placement on a real Postgres. Hosts, builds and boots are
// stood in for (apps/testRig.ts), so nothing here says how long a VM takes there.
// Run: bun test src/apps/apart.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { K, resetConfig, setConfig } from '../config';
import * as scheduler from '../scheduler';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let hosts: string[] = [];
let monitorPass: typeof import('./monitor').monitorPass;
let reconciler: typeof import('../reconciler');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  hosts = [rig.host, await rig.addHost(), await rig.addHost()];
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
  reconciler = await import('../reconciler');
  rig.builds.set('*', { ms: 500 });
});
afterEach(async () => {
  rig.full.clear(); rig.dark.clear();
  if (!DB_READY) return;
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
  await pg`UPDATE hosts SET disk_total_gb = 10000000 WHERE id = ANY(${hosts})`;
  await taking(hosts);
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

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
