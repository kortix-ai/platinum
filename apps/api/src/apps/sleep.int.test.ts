// Scale to zero: an app that sleeps when idle and wakes on the next request.
// The real routes, reconciler idle stop, monitor and proxy over a real Postgres
// (apps/testRig.ts), with the host edge's wake played by the rig's edge.
// Run: bun test src/apps/sleep.int.test.ts
//
// An app's VM keeps auto_resume off throughout: whether a visit wakes it is its app's to say (apps/sleep.ts).
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeSandbox } from '../test/factories';
import { Rig } from './testRig';

// A machine or database that stalls for a while is waited out: what a test waits for is a state, not a time.
setDefaultTimeout(240_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
let enforceIdleStop: typeof import('../reconciler').enforceIdleStop;
let TUNING: typeof import('./worker').TUNING;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 45_000, leaseMs: 3000 });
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
/** The monitor has looked until a look found the app well. */
const healthy = (id: string) => rig.until('a healthy look', async () => { await monitorPass(); return (await runtime(id)).health === 'healthy'; });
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
    await healthy(a.id);
    expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 5, auto_resume: false, auto_archive_days: 0 });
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
    // Up, and not asked for its health yet: not 'sleeping' until the next health pass.
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'unknown' });
    await rig.until('the visit to count as activity', async () =>
      (await pg`SELECT 1 FROM sandboxes WHERE id = ${a.vm} AND last_activity_at > now() - interval '1 minute'`).length === 1);
    await healthy(a.id);
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    await remove(a.id);
  });

  dbTest('its owner wakes it with Start: the same VM, no release, and it is idle from then on', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await monitorPass();
    await idle(a.vm);
    expect((await rig.call('GET', `/${a.id}`)).body.state).toBe('sleeping');
    expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
    await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', currentSandboxId: a.vm });
    expect(await releases(a.id)).toBe(1);
    await enforceIdleStop();
    expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 5 });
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
      expect(v.status).toBe(503);
      expect(rig.wakes.at(-1)).toEqual({ sandboxId: a.vm, status: 402, code: 'insufficient_credits' });
      expect(await rig.call('POST', `/${a.id}/start`)).toMatchObject({ status: 402, body: { code: 'insufficient_credits' } });
      expect((await policy(a.vm)).state).toBe('stopped');
    } finally {
      await resetConfig(K.BILLING_ENFORCED, 'apps-sleep-test');
      await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
    }
    await remove(a.id);
  });
});

describe('turning it on and off', () => {
  dbTest('idle shutdown is opt-in: omitted, null and 0 keep an idle app running without a visit', async () => {
    for (const settings of [{}, { sleep_after_minutes: null }, { sleep_after_minutes: 0 }]) {
      const a = await live(settings);
      await healthy(a.id);
      expect((await rig.app(a.id)).sleep_after_minutes).toBeNull();
      expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 0 });

      // No request to the app: only its stored idle timestamps and the real stop sweep.
      await pg`UPDATE sandboxes SET created_at = now() - interval '40 days', started_at = now() - interval '40 days', last_activity_at = now() - interval '40 days' WHERE id = ${a.vm}`;
      await enforceIdleStop();
      await monitorPass();
      expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 0 });
      expect(await commands(a.vm, 'sandbox.stop')).toHaveLength(0);
      expect(await commands(a.vm, 'sandbox.start')).toHaveLength(0);
      await remove(a.id);
    }
  });

  dbTest('the configured idle TTL is respected on both sides of its boundary, including the minimum and maximum', async () => {
    for (const minutes of [1, 1440]) {
      const a = await live({ sleep_after_minutes: minutes });
      await healthy(a.id);
      expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: minutes });
      await pg`UPDATE sandboxes SET created_at = now() - interval '3 days', started_at = now() - interval '3 days', last_activity_at = now() - (${minutes} - 0.5) * interval '1 minute' WHERE id = ${a.vm}`;
      await enforceIdleStop();
      expect((await policy(a.vm)).state).toBe('running');
      expect(await commands(a.vm, 'sandbox.stop')).toHaveLength(0);

      await pg`UPDATE sandboxes SET last_activity_at = now() - (${minutes} + 0.5) * interval '1 minute' WHERE id = ${a.vm}`;
      await enforceIdleStop();
      await rig.until('the VM to sleep after its configured TTL', async () => (await policy(a.vm)).state === 'stopped');
      const stops = await commands(a.vm, 'sandbox.stop');
      expect(stops).toHaveLength(1);
      expect(stops[0]?.payload.discardMemory).toBeUndefined();
      expect((await rig.visit(a.slug)).status).toBe(200);
      await rig.until('the visit to wake the VM', async () => (await policy(a.vm)).state === 'running');
      await remove(a.id);
    }
  });

  dbTest('0 and null are always on; an edit changes the live VM in place and rebuilds nothing; bad values are refused', async () => {
    const a = await live({ sleep_after_minutes: 0 });
    expect((await rig.app(a.id)).sleep_after_minutes).toBeNull();
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 0, auto_resume: false });

    const on = await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 10 });
    expect([on.status, on.body.sleep_after_minutes, on.body.redeploy_queued]).toEqual([200, 10, false]);
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 10, auto_resume: false });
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

    // An edit while it is stopped leaves its VM as it is; the monitor too.
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 7 });
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ state: 'stopped', auto_stop_minutes: 5, auto_resume: false });

    const go = await rig.call('POST', `/${a.id}/start`);
    expect(go.status).toBe(200);
    await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
    await monitorPass();
    expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 7 });
    await idle(a.vm);
    expect((await rig.visit(a.slug)).status).toBe(200);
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
    await monitorPass();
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
    expect(await policy(back.current_sandbox_id)).toMatchObject({ auto_stop_minutes: 5, auto_resume: false });
    await remove(a.id);
  });
});

