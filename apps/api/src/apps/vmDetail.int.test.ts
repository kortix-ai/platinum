// Why a VM of an app is unhealthy, as GET /v1/apps/:id says it (apps/serving.ts): over the real routes, monitor and a real
// Postgres; what the app answers is made up. Run: bun test src/apps/vmDetail.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

type Seen = { id: string; health: string; detail: string | null };
const vms = async (id: string): Promise<Seen[]> => (await rig.call('GET', `/${id}`)).body.vms;
const at = (ms: number) => new Date(Date.now() + ms);
async function live(replicas: number, more: Record<string, unknown> = {}): Promise<string> {
  const a = await rig.create('web:1', 'x', { replicas, ...more });
  expect((await rig.ended(a.d)).status).toBe('live');
  await rig.settled(a.id);
  return a.id;
}
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
/** While `work` runs, `sick` answers 503 and the platform has no room to restart it, so what is wrong stands. */
async function ill(sick: string, work: () => Promise<void>): Promise<void> {
  const { __setMonitorPlatformForTests } = await import('./monitor'), { platform } = await import('./platform');
  __setMonitorPlatformForTests({ probe: async (vm, o) => (vm === sick ? { kind: 'answered', status: 503 } : platform.probe(vm, o)), stopVm: async () => ({ status: 503, body: { error: 'no room' }, retryAfterS: null }) as any });
  try { await work(); } finally { __setMonitorPlatformForTests(null); }
}

dbTest('one VM: nothing while it is well, or has failed for less than a minute; then why, without its secrets; and nothing once it is well again', async () => {
  const id = await live(1, { health_path: '/up?key=rt-s3cret-42', runtime_env: { RELEASE: { value: 'x' }, KEY: { value: 'rt-s3cret-42', secret: true } } });
  await monitorPass();
  const [vm] = await vms(id);
  expect(vm).toMatchObject({ health: 'healthy', detail: null });
  await ill(vm!.id, async () => {
    await monitorPass(at(0));
    // It is kept from the first bad answer on.
    expect((await pg`SELECT detail FROM app_runtime WHERE app_id = ${id}`)[0]!.detail).toContain('answered 503');
    expect(await vms(id)).toEqual([vm!]);
    await monitorPass(at(61_000));
    const [now] = await vms(id);
    expect(now).toMatchObject({ id: vm!.id, health: 'unhealthy' });
    expect(now!.detail).toStartWith('/up?key=[REDACTED] answered 503');
  });
  // Its program was asked to end before the restart that was refused: it is well again once it was restarted, when that is due.
  let later = 62_000;
  await rig.until('it to be well', async () => { await monitorPass(at(later += 60_000)); return (await vms(id))[0]!.health === 'healthy'; });
  expect((await vms(id))[0]!.detail).toBeNull();
  await remove(id);
});

dbTest('of two VMs, only the one that is ill says why', async () => {
  const id = await live(2);
  await monitorPass();
  const [sick, well] = await vms(id);
  await ill(sick!.id, async () => {
    await monitorPass(at(0)); await monitorPass(at(61_000));
    const now = await vms(id), of = (v: Seen) => now.find((x) => x.id === v.id)!;
    expect(of(sick!)).toMatchObject({ health: 'unhealthy', detail: expect.stringContaining('/ answered 503') });
    expect(of(well!)).toMatchObject({ health: 'healthy', detail: null });
  });
  await remove(id);
});

dbTest('at most 500 bytes of it, cut between two characters', async () => {
  const id = await live(1), said = `a${'é'.repeat(400)}`;
  await pg`UPDATE app_runtime SET health = 'unhealthy', detail = ${said} WHERE app_id = ${id}`;
  const [{ detail }] = await vms(id) as [Seen];
  expect([detail, Buffer.byteLength(detail!)]).toEqual([`a${'é'.repeat(249)}`, 499]);
  await remove(id);
});
