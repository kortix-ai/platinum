// An app on several VMs: laid out, replaced, stopped, restarted and given up,
// with the real routes over a real Postgres (apps/testRig.ts). No route sets
// apps.replicas yet, so the tests do.
// Run: bun test src/apps/vms.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
let HEALTH: typeof import('./monitor').HEALTH;
let platform: typeof import('./platform').platform;
let fake: typeof import('./worker').__setAppsPlatformForTests;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  fake = worker.__setAppsPlatformForTests;
  ({ monitorPass, HEALTH } = await import('./monitor'));
  ({ platform } = await import('./platform'));
});
afterEach(async () => {
  rig.answers.clear(); rig.holdBoots = false;
  if (!DB_READY) return;
  fake(null);
  // A test that failed leaves its app. Each later one would wait 45 s for those VMs to go, and fail too.
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) {
    await rig.call('DELETE', `/${id}`); await rig.settled(id, 10_000).catch(() => {});
  }
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const at = (ms: number) => new Date(Date.now() + ms);
const rows = (id: string) => pg`SELECT v.*, s.state AS vm FROM app_vms v LEFT JOIN sandboxes s ON s.id = v.sandbox_id AND s.deleted_at IS NULL WHERE v.app_id = ${id} ORDER BY v.created_at, v.id` as Promise<any[]>;
const serving = async (id: string) => (await rows(id)).filter((v) => v.state === 'serving').map((v) => v.sandbox_id as string);
const want = (id: string, n: number) => pg`UPDATE apps SET replicas = ${n} WHERE id = ${id}`;
/** Every row serves, there are `n`, and each VM the organization has is one of them. */
const settled = (id: string, n: number) => rig.until(`${n} VMs to serve and no other to be left`, async () => {
  const all = await rows(id);
  return all.length === n && all.every((v) => v.state === 'serving' && v.vm === 'running') && (await rig.vms()).length === n;
});
/** A live app on `n` VMs. */
async function live(release: string, n: number): Promise<{ id: string; slug: string; d: string }> {
  const a = await rig.create('web:1', release);
  expect((await rig.ended(a.d)).status).toBe('live');
  if (n > 1) { await want(a.id, n); await monitorPass(); }
  await settled(a.id, n);
  return a;
}
const remove = async (id: string) => {
  await rig.call('DELETE', `/${id}`); await rig.settled(id);
  expect(await rows(id)).toEqual([]);
  expect(await rig.vms()).toEqual([]);
};
/** What these releases have left to do is due now, and the worker, which may sleep for up to a minute, is told. */
const due = async (which: ReturnType<typeof pg>) => { await pg`UPDATE app_deployments SET run_at = now() WHERE ${which} AND run_at IS NOT NULL`; (await import('./worker')).kickApps(); };
const releases = async (id: string) => Number((await pg`SELECT count(*) AS n FROM app_deployments WHERE app_id = ${id}`)[0]!.n);

describe('as many VMs as the app wants', () => {
  dbTest('more are added and fewer kept without a release; of too many the unhealthy one goes first', async () => {
    const a = await live('x', 3);
    expect(await releases(a.id)).toBe(1);
    expect((await rig.templates())).toHaveLength(1);
    const [first, second, third] = await serving(a.id);
    await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${first!}`;
    await want(a.id, 2);
    const { makeDue } = await import('./deploys');
    await makeDue(a.d);
    await settled(a.id, 2);
    expect(await serving(a.id)).toEqual([second!, third!]);
    // What control planes from before app_vms go by names one that serves.
    expect([second, third]).toContain((await rig.app(a.id)).current_sandbox_id);
    expect((await rig.visit(a.slug)).status).toBe(200);
    await remove(a.id);
  });

  dbTest('fewer are kept, on as many hosts as can be: the unhealthy one goes first, then one by one the newest on the host that has the most', async () => {
    const a = await live('x', 5);
    const vms = await serving(a.id);
    // All came up on one host. Say they run on three.
    const [second, third] = [await rig.addHost(), await rig.addHost()];
    rig.full.add(second).add(third);
    await Promise.all([rig.host, rig.host, second, third, third].map((h, i) => pg`UPDATE sandboxes SET host_id = ${h} WHERE id = ${vms[i]!}`));
    await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${vms[2]!}`;
    await want(a.id, 2);
    const { makeDue } = await import('./deploys');
    await makeDue(a.d);
    await settled(a.id, 2);
    expect(await serving(a.id)).toEqual([vms[0]!, vms[3]!]);
    await remove(a.id);
  });

  dbTest('a deploy makes them all before the first is asked for, and leaves none of the old', async () => {
    const a = await live('v1', 3);
    const old = await serving(a.id);
    rig.holdBoots = true;
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    await rig.until('three more', async () => (await rows(a.id)).filter((v) => v.sandbox_id).length === 6);
    expect(await serving(a.id)).toEqual(old);
    expect(old).toContain((await rig.visit(a.slug)).body.replace('sandbox ', ''));
    rig.holdBoots = false;
    expect((await rig.ended(d)).status).toBe('live');
    await settled(a.id, 3);
    expect((await serving(a.id)).filter((v) => old.includes(v))).toEqual([]);
    await remove(a.id);
  });

  dbTest('one VM of three that cannot be made ends the deploy; the old release serves on with all of its own', async () => {
    const a = await live('v1', 3);
    const old = await serving(a.id);
    const { Refused } = await import('./platform');
    let made = 0;
    fake({ createVm: async (...args) => { if (++made === 3) throw new Refused('quota', 'your pool is full'); return platform.createVm(...args); } });
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    const end = await rig.ended(d);
    expect([end.status, end.error.code]).toEqual(['failed', 'quota']);
    await rig.settled(a.id);
    await settled(a.id, 3);
    expect(await serving(a.id)).toEqual(old);
    expect((await rig.app(a.id)).current_deployment_id).toBe(a.d);
    await remove(a.id);
  });

  dbTest('no room for another: it keeps what it has, says so, and tries only so often', async () => {
    const a = await live('x', 2);
    const { Refused } = await import('./platform');
    let tries = 0;
    fake({ createVm: async () => { tries++; throw new Refused('quota', 'your pool is full'); } });
    await want(a.id, 3);
    for (let i = 1; i <= HEALTH.maxRecoveries; i++) {
      await monitorPass();
      await rig.until(`try ${i} to be written down`, async () => (await rows(a.id)).some((v) => v.restarts === i));
      await monitorPass(); await Bun.sleep(150); // the next is not due yet
      expect(tries).toBe(i);
      await pg`UPDATE app_vms SET next_restart_at = now() WHERE app_id = ${a.id} AND state = 'starting'`;
    }
    await monitorPass(); await Bun.sleep(300);
    expect(tries).toBe(HEALTH.maxRecoveries);
    expect(await serving(a.id)).toHaveLength(2);
    expect((await rows(a.id)).find((v) => v.state === 'starting')).toMatchObject({ error: 'your pool is full', sandbox_id: null });
    expect((await rig.call('GET', `/${a.id}`)).body.state).toBe('degraded');
    // Its owner acts: it is tried again, and there is room.
    fake(null);
    await rig.call('POST', `/${a.id}/start`);
    await settled(a.id, 3);
    await remove(a.id);
  });
});

describe('one VM of several', () => {
  dbTest('lost, it is made again in its place: no release, and the others are not touched', async () => {
    const a = await live('x', 3);
    const [lost, ...others] = await serving(a.id);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(lost);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${lost!}`;
    await monitorPass();
    expect(others).toContain((await rig.app(a.id)).current_sandbox_id);
    await settled(a.id, 3);
    const now = await serving(a.id);
    expect(now).toEqual(expect.arrayContaining(others));
    expect(now).not.toContain(lost!);
    expect(await releases(a.id)).toBe(1);
    expect(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ANY(${others}) AND op <> 'sandbox.create'`).toHaveLength(0);
    await remove(a.id);
  });

  dbTest('sick for a minute, it alone is restarted', async () => {
    const a = await live('x', 2);
    const [sick, well] = await serving(a.id);
    const { __setMonitorPlatformForTests } = await import('./monitor');
    __setMonitorPlatformForTests({ probe: async (vm, o) => (vm === sick ? { kind: 'answered', status: 500 } : platform.probe(vm, o)) });
    try {
      await monitorPass(at(0)); await monitorPass(at(61_000));
      expect((await rig.call('GET', `/${a.id}`)).body.state).not.toBe('running');
      const stops = await pg`SELECT sandbox_id FROM host_commands WHERE sandbox_id = ANY(${[sick!, well!]}) AND op = 'sandbox.stop'`;
      expect(stops.map((s) => s.sandbox_id)).toEqual([sick]);
    } finally { __setMonitorPlatformForTests(null); }
    await rig.until('it to be down', async () => (await rows(a.id)).some((v) => v.vm === 'stopped'));
    await monitorPass(at(62_000));
    await settled(a.id, 2);
    await monitorPass(at(63_000));
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    await remove(a.id);
  });

  dbTest('that cannot be deleted stays a row, and says how often it was tried; no rollback takes it back', async () => {
    const a = await live('v1', 2);
    const old = await serving(a.id);
    fake({ deleteVm: async (d, vm) => { if (vm === old[0]) throw new Error('the host said no'); return platform.deleteVm(d, vm); } });
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    expect((await rig.ended(d)).status).toBe('live');
    const stuck = await rig.until('a failed delete', async () => (await rows(a.id)).find((v) => v.delete_failures > 0));
    expect(stuck).toMatchObject({ sandbox_id: old[0], state: 'draining', error: 'the host said no' });
    const back = (await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id;
    expect((await rig.ended(back)).status).toBe('live');
    expect((await serving(a.id)).filter((v) => old.includes(v))).toEqual([]);
    fake(null);
    await due(pg`app_id = ${a.id}`);
    await settled(a.id, 2);
    await remove(a.id);
  });
});

describe('what the owner does, with several VMs', () => {
  dbTest('stop stops all, start starts all, and a restart takes them down one at a time', async () => {
    const a = await live('x', 3);
    const vms = await serving(a.id);
    expect((await rig.call('POST', `/${a.id}/stop`)).body.state).toBe('stopped');
    await rig.until('all to stop', async () => (await rows(a.id)).every((v) => v.vm === 'stopped'));
    await monitorPass(at(3600_000));
    expect((await rows(a.id)).every((v) => v.vm === 'stopped')).toBe(true);
    expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
    await settled(a.id, 3);
    await monitorPass();
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    expect(await serving(a.id)).toEqual(vms);

    const stopped = () => pg`SELECT count(DISTINCT sandbox_id)::int AS n FROM host_commands WHERE sandbox_id = ANY(${vms}) AND op = 'sandbox.stop'`.then((r) => r[0]!.n);
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${vms})`;
    let mostDown = 0, looking = true;
    const looks = (async () => { while (looking) { mostDown = Math.max(mostDown, (await rows(a.id)).filter((v) => v.vm !== 'running').length); await Bun.sleep(5); } })();
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
    for (let i = 1; i <= 3; i++) {
      await rig.until(`${i} to have been restarted`, async () => await stopped() >= i && (await rows(a.id)).every((v) => v.vm === 'running'));
      expect(await stopped()).toBe(i);
      await monitorPass();
    }
    looking = false; await looks;
    expect(mostDown).toBe(1);
    await rig.until('it to be healthy', async () => { await monitorPass(); return (await rows(a.id)).every((v) => v.health === 'healthy' && v.detail === null); });
    await remove(a.id);
  });
});

describe('a VM that is not there when it is needed', () => {
  dbTest('stopped while it is given more: none of them is left running, and the next start makes them', async () => {
    const a = await live('x', 1);
    const vms = await serving(a.id);
    rig.holdBoots = true;
    await want(a.id, 3); await monitorPass();
    await rig.until('two more on their way', async () => (await rows(a.id)).filter((v) => v.sandbox_id).length === 3);
    expect((await rig.call('POST', `/${a.id}/stop`)).body.state).toBe('stopped');
    rig.holdBoots = false;
    await rig.until('only the stopped one to be left', async () => { const l = await rig.vms(); return l.length === 1 && l[0].id === vms[0] && l[0].state === 'stopped' && (await rows(a.id)).length === 1; });
    await rig.call('POST', `/${a.id}/start`);
    await settled(a.id, 3);
    await remove(a.id);
  });

  dbTest('one that died while it waited for the others is never switched to', async () => {
    const a = await live('v1', 2);
    const old = await serving(a.id);
    // The second takes its time to answer; the first dies meanwhile.
    let slow: string | undefined;
    fake({ probe: async (vm, o) => (old.includes(vm) || (slow ??= vm) !== vm ? platform.probe(vm, o) : { kind: 'answered', status: 503 }) });
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    const ready = await rig.until('one to be ready', async () => (await rows(a.id)).find((v) => v.state === 'ready'));
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${ready.sandbox_id}`;
    fake(null);
    const end = await rig.ended(d);
    expect([end.status, end.error.code]).toEqual(['failed', 'boot_failed']);
    await settled(a.id, 2);
    expect(await serving(a.id)).toEqual(old);
    await remove(a.id);
  });
});

