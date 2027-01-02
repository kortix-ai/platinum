// What a project shares with its apps, in their releases, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host). Run: bun test src/apps/projectEnv.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig, heldToReference } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const { decryptEnv, sealEnv } = await import('./env');
heldToReference(rig);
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
/** The project shares these from now on, and nothing else. */
const share = (id: string, runtime_env: Env, build_env: Env = {}) => pg`UPDATE app_projects SET runtime_env = ${pg.json(sealEnv(runtime_env) as any)}, build_env = ${pg.json(sealEnv(build_env) as any)} WHERE id = ${id}`;
const live = async (d: string) => { const r = await rig.ended(d); expect([r.status, r.error_message]).toEqual(['live', null]); return r; };
/** The variables of the VM that release `d` runs in, without those the platform gives. */
const inVm = async (d: any) => { const { PORT: _port, PT_APP_URL: _url, ...env } = (await pg`SELECT env_vars FROM sandboxes WHERE id = ${d.sandbox_id}`)[0]!.env_vars; return env; };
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
  const behind = async () => (await rig.call('GET', `/projects/${p}`)).body.apps.map((x: any) => x.changes_not_deployed);
  expect([await releases(), await behind()]).toEqual([1, [true]]);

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
  expect(await behind()).toEqual([false]);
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

dbTest("a project's variables are edited and shown as an app's are, and merged at once every edit stays", async () => {
  const made = await rig.call('POST', '/projects', { name: 'edits', runtime_env: { TOKEN: { value: 'made-secret', secret: true }, A: { value: '1' } }, build_env: { B: { value: 'b' } } });
  expect([made.status, made.body.runtime_env, made.body.build_env, made.body.apps]).toEqual([201, { TOKEN: { secret: true }, A: { secret: false, value: '1' } }, { B: { secret: false, value: 'b' } }, []]);
  const { id } = made.body, stored = async () => decryptEnv((await pg`SELECT runtime_env FROM app_projects WHERE id = ${id}`)[0]!.runtime_env);
  // Sealed where it is kept.
  expect(JSON.stringify(await pg`SELECT * FROM app_projects WHERE id = ${id}`)).not.toContain('made-secret');
  // Replace keeps a secret it does not name, and drops a plain one. Merge changes what it names only.
  await rig.call('PATCH', `/projects/${id}`, { runtime_env: { C: { value: '3' } } });
  expect(await stored()).toEqual({ TOKEN: 'made-secret', C: '3' });
  const both = await Promise.all(['X', 'Y', 'Z'].map((k) => rig.call('PATCH', `/projects/${id}`, { env_mode: 'merge', runtime_env: { [k]: { value: k } } })));
  expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(await stored()).toEqual({ TOKEN: 'made-secret', C: '3', X: 'X', Y: 'Y', Z: 'Z' });
  // A new name leaves them as they are.
  expect((await rig.call('PATCH', `/projects/${id}`, { name: 'edits 2' })).body).toMatchObject({ name: 'edits 2', runtime_env: { TOKEN: { secret: true }, C: { value: '3' } }, build_env: { B: { value: 'b' } } });

  const refused = async (body: object, code: string) => expect(await rig.call('PATCH', `/projects/${id}`, body)).toMatchObject({ status: 400, body: { code } });
  await refused({ runtime_env: { NOPE: { keep: true } } }, 'env_key_not_stored');
  await refused({ runtime_env: { 'not a name': { value: 'x' } } }, 'bad_request');
  // What is wrong with a value is told without it.
  for (const value of ['not-to-be-told\0', `not-to-be-told${'x'.repeat(70_000)}`]) expect(JSON.stringify((await rig.call('PATCH', `/projects/${id}`, { runtime_env: { T: { value, secret: true } } })).body)).not.toContain('not-to-be-told');
  // Both kinds count, and what is there already.
  const half = { value: 'x'.repeat(33_000) };
  expect((await rig.call('PATCH', `/projects/${id}`, { env_mode: 'merge', runtime_env: { BIG: half } })).status).toBe(200);
  await refused({ env_mode: 'merge', build_env: { BIG: half } }, 'project_env_too_large');
  expect(await rig.call('POST', '/projects', { name: 'big', runtime_env: { BIG: half }, build_env: { BIG: half } })).toMatchObject({ status: 400, body: { code: 'project_env_too_large', max: 65536 } });
  expect((await rig.call('GET', `/projects/${id}`)).body.build_env).toEqual({ B: { secret: false, value: 'b' } });
  // Nor does a great many of names without a value: a release lists them once more.
  const names = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`N${i}_`.padEnd(250, 'x'), { value: '' }]));
  expect(await rig.call('POST', '/projects', { name: 'names', runtime_env: names })).toMatchObject({ status: 400, body: { code: 'project_env_too_large' } });
});

