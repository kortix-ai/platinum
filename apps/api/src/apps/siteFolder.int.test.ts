// The build of a static site from a repository, up to its upload: which host gets it, what its command says, who is told
// where the site goes, and what the build leaves. Over the real routes, the real claim of a host's commands and a real
// Postgres. The host that builds is not here. Run: bun test src/apps/siteFolder.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { memoryStorage } from './siteStorage.fixture';
import { __setSiteStorageForTests } from './siteStore';
import { sweepUploads, uploadKey } from './siteUpload';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), mem = memoryStorage();
const REPO = { kind: 'git', repo: 'https://github.com/acme/web', ref: 'a'.repeat(40) }, SITE = { ...REPO, static_dir: 'dist' };
const S3 = { PT_S3_BUCKET: 'b', PT_S3_ENDPOINT: 'http://storage.test', PT_S3_ACCESS_KEY: 'made-up', PT_S3_SECRET_KEY: 'made-up-secret', PT_S3_PREFIX: 'dev' };
let other = '', hostsApi: Hono<any>, claim: typeof import('../hostCommandClaim').claimHostCommands;

beforeAll(async () => {
  if (!DB_READY) return;
  Object.assign(process.env, S3);
  __setSiteStorageForTests(mem);
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  ({ claimHostCommands: claim } = await import('../hostCommandClaim'));
  const { hostsRoute } = await import('../api/hosts');
  hostsApi = new Hono();
  hostsApi.use('*', async (c, next) => { c.set('auth', JSON.parse(c.req.header('x-as')!)); await next(); });
  hostsApi.route('/', hostsRoute);
  other = await rig.addHost();
  rig.full.add(other); // the builds are rig.host's
  await pg`UPDATE hosts SET state = 'draining' WHERE id = ${other}`;
  rig.builds.set('*', { ms: 3_600_000 }); // a build goes on until it is told to end
  await can(rig.host, { siteFolderV: 1 });
});
afterEach(() => { mem.reset(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); __setSiteStorageForTests(null); for (const k of Object.keys(S3)) delete process.env[k]; });

const can = (host: string, has: Record<string, number>) => pg`UPDATE hosts SET metadata = (metadata - 'siteFolderV' - 'railpackV' - 'ownStoreV' - 'vmBuildV') || ${pg.json({ buildSlots: 50, ...has })} WHERE id = ${host}`;
const asHost = (host: string) => ({ role: 'host', hostId: host, orgId: 'org_admin', apiKeyId: 'key_rig' });
const post = async (path: string, body: unknown, as: object) => {
  const r = await hostsApi.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': JSON.stringify(as) }, body: JSON.stringify(body) });
  return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as any };
};
const ask = (commandId: unknown, host = rig.host, size: unknown = 1234) => post(`/${host}/build-folder`, { commandId, size }, asHost(host));
const NOBODY = { status: 404, cache: 'no-store', body: { error: 'no such build', code: 'not_found' } };
const OVER = { status: 409, cache: 'no-store', body: { error: 'the address for this site was given already, or the build or its release has ended', code: 'not_given' } };

/** A build as a release starts it (apps/platform.ts), over the route it goes through. */
async function send(appId: string, build: object = { staticDir: 'dist' }, body: object = {}) {
  const { loopback } = await import('./loopback'), { templatesRoute } = await import('../api/templates');
  const auth = { orgId: rig.org, role: 'org', apiKeyId: null, orgRole: 'owner', scopes: ['templates:write'] } as any;
  return loopback(templatesRoute, auth, 'POST', '/from-git', { body: { name: `site-${ulid().toLowerCase()}`, repo: REPO.repo, dockerfile: 'Dockerfile', ...body },
    vars: { appBuild: { appId, commit: null, env: {}, envKey: 'k', secrets: [], railpack: false, ...build } } });
}
const commandOf = async (template: string) => (await pg`SELECT id, host_id, status, payload, error_message FROM host_commands WHERE op = 'template.build_from_git' AND payload->>'templateId' = ${template} ORDER BY created_at DESC LIMIT 1`)[0] as any;
const taken = async (template: string) => { await claim(rig.host, 64); const c = await commandOf(template); expect(c.status).toBe('in_progress'); return c; };
const complete = (c: any, how: object) => post(`/${rig.host}/commands/complete`, { commandId: c.id, result: { templateId: c.payload.templateId }, ...how }, asHost(rig.host));
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

