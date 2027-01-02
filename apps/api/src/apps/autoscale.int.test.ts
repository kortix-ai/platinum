// An app whose number of VMs the platform moves (autoscale.ts): the health pass, the deploy worker and the routes over a
// real Postgres (apps/testRig.ts). The tests write the CPU a host would report.
// Run: bun test src/apps/autoscale.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
let SCALE: typeof import('./autoscale').SCALE;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 100, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
  ({ SCALE } = await import('./autoscale'));
});
afterEach(() => { rig.builds.clear(); rig.answers.clear(); rig.holdBoots = false; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const RANGE = { min: 1, max: 4, cpu: 70 };
const range = (id: string, r: object | null) => pg`UPDATE apps SET autoscale = ${r && pg.json(r as any)} WHERE id = ${id}`;
const live = async (extra: Record<string, unknown> = {}) => {
  const a = await rig.create('web:1', 'v1', extra);
  expect((await rig.ended(a.d)).status).toBe('live');
  await rig.settled(a.id); await monitorPass();
  await range(a.id, RANGE);
  return a;
};
const note = async (id: string) => (await pg`SELECT autoscale FROM app_runtime WHERE app_id = ${id}`)[0]?.autoscale ?? null;
const wants = async (id: string) => (await rig.app(id)).replicas as number;
const serving = async (id: string) => (await pg`SELECT 1 FROM app_vms WHERE app_id = ${id} AND state = 'serving'`).length;
/** Every VM of the app served for long, and its host just said this of its CPU, `agoS` ago. */
const cpu = async (id: string, pct: number, agoS = 0, upS = 600) => {
  await pg`UPDATE app_vms SET state_at = now() - ${`${upS} seconds`}::interval WHERE app_id = ${id} AND state = 'serving'`;
  await pg`UPDATE sandboxes SET started_at = now() - ${`${upS} seconds`}::interval,
    metadata = metadata || ${pg.json({ res: { cpuPct: pct, memCurrentBytes: 1e8, since: new Date(Date.now() - agoS * 1000 - 30_000).toISOString(), at: new Date(Date.now() - agoS * 1000).toISOString() } })} WHERE id IN (SELECT sandbox_id FROM app_vms WHERE app_id = ${id})`;
};
/** Ten minutes in which the app used `pct` on `vms` VMs. */
const quiet = (id: string, pct: number, vms: number) => pg`UPDATE app_runtime SET metrics = ${pg.json(Array.from({ length: 10 }, (_, i) => ({ t: Math.floor(Date.now() / 1000) - 595 + i * 60, cpu_pct: pct, mem_mb: 1, vms, cpu_missing: 0 })))} WHERE app_id = ${id}`;
const longAgo = (id: string) => pg`UPDATE app_runtime SET autoscale = jsonb_set(autoscale, '{last,at}', '"2026-01-01T00:00:00.000Z"') WHERE app_id = ${id}`;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); expect(await rig.vms()).toEqual([]); };

dbTest('busy it gets more VMs without a release, says why, and gives them up one by one once it was quiet', async () => {
  const a = await live();
  await cpu(a.id, 92);
  await monitorPass();
  expect(await wants(a.id)).toBe(2);
  expect((await note(a.id)).last).toMatchObject({ from: 1, to: 2, reason: 'CPU was at 92 % on 1 VM' });
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await cpu(a.id, 100);
  await monitorPass();
  expect(await wants(a.id)).toBe(3);
  await rig.until('three VMs', async () => await serving(a.id) === 3);
  await monitorPass();
  expect((await note(a.id)).adding).toBeUndefined();

  await cpu(a.id, 5); await quiet(a.id, 5, 3);
  await monitorPass();
  expect(await wants(a.id)).toBe(3); // just went up
  await longAgo(a.id);
  await monitorPass();
  expect(await wants(a.id)).toBe(2);
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await cpu(a.id, 5);
  await monitorPass();
  expect(await wants(a.id)).toBe(2); // two minutes from one to the next
  expect((await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).length).toBe(1);
  await remove(a.id);
});