dbTest('which apps of a project an edit waits for: not one never deployed, one on its way, or one with its own value', async () => {
  const p = await project();
  await share(p, { K: { value: '1' } });
  const ran = await rig.create('web:1', 'one', { project_id: p }), its = await rig.create('web:1', 'one', { project_id: p, runtime_env: { RELEASE: { value: 'one' }, K: { value: 'mine' } } });
  const never = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, project_id: p })).body;
  await live(ran.d); await live(its.d);
  const behind = async () => (await rig.call('GET', `/projects/${p}`)).body.apps.filter((a: any) => a.changes_not_deployed).map((a: any) => a.id);
  expect(await behind()).toEqual([]);
  await share(p, { K: { value: '2' } });
  expect(await behind()).toEqual([ran.id]);
  rig.holdBoots = true;
  const next = await rig.deploy(ran.id, 'web:1');
  expect(await behind()).toEqual([]);
  // One more edit while that is on its way.
  await share(p, { K: { value: '3' } });
  expect(await behind()).toEqual([ran.id]);
  await rig.call('POST', `/${ran.id}/deployments/${next}/cancel`);
  rig.holdBoots = false;
  // Cancelled: the app runs what it ran, and that is behind as well.
  await share(p, { K: { value: '2' } });
  expect(await behind()).toEqual([ran.id]);
  await share(p, { K: { value: '1' } });
  expect(await behind()).toEqual([]);
  // Put in the project later, it waits for what that shares.
  await rig.call('PATCH', `/${ran.id}`, { project_id: null });
  expect(await behind()).toEqual([]);
  await rig.call('PATCH', `/${ran.id}`, { project_id: p });
  expect(await behind()).toEqual([]);
  for (const id of [ran.id, its.id, never.id]) await done(id);
});

dbTest('a preview is given none of them, and its app says so', async () => {
  const p = await project();
  await share(p, { SHARED: { value: 's' } }, { ARG: { value: 'a' } });
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, project_id: p, runtime_env: { OWN: { value: 'o' } } })).body;
  expect((await rig.call('GET', `/${id}/previews`)).body.missing).toEqual({ runtime_env: ['OWN', 'SHARED'], build_env: ['ARG'] });
  await done(id);
});

