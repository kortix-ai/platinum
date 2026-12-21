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
afterEach(() => { rig.answers.clear(); rig.holdBoots = false; if (DB_READY) fake(null); });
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
    await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND run_at IS NOT NULL`;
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
  dbTest('never more at once than the monitor looks at, over all the apps', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor');
    const all = [await rig.create('web:1', 'a'), await rig.create('web:1', 'b'), await rig.create('web:1', 'c')];
    for (const a of all) { await rig.ended(a.d); await want(a.id, 5); }
    await monitorPass();
    await rig.until('fifteen', async () => (await pg`SELECT 1 FROM app_vms v JOIN apps a ON a.id = v.app_id WHERE a.org_id = ${rig.org} AND v.state = 'serving'`).length === 15);
    let now = 0, most = 0; const seen = new Set<string>();
    __setMonitorPlatformForTests({ probe: async (id: string) => { seen.add(id); most = Math.max(most, ++now); await Bun.sleep(30); now--; return { kind: 'answered', status: 200 } as any; } });
    try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
    expect([seen.size, most]).toEqual([15, HEALTH.width]);
    for (const a of all) { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id); }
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
    await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND status = 'superseded' AND run_at IS NOT NULL`;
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
    await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND status = 'superseded' AND run_at IS NOT NULL`;
    (await import('./worker')).kickApps();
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
      await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND run_at IS NOT NULL`;
      (await import('./worker')).kickApps();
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
