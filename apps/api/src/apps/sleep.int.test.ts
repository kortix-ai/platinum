// Scale to zero: an app that sleeps when idle and wakes on the next request.
// The real routes, reconciler idle stop, monitor and proxy over a real Postgres
// (apps/testRig.ts), with the host edge's wake played by the rig's edge.
// Run: bun test src/apps/sleep.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
let enforceIdleStop: typeof import('../reconciler').enforceIdleStop;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
  ({ enforceIdleStop } = await import('../reconciler'));
});
afterEach(() => { rig.answers.clear(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const live = async (extra = {}) => {
  const a = await rig.create('web:1', 'x', extra);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  return { ...a, vm: d.sandbox_id as string };
};
const policy = async (vm: string) => (await pg`SELECT state, auto_stop_minutes, auto_resume, auto_archive_days FROM sandboxes WHERE id = ${vm}`)[0]!;
const runtime = async (id: string) => (await pg`SELECT * FROM app_runtime WHERE app_id = ${id}`)[0]!;
const commands = async (vm: string, op: string) => pg`SELECT payload FROM host_commands WHERE sandbox_id = ${vm} AND op = ${op} ORDER BY created_at`;
const releases = async (id: string) => (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${id}`)[0]!.n as number;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
/** The VM idle for an hour, then the reconciler's own idle stop. */
const idle = async (vm: string) => {
  await pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${vm}`;
  await enforceIdleStop();
  await rig.until('the VM to sleep', async () => (await policy(vm)).state === 'stopped');
};

describe('sleep when idle, wake on a request', () => {
  dbTest('the live VM takes the policy, sleeps with its memory, reads as asleep, and the next request wakes it', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    // Born always on, so its health check cannot find it asleep; the monitor gives it the policy.
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 0, auto_resume: false });
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 5, auto_resume: true, auto_archive_days: 0 });
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ sleep_after_minutes: 5, state: 'running', health: 'healthy' });

    // A health probe neither wakes it nor counts as a visit.
    const probes = rig.hints.length;
    await monitorPass();
    expect(rig.hints.slice(probes).length).toBeGreaterThan(0);
    for (const h of rig.hints.slice(probes)) expect([h.autoResume, h.activity]).toEqual([false, 'none']);

    await idle(a.vm);
    // The reconciler's idle stop keeps the memory image: no discardMemory.
    expect((await commands(a.vm, 'sandbox.stop')).at(-1)!.payload.discardMemory).toBeUndefined();
    // Read from the VM before the next health pass has run.
    expect((await rig.app(a.id)).state).toBe('running');
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'sleeping', health: 'sleeping' });
    expect((await rig.call('GET', '/')).body.find((x: any) => x.id === a.id)).toMatchObject({ state: 'sleeping' });
    expect((await rig.call('GET', `/${a.id}/logs`))).toEqual({ status: 409, body: { error: 'the app is sleeping', code: 'not_running', state: 'sleeping' } });

    // The monitor leaves it asleep, however often it looks.
    for (const m of [0, 2, 10, 60]) await monitorPass(new Date(Date.now() + m * 60_000));
    expect(await commands(a.vm, 'sandbox.start')).toHaveLength(0);
    expect(await runtime(a.id)).toMatchObject({ health: 'sleeping', restarts: 0 });
    expect((await rig.app(a.id)).state).toBe('sleeping');
    const { probeAppVm } = await import('../sandboxProxy');
    expect((await probeAppVm(a.vm, { port: 8080, path: '/', host: 'x' })).kind).toBe('no_answer');
    expect(rig.wakes).toHaveLength(0);

    // A visitor wakes it: the signed hint allows it, /resume starts it, the request is served.
    const v = await rig.visit(a.slug);
    expect([v.status, v.body]).toEqual([200, `sandbox ${a.vm}`]);
    expect(rig.hints.at(-1)).toMatchObject({ sandboxId: a.vm, state: 'stopped', autoResume: true, activity: null });
    expect(rig.wakes.at(-1)!.status).toBeLessThan(300);
    await rig.until('the visit to count as activity', async () =>
      (await pg`SELECT 1 FROM sandboxes WHERE id = ${a.vm} AND last_activity_at > now() - interval '1 minute'`).length === 1);
    await monitorPass();
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    await remove(a.id);
  });

  dbTest('out of credit, a visit does not wake it: /resume refuses with 402', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await monitorPass();
    await idle(a.vm);
    const { K, setConfig, resetConfig } = await import('../config');
    await pg`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
    await setConfig(K.BILLING_ENFORCED, true, 'apps-sleep-test');
    try {
      const v = await rig.visit(a.slug);
      expect(v.status).toBe(404);
      expect(rig.wakes.at(-1)).toEqual({ sandboxId: a.vm, status: 402, code: 'insufficient_credits' });
      expect((await policy(a.vm)).state).toBe('stopped');
    } finally {
      await resetConfig(K.BILLING_ENFORCED, 'apps-sleep-test');
      await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
    }
    await remove(a.id);
  });
});

describe('turning it on and off', () => {
  dbTest('0 and null are always on; an edit changes the live VM in place and rebuilds nothing; bad values are refused', async () => {
    const a = await live({ sleep_after_minutes: 0 });
    expect((await rig.app(a.id)).sleep_after_minutes).toBeNull();
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 0, auto_resume: false });

    const on = await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 10 });
    expect([on.status, on.body.sleep_after_minutes, on.body.redeploy_queued]).toEqual([200, 10, false]);
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 10, auto_resume: true });
    const off = await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null });
    expect([off.body.sleep_after_minutes, off.body.redeploy_queued]).toEqual([null, false]);
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 0, auto_resume: false });
    expect(await releases(a.id)).toBe(1);

    for (const bad of [-1, 1441, 1.5, '5']) {
      expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: bad })).status).toBe(400);
      expect((await rig.call('POST', '/', { slug: rig.slug(), port: 8080, sleep_after_minutes: bad })).status).toBe(400);
    }
    await remove(a.id);
  });

  dbTest('a stopped app never wakes on a visit, even asleep; its start brings sleeping back', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await monitorPass();
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
    await rig.until('the VM to stop', async () => (await policy(a.vm)).state === 'stopped');
    expect((await policy(a.vm)).auto_resume).toBe(false);
    const hints = rig.hints.length, wakes = rig.wakes.length;
    const v = await rig.visit(a.slug);
    expect([v.status, v.body.includes('This app is stopped')]).toEqual([503, true]);
    // The edge was never asked, so nothing could wake it.
    expect([rig.hints.length, rig.wakes.length]).toEqual([hints, wakes]);

    // An edit while it is stopped leaves its VM unwakeable; the monitor too.
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 7 });
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ state: 'stopped', auto_stop_minutes: 5, auto_resume: false });

    const go = await rig.call('POST', `/${a.id}/start`);
    expect(go.status).toBe(200);
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 7, auto_resume: true });
    await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
    await remove(a.id);
  });

  dbTest('the monitor still brings back a VM that was restarting, failed to start, or is gone', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await monitorPass();

    // Stopped for a cold restart: started again, not left asleep.
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    await pg`UPDATE app_runtime SET detail = 'restarting' WHERE app_id = ${a.id}`;
    await monitorPass();
    expect(await commands(a.vm, 'sandbox.start')).toHaveLength(1);
    await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');

    // A start that failed is a recovery, not sleep.
    await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${a.vm}`;
    await monitorPass();
    expect(await runtime(a.id)).toMatchObject({ detail: 'the VM is failed-start', restarts: 1 });
    await rig.until('the VM to run', async () => (await rig.vms()).some((v) => v.state === 'running'));

    // Gone: booted again from the live release, and the new VM sleeps too.
    const now = await rig.app(a.id);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${now.current_sandbox_id}`;
    await pg`UPDATE app_runtime SET next_restart_at = NULL, restarts = 0 WHERE app_id = ${a.id}`;
    await monitorPass();
    const back = await rig.until('a new VM', async () => { const x = await rig.app(a.id); return x.current_sandbox_id !== now.current_sandbox_id && x.state === 'running' && x; });
    await monitorPass();
    expect(await policy(back.current_sandbox_id)).toMatchObject({ auto_stop_minutes: 5, auto_resume: true });
    await remove(a.id);
  });
});