dbTest('the project deploys the apps that an edit waits for, with the code they have, and no other', async () => {
  const p = await project();
  await share(p, { K: { value: '1' } });
  const make = (extra = {}) => rig.create('web:1', 'one', { project_id: p, ...extra });
  const [a, b, own, stopped] = [await make(), await make(), await make({ runtime_env: { RELEASE: { value: 'one' }, K: { value: 'mine' } } }), await make()];
  const never = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, project_id: p })).body;
  for (const x of [a, b, own, stopped]) await live(x.d);
  const deploy = () => rig.call('POST', `/projects/${p}/deploy`);
  expect(await deploy()).toEqual({ status: 200, body: { deployments: [], refused: [] } });

  await rig.call('POST', `/${stopped.id}/stop`);
  await share(p, { K: { value: '2' } });
  // One of them may not deploy: it says why, and the others do.
  await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: 'vol_gone' } })} WHERE id = ${b.id}`;
  const r = await deploy();
  expect(r.status).toBe(202);
  expect(r.body.deployments.map((d: any) => d.app_id)).toEqual([a.id]);
  expect(r.body.refused).toEqual([{ app_id: b.id, slug: b.slug, error: expect.any(String), code: expect.any(String) }]);
  const d = await live(r.body.deployments[0].deployment.id);
  expect([await inVm(d), d.trigger, d.source]).toEqual([{ RELEASE: 'one', K: '2' }, 'env', { kind: 'image', image: 'web:1' }]);
  expect(await inVm(await rig.release((await rig.app(own.id)).current_deployment_id))).toEqual({ RELEASE: 'one', K: 'mine' });

  await pg`UPDATE apps SET volumes = '{}' WHERE id = ${b.id}`;
  // Asked for twice at once, one release is made.
  const two = await Promise.all([deploy(), deploy()]);
  expect(two.flatMap((x) => x.body.deployments).map((x: any) => x.app_id)).toEqual([b.id]);
  await live(two.flatMap((x) => x.body.deployments)[0].deployment.id);
  expect(await deploy()).toEqual({ status: 200, body: { deployments: [], refused: [] } });
  const counts = await pg`SELECT app_id, count(*)::int AS n FROM app_deployments WHERE org_id = ${rig.org} AND app_id = ANY(${[a.id, b.id, own.id, stopped.id, never.id]}) GROUP BY 1`;
  expect(Object.fromEntries(counts.map((x: any) => [x.app_id, x.n]))).toEqual({ [a.id]: 2, [b.id]: 2, [own.id]: 1, [stopped.id]: 1 });
  expect((await rig.call('POST', '/projects/prj_nope/deploy')).status).toBe(404);
  for (const x of [a, b, own, stopped, never]) await done(x.id);
});

dbTest("a project's deploy gives each app its own time limits as they are now, and they alone are no reason for one", async () => {
  const p = await project(), limits = (start: number | null, release: number | null) => ({ start_timeout_minutes: start, release_timeout_minutes: release });
  const a = await rig.create('web:1', 'long', { project_id: p, ...limits(10, 20) }), b = await rig.create('web:1', 'usual', { project_id: p });
  await live(a.d); await live(b.d);
  const deploy = async () => (await rig.call('POST', `/projects/${p}/deploy`)).body.deployments as any[];
  const has = async (id: string) => { const [d] = await pg`SELECT config FROM app_deployments WHERE id = ${id}`; return [d!.config.start_timeout_minutes ?? null, d!.config.release_timeout_minutes ?? null]; };
  // Put in a project or changed in the same edit as that, they are kept and deploy nothing.
  expect((await rig.call('PATCH', `/${a.id}`, { project_id: p, ...limits(12, 25) })).body).toMatchObject({ redeploy_queued: false, project_id: p, ...limits(12, 25) });
  expect((await rig.call('GET', `/projects/${p}`)).body.apps.map((x: any) => x.changes_not_deployed)).toEqual([false, false]);
  expect(await deploy()).toEqual([]);

  await share(p, { K: { value: '1' } });
  const made = new Map((await deploy()).map((x) => [x.app_id, x.deployment.id]));
  for (const [id, want, wait] of [[a.id, [12, 25], 49], [b.id, [null, null], 20]] as const) {
    const d = await live(made.get(id)!);
    expect([await has(d.id), (await inVm(d)).K, (await rig.call('GET', `/${id}/deployments/${d.id}`)).body.wait_ms]).toEqual([[...want], '1', wait * 60_000]);
  }
  await done(a.id); await done(b.id);
});

dbTest('an organization out of credits deploys none of them', async () => {
  const p = await project();
  const a = await rig.create('web:1', 'one', { project_id: p });
  await live(a.d);
  await share(p, { K: { value: '1' } });
  const { K, resetConfig, setConfig } = await import('../config');
  await setConfig(K.BILLING_ENFORCED, true, 'project-env');
  await pg`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
  try { expect(await rig.call('POST', `/projects/${p}/deploy`)).toMatchObject({ status: 402, body: { code: 'insufficient_credits' } }); }
  finally {
    await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
    await resetConfig(K.BILLING_ENFORCED, 'project-env');
  }
  expect((await rig.call('GET', `/${a.id}/deployments`)).body.length).toBe(1);
  await done(a.id);
});