const asleep = async (minutes = 5) => { const a = await live({ sleep_after_minutes: minutes }); await monitorPass(); await idle(a.vm); return a; };

describe('who may wake it', () => {
  const REFUSED = { status: 403, code: 'auto_resume_disabled' };
  const resume = async (vm: string) => { const r = await rig.resume(vm); return { status: r.status, code: r.body?.code }; };
  const starts = async (vm: string) => (await commands(vm, 'sandbox.start')).length;
  // credit_accounts: read before the start is claimed. volume_mounts: after, before the start is queued.
  for (const [when, table] of [['before', 'credit_accounts'], ['after', 'volume_mounts']] as const) {
    dbTest(`a Stop, or a lost grant, that lands while a visit is waking the app wins: ${when} the start is claimed`, async () => {
      const { patchOrgOverride } = await import('../config');
      const a = await asleep();
      const claimed = () => rig.until('the visit to be this far', async () => (await policy(a.vm)).state === (when === 'after' ? 'starting' : 'stopped'));
      expect(await rig.whileWaitingFor(table, () => resume(a.vm), async () => {
        await claimed();
        const stop = await rig.call('POST', `/${a.id}/stop`);
        // It is down when Stop says so, not once the visit has given up.
        expect([stop.status, stop.body.state, (await policy(a.vm)).state]).toEqual([200, 'stopped', 'stopped']);
      })).toEqual(REFUSED);
      expect([(await policy(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);

      await pg`UPDATE apps SET stopped_at = NULL WHERE id = ${a.id}`;
      let old: any;
      try {
        expect(await rig.whileWaitingFor(table, () => resume(a.vm), async () => { await claimed(); ({ old } = await patchOrgOverride(rig.org, { unset: ['apps'] }, 'apps-rig')); })).toEqual(REFUSED);
      } finally { await patchOrgOverride(rig.org, { set: { apps: old.apps as number } }, 'apps-rig'); }
      expect([(await policy(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);
      expect((await resume(a.vm)).status).toBe(200);
      await remove(a.id);
    });
  }

  dbTest('a Stop in the same instant as the claim: the claim is given back, or the VM is stopped as soon as it is up', async () => {
    const a = await asleep();
    // Commits with the claim, so the claim itself cannot have seen it.
    await pg.unsafe(`CREATE OR REPLACE FUNCTION rig_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE apps SET stopped_at = now() WHERE current_sandbox_id = NEW.id; RETURN NULL; END $$;
      CREATE TRIGGER rig_stop AFTER UPDATE ON sandboxes FOR EACH ROW WHEN (OLD.state = 'stopped' AND NEW.state = 'starting') EXECUTE FUNCTION rig_stop()`);
    try { expect(await resume(a.vm)).toEqual(REFUSED); } finally { await pg`DROP TRIGGER rig_stop ON sandboxes`; }
    expect([(await policy(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);

    // The other order: the VM was already starting when the owner stopped it.
    await pg`UPDATE apps SET stopped_at = NULL WHERE id = ${a.id}`;
    await pg`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now() WHERE id = ${a.vm}`;
    expect((await rig.call('POST', `/${a.id}/stop`)).body.state).toBe('stopped');
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${a.vm}`;
    await rig.until('the VM to stop', async () => (await policy(a.vm)).state === 'stopped');
    expect((await commands(a.vm, 'sandbox.stop')).at(-1)!.payload.discardMemory).toBe(true);
    await remove(a.id);
  });

  dbTest('only an app that is up on this VM, sleeps when idle and whose organization has Apps', async () => {
    const { patchOrgOverride } = await import('../config');
    const a = await asleep();
    const edgeSees = async () => (await rig.asEdge('GET', `/${a.vm}`)).body.autoResume;
    expect(await edgeSees()).toBe(true);

    const { old } = await patchOrgOverride(rig.org, { unset: ['apps'] }, 'apps-rig');
    try {
      expect(await resume(a.vm)).toEqual(REFUSED);
      expect((await rig.visit(a.slug)).status).toBe(404);
    } finally { await patchOrgOverride(rig.org, { set: { apps: old.apps as number } }, 'apps-rig'); }
    for (const no of [{ stopped_at: new Date() }, { deleted_at: new Date() }, { sleep_after_minutes: null }, { current_sandbox_id: 'sbx_another' }]) {
      const [was] = await pg`SELECT ${pg(Object.keys(no))} FROM apps WHERE id = ${a.id}`;
      await pg`UPDATE apps SET ${pg(no as any)} WHERE id = ${a.id}`;
      expect([await resume(a.vm), await edgeSees()]).toEqual([REFUSED, false]);
      await pg`UPDATE apps SET ${pg(was as any)} WHERE id = ${a.id}`;
    }

    // The VM's own preview URL is not the app's: it wakes nothing.
    await pg`UPDATE sandboxes SET exposed_ports = '[8080]', metadata = metadata || '{"exposures":{"8080":{"public":true,"has_token":false}}}' WHERE id = ${a.vm}`;
    const asked = rig.hints.length;
    expect((await rig.preview(a.vm)).status).not.toBe(200);
    expect(rig.hints.slice(asked).map((h) => h.autoResume)).toEqual([false]);
    expect(await starts(a.vm)).toBe(0);
    expect((await rig.visit(a.slug)).status).toBe(200);
    await remove(a.id);
  });

  dbTest('the sandbox API cannot turn waking on for an app\'s VM, and one that has it on still obeys its app', async () => {
    const { patchOrgOverride } = await import('../config');
    const a = await asleep();
    const on = await rig.sandbox('PATCH', `/${a.vm}`, { auto_resume: true });
    expect([on.status, on.body.code, (await policy(a.vm)).auto_resume]).toEqual([409, 'managed_by_app', false]);
    expect((await rig.sandbox('PATCH', `/${a.vm}`, { auto_resume: false, name: `n-${a.slug}` })).status).toBe(200);

    await pg`UPDATE sandboxes SET auto_resume = true WHERE id = ${a.vm}`;
    await pg`UPDATE apps SET stopped_at = now() WHERE id = ${a.id}`;
    expect(await resume(a.vm)).toEqual(REFUSED);
    await pg`UPDATE apps SET stopped_at = NULL WHERE id = ${a.id}`;
    const { old } = await patchOrgOverride(rig.org, { unset: ['apps'] }, 'apps-rig');
    try { expect(await resume(a.vm)).toEqual(REFUSED); } finally { await patchOrgOverride(rig.org, { set: { apps: old.apps as number } }, 'apps-rig'); }
    expect((await resume(a.vm)).status).toBe(200);
    await remove(a.id);
  });

  dbTest('a customer\'s own sandbox: its auto_resume decides, whatever app_id its metadata says and whether or not credit can be read', async () => {
    const a = await asleep();
    const template = (await rig.release(a.d)).template_id;
    const own = async (autoResume: boolean, appId: string) => {
      const id = await makeSandbox(pg, { orgId: rig.org, templateId: template, hostId: rig.host }, { state: 'stopped' });
      await pg`UPDATE sandboxes SET auto_resume = ${autoResume}, metadata = ${pg.json({ app_id: appId })} WHERE id = ${id}`;
      return id;
    };
    expect((await resume(await own(true, a.id))).status).toBe(200);
    expect((await resume(await own(true, 'customer-7'))).status).toBe(200);
    const off = await own(false, a.id);
    expect(await resume(off)).toEqual(REFUSED);
    expect((await rig.sandbox('PATCH', `/${off}`, { auto_resume: true })).status).toBe(200);
    expect((await resume(off)).status).toBe(200);

    const plain = await own(true, a.id);
    const { K, setConfig, resetConfig } = await import('../config');
    await setConfig(K.BILLING_ENFORCED, true, 'apps-sleep-test');
    await pg`ALTER TABLE credit_accounts RENAME TO credit_accounts_away`;
    try {
      expect(await resume(a.vm)).toEqual({ status: 429, code: 'credit_check_unavailable' });
      expect([(await policy(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);
      expect((await resume(plain)).status).toBe(200);
    } finally {
      await pg`ALTER TABLE credit_accounts_away RENAME TO credit_accounts`;
      await resetConfig(K.BILLING_ENFORCED, 'apps-sleep-test');
    }
    // They hold the app's template, which its deletion gives up.
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${rig.org} AND id <> ${a.vm} AND deleted_at IS NULL`;
    await remove(a.id);
  });
});

describe('the monitor and the owner', () => {
  dbTest('a VM that falls asleep while the monitor looks at it stays asleep, and costs no recovery', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor');
    const { platform } = await import('./platform');
    for (const during of ['probe', 'stopVm'] as const) {
      const a = await live({ sleep_after_minutes: 5 });
      await monitorPass();
      await pg`UPDATE app_runtime SET unhealthy_since = now() - interval '5 minutes' WHERE app_id = ${a.id}`;
      __setMonitorPlatformForTests(during === 'probe'
        ? { probe: async () => { await idle(a.vm); return { kind: 'no_answer', detail: 'gone' }; } }
        : { probe: async () => ({ kind: 'no_answer', detail: 'hung' }), stopVm: async (d, id) => { await idle(a.vm); return platform.stopVm(d, id); } });
      try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
      await monitorPass();
      expect(await commands(a.vm, 'sandbox.start')).toHaveLength(0);
      expect(await runtime(a.id)).toMatchObject({ health: 'sleeping', restarts: 0, next_restart_at: null });
      await remove(a.id);
    }
  });

  dbTest('a probe that was under way when the owner restarted the app does not undo the restart', async () => {
    const { __setMonitorPlatformForTests } = await import('./monitor');
    const { platform } = await import('./platform');
    // The second time the probe found the first restart still written down, as the next one is once it stopped the VM.
    for (const before of [null, 'restarting']) {
      const a = await live({ sleep_after_minutes: 5 });
      await monitorPass();
      await pg`UPDATE app_runtime SET detail = ${before} WHERE app_id = ${a.id}`;
      __setMonitorPlatformForTests({ probe: async (id, o) => {
        const answer = await platform.probe(id, o);
        expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
        return answer;
      } });
      try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
      await rig.until('the VM to boot', async () => (await commands(a.vm, 'sandbox.start')).length === 1 && (await policy(a.vm)).state === 'running');
      expect((await commands(a.vm, 'sandbox.stop')).map((c) => c.payload.discardMemory)).toEqual([true]);
      await healthy(a.id);
      expect(await runtime(a.id)).toMatchObject({ health: 'healthy', detail: null, restarts: 0 });
      await remove(a.id);
    }
  });

  dbTest('made always on while asleep, it is started though its recoveries ran out and the first tries fail', async () => {
    const { HEALTH, __setMonitorPlatformForTests } = await import('./monitor');
    const { platform } = await import('./platform');
    const down = { status: 503, body: { error: 'try again' }, retryAfterS: null };
    for (const failing of ['syncSleepPolicy', 'startVm'] as const) {
      const a = await live({ sleep_after_minutes: 5 });
      await monitorPass();
      await idle(a.vm);
      await pg`UPDATE app_runtime SET restarts = ${HEALTH.maxRecoveries} WHERE app_id = ${a.id}`;
      let left = 2;
      const real = platform[failing] as any;
      const flaky = async (...x: any[]) => (left-- > 0 ? down : real(...x));
      (platform as any)[failing] = flaky;
      __setMonitorPlatformForTests({ [failing]: flaky });
      try {
        expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null })).status).toBe(200);
        for (let i = 0; i < 3; i++) await monitorPass();
      } finally { (platform as any)[failing] = real; __setMonitorPlatformForTests(null); }
      await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
      await healthy(a.id);
      expect(await policy(a.vm)).toMatchObject({ auto_stop_minutes: 0 });
      expect(await runtime(a.id)).toMatchObject({ health: 'healthy', restarts: 0 });
      await remove(a.id);
    }
  });

  dbTest('a restart of a sleeping app boots it cold from its own disk, also when the process that took it is gone', async () => {
    const memory = async (vm: string) => (await pg`SELECT op, payload->>'discardMemory' AS cold FROM host_commands WHERE sandbox_id = ${vm} AND op IN ('sandbox.start', 'sandbox.stop') ORDER BY created_at`).map((c) => c.op === 'sandbox.start' ? 'start' : c.cold ? 'stop cold' : 'stop');
    // Its memory can only be let go of by a stop, so it is woken for one.
    const COLD: Awaited<ReturnType<typeof memory>> = ['stop', 'start', 'stop cold', 'start'];
    const a = await asleep(5);
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
    await rig.until('it to boot', async () => (await memory(a.vm)).length >= 4 && (await policy(a.vm)).state === 'running');
    expect(await memory(a.vm)).toEqual(COLD);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(a.vm);
    await rig.until('the restart to be over', async () => (await rig.call('GET', `/${a.id}`)).body.state === 'running');
    await healthy(a.id);
    expect(await runtime(a.id)).toMatchObject({ health: 'healthy', detail: null, restarts: 0 });
    await remove(a.id);

    // Only the health passes carry it on.
    const b = await asleep(5);
    await pg`UPDATE app_runtime SET detail = 'restarting without its memory' WHERE app_id = ${b.id}`;
    await healthy(b.id);
    expect(await memory(b.vm)).toEqual(COLD);
    expect(await runtime(b.id)).toMatchObject({ health: 'healthy', restarts: 0 });
    await remove(b.id);
  });
});

dbTest('a secret in what a VM or its host says of a failed wake, start, stop or check is kept nowhere', async () => {
  const { HEALTH, __setMonitorPlatformForTests } = await import('./monitor');
  const { platform } = await import('./platform');
  const said = 'refused: rt-s3cret-42 is wrong';
  const no = { status: 402, body: { error: said }, retryAfterS: null };
  const a = await live({ sleep_after_minutes: 5, runtime_env: { RELEASE: { value: 'x' }, KEY: { value: 'rt-s3cret-42', secret: true } } });
  await monitorPass();
  const real = { ...platform };
  /** A look (or an owner's action) with these answers, then everything the app's rows hold. */
  const after = async (answers: Record<string, unknown>, act: () => Promise<unknown> = () => monitorPass()) => {
    const on = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, async () => v]));
    Object.assign(platform, on); __setMonitorPlatformForTests({});
    try { await act(); } finally { Object.assign(platform, real); __setMonitorPlatformForTests(null); }
    const rows = [await runtime(a.id), await rig.app(a.id), await pg`SELECT * FROM app_deployments WHERE app_id = ${a.id}`, await pg`SELECT * FROM app_deployment_logs WHERE deployment_id = ${a.d}`];
    expect(JSON.stringify(rows)).not.toContain('rt-s3cret-42');
    return rows[0].detail as string;
  };
  const kept = 'refused: [REDACTED] is wrong';
  expect(await after({ probe: { kind: 'unreachable', detail: said } })).toBe(kept);
  expect(await after({ probe: { kind: 'no_answer', detail: said }, vmAnswers: true })).toBe(kept);
  // Unhealthy for long: the recovery's stop is refused.
  await pg`UPDATE app_runtime SET unhealthy_since = now() - interval '5 minutes' WHERE app_id = ${a.id}`;
  expect(await after({ probe: { kind: 'no_answer', detail: 'hung' }, vmAnswers: true, stopVm: no })).toBe(`hung, and its VM could not be restarted: ${kept}`);
  // The owner's restart is.
  expect(await after({ stopVm: no }, async () => {
    await pg`UPDATE app_runtime SET detail = 'restarting without its memory' WHERE app_id = ${a.id}`;
    await monitorPass();
  })).toBe(kept);
  // The wake of an app made always on while it sleeps is, now and at the next look.
  await monitorPass();
  await idle(a.vm);
  await after({ startVm: no }, () => rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null }));
  expect(await after({ startVm: no })).toBe(`the VM is stopped, and it could not be started: ${kept}`);
  expect((await runtime(a.id)).restarts).toBeLessThan(HEALTH.maxRecoveries);
  await remove(a.id);
});

