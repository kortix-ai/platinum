// The kinds `app-env`, `project-env` and `release-env` over a real Postgres. Run: bun test src/rekey/appEnv.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { decryptEnv, sealEnv } from '../apps/env';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, NOT_SEALED, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('app-env'), releases = new RekeyRig('release-env'), projects = new RekeyRig('project-env'), { pg } = rig, id = (n: number) => `app_rke${n}_${process.pid}`, dpl = (n: number) => `dpl_rke${n}_${process.pid}`;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM app_deployments WHERE org_id = ${rig.org}`; await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; await pg`DELETE FROM app_projects WHERE org_id = ${rig.org}`; await rig.down(); } await releases.pg.end(); await projects.pg.end(); }, 30_000);
const env = (secret: string) => sealEnv({ TOKEN: { value: secret, secret: true }, constructor: { value: `${secret}-2`, secret: true }, MODE: { value: 'prod' } });
/** As a control plane that has only this key reads it: what does not open is null. */
const read = (e: any, keys = KEYS.settled) => e && Object.fromEntries(Object.entries(e).map(([k, v]: any) => [k, v.secret ? { secret: opens(v.secret, null, keys) } : v]));
const plain = (secret: string) => ({ TOKEN: { secret }, constructor: { secret: `${secret}-2` }, MODE: { value: 'prod' } });
const shut = { TOKEN: { secret: null }, constructor: { secret: null }, MODE: { value: 'prod' } };
const app = (n: number, run: object, build: object, previews: object | null) => pg`INSERT INTO apps (id, org_id, slug, source, port, runtime_env, build_env, previews)
  VALUES (${id(n)}, ${rig.org}, ${`rke${n}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'x' })}, 80, ${pg.json(run as any)}, ${pg.json(build as any)}, ${previews && pg.json(previews as any)})`;
const same = (now: readonly any[], was: readonly any[], but: string[]) => expect(now.map((r) => ({ ...r, ...Object.fromEntries(but.map((c) => [c, 0])) }))).toEqual(was.map((r) => ({ ...r, ...Object.fromEntries(but.map((c) => [c, 0])) })));

dbTest('the variables of an app and of its previews open under the new key alone after a run, and nothing else changes', async () => {
  const chosen = { on_since: null, on_by: null, repo: { repositoryId: 1, installationId: 2 }, address: 'a', connection_id: 'c' };
  await app(1, env('run'), env('build'), { ...chosen, runtime_env: env('p-run'), build_env: env('p-build') });
  // One of before values could be secret, one without any, and one whose previews were never given variables.
  await app(2, {}, { OLD: 'plain' }, null); await app(3, { A: { value: 'v' } }, {}, chosen);
  const rows = () => pg`SELECT * FROM apps WHERE org_id = ${rig.org} ORDER BY id`, was = await rows();
  expect(read(was[0]!.runtime_env)).toEqual(shut);
  const r = await rig.run();
  const now = await rows(), a = now[0]!;
  expect([r.err, r.n.previous]).toEqual(['', 0]);
  expect([a.runtime_env, a.build_env, a.previews.runtime_env, a.previews.build_env].map((e) => read(e))).toEqual(['run', 'build', 'p-run', 'p-build'].map(plain));
  expect({ ...a.previews, runtime_env: 0, build_env: 0 }).toEqual({ ...chosen, runtime_env: 0, build_env: 0 });
  same(now.slice(0, 1), was.slice(0, 1), ['runtime_env', 'build_env', 'previews']);
  expect(now.slice(1)).toEqual(was.slice(1));
  await rig.run();
  expect(await rows()).toEqual(now);
}, 30_000);

dbTest('what is no map, and no value and no secret in one, counts as unreadable, stays, and keeps nothing else from being done', async () => {
  const odd = [...NOT_SEALED.filter((e) => e === null || typeof e !== 'object').map((e) => [e, env('ok')]), ...NOT_SEALED.map((e) => [{ A: { secret: e } }, env('ok')]), ...[null, 5, false, {}, { value: 5 }].map((e) => [{ A: e }, env('ok')])];
  const one = await rig.run();
  for (const [i, [run, build]] of odd.entries()) await pg`INSERT INTO apps (id, org_id, slug, source, port, runtime_env, build_env) VALUES (${id(100 + i)}, ${rig.org}, ${`rke${100 + i}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'x' })}, 80, ${JSON.stringify(run)}::text::jsonb, ${pg.json(build as any)})`;
  const r = await rig.run(), now = await pg`SELECT runtime_env::text AS run, build_env FROM apps WHERE id = ANY(${odd.map((_, i) => id(100 + i))}) ORDER BY id`;
  expect([r.code, r.n.unreadable - one.n.unreadable, r.n.previous]).toEqual([1, odd.length, one.n.previous]);
  expect(now.map((a) => [JSON.parse(a.run), read(a.build_env)])).toEqual(odd.map(([run]) => [run, plain('ok')]));
}, 30_000);