dbTest('left alone: without a range, on an old sample, on one from its start, while a deploy is under way, asleep, stopped', async () => {
  const a = await live({ sleep_after_minutes: 5 });
  const stays = async () => { await monitorPass(); expect(await wants(a.id)).toBe(1); };
  await range(a.id, null); await cpu(a.id, 99); await stays();
  await range(a.id, RANGE);
  await cpu(a.id, 99, 100); await stays();
  await cpu(a.id, 99, 0, 30); await stays();
  await cpu(a.id, 99);
  rig.builds.set('docker.io/library/long:1', { ms: 60_000 });
  const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'long:1' } })).body.deployment.id;
  await stays();
  await rig.call('POST', `/${a.id}/deployments/${d}/cancel`);
  await rig.ended(d); await rig.settled(a.id);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${(await rig.app(a.id)).current_sandbox_id}`;
  await stays(); await stays();
  expect((await rig.app(a.id)).state).toBe('sleeping');
  await rig.call('POST', `/${a.id}/stop`);
  await stays();
  expect(await note(a.id)).toBeNull();
  await remove(a.id);
});

dbTest('without credits nothing is added, and the owner is told once; with them it is', async () => {
  const a = await live();
  await pg`UPDATE credit_accounts SET balance_micros = -1000000 WHERE org_id = ${rig.org}`;
  const { K, setConfig, resetConfig } = await import('../config');
  await setConfig(K.BILLING_ENFORCED, true, 'apps-rig');
  try {
    await cpu(a.id, 95);
    await rig.until('it to say why', async () => { await monitorPass(); return !!(await note(a.id))?.waits; });
    expect([(await note(a.id)).waits, await wants(a.id)]).toEqual([expect.stringContaining('insufficient credits'), 1]);
    const at = async () => (await pg`SELECT xmin::text AS x FROM apps WHERE id = ${a.id}`)[0]!.x, was = await at();
    await monitorPass();
    expect(await at()).toBe(was);
  } finally { await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`; await resetConfig(K.BILLING_ENFORCED, 'apps-rig'); }
  await rig.until('it to add one', async () => { await cpu(a.id, 95); await monitorPass(); return await wants(a.id) === 2; });
  expect((await note(a.id)).waits).toBeUndefined();
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await remove(a.id);
});

dbTest('over its share of the organization, a step of several becomes one, and then none', async () => {
  const { patchOrgOverride } = await import('../config');
  const a = await live({ replicas: 2 });
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  const [v] = await pg`SELECT cpu FROM sandboxes WHERE org_id = ${rig.org} AND deleted_at IS NULL LIMIT 1`;
  const { old } = await patchOrgOverride(rig.org, { set: { maxTotalCpu: 3 * v!.cpu } }, 'apps-rig');
  try {
    await range(a.id, { min: 1, max: 9, cpu: 40 });
    await monitorPass(); await cpu(a.id, 100); await monitorPass();
    expect(await wants(a.id)).toBe(3);
    await rig.until('three VMs', async () => await serving(a.id) === 3);
    await monitorPass(); await cpu(a.id, 100); await monitorPass();
    expect([await wants(a.id), typeof (await note(a.id)).waits]).toEqual([3, 'string']);
  } finally { await patchOrgOverride(rig.org, { set: { maxTotalCpu: old.maxTotalCpu as number } }, 'apps-rig'); }
  await remove(a.id);
});

dbTest('a VM that never comes is given back after five minutes, the app is not called degraded for it, and the next try waits', async () => {
  const a = await live();
  rig.holdBoots = true;
  await cpu(a.id, 95); await monitorPass();
  expect(await wants(a.id)).toBe(2);
  await monitorPass();
  expect((await rig.app(a.id)).state).toBe('running');
  await cpu(a.id, 95);
  await monitorPass(new Date(Date.now() + SCALE.arriveMs + 1000));
  expect([await wants(a.id), (await note(a.id)).last.reason]).toEqual([1, '1 VM did not start within 5 minutes']);
  await cpu(a.id, 95); await monitorPass();
  expect(await wants(a.id)).toBe(1);
  rig.holdBoots = false;
  await remove(a.id);
});

dbTest('two control planes that look at once make one step', async () => {
  const a = await live();
  const { autoscale } = await import('./autoscale'), { liveRelease, asItIs } = await import('./deploys');
  await cpu(a.id, 95);
  const app = (await asItIs(a.id))!, d = (await liveRelease(app))!;
  await Promise.all([autoscale(app, d), autoscale(app, d), autoscale(app, d)]);
  expect(await wants(a.id)).toBe(2);
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await remove(a.id);
});

