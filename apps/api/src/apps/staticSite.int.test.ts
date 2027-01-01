// Deploying static sites over the real routes, queue and proxy and a real
// Postgres, with object storage held in memory (apps/testRig.ts says what else
// stands in). Run: bun test src/apps/staticSite.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import { __siteCacheForTests } from './siteServe';
import { memoryStorage, onlyWithoutSites } from './siteStorage.fixture';
import { ABANDONED_MS, __setSiteStorageForTests, siteHome, sitePrefix, sweepSites } from './siteStore';
import { files, tarball, type Entry } from './siteTar.fixture';
import { ReleaseLost, UNPACK, UNPACK_BUDGET_BYTES, __freeUnpackBudget, sweepUploads, unpackSite, uploadKey } from './siteUpload';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const mem = memoryStorage();
const { objects } = mem;
let worker: typeof import('./worker');
let putBack: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  putBack = await onlyWithoutSites(pg);
  await rig.up();
  __setSiteStorageForTests(mem);
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(() => {
  mem.during = {}; mem.puts = [];
  __setSiteStorageForTests(mem);
  __siteCacheForTests.clear();
  if (!worker) return;
  worker.TUNING.keepReleases = 10;
  worker.__setAppsPauseForTests(null);
});
afterAll(async () => { if (putBack) { await rig.down(); await putBack(); } await pg.end(); __setSiteStorageForTests(null); });

