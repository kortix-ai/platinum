// What a project shares with its apps, in their releases, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host). Run: bun test src/apps/projectEnv.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const { decryptEnv, sealEnv } = await import('./env');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

type Env = Record<string, { value: string; secret?: boolean }>;
let n = 0;
const project = async () => (await rig.call('POST', '/projects', { name: `p${++n}` })).body.id as string;
const share = (id: string, runtime: Env, build: Env = {}) =>
  pg`UPDATE app_projects SET runtime_env = ${pg.json(sealEnv(runtime) as any)}, build_env = ${pg.json(sealEnv(build) as any)} WHERE id = ${id}`;
const live = async (d: string) => { const r = await rig.ended(d); expect([r.status, r.error_message]).toEqual(['live', null]); return r; };
/** The variables of the VM that release `d` runs in. */
const inVm = async (d: any) => { const { PORT: _port, ...env } = (await pg`SELECT env_vars FROM sandboxes WHERE id = ${d.sandbox_id}`)[0]!.env_vars; return env; };
const own = async (id: string) => { const a = await rig.app(id); return [decryptEnv(a.runtime_env), decryptEnv(a.build_env)]; };
const done = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest("a release gets what the project shares, and the app's own value wins", async () => {
  const p = await project();
  await share(p, { DB: { value: 'db-secret-1', secret: true }, LEVEL: { value: 'info' } }, { NPM: { value: 'npm-secret-1', secret: true }, MODE: { value: 'shared' } });
  rig.builds.set('docker.io/library/web:env', { log: 'saw npm-secret-1\n' });
  const a = await rig.create('web:env', 'one', { project_id: p, runtime_env: { RELEASE: { value: 'one' }, LEVEL: { value: 'debug' } }, build_env: { MODE: { value: 'own' } } });
  const d = await live(a.d);
  expect(await inVm(d)).toEqual({ RELEASE: 'one', LEVEL: 'debug', DB: 'db-secret-1' });
  expect(decryptEnv(d.build_env)).toEqual({ NPM: 'npm-secret-1', MODE: 'own' });
  // Which came from the project is told, and what is secret stays so: in the release, and in what its build printed.
  const shown = await rig.call('GET', `/${a.id}/deployments/${a.d}`);
  expect(shown.body).toMatchObject({ project_env: { runtime_env: ['DB'], build_env: ['NPM'] }, env_snapshot: { DB: { secret: true }, LEVEL: { secret: false, value: 'debug' } } });
  expect(shown.body.build_logs).toContain('saw [REDACTED]');
  expect(JSON.stringify([shown.body, (await rig.call('GET', `/${a.id}`)).body])).not.toMatch(/(db|npm)-secret-1/);
  // The app's own are what its owner set.
  expect(await own(a.id)).toEqual([{ RELEASE: 'one', LEVEL: 'debug' }, { MODE: 'own' }]);
  await done(a.id);
});

dbTest('an edit of the project makes no release: the next one has it, however that comes, and a lost VM does not', async () => {
  const p = await project();
  await share(p, { K: { value: '1' } });
  const a = await rig.create('web:1', 'one', { project_id: p });
  const first = await live(a.d);
  await share(p, { K: { value: '2' }, NEW: { value: 'x' } });
  const releases = async () => (await rig.call('GET', `/${a.id}/deployments`)).body.length;
  expect(await releases()).toBe(1);

  // Its VM is lost: the same release again, as it was made.
  const { rebuild } = await import('./deploys');
  const { db } = await import('../db/client');
  const { appDeployments } = await import('./schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(appDeployments).where(eq(appDeployments.id, first.id));
  const again = await live((await rebuild(a.id, row!, null))!.id);
  expect(await inVm(again)).toEqual({ RELEASE: 'one', K: '1' });

  // An edit of the app, a deploy by hand, and a start after a stop.
  const edit = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { MINE: { value: 'm' } } });
  expect(await inVm(await live(edit.body.deployment.id))).toEqual({ RELEASE: 'one', K: '2', NEW: 'x', MINE: 'm' });
  await share(p, { K: { value: '3' } });
  expect(await inVm(await live(await rig.deploy(a.id, 'web:1')))).toEqual({ RELEASE: 'one', K: '3', MINE: 'm' });
  await rig.call('POST', `/${a.id}/stop`);
  await share(p, { K: { value: '4' } });
  const start = await rig.call('POST', `/${a.id}/start`);
  expect(await inVm(await live(start.body.deployment.id))).toEqual({ RELEASE: 'one', K: '4', MINE: 'm' });

  // Nothing changed since: the same edit ships nothing.
  const before = await releases();
  expect((await rig.call('PATCH', `/${a.id}`, { port: 8080 })).body.redeploy_queued).toBe(false);
  expect(await releases()).toBe(before);
  // Taken out, its next release is without them.
  await rig.call('PATCH', `/${a.id}`, { project_id: null });
  expect(await inVm(await live(await rig.deploy(a.id, 'web:1')))).toEqual({ RELEASE: 'one', MINE: 'm' });
  await done(a.id);
});