dbTest('a look that writes after another has made a step does not undo what that one wrote', async () => {
  const a = await live();
  const { autoscale } = await import('./autoscale'), { liveRelease, asItIs } = await import('./deploys');
  const app = (await asItIs(a.id))!, d = (await liveRelease(app))!;
  const newer = { last: { at: new Date().toISOString(), from: 1, to: 2, reason: 'another look' }, adding: new Date().toISOString() };
  // One look that has only to clear why nothing was added, one that would make a step itself.
  for (const pct of [50, 95]) {
    await cpu(a.id, pct);
    await pg`UPDATE app_runtime SET autoscale = '{"waits":"no credits"}' WHERE app_id = ${a.id}`;
    let slow: Promise<void> | undefined;
    // The other has written, and commits once this one has read and is at its own write.
    await pg.begin(async (tx) => {
      await tx`UPDATE app_runtime SET autoscale = ${tx.json(newer)} WHERE app_id = ${a.id}`;
      slow = autoscale(app, d);
      await Bun.sleep(1000);
    });
    await slow;
    expect([pct, await note(a.id), await wants(a.id)]).toEqual([pct, newer, 1]);
  }
  await remove(a.id);
});

dbTest('visitors whom access control turns away never reach a VM, however many: there is nothing to scale for', async () => {
  const a = await live({ access_mode: 'password', access_secret: 'correct horse battery' });
  rig.seen.length = 0;
  const got = await Promise.all(Array.from({ length: 200 }, () => rig.visit(a.slug)));
  expect([got.some((r) => r.body.startsWith('sandbox ')), rig.seen.length]).toEqual([false, 0]);
  await remove(a.id);
});

