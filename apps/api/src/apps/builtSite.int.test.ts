// A release of a repository that names a folder (schema.ts isSite) is files alone, as an uploaded site is: it is
// served, gone back to and given back with no build and no VM. This control plane cannot build one, so each is made
// here from an uploaded site, by its row. Run: bun test src/apps/builtSite.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { memoryStorage, onlyWithoutSites } from './siteStorage.fixture';
import { __setSiteStorageForTests, sitePrefix } from './siteStore';
import { files, tarball } from './siteTar.fixture';
import { uploadKey } from './siteUpload';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), mem = memoryStorage();
// A commit by its number and no token: nothing is asked of the network.
const REPO = { kind: 'git', repo: 'https://github.com/acme/web', ref: 'a'.repeat(40) }, BUILT = { ...REPO, static_dir: 'dist', spa: true };
let TUNING: typeof import('./worker').TUNING, putBack: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  putBack = await onlyWithoutSites(pg);
  await rig.up();
  __setSiteStorageForTests(mem);
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(() => { if (TUNING) TUNING.keepReleases = 10; });
afterAll(async () => { if (putBack) { await rig.down(); await putBack(); } await pg.end(); __setSiteStorageForTests(null); });

/** An app whose first release is the site of a repository, live, as a control plane that builds them left it. */
async function built(text: string): Promise<{ id: string; slug: string; d: any }> {
  const key = uploadKey(rig.org, ulid()), slug = rig.slug();
  mem.objects.set(key, tarball(files({ 'index.html': text })));
  const r = await rig.call('POST', '/', { slug, port: 8080, source: { kind: 'static', bundle_s3_key: key } });
  expect(r.status).toBe(201);
  const d = await rig.ended(r.body.deployment.id);
  await rig.settled(r.body.id);
  await pg`UPDATE app_deployments SET source = ${pg.json(BUILT)} WHERE id = ${d.id}`;
  await pg`UPDATE apps SET source = ${pg.json(BUILT)} WHERE id = ${r.body.id}`;
  return { id: r.body.id, slug, d };
}
const image = async (id: string, name: string) => rig.ended(await rig.deploy(id, name));
const stored = (site: string) => [...mem.objects.keys()].filter((k) => k.startsWith(sitePrefix(rig.org, site))).length;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };

dbTest('is gone back to from a VM: its own files, no build and no VM, whatever the app has for one', async () => {
  const a = await built('one');
  expect((await rig.call('GET', `/${a.id}`)).body.size).toBeNull();
  expect((await image(a.id, 'web:1')).status).toBe('live');
  expect((await rig.visit(a.slug)).body).toStartWith('sandbox sbx_');
  const before = (await rig.templates()).length;
  // A volume that is gone, a release command and two VMs: none of them is asked of files.
  const config = { ...a.d.config, volumes: { '/data': { volume: 'vol_gone' } }, release_cmd: ['migrate'] };
  await pg`UPDATE app_deployments SET config = ${pg.json(config)} WHERE id = ${a.d.id}`;
  await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
  const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
  expect(back.status).toBe(202);
  const d = await rig.ended(back.body.deployment.id);
  expect([d.status, d.site_id, d.template_id, d.sandbox_id, d.source]).toEqual(['live', a.d.site_id, null, null, BUILT]);
  expect(d.steps.map((s: any) => [s.name, s.status])).toEqual([['build', 'skipped'], ['release', 'skipped'], ['boot', 'skipped'], ['health', 'skipped'], ['switch', 'done']]);
  expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'one' });
  await rig.until('the VM to go', async () => (await rig.vms()).length === 0);
  expect([(await rig.templates()).length <= before, rig.ran.length]).toEqual([true, 0]);
  await remove(a.id);
});

dbTest('is not built, nor made a server, by a control plane that cannot build one: the release fails, and the live one goes on', async () => {
  const a = await built('one'), before = (await rig.templates()).length;
  const r = await rig.call('POST', `/${a.id}/deploy`);
  expect(r.status).toBe(202);
  const d = await rig.ended(r.body.deployment.id);
  expect([d.status, d.error.code, d.error.message]).toEqual(['failed', 'build_failed', 'a static site cannot be built from a repository here yet']);
  await rig.settled(a.id);
  expect([(await rig.vms()).length, (await rig.templates()).length - before, await rig.visit(a.slug)]).toEqual([0, 0, { status: 200, body: 'one' }]);
  await remove(a.id);
});

dbTest('gives its files back when it is too old to go back to, and then says so', async () => {
  const a = await built('one');
  expect([stored(a.d.site_id), TUNING.keepReleases = 1]).toEqual([1, 1]);
  expect((await image(a.id, 'web:1')).status).toBe('live');
  await rig.until('its files to go', async () => stored(a.d.site_id) === 0);
  await rig.settled(a.id);
  expect(await pg`SELECT 1 FROM app_sites WHERE app_id = ${a.id}`).toHaveLength(0);
  const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
  expect([back.status, back.body.error]).toEqual([409, 'release 1 cannot be restored: its files are no longer kept']);
  await remove(a.id);
});

dbTest('is not taken by the API yet, which says so: left out without a word, the app would get a VM', async () => {
  const r = await rig.call('POST', '/', { slug: rig.slug(), port: 8080, source: BUILT });
  expect([r.status, JSON.stringify(r.body).includes('deploy it as a static site')]).toEqual([400, true]);
});

dbTest('is what a preview of its app is made as, and another build than the same repository without the folder', async () => {
  const { given } = await import('./previews'), { buildKeyOf } = await import('./deploys');
  const a = await built('one'), [app] = await pg`SELECT * FROM apps WHERE id = ${a.id}`;
  const of = { ...app, source: BUILT, previews: { address: REPO.repo, connection_id: 'gc_1', runtime_env: {}, build_env: {} } } as any;
  expect(given(of, 7).source).toMatchObject({ kind: 'git', static_dir: 'dist', spa: true });
  // The key of what was built before is what it was.
  expect(buildKeyOf(REPO as any, null, null)).toBe('0ae6d2b5681725c659e10063039974c6');
  expect(new Set([REPO, BUILT, { ...BUILT, static_dir: 'out' }].map((s) => buildKeyOf(s as any, null, null))).size).toBe(3);
  await remove(a.id);
});
