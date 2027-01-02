// How many VMs an app runs on, as its owner sets it: over the real routes and a
// real Postgres (apps/testRig.ts). What the VMs then do is vms.int.test.ts's.
// Run: bun test src/apps/replicas.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import postgres from 'postgres';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const patch = (id: string, body: Record<string, unknown>) => rig.call('PATCH', `/${id}`, body);
const view = async (id: string) => (await rig.call('GET', `/${id}`)).body;
const releases = async (id: string) => (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${id}`).length;
/** The app serves on `n` VMs, and the organization has no other. */
const on = (id: string, n: number) => rig.until(`${n} VMs`, async () => {
  const v = await view(id);
  return v.vms.length === n && v.vms.every((x: any) => x.state === 'running') && (await rig.vms()).length === n && (v.vms.map((x: any) => x.id) as string[]);
});
async function live(extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string }> {
  const a = await rig.create('web:1', 'v1', extra);
  expect((await rig.ended(a.d)).status).toBe('live');
  return a;
}
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); expect(await rig.vms()).toEqual([]); };
/** A control plane that knows an app's one VM only, for all the database can tell. */
async function beside<T>(work: () => Promise<T>): Promise<T> {
  const old = postgres((await import('../db/client')).url, { max: 1, connection: { application_name: 'platinum-cp-ctl-4711' } });
  await old`SELECT 1`;
  try { return await work(); } finally { await old.end({ timeout: 2 }); }
}

dbTest('one unless its owner says otherwise; more are added and fewer kept, without a release and without the monitor', async () => {
  const a = await live();
  expect((await view(a.id)).replicas).toBe(1);
  const [first] = await on(a.id, 1);
  const r = await patch(a.id, { replicas: 3 });
  expect([r.status, r.body.replicas, r.body.redeploy_queued]).toEqual([200, 3, false]);
  expect(await on(a.id, 3)).toContain(first!);
  expect((await patch(a.id, { replicas: 1 })).body.replicas).toBe(1);
  await on(a.id, 1);
  expect(await releases(a.id)).toBe(1);
  // Every edit that does not name it leaves it.
  expect((await patch(a.id, { name: 'shop' })).body.replicas).toBe(1);
  await remove(a.id);
});

dbTest('set on create, the first release brings them all; stopped, the number is kept for the start', async () => {
  const a = await live({ replicas: 2 });
  await on(a.id, 2);
  await rig.call('POST', `/${a.id}/stop`);
  expect((await patch(a.id, { replicas: 3 })).body).toMatchObject({ replicas: 3, state: 'stopped' });
  await Bun.sleep(300); await monitorPass();
  expect((await rig.vms()).length).toBe(2);
  await rig.call('POST', `/${a.id}/start`);
  await rig.until('three', async () => { await monitorPass(); return (await view(a.id)).vms.length === 3; });
  await on(a.id, 3);
  await remove(a.id);
});

dbTest('from 1 to 10, whole; anything else is refused', async () => {
  const a = await live();
  for (const replicas of [0, -1, 11, 1.5, '2', null]) expect([replicas, (await patch(a.id, { replicas })).status]).toEqual([replicas, 400]);
  expect((await rig.call('POST', '/', { slug: rig.slug(), port: 80, replicas: 11 })).status).toBe(400);
  expect((await view(a.id)).replicas).toBe(1);
  await remove(a.id);
});

dbTest('no more than the organization\'s plan has room for, by the size they would have; and nothing of the edit is kept', async () => {
  const { K, cfgJson, setConfig } = await import('../config');
  const a = await live({ cpu: 2 });
  await on(a.id, 1);
  const was = structuredClone(cfgJson(K.ORG_OVERRIDES)) as Record<string, any>;
  await setConfig(K.ORG_OVERRIDES, { ...was, [rig.org]: { ...was[rig.org], maxTotalCpu: 6 } }, 'apps-rig');
  try {
    const r = await patch(a.id, { replicas: 4, name: 'too many' });
    expect([r.status, r.body]).toEqual([429, expect.objectContaining({ code: 'pool_exceeded', resource: 'cpu', used: 2, adding: 6, cap: 6 })]);
    expect(await view(a.id)).toMatchObject({ replicas: 1, name: null });
    // Counted at the size the same edit gives them.
    expect((await patch(a.id, { replicas: 3, cpu: 4 })).status).toBe(429);
    const made = await rig.call('POST', '/', { slug: rig.slug(), port: 80, cpu: 2, replicas: 4 });
    expect([made.status, made.body.code]).toEqual([429, 'pool_exceeded']);
    expect((await patch(a.id, { replicas: 3 })).status).toBe(200);
    await on(a.id, 3);
    // Fewer is never refused.
    expect((await patch(a.id, { replicas: 2 })).status).toBe(200);
    await on(a.id, 2);
  } finally { await setConfig(K.ORG_OVERRIDES, was, 'apps-rig'); }
  await remove(a.id);
});

dbTest('its organization loses Apps: what serves stays, and it gets no more until that is given back', async () => {
  const { K, cfgJson, setConfig } = await import('../config');
  const a = await live({ replicas: 2 });
  const both = await on(a.id, 2);
  const was = structuredClone(cfgJson(K.ORG_OVERRIDES)) as Record<string, any>;
  const { apps: _, ...rest } = was[rig.org];
  await setConfig(K.ORG_OVERRIDES, { ...was, [rig.org]: rest }, 'apps-rig');
  try {
    await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
    const { makeDue } = await import('./deploys');
    for (let i = 0; i < 4; i++) { await makeDue(a.d); await Bun.sleep(150); }
    expect((await rig.vms()).map((v) => v.id).sort()).toEqual([...both].sort());
  } finally { await setConfig(K.ORG_OVERRIDES, was, 'apps-rig'); }
  await rig.until('the third', async () => { await monitorPass(); return (await view(a.id)).vms.length === 3; });
  await remove(a.id);
});

/** Spend more than the organization, or the member who deploys, may; `lift` takes the limit away. */
async function spent(by: 'organization' | 'member', d: string) {
  const { ulid } = await import('ulid'), limits = await import('../spendLimits'), members = await import('../userSpendLimits');
  const user = (await rig.release(d)).created_by as string | null, id = `bill_${ulid()}`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${id}, ${rig.org}, ${`sbx_spent_${ulid()}`}, ${user}, 'sandbox.uptime', 'cpu', NULL, 50000, 1, now())`;
  const set = (limit: number | null) => (by === 'member' ? members.setUserLimit(rig.org, user!, limit) : limits.setUsageLimits(rig.org, limit, null));
  await set(1_000);
  return async () => { await set(null); await pg`DELETE FROM billing_events WHERE id = ${id}`; };
}
const MAY_SPEND = { organization: 'usage limit reached', member: 'personal spend cap' } as const;
for (const by of ['organization', 'member'] as const) {
  dbTest(`the ${by}'s spending limit is reached before the VM is made: it waits, those that serve go on, and it comes once more may be spent`, async () => {
    const worker = await import('./worker'), a = await live();
    const [one] = await on(a.id, 1), { roomMs } = worker.TUNING;
    await pg`UPDATE app_deployments SET created_by = ${`usr_deploys_${process.pid}`} WHERE id = ${a.d}`;
    worker.TUNING.roomMs = 100;
    let lift: (() => Promise<void>) | null = null;
    worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked') lift ??= await spent(by, a.d); });
    try {
      expect((await patch(a.id, { replicas: 2 })).status).toBe(200);
      const error = () => pg`SELECT error, restarts FROM app_vms WHERE app_id = ${a.id} AND sandbox_id IS NULL`.then((r) => r[0]);
      await rig.until('the second VM to wait', async () => (await error())?.error?.includes(MAY_SPEND[by]));
      // Asked again and again, for longer than a VM has to start: still none, and no try of it is spent.
      const { bootMaxMs } = worker.TUNING;
      worker.TUNING.bootMaxMs = 300;
      await Bun.sleep(1_200);
      worker.TUNING.bootMaxMs = bootMaxMs;
      expect([(await rig.vms()).map((v) => v.id), (await error())!.restarts, (await view(a.id)).replicas, (await rig.visit(a.slug)).status]).toEqual([[one], 0, 2, 200]);
      const [{ log }] = await pg`SELECT build_log AS log FROM app_deployment_logs WHERE deployment_id = ${a.d}` as any;
      expect(log.split('Another VM of this app waits').length).toBe(2);
      await lift!();
      await on(a.id, 2);
    } finally { worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await (lift as any)?.(); }
    await remove(a.id);
  });
}