/** A point a test stops something at: `hit` when it got there, `go` lets it on. */
const stop = () => {
  let hit!: () => void, go!: () => void;
  const reached = new Promise<void>((r) => { hit = r; }), going = new Promise<void>((r) => { go = r; });
  let used = false;
  const first = () => { if (used) return false; used = true; hit(); return true; };
  return { reached, go, first, here: async () => { if (first()) await going; } };
};
function upload(entries: Entry[], age = 0): string {
  const key = uploadKey(rig.org, ulid(Date.now() - age));
  objects.set(key, tarball(entries));
  return key;
}
const source = (key: string, spa?: boolean) => ({ source: { kind: 'static', bundle_s3_key: key, ...(spa ? { spa } : {}) } });
async function create(body: Entry[] | string): Promise<{ id: string; slug: string; d: string }> {
  const slug = rig.slug();
  const r = await rig.call('POST', '/', { slug, ...source(typeof body === 'string' ? body : upload(body)) });
  if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.id, slug, d: r.body.deployment.id };
}
async function deploy(id: string, body?: Entry[] | string): Promise<any> {
  const r = await rig.call('POST', `/${id}/deploy`, body && source(typeof body === 'string' ? body : upload(body)));
  expect(r.status).toBe(202);
  return rig.ended(r.body.deployment.id);
}
/** Its lease lapses and another worker may take it: what a stalled control plane comes back to. */
const lapse = async (d: string) => { await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL, run_at = now() WHERE id = ${d}`; worker.__asAnotherProcessForTests(); };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
const siteFiles = (site: string) => [...objects.keys()].filter((k) => k.startsWith(sitePrefix(rig.org, site)));
const rows = async (site: string) => (await pg`SELECT 1 FROM app_site_files WHERE site_id = ${site}`).length;
/** Sites of the app and objects of all sites: nothing left behind means both are gone. */
const leftOf = async (app: string) => ({ sites: (await pg`SELECT id FROM app_sites WHERE app_id = ${app}`).length });
const allSiteObjects = () => [...objects.keys()].filter((k) => k.startsWith('apps/sites/')).length;

describe('a static site', () => {
  dbTest('goes live with no VM, and gives everything back when it is deleted', async () => {
    const a = await create([{ name: './', type: '5' }, ...files({ 'index.html': 'home', 'a.txt': 'same', 'b.txt': 'same' })]);
    const d = await rig.ended(a.d);
    expect([d.status, d.sandbox_id, d.template_id]).toEqual(['live', null, null]);
    expect(d.steps.map((s: any) => s.status)).toEqual(['done', 'skipped', 'skipped', 'skipped', 'done']);
    // Its health and state are written just after it is live.
    await rig.until('its state', async () => (await rig.call('GET', `/${a.id}`)).body.state === 'running');
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy', port: 80, size: null });
    expect([await rig.vms(), await rig.templates(), await rows(d.site_id), siteFiles(d.site_id).length]).toEqual([[], [], 3, 2]);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'home' });
    await remove(a.id);
    expect([await leftOf(a.id), await rows(d.site_id), siteFiles(d.site_id)]).toEqual([{ sites: 0 }, 0, []]);
  });

  dbTest('of an app made empty with a password is behind it from its first file on', async () => {
    const slug = rig.slug();
    const made = await rig.call('POST', '/', { slug, port: 80, access_mode: 'password', access_secret: 'open-sesame' });
    expect([made.status, made.body.has_access_secret]).toEqual([201, true]);
    expect((await deploy(made.body.id, files({ 'index.html': 'for us' }))).status).toBe('live');
    const seen = await rig.visit(slug);
    expect([seen.status, seen.body.includes('for us')]).toEqual([401, false]);
    await remove(made.body.id);
  });

  dbTest('is at its custom domain what it is at its URL: a deploy, a password, a stop and a delete are what the next visit gets', async () => {
    const { proxySandboxRequest, customDomainTlsAllowed } = await import('../sandboxProxy');
    const a = await create(files({ 'index.html': 'one' }));
    await rig.ended(a.d);
    const host = `www-${a.slug}.example.com`, dom = `dom_${a.id}`;
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${dom}, ${a.id}, ${rig.org}, ${host}, 't', 'verified', now())`;
    const at = async () => { const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } })); return { status: r.status, body: await r.text() }; };
    // Asked for all the time, so that what it answered before is always in the cache when it changes.
    let asking = true;
    const visitor = (async () => { while (asking) { await at(); await Bun.sleep(5); } })();
    const after = async (what: Promise<{ status: number }>) => { expect((await what).status).toBeLessThan(300); return at(); };
    try {
      expect(await at()).toEqual({ status: 200, body: 'one' });
      const made = await rig.call('POST', `/${a.id}/deploy`, source(upload(files({ 'index.html': 'two' }))));
      while ((await rig.release(made.body.deployment.id)).status !== 'live') await Bun.sleep(2);
      expect(await at()).toEqual({ status: 200, body: 'two' });
      const shut = await after(rig.call('PATCH', `/${a.id}`, { access_mode: 'password', access_secret: 'open-sesame' }));
      expect([shut.status, shut.body.includes('two')]).toEqual([401, false]);
      expect(await after(rig.call('PATCH', `/${a.id}`, { access_mode: 'public' }))).toEqual({ status: 200, body: 'two' });
      const off = await after(rig.call('POST', `/${a.id}/stop`));
      expect([off.status, off.body.includes('app-stopped'), await customDomainTlsAllowed(host)]).toEqual([503, true, true]);
      expect(await after(rig.call('POST', `/${a.id}/start`))).toEqual({ status: 200, body: 'two' });
      expect((await after(rig.call('DELETE', `/${a.id}/domains/${dom}`))).status).toBe(404);
      expect([await customDomainTlsAllowed(host), await rig.visit(a.slug)]).toEqual([false, { status: 200, body: 'two' }]);
      // Its app deleted, with the domain still on it.
      await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${dom}, ${a.id}, ${rig.org}, ${host}, 't', 'verified', now())`;
      await Bun.sleep(1100); // a miss is kept for a second
      expect((await at()).status).toBe(200);
      expect((await after(rig.call('DELETE', `/${a.id}`))).status).toBe(404);
    } finally { asking = false; await visitor; }
    await rig.settled(a.id);
  });

  dbTest('mounts no volume: the app\'s stay as they are, and one that is gone stops nothing but a release that would mount it', async () => {
    const a = await create(files({ 'index.html': 'one' }));
    await rig.ended(a.d);
    const volumes = { '/data': { volume: 'vol_gone' } };
    await pg`UPDATE apps SET volumes = ${pg.json(volumes)} WHERE id = ${a.id}`;
    expect((await deploy(a.id, files({ 'index.html': 'two' }))).status).toBe('live');
    for (const op of ['restart', 'stop', 'start']) expect([op, (await rig.call('POST', `/${a.id}/${op}`)).status]).toEqual([op, 200]);
    expect((await deploy(a.id, files({ 'index.html': 'three' }))).status).toBe('live');
    const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 2 });
    expect((await rig.ended(back.body.deployment.id)).status).toBe('live');
    expect([(await rig.app(a.id)).volumes, await rig.visit(a.slug)]).toEqual([volumes, { status: 200, body: 'two' }]);
    const image = await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:1' } });
    expect(image.status).toBeGreaterThanOrEqual(400);
    expect((await rig.visit(a.slug)).body).toBe('two');
    // Stopped, its next release waits for the start. An edit is asked what that one will mount: a static one, nothing.
    await rig.call('POST', `/${a.id}/stop`);
    expect((await rig.call('PATCH', `/${a.id}`, source(upload(files({ 'index.html': 'four' }))))).status).toBeLessThan(300);
    expect((await rig.call('PATCH', `/${a.id}`, { source: { kind: 'image', image: 'web:1' } })).status).toBe(404);
    await remove(a.id);
  });

  dbTest('runs no release command, and needs none to have run to be gone back to', async () => {
    const a = await create(files({ 'index.html': 'one' }));
    await rig.ended(a.d);
    // The app has one from when it had a VM.
    await pg`UPDATE apps SET release_cmd = '["migrate"]'::jsonb WHERE id = ${a.id}`;
    const two = await deploy(a.id, files({ 'index.html': 'two' }));
    expect([two.status, two.config.release_cmd, two.release_sent_at]).toEqual(['live', ['migrate'], null]);
    expect(two.steps.map((s: any) => [s.name, s.status])).toEqual([['build', 'done'], ['release', 'skipped'], ['boot', 'skipped'], ['health', 'skipped'], ['switch', 'done']]);
    await deploy(a.id, files({ 'index.html': 'three' }));
    const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 2 });
    const d = await rig.ended(back.body.deployment.id);
    expect([d.status, d.steps.find((s: any) => s.name === 'release').status, await rig.visit(a.slug)]).toEqual(['live', 'skipped', { status: 200, body: 'two' }]);
    expect([await rig.vms(), await rig.templates()]).toEqual([[], []]);
    await remove(a.id);
  });

  dbTest('keeps a release command set through the API without running it; the app\'s next VM release runs it, once', async () => {
    const cmd = ['npm', 'run', 'migrate'], ran = () => rig.ran.filter((r) => r.cmd.join(' ') === cmd.join(' ')).length;
    const how = (d: any) => [d.status, d.steps.find((s: any) => s.name === 'release').status, d.config.release_cmd, d.release_sent_at !== null];
    const made = await rig.call('POST', '/', { slug: rig.slug(), ...source(upload(files({ 'index.html': 'one' }))), release_cmd: cmd });
    expect([made.status, made.body.release_cmd]).toEqual([201, cmd]);
    const id = made.body.id;
    expect([how(await rig.ended(made.body.deployment.id)), ran()]).toEqual([['live', 'skipped', cmd, false], 0]);
    expect([how(await rig.ended(await rig.deploy(id, 'web:static-cmd'))), ran()]).toEqual([['live', 'done', cmd, true], 1]);
    expect([how(await deploy(id, files({ 'index.html': 'two' }))), ran()]).toEqual([['live', 'skipped', cmd, false], 1]);
    // Changed while it is a static site: kept the same way.
    const edit = await rig.call('PATCH', `/${id}`, { release_cmd: null });
    expect([edit.status, edit.body.release_cmd]).toEqual([200, null]);
    if (edit.body.deployment) await rig.ended(edit.body.deployment.id);
    expect(ran()).toBe(1);
    await remove(id);
  });

  dbTest('has no VM to run a command in or to read a log from, and says so', async () => {
    const a = await create(files({ 'index.html': 'x' }));
    await rig.ended(a.d);
    for (const r of [await rig.call('GET', `/${a.id}/logs`), await rig.call('POST', `/${a.id}/exec`, { cmd: ['ls'] })]) {
      expect([r.status, r.body.code, r.body.error]).toEqual([409, 'not_running', expect.stringContaining('a static site has no VM')]);
    }
    await remove(a.id);
  });

  dbTest('a rollback, a stop, a start and a delete are what the next request sees, and a rollback reads and stores nothing', async () => {
    const a = await create(files({ 'index.html': 'one' }));
    const one = await rig.ended(a.d);
    const two = await deploy(a.id, files({ 'index.html': 'two' }));
    let asking = true;
    const visitor = (async () => { while (asking) { await rig.visit(a.slug); await Bun.sleep(5); } })();
    const after = async (path: string, body?: unknown) => {
      const r = await rig.call(path === '' ? 'DELETE' : 'POST', `/${a.id}${path}`, body);
      expect([path, r.status]).toEqual([path, 200]);
      return (await rig.visit(a.slug)).body;
    };
    try {
      expect((await rig.visit(a.slug)).body).toBe('two');
      // Neither release's upload is there any more, and nothing may be written.
      for (const d of [one, two]) objects.delete(d.source.bundle_s3_key);
      mem.puts = [];
      expect(await after('/rollback?wait_for_state=live', { to_release: 1 })).toBe('one');
      const [d] = await pg`SELECT site_id, steps FROM app_deployments WHERE app_id = ${a.id} AND seq = 3` as any[];
      expect([d.site_id, d.steps[0].status, mem.puts]).toEqual([one.site_id, 'skipped', []]);
      expect((await pg`SELECT 1 FROM app_site_files f JOIN app_sites s ON s.id = f.site_id WHERE s.app_id = ${a.id}`).length).toBe(2);
      expect(await after('/stop')).toContain('app-stopped');
      expect(await after('/start')).toBe('one');
      expect(await after('/restart')).toBe('one');
      expect(await after('')).toContain('no-such-app');
    } finally { asking = false; await visitor; }
    await rig.settled(a.id);
  });

  dbTest('a delete that lands late takes no file of a release that is live', async () => {
    const a = await create(files({ 'index.html': 'same content' }));
    await rig.ended(a.d);
    const s = stop();
    mem.during.delete = async (k) => { if (k.startsWith('apps/sites/')) await s.here(); };
    await rig.call('DELETE', `/${a.id}`);
    await s.reached;
    await lapse(a.d);
    await rig.settled(a.id);
    const b = await create(files({ 'index.html': 'same content' }));
    expect((await rig.ended(b.d)).status).toBe('live');
    s.go(); await Bun.sleep(300);
    expect(await rig.visit(b.slug)).toEqual({ status: 200, body: 'same content' });
    await remove(b.id);
  });

  for (const how of ['cancel', 'delete'] as const) dbTest(`a worker that lost its release mid-upload to a ${how} stops, and leaves nothing`, async () => {
    const before = allSiteObjects(), s = stop();
    // The first store never answers by itself: it is broken off once the release is known to be lost.
    let broken = 0;
    mem.during.put = async (_k, signal) => {
      if (!s.first()) { await Bun.sleep(5); return; }
      await new Promise((_, no) => signal!.addEventListener('abort', () => { broken++; no(signal!.reason); }));
    };
    const a = await create(Array.from({ length: 300 }, (_, i) => ({ name: `f${i}.txt`, data: `${how} ${i}` })));
    await s.reached;
    expect((await rig.call(how === 'cancel' ? 'POST' : 'DELETE', how === 'cancel' ? `/${a.id}/deployments/${a.d}/cancel` : `/${a.id}`)).status).toBeLessThan(300);
    await rig.settled(a.id);
    expect([await leftOf(a.id), allSiteObjects(), mem.writing, broken]).toEqual([{ sites: 0 }, before, 0, 1]);
    if (how === 'cancel') await remove(a.id);
  });

  dbTest('a worker that lost its release to another changes nothing of what that one made live', async () => {
    const s = stop();
    worker.__setAppsPauseForTests((p) => (p === 'site:unpacked' ? s.here() : undefined));
    const a = await create(files({ 'index.html': 'stalled' }));
    await s.reached;
    const stalled = (await pg`SELECT id FROM app_sites WHERE app_id = ${a.id}`)[0]!.id;
    objects.set((await rig.release(a.d)).source.bundle_s3_key, tarball(files({ 'index.html': 'took over' })));
    await lapse(a.d);
    const d = await rig.ended(a.d);
    s.go();
    await rig.until('the stalled one\'s site to go', async () => (await rows(stalled)) === 0 && (await leftOf(a.id)).sites === 1);
    expect([(await rig.release(a.d)).site_id, siteFiles(stalled), siteFiles(d.site_id).length]).toEqual([d.site_id, [], 1]);
    expect((await rig.visit(a.slug)).body).toBe('took over');
    await remove(a.id);
  });

  dbTest('with no storage configured, what is to be deleted waits for it', async () => {
    const a = await create(files({ 'index.html': 'kept until it can go' }));
    const d = await rig.ended(a.d);
    __setSiteStorageForTests(null);
    await rig.call('DELETE', `/${a.id}`);
    await rig.until('a failed try', async () => (await rig.release(a.d)).attempts > 0);
    expect([await rows(d.site_id), (await rig.release(a.d)).run_at !== null]).toEqual([1, true]);
    __setSiteStorageForTests(mem);
    await lapse(a.d);
    await rig.settled(a.id);
    expect([await rows(d.site_id), siteFiles(d.site_id)]).toEqual([0, []]);
  });

  dbTest('is whole after one reload: a deploy and a rollback change the page, its style and its script together', async () => {
    const one = { 'index.html': 'page one', 'style.css': 'style one', 'app.js': 'script one', 'same.svg': '<svg/>' };
    const two = { 'index.html': 'page two', 'style.css': 'style two', 'app.js': 'script two', 'same.svg': '<svg/>' };
    const a = await create(files(one));
    await rig.ended(a.d);
    /** A browser: what it keeps it shows without asking while that is fresh, and else asks whether it changed. */
    const kept = new Map<string, { fresh: boolean; etag: string; body: string }>();
    let unchanged = 0;
    const reload = async () => Object.fromEntries(await Promise.all(Object.keys(one).map(async (name) => {
      const path = name === 'index.html' ? '/' : `/${name}`, had = kept.get(path);
      if (had?.fresh) return [name, had.body];
      const r = await rig.request(a.slug, path, had && { headers: { 'if-none-match': had.etag } }), body = await r.text();
      if (r.status === 304) { unchanged++; expect(body).toBe(''); return [name, had!.body]; }
      kept.set(path, { fresh: !/max-age=0\b/.test(r.headers.get('cache-control')!), etag: r.headers.get('etag')!, body });
      return [name, body];
    })));
    expect(await reload()).toEqual(one);
    // Nothing new: four answers with no body, for which storage is not read.
    mem.gets = [];
    expect([await reload(), unchanged, mem.gets]).toEqual([one, 4, []]);
    await deploy(a.id, files(two));
    expect(await reload()).toEqual(two);
    await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
    expect([await reload(), unchanged]).toEqual([one, 6]); // the picture is the same file in both
    await remove(a.id);
  });

  dbTest('the newest releases keep their sites, and a site stays while any of them needs it', async () => {
    worker.TUNING.keepReleases = 2;
    const a = await create(files({ 'index.html': 'r1' }));
    const r1 = await rig.ended(a.d);
    const r2 = await deploy(a.id, files({ 'index.html': 'r2' }));
    await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id); // r3, on r1's site
    await rig.settled(a.id);
    // r1 is out of the two kept, but r3 serves its site.
    expect([(await rig.release(r1.id)).template_deleted_at !== null, await rows(r1.site_id), await rows(r2.site_id)]).toEqual([true, 1, 1]);
    await deploy(a.id, files({ 'index.html': 'r4' }));
    await deploy(a.id, files({ 'index.html': 'r5' }));
    await rig.settled(a.id);
    expect([await rows(r1.site_id), siteFiles(r1.site_id), await rows(r2.site_id), await leftOf(a.id)]).toEqual([0, [], 0, { sites: 2 }]);
    const no = await rig.call('POST', `/${a.id}/rollback`, { to_release: 2 });
    expect([no.status, no.body.error]).toEqual([409, 'release 2 cannot be restored: its files are no longer kept']);
    await remove(a.id);
  });

  dbTest('of an app that had a VM counts among its releases: the VM\'s template goes when it falls out of those kept', async () => {
    worker.TUNING.keepReleases = 2;
    const a = await rig.create('web:1', 'v1');
    const vm = await rig.ended(a.d);
    expect(vm.status).toBe('live');
    const templates = async () => (await rig.templates()).map((t: any) => t.id);
    await deploy(a.id, files({ 'index.html': 's2' }));
    await rig.settled(a.id);
    expect(await templates()).toEqual([vm.template_id]);
    // Rolled back to, it serves again; then two static ones after it.
    expect((await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id)).template_id).toBe(vm.template_id);
    for (const v of ['s4', 's5']) await deploy(a.id, files({ 'index.html': v }));
    await rig.settled(a.id);
    expect(await templates()).toEqual([]);
    const no = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
    expect(no.status).toBe(409);
    await remove(a.id);
  });

  dbTest('an old release that can still be rolled back to keeps its row; one that gave its site back does not', async () => {
    worker.TUNING.keepReleases = 2;
    const a = await create(files({ 'index.html': 'old one' }));
    const first = await rig.ended(a.d);
    const ids = [first.id];
    for (const v of ['old two', 'old three']) ids.push((await deploy(a.id, files({ 'index.html': v }))).id);
    await rig.settled(a.id);
    await pg`UPDATE app_deployments SET created_at = now() - interval '100 days', started_at = now() - interval '100 days', finished_at = now() - interval '100 days' WHERE app_id = ${a.id}`;
    for (let i = 0; i < 2; i++) await worker.pruneOldDeployments(1e6);
    // Kept: the live one and the one a rollback goes to. The first gave its site back: nothing needs its row.
    expect((await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id} ORDER BY seq`).map((r) => r.id)).toEqual(ids.slice(1));
    expect(await rows(first.site_id)).toBe(0);
    const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 2 })).body.deployment.id);
    expect([back.status, (await rig.visit(a.slug)).body]).toEqual(['live', 'old two']);
    await remove(a.id);
  });

  dbTest('unpacking one holds up no other deploy, not even a rollback to a static release', async () => {
    const other = await create(files({ 'index.html': 'v1' }));
    await rig.ended(other.d);
    await deploy(other.id, files({ 'index.html': 'v2' }));
    await rig.settled(other.id);
    const s = stop();
    mem.during.put = () => s.here();
    const slow = await create(files({ 'index.html': 'slow' }));
    await s.reached;
    // The same organization's next upload waits for it; everything else goes on.
    const next = await create(files({ 'index.html': 'next in line' }));
    const vm = await rig.create('nginx:1.27', 'vm');
    expect((await rig.ended(vm.d)).status).toBe('live');
    expect((await rig.call('POST', `/${other.id}/rollback?wait_for_state=live`, { to_release: 1 })).status).toBe(200);
    expect([(await rig.release(slow.d)).status, (await rig.release(next.d)).status, (await leftOf(next.id)).sites]).toEqual(['building', 'building', 0]);
    s.go();
    for (const x of [slow, next]) expect((await rig.ended(x.d)).status).toBe('live');
    for (const x of [other, slow, next, vm]) await remove(x.id);
  });

  dbTest('never sleeps: a sleep policy on one is kept, and does nothing until the app has a VM', async () => {
    const a = await create(files({ 'index.html': 'awake' }));
    await rig.ended(a.d);
    expect((await rig.call('PATCH', `/${a.id}`, { sleep_after_minutes: 1 })).body).toMatchObject({ sleep_after_minutes: 1, state: 'running', health: 'healthy' });
    const { monitorPass } = await import('./monitor');
    await monitorPass(new Date(Date.now() + 3600_000));
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'awake' });
    await remove(a.id);
  });

  dbTest('has no VM however many its app wants, and whoever looks after it makes none', async () => {
    const { monitorPass } = await import('./monitor');
    const { makeDue } = await import('./deploys');
    const a = await create(files({ 'index.html': 'home' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
    const none = async () => {
      for (let i = 0; i < 3; i++) { await monitorPass(); await makeDue(a.d); await Bun.sleep(150); }
      expect([await rig.vms(), (await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id}`).length, (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).length]).toEqual([[], 0, 1]);
    };
    await none();
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    expect((await rig.call('POST', `/${a.id}/restart`)).body).toMatchObject({ state: 'running', sandbox: null });
    expect((await rig.call('POST', `/${a.id}/stop`)).body).toMatchObject({ state: 'stopped', sandbox: null });
    expect((await rig.visit(a.slug)).status).toBe(503);
    expect((await rig.call('POST', `/${a.id}/start`)).body).toMatchObject({ state: 'running', sandbox: null });
    await none();
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'home' });
    await remove(a.id);
  });

  for (const by of ['this control plane', 'one from before app_vms'] as const) dbTest(`an app on three VMs made static by ${by}: they go, no visitor is lost, and it can go back`, async () => {
    const { monitorPass } = await import('./monitor');
    const a = await rig.create('web:1', 'v1');
    await rig.ended(a.d);
    await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
    const serve = () => pg`SELECT sandbox_id FROM app_vms WHERE app_id = ${a.id} AND state = 'serving' ORDER BY id`;
    await monitorPass();
    await rig.until('three VMs', async () => (await serve()).length === 3);
    const old = await serve();
    const got: { status: number; body: string }[] = [];
    let asking = true;
    const visitor = (async () => { while (asking) { got.push(await rig.visit(a.slug)); await Bun.sleep(5); } })();
    const d = await deploy(a.id, files({ 'index.html': 'home' }));
    expect(d.status).toBe('live');
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'home' });
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    // The other one knows nothing of the rows: they still say its three VMs serve.
    if (by !== 'this control plane') await pg`UPDATE app_vms SET state = 'serving', drain_until = NULL WHERE app_id = ${a.id}`;
    await Bun.sleep(1050);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: 'home' });
    await monitorPass();
    await pg`UPDATE app_vms SET drain_until = now() WHERE app_id = ${a.id} AND state = 'draining'`;
    await rig.until('its VMs to go', async () => { worker.kickApps(); await monitorPass(); return !(await rig.vms()).length && !(await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id}`).length; });
    asking = false; await visitor;
    expect(got.filter((r) => r.status !== 200)).toEqual([]);
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });

    const back = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id);
    expect(back.status).toBe('live');
    const now = await serve();
    expect([now.length, now.filter((v) => old.some((o) => o.sandbox_id === v.sandbox_id)).length]).toEqual([3, 0]);
    expect((await rig.visit(a.slug)).body).toContain('sandbox ');
    await remove(a.id);
    expect(await rig.vms()).toEqual([]);
  });

  dbTest('stopped as its URL is about to move, it stays with what it had', async () => {
    const a = await create(files({ 'index.html': 'before' }));
    const first = await rig.ended(a.d);
    const s = stop();
    worker.__setAppsPauseForTests((p) => (p === 'switch:begun' ? s.here() : undefined));
    const { body } = await rig.call('POST', `/${a.id}/deploy`, source(upload(files({ 'index.html': 'after' }))));
    await s.reached;
    expect((await rig.call('POST', `/${a.id}/stop`)).body.state).toBeDefined();
    s.go();
    const d = await rig.ended(body.deployment.id);
    expect([d.status, d.error.message]).toEqual(['cancelled', 'the app was stopped']);
    await rig.settled(a.id);
    expect([await rows(d.site_id), (await rig.app(a.id)).current_deployment_id]).toEqual([0, first.id]);
    expect((await rig.call('POST', `/${a.id}/start`)).body.state).toBeDefined();
    await rig.until('it to serve', async () => (await rig.visit(a.slug)).status === 200);
    await remove(a.id);
  });

  dbTest('a rollback and the give-back of its site take turns: first, it keeps the site; second, it is refused', async () => {
    worker.TUNING.keepReleases = 1;
    for (const [point, wins] of [['site:giving-back', true], ['site:decided', false]] as const) {
      const a = await create(files({ 'index.html': 'wanted back' }));
      const r1 = await rig.ended(a.d);
      const s = stop();
      worker.__setAppsPauseForTests((p, d) => (p === point && d.id === r1.id ? s.here() : undefined));
      const r2 = await deploy(a.id, files({ 'index.html': 'next' }));
      expect(r2.status).toBe('live');
      // The worker has r1 in hand: about to decide (wins), or decided, with that not committed yet.
      await s.reached;
      const asked = rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
      if (wins) expect((await asked).status).toBe(202);
      else expect(await Promise.race([asked, Bun.sleep(200).then(() => 'waits')])).toBe('waits');
      s.go();
      const back = await asked;
      if (wins) expect((await rig.ended(back.body.deployment.id)).site_id).toBe(r1.site_id);
      else expect([back.status, back.body.code]).toEqual([409, 'no_rollback_target']);
      worker.__setAppsPauseForTests(null);
      await rig.settled(a.id);
      expect([point, await rig.visit(a.slug), siteFiles(r1.site_id).length]).toEqual([point, { status: 200, body: wins ? 'wanted back' : 'next' }, wins ? 1 : 0]);
      await remove(a.id);
    }
  });

  dbTest('what is to be given back waits behind deploys, but not for ever', async () => {
    worker.TUNING.keepReleases = 1;
    const a = await create(files({ 'index.html': 'one' })), b = await create(files({ 'index.html': 'b' }));
    const r1 = await rig.ended(a.d);
    await rig.ended(b.d);
    await deploy(a.id, files({ 'index.html': 'two' }));
    const was = worker.TUNING.sitesPerProcess;
    try {
      for (const [due, first] of [['9 minutes', 'deploy'], ['11 minutes', 'give back']] as const) {
        await rig.settled(a.id);
        await rig.settled(b.id);
        // Nobody does site work for a while: r1 has something to give back since `due`, and b wants to go live.
        worker.TUNING.sitesPerProcess = 0;
        await pg`UPDATE app_deployments SET template_deleted_at = NULL, run_at = now() - ${due}::interval WHERE id = ${r1.id}`;
        const q = await rig.call('POST', `/${b.id}/deploy`, source(upload(files({ 'index.html': due }))));
        await rig.until('b to wait for it', async () => { const d = await rig.release(q.body.deployment.id); return d.status === 'building' && d.lease_owner === null; });
        const order: string[] = [];
        worker.__setAppsPauseForTests((p, d) => { if (p === 'site:giving-back' && d.id === r1.id) order.push('give back'); if (p === 'site:unpacked') order.push('deploy'); });
        worker.TUNING.sitesPerProcess = 1;
        worker.__asAnotherProcessForTests();
        expect((await rig.ended(q.body.deployment.id)).status).toBe('live');
        await rig.until('both', async () => order.length >= 2);
        expect([due, order[0]]).toEqual([due, first]);
      }
    } finally { worker.TUNING.sitesPerProcess = was; worker.__setAppsPauseForTests(null); }
    await remove(a.id); await remove(b.id);
  });

  dbTest('a process that dies as a release goes live leaves nothing that is not found later', async () => {
    worker.TUNING.keepReleases = 1;
    const a = await create(files({ 'index.html': 'one' }));
    const r1 = await rig.ended(a.d);
    await rig.settled(a.id);
    // The switch as such a process leaves it: the new release is live, the old one is out of the range, and nothing is due.
    worker.TUNING.keepReleases = 10;
    expect((await deploy(a.id, files({ 'index.html': 'two' }))).status).toBe('live');
    await rig.settled(a.id);
    worker.TUNING.keepReleases = 1;
    expect([(await rig.release(r1.id)).run_at, await rows(r1.site_id)]).toEqual([null, 1]);
    await rig.until('it to be found', async () => { await worker.pruneOldDeployments(); worker.__asAnotherProcessForTests(); return await rows(r1.site_id) === 0; });
    expect([siteFiles(r1.site_id), await rig.visit(a.slug)]).toEqual([[], { status: 200, body: 'two' }]);
    await remove(a.id);
  });
});