/** An app whose release is being built as a site: its host runs the command. No control plane starts one by itself yet. */
async function building() {
  const a = await rig.create('unused', rig.slug(), { source: REPO });
  await rig.until('its build', async () => (await rig.release(a.d)).template_id);
  const r = await send(a.id);
  expect(r.status).toBe(202);
  const template = r.body.id as string;
  const link = (t: string | null) => pg`UPDATE app_deployments SET source = ${pg.json(SITE)}, template_id = ${t} WHERE id = ${a.d}`;
  await link(template);
  return { id: a.id, d: a.d as string, template, link, c: await taken(template) };
}

dbTest('the host that runs the build is told one address, for one size, once a run, and nobody else is; no row says it', async () => {
  const a = await building();
  expect(a.c.payload).toMatchObject({ staticDir: 'dist', dockerfile: expect.stringMatching(/^(\.\.\/){101}this-host-agent-cannot-keep-a-folder-of-a-build\/Dockerfile$/) });
  expect(await ask(a.c.id, other)).toEqual(NOBODY);
  expect((await post(`/${rig.host}/build-folder`, { commandId: a.c.id, size: 1 }, asHost(other))).status).toBe(403);
  for (const id of ['cmd_none', '', null, ['x']]) expect(await ask(id), String(id)).toEqual(NOBODY);
  for (const size of [0, -1, 1.5, '1', null, 250 * 1024 * 1024 + 1]) expect(await ask(a.c.id, rig.host, size), String(size)).toEqual(NOBODY);

  const both = await Promise.all([ask(a.c.id), ask(a.c.id)]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.status === 409)).toEqual(OVER);
  const first = both.find((r) => r.status === 200)!, url = new URL(first.body.url), key = uploadKey(rig.org, a.d.slice(4));
  expect([first.cache, Object.keys(first.body), url.origin, url.pathname.endsWith(`/${key}`)]).toEqual(['no-store', ['url'], 'http://storage.test', true]);
  expect([url.searchParams.get('X-Amz-Expires'), url.searchParams.get('X-Amz-SignedHeaders')]).toEqual(['900', 'content-length;host']);

  // Its answer was lost: a new run asks again, and writes the same object.
  expect((await complete(a.c, { status: 'failed', errorMessage: 'connection reset by peer' })).body.retry).toBe(true);
  const again = await taken(a.template), second = await ask(again.id);
  expect([again.id === a.c.id, second.status, new URL(second.body.url).pathname]).toEqual([false, 200, url.pathname]);
  const rows = JSON.stringify([await pg`SELECT * FROM host_commands WHERE payload->>'templateId' = ${a.template}`, await pg`SELECT * FROM app_deployments WHERE id = ${a.d}`,
    await pg`SELECT * FROM host_events WHERE host_id = ${rig.host}`, await pg`SELECT * FROM audit_events WHERE org_id = ${rig.org}`]);
  expect([rows.includes('X-Amz'), rows.includes('storage.test')]).toEqual([false, false]);
  await remove(a.id);
});

