// The port of an app from a repository whose owner gave none, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host and a guest). What a builder prints: expose.test.ts. Run: bun test src/apps/expose.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const REPO = 'https://github.com/acme/site';
let commit: { mockRestore(): void } | undefined;
let worker: typeof import('./worker');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  commit = spyOn(await import('./git'), 'resolveCommit').mockImplementation(async () => ({ sha: 'a'.repeat(40), branch: 'main', message: null, author: null }));
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(() => { rig.builds.clear(); worker?.__setAppsPauseForTests(null); });
afterAll(async () => { commit?.mockRestore(); if (DB_READY) await rig.down(); await pg.end(); });

const step = (...ports: string[]) => `STEP 1/2: FROM docker.io/library/nginx:alpine\n${ports.map((p) => `STEP 2/2: EXPOSE ${p}\n`).join('')}`;
const create = async (extra: Record<string, unknown> = {}) => (await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'git', repo: REPO }, ...extra })).body as { id: string; port: number; deployment: { id: string } };
const deploy = async (id: string) => (await rig.call('POST', `/${id}/deploy`, {})).body.deployment.id as string;
const log = async (d: string) => (await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d}`)[0]?.build_log ?? '';
/** The port of the release, of the app, and the one its VM was told. */
const ports = async (app: string, d: any) => [d.config.port, (await rig.app(app)).port, Number((await pg`SELECT env_vars->>'PORT' AS port FROM sandboxes WHERE id = ${d.sandbox_id}`)[0]?.port)];

dbTest('is the one its Dockerfile exposes, is said in the log, and follows the Dockerfile until the owner sets one', async () => {
  rig.builds.set(REPO, { log: step('80') });
  const a = await create();
  expect([a.port, 'portTaken' in a]).toEqual([3000, false]);
  const one = await rig.ended(a.deployment.id);
  expect([one.status, await ports(a.id, one)]).toEqual(['live', [80, 80, 80]]);
  expect(await log(one.id)).toContain("[platinum] The app's port is 80, from EXPOSE in its Dockerfile.");

  rig.builds.set(REPO, { log: step('443', '8080 8443') });
  const two = await rig.ended(await deploy(a.id));
  expect(await ports(a.id, two)).toEqual([8080, 8080, 8080]);
  expect(await log(two.id)).toContain("[platinum] The app's port is 8080, from the last EXPOSE in its Dockerfile, which also names 443, 8443.");

  // The Dockerfile names none any more: the app keeps what it has.
  rig.builds.set(REPO, { log: step() });
  expect(await ports(a.id, await rig.ended(await deploy(a.id)))).toEqual([8080, 8080, 8080]);

  const set = await rig.ended((await rig.call('PATCH', `/${a.id}`, { port: 5000 })).body.deployment.id);
  expect(await ports(a.id, set)).toEqual([5000, 5000, 5000]);
  rig.builds.set(REPO, { log: step('80') });
  const own = await rig.ended(await deploy(a.id));
  expect([await ports(a.id, own), (await log(own.id)).includes('[platinum]')]).toEqual([[5000, 5000, 5000], false]);
});

dbTest('one that was given stays, also 3000 itself, and an app from an image still has to be given one', async () => {
  rig.builds.set(REPO, { log: step('80') });
  const a = await create({ port: 3000 }), d = await rig.ended(a.deployment.id);
  expect([d.status, await ports(a.id, d)]).toEqual(['live', [3000, 3000, 3000]]);
  const none = await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'image', image: 'web:1' } });
  expect([none.status, JSON.stringify(none.body).includes('port')]).toEqual([400, true]);
});

dbTest('one that a control plane from before this set is the owner\'s: it wrote the port, and nothing of how the app had got the last one', async () => {
  rig.builds.set(REPO, { log: step('80') });
  const a = await create();
  expect(await ports(a.id, await rig.ended(a.deployment.id))).toEqual([80, 80, 80]);
  await pg`UPDATE apps SET port = 5000 WHERE id = ${a.id}`;
  const d = await rig.ended(await deploy(a.id));
  expect([d.status, await ports(a.id, d), (await log(d.id)).includes('[platinum]')]).toEqual(['live', [5000, 5000, 5000], false]);
});

dbTest('without EXPOSE it is 3000, as before', async () => {
  rig.builds.set(REPO, { log: step() });
  const a = await create(), d = await rig.ended(a.deployment.id);
  expect([d.status, await ports(a.id, d), (await log(d.id)).includes('[platinum]')]).toEqual(['live', [3000, 3000, 3000], false]);
});

dbTest('one that is set while the app builds is the next release\'s, and an edit that waited for the build has what it found', async () => {
  rig.builds.set(REPO, { log: step('80') });
  const a = await create();
  let edited = '';
  worker.__setAppsPauseForTests(async (p) => { if (p === 'build:saved' && !edited) { edited = 'x'; edited = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { A: { value: 'b' } } })).body.deployment.id; } });
  await rig.ended(a.deployment.id);
  const env = await rig.ended(edited);
  expect([env.status, await ports(a.id, env), env.steps[0].status]).toEqual(['live', [80, 80, 80], 'skipped']);

  const b = await create();
  let set = '';
  worker.__setAppsPauseForTests(async (p) => { if (p === 'build:saved' && !set) { set = 'x'; set = (await rig.call('PATCH', `/${b.id}`, { port: 5000 })).body.deployment.id; } });
  expect((await rig.ended(b.deployment.id)).config.port).toBe(3000);
  const mine = await rig.ended(set);
  expect(await ports(b.id, mine)).toEqual([5000, 5000, 5000]);
});

dbTest('a port it has beside the main one is not taken for the main one', async () => {
  rig.builds.set(REPO, { log: step('8080', '9000') });
  const a = await create({ ports: { admin: 9000 } }), d = await rig.ended(a.deployment.id);
  const app = await rig.app(a.id);
  const again = await rig.call('PATCH', `/${a.id}`, { source: { kind: 'git', repo: REPO, branch: 'next' } });
  expect({ status: d.status, port: app.port, ports: app.ports, told: await ports(a.id, d), edit: [again.status, again.body.error ?? null] })
    .toEqual({ status: 'live', port: 8080, ports: { admin: 9000 }, told: [8080, 8080, 8080], edit: [200, null] });
});

dbTest('an app with no address is told the port its Dockerfile exposes, but is well while its program runs: a database exposes one too', async () => {
  rig.builds.set(REPO, { log: step('5432') });
  const a = await create({ access_mode: 'none' }), d = await rig.ended(a.deployment.id);
  expect([d.status, d.config.health_path, await ports(a.id, d), rig.looks.at(-1)?.health]).toEqual(['live', null, [5432, 5432, 5432], { by: 'program' }]);
  const b = await create({ access_mode: 'none', health_path: '/up' }), e = await rig.ended(b.deployment.id);
  expect([e.status, e.config.health_path]).toEqual(['live', '/up']);
});

dbTest('what others write into a release\'s config while its port is found stays', async () => {
  rig.builds.set(REPO, { log: step('80') });
  const made = await rig.call('POST', '/', { slug: rig.slug(), port: 3000 });
  const a = { id: made.body.id as string };
  await pg`UPDATE apps SET port_taken = 3000 WHERE id = ${a.id}`;
  // Each is written just after the worker has read the release: as it claims a queued one, and as the app is given the port.
  await pg.unsafe(`
    CREATE FUNCTION late_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF TG_TABLE_NAME = 'apps' THEN UPDATE app_deployments SET config = config || '{"late_found": 1}' WHERE app_id = NEW.id AND status = 'building';
      ELSE UPDATE app_deployments SET config = config || '{"late_begun": 1}' WHERE id = NEW.id; END IF;
      RETURN NULL; END $$;
    CREATE TRIGGER late_found AFTER UPDATE OF port ON apps FOR EACH ROW WHEN (NEW.id = '${a.id}' AND NEW.port <> OLD.port) EXECUTE FUNCTION late_key();
    CREATE TRIGGER late_begun AFTER UPDATE OF lease_owner ON app_deployments FOR EACH ROW WHEN (NEW.app_id = '${a.id}' AND NEW.status = 'queued' AND NEW.lease_owner IS NOT NULL) EXECUTE FUNCTION late_key();`);
  try {
    const d = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'git', repo: REPO } })).body.deployment.id);
    expect([d.status, d.config.port, d.config.late_begun, d.config.late_found]).toEqual(['live', 80, 1, 1]);
  } finally { await pg.unsafe('DROP TRIGGER late_found ON apps; DROP TRIGGER late_begun ON app_deployments; DROP FUNCTION late_key()'); }
});
