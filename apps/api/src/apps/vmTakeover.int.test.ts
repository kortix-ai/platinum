// Who decides about an app's VMs (apps/vms.ts): beside a control plane from
// before app_vms, which writes only the columns it knows, and as an app goes
// from one VM to two and back. The older one's part is played by its own
// statements, over the real routes and a real Postgres (apps/testRig.ts).
// Run: bun test src/apps/vmTakeover.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');
let monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 60_000, healthMaxMs: 1500, leaseMs: 3000, orphanMs: 0 });
  ({ monitorPass } = await import('./monitor'));
});
afterEach(() => { rig.answers.clear(); if (DB_READY) worker.TUNING.perProcess = 4; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const rows = (id: string) => pg`SELECT * FROM app_vms WHERE app_id = ${id} ORDER BY created_at, id` as Promise<any[]>;
const serving = async (id: string) => (await rows(id)).filter((v) => v.state === 'serving').map((v) => v.sandbox_id as string);
const runtime = async (id: string) => (await pg`SELECT * FROM app_runtime WHERE app_id = ${id}`)[0]!;
const alive = async () => (await rig.vms()).map((v) => v.id as string).sort();
const releases = async (id: string) => (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${id}`).length;
const want = (id: string, n: number) => pg`UPDATE apps SET replicas = ${n} WHERE id = ${id}`;
const passes = async (n: number) => { for (let i = 0; i < n; i++) { await monitorPass(); await Bun.sleep(80); } };
/** Drains that would take a minute are over now. */
const drained = async () => { await pg`UPDATE app_vms SET drain_until = now() WHERE state = 'draining'`; await pg`UPDATE app_deployments SET run_at = now() WHERE run_at > now() AND lease_owner IS NULL`; worker.kickApps(); };
async function live(extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string; vm: string }> {
  const a = await rig.create('web:1', 'v1', extra);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  return { ...a, vm: d.sandbox_id };
}
const next = async (id: string) => rig.ended((await rig.call('PATCH', `/${id}`, { runtime_env: { RELEASE: { value: `v${Math.random()}` } } })).body.deployment.id);
const remove = async (id: string) => {
  await rig.call('DELETE', `/${id}`); await rig.settled(id);
  await rig.until('all of it to go', async () => { await drained(); await worker.sweepVms(); return !(await rows(id)).length && !(await alive()).length; });
};

describe('an app with one VM, beside a control plane that knows no app_vms', () => {
  dbTest('it went live there and lost its VM before this one looked: the release before never serves again', async () => {
    const a = await live();
    const b = await next(a.id);
    // As that one leaves it: the release before still has the row that serves, and the new one's is not there.
    await pg`DELETE FROM app_vms WHERE deployment_id = ${b.id}`;
    await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE sandbox_id = ${a.vm}`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${b.sandbox_id}`;
    const named = new Set<string>(), answered = new Set<string>();
    let going = true;
    const watch = (async () => { while (going) { const x = await rig.app(a.id); named.add(x.current_sandbox_id); answered.add((await rig.visit(a.slug)).body); await Bun.sleep(5); } })();
    await rig.until('it to run again', async () => { await monitorPass(); const x = await rig.app(a.id); return x.current_deployment_id !== b.id && x.state === 'running'; });
    going = false; await watch;
    const now = await rig.app(a.id);
    expect([...named].filter((x) => x !== b.sandbox_id && x !== now.current_sandbox_id)).toEqual([]);
    expect([...answered].filter((x) => x.includes(a.vm))).toEqual([]);
    // Made again as it was: a release of its own, as for any app that lost its one VM.
    expect((await rig.release(now.current_deployment_id)).env_snapshot).toEqual((await rig.release(b.id)).env_snapshot);
    expect(await serving(a.id)).toEqual([now.current_sandbox_id]);
    await remove(a.id);
  });

  for (const got of ['as far as the queue', 'through its health check'] as const) dbTest(`its rollback to a VM that still runs, ${got}, is finished here on that VM, and no other is made`, async () => {
    const a = await live();
    const b = await next(a.id);
    const before = await alive();
    expect(before).toEqual([a.vm, b.sandbox_id].sort());
    worker.TUNING.perProcess = 0;
    const c = `dpl_z${Date.now()}`;
    await pg.begin(async (t) => {
      await t`INSERT INTO app_deployments (id, app_id, org_id, seq, source, config, status, trigger, sandbox_id, template_id, env_snapshot, steps, rollback_of, restore_of, run_at, started_at, switching_at)
              SELECT ${c}, app_id, org_id, 3, source, config, ${got === 'as far as the queue' ? 'queued' : 'checking'}, 'rollback', sandbox_id, template_id, env_snapshot,
                     ${got === 'as far as the queue' ? pg.json([]) : t`steps`}, id, id, now(), now(), ${got === 'as far as the queue' ? null : new Date()} FROM app_deployments WHERE id = ${a.d}`;
      await t`UPDATE app_deployments SET vm_retired_at = now() WHERE id = ${a.d}`;
    });
    worker.TUNING.perProcess = 4; worker.kickApps();
    expect((await rig.ended(c)).status).toBe('live');
    expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: c, current_sandbox_id: a.vm });
    await passes(2);
    expect(await alive()).toEqual(before);
    expect((await rows(a.id)).find((v) => v.sandbox_id === a.vm)).toMatchObject({ deployment_id: c, state: 'serving', drain_until: null });
    await drained(); await rig.settled(a.id); await passes(2);
    expect(await alive()).toEqual([a.vm]);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${a.vm}` });
    await remove(a.id);
  });

  dbTest('VMs that cannot be deleted do not keep the sweep from the others', async () => {
    const a = await live();
    worker.TUNING.perProcess = 0;
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'bad' } } })).body.deployment.id;
    await pg`UPDATE app_deployments SET status = 'failed', run_at = NULL, vm_retired_at = now(), template_deleted_at = now(), finished_at = now() WHERE id = ${d}`;
    for (const [i, vm] of ['sbx_stuck_1', 'sbx_stuck_2', 'sbx_not_there'].entries()) {
      await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state, state_at) VALUES (${`avm_${i}${a.id}`}, ${a.id}, ${d}, ${vm}, 'draining', now() - interval '1 hour' + ${i} * interval '1 minute')`;
    }
    const tried: string[] = [];
    worker.__setAppsPlatformForTests({ deleteVm: async (_d, vm) => { tried.push(vm); if (vm.startsWith('sbx_stuck')) throw new Error('its host does not answer'); } });
    try {
      // Two at a time, side by side.
      expect([await worker.sweepVms(2), await worker.sweepVms(2)]).toEqual([0, 1]);
      expect([tried.slice(0, 2).sort(), tried.length, tried.includes('sbx_not_there')]).toEqual([['sbx_stuck_1', 'sbx_stuck_2'], 4, true]);
      expect((await rows(a.id)).filter((v) => v.state === 'draining').map((v) => [v.delete_failures, v.error]).sort()).toEqual([[1, 'its host does not answer'], [2, 'its host does not answer']]);
    } finally { worker.__setAppsPlatformForTests(null); worker.TUNING.perProcess = 4; }
    await remove(a.id);
  });

  dbTest('a release it gave back whole while its row was still here is not taken to serve, and its row goes', async () => {
    const a = await live();
    worker.TUNING.perProcess = 0;
    // Booted here; ended, and its VM deleted, there.
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'bad' } } })).body.deployment.id;
    await pg`UPDATE app_deployments SET status = 'failed', run_at = NULL, vm_retired_at = now(), template_deleted_at = now(), finished_at = now() WHERE id = ${d}`;
    await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_x${a.id}`}, ${a.id}, ${d}, 'sbx_not_there', 'checking')`;
    worker.TUNING.perProcess = 4;
    // An app that never went live has no worker that would come by.
    const never = await rig.create('web:1', 'never'); await rig.ended(never.d);
    await pg`UPDATE apps SET current_deployment_id = NULL, current_sandbox_id = NULL WHERE id = ${never.id}`;
    await pg`UPDATE app_deployments SET status = 'failed', run_at = NULL, vm_retired_at = now(), template_deleted_at = now() WHERE id = ${never.d}`;
    expect(await worker.sweepVms()).toBe(2);
    expect(await rows(never.id)).toEqual([]);
    expect(await serving(a.id)).toEqual([a.vm]);
    expect(await alive()).toEqual([a.vm]);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(a.vm);
    await rig.call('DELETE', `/${never.id}`);
    await remove(a.id);
  });
});

describe('what is known of the one VM is where every version has it', () => {
  dbTest('a cold restart it wrote down, and did not come to, is carried out here, also of an app that would sleep', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await passes(2);
    // Its last act: the stop without memory. That the VM is to be started again is only in the detail.
    await pg`UPDATE app_runtime SET detail = 'restarting without its memory', health = 'unknown' WHERE app_id = ${a.id}`;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    await rig.until('it to be up', async () => { await monitorPass(); return (await runtime(a.id)).health === 'healthy'; });
    expect((await runtime(a.id)).detail).toBeNull();
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${a.vm}`)[0]!.state).toBe('running');
    await remove(a.id);
  });

  dbTest('asleep since before this was here, and set to always on: it is started at once', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await passes(2);
    await pg`DELETE FROM app_vms WHERE app_id = ${a.id}`;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    // No look of the monitor in between.
    expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 0 })).status).toBe(200);
    await rig.until('it to run', async () => (await pg`SELECT state FROM sandboxes WHERE id = ${a.vm}`)[0]!.state === 'running', 5000);
    expect(await serving(a.id)).toEqual([a.vm]);
    await remove(a.id);
  });

  dbTest('recoveries it counted count here, and those counted here are there for it', async () => {
    const a = await live();
    const later = new Date(Date.now() + 3_600_000);
    await pg`UPDATE app_runtime SET restarts = 4, next_restart_at = ${later}, health = 'unhealthy', unhealthy_since = now() - interval '10 minutes', detail = 'the VM is stopped' WHERE app_id = ${a.id}`;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    await pg`DELETE FROM app_vms WHERE app_id = ${a.id}`; // it never was here
    await passes(3);
    // Its wait is not over: nothing is started, and nothing forgotten.
    expect(await runtime(a.id)).toMatchObject({ restarts: 4, next_restart_at: later, health: 'unhealthy' });
    expect((await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${a.vm} AND op = 'sandbox.start'`).length).toBe(0);
    await pg`UPDATE app_runtime SET next_restart_at = now() WHERE app_id = ${a.id}`;
    await monitorPass();
    expect((await runtime(a.id)).restarts).toBe(5);
    await rig.until('it to be well', async () => { await monitorPass(); return (await runtime(a.id)).health === 'healthy'; });
    // And what its owner asks for is written where that one looks for it, before the VM is touched.
    const { spyOn } = await import('bun:test'), { platform } = await import('./platform');
    let said: string | null = null;
    const stop = spyOn(platform, 'stopVm').mockImplementation(async () => { said = (await runtime(a.id)).detail; return { status: 500, body: { error: 'cut off' }, retryAfterS: null }; });
    try { await rig.call('POST', `/${a.id}/restart`); } finally { stop.mockRestore(); }
    expect(said as string | null).toBe('restarting without its memory');
    await remove(a.id);
  });
});

dbTest('a rollback asked for while another release is about to switch gets the VM it goes back to, and no other is made', async () => {
  const a = await live();
  const b = await next(a.id);
  let reached!: () => void, go!: () => void, held = false;
  const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
  worker.__setAppsPauseForTests(async (point) => { if (point === 'switch:begun' && !held) { held = true; reached(); await wait; } });
  try {
    const c = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v3' } } })).body.deployment.id;
    await there;
    const back = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id;
    expect((await rig.release(back)).sandbox_id).toBe(a.vm);
    const made = await alive();
    go();
    const d = await rig.ended(back);
    expect([d.status, d.sandbox_id]).toEqual(['live', a.vm]);
    expect(made).toEqual([a.vm, b.sandbox_id, (await rig.release(c)).sandbox_id].sort());
    expect(await alive()).toEqual(made);
  } finally { go(); worker.__setAppsPauseForTests(null); }
  await drained(); await rig.settled(a.id);
  expect(await serving(a.id)).toEqual([a.vm]);
  expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${a.vm}` });
  await remove(a.id);
});

