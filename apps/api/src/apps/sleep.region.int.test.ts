// Scale to zero in a region whose copy of the global tables is behind.
//
// apps and credit_accounts are written in the home region and replicated
// (db/ownership.ts). Here the home is a second schema of the test database,
// which dbGlobal finds first, and the replication a trigger that can be held.
// Run: bun test src/apps/sleep.region.int.test.ts
import { afterAll, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';

// Before anything loads db/global.ts, so nothing that does is imported statically.
const { url } = await import('../db/client');
process.env.PT_DATABASE_URL_GLOBAL = `${url}${url.includes('?') ? '&' : '?'}search_path=home,public`;
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { Rig } = await import('./testRig');
// The guest agent is stood in for by one that says which VM it is.
const agent = { ...(await import('../invmAgent')) };
mock.module('../invmAgent', () => ({ ...agent, execInvm: async (vm: string) => ({ ok: true, exit_code: 0, stdout: `from ${vm}`, stderr: '' }) }));

setDefaultTimeout(240_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
let enforceIdleStop: typeof import('../reconciler').enforceIdleStop;

beforeAll(async () => {
  if (!DB_READY) return;
  const cols = (await pg`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'apps'`).map((r) => `"${r.c}"`);
  await pg.unsafe(`
    CREATE SCHEMA home;
    CREATE TABLE home.apps (LIKE public.apps INCLUDING ALL);
    CREATE TABLE home.credit_accounts (LIKE public.credit_accounts INCLUDING ALL);
    CREATE TABLE home.held (n int);
    CREATE FUNCTION home.replicate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM home.held) THEN
        INSERT INTO public.apps (${cols}) SELECT ${cols.map((c) => `NEW.${c}`)} ON CONFLICT (id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`)};
      END IF; RETURN NULL; END $$;
    CREATE TRIGGER replicate AFTER INSERT OR UPDATE ON home.apps FOR EACH ROW EXECUTE FUNCTION home.replicate();`);
  await rig.up();
  await pg`INSERT INTO home.credit_accounts SELECT * FROM public.credit_accounts WHERE org_id = ${rig.org}`;
  const { GLOBAL_DB_IS_SEPARATE } = await import('../db/global');
  expect(GLOBAL_DB_IS_SEPARATE).toBe(true);
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 45_000, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
  ({ enforceIdleStop } = await import('../reconciler'));
});
afterAll(async () => { if (DB_READY) { await rig.down(); await pg`DROP SCHEMA home CASCADE`; } await pg.end(); });

const vm = async (id: string) => (await pg`SELECT state, auto_stop_minutes, lifecycle_claimed_at FROM sandboxes WHERE id = ${id}`)[0]!;
const starts = async (id: string) => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`).length;
const live = async (extra = {}) => {
  const a = await rig.create('web:1', 'x', extra);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  await monitorPass();
  return { ...a, vm: d.sandbox_id as string };
};
const idle = async (id: string) => {
  await pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${id}`;
  await enforceIdleStop();
  await rig.until('the VM to sleep', async () => (await vm(id)).state === 'stopped');
};
const behind = async <T>(work: () => Promise<T>): Promise<T> => {
  await pg`INSERT INTO home.held VALUES (1)`;
  try { return await work(); } finally { await pg`DELETE FROM home.held`; }
};

dbTest('an app its owner just let sleep is left asleep by a monitor whose copy still says always on', async () => {
  const a = await live();
  await behind(async () => {
    expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 1 })).status).toBe(200);
    expect((await rig.app(a.id)).sleep_after_minutes).toBeNull(); // this region's copy
    await monitorPass();
    expect((await vm(a.vm)).auto_stop_minutes).toBe(1);
    await idle(a.vm);
    await monitorPass(); await monitorPass();
    expect([await vm(a.vm), await starts(a.vm)]).toMatchObject([{ state: 'stopped', auto_stop_minutes: 1 }, 0]);
    expect((await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]).toMatchObject({ restarts: 0 });
  });
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('a visit does not wake an app on credit already spent, nor on a stop not replicated yet', async () => {
  const { K, setConfig, resetConfig } = await import('../config');
  const a = await live({ sleep_after_minutes: 5 });
  await idle(a.vm);
  await setConfig(K.BILLING_ENFORCED, true, 'apps-sleep-test');
  await pg`UPDATE home.credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
  try {
    expect(await rig.resume(a.vm)).toMatchObject({ status: 402, body: { code: 'insufficient_credits' } });
  } finally {
    await pg`UPDATE home.credit_accounts SET balance_micros = 1000000000 WHERE org_id = ${rig.org}`;
    await resetConfig(K.BILLING_ENFORCED, 'apps-sleep-test');
  }
  await behind(async () => {
    await pg`UPDATE home.apps SET stopped_at = now() WHERE id = ${a.id}`;
    expect(await rig.resume(a.vm)).toMatchObject({ status: 403, body: { code: 'auto_resume_disabled' } });
  });
  expect([(await vm(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('when the home region cannot be asked, the claim is given back at once and the visitor may try again', async () => {
  const a = await live({ sleep_after_minutes: 5 });
  await idle(a.vm);
  try {
    const r = await rig.whileWaitingFor('volume_mounts', () => rig.resume(a.vm), async () => {
      await rig.until('the claim', async () => (await vm(a.vm)).state === 'starting');
      await pg.unsafe(`ALTER TABLE home.apps RENAME TO apps_away;
        CREATE VIEW home.apps AS SELECT * FROM home.apps_away WHERE 1 / (CASE WHEN id IS NULL THEN 1 ELSE 0 END) = 1`);
    });
    expect(r).toMatchObject({ status: 429, body: { code: 'wake_failed' } });
    expect((await vm(a.vm)).state).toBe('stopped');
    // Not even asked for the claim.
    expect(await rig.resume(a.vm)).toMatchObject({ status: 429, body: { code: 'wake_failed' } });
  } finally { await pg.unsafe(`DROP VIEW home.apps; ALTER TABLE home.apps_away RENAME TO apps`); }
  expect([(await vm(a.vm)).state, await starts(a.vm)]).toEqual(['stopped', 0]);
  expect((await rig.resume(a.vm)).status).toBe(200);
  await rig.until('the VM to run', async () => (await vm(a.vm)).state === 'running');
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

for (const n of [1, 2]) dbTest(`a command and a log are of the release that is live, and of a stopped app there are none, whatever this copy says yet: ${n} VM${n > 1 ? 's' : ''}`, async () => {
  const { TUNING } = await import('./worker');
  TUNING.drainMs = 60_000;
  const a = await live();
  if (n > 1) {
    await pg`UPDATE home.apps SET replicas = 2 WHERE id = ${a.id}`;
    await rig.until('two VMs', async () => { await monitorPass(); return (await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id} AND state = 'serving'`).length === 2; });
  }
  const exec = () => rig.call('POST', `/${a.id}/exec`, { cmd: ['hostname'] }), logs = () => rig.call('GET', `/${a.id}/logs`);
  await behind(async () => {
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
    expect((await rig.ended(d)).status).toBe('live');
    expect((await rig.app(a.id)).current_deployment_id).toBe(a.d); // this region's copy, and its VM still runs
    const its = (await pg`SELECT sandbox_id FROM app_vms WHERE deployment_id = ${d} AND state = 'serving'`).map((v) => v.sandbox_id);
    expect(its.length).toBe(n);
    for (const r of [await exec(), await logs()]) { expect(r.status).toBe(200); expect(its).toContain(r.body.vm); }
    await pg`UPDATE home.apps SET stopped_at = now() WHERE id = ${a.id}`;
    for (const r of [await exec(), await logs()]) expect([r.status, r.body.state]).toEqual([409, 'stopped']);
    // Stopped after the command had found its VM, and before it was let in.
    await pg`UPDATE home.apps SET stopped_at = NULL WHERE id = ${a.id}`;
    const r = await rig.whileWaitingFor('sandboxes', exec, async () => { await pg`UPDATE home.apps SET stopped_at = now() WHERE id = ${a.id}`; });
    expect([r.status, r.body.state]).toEqual([409, 'stopped']);
    await pg`UPDATE home.apps SET stopped_at = NULL WHERE id = ${a.id}`;
  });
  TUNING.drainMs = 0;
  await pg`UPDATE home.apps SET updated_at = now() WHERE id = ${a.id}`; // the copy catches up
  await rig.call('DELETE', `/${a.id}`);
});
