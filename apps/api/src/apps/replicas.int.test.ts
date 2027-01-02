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

dbTest('behind a pooler, or where it does not see its own name, nobody can tell: no', async () => {
  const { olderRuns } = await import('./vms'), { db } = await import('../db/client'), { drizzle } = await import('drizzle-orm/postgres-js');
  expect(await olderRuns('vms')).toBe(false);
  expect(await olderRuns('vms', db, 'postgres://cp@db.example:6432/platinum')).toBeNull();
  const nameless = postgres((await import('../db/client')).url, { max: 1, connection: { application_name: 'renamed by a proxy' } });
  try {
    expect(await olderRuns('vms', drizzle(nameless) as any)).toBeNull();
    expect(await beside(() => olderRuns('vms', drizzle(nameless) as any))).toBe(true);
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