describe('which VM a visitor reaches', () => {
  const fresh = () => Bun.sleep(1050); // past the route cache
  const visits = async (slug: string, n: number) => {
    const to = new Map<string, number>();
    for (let i = 0; i < n; i++) { const r = await rig.visit(slug); const vm = r.status === 200 ? r.body.replace('sandbox ', '') : String(r.status); to.set(vm, (to.get(vm) ?? 0) + 1); }
    return to;
  };

  dbTest('each of them gets its share; one that fails its check or is gone gets none', async () => {
    const a = await live('x', 3);
    const vms = await serving(a.id);
    await fresh();
    const all = await visits(a.slug, 90);
    expect([...all.keys()].sort()).toEqual([...vms].sort());
    for (const n of all.values()) expect(n).toBeGreaterThan(10);

    await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${vms[0]!}`;
    await fresh();
    expect([...(await visits(a.slug, 40)).keys()].sort()).toEqual([vms[1]!, vms[2]!].sort());
    // Two of three fail: that is no longer one bad VM, and all of them are used.
    await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${vms[1]!}`;
    await fresh();
    expect((await visits(a.slug, 60)).size).toBe(3);
    // One that is down is out, however the others are.
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${vms[2]!}`;
    await fresh();
    expect([...(await visits(a.slug, 40)).keys()].sort()).toEqual([vms[0]!, vms[1]!].sort());
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${vms[2]!}`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${vms[1]!}`;
    await fresh();
    expect([...(await visits(a.slug, 40)).keys()]).not.toContain(vms[1]!);
    await remove(a.id);
  });

  dbTest('of several, none of which serves, no visitor is sent to the one the app\'s row still names', async () => {
    const a = await live('x', 2), n = rig.seen.length;
    const { current_sandbox_id: was } = await rig.app(a.id);
    // Before anyone makes others: the worker is held.
    const { TUNING } = await import('./worker');
    TUNING.perProcess = 0;
    await Bun.sleep(150);
    await pg`UPDATE app_vms SET state = 'draining', drain_until = now() + interval '1 hour' WHERE app_id = ${a.id}`;
    await Bun.sleep(1050);
    expect([(await rig.visit(a.slug)).status, rig.seen.length - n]).toEqual([503, 0]);
    const { refreshAppState } = await import('./state');
    expect([(await rig.app(a.id)).current_sandbox_id, await refreshAppState(a.id)]).toEqual([was, 'degraded']);
    await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE app_id = ${a.id}`;
    TUNING.perProcess = 4;
    await remove(a.id);
  });

  dbTest('a restart of both VMs answers every visitor', async () => {
    const a = await live('x', 2);
    const vms = await serving(a.id);
    let going = true;
    const got: string[] = [];
    const visitor = (async () => { while (going) { got.push(String((await rig.visit(a.slug)).status)); await Bun.sleep(5); } })();
    await rig.call('POST', `/${a.id}/restart`);
    await rig.until('both to have been restarted', async () => {
      await monitorPass();
      return (await pg`SELECT count(DISTINCT sandbox_id)::int AS n FROM host_commands WHERE sandbox_id = ANY(${vms}) AND op = 'sandbox.start' AND status = 'done'`)[0]!.n === 2
        && (await rows(a.id)).every((v) => v.health === 'healthy' && v.detail === null);
    });
    going = false; await visitor;
    expect(got.length).toBeGreaterThan(20);
    expect(got.filter((s) => s !== '200')).toEqual([]);
    await remove(a.id);
  });

  dbTest('a release moves every visitor to its own VMs, and drops none', async () => {
    const a = await live('v1', 2);
    let going = true;
    const got: { status: number; body: string }[] = [];
    const visitor = (async () => { while (going) { got.push(await rig.visit(a.slug)); await Bun.sleep(5); } })();
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    expect((await rig.ended(d)).status).toBe('live');
    const now = await serving(a.id);
    going = false; await visitor;
    expect(got.filter((r) => r.status !== 200)).toEqual([]);
    await fresh();
    expect([...(await visits(a.slug, 40)).keys()].sort()).toEqual([...now].sort());
    await settled(a.id, 2);
    await remove(a.id);
  });
});