dbTest('and before a deploy\'s VM is made: the deploy fails and says so; a live release that lost its VM gets another', async () => {
  const worker = await import('./worker'), a = await live();
  const [one] = await on(a.id, 1);
  let lift: (() => Promise<void>) | null = null;
  worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked') lift ??= await spent('organization', a.d); });
  try {
    const d = await rig.ended(await rig.deploy(a.id, 'web:2'));
    expect([d.status, d.error.code, d.error.message]).toEqual(['failed', 'quota', expect.stringContaining(MAY_SPEND.organization)]);
    await rig.settled(a.id);
    expect((await rig.vms()).map((v) => v.id)).toEqual([one]);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${one}`;
    await rig.until('another VM', async () => { await monitorPass(); const [v] = await rig.vms(); return v?.state === 'running' && v.id !== one; });
  } finally { worker.__setAppsPauseForTests(null); await (lift as any)?.(); }
  await remove(a.id);
});

/** The app's VMs made so far, those deleted since included. */
const made = async (id: string) => Number((await pg`SELECT count(*) AS n FROM sandboxes WHERE metadata->>'app_id' = ${id}`)[0]!.n);
const lose = (vm: string) => pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${vm}`;
const waiting = (id: string) => pg`SELECT error FROM app_vms WHERE app_id = ${id} AND sandbox_id IS NULL AND state = 'starting'`.then((r) => r.filter((v) => v.error?.includes(MAY_SPEND.organization)).length);

dbTest('the only VM that serves is lost while three more wait for the limit: one brings the app back, and the three wait on', async () => {
  const worker = await import('./worker'), a = await live();
  const [one] = await on(a.id, 1), { roomMs } = worker.TUNING;
  worker.TUNING.roomMs = 100;
  let lift: (() => Promise<void>) | null = null;
  worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked') lift ??= await spent('organization', a.d); });
  try {
    await patch(a.id, { replicas: 4 });
    await rig.until('three to wait', async () => await waiting(a.id) === 3);
    const before = await made(a.id);
    await lose(one!);
    await rig.until('the app to be back', async () => { await monitorPass(); const [v] = await rig.vms(); return v && v.id !== one && (await rig.visit(a.slug)).status === 200; });
    await rig.until('three to wait again', async () => await waiting(a.id) === 3);
    await Bun.sleep(600);
    expect([await made(a.id) - before, (await rig.vms()).length, await waiting(a.id)]).toEqual([1, 1, 3]);
    await lift!();
    await on(a.id, 4);
  } finally { worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await (lift as any)?.(); }
  await remove(a.id);
});

for (const when of ['before', 'while'] as const) {
  dbTest(`the live release is started again for an app that wants three, its limit reached ${when} its VMs are made: it comes back with one`, async () => {
    const worker = await import('./worker'), a = await live();
    const [one] = await on(a.id, 1), { roomMs } = worker.TUNING, before = await made(a.id);
    worker.TUNING.roomMs = 100;
    let lift: (() => Promise<void>) | null = null;
    worker.__setAppsPauseForTests(async (at) => { if (at === (when === 'before' ? 'boot:begun' : 'vm:asked')) lift ??= await spent('organization', a.d); });
    try {
      if (when === 'before') lift = await spent('organization', a.d);
      await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
      await lose(one!);
      await monitorPass();
      await rig.until('the app to be back', async () => (await rig.app(a.id)).current_deployment_id !== a.d && (await rig.visit(a.slug)).status === 200);
      await rig.until('two to wait', async () => await waiting(a.id) === 2);
      await Bun.sleep(600);
      const [d] = await pg`SELECT restore_of, status FROM app_deployments WHERE app_id = ${a.id} AND id <> ${a.d}`;
      expect([d, await made(a.id) - before, (await rig.vms()).length]).toEqual([{ restore_of: a.d, status: 'live' }, 1, 1]);
      await lift!();
      await on(a.id, 3);
      expect(await releases(a.id)).toBe(2);
    } finally { worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await (lift as any)?.(); }
    await remove(a.id);
  });
}

dbTest('a restart does not wait for a VM that waits for the limit: those that serve go down one at a time', async () => {
  const worker = await import('./worker'), a = await live({ replicas: 2 });
  const both = await on(a.id, 2), { roomMs } = worker.TUNING;
  worker.TUNING.roomMs = 100;
  let lift: (() => Promise<void>) | null = null;
  worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked') lift ??= await spent('organization', a.d); });
  try {
    await patch(a.id, { replicas: 3 });
    await rig.until('the third to wait', async () => await waiting(a.id) === 1);
    let mostDown = 0, looking = true;
    const looks = (async () => { while (looking) { mostDown = Math.max(mostDown, (await rig.vms()).filter((v) => v.state !== 'running').length); await Bun.sleep(5); } })();
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
    await rig.until('both to have been restarted', async () => {
      await monitorPass();
      const [{ n }] = await pg`SELECT count(DISTINCT sandbox_id)::int AS n FROM host_commands WHERE sandbox_id = ANY(${both}) AND op = 'sandbox.stop'` as any;
      return n === 2 && (await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id} AND state = 'serving' AND restart IS NULL AND health = 'healthy'`).length === 2;
    }, 20_000).finally(() => { looking = false; });
    await looks;
    expect([mostDown, await waiting(a.id), (await rig.vms()).map((v) => v.id).sort()]).toEqual([1, 1, [...both].sort()]);
    await lift!();
    await on(a.id, 3);
  } finally { worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await (lift as any)?.(); }
  await remove(a.id);
});

for (const why of ['given up on', 'on a host that is lost'] as const) {
  dbTest(`the only VM that serves is ${why} while two more wait for the limit: one is made; where that is given up as well, no other is`, async () => {
    const worker = await import('./worker'), { HEALTH } = await import('./monitor'), a = await live();
    const [one] = await on(a.id, 1), { roomMs } = worker.TUNING, was = rig.answer, sick = new Set<string>();
    worker.TUNING.roomMs = 100;
    rig.answer = (vm) => (sick.has(vm) ? 500 : 200);
    const fails = async (vm: string, restarts: number, detail: string) => {
      sick.add(vm);
      await pg`UPDATE app_vms SET health = 'unhealthy', detail = ${detail}, restarts = ${restarts}, unhealthy_since = now(), healthy_since = NULL WHERE sandbox_id = ${vm}`;
    };
    let lift: (() => Promise<void>) | null = null;
    worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked') lift ??= await spent('organization', a.d); });
    try {
      await patch(a.id, { replicas: 3 });
      await rig.until('two to wait', async () => await waiting(a.id) === 2);
      const before = await made(a.id), none = async () => { await Bun.sleep(500); return await made(a.id) - before; };
      // Sick, and yet to be restarted once more: it can come back.
      await fails(one!, HEALTH.maxRecoveries - 1, '/ answered 500');
      expect(await none()).toBe(0);
      await fails(one!, why === 'given up on' ? HEALTH.maxRecoveries : 0, why === 'given up on' ? '/ answered 500' : 'the host of its VM is lost');
      const next = await rig.until('another to serve', async () => (await pg`SELECT sandbox_id AS id FROM app_vms WHERE app_id = ${a.id} AND state = 'serving' AND sandbox_id <> ${one!}`)[0]?.id as string);
      expect([(await rig.visit(a.slug)).status, await none(), await waiting(a.id)]).toEqual([200, 1, 1]);
      await fails(next, HEALTH.maxRecoveries, '/ answered 500');
      expect([await none(), await waiting(a.id)]).toEqual([1, 1]);
      // Once more may be spent the third is made like any other.
      await lift!();
      await rig.until('the third', async () => await made(a.id) - before === 2);
    } finally { rig.answer = was; worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await (lift as any)?.(); }
    await remove(a.id);
  });
}

for (const waits of [0, 1]) {
  dbTest(`out of credits no VM is stopped to be started again, as its start would be refused: ${waits ? 'beside one that waits' : 'the only one'}`, async () => {
    const { K, resetConfig, setConfig } = await import('../config'), { HEALTH } = await import('./monitor');
    const worker = await import('./worker'), a = await live(), was = rig.answer, { roomMs } = worker.TUNING;
    const [one] = await on(a.id, 1);
    const credits = (n: number) => pg`UPDATE credit_accounts SET balance_micros = ${n} WHERE org_id = ${rig.org}`;
    const stops = async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${one!} AND op = 'sandbox.stop'`).length;
    worker.TUNING.roomMs = 100;
    await setConfig(K.BILLING_ENFORCED, true, 'apps-rig');
    let out = false;
    worker.__setAppsPauseForTests(async (at) => { if (at === 'vm:asked' && !out) { out = true; await credits(0); } });
    try {
      if (waits) {
        await patch(a.id, { replicas: 2 });
        await rig.until('the second to wait', async () => (await pg`SELECT error FROM app_vms WHERE app_id = ${a.id} AND sandbox_id IS NULL`)[0]?.error?.includes('insufficient credits'));
      } else await credits(0);
      const r = await rig.call('POST', `/${a.id}/restart`);
      expect([r.status, r.body.code, r.body.error]).toEqual([402, 'insufficient_credits', expect.stringContaining('the app could not be restarted')]);
      await monitorPass(); await monitorPass();
      expect([await stops(), (await rig.vms()).map((v) => [v.id, v.state]), (await rig.visit(a.slug)).status]).toEqual([0, [[one, 'running']], 200]);
      // Nor as a recovery: it says why it is not restarted.
      rig.answer = () => 500;
      await monitorPass(); await monitorPass(new Date(Date.now() + HEALTH.unhealthyMs + 1_000));
      const [{ said }] = await pg`SELECT COALESCE(v.detail, r.detail) AS said FROM app_vms v JOIN app_runtime r ON r.app_id = v.app_id WHERE v.sandbox_id = ${one!}` as any;
      expect([await stops(), said]).toEqual([0, expect.stringContaining('insufficient credits')]);
      rig.answer = was;
      await credits(1_000_000_000_000);
      expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
      await rig.until('the restart', async () => { await monitorPass(); return await stops() === 1 && (await rig.vms()).every((v) => v.state === 'running') && (await rig.visit(a.slug)).status === 200; });
    } finally { rig.answer = was; worker.__setAppsPauseForTests(null); worker.TUNING.roomMs = roomMs; await credits(1_000_000_000_000); await resetConfig(K.BILLING_ENFORCED, 'apps-rig'); }
    await remove(a.id);
  });
}

dbTest('behind a pooler, or where it does not see its own name, nobody can tell: no', async () => {
  const { olderRuns } = await import('./vms'), { db } = await import('../db/client'), { drizzle } = await import('drizzle-orm/postgres-js');
  expect(await olderRuns()).toBe(false);
  expect(await olderRuns(db, 'postgres://cp@db.example:6432/platinum')).toBeNull();
  const nameless = postgres((await import('../db/client')).url, { max: 1, connection: { application_name: 'renamed by a proxy' } });
  try {
    expect(await olderRuns(drizzle(nameless) as any)).toBeNull();
    expect(await beside(() => olderRuns(drizzle(nameless) as any))).toBe(true);
  } finally { await nameless.end({ timeout: 2 }); }
});

dbTest('while a control plane that knows only one VM still runs: refused, and no app gets its second, however it came to want one', async () => {
  const a = await live(), b = await live();
  await beside(async () => {
    const r = await patch(a.id, { replicas: 2 });
    expect([r.status, r.body.code]).toEqual([409, 'update_in_progress']);
    expect((await rig.call('POST', '/', { slug: rig.slug(), port: 80, replicas: 2 })).status).toBe(409);
    expect((await patch(a.id, { replicas: 1, name: 'shop' })).status).toBe(200);
    // One that wants two already, from before that one was started again: a look, and a deploy.
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${b.id}`;
    for (let i = 0; i < 4; i++) { await monitorPass(); await Bun.sleep(100); }
    expect((await view(b.id)).vms.length).toBe(1);
    const d = await rig.ended(await rig.deploy(b.id, 'web:2'));
    expect(d.status).toBe('live');
    for (let i = 0; i < 4; i++) { await monitorPass(); await Bun.sleep(100); }
    expect((await view(b.id)).vms.map((v: any) => v.id)).toEqual([d.sandbox_id]);
    expect((await pg`SELECT per_vm FROM app_runtime WHERE app_id = ${b.id}`)[0]!.per_vm).toBe(false);
  });
  // It is gone: the app gets what it wants by itself.
  await rig.until('two', async () => { await monitorPass(); return (await view(b.id)).vms.length === 2; });
  expect((await patch(a.id, { replicas: 2 })).status).toBe(200);
  await rig.until('two of the other', async () => (await view(a.id)).vms.length === 2);
  // And once an app has two, that is not taken back: only its first step past one waits.
  await beside(async () => { for (let i = 0; i < 3; i++) await monitorPass(); expect((await view(b.id)).vms.length).toBe(2); });
  await rig.call('DELETE', `/${a.id}`); await remove(b.id);
});