dbTest('no address for a release that was cancelled, has failed, was replaced or given up with its app, nor for a build that is no site', async () => {
  const a = await building();
  const [was] = await pg`SELECT status, finished_at FROM app_deployments WHERE id = ${a.d}`;
  for (const status of ['cancelled', 'failed', 'superseded', 'queued']) {
    // Not over the worker: only the release has ended, and its build does not know yet.
    const r = await pg.begin(async (tx) => {
      await tx`UPDATE app_deployments SET status = ${status} WHERE id = ${a.d}`;
      const waits = ask(a.c.id);
      await Bun.sleep(150); // it is asked before this is written, and answered after
      return { waits };
    }).then(async (x) => x.waits);
    expect(r, status).toEqual(OVER);
    await pg`UPDATE app_deployments SET status = ${was!.status} WHERE id = ${a.d}`;
  }
  // Its command has ended, or waits for a host again, and the release does not know yet.
  const [ran] = await pg`SELECT status, picked_at, finished_at FROM host_commands WHERE id = ${a.c.id}`;
  for (const [status, picked, finished] of [['failed', ran!.picked_at, new Date()], ['done', ran!.picked_at, new Date()], ['pending', null, null]] as const) {
    await pg`UPDATE host_commands SET status = ${status}, picked_at = ${picked}, finished_at = ${finished} WHERE id = ${a.c.id}`;
    expect(await ask(a.c.id), `its command is ${status}`).toEqual(OVER);
  }
  await pg`UPDATE host_commands SET status = ${ran!.status}, picked_at = ${ran!.picked_at}, finished_at = NULL WHERE id = ${a.c.id}`;
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${a.id}`;
  expect(await ask(a.c.id), 'the app is deleted').toEqual(OVER);
  await pg`UPDATE apps SET deleted_at = NULL WHERE id = ${a.id}`;
  await pg`UPDATE app_deployments SET source = ${pg.json(REPO)} WHERE id = ${a.d}`;
  expect(await ask(a.c.id), 'the release is no site').toEqual(OVER);
  // Its release has not written down yet that this is its build: the host asks again.
  await a.link(null);
  expect(await ask(a.c.id)).toEqual(NOBODY);
  await a.link(a.template);
  await pg`UPDATE host_commands SET payload = payload - 'staticDir' WHERE id = ${a.c.id}`;
  expect(await ask(a.c.id), 'the command names no folder').toEqual(NOBODY);
  await pg`UPDATE host_commands SET payload = payload || '{"staticDir":"dist"}' WHERE id = ${a.c.id}`;

  // For real, and while the host still builds.
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  expect(await ask(a.c.id), 'cancelled').toEqual(OVER);
  await rig.settled(a.id);
  expect(await ask(a.c.id), 'and its build ended').toEqual(OVER);
  await remove(a.id);
});

dbTest('only a host that can keep a folder gets such a build, or takes it over', async () => {
  const { buildMoveTarget } = await import('../buildScheduler');
  await can(rig.host, {});
  expect((await send('app_x')).status).toBe(409);
  expect((await send('app_x', {})).status, 'any other build goes on').toBe(202);

  await can(rig.host, { siteFolderV: 1, railpackV: 1, ownStoreV: 1 });
  const r = await send('app_x', { staticDir: '.', railpack: true, ownStore: true }), c = await taken(r.body.id);
  expect(c.payload).toMatchObject({ staticDir: '.', store: 'own', builder: 'railpack' });
  expect(c.payload.dockerfile.replaceAll('../', '')).toBe('this-host-agent-cannot-give-a-build-its-own-store/this-host-agent-cannot-keep-a-folder-of-a-build/this-host-agent-cannot-build-every-app-with-railpack');
  const build = { orgId: rig.org, name: 'x', region: 'fr-par', payload: { ...c.payload, builder: undefined, store: undefined } };
  rig.full.delete(other);
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${other}`;
  expect(await buildMoveTarget(build, rig.host), 'it cannot').toBeNull();
  await can(other, { siteFolderV: 1 });
  expect(await buildMoveTarget(build, rig.host)).toBe(other);

  // An older agent, rolled back to since: it refuses the path, and the build goes to one that can.
  const b = await send('app_x'), at = await commandOf(b.body.id);
  if (at.host_id !== rig.host) await pg`UPDATE host_commands SET host_id = ${rig.host} WHERE id = ${at.id}`;
  await can(rig.host, {});
  expect((await complete(await taken(b.body.id), { status: 'failed', errorMessage: `dockerfile "${at.payload.dockerfile}" escapes the build context` })).body.retry).toBe(true);
  const moved = await commandOf(b.body.id);
  expect([moved.host_id, moved.status, moved.payload.staticDir]).toEqual([other, 'pending', 'dist']);

  const reg = await post('/register', { id: other, publicIp: '127.0.0.1', region: 'fr-par', zone: 'tz', cpuTotal: 100000, ramTotalMb: 100000000, diskTotalGb: 10000000, agentVersion: 'older', metadata: {} }, asHost(other));
  expect(reg.status).toBeLessThan(300);
  expect((await pg`SELECT metadata FROM hosts WHERE id = ${other}`)[0]!.metadata).not.toHaveProperty('siteFolderV');
  expect(await buildMoveTarget(build, rig.host)).toBeNull();
  rig.full.add(other);
  await pg`UPDATE hosts SET state = 'draining' WHERE id = ${other}`;
  await can(rig.host, { siteFolderV: 1 });
});

