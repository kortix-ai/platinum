// How long a release may take to start, and its command to run, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host and a guest). The API takes neither yet, so the tests write them.
// Run: bun test src/apps/limits.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { LIMITS } from './limits';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 600, leaseMs: 3000 });
});
afterEach(() => { rig.answers.clear(); rig.ran = []; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const limit = (id: string, start: number | null, release: number | null) => pg`UPDATE apps SET start_timeout_minutes = ${start}, release_timeout_minutes = ${release} WHERE id = ${id}`;
const kept = async (id: string) => { const a = await rig.app(id); return [a.start_timeout_minutes, a.release_timeout_minutes]; };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('a release that may take longer to start is waited for that long, and one that says nothing the usual time', async () => {
  const a = await rig.create('web:slow', 'quick');
  await rig.ended(a.d);
  rig.answers.set('slow', { status: 503 });
  await pg`UPDATE apps SET runtime_env = '{"RELEASE":{"value":"slow"}}' WHERE id = ${a.id}`;
  const usual = await rig.ended(await rig.deploy(a.id, 'web:slow'));
  expect([usual.status, usual.error.code, 'start_timeout_minutes' in usual.config]).toEqual(['failed', 'health_failed', false]);
  await limit(a.id, 1, null);
  const d = await rig.deploy(a.id, 'web:slow');
  await rig.until('its health check', async () => (await rig.release(d)).status === 'checking');
  await Bun.sleep(1500);
  expect((await rig.release(d)).status).toBe('checking');
  rig.answers.clear();
  const longer = await rig.ended(d);
  expect([longer.status, longer.config.start_timeout_minutes]).toEqual(['live', 1]);
  await remove(a.id);
});

dbTest('a release command is given its own time, and its VM lives past that; without one, five minutes as ever', async () => {
  const given: number[] = [], lives: number[] = [];
  worker.__setAppsPlatformForTests({ runReleaseCmd: async (id, cmd, ms) => {
    given.push(ms / 60_000);
    lives.push((await pg`SELECT round(extract(epoch FROM expires_at - created_at) / 60)::int AS m FROM sandboxes WHERE id = ${id}`)[0]!.m);
    return rig.runReleaseCmd(id, cmd);
  } });
  const a = await rig.createWithCmd('web:cmd', 'cmd', ['migrate']);
  await rig.ended(a.d);
  await limit(a.id, null, LIMITS.release.max);
  expect((await rig.ended(await rig.deploy(a.id, 'web:cmd'))).status).toBe('live');
  expect([given, lives]).toEqual([[5, 30], [20, 45]]);
  await remove(a.id);
});

dbTest('a VM that starts again has that time as well: until then it is not taken for sick', async () => {
  const { HEALTH, monitorPass } = await import('./monitor');
  const a = await rig.create('web:again', 'again');
  await rig.ended(a.d);
  const restarts = async () => (await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]!.restarts;
  const look = (ms: number) => monitorPass(new Date(Date.now() + ms));
  for (const [minutes, sickAt] of [[4, 4 * 60_000], [null, HEALTH.unhealthyMs]] as const) {
    rig.answers.clear();
    await limit(a.id, minutes, null);
    const d = await rig.ended(await rig.deploy(a.id, 'web:again'));
    await rig.settled(a.id);
    await pg`UPDATE sandboxes SET started_at = now() WHERE id = ${d.sandbox_id}`;
    rig.answers.set('again', { status: 503 });
    await look(0);
    await look(sickAt - 5_000);
    expect([minutes, await restarts()]).toEqual([minutes, 0]);
    await look(sickAt + 5_000);
    expect([minutes, await restarts()]).toEqual([minutes, 1]);
    await rig.until('its VM to run again', async () => { await look(sickAt + 6_000); return (await pg`SELECT 1 FROM sandboxes WHERE id = ${d.sandbox_id} AND state = 'running'`).length; });
  }
  await remove(a.id);
});

dbTest('they are of a release: changed they deploy nothing, and a rollback brings back those of that release', async () => {
  const { editedSince } = await import('./deploys');
  const a = await rig.create('web:of', 'of'), first = await rig.ended(a.d);
  await limit(a.id, 10, 20);
  const [{ db }, { apps, appDeployments }, { eq }] = await Promise.all([import('../db/client'), import('./schema'), import('drizzle-orm')]);
  const app = (await db.select().from(apps).where(eq(apps.id, a.id)))[0]!, live = (await db.select().from(appDeployments).where(eq(appDeployments.id, a.d)))[0]!;
  expect(editedSince(live, app)).toBe(false);
  const second = await rig.ended(await rig.deploy(a.id, 'web:of'));
  expect([second.config.start_timeout_minutes, second.config.release_timeout_minutes]).toEqual([10, 20]);
  for (const [to, back] of [[first, [null, null]], [second, [10, 20]]] as const) {
    expect((await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq })).body.deployment.id)).status).toBe('live');
    expect(await kept(a.id)).toEqual([...back]);
  }
  await remove(a.id);
});

dbTest('the API refuses them until every control plane keeps to them, and does not show them', async () => {
  const a = await rig.create('web:api', 'api');
  await rig.ended(a.d);
  for (const field of ['start_timeout_minutes', 'release_timeout_minutes']) {
    for (const r of [await rig.call('POST', '/', { slug: rig.slug(), port: 8080, [field]: 10 }), await rig.call('PATCH', `/${a.id}`, { [field]: 10 }), await rig.call('POST', `/${a.id}/deploy`, { [field]: 10 })]) {
      expect([field, r.status, JSON.stringify(r.body).includes('not available yet')]).toEqual([field, 400, true]);
    }
  }
  await limit(a.id, 10, 20);
  const shown = JSON.stringify((await rig.call('GET', `/${a.id}`)).body);
  expect(/time_?out_?minutes/i.test(shown.replace(/"config":\{[^}]*\}/g, ''))).toBe(false);
  await remove(a.id);
});