describe('the very next visitor', () => {
  /** Every name of the app is warm: what is asked next is answered from what this process, and another, hold. */
  const names = async (a: { id: string; slug: string }) => {
    const { proxySandboxRequest } = await import('../sandboxProxy'), { appHost } = await import('../appDomain');
    const own = `www-${rig.slug()}.example.com`;
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${`dom_${own}`}, ${a.id}, ${rig.org}, ${own}, 'token', 'verified', now())`;
    const get = async (host: string) => { const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } })); return r.status === 200 ? (await r.text()).replace('sandbox ', '') : String(r.status); };
    return { hosts: [appHost(a.slug), own], here: async (n: number) => {
      const to = new Set<string>();
      for (let i = 0; i < n; i++) for (const h of [appHost(a.slug), own]) to.add(await get(h));
      return [...to].sort();
    } };
  };

  dbTest('is sent to what serves now: after fewer VMs, a release, a VM that fails its check and one that is made again', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor');
    const a = await live('x', 3), n = await names(a);
    const vms = await serving(a.id);
    expect(await n.here(40)).toEqual([...vms].sort());
    // Fewer. The write is waited for, and nothing else.
    await want(a.id, 2); await monitorPass();
    const two = await rig.until('one to drain', async () => { const s = await serving(a.id); return s.length === 2 && s; });
    expect(await n.here(20)).toEqual([...two].sort());
    // Sick for a minute.
    const sick = two[1]!;
    __setMonitorPlatformForTests({ probe: async (id: string) => (id === sick ? { kind: 'answered', status: 500 } : { kind: 'answered', status: 200 }) as any });
    try {
      await monitorPass();
      expect(await n.here(20)).toEqual([two[0]!]);
      // Gone: another in its place.
      await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sick}`;
      __setMonitorPlatformForTests({ probe: async () => ({ kind: 'answered', status: 200 }) as any });
      await monitorPass();
      const now = await rig.until('another', async () => { const s = await serving(a.id); return s.length === 2 && s; });
      expect(now).not.toContain(sick);
      expect(await n.here(20)).toEqual([...now].sort());
      // A release.
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'y' } } })).body.deployment.id;
      expect((await rig.ended(d)).status).toBe('live');
      const next = await n.here(20);
      expect(next).toEqual([...await serving(a.id)].sort());
      expect(next.filter((v) => now.includes(v))).toEqual([]);
    } finally { __setMonitorPlatformForTests(null); }
    await remove(a.id);
  });

  for (const told of [true, false]) dbTest(`of another process ${told ? 'too, once it is told' : 'within a second, when nothing told it'}`, async () => {
    const a = await live('x', 2), n = await names(a);
    const p = Bun.spawn(['bun', `${import.meta.dir}/proxy.fixture.ts`, told ? 'told' : 'not told'], { env: { ...process.env }, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    const reader = p.stdout.getReader(); let buf = '';
    const line = async (): Promise<string> => { for (;;) { const i = buf.indexOf('\n'); if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.startsWith('@')) return l.slice(1); continue; } const r = await reader.read(); if (r.done) throw new Error('it ended'); buf += new TextDecoder().decode(r.value); } };
    const there = async (k: number) => { p.stdin.write(JSON.stringify({ hosts: n.hosts, n: k }) + '\n'); p.stdin.flush(); return (JSON.parse(await line()) as string[]).map((v) => v.replace('sandbox ', '')).sort(); };
    const { installAccessChangeWake } = await import('./accessChange');
    try {
      expect(await line()).toBe('ready');
      if (told) installAccessChangeWake({ onDbWake: () => () => {}, publishDbWake: (channel, d) => void pg`SELECT pg_notify(${channel}, ${JSON.stringify({ from: 'here', d })})`.catch(() => {}) });
      const was = await serving(a.id);
      expect(await there(20)).toEqual([...was].sort());
      await want(a.id, 1); await monitorPass();
      const [left] = await rig.until('one', async () => { const s = await serving(a.id); return s.length === 1 && s; });
      const from = Date.now();
      await rig.until('it to follow', async () => (await there(10)).join() === left, 3000);
      expect(Date.now() - from).toBeLessThan(told ? 500 : 1400);
      expect(await there(20)).toEqual([left!]);
    } finally { p.kill(); await p.exited; installAccessChangeWake({ onDbWake: () => () => {}, publishDbWake: () => {} }); }
    await remove(a.id);
  });
});