dbTest('a number outside the range, as a control plane that does not know of ranges writes it, is brought back into it; up only with credits', async () => {
  const a = await live();
  await range(a.id, { min: 2, max: 3, cpu: 70 });
  await pg`UPDATE credit_accounts SET balance_micros = -1000000 WHERE org_id = ${rig.org}`;
  const { K, setConfig, resetConfig } = await import('../config');
  await setConfig(K.BILLING_ENFORCED, true, 'apps-rig');
  try {
    await rig.until('it to say why', async () => { await monitorPass(); return !!(await note(a.id))?.waits; });
    expect(await wants(a.id)).toBe(1);
  } finally { await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`; await resetConfig(K.BILLING_ENFORCED, 'apps-rig'); }
  await rig.until('it to be brought up', async () => { await monitorPass(); return await wants(a.id) === 2; });
  expect((await note(a.id)).last).toMatchObject({ from: 1, to: 2, reason: 'the range is 2 to 3' });
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await pg`UPDATE apps SET replicas = 5 WHERE id = ${a.id}`;
  await monitorPass();
  expect(await wants(a.id)).toBe(3);
  await remove(a.id);
});

dbTest('a number over the range, written while a release is on its way: that comes up with no more than the range allows, and the number is brought back once it is over', async () => {
  const a = await live();
  await range(a.id, { min: 1, max: 3, cpu: 70 });
  const release = async (image: string) => {
    rig.builds.set(`docker.io/library/${image}:1`, { ms: 1500 });
    return (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `${image}:1` } })).body.deployment.id as string;
  };
  // Nobody looks at the app before the release is there.
  const d = await release('one');
  await pg`UPDATE apps SET replicas = 5 WHERE id = ${a.id}`;
  let most = 0;
  await rig.until('it to be live', async () => { most = Math.max(most, (await pg`SELECT 1 FROM app_vms WHERE deployment_id = ${d}`).length); return (await rig.app(a.id)).current_deployment_id === d; });
  await rig.settled(a.id);
  expect([most, await wants(a.id), await serving(a.id)]).toEqual([3, 5, 3]);
  // The health pass looks while one is on its way.
  await release('two');
  await monitorPass();
  expect(await wants(a.id)).toBe(5);
  await rig.settled(a.id);
  await monitorPass();
  expect(await wants(a.id)).toBe(3);
  await range(a.id, { min: 4, max: 5, cpu: 70 });
  await monitorPass();
  expect(await wants(a.id)).toBe(4);
  await rig.settled(a.id);
  await remove(a.id);
});

dbTest('nothing moves while a release command runs, nor after a cancel while it can still run, in the range or outside it', async () => {
  const a = await live();
  let over = () => {};
  rig.releaseCmds.set('migrate', { until: new Promise<void>((r) => { over = r; }) });
  await pg`UPDATE apps SET release_cmd = ${pg.json(['migrate'])} WHERE id = ${a.id}`;
  const stay = async () => {
    for (const n of [1, 9]) {
      await pg`UPDATE apps SET replicas = ${n} WHERE id = ${a.id}`;
      await cpu(a.id, 99); await monitorPass();
      expect([await wants(a.id), await note(a.id)]).toEqual([n, null]);
    }
  };
  try {
    const d = await rig.deploy(a.id, 'cmd:1');
    await rig.until('the command to run', async () => rig.ran.length > 0);
    await stay();
    rig.holdDeletes = true;
    await rig.call('POST', `/${a.id}/deployments/${d}/cancel`);
    await rig.until('it to be cancelled', async () => (await rig.release(d)).status === 'cancelled');
    expect((await rig.release(d)).release_sandbox_id).not.toBeNull();
    await stay();
    rig.holdDeletes = false;
    await rig.until('its VM to end', async () => !(await rig.release(d)).release_sandbox_id);
  } finally { rig.holdDeletes = false; over(); rig.releaseCmds.clear(); }
  await monitorPass();
  expect(await wants(a.id)).toBe(4);
  await remove(a.id);
});

dbTest('a step up that a long release came between has its time from the end of that release', async () => {
  const a = await live();
  rig.holdBoots = true;
  await cpu(a.id, 95); await monitorPass();
  expect(await wants(a.id)).toBe(2);
  rig.builds.set('docker.io/library/long:1', { ms: 60_000 });
  const d = await rig.deploy(a.id, 'long:1');
  // It took longer than a VM may take to come.
  await pg`UPDATE app_runtime SET autoscale = jsonb_set(autoscale, '{adding}', ${pg.json(new Date(Date.now() - SCALE.arriveMs - 60_000).toISOString())}) WHERE app_id = ${a.id}`;
  await rig.call('POST', `/${a.id}/deployments/${d}/cancel`);
  await rig.ended(d);
  await monitorPass();
  expect([await wants(a.id), (await note(a.id)).gave_up]).toEqual([2, undefined]);
  rig.holdBoots = false;
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await remove(a.id);
});

dbTest('an app that takes long to start and was started again: what that uses is no load', async () => {
  const a = await live();
  await pg`UPDATE app_deployments SET config = config || '{"start_timeout_minutes":15}' WHERE id = ${a.d}`;
  await pg`UPDATE app_runtime SET health = 'unknown', healthy_since = NULL, unhealthy_since = NULL WHERE app_id = ${a.id}`;
  rig.answers.set('v1', { down: true });
  await cpu(a.id, 99); await monitorPass();
  expect([await wants(a.id), (await rig.app(a.id)).state]).toEqual([1, 'running']);
  rig.answers.clear();
  await cpu(a.id, 99); await monitorPass();
  expect(await wants(a.id)).toBe(2);
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await remove(a.id);
});

dbTest('a VM whose CPU nobody reports: the others still bring one more, none is taken away, and the owner is told until it is heard of', async () => {
  const a = await live({ replicas: 2 });
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  const [v] = await rig.vms(), told = async () => (await note(a.id))?.waits;
  const mute = () => pg`UPDATE sandboxes SET metadata = metadata - 'res' WHERE id = ${v!.id as string}`;
  await cpu(a.id, 5); await quiet(a.id, 5, 2); await mute();
  await monitorPass();
  expect([await wants(a.id), await told()]).toEqual([2, 'the CPU of 1 VM was not reported for 5 minutes; until it is, none is taken away']);
  await cpu(a.id, 95); await mute();
  await monitorPass();
  expect([await wants(a.id), (await note(a.id)).last.reason]).toEqual([3, 'CPU was at 95 % on 1 of 2 VMs']);
  await rig.until('three VMs', async () => await serving(a.id) === 3);
  await cpu(a.id, 50); await monitorPass();
  expect(await told()).toBeUndefined();
  await remove(a.id);
});

const patch = (id: string, body: Record<string, unknown>) => rig.call('PATCH', `/${id}`, body);
const view = async (id: string) => (await rig.call('GET', `/${id}`)).body;

dbTest('a minute in which one of its VMs says nothing of its CPU is kept as such, and no VM goes for it', async () => {
  const a = await live({ replicas: 2 });
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  await cpu(a.id, 5);
  const [one] = await pg`SELECT sandbox_id AS id FROM app_vms WHERE app_id = ${a.id} ORDER BY id`;
  await pg`UPDATE sandboxes SET metadata = metadata - 'res' WHERE id = ${one!.id}`;
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await monitorPass();
  const kept = (await pg`SELECT metrics->-1 AS p FROM app_runtime WHERE app_id = ${a.id}`)[0]!.p;
  expect([kept.cpu_pct, kept.cpu_missing]).toEqual([5, 1]);
  // Ten such minutes, and now both are heard of again.
  await quiet(a.id, 5, 1);
  await pg`UPDATE app_runtime SET metrics = (SELECT jsonb_agg(p || '{"cpu_missing": 1}') FROM jsonb_array_elements(metrics) p) WHERE app_id = ${a.id}`;
  await cpu(a.id, 5); await monitorPass();
  expect(await wants(a.id)).toBe(2);
  // Nor for minutes that do not say whether both were heard of: a control plane from before this was kept wrote them.
  await quiet(a.id, 5, 2);
  await pg`UPDATE app_runtime SET metrics = (SELECT jsonb_agg(p - 'cpu_missing') FROM jsonb_array_elements(metrics) p) WHERE app_id = ${a.id}`;
  await monitorPass();
  expect(await wants(a.id)).toBe(2);
  // A minute in which both were says so.
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  await cpu(a.id, 5); await monitorPass();
  expect((await pg`SELECT metrics->-1 AS p FROM app_runtime WHERE app_id = ${a.id}`)[0]!.p.cpu_missing).toBe(0);
  await quiet(a.id, 5, 2); await monitorPass();
  expect(await wants(a.id)).toBe(1);
  await remove(a.id);
});

for (const how of ['the load', 'its owner']) dbTest(`a spending limit that is reached after ${how} asked for more: the app says that it waits, keeps its range, and gets them once more may be spent`, async () => {
  const worker = await import('./worker'), limits = await import('../spendLimits'), a = await live(), { roomMs } = worker.TUNING;
  let set = false;
  worker.TUNING.roomMs = 100;
  worker.__setAppsPauseForTests(async (at) => {
    if (at !== 'vm:asked' || set) return;
    set = true;
    await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts) VALUES (${`bill_scale_${a.id}`}, ${rig.org}, ${`sbx_scale_${a.id}`}, 'sandbox.uptime', 'cpu', 50000, 1, now())`;
    await limits.setUsageLimits(rig.org, 1_000, null);
  });
  const lift = async () => { await limits.setUsageLimits(rig.org, null, null); await pg`DELETE FROM billing_events WHERE id = ${`bill_scale_${a.id}`}`; };
  try {
    if (how === 'the load') { await cpu(a.id, 92); await monitorPass(); } else expect((await patch(a.id, { autoscale: { ...RANGE, min: 2 } })).status).toBe(200);
    const waits = () => rig.until('it to say that it waits', async () => { await monitorPass(); return (await view(a.id)).autoscale_waits?.includes('usage limit reached'); });
    await waits();
    // For longer than they would have had to come.
    await pg`UPDATE app_runtime SET autoscale = jsonb_set(autoscale, '{adding}', '"2026-01-01T00:00:00.000Z"') WHERE app_id = ${a.id}`;
    await waits();
    expect([await wants(a.id), await serving(a.id), (await view(a.id)).autoscale.max, (await rig.vms()).length]).toEqual([2, 1, 4, 1]);
    await lift();
    await rig.until('two VMs', async () => { await monitorPass(); return await serving(a.id) === 2; });
    await rig.until('it to say nothing more', async () => { await monitorPass(); return (await view(a.id)).autoscale_waits === null; });
    expect(await wants(a.id)).toBe(2);
  } finally { worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await lift(); }
  await remove(a.id);
});

