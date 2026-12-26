// When an app's alerts fire and end: the real deploys, health checks and
// evaluator over a real Postgres (apps/testRig.ts), at times the test chooses.
// Run: bun test src/apps/alerts.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitor: typeof import('./monitor');
let alerts: typeof import('./alerts');
const S = 1000, MIN = 60 * S;
const at = (ms: number) => new Date(Date.now() + ms);

beforeAll(async () => {
  if (DB_READY) await rig.up(); // before the modules that read where the edge is
  monitor = await import('./monitor'); alerts = await import('./alerts');
  if (!DB_READY) return;
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
/** The region's first look is now: every app a test makes comes after it. */
beforeEach(async () => { if (DB_READY) { await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`; await alerts.alertsPass(); } });
afterEach(() => { rig.answers.clear(); monitor.__setMonitorPlatformForTests(null); });
afterAll(async () => { if (DB_READY) { await rig.down(); await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`; } await pg.end(); });

const live = async (release: string, extra = {}) => { const a = await rig.create('web:1', release, extra); const d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return a; };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
const events = (id: string) => pg`SELECT id, kind, ref, detail, fired_at, resolved_at, resolution FROM app_alert_events WHERE app_id = ${id} ORDER BY fired_at`;
/** The checks, then the evaluator, as both are at `ms` from now. */
const look = async (ms: number) => { await monitor.monitorPass(at(ms)); await alerts.alertsPass(at(ms)); };
const every30s = async (from: number, to: number) => { for (let t = from; t <= to; t += 30 * S) await look(t); };

describe('the app is down', () => {
  dbTest('an app that crashes over and over: told of once, after two minutes, and over once it has answered for one', async () => {
    const a = await live('crash');
    await look(0);
    rig.answers.set('crash', { down: true });
    await every30s(30 * S, 2 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    // The monitor restarts it meanwhile, and it fails again: one outage, not two.
    await every30s(2 * MIN + 30 * S, 6 * MIN);
    const [e, ...more] = await events(a.id);
    expect([e!.kind, e!.ref, e!.resolved_at, more]).toEqual(['app_down', null, null, []]);
    expect(e!.detail).toBeString();
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts[0]).toMatchObject({ kind: 'app_down', state: 'firing' });

    rig.answers.clear();
    await rig.until('the VM to run', async () => { await look(40 * MIN); return (await rig.call('GET', `/${a.id}`)).body.health === 'healthy'; });
    expect((await events(a.id))[0]!.resolved_at).toBeNull();
    // It looked well once and is not any more: that is no recovery.
    rig.answers.set('crash', { status: 500 });
    await look(41 * MIN + 10 * S);
    expect((await events(a.id))[0]!.resolved_at).toBeNull();
    rig.answers.clear();
    await every30s(42 * MIN, 43 * MIN);
    expect(await events(a.id)).toMatchObject([{ id: e!.id, resolution: 'recovered' }]);
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts[0]).toMatchObject({ kind: 'app_down', state: 'ok' });
    await remove(a.id);
    expect(await events(a.id)).toHaveLength(0);
  });

  dbTest('a host that cannot be reached counts, and two processes that look at once make one alert', async () => {
    const a = await live('dark');
    await look(0);
    monitor.__setMonitorPlatformForTests({ probe: async () => ({ kind: 'unreachable', detail: 'the host does not answer' }) as any });
    await look(MIN);
    await monitor.monitorPass(at(3 * MIN + S));
    const again = './alerts?another-process', other: typeof alerts = await import(again);
    await Promise.all([alerts, other].map((m) => m.alertsPass(at(3 * MIN + S))));
    expect(await events(a.id)).toMatchObject([{ kind: 'app_down', detail: 'the host does not answer', resolved_at: null }]);
    await remove(a.id);
  });

  dbTest('old checks say nothing: neither that it is down, nor that it is up again', async () => {
    const a = await live('stale');
    await look(0);
    rig.answers.set('stale', { status: 500 });
    await look(30 * S);
    // The checks have stopped. Whoever leads next goes on from what was written.
    await alerts.alertsPass(at(10 * MIN));
    expect(await events(a.id)).toHaveLength(0);
    await look(11 * MIN);
    expect(await events(a.id)).toHaveLength(1);
    rig.answers.clear();
    await pg`UPDATE app_runtime SET health = 'healthy', healthy_since = ${at(11 * MIN)}, unhealthy_since = NULL WHERE app_id = ${a.id}`;
    await alerts.alertsPass(at(20 * MIN));
    expect((await events(a.id))[0]!.resolved_at).toBeNull();
    await remove(a.id);
  });

  dbTest('stopped, switched off or asleep, it is not down: what was told of ends without a word, and nothing new starts', async () => {
    const down = async (name: string, extra = {}) => { const a = await live(name, extra); await look(0); rig.answers.set(name, { status: 500 }); await every30s(30 * S, 3 * MIN); expect(await events(a.id)).toHaveLength(1); return a; };
    const a = await down('stopped');
    await rig.call('POST', `/${a.id}/stop`);
    await every30s(4 * MIN, 8 * MIN);
    expect(await events(a.id)).toMatchObject([{ resolution: 'stopped' }]);

    const b = await down('silenced');
    await rig.call('PUT', `/${b.id}/alerts/app_down`, { on: false });
    await every30s(4 * MIN, 8 * MIN);
    expect(await events(b.id)).toMatchObject([{ resolution: 'off' }]);
    // On again, two whole minutes are counted from then.
    await rig.call('PUT', `/${b.id}/alerts/app_down`, { on: true });
    await look(8 * MIN + 30 * S); await look(9 * MIN);
    expect(await events(b.id)).toHaveLength(1);

    const c = await live('sleeper', { sleep_after_minutes: 5 });
    await look(0);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${(await rig.app(c.id)).current_sandbox_id}`;
    await every30s(30 * S, 8 * MIN);
    expect(await events(c.id)).toHaveLength(0);
    for (const x of [a, b, c]) await remove(x.id);
  });

  dbTest('the first time it looks, an app that is down already is left alone, until it has been well', async () => {
    const a = await live('old');
    await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`;
    await pg`DELETE FROM app_alert_state`;
    rig.answers.set('old', { status: 500 });
    await every30s(30 * S, 6 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    rig.answers.clear();
    await rig.until('the VM to run', async () => { await look(40 * MIN); return (await rig.call('GET', `/${a.id}`)).body.health === 'healthy'; });
    rig.answers.set('old', { status: 500 });
    await every30s(41 * MIN, 44 * MIN);
    expect(await events(a.id)).toHaveLength(1);
    await remove(a.id);
  });
});

describe('a deploy failed', () => {
  const fails = async (id: string) => { rig.builds.set('docker.io/library/web:broken', { fail: 'the image has no such tag' }); const d = await rig.deploy(id, 'web:broken'); expect((await rig.ended(d)).status).toBe('failed'); await rig.settled(id); return d; };
  const failed = async (id: string) => (await events(id)).filter((e) => e.kind === 'deploy_failed');

  dbTest('told of once per release, with its error, and over when a newer one is live', async () => {
    const a = await live('fine');
    const d = await fails(a.id);
    const again = './alerts?another-process', other: typeof alerts = await import(again);
    await Promise.all([alerts, other].map((m) => m.alertsPass()));
    await alerts.alertsPass();
    const [e, ...more] = await failed(a.id);
    expect([e!.ref, e!.resolved_at, more]).toEqual([d, null, []]);
    expect(e!.detail).toContain('no such tag');
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts[1]).toMatchObject({ kind: 'deploy_failed', state: 'firing' });

    const d2 = await fails(a.id);
    await alerts.alertsPass();
    expect((await failed(a.id)).map((x) => x.ref)).toEqual([d, d2]);
    await rig.ended(await rig.deploy(a.id, 'web:1')); await rig.settled(a.id);
    await alerts.alertsPass();
    // Over is over: the release that failed is never told of again.
    await alerts.alertsPass();
    expect((await failed(a.id)).map((x) => x.resolution)).toEqual(['recovered', 'recovered']);
    await remove(a.id);
  });

  dbTest('one a dead control plane left behind counts; one that ended over an hour ago, or before this ran, does not', async () => {
    const [a, b, c] = [await live('left'), await live('late'), await live('before')];
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, created_at) VALUES (${`dpl_left_${a.id}`}, ${a.id}, ${rig.org}, 9, '{}'::jsonb, 'building', now() - interval '2 hours')`;
    expect(await (await import('./worker')).closeAbandonedDeploys()).toBeGreaterThan(0);
    await pg`UPDATE app_deployments SET finished_at = now() - interval '61 minutes' WHERE id = ${await fails(b.id)}`;
    await alerts.alertsPass();
    expect((await failed(a.id)).map((e) => e.detail)).toEqual(['deploy abandoned: the control plane running it stopped before it finished']);
    expect(await failed(b.id)).toHaveLength(0);

    await fails(c.id);
    await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`;
    const first = './alerts?first-of-its-region';
    await (await import(first) as typeof alerts).alertsPass(at(S));
    expect(await failed(c.id)).toHaveLength(0);
    await fails(c.id);
    await pg`UPDATE app_deployments SET finished_at = ${at(2 * S)} WHERE app_id = ${c.id} AND status = 'failed' AND seq = (SELECT max(seq) FROM app_deployments WHERE app_id = ${c.id})`;
    await alerts.alertsPass(at(3 * S));
    expect(await failed(c.id)).toHaveLength(1);
    for (const x of [a, b, c]) await remove(x.id);
  });

  dbTest('told of while the app sleeps; not while it is stopped or silenced, nor later what failed while it was silenced', async () => {
    const [a, b, c] = [await live('halted'), await live('napping', { sleep_after_minutes: 5 }), await live('quiet')];
    await rig.call('PUT', `/${c.id}/alerts/deploy_failed`, { on: false });
    for (const x of [a, b, c]) await fails(x.id);
    await pg`UPDATE apps SET stopped_at = now() WHERE id = ${a.id}`;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${(await rig.app(b.id)).current_sandbox_id}`;
    await look(0);
    await rig.call('PUT', `/${c.id}/alerts/deploy_failed`, { on: true });
    await alerts.alertsPass();
    expect((await rig.call('GET', `/${b.id}`)).body.state).toBe('sleeping');
    expect([await failed(a.id), await failed(b.id), await failed(c.id)].map((e) => e.length)).toEqual([0, 1, 0]);
    await rig.call('PUT', `/${b.id}/alerts/deploy_failed`, { on: false });
    await alerts.alertsPass();
    expect((await failed(b.id))[0]!.resolution).toBe('off');
    for (const x of [a, b, c]) await remove(x.id);
  });
});

describe('CPU and disk', () => {
  /** What the VMs last reported at `ms`: CPU for the app as a whole, disk for each VM. */
  const measured = async (id: string, ms: number, cpu: number, disk: number[] = [10]) => {
    await pg`UPDATE app_runtime SET metrics = ${pg.json([{ t: Math.floor(at(ms).getTime() / 1000), cpu_pct: cpu, mem_mb: 100 }])} WHERE app_id = ${id}`;
    const vms = await pg`SELECT sandbox_id FROM app_vms WHERE app_id = ${id} AND state = 'serving' ORDER BY id`;
    for (const [i, v] of vms.entries()) await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ vmDisk: { usedPct: disk[i] ?? 0, at: at(ms).toISOString() } })} WHERE id = ${v.sandbox_id}`;
  };
  const during = async (id: string, from: number, to: number, cpu: number, disk?: number[]) => { for (let t = from; t <= to; t += 30 * S) { await measured(id, t, cpu, disk); await alerts.alertsPass(at(t)); } };
  const told = async (id: string) => (await pg`SELECT kind, value, threshold, resolution FROM app_alert_events WHERE app_id = ${id} ORDER BY fired_at`).map((e) => ({ ...e }));

  dbTest('off unless asked for; then told of after the time and above the limit its owner chose, and over after two minutes back under it', async () => {
    const a = await live('busy');
    await during(a.id, 0, 12 * MIN, 99, [95]);
    expect(await told(a.id)).toEqual([]);
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts.slice(2)).toMatchObject([
      { kind: 'cpu', on: false, threshold: 90, unit: '%', for_minutes: 10, state: 'off' }, { kind: 'disk', on: false, threshold: 80, unit: '%', for_minutes: 10, state: 'off' }]);

    expect((await rig.call('PUT', `/${a.id}/alerts/cpu`, { on: true, threshold: 50, for_minutes: 5 })).body).toMatchObject({ on: true, threshold: 50, for_minutes: 5, state: 'no_data' });
    // One look under the limit, and the five minutes start again.
    await during(a.id, 20 * MIN, 24 * MIN, 80); await during(a.id, 24 * MIN + 30 * S, 25 * MIN, 50); await during(a.id, 25 * MIN + 30 * S, 30 * MIN, 97.44);
    expect(await told(a.id)).toEqual([]);
    await during(a.id, 30 * MIN + 30 * S, 33 * MIN, 97.44);
    expect(await told(a.id)).toEqual([{ kind: 'cpu', value: 97.4, threshold: 50, resolution: null }]);
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts[2]).toMatchObject({ kind: 'cpu', state: 'firing', value: 97.4 });
    // Up and down around the limit is one alert.
    await during(a.id, 34 * MIN, 35 * MIN, 20); await during(a.id, 35 * MIN + 30 * S, 36 * MIN, 90); await during(a.id, 37 * MIN, 38 * MIN, 20);
    expect(await told(a.id)).toHaveLength(1);
    expect((await told(a.id))[0]!.resolution).toBeNull();
    await during(a.id, 38 * MIN + 30 * S, 39 * MIN + 30 * S, 20);
    expect((await told(a.id))[0]!.resolution).toBe('recovered');
    await remove(a.id);
  });

  dbTest('old numbers say nothing: they start no alert, end none, and a stretch with a hole in it starts again', async () => {
    const a = await live('quietly');
    for (const kind of ['cpu', 'disk']) await rig.call('PUT', `/${a.id}/alerts/${kind}`, { on: true, threshold: 50, for_minutes: 1 });
    const looks = async (from: number, to: number) => { for (let t = from; t <= to; t += 30 * S) await alerts.alertsPass(at(t)); };
    await measured(a.id, -10 * MIN, 99, [99]);
    await looks(0, 5 * MIN);
    expect(await told(a.id)).toEqual([]);
    // (The disk's age is read by the real clock, so from here only the CPU's is played with.)
    await rig.call('PUT', `/${a.id}/alerts/disk`, { on: false });
    await during(a.id, 6 * MIN, 6 * MIN + 30 * S, 99);
    await looks(9 * MIN, 12 * MIN);
    await during(a.id, 13 * MIN, 13 * MIN + 30 * S, 99);
    expect(await told(a.id)).toEqual([]);
    await during(a.id, 14 * MIN, 14 * MIN + 30 * S, 99);
    expect(await told(a.id)).toHaveLength(1);
    await looks(20 * MIN, 25 * MIN);
    expect((await told(a.id))[0]!.resolution).toBeNull();
    // Files alone, from here on: there is no CPU to be busy.
    await pg`UPDATE app_deployments SET site_id = 'site' WHERE id = ${(await rig.app(a.id)).current_deployment_id}`;
    await looks(26 * MIN, 28 * MIN);
    expect((await told(a.id))[0]!.resolution).toBe('recovered');
    await remove(a.id);
  });

  dbTest('disk is its fullest VM\'s; asleep, stopped or silenced, what was told of ends without a word', async () => {
    const full = async (name: string, extra = {}) => { const a = await live(name, extra); await rig.call('PUT', `/${a.id}/alerts/disk`, { on: true, for_minutes: 1 }); await during(a.id, 0, 2 * MIN, 1, [5, 91]); return a; };
    const [a, b] = [await full('two', { replicas: 2 }), await live('dozer', { sleep_after_minutes: 5 })];
    expect(await told(a.id)).toEqual([{ kind: 'disk', value: 91, threshold: 80, resolution: null }]);
    await rig.call('PUT', `/${b.id}/alerts/disk`, { on: true, for_minutes: 1 });
    await during(b.id, 0, 2 * MIN, 1, [85]);
    expect(await told(b.id)).toHaveLength(1);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${(await rig.app(b.id)).current_sandbox_id}`;
    await rig.call('PUT', `/${a.id}/alerts/disk`, { on: false });
    await look(3 * MIN);
    await alerts.alertsPass(at(3 * MIN + 30 * S));
    expect([(await told(a.id))[0]!.resolution, (await told(b.id))[0]!.resolution]).toEqual(['off', 'asleep']);
    for (const x of [a, b]) await remove(x.id);
  });
});

dbTest('kept: the newest 200 of an app and 30 days, never an outage that goes on or an alert not told of yet', async () => {
  const a = await live('kept');
  const day = 24 * 60 * MIN, name = (id: string) => `${id}_${a.id}`;
  const put = (id: string, ago: number, notifyAt: Date | null = null) => pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, ref, fired_at, resolved_at, notify_at)
    VALUES (${name(id)}, ${a.id}, ${rig.org}, 'deploy_failed', ${name(id)}, ${at(-ago)}, ${at(-ago)}, ${notifyAt})`;
  const ids = async () => (await events(a.id)).map((e) => (e.id as string).split('_')[0]!);
  await put('old', 31 * day); await put('owed', 33 * day, new Date()); await put('new', day);
  await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, fired_at) VALUES (${name('open')}, ${a.id}, ${rig.org}, 'app_down', ${at(-32 * day)})`;
  await alerts.pruneAlerts();
  expect(await ids()).toEqual(['owed', 'open', 'new']);

  await pg`DELETE FROM app_alert_events WHERE id = ${name('open')}`;
  for (let i = 0; i < 205; i++) await put(`n${i}`, 2 * day + i * MIN);
  await look(0);
  rig.answers.set('kept', { status: 500 });
  await every30s(30 * S, 3 * MIN);
  const left = await ids();
  expect([left.length, left.includes('owed'), left.includes('n197'), left.includes('n198')]).toEqual([201, true, true, false]);
  await remove(a.id);
});

test('one VM that answers is enough, one bad answer is not a VM that does, and an owner\'s restart has more time', () => {
  const now = new Date(), ago = (ms: number) => new Date(now.getTime() - ms);
  const vm = (x = {}) => ({ health: 'healthy', healthySince: ago(5 * MIN), unhealthySince: null, checkedAt: ago(5 * S), restart: null, restarts: 0, detail: null, ...x }) as any;
  const sick = vm({ health: 'unhealthy', healthySince: null, unhealthySince: ago(MIN), detail: '/ answered 500' });
  const up = (vms: any[], sleeps = false, looked: Date | null = now) => alerts.upOf(vms, sleeps, looked, now);
  expect(up([sick, vm()])).toEqual({ is: 'up', since: ago(5 * MIN) });
  expect(up([vm({ healthySince: null, unhealthySince: ago(S), detail: 'x' })])).toMatchObject({ is: 'down', restarting: false });
  expect(up([sick, vm({ checkedAt: ago(2 * MIN) })]).is).toBe('unknown');
  expect(up([vm({ health: 'unknown', restart: 'cold', checkedAt: ago(9 * MIN) })])).toMatchObject({ is: 'down', restarting: true });
  expect(up([vm({ health: 'unknown', restart: 'start', restarts: 2 })])).toEqual({ is: 'down', restarting: false, detail: 'it was restarted, and has not answered since' });
  expect(up([vm({ health: 'sleeping', checkedAt: ago(9 * MIN) }), sick], true).is).toBe('asleep');
  expect(up([])).toMatchObject({ is: 'down', detail: 'no VM serves it' });
  expect(up([], false, null).is).toBe('unknown');
});