describe('by a hostname of the customer\'s own', () => {
  const fresh = () => Bun.sleep(1050); // past the route cache
  const named = async (id: string): Promise<string> => {
    const host = `www-${rig.slug()}.example.com`;
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${`dom_${host}`}, ${id}, ${rig.org}, ${host}, 'token', 'verified', now())`;
    return host;
  };
  const visit = async (host: string, init: RequestInit = {}) => {
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const r = await proxySandboxRequest(new Request(`http://${host}/`, { ...init, headers: { host } }));
    return { status: r.status, body: await r.text() };
  };
  const reached = async (host: string, n: number) => {
    const to = new Set<string>();
    for (let i = 0; i < n; i++) { const r = await visit(host); to.add(r.status === 200 ? r.body.replace('sandbox ', '') : String(r.status)); }
    return [...to].sort();
  };

  dbTest('the same VMs answer as by the app\'s own name: each in turn, never one that fails its check, is gone or cannot be reached', async () => {
    const a = await live('x', 3);
    const host = await named(a.id);
    const vms = await serving(a.id);
    expect(await reached(host, 60)).toEqual([...vms].sort());
    await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${vms[0]!}`;
    await fresh();
    expect(await reached(host, 40)).toEqual([vms[1]!, vms[2]!].sort());
    await pg`UPDATE app_vms SET unhealthy_since = NULL WHERE sandbox_id = ${vms[0]!}`;

    // A host that refuses: the other VMs answer, and the request is told the customer's name wherever it goes.
    const id = `${rig.host}_named`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at) VALUES (${id}, 'fr-par', 'tz', '127.0.0.77', 'ready', 1, 1, 1, now(), now())`;
    await pg`UPDATE sandboxes SET host_id = ${id} WHERE id = ${vms[1]!}`;
    await fresh();
    const n = rig.seen.length;
    expect(await reached(host, 40)).toEqual([vms[0]!, vms[2]!].sort());
    expect(new Set(rig.seen.slice(n).map((s) => s.forwardedHost))).toEqual(new Set([host]));
    await pg`UPDATE sandboxes SET host_id = ${rig.host} WHERE id = ${vms[1]!}`; await pg`DELETE FROM hosts WHERE id = ${id}`;
    await remove(a.id);
  });

  dbTest('it answers, and earns a certificate, for as long as one of the VMs is there', async () => {
    const { customDomainTlsAllowed } = await import('../sandboxProxy');
    const a = await live('x', 2);
    const host = await named(a.id);
    const [first, second] = await serving(a.id);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(first);
    // The one the app's own row names is gone, and nothing has put that right yet.
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${first!}`;
    await fresh();
    expect(await reached(host, 10)).toEqual([second!]);
    expect(await customDomainTlsAllowed(host)).toBe(true);
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${second!}`;
    await fresh();
    expect((await visit(host)).status).toBe(503);
    expect(await customDomainTlsAllowed(host)).toBe(false);
    await pg`UPDATE sandboxes SET deleted_at = NULL WHERE id = ANY(${[first!, second!]})`;

    await remove(a.id);
  });
});

describe('a worker that comes late', () => {
  dbTest('stalled past its lease, to a release that was cancelled and given back: it makes neither a row nor a VM', async () => {
    const a = await live('v1', 2);
    const { __setAppsPauseForTests: pauseAt } = await import('./worker');
    for (const point of ['boot:begun', 'vm:asked'] as const) {
      let stalled = false, go: () => void = () => {};
      const wake = new Promise<void>((r) => { go = r; });
      pauseAt(async (at, d) => { if (at === point && !stalled && d.appId === a.id) { stalled = true; await wake; } });
      // Its renewals stop with it.
      await pg`CREATE OR REPLACE FUNCTION rig_no_renew() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.lease_owner = OLD.lease_owner AND NEW.lease_expires_at > OLD.lease_expires_at THEN RETURN NULL; END IF; RETURN NEW; END $$`;
      await pg`CREATE TRIGGER rig_no_renew BEFORE UPDATE ON app_deployments FOR EACH ROW EXECUTE FUNCTION rig_no_renew()`;
      try {
        const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: point } } })).body.deployment.id;
        await rig.until(`the worker to stall at ${point}`, async () => stalled);
        expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBeLessThan(300);
        await rig.until('another worker to have given it back', async () => { const r = await rig.release(d); return r.vm_retired_at && !r.run_at && r; });
        go();
        await Bun.sleep(700);
        expect((await rows(a.id)).filter((v) => v.deployment_id === d)).toEqual([]);
        expect(await rig.vms()).toHaveLength(2);
      } finally { go(); pauseAt(null); await pg`DROP TRIGGER rig_no_renew ON app_deployments`; await pg`DROP FUNCTION rig_no_renew()`; }
    }
    await settled(a.id, 2);
    await remove(a.id);
  });

  dbTest('one that finds a VM unwell does not delete it once another put it in service', async () => {
    const a = await live('x', 1);
    const [first] = await serving(a.id);
    // Its look at the second VM ends badly, long after another worker's went well.
    let hung: string | undefined, go: () => void = () => {};
    const wake = new Promise<void>((r) => { go = r; });
    fake({ probe: async (vm, o) => {
      if (vm !== first && !hung) { hung = vm; await wake; return { kind: 'answered', status: 503 }; }
      return platform.probe(vm, o);
    } });
    const { TUNING } = await import('./worker');
    const was = TUNING.healthMaxMs;
    TUNING.healthMaxMs = 0;
    try {
      await want(a.id, 2); await monitorPass();
      await rig.until('a look at the second', async () => hung);
      await pg`UPDATE app_deployments SET lease_expires_at = now() - interval '1 second', lease_owner = 'gone' WHERE id = ${a.d}`;
      await monitorPass();
      await settled(a.id, 2);
      go();
      await Bun.sleep(400);
      expect(await serving(a.id)).toEqual([first!, hung!]);
      expect(await rig.vms()).toHaveLength(2);
    } finally { TUNING.healthMaxMs = was; go(); }
    await remove(a.id);
  });
});