dbTest('its owner sets a range: at once within it, no release, and what the platform did with it is there to read', async () => {
  const a = await rig.create('web:1', 'v1', { autoscale: { min: 2, max: 4 } });
  expect((await rig.ended(a.d)).status).toBe('live');
  await rig.settled(a.id);
  expect(await view(a.id)).toMatchObject({ autoscale: { min: 2, max: 4, cpu: 70 }, replicas: 2, autoscale_last: null, autoscale_waits: null });
  expect(await serving(a.id)).toBe(2);
  const r = await patch(a.id, { autoscale: { min: 3, max: 4, cpu: 50 } });
  expect([r.status, r.body.replicas, r.body.redeploy_queued, r.body.autoscale]).toEqual([200, 3, false, { min: 3, max: 4, cpu: 50 }]);
  await rig.until('three VMs', async () => await serving(a.id) === 3);
  await monitorPass(); await cpu(a.id, 60); await monitorPass();
  expect((await view(a.id)).autoscale_last).toEqual({ at: expect.any(String), from: 3, to: 4, reason: 'CPU was at 60 % on 3 VMs' });
  // Fewer at most than there are: those too many go now.
  expect((await patch(a.id, { autoscale: { min: 1, max: 2 } })).body.replicas).toBe(2);
  await rig.until('two VMs', async () => await serving(a.id) === 2);
  expect((await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).length).toBe(1);
  await remove(a.id);
});