dbTest('a rollback runs what the release was made with, and leaves the app its own variables only', async () => {
  const p = await project();
  await share(p, { KEPT: { value: 'old' }, DROPPED: { value: 'was shared', secret: true } }, { ARG: { value: 'old' } });
  const a = await rig.create('web:1', 'one', { project_id: p, build_env: { OWN: { value: 'b' } } });
  await live(a.d);
  await share(p, { KEPT: { value: 'new' }, LATER: { value: 'l' } }, { ARG: { value: 'new' } });
  const second = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'two' } } });
  expect(await inVm(await live(second.body.deployment.id))).toEqual({ RELEASE: 'two', KEPT: 'new', LATER: 'l' });

  const waits = async () => (await rig.call('GET', `/${a.id}`)).body.changes_not_deployed;
  expect(await waits()).toBe(false);

  const r = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body;
  const back = await live(r.deployment.id);
  expect(await inVm(back)).toEqual({ RELEASE: 'one', KEPT: 'old', DROPPED: 'was shared' });
  // What came from the project is never the app's own, or a secret that was dropped on purpose would live on in it.
  // That the next release is without it is told, and so is that one is due.
  expect(await own(a.id)).toEqual([{ RELEASE: 'one' }, { OWN: 'b' }]);
  expect([r.no_longer_shared, await waits()]).toEqual([{ runtime_env: ['DROPPED'], build_env: [] }, true]);
  const next = await live(await rig.deploy(a.id, 'web:1'));
  expect(await inVm(next)).toEqual({ RELEASE: 'one', KEPT: 'new', LATER: 'l' });
  expect(decryptEnv(next.build_env)).toEqual({ OWN: 'b', ARG: 'new' });
  expect(await waits()).toBe(false);
  // The rollback itself can be gone back to as well.
  const again = await live((await rig.call('POST', `/${a.id}/rollback`, { to_release: back.seq })).body.deployment.id);
  expect(await inVm(again)).toEqual({ RELEASE: 'one', KEPT: 'old', DROPPED: 'was shared' });
  expect((await own(a.id))[0]).toEqual({ RELEASE: 'one' });
  // To one that has nothing the project dropped: nothing to tell.
  expect((await rig.call('POST', `/${a.id}/rollback`, { to_release: next.seq })).body.no_longer_shared).toBeUndefined();
  await done(a.id);
});

dbTest('a rollback after a move to another project, or out of any, gives the app nothing of the first', async () => {
  const [first, other] = [await project(), await project()];
  await share(first, { BOTH: { value: 'first' }, ONLY: { value: 'secret of the first', secret: true } }, { ARG: { value: 'first' } });
  await share(other, { BOTH: { value: 'other' } });
  const a = await rig.create('web:1', 'one', { project_id: first });
  await live(a.d);
  await rig.call('PATCH', `/${a.id}`, { project_id: other });
  await live(await rig.deploy(a.id, 'web:1'));

  const back = async () => { const r = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body; return { told: r.no_longer_shared, vm: await inVm(await live(r.deployment.id)) }; };
  const ran = { RELEASE: 'one', BOTH: 'first', ONLY: 'secret of the first' };
  expect(await back()).toEqual({ told: { runtime_env: ['ONLY'], build_env: ['ARG'] }, vm: ran });
  expect(await own(a.id)).toEqual([{ RELEASE: 'one' }, {}]);
  expect(await inVm(await live(await rig.deploy(a.id, 'web:1')))).toEqual({ RELEASE: 'one', BOTH: 'other' });

  await rig.call('PATCH', `/${a.id}`, { project_id: null });
  await live(await rig.deploy(a.id, 'web:1'));
  expect(await back()).toEqual({ told: { runtime_env: ['BOTH', 'ONLY'], build_env: ['ARG'] }, vm: ran });
  expect((await rig.call('GET', `/${a.id}`)).body.changes_not_deployed).toBe(true);
  expect(await inVm(await live(await rig.deploy(a.id, 'web:1')))).toEqual({ RELEASE: 'one' });
  await done(a.id);
});

dbTest('nobody can share one yet, and is told so', async () => {
  const p = await project();
  for (const kind of ['runtime_env', 'build_env']) {
    const env = { [kind]: { K: { value: 'v' } } };
    for (const r of [await rig.call('PATCH', `/projects/${p}`, env), await rig.call('POST', '/projects', { name: 'shares', ...env })]) {
      expect(r).toMatchObject({ status: 400, body: { issues: [{ path: [kind], message: expect.stringContaining('not available yet') }] } });
    }
  }
  expect((await pg`SELECT runtime_env, build_env FROM app_projects WHERE org_id = ${rig.org} AND (id = ${p} OR name = 'shares')`)).toEqual([{ runtime_env: {}, build_env: {} }] as any);
});