dbTest('a region that cannot build one says so at once; while a host that can is only away, it is asked again', async () => {
  const { refusalOf, NotYet, Refused } = await import('./platform');
  const NEVER = [409, 'region_unsupported', 'this region cannot build static sites from a repository yet'], LATER = [503, 'unavailable', 'no healthy host available for a static site built from a repository'];
  const said = async () => { const r = await send('app_x'), { status, body } = r; return { r, is: [status, body.code, body.error] }; };
  const away = (state: string, silentMin: number, has: Record<string, number>) => can(other, has).then(() => pg`UPDATE hosts SET state = ${state}, last_heartbeat = now() - ${`${silentMin} minutes`}::interval WHERE id = ${other}`);
  await rig.loseHost(other); // from here on it says nothing by itself
  try {
    await can(rig.host, {});
    await away('ready', 0, {});
    const never = await said(), why = refusalOf(never.r, 'build_failed');
    expect([never.is, why instanceof Refused, why.message]).toEqual([NEVER, true, String(NEVER[2])]); // the release fails with it
    for (const [state, min] of [['lost', 60], ['draining', 0], ['ready', 6]] as const) {
      await away(state, min, { siteFolderV: 1 });
      const later = await said();
      expect([later.is, refusalOf(later.r, 'build_failed') instanceof NotYet], state).toEqual([LATER, true]);
    }
    await away('gone', 60, { siteFolderV: 1 });
    expect((await said()).is, 'it is gone for good').toEqual(NEVER);

    // The region builds in VMs: the host that can keep a folder, but not build in one, is no host of it.
    await can(rig.host, { vmBuildV: 1 });
    await away('ready', 0, { siteFolderV: 1 });
    expect((await said()).is, 'in VMs').toEqual(NEVER);
    // One that can do both and is away: the build waits there.
    await away('lost', 60, { siteFolderV: 1, vmBuildV: 1 });
    const waits = await said();
    expect([waits.r.status, (await commandOf(waits.r.body.id)).host_id]).toEqual([202, other]);

    // No build host is there at all: that can pass.
    await away('gone', 60, {});
    await can(rig.host, {});
    await rig.loseHost(rig.host);
    for (const [state, min] of [['lost', 60], ['draining', 0], ['ready', 6]] as const) {
      await pg`UPDATE hosts SET state = ${state}, last_heartbeat = now() - ${`${min} minutes`}::interval WHERE id = ${rig.host}`;
      expect((await said()).is, `none is there: ${state}`).toEqual(LATER);
    }
  } finally {
    rig.dark.delete(rig.host); rig.dark.delete(other);
    await pg`UPDATE hosts SET state = 'draining', last_heartbeat = now() WHERE id = ${other}`;
    await can(other, {});
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${rig.host}`;
    await can(rig.host, { siteFolderV: 1 });
  }
});

dbTest('a finished one is ready with no rootfs and pinned to no host; any other build without a manifest is pinned, as before', async () => {
  const done = async (build: object) => {
    const c = await taken((await send('app_x', build)).body.id);
    expect((await complete(c, { status: 'done' })).status).toBe(200);
    return (await pg`SELECT state, host_id, manifest_s3_key FROM templates WHERE id = ${c.payload.templateId}`)[0];
  };
  expect(await done({ staticDir: 'dist' })).toEqual({ state: 'ready', host_id: null, manifest_s3_key: null });
  expect(await done({})).toEqual({ state: 'ready', host_id: rig.host, manifest_s3_key: null });
});

dbTest('a folder that is no site is the owner\'s to fix: told once, not tried again, no page to us', async () => {
  const c = await taken((await send('app_x')).body.id), said = 'The site was not published: there is no folder "dist" in the build.';
  expect((await complete(c, { status: 'failed', errorMessage: said, result: { templateId: c.payload.templateId, buildLogs: 'STEP 1/2' } })).body.retry ?? false).toBe(false);
  expect((await pg`SELECT state, build_logs FROM templates WHERE id = ${c.payload.templateId}`)[0]).toMatchObject({ state: 'failed', build_logs: expect.stringContaining(said) });
  const e = await rig.until('its event', async () => (await pg`SELECT severity FROM host_events WHERE kind = 'build_failed_terminal' AND context->>'templateId' = ${c.payload.templateId}`)[0]);
  expect(e.severity).toBe('warn');
});

dbTest('a site that waits to be unpacked is not swept, however long ago its release was queued', async () => {
  const a = await building(), key = uploadKey(rig.org, a.d.slice(4)), stray = uploadKey(rig.org, ulid());
  for (const k of [key, stray]) mem.objects.set(k, Buffer.from('x'));
  const later = Date.now() + 48 * 3600_000;
  await sweepUploads(later);
  expect([...mem.objects.keys()]).toEqual([key]);
  await remove(a.id);
  await sweepUploads(later);
  expect(mem.objects.size).toBe(0);
});