describe('a VM given up for another', () => {
  dbTest('one that never ran is deleted, and what recovery it had left goes with its place', async () => {
    const a = await live('x', 2);
    const [bad, well] = await serving(a.id);
    const { __setMonitorPlatformForTests } = await import('./monitor');
    __setMonitorPlatformForTests({ startVm: async () => ({ status: 409, body: { code: 'sandbox_not_startable', error: 'it never ran' }, retryAfterS: null }) as any });
    try {
      await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${bad!}`;
      await pg`UPDATE app_vms SET restarts = 3 WHERE sandbox_id = ${bad!}`;
      await monitorPass();
    } finally { __setMonitorPlatformForTests(null); }
    await settled(a.id, 2);
    const now = await rows(a.id);
    expect(now.map((v) => v.sandbox_id)).not.toContain(bad!);
    expect(now.find((v) => v.sandbox_id !== well)).toMatchObject({ restarts: 4 });
    await remove(a.id);
  });

  dbTest('with twenty that cannot be deleted no other is made in its place, until they are gone', async () => {
    const a = await live('x', 2);
    const [lost, there] = await serving(a.id);
    await pg`INSERT INTO app_vms (id, app_id, deployment_id, state, drain_until, delete_failures)
             SELECT 'avm_stuck' || i || ${a.id}, ${a.id}, ${a.d}, 'draining', now() + interval '1 hour', 1 FROM generate_series(1, 20) i`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${lost!}`;
    await monitorPass(); await Bun.sleep(300); await monitorPass();
    expect((await rows(a.id)).filter((v) => v.state !== 'draining').map((v) => v.sandbox_id)).toEqual([there]);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(there);
    await pg`DELETE FROM app_vms WHERE app_id = ${a.id} AND delete_failures > 0`;
    await monitorPass();
    await settled(a.id, 2);
    await remove(a.id);
  });

  dbTest('each try has its whole time to boot, however long ago the first was', async () => {
    const a = await live('x', 1);
    const { TUNING } = await import('./worker');
    const was = TUNING.bootMaxMs;
    let tries = 0;
    fake({ createVm: async (...args) => { const vm = await platform.createVm(...args); if (++tries === 1) await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${vm}`; return vm; } });
    TUNING.bootMaxMs = 1500;
    try {
      await want(a.id, 2); await monitorPass();
      await rig.until('the first try to fail', async () => (await rows(a.id)).some((v) => v.restarts === 1));
      await Bun.sleep(1600); // the wait before the next is longer than a boot may take
      rig.holdBoots = true;
      await pg`UPDATE app_vms SET next_restart_at = now() WHERE app_id = ${a.id} AND state = 'starting'`;
      await monitorPass();
      await rig.until('the second try', async () => tries === 2);
      await Bun.sleep(300);
      expect((await rows(a.id)).find((v) => v.state === 'starting')).toMatchObject({ restarts: 1 });
      rig.holdBoots = false;
      await settled(a.id, 2);
      expect(tries).toBe(2);
    } finally { TUNING.bootMaxMs = was; }
    await remove(a.id);
  });
});

describe('many VMs to look at', () => {
  dbTest('all are asked at once, and few are at work in the database meanwhile', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor');
    const all = [await rig.create('web:1', 'a'), await rig.create('web:1', 'b'), await rig.create('web:1', 'c')];
    for (const a of all) { await rig.ended(a.d); await want(a.id, 5); }
    await monitorPass();
    await rig.until('fifteen', async () => (await pg`SELECT 1 FROM app_vms v JOIN apps a ON a.id = v.app_id WHERE a.org_id = ${rig.org} AND v.state = 'serving'`).length === 15);
    const seen = new Set<string>(), asked = { now: 0, most: 0 }, atWork = { now: 0, most: 0 };
    const during = async (n: typeof asked, ms: number) => { n.most = Math.max(n.most, ++n.now); await Bun.sleep(ms); n.now--; };
    __setMonitorPlatformForTests({
      vmState: async (id) => { await during(atWork, 10); return platform.vmState(id); },
      probe: async (id) => { seen.add(id); await during(asked, 1000); return { kind: 'answered', status: 200 }; },
    });
    const was = HEALTH.width;
    HEALTH.width = 2;
    try { await monitorPass(); } finally { HEALTH.width = was; __setMonitorPlatformForTests(null); }
    expect([seen.size, asked.most, atWork.most]).toEqual([15, 15, 2]);
    for (const a of all) { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id); }
  });

  dbTest('the states of many apps are written together, each as it would be alone', async () => {
    const { refreshAppState, refreshAppStates } = await import('./state');
    const make = (release: string) => rig.create('web:1', release);
    const made = await Promise.all([make('a'), make('b'), make('c'), make('d'), make('e')]), [well, one, short, stopped, gone] = made;
    for (const a of made) expect((await rig.ended(a.d)).status).toBe('live');
    for (const a of [well, short]) await want(a.id, 2);
    await monitorPass();
    for (const a of [well, short]) await rig.until('two', async () => (await serving(a.id)).length === 2);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${(await serving(short.id))[0]!}`;
    await pg`UPDATE apps SET stopped_at = now() WHERE id = ${stopped.id}`;
    await rig.call('DELETE', `/${gone.id}`); await rig.settled(gone.id);
    const all = [well, one, short, stopped, gone].map((a) => a.id), as = ['running', 'running', 'degraded', 'stopped', null];
    const wrong = () => pg`UPDATE apps SET state = 'created' WHERE id IN ${pg(all)}`;
    const kept = async () => Promise.all(all.slice(0, 4).map(async (id) => (await rig.app(id)).state));
    await wrong();
    const together = await refreshAppStates([...all, 'app_none']);
    expect([all.map((id) => together.get(id) ?? null), together.size, await kept()]).toEqual([as, 4, as.slice(0, 4)]);
    await wrong();
    expect([await Promise.all(all.map(refreshAppState)), await kept()]).toEqual([as, as.slice(0, 4)]);
    for (const id of all.slice(0, 4)) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
  });
});

describe('several VMs that sleep when idle', () => {
  dbTest('a visit wakes the one it is sent to, whichever that is; the app sleeps when all of them do', async () => {
    const { routeCache } = await import('../previewRouteCache');
    const a = await rig.create('web:1', 'x', { sleep_after_minutes: 5 });
    await rig.ended(a.d); await want(a.id, 2); await monitorPass(); await settled(a.id, 2); await monitorPass();
    const vms = await serving(a.id), named = (await rig.app(a.id)).current_sandbox_id, other = vms.find((v) => v !== named)!;
    const asleep = async (...of: string[]) => { await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ANY(${of})`; await monitorPass(); routeCache.clear(); };
    const shown = async () => { const v = (await rig.call('GET', `/${a.id}`)).body; return [v.state, v.health]; };
    // One of them, and it is the one the app's row names: the other answers, and nobody is woken.
    await asleep(named);
    expect(await shown()).toEqual(['running', 'healthy']);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${other}`);
    expect((await rig.vms()).find((v) => v.id === named).state).toBe('stopped');
    // Both.
    await asleep(...vms);
    expect(await shown()).toEqual(['sleeping', 'sleeping']);
    const { shun, __forgetShunnedForTests } = await import('./spread');
    for (const to of vms) {
      await asleep(...vms);
      // Sent to `to` as the other could not be reached just now. Not by its place in the route's list: that has no order.
      __forgetShunnedForTests(); shun(vms.find((v) => v !== to)!);
      expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${to}` });
    }
    __forgetShunnedForTests();
    expect((await shown())[0]).toBe('running');
    // Not one that no longer serves, nor any of a stopped app.
    await asleep(...vms);
    await pg`UPDATE app_vms SET state = 'draining', drain_until = now() + interval '1 hour' WHERE sandbox_id = ${other}`;
    expect((await rig.resume(other)).status).toBeGreaterThanOrEqual(400);
    await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE sandbox_id = ${other}`;
    expect((await rig.resume(other)).status).toBeLessThan(400);
    await remove(a.id);
  });
});

describe('a restart, one VM at a time', () => {
  dbTest('the next does not go down before the first has answered well, however long it answers badly', async () => {
    const a = await live('x', 2);
    const vms = await serving(a.id);
    const stopped = () => pg`SELECT DISTINCT sandbox_id FROM host_commands WHERE sandbox_id = ANY(${vms}) AND op = 'sandbox.stop'`.then((r) => r.map((x) => x.sandbox_id as string));
    const { __setMonitorPlatformForTests } = await import('./monitor');
    let sick: string | undefined;
    __setMonitorPlatformForTests({ probe: async (vm, o) => (vm === sick ? { kind: 'answered', status: 503 } : platform.probe(vm, o)) });
    try {
      await rig.call('POST', `/${a.id}/restart`);
      sick = (await rig.until('the first to go down', async () => { const s = await stopped(); return s.length === 1 && s; }))[0]!;
      await rig.until('it to run again', async () => (await rows(a.id)).every((v) => v.vm === 'running'));
      for (let i = 0; i < 4; i++) { await monitorPass(at(i * 10_000)); await Bun.sleep(150); }
      expect(await stopped()).toEqual([sick]);
      const it = sick; sick = undefined;
      await rig.until('the second to have its turn', async () => { await monitorPass(); return (await stopped()).length === 2; });
      expect(await stopped()).toContain(it);
      await rig.until('both to be well', async () => { await monitorPass(); return (await rows(a.id)).every((v) => v.health === 'healthy' && v.detail === null && v.vm === 'running'); });
    } finally { __setMonitorPlatformForTests(null); }
    await remove(a.id);
  });
});

/** While `work` runs, a visitor of the app is sent to the VM `first` for as long as it may be chosen: left to chance, a dozen of them can all miss it. */
async function choosing<T>(slug: string, first: string, work: () => Promise<T>): Promise<T> {
  const { routeCache } = await import('../previewRouteCache');
  const real = Math.random;
  let half = 0;
  // spread.ts pick takes two numbers: which one, and which other to weigh it against.
  Math.random = () => {
    const vms = (routeCache.get(`app:${slug}`)?.row?.vms ?? []) as { sbxId: string }[], i = vms.findIndex((v) => v.sbxId === first);
    return i >= 0 && new Error().stack!.includes('spread.ts') ? (half++ % 2 ? 0 : (i + 0.5) / vms.length) : real();
  };
  try { return await work(); } finally { Math.random = real; }
}

describe('a VM whose host cannot be reached', () => {
  /** Puts this VM on a host of its own at `ip`, where the edge's port is what `there` makes it. */
  const moveTo = async (vm: string, ip: string) => {
    const id = `${rig.host}_${ip}`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
             VALUES (${id}, 'fr-par', 'tz', ${ip}, 'ready', 1, 1, 1, now(), now()) ON CONFLICT DO NOTHING`;
    await pg`UPDATE sandboxes SET host_id = ${id} WHERE id = ${vm}`;
    await Bun.sleep(1050);
    return async () => { await pg`UPDATE sandboxes SET host_id = ${rig.host} WHERE id = ${vm}`; await pg`DELETE FROM hosts WHERE id = ${id}`; };
  };
  const { isShunned } = require('./spread') as typeof import('./spread');

  dbTest('refused: every visitor is answered by the other, bodies and all, and after the first none is tried there', async () => {
    const a = await live('x', 2);
    const [lost, there] = await serving(a.id);
    const back = await moveTo(lost!, '127.0.0.77');
    try {
      const n = rig.seen.length;
      await choosing(a.slug, lost!, async () => {
        for (let i = 0; i < 12; i++) {
          const body = `order ${i} `.repeat(9000); // more than one read of it
          const r = await rig.request(a.slug, '/orders', { method: 'POST', body: new Blob([body]).stream(), duplex: 'half' } as RequestInit);
          expect([r.status, await r.text()]).toEqual([200, `sandbox ${there}`]);
          expect(rig.seen.at(-1)!.body).toBe(body);
        }
      });
      expect(rig.seen.length - n).toBe(12);
      expect(isShunned(lost!, 8080)).toBe(true);
    } finally { await back(); }
    await remove(a.id);
  });

  /** Every dial of the proxy, by address; one to `hangs` never ends. Visitors are sent to `first` (choosing). */
  const dialling = async <T>(slug: string, o: { hangs: string; first: string; at?: (nth: number) => Promise<void> }, work: (dials: string[]) => Promise<T>): Promise<T> => {
    const { __setTcpConnectForTests } = await import('../sandboxProxy');
    const dials: string[] = [];
    __setTcpConnectForTests(((c: any) => {
      dials.push(c.hostname);
      void o.at?.(dials.length);
      return c.hostname === o.hangs ? new Promise(() => {}) : Bun.connect(c);
    }) as any);
    try { return await choosing(slug, o.first, () => work(dials)); } finally { __setTcpConnectForTests(null); }
  };
  const SILENT = '192.0.2.1', HERE = '127.0.0.1';

  dbTest('silent: the first visitor waits two seconds for it and is sent on once; no one after is sent there', async () => {
    const a = await live('x', 2);
    const [lost, there] = await serving(a.id);
    const back = await moveTo(lost!, SILENT);
    try {
      await dialling(a.slug, { hangs: SILENT, first: lost! }, async (dials) => {
        const t = Date.now();
        expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${there}` });
        expect(Date.now() - t).toBeGreaterThan(1900);
        expect(Date.now() - t).toBeLessThan(3000);
        expect(dials).toEqual([SILENT, HERE]);
        for (let i = 0; i < 11; i++) expect((await rig.visit(a.slug)).body).toBe(`sandbox ${there}`);
        expect(dials).toEqual([SILENT, ...Array(12).fill(HERE)]);
      });
    } finally { await back(); }
    await remove(a.id);
  });

  dbTest('no other VM left, or the name another app\'s by then: the request goes to nobody', async () => {
    for (const meanwhile of ['its other VM went', 'its name was given to another app'] as const) {
      const a = await live('x', 2);
      const b = meanwhile === 'its name was given to another app' ? await rig.create('web:1', 'y') : null;
      if (b) await rig.ended(b.d);
      const [lost, there] = await serving(a.id);
      const back = await moveTo(lost!, SILENT);
      try {
        const n = rig.seen.length;
        const change = async () => {
          if (b) {
            await pg`UPDATE apps SET slug = ${`${a.slug}-was`} WHERE id = ${a.id}`;
            await pg`UPDATE apps SET slug = ${a.slug} WHERE id = ${b.id}`;
          } else await pg`UPDATE app_vms SET state = 'draining', drain_until = now() + interval '1 minute' WHERE sandbox_id = ${there!}`;
        };
        if (!b) await pg`UPDATE apps SET current_sandbox_id = ${lost!} WHERE id = ${a.id}`;
        await dialling(a.slug, { hangs: SILENT, first: lost!, at: async (nth) => { if (nth === 1) await change(); } }, async (dials) => {
          const r = await rig.request(a.slug, '/pay', { method: 'POST', body: 'for the first app only', headers: { cookie: 'session=a' } });
          expect([r.status, dials]).toEqual([504, [SILENT]]);
          expect(await r.text()).toContain('upstream-connect-timeout');
        });
        expect(rig.seen.slice(n).filter((s) => s.path === '/pay')).toEqual([]);
      } finally {
        await back();
        if (b) { await pg`UPDATE apps SET slug = ${b.slug} WHERE id = ${b.id}`; await pg`UPDATE apps SET slug = ${a.slug} WHERE id = ${a.id}`; }
        else await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE sandbox_id = ${there!}`;
      }
      if (b) { await rig.call('DELETE', `/${b.id}`); await rig.settled(b.id); }
      await remove(a.id);
    }
  });

  dbTest('the second try is judged by the app\'s rule as it is by then, and keeps back what the first did', async () => {
    const a = await live('x', 2);
    const [lost] = await serving(a.id);
    const back = await moveTo(lost!, SILENT);
    try {
      const made = await rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: 'let-me-in-please' });
      expect(made.status).toBe(200);
      const headers = { authorization: 'Bearer let-me-in-please', 'x-mine': 'kept' };
      const n = rig.seen.length;
      const ask = (then: () => Promise<unknown>) => dialling(a.slug, { hangs: SILENT, first: lost!, at: async (nth) => { if (nth === 1) await then(); } }, async (dials) => {
        const r = await rig.request(a.slug, '/two', { headers });
        expect(dials).toEqual(r.status === 200 ? [SILENT, HERE] : [SILENT]);
        return r.status;
      });
      expect(await ask(() => rig.call('PATCH', `/${a.id}`, { access_mode: 'public' }))).toBe(200);
      const [got] = rig.seen.slice(n).filter((s) => s.path === '/two');
      expect([got!.received['x-mine'], got!.received.authorization ?? 'none']).toEqual(['kept', 'none']);
      (await import('./spread')).__forgetShunnedForTests();
      await rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: 'let-me-in-please' });
      expect(await ask(() => rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: 'another-one-now' }))).toBe(401);
    } finally { await back(); }
    await remove(a.id);
  });

  dbTest('a visitor who leaves during the second try: it ends there, and nothing of it is left', async () => {
    const a = await live('x', 2);
    const [lost, there] = await serving(a.id);
    const back = await moveTo(lost!, SILENT);
    const { proxySandboxRequest, sandboxProxyMeteringDiagnostics } = await import('../sandboxProxy');
    const { openTo } = await import('../proxyAdmission');
    const { appHost } = await import('../appDomain');
    rig.answers.set('*', { hang: true });
    try {
      await dialling(a.slug, { hangs: SILENT, first: lost! }, async (dials) => {
        const leaves = new AbortController(), was = sandboxProxyMeteringDiagnostics().activeTcpForwards;
        let sent = 0, cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          async pull(c) { await Bun.sleep(1); sent += 65536; c.enqueue(new Uint8Array(65536)); }, cancel() { cancelled = true; },
        });
        const answer = proxySandboxRequest(new Request(`http://${appHost(a.slug)}/up`, { method: 'POST', body, duplex: 'half', headers: { host: appHost(a.slug) } } as any), leaves.signal);
        await rig.until('the second try', async () => dials.length === 2 && sent > 500_000);
        expect(openTo(there!)).toBe(1);
        leaves.abort();
        expect((await answer).status).toBe(499);
        await Bun.sleep(100);
        expect([openTo(lost!), openTo(there!), sandboxProxyMeteringDiagnostics().activeTcpForwards, cancelled]).toEqual([0, 0, was, true]);
        expect([dials, isShunned(there!, 8080)]).toEqual([[SILENT, HERE], false]);
      });
    } finally { rig.answers.clear(); await back(); }
    await remove(a.id);
  });

  dbTest('one that took the request and said nothing is not asked again, and neither is another', async () => {
    const a = await live('x', 2);
    const [odd] = await serving(a.id);
    let taken = 0;
    const deaf = Bun.listen({ hostname: '127.0.0.78', port: Number(process.env.PT_EDGE_PORT), socket: { data(s) { taken++; s.end(); } } });
    const back = await moveTo(odd!, '127.0.0.78');
    try {
      const n = rig.seen.length, got: number[] = [];
      for (let i = 0; i < 20; i++) got.push((await rig.request(a.slug, '/pay', { method: 'POST', body: 'once' })).status);
      expect(taken).toBeGreaterThan(0);
      expect(got.filter((s) => s === 502)).toHaveLength(taken);
      expect(rig.seen.length - n).toBe(20 - taken); // each was sent to one VM, once
    } finally { await back(); deaf.stop(true); }
    await remove(a.id);
  });

  dbTest('the only VM of an app: as before, nothing is tried twice', async () => {
    const a = await live('x', 1);
    const [vm] = await serving(a.id);
    const back = await moveTo(vm!, '127.0.0.77');
    try {
      expect((await rig.visit(a.slug)).status).toBe(502);
      expect(isShunned(vm!, 8080)).toBe(false);
    } finally { await back(); }
    await remove(a.id);
  });
});