dbTest('a number beside the variables of previews that would come back as another one: the app stays as it is, is named and counted, also where one secret cannot be opened', async () => {
  const lost = { secret: { n: Buffer.alloc(12).toString('base64'), c: Buffer.alloc(40).toString('base64') } }, big = '{"repo": {"repositoryId": 9007199254740993, "installationId": 2}}';
  const add = async (n: number, run: object, repo: string) => { await app(n, run, {}, { address: 'a', runtime_env: env(`p${n}`) }); await pg`UPDATE apps SET previews = previews || ${repo}::text::jsonb WHERE id = ${id(n)}`; };
  // The same number written in another way is no reason.
  await add(200, env('r200'), big); await add(201, { ...env('r201'), LOST: lost }, big); await add(202, env('r202'), '{"repo": {"repositoryId": 9007199254740991, "installationId": 1.50}}');
  const text = () => pg`SELECT runtime_env::text || previews::text AS t FROM apps WHERE id = ANY(${[id(200), id(201)]}) ORDER BY id`, was = await text(), r = await rig.run();
  expect([r.code, await text(), was.every((x) => x.t.includes('9007199254740993'))]).toEqual([1, was, true]);
  for (const n of [200, 201]) expect(r.lines.filter((l) => l.startsWith(`FAILED app-env ${id(n)}: something in it, like a number of more than 15 digits`)).length).toBeGreaterThan(0);
  const [a] = await pg`SELECT runtime_env, previews FROM apps WHERE id = ${id(202)}`;
  expect([read(a!.runtime_env), read(a!.previews.runtime_env), a!.previews.repo]).toEqual([plain('r202'), plain('p202'), { repositoryId: 9007199254740991, installationId: 1.5 }]);
  await pg`DELETE FROM apps WHERE id = ANY(${[200, 201, 202].map(id)})`;
}, 30_000);

dbTest('so do those that a project shares, where they are', async () => {
  await pg`INSERT INTO app_projects (id, org_id, name, runtime_env, build_env) VALUES (${`prj_rke1_${process.pid}`}, ${rig.org}, 'one', ${pg.json(env('shared-run') as any)}, ${pg.json(env('shared-build') as any)}), (${`prj_rke2_${process.pid}`}, ${rig.org}, 'two', '{}', '{}')`;
  const rows = () => pg`SELECT * FROM app_projects WHERE org_id = ${rig.org} ORDER BY id`, was = await rows();
  projects.org = rig.org; (projects as any).role = (rig as any).role;
  const r = await projects.run(), now = await rows();
  expect([r.err, r.n.previous, read(was[0]!.runtime_env)]).toEqual(['', 0, shut]);
  expect([read(now[0]!.runtime_env), read(now[0]!.build_env)]).toEqual([plain('shared-run'), plain('shared-build')]);
  same(now.slice(0, 1), was.slice(0, 1), ['runtime_env', 'build_env']);
  expect(now[1]).toEqual(was[1]);
}, 30_000);

dbTest('stopped halfway with a write to a project in between, and run again, it leaves each under the new key, and the write is kept', async () => {
  await pg`DELETE FROM app_projects WHERE org_id = ${rig.org}`;
  const prj = (n: number) => `prj_rkh${n}_${process.pid}`, set = (sql: any, n: number, secret: string) => sql`UPDATE app_projects SET runtime_env = ${sql.json(env(secret) as any)} WHERE id = ${prj(n)}`;
  for (const n of [1, 2, 3]) await pg`INSERT INTO app_projects (id, org_id, name, runtime_env) VALUES (${prj(n)}, ${rig.org}, ${`h${n}`}, ${pg.json(env(`h${n}`) as any)})`;
  const now = async (keys = KEYS.settled) => (await pg`SELECT runtime_env FROM app_projects WHERE org_id = ${rig.org} ORDER BY id`).map((r) => read(r.runtime_env, keys));
  projects.org = rig.org; (projects as any).role = (rig as any).role;
  const hold = await pg.reserve();
  try {
    // It waits for the second, which somebody is editing, and is killed there.
    await hold`BEGIN`;
    await set(hold, 2, 'edited');
    const c = projects.start([], KEYS.rotating, 1);
    await projects.waits('app_projects');
    c.kill('SIGKILL');
    await c.exited;
    await hold`COMMIT`;
  } catch (e) { await hold`ROLLBACK`; throw e; } finally { hold.release(); }
  expect([(await now())[0], (await now())[2], await now(KEYS.rotating)]).toEqual([plain('h1'), shut, ['h1', 'edited', 'h3'].map(plain)]);
  // The one that was done is written by a control plane that seals with the old key still.
  await set(pg, 1, 'later');
  const r = await projects.run();
  expect([r.code, r.err, r.n.previous, await now()]).toEqual([expect.any(Number), '', 0, ['later', 'edited', 'h3'].map(plain)]);
}, 60_000);

dbTest('so do those of its releases, where they are, and one that cannot be opened stays beside those that can', async () => {
  const lost = { n: Buffer.alloc(12).toString('base64'), c: Buffer.alloc(40).toString('base64') }, half = { ...env('half'), LOST: { secret: lost } };
  const add = (n: number, run: object | null, build: object | null) => pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, trigger, env_snapshot, build_env)
    VALUES (${dpl(n)}, ${id(1)}, ${rig.org}, ${n}, ${pg.json({ kind: 'image', image: 'x' })}, 'superseded', 'manual', ${run && pg.json(run as any)}, ${build && pg.json(build as any)})`;
  await add(1, env('r1'), env('b1')); await add(2, null, null); await add(3, half, {});
  const rows = () => pg`SELECT * FROM app_deployments WHERE org_id = ${rig.org} ORDER BY seq`, was = await rows();
  expect(decryptEnv(was[0]!.env_snapshot).TOKEN).toBe('r1');
  releases.org = rig.org; (releases as any).role = (rig as any).role;
  const r = await releases.run(), now = await rows();
  expect([r.err, r.n.previous, r.lines.filter((l) => l.includes(dpl(3)))]).toEqual(['', 0, [`UNREADABLE release-env ${dpl(3)}: neither key opens it`]]);
  expect([read(now[0]!.env_snapshot), read(now[0]!.build_env), read(now[2]!.env_snapshot)]).toEqual([plain('r1'), plain('b1'), { ...plain('half'), LOST: { secret: null } }]);
  expect(now[2]!.env_snapshot.LOST).toEqual({ secret: lost });
  same(now, was, ['env_snapshot', 'build_env']);
  expect(now[1]).toEqual(was[1]);
}, 30_000);