dbTest('an edit that fails leaves the sleep policy, the VM and what was asked for as they were', async () => {
  const a = await asleep();
  const before = await runtime(a.id);
  await pg.unsafe(`CREATE FUNCTION refuse_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
    CREATE TRIGGER refuse_release BEFORE INSERT ON app_deployments FOR EACH ROW EXECUTE FUNCTION refuse_release()`);
  try { expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null, port: 9090 })).status).toBe(500); }
  finally { await pg.unsafe('DROP TRIGGER refuse_release ON app_deployments; DROP FUNCTION refuse_release()'); }
  expect([(await rig.app(a.id)).sleep_after_minutes, (await runtime(a.id)).detail]).toEqual([5, before.detail]);
  expect([await policy(a.vm), await commands(a.vm, 'sandbox.start')]).toMatchObject([{ state: 'stopped', auto_stop_minutes: 5 }, []]);
  expect((await rig.visit(a.slug)).status).toBe(200);
  await remove(a.id);
});

describe('across releases', () => {
  const deploy = async (id: string, image: string) => {
    const d = await rig.ended((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image } })).body.deployment.id);
    expect(d.status).toBe('live');
    return d;
  };
  const rollback = async (id: string, to: number) => rig.ended((await rig.call('POST', `/${id}/rollback`, { to_release: to })).body.deployment.id);

  dbTest('a rollback during the drain boots the release again when its VM is asleep, and takes over one that runs without it falling asleep', async () => {
    TUNING.drainMs = 20_000;
    try {
      const a = await rig.create('web:1', 'x', { sleep_after_minutes: 5 });
      const v1 = await rig.ended(a.d);
      await monitorPass();
      await idle(v1.sandbox_id);
      await deploy(a.id, 'web:2');
      const v3 = await rollback(a.id, 1);
      expect([v3.status, v3.error]).toEqual(['live', null]);
      expect(v3.steps.map((s: any) => s.status)).toEqual(['skipped', 'skipped', 'done', 'done', 'done']);
      expect(v3.sandbox_id).not.toBe(v1.sandbox_id);

      await monitorPass();
      expect(await policy(v3.sandbox_id)).toMatchObject({ auto_stop_minutes: 5, auto_resume: false });
      await deploy(a.id, 'web:2');
      const v5 = await rollback(a.id, 3);
      expect([v5.status, v5.sandbox_id]).toEqual(['live', v3.sandbox_id]);
      // Always on until the monitor sees it live, as a VM the deploy boots.
      expect(await policy(v3.sandbox_id)).toMatchObject({ state: 'running', auto_stop_minutes: 0, auto_resume: false });
      await monitorPass();
      expect(await policy(v3.sandbox_id)).toMatchObject({ auto_stop_minutes: 5, auto_resume: false });
      await remove(a.id);
    } finally { TUNING.drainMs = 0; }
  });

  dbTest('until a rollback goes live the release it replaces sleeps and wakes by its own policy, and one the owner sets meanwhile stays', async () => {
    const a = await live({});
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 5 });
    const v2 = await deploy(a.id, 'web:2');
    await monitorPass();
    await idle(v2.sandbox_id);
    for (const chosen of [undefined, 9]) {
      rig.holdBoots = true;
      const back = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id;
      try {
        await rig.until('the rollback to boot', async () => (await rig.release(back)).status === 'booting');
        expect((await rig.app(a.id)).sleep_after_minutes).toBe(5);
        if (chosen) await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: chosen });
        expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${(await rig.app(a.id)).current_sandbox_id}` });
      } finally { rig.holdBoots = false; }
      const d = await rig.ended(back);
      expect(d.status).toBe('live');
      expect((await rig.app(a.id)).sleep_after_minutes).toBe(chosen ?? null);
      await monitorPass();
      expect((await policy(d.sandbox_id)).auto_stop_minutes).toBe(chosen ?? 0);
      // Again, from a sleeping release.
      if (!chosen) { await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 5 }); await monitorPass(); await idle(d.sandbox_id); }
    }
    await rig.settled(a.id);
    await remove(a.id);
  });

  dbTest('a rollback to a release from before the policy is always on, whether or not its shape was recorded', async () => {
    for (const config of [null, { port: 8080, health_path: '/', health_allow_auth: false, cpu: null, ram_mb: null, disk_gb: null, region: null }]) {
      const a = await live({ sleep_after_minutes: 5 });
      await deploy(a.id, 'web:2');
      await rig.settled(a.id);
      await pg`UPDATE app_deployments SET config = ${config ? pg.json(config) : null} WHERE id = ${a.d}`;
      expect((await rollback(a.id, 1)).status).toBe('live');
      expect((await rig.app(a.id)).sleep_after_minutes).toBeNull();
      await rig.settled(a.id);
      await remove(a.id);
    }
  });

  dbTest('an app booted again after its VM was lost keeps the policy its owner last set, also after a rollback', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    await deploy(a.id, 'web:2');
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null });
    // To a release that slept after 5, from always on; then the owner turns it off again.
    const back = await rollback(a.id, 1);
    expect([back.status, (await rig.app(a.id)).sleep_after_minutes]).toEqual(['live', 5]);
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null });
    await rig.settled(a.id);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${back.sandbox_id}`;
    await monitorPass();
    const again = await rig.until('a new VM', async () => { const x = await rig.app(a.id); return x.current_sandbox_id !== back.sandbox_id && x; });
    await rig.settled(a.id);
    expect((await rig.app(a.id)).sleep_after_minutes).toBeNull();
    // The release itself is recorded as it was made.
    const made = await rig.release(again.current_deployment_id);
    expect([made.source.image, made.config.sleep_after_minutes, 'sleep_replaces' in made.config]).toEqual(['web:1', 5, false]);
    await monitorPass();
    expect((await policy(again.current_sandbox_id)).auto_stop_minutes).toBe(0);
    await remove(a.id);
  });

  dbTest('made always on while asleep, it is started each time and spends none of the monitor\'s recoveries', async () => {
    const a = await live({ sleep_after_minutes: 5 });
    for (const [i, off] of [null, 0].entries()) {
      await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 5 });
      await monitorPass();
      await idle(a.vm);
      await monitorPass();
      expect((await rig.app(a.id)).state).toBe('sleeping');
      expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: off })).body.sleep_after_minutes).toBeNull();
      await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
      expect(await commands(a.vm, 'sandbox.start')).toHaveLength(i + 1);
      await healthy(a.id);
      expect(await runtime(a.id)).toMatchObject({ health: 'healthy', restarts: 0 });
      expect(await policy(a.vm)).toMatchObject({ state: 'running', auto_stop_minutes: 0, auto_resume: false });
    }
    // Still falling asleep when it was asked for: the monitor's next look starts it, also not a recovery.
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 5 });
    await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${a.vm}`;
    await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: null });
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    await monitorPass();
    await rig.until('the VM to run', async () => (await policy(a.vm)).state === 'running');
    expect((await runtime(a.id)).restarts).toBe(0);
    await remove(a.id);
  });
});
