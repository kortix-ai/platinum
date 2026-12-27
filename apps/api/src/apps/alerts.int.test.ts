// When an app's alerts fire and end: the real deploys, health checks and
// evaluator over a real Postgres (apps/testRig.ts), at times the test chooses.
// Run: bun test src/apps/alerts.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { cleanupOrg, makeOrg } from '../test/factories';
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
/** Whether the agent in every VM answers: the rig has none. */
let agents = true;
const stand = (p: Parameters<typeof monitor.__setMonitorPlatformForTests>[0] = {}) => monitor.__setMonitorPlatformForTests({ vmAnswers: async () => agents, ...p });
/** The region's first look is now: every app a test makes comes after it. */
beforeEach(async () => { agents = true; stand(); if (DB_READY) { await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`; await alerts.alertsPass(); } });
afterEach(() => { rig.answers.clear(); monitor.__setMonitorPlatformForTests(null); });
afterAll(async () => { if (DB_READY) { await rig.down(); await pg`DELETE FROM region_state WHERE key LIKE 'app_alerts:%'`; } await pg.end(); });

const live = async (release: string, extra = {}) => { const a = await rig.create('web:1', release, extra); const d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return a; };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
const events = (id: string) => pg`SELECT id, kind, ref, detail, fired_at, resolved_at, resolution FROM app_alert_events WHERE app_id = ${id} ORDER BY fired_at`;
/** The checks, then the evaluator, as both are at `ms` from now. */
const look = async (ms: number) => { await monitor.monitorPass(at(ms)); await alerts.alertsPass(at(ms)); };
/** Half a minute is enough for a VM to finish what it was told. */
const still = () => rig.until('no VM to be on its way', async () => !(await pg`SELECT 1 FROM sandboxes WHERE org_id = ${rig.org} AND state IN ('provisioning', 'starting', 'stopping')`).length);
const every30s = async (from: number, to: number, step = 30 * S) => { for (let t = from; t <= to; t += step) { await still(); await look(t); } };
/** The monitor has given up on restarting it: it stays as it is. */
const leftDown = (id: string) => pg`UPDATE app_runtime SET restarts = 5 WHERE app_id = ${id}`;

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

  const unreachable = () => stand({ probe: async () => ({ kind: 'unreachable', detail: 'the host did not answer' }) as any });

  dbTest('two processes that look at once make one alert', async () => {
    const a = await live('twice');
    await look(0);
    await leftDown(a.id);
    rig.answers.set('twice', { status: 500 });
    agents = false; // a wrong answer of its own is enough
    await every30s(30 * S, 2 * MIN);
    await monitor.monitorPass(at(2 * MIN + 30 * S));
    const again = './alerts?another-process', other: typeof alerts = await import(again);
    await Promise.all([alerts, other].map((m) => m.alertsPass(at(2 * MIN + 30 * S))));
    expect(await events(a.id)).toMatchObject([{ kind: 'app_down', detail: '/ answered 500', resolved_at: null }]);
    await remove(a.id);
  });

  dbTest('an app that could not be asked is not down, however long; the wait is not counted, and what was told of stays open', async () => {
    const a = await live('dark');
    await look(0);
    await leftDown(a.id);
    unreachable();
    await every30s(30 * S, 10 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    // One minute of wrong answers, ten of none, and one more: two in all.
    stand();
    rig.answers.set('dark', { status: 500 });
    await every30s(10 * MIN + 30 * S, 11 * MIN + 30 * S);
    unreachable();
    await every30s(12 * MIN, 22 * MIN);
    expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts[0]).toMatchObject({ kind: 'app_down', state: 'no_data', since: null });
    stand();
    await every30s(22 * MIN + 30 * S, 23 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    await every30s(23 * MIN + 30 * S, 24 * MIN);
    expect(await events(a.id)).toMatchObject([{ detail: '/ answered 500', resolved_at: null }]);
    unreachable();
    await every30s(24 * MIN + 30 * S, 30 * MIN);
    expect(await events(a.id)).toMatchObject([{ resolved_at: null }]);
    await remove(a.id);
  });

  dbTest('no answer counts only while its VM answers another way: else it may be the network, whatever the host\'s edge says', async () => {
    const a = await live('silent');
    await look(0);
    const vm = (await rig.app(a.id)).current_sandbox_id;
    agents = false;
    rig.answers.set('silent', { down: true });
    // It is restarted all the same, and that is refused.
    stand({ stopVm: async () => ({ status: 409, body: { error: 'busy' }, retryAfterS: null }) as any });
    await every30s(30 * S, 8 * MIN);
    expect((await pg`SELECT restarts > 0 AS tried FROM app_runtime WHERE app_id = ${a.id}`)[0]!.tried).toBe(true);
    expect(await events(a.id)).toHaveLength(0);
    // The host's edge is too busy to ask it.
    agents = true;
    await leftDown(a.id);
    try {
      rig.edgeSays.set(vm, 'edge-transport-overloaded');
      await every30s(8 * MIN + 30 * S, 11 * MIN);
      // It knows of no such VM, and the VM answers.
      rig.edgeSays.set(vm, 'not-running');
      await every30s(11 * MIN + 30 * S, 14 * MIN);
    } finally { rig.edgeSays.delete(vm); }
    expect(await events(a.id)).toHaveLength(0);
    await every30s(14 * MIN + 30 * S, 17 * MIN);
    expect(await events(a.id)).toMatchObject([{ detail: 'upstream-unreachable' }]);
    await remove(a.id);
  });

  dbTest('old checks and rounds that did not run say nothing: neither that it is down, nor that it is up again', async () => {
    const a = await live('stale');
    await look(0);
    await leftDown(a.id);
    rig.answers.set('stale', { status: 500 });
    await look(30 * S);
    // The checks have stopped. Whoever leads next goes on from what was written.
    await alerts.alertsPass(at(10 * MIN));
    await look(11 * MIN);
    // Neither ran for ten minutes, and it is down again as they do.
    await look(21 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    await every30s(21 * MIN + 30 * S, 23 * MIN);
    expect(await events(a.id)).toHaveLength(1);
    rig.answers.clear();
    await pg`UPDATE app_runtime SET health = 'healthy', healthy_since = ${at(22 * MIN)}, unhealthy_since = NULL WHERE app_id = ${a.id}`;
    await alerts.alertsPass(at(30 * MIN));
    expect((await events(a.id))[0]!.resolved_at).toBeNull();
    await remove(a.id);
  });

  dbTest('a host that says nothing: its apps are not down, whatever is written of their VMs meanwhile', async () => {
    const host = `${rig.host}_a`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at) VALUES (${host}, 'fr-par', 'tz', '127.0.0.9', 'lost', 1, 1, 1, now() - interval '10 minutes', now())`;
    const a = await live('lost'), vm = (await rig.app(a.id)).current_sandbox_id;
    await look(0);
    await leftDown(a.id);
    unreachable();
    await pg`UPDATE sandboxes SET host_id = ${host} WHERE id = ${vm}`;
    await every30s(30 * S, 5 * MIN);
    // As reconciler.ts gives up on it.
    await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${vm}`;
    await every30s(5 * MIN + 30 * S, 10 * MIN);
    expect(await events(a.id)).toHaveLength(0);
    // The host speaks again, and its VM has ended.
    await pg`UPDATE sandboxes SET host_id = ${rig.host} WHERE id = ${vm}`;
    await every30s(10 * MIN + 30 * S, 13 * MIN);
    expect(await events(a.id)).toMatchObject([{ detail: 'the VM is failed-start' }]);
    stand();
    await remove(a.id);
    await pg`DELETE FROM hosts WHERE id = ${host}`;
  });

  /** What whoever runs the platform is told of many apps that are down. */
  const heard = async (work: (held: () => number) => Promise<void>) => {
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try { await work(() => said.mock.calls.filter((c) => String(c[0]).includes('apps.alerts.held')).length); } finally { said.mockRestore(); }
  };
  /** Five apps that answer wrong and are left so: of three organizations, or of one. */
  const five = async (of: 'three' | 'one', work: (all: { id: string }[], told: () => Promise<number>) => Promise<void>) => {
    const { K, cfgJson, setConfig } = await import('../config'), overrides = cfgJson<any>(K.ORG_OVERRIDES);
    const orgs = of === 'three' ? [await makeOrg(pg), await makeOrg(pg)] : [];
    await setConfig(K.ORG_OVERRIDES, { ...overrides, ...Object.fromEntries(orgs.map((o) => [o, { apps: 20 }])) }, 'apps-rig');
    const all = await Promise.all(['m1', 'm2', 'm3', 'm4', 'm5'].map((n) => live(n)));
    const owned = async (id: string, org: string) => { for (const [t, c] of [['apps', 'id'], ['app_deployments', 'app_id'], ['app_alert_events', 'app_id'], ['app_alert_state', 'app_id']] as const) await pg`UPDATE ${pg(t)} SET org_id = ${org} WHERE ${pg(c)} = ${id}`; };
    try {
      for (const [i, o] of orgs.entries()) await owned(all[i]!.id, o);
      await look(0);
      for (const x of all) await leftDown(x.id);
      await work(all, async () => (await Promise.all(all.map((a) => events(a.id)))).flat().length);
    } finally {
      for (const x of all) { await owned(x.id, rig.org); await remove(x.id); }
      await setConfig(K.ORG_OVERRIDES, overrides, 'apps-rig');
      for (const o of orgs) await cleanupOrg(pg, o);
    }
  };
  const answer = (names: string[], plan: { status: number } | null) => { for (const n of names) if (plan) rig.answers.set(n, plan); else rig.answers.delete(n); };
  const ALL = ['m1', 'm2', 'm3', 'm4', 'm5'];

  dbTest('five apps of three organizations down at once are our trouble: only we are told, once, and what is still down after it is counted from there', () => heard((held) => five('three', async (_, told) => {
    answer(ALL.slice(0, 3), { status: 500 });
    await look(30 * S);
    answer(ALL, { status: 500 });
    await every30s(MIN, 6 * MIN);
    expect([await told(), held()]).toEqual([0, 1]);
    answer(ALL.slice(0, 3), null);
    await every30s(6 * MIN + 30 * S, 7 * MIN + 30 * S);
    expect(await told()).toBe(0);
    await every30s(8 * MIN, 8 * MIN + 30 * S);
    expect([await told(), held()]).toEqual([2, 1]);
  })));

  dbTest('it is kept from them for half an hour at most, also when it comes and goes: then they are told, and we are again', () => heard((held) => five('three', async (_, told) => {
    answer(ALL, { status: 500 });
    await every30s(30 * S, 10 * MIN);
    answer(ALL, null);
    await every30s(10 * MIN + 30 * S, 12 * MIN);
    answer(ALL, { status: 500 });
    await every30s(12 * MIN + 30 * S, 29 * MIN + 30 * S, MIN);
    await look(30 * MIN);
    expect([await told(), held()]).toEqual([0, 1]);
    await look(30 * MIN + 30 * S);
    expect([await told(), held()]).toEqual([5, 2]);
    await every30s(31 * MIN + 30 * S, 70 * MIN, MIN);
    expect([await told(), held()]).toEqual([5, 2]);
  })), 120_000);

  dbTest('five apps of one organization are its own trouble: it is told of each', () => heard((held) => five('one', async (_, told) => {
    answer(ALL, { status: 500 });
    await every30s(30 * S, 2 * MIN + 30 * S);
    expect([await told(), held()]).toEqual([5, 0]);
  })));

  dbTest('stopped, switched off or asleep, it is not down: what was told of ends without a word, and nothing new starts', async () => {
    const down = async (name: string, extra = {}) => { const a = await live(name, extra); await look(0); await leftDown(a.id); rig.answers.set(name, { status: 500 }); await every30s(30 * S, 3 * MIN); expect(await events(a.id)).toHaveLength(1); return a; };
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
    await leftDown(a.id);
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

  dbTest('nobody is told that a preview is down or that its deploy failed, while the app beside it is told of both', async () => {
    const [a, b] = [await live('previewed'), await live('beside')];
    for (const x of [a, b]) { await fails(x.id); await leftDown(x.id); rig.answers.set(x === a ? 'previewed' : 'beside', { status: 500 }); }
    const previewOf = (of: string | null) => pg`UPDATE apps SET preview_of = ${of}, preview_repository = ${of && 700}, preview_number = ${of && 12} WHERE id = ${a.id}`;
    await previewOf(b.id);
    await every30s(0, 3 * MIN);
    expect([await events(a.id), (await events(b.id)).map((e) => e.kind).sort()]).toEqual([[], ['app_down', 'deploy_failed']]);
    await previewOf(null);
    for (const x of [a, b]) await remove(x.id);
  });

  dbTest('two that failed between two looks are both told of; one that a newer release made good is written down as over, whatever the clocks say', async () => {
    const a = await live('fast');
    const [d1, d2] = [await fails(a.id), await fails(a.id)];
    await rig.ended(await rig.deploy(a.id, 'web:1')); await rig.settled(a.id);
    // The control plane that switched to it is a minute behind the one that saw the others fail.
    await pg`UPDATE app_deployments SET finished_at = finished_at - interval '1 minute' WHERE app_id = ${a.id} AND status = 'live'`;
    await alerts.alertsPass();
    expect((await failed(a.id)).map((e) => [e.ref, e.resolution])).toEqual([[d1, 'recovered'], [d2, 'recovered']]);
    // And one a minute ahead does not make an older release a newer one.
    const d3 = await fails(a.id);
    await pg`UPDATE app_deployments SET finished_at = now() + interval '1 minute' WHERE app_id = ${a.id} AND status = 'live'`;
    await alerts.alertsPass();
    expect((await failed(a.id)).filter((e) => !e.resolved_at).map((e) => e.ref)).toEqual([d3]);
    await remove(a.id);
  });

  dbTest('newer goes by the number alone, also once the record of the release that failed is gone', async () => {
    const a = await live('pruned');
    const [d, d2] = [await fails(a.id), await fails(a.id)];
    await alerts.alertsPass();
    await pg`DELETE FROM app_deployments WHERE id = ${d}`; // as worker.ts pruneDeployments does, to all but the newest
    // The clock of the control plane that switched to the older one was ahead.
    await pg`UPDATE app_deployments SET finished_at = now() + interval '1 minute' WHERE app_id = ${a.id} AND status = 'live'`;
    await alerts.alertsPass();
    expect((await failed(a.id)).map((e) => [e.ref, e.resolution])).toEqual([[d, null], [d2, null]]);
    // That of the one that switched to the newer one is behind.
    await rig.ended(await rig.deploy(a.id, 'web:1')); await rig.settled(a.id);
    await pg`UPDATE app_deployments SET finished_at = now() - interval '1 hour' WHERE app_id = ${a.id} AND status = 'live'`;
    await alerts.alertsPass();
    expect((await failed(a.id)).map((e) => [e.ref, e.resolution])).toEqual([[d, 'recovered'], [d2, 'recovered']]);
    await remove(a.id);
  });

  dbTest('one that was told of is not told again within its hour, however many alerts come after it', async () => {
    const a = await live('crowded');
    const d = await fails(a.id);
    await alerts.alertsPass();
    const [first] = await failed(a.id);
    await rig.ended(await rig.deploy(a.id, 'web:1')); await rig.settled(a.id);
    await alerts.alertsPass();
    await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, fired_at, resolved_at, resolution)
      SELECT 'ale_' || ${a.id} || n, ${a.id}, ${rig.org}, 'app_down', now() + n * interval '1 second', now() + n * interval '2 seconds', 'recovered' FROM generate_series(1, 205) n`;
    const d2 = await fails(a.id); // another one, so what is too much goes
    await alerts.alertsPass(at(S)); await alerts.alertsPass(at(2 * S));
    expect((await failed(a.id)).map((e) => [e.id, e.ref])).toEqual([[first!.id, d], [expect.any(String), d2]]);
    expect((await events(a.id)).length).toBeLessThanOrEqual(202);
    await remove(a.id);
  });

  dbTest('those not to be told of never keep another waiting, however many there are', async () => {
    const crowd = `app_crowd_${process.pid}_`;
    await pg`INSERT INTO apps (id, org_id, slug, source, port, alerts) SELECT ${crowd} || n, ${rig.org}, ${`crowd-${process.pid}-`} || n, '{}'::jsonb, 80, '{"deploy_failed":{"on":false}}'::jsonb FROM generate_series(1, 600) n`;
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, finished_at) SELECT 'dpl_' || id, id, org_id, 1, '{}'::jsonb, 'failed', now() FROM apps WHERE id LIKE ${`${crowd}%`}`;
    await pg`UPDATE apps SET deleted_at = now() WHERE id LIKE ${`${crowd}%`}`; // out of the way of this one's creation
    const a = await live('behind');
    await fails(a.id);
    await pg`UPDATE apps SET deleted_at = NULL WHERE id LIKE ${`${crowd}%`}`;
    try { await alerts.alertsPass(); } finally { await pg`UPDATE apps SET deleted_at = now() WHERE id LIKE ${`${crowd}%`}`; }
    expect(await failed(a.id)).toHaveLength(1);
    expect(await pg`SELECT 1 FROM app_alert_events WHERE app_id LIKE ${`${crowd}%`}`).toHaveLength(0);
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
  await leftDown(a.id);
  rig.answers.set('kept', { status: 500 });
  await every30s(30 * S, 3 * MIN);
  const left = await ids();
  expect([left.length, left.includes('owed'), left.includes('n197'), left.includes('n198')]).toEqual([201, true, true, false]);
  await remove(a.id);
});

test('one VM that answers is enough, and an app is down only when every one of its VMs is known to be', () => {
  const now = new Date(), ago = (ms: number) => new Date(now.getTime() - ms);
  const vm = (x = {}, state: string | null = 'running', silent = false) => ({ state, silent, v: { health: 'healthy', healthySince: ago(5 * MIN), unhealthySince: null, checkedAt: ago(5 * S), restart: null, restarts: 0, detail: null, ...x } as any });
  const sick = vm({ health: 'unhealthy', healthySince: null, unhealthySince: ago(MIN), detail: '/ answered 500' });
  const unasked = { health: 'unknown', healthySince: null, detail: 'the host did not answer' };
  const up = (vms: any[], sleeps = false, looked: Date | null = now) => alerts.upOf(vms, sleeps, looked, now);
  expect(up([sick, vm()])).toEqual({ is: 'up' });
  expect(up([vm({ healthySince: null, unhealthySince: ago(S), detail: 'x' })])).toEqual({ is: 'down', detail: 'x', restarting: false });
  expect([up([sick, vm({ checkedAt: ago(2 * MIN) })]).is, up([sick, vm(unasked)]).is, up([vm(unasked)]).is]).toEqual(['unknown', 'unknown', 'unknown']);
  // Ended is down without a check; on its way is not, whatever a check said before, and neither is one that may be asleep.
  for (const state of ['stopped', 'archived', 'failed-start', 'deleted', null]) expect(up([vm(unasked, state)]).is).toBe('down');
  for (const state of ['starting', 'stopping', 'restoring', 'migrating']) expect(up([{ ...sick, state }]).is).toBe('unknown');
  expect([up([vm(unasked, 'stopped')], true).is, up([vm(unasked, 'deleted')], true).is]).toEqual(['unknown', 'down']);
  // Its host has said nothing for long: that it has ended is a guess then. What the app itself answers is none.
  expect([up([vm(unasked, 'failed-start', true)]).is, up([vm(unasked, 'running', true)]).is, up([vm({}, 'running', true)]).is, up([{ ...sick, silent: true }]).is]).toEqual(['unknown', 'unknown', 'up', 'down']);
  expect(up([vm({ health: 'unknown', healthySince: null, unhealthySince: ago(MIN), restart: 'cold' })]).is).toBe('unknown');
  expect(up([vm({ ...unasked, restart: 'start' }, 'stopped')])).toMatchObject({ is: 'down', restarting: true });
  // Stopped by the monitor, to be started again: no end, unless it is still so a minute later.
  const ours = { health: 'unknown', healthySince: null, restart: 'start', restarts: 2 };
  expect(up([vm(ours, 'stopped')]).is).toBe('unknown');
  expect(up([vm({ ...ours, checkedAt: ago(2 * MIN) }, 'stopped')])).toEqual({ is: 'down', detail: 'its VM does not run', restarting: false });
  expect(up([vm({ ...ours, detail: 'no room for it' }, 'stopped')])).toMatchObject({ is: 'down', detail: 'no room for it', restarting: false });
  expect(up([vm({ health: 'sleeping', checkedAt: ago(9 * MIN) }), sick], true).is).toBe('asleep');
  expect(up([])).toMatchObject({ is: 'down', detail: 'no VM serves it' });
  expect(up([], false, null).is).toBe('unknown');
});