describe('from one VM to two, and back', () => {
  const side = async (id: string) => (await runtime(id)).per_vm as boolean;
  /** Something here waits for a row that a transaction of this test holds. */
  const waits = () => rig.until('something to wait for the row', async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length > 0);
  const due = async (id: string) => { await pg`UPDATE app_deployments SET run_at = now(), attempts = 0 WHERE id = ${id}`; worker.kickApps(); };

  dbTest('what a look at the VM concludes while who decides changes is not lost, either way', async () => {
    const a = await live();
    const held = await pg.reserve();
    try {
      await held`BEGIN`;
      await held`UPDATE app_runtime SET restarts = 4, next_restart_at = now() + interval '1 hour' WHERE app_id = ${a.id}`;
      await want(a.id, 2); await due(a.d); await waits();
      await held`COMMIT`;
      await rig.until('two', async () => { await monitorPass(); return (await serving(a.id)).length === 2; });
      expect((await rows(a.id)).find((v) => v.sandbox_id === a.vm)!.restarts).toBe(4);

      await want(a.id, 1);
      const [left] = await rig.until('one', async () => { await monitorPass(); const s = await serving(a.id); return s.length === 1 && s; });
      expect(await side(a.id)).toBe(true);
      await held`BEGIN`;
      await held`UPDATE app_vms SET restarts = 2, next_restart_at = now() + interval '1 hour' WHERE sandbox_id = ${left!}`;
      await pg`UPDATE app_vms SET drain_until = now() WHERE state = 'draining'`; await due(a.d); await waits();
      await held`COMMIT`;
      await rig.until('the columns to decide', async () => !(await side(a.id)));
      expect((await runtime(a.id)).restarts).toBe(2);
    } finally { await held`ROLLBACK`.catch(() => {}); held.release(); }
    await remove(a.id);
  });

  dbTest('restarted for its health while it gets its second VM: that it is to be started again goes with it', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor'), { platform } = await import('./platform');
    const a = await live();
    // Sick for that long, in a VM that runs for longer: one that has only just started has its time to (limits.ts).
    await pg`UPDATE sandboxes SET started_at = now() - interval '20 minutes' WHERE id = ${a.vm}`;
    await pg`UPDATE app_runtime SET unhealthy_since = now() - interval '10 minutes', healthy_since = NULL WHERE app_id = ${a.id}`;
    __setMonitorPlatformForTests({
      probe: async () => ({ kind: 'answered', status: 500 }) as any,
      stopVm: async (d, vm) => {
        await want(a.id, 2); await due(a.d);
        await rig.until('the rows to decide', () => side(a.id));
        return platform.stopVm(d, vm);
      },
    });
    try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
    expect((await rows(a.id)).find((v) => v.sandbox_id === a.vm)).toMatchObject({ restart: 'start', restarts: 1 });
    // At once, and not when its next recovery is due.
    await rig.until('both to be well', async () => { await monitorPass(); return (await rows(a.id)).filter((v) => v.state === 'serving' && v.health === 'healthy').length === 2; });
    await remove(a.id);
  });

  dbTest('a deploy that leaves it with one: the rows decide until the last VM before it is deleted', async () => {
    const a = await live();
    await want(a.id, 2);
    await rig.until('two', async () => { await monitorPass(); return (await serving(a.id)).length === 2; });
    worker.TUNING.perProcess = 0;
    await want(a.id, 1);
    const q = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } });
    worker.TUNING.perProcess = 4; worker.kickApps();
    const d = await rig.ended(q.body.deployment.id);
    expect(d.status).toBe('live');
    await passes(2);
    expect([await side(a.id), await serving(a.id), (await rows(a.id)).length]).toEqual([true, [d.sandbox_id], 3]);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${d.sandbox_id}` });
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ health: 'healthy', state: 'running' });
    await rig.until('the columns to decide', async () => { await drained(); await monitorPass(); return !(await side(a.id)); });
    expect([await alive(), (await runtime(a.id)).health]).toEqual([[d.sandbox_id], 'healthy']);
    await remove(a.id);
  });
  dbTest('who decides changes with the second VM, and what was known of the first goes with it, both ways', async () => {
    const a = await live();
    const later = new Date(Date.now() + 3_600_000);
    await pg`UPDATE app_runtime SET restarts = 3, next_restart_at = ${later} WHERE app_id = ${a.id}`;
    // Wanted is not yet had: until the second is there, nothing about the first changed.
    worker.TUNING.perProcess = 0;
    await want(a.id, 2); await monitorPass();
    expect([await side(a.id), (await rows(a.id)).length]).toEqual([false, 1]);
    worker.TUNING.perProcess = 4; worker.kickApps();
    await rig.until('two', async () => (await serving(a.id)).length === 2);
    expect(await side(a.id)).toBe(true);
    expect((await rows(a.id)).find((v) => v.sandbox_id === a.vm)).toMatchObject({ restarts: 3, next_restart_at: later, health: 'healthy' });

    // Back to one, and not the first: that one fails its check.
    const other = (await serving(a.id)).find((v) => v !== a.vm)!;
    const { __setMonitorPlatformForTests } = await import('./monitor');
    __setMonitorPlatformForTests({ probe: async (vm: string) => ({ kind: 'answered', status: vm === a.vm ? 500 : 200 }) as any });
    try {
      await monitorPass();
      await pg`UPDATE app_vms SET restarts = 1 WHERE sandbox_id = ${other}`;
      await want(a.id, 1);
      await rig.until('one', async () => { await monitorPass(); return (await serving(a.id)).length === 1; });
      // The first is still to be deleted: the columns could not say so.
      await passes(2);
      expect([await side(a.id), (await alive()).length]).toEqual([true, 2]);
      await drained();
      await rig.until('the columns to decide', async () => { await monitorPass(); return !(await side(a.id)); });
    } finally { __setMonitorPlatformForTests(null); }
    expect(await runtime(a.id)).toMatchObject({ restarts: 1, unhealthy_since: null });
    // The columns are right for it, so an older control plane can have the app again: it deletes what they name, and that is all there is.
    expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: a.d, current_sandbox_id: other });
    expect((await rig.release(a.d)).sandbox_id).toBe(other);
    expect(await alive()).toEqual([other]);
    expect(await releases(a.id)).toBe(1);
    await remove(a.id);
  });

  dbTest('cut off in the middle of either change, all of it is as before, and the next try makes it whole', async () => {
    const a = await live();
    /** While `run` does, `per_vm` cannot become `to`: the process ends there, for all the database knows. */
    const cutOff = async (to: boolean, run: () => Promise<void>) => {
      await pg.unsafe(`CREATE FUNCTION cut_off() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cut off'; END $$;
        CREATE TRIGGER cut_off BEFORE UPDATE ON app_runtime FOR EACH ROW WHEN (NEW.per_vm = ${to} AND OLD.per_vm = ${!to}) EXECUTE FUNCTION cut_off()`);
      try { await run(); } finally { await pg.unsafe('DROP TRIGGER cut_off ON app_runtime; DROP FUNCTION cut_off()'); }
    };
    const state = async () => ({ side: await side(a.id), rows: (await rows(a.id)).map((v) => [v.sandbox_id, v.state, v.restarts]), app: (await rig.app(a.id)).current_sandbox_id, release: (await rig.release(a.d)).sandbox_id });
    const tries = async () => { for (let i = 0; i < 5; i++) { await pg`UPDATE app_deployments SET run_at = now(), attempts = 0 WHERE id = ${a.d}`; worker.kickApps(); await Bun.sleep(150); } };
    const one = await state();
    await cutOff(true, async () => {
      await want(a.id, 2); await tries();
      expect(await state()).toEqual(one);
      expect(await alive()).toEqual([a.vm]);
      expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${a.vm}` });
      expect((await rig.call('GET', `/${a.id}`)).body.health).toBe('healthy');
    });
    await rig.until('two', async () => { await monitorPass(); return (await serving(a.id)).length === 2; });
    const two = await state();
    expect(two.side).toBe(true);
    await cutOff(false, async () => {
      await want(a.id, 1);
      await rig.until('one', async () => { await monitorPass(); return (await serving(a.id)).length === 1; });
      await rig.until('the other to go, and its row', async () => { await drained(); await monitorPass(); return (await alive()).length === 1 && (await rows(a.id)).length === 1; });
      const last = await state();
      await tries();
      expect(await state()).toEqual(last);
      expect(last).toMatchObject({ side: true, rows: [[(await alive())[0]!, 'serving', 0]] });
      expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${(await alive())[0]}` });
    });
    await rig.until('the columns to decide', async () => { await monitorPass(); return !(await side(a.id)); });
    expect(await serving(a.id)).toEqual([(await rig.app(a.id)).current_sandbox_id]);
    await remove(a.id);
  });

  describe('deployed by an older control plane while it had two, against the rule', () => {
    /** As that one leaves it: its release live on one VM and with no row, the first VM of the release before deleted, and the rows saying what they did. Nobody here looks at it until `look`. */
    const deployedByOld = async (asleep: boolean) => {
      const a = await live(asleep ? { sleep_after_minutes: 5 } : {});
      await want(a.id, 2);
      await rig.until('two', async () => { await monitorPass(); return (await serving(a.id)).length === 2; });
      const second = (await serving(a.id)).find((v) => v !== a.vm)!;
      worker.TUNING.perProcess = 0;
      await want(a.id, 1);
      const q = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } });
      worker.TUNING.perProcess = 4; worker.kickApps();
      const d = await rig.ended(q.body.deployment.id);
      worker.TUNING.perProcess = 0; await Bun.sleep(200);
      await pg`DELETE FROM app_vms WHERE deployment_id = ${d.id}`;
      await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE app_id = ${a.id}`;
      await pg`UPDATE app_deployments SET vm_retired_at = now(), run_at = NULL WHERE id = ${a.d}`;
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
      if (asleep) await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${d.sandbox_id}`;
      await want(a.id, 2);
      expect([await side(a.id), (await serving(a.id)).sort()]).toEqual([true, [a.vm, second].sort()]);
      await Bun.sleep(1050); // no route from before is left
      return { ...a, d: d.id as string, second, vm: d.sandbox_id as string, look: () => { worker.TUNING.perProcess = 4; worker.kickApps(); } };
    };
    const state = async (vm: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${vm}`)[0]!.state as string;
    /** What the host was told to do with the VM. */
    const told = async (vm: string) => (await pg`SELECT op FROM host_commands WHERE sandbox_id = ${vm} ORDER BY created_at`).map((c) => c.op as string);

    for (const asleep of [false, true]) dbTest(`what that one put live is served at once, and kept as it is; only the VM that is missing is made${asleep ? '. Asleep, a visit wakes it' : ''}`, async () => {
      const a = await deployedByOld(asleep);
      expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${a.vm}` });
      expect((await rig.call('GET', `/${a.id}`)).body.health).toBe((await runtime(a.id)).health);
      const before = await told(a.vm), had = await alive();
      a.look();
      const got = new Set<string>();
      await rig.until('two again', async () => { got.add((await rig.visit(a.slug)).body); await monitorPass(); const s = await serving(a.id); return s.length === 2 && !s.includes(a.second); });
      const now = await serving(a.id);
      expect(now).toContain(a.vm);
      expect([...got].filter((x) => !now.map((v) => `sandbox ${v}`).includes(x))).toEqual([]);
      expect([await side(a.id), await told(a.vm), await releases(a.id)]).toEqual([true, before, 2]);
      expect((await alive()).filter((v) => !had.includes(v))).toEqual(now.filter((v) => v !== a.vm));
      await rig.until('the one left over to go', async () => { await drained(); await monitorPass(); return (await alive()).length === 2; });
      expect(await alive()).toEqual([...now].sort());
      await remove(a.id);
    });

    for (const what of ['deleted', 'stopped, then deleted', 'deployed again', 'set to always on'] as const) dbTest(`${what} before anyone here has looked at it: no VM is missed, or left`, async () => {
      const a = await deployedByOld(what === 'set to always on');
      if (what === 'set to always on') {
        expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 0 })).status).toBe(200);
        await rig.until('it to run', async () => await state(a.vm) === 'running', 5000);
        a.look();
      } else if (what === 'stopped, then deleted') {
        expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
        await rig.until('it to stop', async () => await state(a.vm) === 'stopped', 5000);
        a.look();
      } else if (what === 'deployed again') {
        await want(a.id, 1);
        const q = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v3' } } });
        a.look();
        const d = await rig.ended(q.body.deployment.id);
        expect([d.status, await serving(a.id)]).toEqual(['live', [d.sandbox_id]]);
        await rig.until('all but its own to go', async () => { await drained(); await monitorPass(); return (await alive()).join() === d.sandbox_id; });
      }
      a.look();
      expect((await rig.call('DELETE', `/${a.id}`)).status).toBe(200);
      // The release before gave its VM back there: what is left of it is the sweep's.
      await rig.until('all of it to go', async () => { await drained(); await worker.sweepVms(); return !(await rows(a.id)).length && !(await alive()).length; });
      await rig.settled(a.id);
    });
  });

  dbTest('deleted by an older control plane while it had two, against the rule: the VM that one knew nothing of is deleted all the same', async () => {
    const a = await live();
    await want(a.id, 2);
    await rig.until('two', async () => { await monitorPass(); return (await serving(a.id)).length === 2; });
    worker.TUNING.perProcess = 0;
    // It deletes the VM the release names, says so, and never looks at the rows.
    await pg`UPDATE apps SET deleted_at = now(), current_sandbox_id = NULL WHERE id = ${a.id}`;
    await pg`UPDATE app_deployments SET status = 'superseded', run_at = NULL, vm_retired_at = now(), template_deleted_at = now() WHERE id = ${a.d}`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
    expect((await alive()).length).toBe(1);
    expect(await worker.sweepVms()).toBe(2);
    expect([await alive(), await rows(a.id)]).toEqual([[], []]);
  });
});