/** Runs `then` in the database for each release made of these apps while `work` runs. */
const onRelease = async (ids: string[], then: string, work: () => Promise<void>, when = 'BEFORE') => {
  const deferred = when === 'AT COMMIT';
  await pg.unsafe(`CREATE FUNCTION on_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${then}; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE ${deferred ? 'CONSTRAINT ' : ''}TRIGGER on_release ${deferred ? 'AFTER' : 'BEFORE'} INSERT ON app_deployments ${deferred ? 'DEFERRABLE INITIALLY DEFERRED' : ''} FOR EACH ROW WHEN (NEW.app_id IN (${ids.map((i) => `'${i}'`).join()})) EXECUTE FUNCTION on_release()`);
  try { await work(); } finally { await pg.unsafe('DROP TRIGGER on_release ON app_deployments; DROP FUNCTION on_release()'); }
};
const threeWaiting = async () => {
  const p = await project(), made = [];
  for (let i = 0; i < 3; i++) made.push(await rig.create('web:1', 'one', { project_id: p }));
  for (const x of made) await live(x.d);
  await share(p, { K: { value: '1' } });
  // As they are asked.
  made.sort((x, y) => (x.slug < y.slug ? -1 : 1));
  return { p, made, ids: made.map((x) => x.id), deploy: (after?: string) => rig.call('POST', `/projects/${p}/deploy${after ? `?after=${after}` : ''}`) };
};
dbTest('a deploy of the project leaves the number of VMs of each app as it is, and the range of one that has one', async () => {
  const p = await project(), range = { min: 1, max: 4, cpu: 70 };
  const [ranged, fixed] = [await rig.create('web:1', 'one', { project_id: p, autoscale: range, start_timeout_minutes: 10 }), await rig.create('web:1', 'one', { project_id: p, replicas: 2 })];
  for (const a of [ranged, fixed]) { await live(a.d); await rig.settled(a.id, 30_000); }
  // The platform went up to 3 (autoscale.ts writes the number alone).
  await pg`UPDATE apps SET replicas = 3 WHERE id = ${ranged.id}`;
  await share(p, { K: { value: '1' } });
  const r = await rig.call('POST', `/projects/${p}/deploy`);
  expect([r.status, r.body.deployments.length, r.body.refused]).toEqual([202, 2, []]);
  for (const { deployment } of r.body.deployments) expect(await inVm(await live(deployment.id))).toMatchObject({ K: '1' });
  for (const [a, vms, kept] of [[ranged, 3, { autoscale: range, start_timeout_minutes: 10 }], [fixed, 2, { autoscale: null, start_timeout_minutes: null }]] as const) {
    await rig.settled(a.id, 30_000);
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ project_id: p, replicas: vms, ...kept });
    expect((await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id} AND state = 'serving'`).length).toBe(vms);
    await done(a.id);
  }
});

const audited = async (p: string) => (await pg`SELECT resource_id FROM audit_events WHERE action = 'app.deploy' AND metadata->>'project' = ${p}`).map((x: any) => x.resource_id).sort();

for (const when of ['BEFORE', 'AT COMMIT']) dbTest(`one app that fails for no reason of its own, ${when.toLowerCase()} its release, keeps none of the others from it`, async () => {
  const { p, made, ids, deploy } = await threeWaiting();
  await onRelease([ids[1]!], "RAISE EXCEPTION 'internals'", async () => {
    const r = await deploy();
    expect([r.status, r.body.deployments.map((x: any) => x.app_id)]).toEqual([202, [ids[0], ids[2]]]);
    expect(r.body.refused).toEqual([{ app_id: ids[1], slug: made[1]!.slug, code: 'internal', error: expect.not.stringContaining('internals') }]);
    for (const x of r.body.deployments) await live(x.deployment.id);
  }, when);
  // Those that were queued are in the audit log, and only they.
  expect(await audited(p)).toEqual([ids[0]!, ids[2]!].sort());
  const r = await deploy();
  expect(r.body.deployments.map((x: any) => x.app_id)).toEqual([ids[1]]);
  await live(r.body.deployments[0].deployment.id);
  for (const id of ids) await done(id);
});

dbTest('credits that run out on the way stop the apps after that, and one call deploys no more than its limit', async () => {
  const { p, made, ids, deploy } = await threeWaiting();
  const { K, resetConfig, setConfig } = await import('../config');
  await setConfig(K.BILLING_ENFORCED, true, 'project-env');
  try {
    await onRelease([ids[0]!], `UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = '${rig.org}'`, async () => {
      const r = await deploy();
      expect([r.status, r.body.deployments.map((x: any) => x.app_id), r.body.refused.map((x: any) => [x.app_id, x.code])])
        .toEqual([202, [ids[0]], [[ids[1], 'insufficient_credits'], [ids[2], 'insufficient_credits']]]);
      await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
      await live(r.body.deployments[0].deployment.id);
    });
  } finally {
    await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
    await resetConfig(K.BILLING_ENFORCED, 'project-env');
  }
  const { DEPLOY } = await import('../api/appProjects'), { atOnce } = DEPLOY;
  DEPLOY.atOnce = 1;
  try {
    const one = await deploy(), two = await deploy(one.body.next);
    expect([one, two].map((r) => [r.body.deployments.map((x: any) => x.app_id), r.body.not_asked, r.body.next])).toEqual([[[ids[1]], 1, made[1]!.slug], [[ids[2]], undefined, undefined]]);
    for (const r of [one, two]) await live(r.body.deployments[0].deployment.id);
    // As many that are refused each time as one call takes: the next goes on behind them.
    await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: 'vol_gone' } })} WHERE id = ${ids[0]!}`;
    await share(p, { K: { value: '2' } });
    const bad = await deploy(), good = await deploy(bad.body.next);
    expect([bad.status, bad.body.refused.map((x: any) => x.app_id), bad.body.not_asked]).toEqual([409, [ids[0]], 2]);
    expect([good.status, good.body.deployments.map((x: any) => x.app_id), good.body.next]).toEqual([202, [ids[1]], made[1]!.slug]);
    await live(good.body.deployments[0].deployment.id);
    await pg`UPDATE apps SET volumes = '{}' WHERE id = ${ids[0]!}`;
  } finally { DEPLOY.atOnce = atOnce; }
  for (const id of ids) await done(id);
});