describe('a VM that its host says is gone, before anyone here knows', () => {
  dbTest('what can be asked twice is answered by the other; the rest is told to come back, and the next go elsewhere', async () => {
    const { isShunned, SHUN_MS } = await import('./spread');
    const a = await live('x', 2);
    const [gone, there] = await serving(a.id);
    for (const how of ['auto-resume-disabled', 'not-running', 'no-such-sandbox', 'upstream-unreachable']) {
      const { __forgetShunnedForTests } = await import('./spread');
      __forgetShunnedForTests();
      rig.edgeSays.set(gone!, how);
      const n = rig.seen.length, got: string[] = [];
      await choosing(a.slug, gone!, async () => { for (let i = 0; i < 12; i++) { const r = await rig.visit(a.slug); got.push(r.status === 200 ? r.body : String(r.status)); } });
      expect([how, new Set(got)]).toEqual([how, new Set([`sandbox ${there}`])]);
      expect([rig.seen.length - n, isShunned(gone!, 8080)]).toEqual([12, true]);
      __forgetShunnedForTests();
      // A GET may bring a body too.
      const once: RequestInit[] = [{ method: 'POST', body: 'once' }, { headers: { 'content-length': '4' } }, { headers: { 'transfer-encoding': 'chunked' } }];
      for (const [k, init] of once.entries()) {
        __forgetShunnedForTests();
        const got: Response[] = [];
        await choosing(a.slug, gone!, async () => { for (let i = 0; i < 12; i++) got.push(await rig.request(a.slug, `/pay${k}`, init)); });
        // The one that came by that VM was not sent again, nor called missing.
        expect([how, k, got.filter((r) => r.status !== 200).map((r) => [r.status, r.headers.get('retry-after')])]).toEqual([how, k, [[503, '5']]]);
        expect(rig.seen.slice(n).filter((s) => s.path === `/pay${k}`).length).toBe(11);
      }
    }
    expect(SHUN_MS).toBeGreaterThan(0);
    rig.edgeSays.clear();
    await remove(a.id);
  });
});