dbTest('an app that nothing opens, known only by its program running, goes up and down by its CPU too', async () => {
  const w = await rig.call('POST', '/', { slug: rig.slug(), access_mode: 'none', health_path: null, source: { kind: 'image', image: 'web:1' }, autoscale: { min: 1, max: 3 } });
  const id = w.body.id as string;
  expect((await rig.ended(w.body.deployment.id)).status).toBe('live');
  await rig.settled(id); await monitorPass();
  await cpu(id, 92); await monitorPass();
  expect((await view(id)).autoscale_last).toMatchObject({ from: 1, to: 2 });
  await rig.until('two VMs', async () => await serving(id) === 2);
  await monitorPass();
  await cpu(id, 5); await quiet(id, 5, 2); await longAgo(id); await monitorPass();
  expect(await wants(id)).toBe(1);
  await remove(id);
});

dbTest('while a range is on, the number is the platform\'s: setting another is refused, and turning the range off keeps it or takes the one sent', async () => {
  const a = await live({ autoscale: { min: 1, max: 4 } });
  const no = await patch(a.id, { replicas: 3 });
  expect([no.status, no.body.code, await wants(a.id)]).toEqual([409, 'autoscale_on', 1]);
  // A client that sends back what it read.
  expect((await patch(a.id, { replicas: 1, name: 'shop' })).status).toBe(200);
  expect((await patch(a.id, { replicas: 3, autoscale: { min: 1, max: 4 } })).body.code).toBe('autoscale_on');
  await cpu(a.id, 90); await monitorPass();
  expect((await view(a.id)).autoscale_last.to).toBe(2);
  const off = await patch(a.id, { autoscale: null });
  expect([off.body.autoscale, off.body.replicas, off.body.autoscale_last, await note(a.id)]).toEqual([null, 2, null, null]);
  await patch(a.id, { autoscale: { min: 1, max: 4 } });
  expect((await patch(a.id, { autoscale: null, replicas: 1 })).body).toMatchObject({ autoscale: null, replicas: 1 });
  await rig.until('one VM', async () => await serving(a.id) === 1);
  const taken = await rig.call('POST', '/', { slug: rig.slug(), port: 8080, replicas: 2, autoscale: { min: 1, max: 4 } });
  expect([taken.status, taken.body.code]).toEqual([409, 'autoscale_on']);
  await remove(a.id);
});

dbTest('a range that makes no sense, or has no room at its least, is refused and changes nothing', async () => {
  const a = await live();
  await range(a.id, null);
  for (const bad of [{ min: 0, max: 3 }, { min: 1, max: 11 }, { min: 3, max: 2 }, { min: 1, max: 3, cpu: 5 }, { min: 1, max: 3, cpu: 95 }, { max: 3 }, { min: 1, max: 3, memory: 50 }, 3]) {
    expect([bad, (await patch(a.id, { autoscale: bad })).status]).toEqual([bad, 400]);
  }
  const { patchOrgOverride } = await import('../config');
  const { old } = await patchOrgOverride(rig.org, { set: { maxTotalCpu: 1 } }, 'apps-rig');
  try { expect((await patch(a.id, { autoscale: { min: 5, max: 10 } })).body.code).toBe('pool_exceeded'); }
  finally { await patchOrgOverride(rig.org, { set: { maxTotalCpu: old.maxTotalCpu as number } }, 'apps-rig'); }
  expect(await view(a.id)).toMatchObject({ autoscale: null, replicas: 1 });
  await remove(a.id);
});