dbTest('stopped apps are not asked, and each app that is asked counts, also one that needs nothing any more', async () => {
  const { p, made, ids, deploy } = await threeWaiting(), { DEPLOY } = await import('../api/appProjects'), { atOnce } = DEPLOY;
  const went = (r: any) => r.body.deployments.map((x: any) => x.app_id);
  try {
    // The second is stopped while the first is deployed: with those two asked, the third is for the next call.
    DEPLOY.atOnce = 2;
    await onRelease([ids[0]!], `UPDATE apps SET stopped_at = now() WHERE id = '${ids[1]}'`, async () => {
      const r = await deploy();
      expect([went(r), r.body.refused, r.body.not_asked, r.body.next]).toEqual([[ids[0]], [], 1, made[1]!.slug]);
      await live(r.body.deployments[0].deployment.id);
    });
    // The first two are stopped and behind: neither takes the one place from the third.
    DEPLOY.atOnce = 1;
    await pg`UPDATE apps SET stopped_at = now() WHERE id = ${ids[0]!}`;
    await share(p, { K: { value: '2' } });
    const r = await deploy();
    expect([went(r), r.body.not_asked, r.body.next]).toEqual([[ids[2]], undefined, undefined]);
    await live(r.body.deployments[0].deployment.id);
    // Only stopped ones are behind: there is nothing to pay for, so no credits is no reason to refuse.
    const { K, resetConfig, setConfig } = await import('../config');
    await setConfig(K.BILLING_ENFORCED, true, 'project-env');
    await pg`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
    try { expect(await deploy()).toMatchObject({ status: 200, body: { deployments: [], refused: [] } }); } finally {
      await pg`UPDATE credit_accounts SET balance_micros = 1000000000000 WHERE org_id = ${rig.org}`;
      await resetConfig(K.BILLING_ENFORCED, 'project-env');
    }
  } finally { DEPLOY.atOnce = atOnce; }
  for (const id of ids) await done(id);
});

dbTest('what is shared as a secret is in no answer, log, error or audit record, and another organization gets at none of it', async () => {
  const SECRET = 'shared-secret-value', BUILD = 'shared-build-value', p = await project();
  await share(p, { TOKEN: { value: SECRET, secret: true } }, { NPM: { value: BUILD, secret: true } });
  const answers: unknown[] = [], ask = async (method: string, path: string, body?: unknown) => { const r = await rig.call(method, path, body); answers.push(r.body); return r; };
  rig.builds.set('docker.io/library/bad:1', { log: `npm token ${BUILD}\n`, fail: `could not log in with ${BUILD} and ${SECRET}` });
  const a = await rig.create('web:1', 'one', { project_id: p }), b = await rig.create('bad:1', 'one', { project_id: p });
  await live(a.d);
  const failed = await rig.ended(b.d);
  expect(failed.status).toBe('failed');
  await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: 'vol_gone' } })} WHERE id = ${a.id}`;
  await share(p, { TOKEN: { value: `${SECRET}-2`, secret: true } }, { NPM: { value: BUILD, secret: true } });
  for (const [method, path, body] of [
    ['GET', '/projects'], ['GET', `/projects/${p}`], ['PATCH', `/projects/${p}`, { name: 'told' }], ['POST', `/projects/${p}/deploy`], ['GET', '/'],
    ...[a, b].flatMap(({ id, d }) => [['GET', `/${id}`], ['GET', `/${id}/deployments`], ['GET', `/${id}/deployments/${d}`], ['GET', `/${id}/previews`], ['GET', `/${id}/logs`], ['GET', `/${id}/deployments/${d}/logs`], ['PATCH', `/${id}`, { name: 'n' }]] as const),
    ['PATCH', `/projects/${p}`, { name: 'x'.repeat(65) }], ['DELETE', `/projects/${p}`],
  ] as [string, string, unknown?][]) await ask(method, path, body);
  await pg`UPDATE apps SET volumes = '{}' WHERE id = ${a.id}`;
  await live((await ask('POST', `/projects/${p}/deploy`)).body.deployments[0].deployment.id);
  await live((await ask('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
  const kept = await pg`SELECT * FROM audit_events WHERE org_id = ${rig.org}`;
  expect(kept.length).toBeGreaterThan(0);
  const logs = await pg`SELECT l.* FROM app_deployment_logs l JOIN app_deployments d ON d.id = l.deployment_id WHERE d.org_id = ${rig.org}`;
  const rows = [await pg`SELECT * FROM app_projects WHERE org_id = ${rig.org}`, await pg`SELECT * FROM apps WHERE org_id = ${rig.org}`, await pg`SELECT * FROM app_deployments WHERE org_id = ${rig.org}`];
  for (const [where, it] of Object.entries({ answers, kept, logs, rows })) expect([where, JSON.stringify(it).match(/shared-(secret|build)-value/g)]).toEqual([where, null]);

  // Somebody else's key: not the project, not a deploy of it, and no app of theirs in it.
  const { appProjectsRoute } = await import('../api/appProjects'), { Hono } = await import('hono'), { cleanupOrg, makeOrg } = await import('../test/factories'), theirs = await makeOrg(pg);
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: theirs, role: 'org' }); await next(); });
  api.route('/', appProjectsRoute);
  // It has Apps as well: without, each route is a 404 for another reason.
  const { K, cfgJson, setConfig } = await import('../config'), grants = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES);
  await setConfig(K.ORG_OVERRIDES, { ...grants, [theirs]: { apps: 5 } }, 'apps-rig');
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${`app_${theirs}`}, ${theirs}, ${rig.slug()}, ${pg.json({ kind: 'image', image: 'x' })}, 80)`;
  for (const [method, path] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['POST', '/deploy']] as const) {
    const r = await api.request(`/${p}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(method === 'PATCH' ? { name: 'mine' } : {}) }) });
    expect([method, r.status, await r.json()]).toEqual([method, 404, { error: 'project not found', code: 'project_not_found' }]);
  }
  expect(await (await api.request('/')).json()).toEqual([]);
  await setConfig(K.ORG_OVERRIDES, grants, 'apps-rig');
  await pg`DELETE FROM apps WHERE org_id = ${theirs}`;
  await cleanupOrg(pg, theirs);
  for (const x of [a, b]) await done(x.id);
});