describe('beside a control plane from before app_vms', () => {
  /** This worker boots v2's VM; one that knows nothing of app_vms then checks it and makes the switch. */
  const switchedByOld = async (a: { id: string; d: string }): Promise<string> => {
    fake({ probe: async () => ({ kind: 'answered', status: 503 }) }); // not well yet, for as long as this one looks
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    await rig.until('v2 to be checked', async () => (await rig.release(d)).status === 'checking');
    const { sandbox_id: vm, seq } = await rig.release(d);
    await pg.begin(async (t) => {
      await t`UPDATE app_deployments SET lease_owner = 'old', lease_expires_at = now() + interval '1 minute' WHERE id = ${d}`;
      await t`UPDATE apps SET current_deployment_id = ${d}, current_sandbox_id = ${vm}, current_seq = ${seq}, state = 'running' WHERE id = ${a.id}`;
      await t`UPDATE app_deployments SET status = 'superseded', run_at = now() + interval '1 minute', attempts = 0 WHERE app_id = ${a.id} AND status = 'live'`;
      await t`UPDATE app_deployments SET status = 'live', finished_at = now(), run_at = NULL, lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
    });
    await Bun.sleep(200);
    fake(null);
    expect((await rows(a.id)).find((v) => v.sandbox_id === vm)?.state).toBe('checking');
    return vm;
  };

  dbTest('it makes the VM this one booted live: a stop reaches that VM, and it is not taken for one still on its way', async () => {
    const a = await live('v1', 1);
    const vm = await switchedByOld(a);
    expect((await rig.call('POST', `/${a.id}/stop`)).body.state).toBe('stopped');
    await rig.until('it to stop', async () => (await rows(a.id)).find((v) => v.sandbox_id === vm)?.vm === 'stopped');
    await Bun.sleep(300); await monitorPass();
    expect(await serving(a.id)).toEqual([vm]);
    expect((await rig.vms()).map((v) => v.id)).toContain(vm);
    await rig.call('POST', `/${a.id}/start`);
    await pg`UPDATE app_vms SET drain_until = now() WHERE state = 'draining'`;
    await due(pg`app_id = ${a.id} AND status = 'superseded'`);
    await settled(a.id, 1);
    expect(await serving(a.id)).toEqual([vm]);
    await remove(a.id);
  });

  dbTest('it makes the VM this one booted live: the URL stays on it, and what it replaced drains', async () => {
    const a = await live('v1', 1);
    const [old] = await serving(a.id);
    const vm = await switchedByOld(a);
    await monitorPass();
    expect((await rig.app(a.id)).current_sandbox_id).toBe(vm);
    expect((await rows(a.id)).map((v) => [v.sandbox_id, v.state]).sort()).toEqual([[old, 'draining'], [vm, 'serving']].sort());
    await Bun.sleep(1050);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${vm}`);
    await due(pg`app_id = ${a.id} AND status = 'superseded'`);
    await settled(a.id, 1);
    await remove(a.id);
  });

  dbTest('it goes back to a VM this one drains: that VM serves again, and is not deleted', async () => {
    const { TUNING } = await import('./worker');
    const was = TUNING.drainMs;
    TUNING.drainMs = 60_000;
    try {
      const a = await live('v1', 1);
      const [v1] = await serving(a.id);
      const d2 = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
      expect((await rig.ended(d2)).status).toBe('live');
      // Its rollback, start to end: a new release with v1's VM, and that VM taken from v1.
      const d3 = `dpl_z${Date.now()}`;
      await pg.begin(async (t) => {
        await t`INSERT INTO app_deployments (id, app_id, org_id, seq, source, config, status, sandbox_id, template_id, env_snapshot, steps)
                SELECT ${d3}, app_id, org_id, 3, source, config, 'live', sandbox_id, template_id, env_snapshot, steps FROM app_deployments WHERE id = ${a.d}`;
        await t`UPDATE app_deployments SET vm_retired_at = now() WHERE id = ${a.d}`;
        await t`UPDATE app_deployments SET status = 'superseded', run_at = now() + interval '1 minute' WHERE id = ${d2}`;
        await t`UPDATE apps SET current_deployment_id = ${d3}, current_sandbox_id = ${v1!}, current_seq = 3 WHERE id = ${a.id}`;
      });
      await monitorPass(); await Bun.sleep(300); await monitorPass();
      expect(await serving(a.id)).toEqual([v1!]);
      expect((await rows(a.id)).find((v) => v.sandbox_id === v1)).toMatchObject({ deployment_id: d3, drain_until: null });
      await pg`UPDATE app_vms SET drain_until = now() WHERE state = 'draining'`;
      await due(pg`app_id = ${a.id}`);
      await settled(a.id, 1);
      expect((await rig.vms()).map((v) => v.id)).toEqual([v1]);
      await remove(a.id);
    } finally { TUNING.drainMs = was; }
  });

  dbTest('an app it deployed gets its row, and what it replaced is not left serving', async () => {
    const a = await live('v1', 1);
    // It knows the release and the app's own row, and nothing of app_vms.
    await pg`DELETE FROM app_vms WHERE app_id = ${a.id}`;
    await monitorPass();
    const [row] = await rows(a.id);
    expect([row.state, row.sandbox_id, row.deployment_id]).toEqual(['serving', (await rig.app(a.id)).current_sandbox_id, a.d]);

    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    const v2 = await rig.ended(d);
    await rig.settled(a.id);
    // As if it had made that switch: the new VM has no row, the old one's still serves and its VM is gone.
    await pg`DELETE FROM app_vms WHERE app_id = ${a.id}`;
    await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_old_${a.id}`}, ${a.id}, ${a.d}, 'sbx_gone', 'serving')`;
    // A visitor is sent where that control plane says, before anything put the rows right.
    await Bun.sleep(1050);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v2.sandbox_id}`);
    await monitorPass();
    expect(await serving(a.id)).toEqual([v2.sandbox_id]);
    await pg`UPDATE app_vms SET drain_until = now() WHERE app_id = ${a.id} AND state = 'draining'`;
    await rig.until('the old row to go', async () => { await monitorPass(at(0)); return (await rows(a.id)).length === 1; });
    expect((await rig.vms()).map((v) => v.id)).toEqual([v2.sandbox_id]);

    // Rows it knew nothing of when it gave that release's VM back: they go, and the app is not taken to have lost a VM.
    await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_left_${a.id}`}, ${a.id}, ${a.d}, NULL, 'checking'), (${`avm_lost_${a.id}`}, ${a.id}, ${a.d}, 'sbx_lost', 'serving')`;
    await monitorPass();
    await pg`UPDATE app_vms SET drain_until = now() WHERE app_id = ${a.id} AND state = 'draining'`;
    await rig.until('those rows to go', async () => { await monitorPass(); return (await rows(a.id)).length === 1; });
    expect(await serving(a.id)).toEqual([v2.sandbox_id]);
    expect(await releases(a.id)).toBe(2);
    await remove(a.id);
  });
});