describe('an upload', () => {
  const HOUR = 3600_000;
  dbTest('is deleted after a day unless a deploy has yet to read it, and none is accepted that would not find it', async () => {
    const aged = (h: number) => upload(files({ 'index.html': `${h} hours old` }), h * HOUR);
    const never = aged(25), late = aged(23.5), fresh = aged(20);
    // A deploy accepted in time that is still in the queue when its upload is old enough to go.
    const s = stop();
    worker.__setAppsPauseForTests((p) => (p === 'site:unpacked' ? s.here() : undefined));
    const a = await create(fresh);
    await s.reached;
    const old = aged(26);
    await pg`UPDATE app_deployments SET source = jsonb_set(source, '{bundle_s3_key}', to_jsonb(${old}::text)) WHERE id = ${a.d}`;
    await sweepUploads();
    expect([never, late, fresh, old].map((k) => objects.has(k))).toEqual([false, true, true, true]);
    s.go(); await rig.ended(a.d);
    await sweepUploads();
    expect(objects.has(old)).toBe(false);
    for (const [method, path, key] of [['POST', '/', late], ['POST', `/${a.id}/deploy`, late], ['PATCH', `/${a.id}`, late]]) {
      const r = await rig.call(method!, path!, { ...(path === '/' ? { slug: rig.slug() } : {}), ...source(key!) });
      expect([path, r.status, r.body.code]).toEqual([path!, 409, 'upload_expired']);
    }
    await remove(a.id);
  });

  dbTest('is not needed again by an app that was deployed from it', async () => {
    const key = upload(files({ 'index.html': 'home', 'page.html': 'page' }), 20 * HOUR);
    const a = await create(key);
    const first = await rig.ended(a.d);
    await sweepUploads(Date.now() + 5 * HOUR);
    expect(objects.has(key)).toBe(false);
    const again = await deploy(a.id);
    const spa = await rig.ended((await rig.call('PATCH', `/${a.id}`, source(key, true))).body.deployment.id);
    expect([again.site_id, again.status, spa.site_id, spa.source.spa]).toEqual([first.site_id, 'live', first.site_id, true]);
    await remove(a.id);
  });

  dbTest('that is refused fails its release, and leaves nothing', async () => {
    const before = allSiteObjects();
    const a = await create([...files({ 'index.html': 'x' }), { name: '../etc/passwd', data: 'root' }]);
    const d = await rig.ended(a.d);
    expect([d.status, d.error]).toEqual(['failed', expect.objectContaining({ code: 'build_failed', step: 'build', message: expect.stringContaining('".." is not allowed') })]);
    expect([await leftOf(a.id), allSiteObjects()]).toEqual([{ sites: 0 }, before]);
    await rig.until('the app to say so', async () => (await rig.app(a.id)).state === 'failed'); // written just after
    // Known to be bad: the next deploy of it is told why without reading any of it.
    const key = d.source.bundle_s3_key;
    mem.puts = [];
    const again = await deploy(a.id, key);
    expect([again.status, again.error.message, mem.puts]).toEqual(['failed', d.error.message, []]);
    // A key is for one upload: what is put there later is neither read nor deleted. Mended, it has a key of its own.
    const mended = tarball(files({ 'index.html': 'mended' }));
    objects.set(key, mended);
    const late = await deploy(a.id, key);
    expect([late.status, late.error.message, objects.get(key)]).toEqual(['failed', d.error.message, mended]);
    expect((await deploy(a.id, files({ 'index.html': 'mended' }))).status).toBe('live');
    // Both go after a day; not while a deploy of the upload is under way, and one that cannot be deleted keeps no other.
    const refusal = key.replace('.tar.gz', '.refused'), other = upload(files({ 'index.html': 'x' })), day = Date.now() + 25 * HOUR;
    const there = () => [key, refusal, other].map((k) => objects.has(k)), was = worker.TUNING.sitesPerProcess;
    worker.TUNING.sitesPerProcess = 0;
    const pending = await rig.call('POST', `/${a.id}/deploy`, source(key));
    await sweepUploads(day);
    expect(there()).toEqual([true, true, false]);
    worker.TUNING.sitesPerProcess = was;
    worker.__asAnotherProcessForTests();
    expect((await rig.ended(pending.body.deployment.id)).error.message).toBe(d.error.message);
    // While the upload cannot be deleted, why it was refused stays: without it, what is there now could be deployed.
    mem.during.delete = async (k) => { if (k === key) throw new Error('refused'); };
    await sweepUploads(day);
    expect(there()).toEqual([true, true, false]);
    expect((await deploy(a.id)).error.message).toBe(d.error.message);
    const last = upload(files({ 'index.html': 'x' }));
    mem.during.delete = async (k) => { if (k === refusal) throw new Error('refused'); };
    await sweepUploads(day);
    expect([...there(), objects.has(last)]).toEqual([false, true, false, false]);
    mem.during = {};
    await sweepUploads(day);
    expect(there()).toEqual([false, false, false]);
    // One that is not there was not refused: it may be on its way.
    const missing = await deploy(a.id, uploadKey(rig.org));
    expect([missing.status, missing.error.message]).toEqual(['failed', expect.stringContaining('not there any more')]);
    await remove(a.id);
  });

  dbTest('is one organization\'s; only a static source needs no port', async () => {
    const foreign = uploadKey('org_someone_else');
    const r = await rig.call('POST', '/', { slug: rig.slug(), ...source(foreign) });
    expect([r.status, r.body.error]).toEqual([400, 'static bundle key does not belong to this organization']);
    expect((await rig.call('POST', '/', { slug: rig.slug(), ...source('build-contexts/x.tar.gz') })).status).toBe(400);
    expect((await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'image', image: 'nginx:1.27' } })).status).toBe(400);
  });

  dbTest('goes where the presign says: under this organization, and this environment\'s prefix', async () => {
    for (const k of ['PT_S3_BUCKET', 'PT_S3_ENDPOINT']) expect([k, process.env[k]]).toEqual([k, undefined]);
    expect((await rig.call('POST', '/static/presign')).status).toBe(503);
    const env = { PT_S3_BUCKET: 'b', PT_S3_ENDPOINT: 'http://127.0.0.1:9', PT_S3_ACCESS_KEY: 'a', PT_S3_SECRET_KEY: 's', PT_S3_PREFIX: 'dev' };
    Object.assign(process.env, env);
    try {
      const { status, body } = await rig.call('POST', '/static/presign', { size_bytes: 1234 });
      expect(new URL(body.upload_url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host');
      expect(new URL((await rig.call('POST', '/static/presign')).body.upload_url).searchParams.get('X-Amz-SignedHeaders')).toBe('host');
      const large = await rig.call('POST', '/static/presign', { size_bytes: 250 * 1024 ** 2 + 1 });
      expect([large.status, large.body.code]).toEqual([413, 'upload_too_large']);
      expect([status, body.key]).toEqual([200, expect.stringMatching(new RegExp(`^static-bundles/${rig.org}/[0-9A-Z]{26}\\.tar\\.gz$`))]);
      expect(new URL(body.upload_url).pathname).toBe(`/b/dev/${await siteHome()}${body.key}`);
    } finally { for (const k of Object.keys(env)) delete process.env[k]; }
  });
});

describe('unpacking', () => {
  const unpack = (key: string, held = async () => true) => unpackSite({ orgId: rig.org, appId: 'app_unpack', key }, held);
  dbTest('several at once hold no more of their files than the process allows, and give it all back', async () => {
    const block = Buffer.alloc(20 * 1024 * 1024, 'x');
    // Four deploys, twelve files of 20 MiB: 240 MiB, on a store that takes a while.
    const keys = Array.from({ length: 4 }, (_, n) => upload(files(Object.fromEntries([0, 1, 2].map((i) => [`${i}.bin`, Buffer.concat([Buffer.from(`${n}${i}`), block])])))));
    let least = UNPACK_BUDGET_BYTES, most = 0;
    mem.during.put = async () => { least = Math.min(least, __freeUnpackBudget()); most = Math.max(most, mem.writing); await Bun.sleep(60); };
    const sites = await Promise.all(keys.map((k) => unpack(k)));
    expect([least >= 0, least < 10 * 1024 * 1024, most, mem.puts.length, __freeUnpackBudget()]).toEqual([true, true, 3, 12, UNPACK_BUDGET_BYTES]);
    for (const s of sites) for (const k of siteFiles(s)) objects.delete(k);
    await pg`DELETE FROM app_sites WHERE app_id = 'app_unpack'`;
  });

  dbTest('that fails has nothing still running, holds nothing and leaves nothing', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `f${i}.txt`, data: `fails ${i}` }));
    const bad = createHash('sha256').update('fails 3').digest('hex');
    for (const [why, entries, put] of [
      ['".." is not allowed', [...many, { name: '../up', data: 'x' }], async () => { await Bun.sleep(30); }],
      ['refused by the store', many, async (k: string) => { if (k.endsWith(bad)) throw new Error('refused by the store'); await Bun.sleep(30); }],
      ['cut short', null, async () => { await Bun.sleep(30); }],
    ] as const) {
      mem.during.put = put; mem.puts = [];
      const key = upload(entries ? [...entries] : many);
      if (!entries) objects.set(key, objects.get(key)!.subarray(0, -9));
      const before = allSiteObjects();
      await expect(unpack(key)).rejects.toThrow(why);
      expect([why, mem.writing, allSiteObjects(), __freeUnpackBudget(), (await leftOf('app_unpack')).sites, mem.puts.length > 0]).toEqual([why, 0, before, UNPACK_BUDGET_BYTES, 0, true]);
    }
  });

  dbTest('that takes too long is given up, and broken off', async () => {
    const was = UNPACK.maxMs;
    UNPACK.maxMs = 300;
    try {
      mem.during.put = (_k, signal) => new Promise((_, no) => signal!.addEventListener('abort', () => no(signal!.reason)));
      const a = await create(files({ 'a.txt': 'a', 'b.txt': 'b' }));
      const d = await rig.ended(a.d);
      expect([d.status, d.error.message]).toEqual(['failed', expect.stringContaining('did not finish in')]);
      expect([await leftOf(a.id), mem.writing, __freeUnpackBudget(), objects.has(d.source.bundle_s3_key)]).toEqual([{ sites: 0 }, 0, UNPACK_BUDGET_BYTES, true]);
      await remove(a.id);
    } finally { UNPACK.maxMs = was; }
  });

  dbTest('has no more time than that for any of it, whatever does not answer: storage, the database, or clearing away', async () => {
    const { db } = await import('../db/client');
    const was = { ...UNPACK }, real = db.execute.bind(db), never = () => new Promise<never>(() => {});
    /** How long the database takes to say that a statement with this in it is done. */
    let slow: { what: string; ms: number } | null = null, statements = 0;
    (db as any).execute = async (q: any) => {
      const r = await real(q);
      if (slow && JSON.stringify(q.queryChunks ?? '').includes(slow.what)) { statements++; await Bun.sleep(slow.ms); }
      return r;
    };
    Object.assign(UNPACK, { maxMs: 400, cleanMs: 300 });
    const apps: string[] = [];
    try {
      const many = files(Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`${i}.txt`, 'same'])));
      /** A deploy of `what` ends as too long, and that soon. */
      const tooLong = async (what: string, body: Entry[], within: number) => {
        const a = await create(body), at = performance.now(), d = await rig.ended(a.d);
        expect([what, d.status, d.error?.message]).toEqual([what, 'failed', expect.stringContaining('did not finish in')]);
        const took = performance.now() - at;
        expect([what, took < within ? 'in time' : took]).toEqual([what, 'in time']);
        apps.push(a.id);
        return a.id;
      };
      const small = files({ 'a.txt': 'a' });
      // The very first question, why it was refused; the upload; and its row.
      mem.during.read = never;
      await tooLong('refusal', small, 1500);
      mem.during = { get: never };
      await tooLong('upload', small, 1500);
      mem.during = {};
      slow = { what: 'INSERT INTO app_sites', ms: 5000 };
      await tooLong('row', small, 1500);
      // The files are stored, and time is up while their rows are written: with the last of the two batches, or with the first.
      for (const [ms, written] of [[250, 2], [5000, 1]] as const) {
        slow = { what: 'INSERT INTO app_site_files', ms };
        statements = 0;
        await tooLong('files', many, 1500);
        expect([ms, statements]).toEqual([ms, written]);
      }
      slow = { what: 'INSERT INTO app_site_files', ms: 0 };
      statements = 0;
      // The last question, whether the release is still its own, is answered too late: no row of a file is written then.
      const at = performance.now(), looks = UNPACK.lookMs;
      UNPACK.lookMs = 60_000;
      await expect(unpackSite({ orgId: rig.org, appId: apps[0]!, key: upload(small) }, async () => { await Bun.sleep(900); return true; })).rejects.toThrow('did not finish in');
      expect(performance.now() - at).toBeLessThan(800);
      UNPACK.lookMs = looks;
      await Bun.sleep(700);
      expect(statements).toBe(0);
      slow = null;
      for (const id of apps) expect(await leftOf(id)).toEqual({ sites: 0 });
      // Clearing away does not end either: listing, deleting, or the row. It is given up in its turn, and the sweep does the rest.
      const hangs = (_k: string, signal?: AbortSignal) => new Promise<void>((_, no) => signal!.addEventListener('abort', () => no(signal!.reason)));
      for (const [what, stuck] of [['listing', { list: never }], ['deleting', { delete: never }], ['the row', {}]] as const) {
        let stored = 0;
        mem.during = { put: (k, signal) => (stored++ < 40 ? Promise.resolve() : hangs(k, signal)), ...stuck };
        if (what === 'the row') slow = { what: 'DELETE FROM app_sites', ms: 5000 };
        const id = await tooLong(what, files(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`${i}.txt`, `${i}`]))), 1800);
        mem.during = {}; slow = null;
        const [site] = await pg`SELECT id FROM app_sites WHERE app_id = ${id}`;
        if (what !== 'the row') expect([what, siteFiles(site!.id).length]).toEqual([what, 40]);
        await sweepSites(Date.now() + ABANDONED_MS + 60_000);
        expect([what, await leftOf(id), site ? siteFiles(site.id) : []]).toEqual([what, { sites: 0 }, []]);
      }
      for (const id of apps) await remove(id);
    } finally { Object.assign(UNPACK, was); (db as any).execute = real; }
  });

  dbTest('whose clean-up fails too is left to the sweep', async () => {
    const { sweepSites } = await import('./siteStore');
    mem.during.delete = async () => { throw new Error('storage is away'); };
    await expect(unpack(upload(files({ 'a.txt': 'left over' })), async () => false)).rejects.toThrow(ReleaseLost);
    const [s] = await pg`SELECT id FROM app_sites WHERE app_id = 'app_unpack'`;
    expect(siteFiles(s!.id)).toHaveLength(1);
    mem.during = {};
    await sweepSites();
    expect(siteFiles(s!.id)).toHaveLength(1); // it could still be a release's
    await pg`UPDATE app_sites SET created_at = now() - interval '25 hours' WHERE id = ${s!.id}`;
    await sweepSites();
    expect([siteFiles(s!.id), await leftOf('app_unpack')]).toEqual([[], { sites: 0 }]);
    expect(ABANDONED_MS).toBe(24 * HOUR_MS);
  });
});
const HOUR_MS = 3600_000;
