// Static sites over the real routes, queue and proxy and a real Postgres, with
// object storage held in memory (apps/testRig.ts says what else stands in).
// Run: bun test src/apps/staticSites.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import {
  MAX_STATIC_FILES, MAX_STATIC_FILE_BYTES, StaticBundleError, __blobCacheForTests, __setStaticStorageForTests, acceptsGzip,
  cacheControlOf, dropSiteFiles, readSiteBundle, requestSitePath, sanitizeSitePath, siteBlobKey, staticBundleKey, unpackSite,
} from './staticSites';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING;

/** Object storage, in memory. */
const objects = new Map<string, Buffer>();
let puts = 0;
/** Writes that have begun and not ended. */
let writing = 0;
/** What a test makes happen inside a call. */
let during: { has?: (key: string) => Promise<void>; put?: (key: string) => Promise<void>; delete?: (key: string) => Promise<void> } = {};
__setStaticStorageForTests({
  async get(key) { const b = objects.get(key); return b ? new Blob([b]).stream() : null; },
  async has(key) { const there = objects.has(key); await during.has?.(key); return there; },
  async put(key, bytes) {
    puts++; writing++;
    try { await during.put?.(key); objects.set(key, Buffer.from(bytes)); } finally { writing--; }
  },
  async delete(key) { await during.delete?.(key); objects.delete(key); },
});
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
/** Whether this org's store holds a file with these bytes. */
const stored = (s: string) => objects.has(siteBlobKey(rig.org, sha(s)));

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(async () => {
  during = {};
  if (!TUNING) return;
  TUNING.keepReleases = 10;
  (await import('./worker')).__setAppsPauseForTests(null);
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); __setStaticStorageForTests(null); });

// ── a tar writer, so a test can make any entry a real tool would refuse to ──

type Entry = { name: string; data?: string | Buffer; type?: string; size?: number; link?: string };
function header(e: Entry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write(e.type ?? '0', 156);
  if (e.link) h.write(e.link, 157);
  h.write('ustar\0', 257); h.write('00', 263);
  h.fill(32, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
const tarball = (entries: Entry[]): Buffer => gzipSync(Buffer.concat([records(entries), Buffer.alloc(1024)]));
/** The entries alone, without the two zero blocks that end an archive. */
function records(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = typeof e.data === 'string' ? Buffer.from(e.data) : e.data ?? Buffer.alloc(0);
    parts.push(header(e, e.size ?? data.length));
    if (e.size === undefined) parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat(parts);
}
/** One pax record, its length counting itself. */
function pax(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let n = rest.length + 1;
  while (String(n).length + rest.length !== n) n++;
  return `${n}${rest}`;
}
const files = (f: Record<string, string | Buffer>): Entry[] => Object.entries(f).map(([name, data]) => ({ name, data }));

/** Upload a bundle as the presign would have it, and return its key. */
function upload(entries: Entry[], org = rig.org): string {
  const key = staticBundleKey(org);
  objects.set(key, tarball(entries));
  return key;
}

async function createSite(entries: Entry[], spa?: boolean): Promise<{ id: string; slug: string; d: string }> {
  const slug = rig.slug();
  const r = await rig.call('POST', '/', { slug, source: { kind: 'static', bundle_s3_key: upload(entries), ...(spa ? { spa } : {}) } });
  if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.id, slug, d: r.body.deployment.id };
}

/** A visitor's request to the site, through the control plane's proxy. */
async function visit(slug: string, path: string, init: RequestInit = {}): Promise<Response> {
  const { proxySandboxRequest } = await import('../sandboxProxy');
  const { appHost } = await import('../appDomain');
  const host = appHost(slug);
  return proxySandboxRequest(new Request(`http://${host}${path}`, { ...init, headers: { host, ...(init.headers as Record<string, string> ?? {}) } }));
}
const siteRows = async (d: string) => Number((await pg`SELECT count(*)::int AS n FROM app_site_files WHERE deployment_id = ${d}`)[0]!.n);
const pause = () => Bun.sleep(1100); // the proxy keeps a route for 1 s

const SITE = {
  'index.html': '<h1>home</h1>',
  'sub/index.html': '<h1>sub</h1>',
  'assets/app.1a2b3c4d5e.js': 'console.log(1)',
  'style.css': 'body{color:red}'.repeat(200),
};

describe('a static site', () => {
  dbTest('goes live with no VM and serves its files with the right headers', async () => {
    const big = randomBytes(5 * 1024 * 1024);
    const a = await createSite([{ name: './', type: '5' }, ...files({ ...SITE, 'big.bin': big })]);
    const d = await rig.ended(a.d);
    expect(d.status).toBe('live');
    expect(d.steps.map((s: any) => [s.name, s.status])).toEqual([['build', 'done'], ['boot', 'skipped'], ['health', 'skipped'], ['switch', 'done']]);
    expect(d.sandbox_id).toBeNull();
    expect(d.template_id).toBeNull();
    const app = await rig.app(a.id);
    expect(app).toMatchObject({ current_sandbox_id: null, current_deployment_id: a.d, state: 'running' });
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    expect(await rig.vms()).toEqual([]);
    expect(await rig.templates()).toEqual([]);
    expect(await siteRows(a.d)).toBe(5);

    const home = await visit(a.slug, '/');
    expect(home.status).toBe(200);
    expect(await home.text()).toBe('<h1>home</h1>');
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(home.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(home.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await (await visit(a.slug, '/sub/')).text()).toBe('<h1>sub</h1>');
    const slashless = await visit(a.slug, '/sub?x=1&y=%2F');
    expect(slashless.status).toBe(308);
    expect(slashless.headers.get('location')).toBe('/sub/?x=1&y=%2F');
    expect((await visit(a.slug, '//evil.example/sub')).status).toBe(400);

    const js = await visit(a.slug, '/assets/app.1a2b3c4d5e.js');
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    const etag = js.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    const again = await visit(a.slug, '/assets/app.1a2b3c4d5e.js', { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');

    const css = await visit(a.slug, '/style.css', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(css.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(css.headers.get('content-encoding')).toBe('gzip');
    expect(css.headers.get('vary')).toBe('Accept-Encoding');
    expect(gunzipSync(Buffer.from(await css.arrayBuffer())).toString()).toBe(SITE['style.css']);
    const plainCss = await visit(a.slug, '/style.css', { headers: { 'accept-encoding': 'gzip;q=0, *;q=0' } });
    expect(plainCss.headers.get('content-encoding')).toBeNull();
    expect(plainCss.headers.get('vary')).toBe('Accept-Encoding');
    expect(await plainCss.text()).toBe(SITE['style.css']);
    // The two are different bytes: neither's tag answers for the other.
    const [zipTag, plainTag] = [css.headers.get('etag')!, plainCss.headers.get('etag')!];
    expect([zipTag, plainTag]).toEqual([`"${sha(SITE['style.css'])}-gzip"`, `"${sha(SITE['style.css'])}"`]);
    const ask = async (enc: string, tag: string) => (await visit(a.slug, '/style.css', { headers: { 'accept-encoding': enc, 'if-none-match': tag } })).status;
    expect([await ask('gzip', zipTag), await ask('gzip', plainTag), await ask('identity', plainTag), await ask('identity', zipTag)]).toEqual([304, 200, 304, 200]);
    // HEAD says what GET sends, compressed or not.
    for (const enc of ['gzip', 'identity']) {
      const [g, h] = [await visit(a.slug, '/style.css', { headers: { 'accept-encoding': enc } }), await visit(a.slug, '/style.css', { method: 'HEAD', headers: { 'accept-encoding': enc } })];
      expect(Object.fromEntries(h.headers)).toEqual(Object.fromEntries(g.headers));
      expect(Number(h.headers.get('content-length'))).toBe((await g.arrayBuffer()).byteLength);
      expect(await h.text()).toBe('');
    }

    const head = await visit(a.slug, '/big.bin', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(big.length));
    expect(await head.text()).toBe('');
    const got = await visit(a.slug, '/big.bin');
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(got.body).not.toBeNull();
    expect(Buffer.from(await got.arrayBuffer()).equals(big)).toBe(true);

    const post = await visit(a.slug, '/', { method: 'POST', body: 'x' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    expect((await visit(a.slug, '/missing.js')).status).toBe(404);
    expect((await visit(a.slug, '/users/42')).status).toBe(404);
    expect((await visit(a.slug, '/sub/..%2f..%2fetc/passwd')).status).toBe(400);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    // A deleted app's releases give their files back.
    expect(await siteRows(a.d)).toBe(0);
  });

  dbTest('in SPA mode a path with no file and no extension answers with index.html', async () => {
    const a = await createSite(files({ 'index.html': '<div id=app></div>', 'about/index.html': 'about', '404.html': 'gone' }), true);
    expect((await rig.ended(a.d)).status).toBe('live');
    const deep = await visit(a.slug, '/users/42');
    expect(deep.status).toBe(200);
    expect(await deep.text()).toBe('<div id=app></div>');
    expect(deep.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    const slashed = await visit(a.slug, '/users/42/');
    expect([slashed.status, await slashed.text()]).toEqual([200, '<div id=app></div>']);
    expect((await visit(a.slug, '/about')).headers.get('location')).toBe('/about/');
    expect(await (await visit(a.slug, '/about/')).text()).toBe('about');
    expect((await visit(a.slug, '/missing.js/')).status).toBe(404);
    const missing = await visit(a.slug, '/missing.js');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('gone');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('stores a content once, and rolls back to an earlier release at once, by rows', async () => {
    const before = puts;
    const a = await createSite(files({ 'index.html': 'one', 'logo.svg': '<svg/>' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    expect(puts - before).toBe(2);
    const r2 = await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'static', bundle_s3_key: upload(files({ 'index.html': 'two', 'logo.svg': '<svg/>' })) } });
    expect(r2.status).toBe(202);
    expect((await rig.ended(r2.body.deployment.id)).status).toBe('live');
    // logo.svg is the same bytes: stored once for both releases.
    expect(puts - before).toBe(3);
    await pause();
    expect(await (await visit(a.slug, '/')).text()).toBe('two');

    const one = (await rig.call('GET', `/${a.id}/deployments`)).body.find((x: any) => x.seq === 1);
    expect(one).toMatchObject({ status: 'superseded', can_rollback: true });
    const t0 = Date.now();
    const back = await rig.call('POST', `/${a.id}/rollback?wait_for_state=live`, { to_release: 1 });
    expect(back.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(puts - before).toBe(3);
    await pause();
    expect(await (await visit(a.slug, '/')).text()).toBe('one');
    expect((await rig.app(a.id)).current_sandbox_id).toBeNull();
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a stopped site answers 503 app-stopped, and serves again once started', async () => {
    const a = await createSite(files({ 'index.html': 'up' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    const stop = await rig.call('POST', `/${a.id}/stop`);
    expect(stop.body).toMatchObject({ op: 'stop', state: 'stopped' });
    await pause();
    const down = await visit(a.slug, '/');
    expect(down.status).toBe(503);
    expect(await down.text()).toContain('app-stopped');
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(409);
    expect((await rig.call('POST', `/${a.id}/start`)).body).toMatchObject({ op: 'start', state: 'running' });
    await pause();
    expect(await (await visit(a.slug, '/')).text()).toBe('up');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('keeps the files of the newest releases only; a deleted release row takes its files with it', async () => {
    TUNING.keepReleases = 2;
    const a = await createSite(files({ 'index.html': 'r1' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    const ids = [a.d];
    for (const v of ['r2', 'r3']) {
      const r = await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'static', bundle_s3_key: upload(files({ 'index.html': v })) } });
      ids.push(r.body.deployment.id);
      expect((await rig.ended(r.body.deployment.id)).status).toBe('live');
    }
    await rig.settled(a.id);
    // r3 is live, r2 is kept to roll back to, r1 fell out of the two kept and gave its rows back.
    expect([await siteRows(ids[0]!), await siteRows(ids[1]!), await siteRows(ids[2]!)]).toEqual([0, 1, 1]);
    expect((await rig.release(ids[0]!)).template_deleted_at).not.toBeNull();
    const r1 = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 }));
    expect(r1.status).toBe(409);
    expect(r1.body.error).toContain('files are no longer kept');
    await pg`DELETE FROM app_deployments WHERE id = ${ids[1]!}`;
    expect(await siteRows(ids[1]!)).toBe(0);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a bundle that tries to leave the site fails the release, and stores and serves nothing', async () => {
    const before = puts;
    const a = await createSite([...files({ 'index.html': 'x' }), { name: '../etc/passwd', data: 'root' }]);
    const d = await rig.ended(a.d);
    expect(d.status).toBe('failed');
    expect(d.error).toMatchObject({ code: 'build_failed', step: 'build' });
    expect(d.error.message).toContain('".." is not allowed');
    expect(await siteRows(a.d)).toBe(0);
    expect(puts - before).toBe(0);
    expect((await rig.app(a.id)).state).toBe('failed');
    expect((await visit(a.slug, '/')).status).toBe(404);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  // Stalled before it clears an earlier try's rows it would delete the live files; before it names its own, add to them.
  for (const point of ['site:starting', 'site:claiming']) dbTest(`a worker that lost its release at ${point} changes none of the files of the one that has it`, async () => {
    const { __setAppsPauseForTests, kickApps } = await import('./worker');
    let reached!: () => void, resume!: () => void;
    const atClaim = new Promise<void>((r) => { reached = r; }), go = new Promise<void>((r) => { resume = r; });
    let first = true;
    __setAppsPauseForTests(async (p) => { if (p === point && first) { first = false; reached(); await go; } });
    const a = await createSite(files({ 'old.txt': `only in the one stalled at ${point}` }));
    await atClaim;
    // Its lease lapses while it stalls, and the bundle is uploaded again before another worker takes the release.
    const [{ source }] = await pg`SELECT source FROM app_deployments WHERE id = ${a.d}` as any[];
    objects.set(source.bundle_s3_key, tarball(files({ 'index.html': 'from the worker that took over' })));
    await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${a.d}`;
    kickApps();
    expect((await rig.ended(a.d)).status).toBe('live');
    const rows = () => pg`SELECT path, sha256 FROM app_site_files WHERE deployment_id = ${a.d} ORDER BY path`.then((r) => r.map((x) => ({ ...x })));
    const published = await rows();
    // Anything the stalled worker still did from the bundle would show.
    objects.set(source.bundle_s3_key, tarball(files({ 'late.txt': `late from ${point}` })));
    resume();
    await Bun.sleep(500);
    expect(published).toEqual([{ path: 'index.html', sha256: sha('from the worker that took over') }]);
    expect(await rows()).toEqual(published);
    expect((await rig.release(a.d)).status).toBe('live');
    expect(await (await visit(a.slug, '/')).text()).toBe('from the worker that took over');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a deploy cancelled, or whose app is deleted, while its files are stored leaves no row, file or bundle', async () => {
    const { __setAppsPauseForTests } = await import('./worker');
    for (const how of ['cancel', 'delete'] as const) for (const point of ['site:claiming', 'site:unpacked']) {
      let reached!: () => void, resume!: () => void;
      const there = new Promise<void>((r) => { reached = r; }), go = new Promise<void>((r) => { resume = r; });
      __setAppsPauseForTests(async (p) => { if (p === point) { reached(); await go; } });
      const body = `${how} at ${point}`;
      const a = await createSite(files({ 'index.html': body }));
      await there;
      const key = (await rig.release(a.d)).source.bundle_s3_key;
      expect((await rig.call(how === 'cancel' ? 'POST' : 'DELETE', how === 'cancel' ? `/${a.id}/deployments/${a.d}/cancel` : `/${a.id}`)).status).toBeLessThan(300);
      resume();
      await rig.settled(a.id);
      expect((await rig.release(a.d)).status).toBe('cancelled');
      expect([body, await siteRows(a.d), stored(body), objects.has(key)]).toEqual([body, 0, false, false]);
      __setAppsPauseForTests(null);
      if (how === 'cancel') { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id); }
    }
  });

  dbTest('a release given back deletes its bundle and the files only it had, and one cut short is finished later', async () => {
    TUNING.keepReleases = 1;
    const a = await createSite(files({ 'index.html': 'gc one', 'logo.svg': 'gc shared', 'empty.txt': '' }));
    const r1 = await rig.ended(a.d);
    expect([r1.status, stored('gc one'), stored('gc shared'), objects.has(r1.source.bundle_s3_key)]).toEqual(['live', true, true, true]);
    // The store fails its first deletes: the release stays due, keeps its rows, and is retried.
    let refusals = 2;
    during.delete = async () => { if (refusals-- > 0) throw new Error('the store is down'); };
    const r = await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'static', bundle_s3_key: upload(files({ 'index.html': 'gc two', 'logo.svg': 'gc shared' })) } });
    const r2 = await rig.ended(r.body.deployment.id);
    await rig.settled(a.id, 40_000);
    expect(refusals).toBeLessThan(0);
    expect(await siteRows(a.d)).toBe(0);
    expect([stored('gc one'), stored('gc shared'), stored('gc two')]).toEqual([false, true, true]);
    expect([objects.has(r1.source.bundle_s3_key), objects.has(r2.source.bundle_s3_key)]).toEqual([false, true]);
    // A bundle that failed goes at once.
    const bad = await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'static', bundle_s3_key: upload([{ name: 'l', type: '2', link: 'x' }]) } });
    const failed = await rig.ended(bad.body.deployment.id);
    await rig.settled(a.id);
    expect([failed.status, objects.has(failed.source.bundle_s3_key)]).toEqual(['failed', false]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    expect([stored('gc shared'), stored('gc two'), objects.has(r2.source.bundle_s3_key)]).toEqual([false, false, false]);
  });

  dbTest('a bundle two apps deploy stays until the second gives it back', async () => {
    const key = upload(files({ 'index.html': 'two apps, one bundle' }));
    const make = async () => (await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'static', bundle_s3_key: key } })).body;
    const [a, b] = [await make(), await make()];
    for (const x of [a, b]) expect((await rig.ended(x.deployment.id)).status).toBe('live');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    expect([objects.has(key), stored('two apps, one bundle')]).toEqual([true, true]);
    await rig.call('DELETE', `/${b.id}`); await rig.settled(b.id);
    expect([objects.has(key), stored('two apps, one bundle')]).toEqual([false, false]);
  });

  dbTest('a file a deploy finds already stored is not deleted under it by the release that stored it', async () => {
    const a = await createSite(files({ 'index.html': 'contested' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    // The first release is given back at the worst moment: the second was just told the file is there.
    const key = siteBlobKey(rig.org, sha('contested'));
    let dropped = false;
    during.has = async (k) => { if (k === key && !dropped) { dropped = true; await dropSiteFiles(rig.org, a.d, async () => {}); } };
    const b = await createSite(files({ 'index.html': 'contested' }));
    expect((await rig.ended(b.d)).status).toBe('live');
    expect([dropped, await siteRows(a.d), objects.has(key)]).toEqual([true, 0, true]);
    for (const x of [a, b]) { await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id); }
    expect(objects.has(key)).toBe(false);
  });

  dbTest('the sites of an archived organization stop answering', async () => {
    const a = await createSite(files({ 'index.html': 'archived soon' }));
    expect((await rig.ended(a.d)).status).toBe('live');
    expect((await visit(a.slug, '/')).status).toBe(200);
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${rig.org}, 'gone', now(), 'test')`;
    try {
      await pause();
      const r = await visit(a.slug, '/');
      expect(r.status).toBe(404);
      expect(await r.text()).toContain('no-such-app');
    } finally { await pg`DELETE FROM org_tombstones WHERE org_id = ${rig.org}`; }
    await pause();
    expect((await visit(a.slug, '/')).status).toBe(200);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a key minted for another org is refused, on create and on deploy', async () => {
    const foreign = staticBundleKey('org_someone_else');
    const r = await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'static', bundle_s3_key: foreign } });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('static bundle key does not belong to this organization');
    expect((await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'static', bundle_s3_key: 'build-contexts/x.tar.gz' } })).status).toBe(400);
    const a = await createSite(files({ 'index.html': 'x' }));
    expect((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'static', bundle_s3_key: foreign } })).status).toBe(400);
    // Port stays required for every other source.
    expect((await rig.call('POST', '/', { slug: rig.slug(), source: { kind: 'image', image: 'nginx:1.27' } })).status).toBe(400);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('the presign hands out a key under this org, and 503s without object storage', async () => {
    expect((await rig.call('POST', '/static/presign')).status).toBe(503);
    const env = { PT_S3_BUCKET: 'b', PT_S3_ENDPOINT: 'http://127.0.0.1:9', PT_S3_ACCESS_KEY: 'a', PT_S3_SECRET_KEY: 's' };
    Object.assign(process.env, env);
    try {
      const r = await rig.call('POST', '/static/presign');
      expect(r.status).toBe(200);
      expect(r.body.key).toMatch(new RegExp(`^static-bundles/${rig.org}/[0-9A-Z]{26}\\.tar\\.gz$`));
      expect(r.body.upload_url).toContain(encodeURI(r.body.key));
      expect(r.body.expires_in_s).toBe(900);
    } finally { for (const k of Object.keys(env)) delete process.env[k]; }
  });
});

// ── what a bundle may hold ────────────────────────────────────────────────

const read = async (entries: Entry[]) => {
  const got: string[] = [];
  await readSiteBundle(new Blob([tarball(entries)]).stream(), async (f) => { got.push(f.path); });
  return got;
};
const refused = async (entries: Entry[] | Buffer): Promise<string> => {
  try {
    await readSiteBundle(new Blob([Buffer.isBuffer(entries) ? entries : tarball(entries)]).stream(), async () => {});
  } catch (e: any) {
    expect(e).toBeInstanceOf(StaticBundleError);
    return e.message;
  }
  throw new Error('the bundle was accepted');
};

describe('a static bundle', () => {
  test('is read file by file, with ./ and folders left out', async () => {
    expect(await read([{ name: './', type: '5' }, { name: './a/', type: '5' }, ...files({ './index.html': 'i', 'a/b.txt': 'b', './.env.example': 'K=' })]))
      .toEqual(['index.html', 'a/b.txt', '.env.example']);
  });

  test('refuses tar-slip, links, devices, env files, and duplicate names', async () => {
    expect(await refused(files({ '../etc/passwd': 'x' }))).toContain('".." is not allowed');
    expect(await refused(files({ 'a/../../x': 'x' }))).toContain('".." is not allowed');
    expect(await refused(files({ '/etc/passwd': 'x' }))).toContain('absolute paths');
    expect(await refused(files({ 'a\\b': 'x' }))).toContain('backslashes');
    expect(await refused([{ name: 'link', type: '2', link: '/etc/passwd' }])).toContain('links are not allowed');
    expect(await refused([{ name: 'hard', type: '1', link: 'index.html' }])).toContain('links are not allowed');
    expect(await refused([{ name: 'fifo', type: '6' }])).toContain('only regular files');
    expect(await refused([{ name: 'dev', type: '3' }])).toContain('only regular files');
    expect(await refused(files({ 'app/.env': 'KEY=1' }))).toContain('env files are never served');
    expect(await refused(files({ '.env.production': 'KEY=1' }))).toContain('env files are never served');
    expect(await refused(files({ 'a.txt': '1', './a.txt': '2' }))).toContain('twice');
    expect(await refused([{ name: '../up', type: '5' }])).toContain('".." is not allowed');
  });

  test('refuses past its caps, before reading what is over them', async () => {
    expect(await refused([{ name: 'huge.bin', size: MAX_STATIC_FILE_BYTES + 1 }])).toContain('larger than 50 MiB');
    const many = Array.from({ length: MAX_STATIC_FILES + 1 }, (_, i) => ({ name: `f${i}.txt`, data: '' }));
    expect(await refused(many)).toContain(`more than ${MAX_STATIC_FILES} files`);
    // Compresses to almost nothing, unpacks past the total: refused at the header that crosses it.
    const zeros = Buffer.alloc(45 * 1024 * 1024);
    expect(await refused(Array.from({ length: 6 }, (_, i) => ({ name: `z${i}.bin`, data: zeros })))).toContain('add up to more than 250 MiB');
    expect(await refused(Buffer.from('not gzip at all'))).toContain('not a .tar.gz');
    expect(await refused(files({}))).toContain('no files');
  });

  test('refuses an archive that was cut short, or that goes on after its end', async () => {
    const one = files({ 'index.html': 'x' });
    const whole = tarball(one), end = Buffer.alloc(1024);
    expect(await refused(whole.subarray(0, -8))).toContain('cut short');           // no gzip trailer
    const flipped = Buffer.from(whole); flipped[flipped.length - 8]! ^= 0xff;
    expect(await refused(flipped)).toContain('damaged');                           // a trailer that does not match
    expect(await refused(gzipSync(records(one)))).toContain('no end marker');
    expect(await refused(gzipSync(Buffer.concat([records(one), Buffer.alloc(512)])))).toContain('end marker is incomplete');
    expect(await refused(gzipSync(Buffer.concat([records(one), end, records(files({ 'b.txt': 'b' })), end])))).toContain('data after its end');
    expect(await refused(Buffer.concat([whole, tarball(files({ 'b.txt': 'b' }))]))).toContain('data after its end');
    expect(await refused(gzipSync(Buffer.concat([records(one).subarray(0, 700)])))).toContain('truncated');
    // The zero padding every archiver writes is not data.
    const padded: string[] = [];
    await readSiteBundle(new Blob([gzipSync(Buffer.concat([records(one), Buffer.alloc(10 * 1024 * 1024)]))]).stream(), async (f) => { padded.push(f.path); });
    expect(padded).toEqual(['index.html']);
    // Padding without end is still counted.
    expect(await refused(gzipSync(Buffer.concat([records(one), Buffer.alloc(330 * 1024 * 1024)])))).toContain('unpacks to more than');
  });

  test('refuses pax and long-name headers that are malformed or name nothing', async () => {
    const long = `${'d'.repeat(120)}/file.txt`;
    expect(await read([{ name: 'x', type: 'x', data: pax('path', long) + pax('mtime', '1.5') }, { name: 'short', data: 'x' }])).toEqual([long]);
    expect(await read([{ name: 'x', type: 'L', data: `${long}\0` }, { name: 'short', data: 'x' }])).toEqual([long]);
    expect(await read([{ name: 'g', type: 'g', data: pax('comment', 'abc') }, ...files({ 'a.txt': 'a' })])).toEqual(['a.txt']);
    for (const data of ['garbage', '8 path=a\n', '12 path=a\n', '09 path=a\n', '7 =abc\n', '11 pathabc\n', '12 path=abc ', pax('size', '-1')]) {
      expect(await refused([{ name: 'x', type: 'x', data }, { name: 'a', data: 'x' }]), data).toContain('malformed pax header');
    }
    expect(await refused([{ name: 'g', type: 'g', data: pax('path', 'every.txt') }, { name: 'a', data: 'x' }])).toContain('malformed pax header');
    expect(await refused([{ name: 'x', type: 'x', data: pax('GNU.sparse.major', '1') }, { name: 'a', data: 'x' }])).toContain('sparse files');
    expect(await refused([...files({ 'a.txt': 'a' }), { name: 'x', type: 'L', data: 'dangling.txt\0' }])).toContain('no file after it');
    expect(await refused([...files({ 'a.txt': 'a' }), { name: 'x', type: 'x', data: pax('path', 'dangling.txt') }])).toContain('no file after it');
    // A pax path is held to the same rules as any other.
    expect(await refused([{ name: 'x', type: 'x', data: pax('path', '../up') }, { name: 'a', data: 'x' }])).toContain('".." is not allowed');
  });

  test('ends with no upload still running, whatever ended it', async () => {
    const org = 'org_settle_test';
    const many = Array.from({ length: 220 }, (_, i) => ({ name: `f${i}.txt`, data: `settle ${i}` }));
    for (const [why, entries, put] of [
      ['a bad entry after the first batch', [...many, { name: '../up', data: 'x' }], async () => { await Bun.sleep(40); }],
      ['a failed write', many, async (k: string) => { if (k.endsWith(sha('settle 3'))) throw new Error('refused by the store'); await Bun.sleep(40); }],
    ] as const) {
      for (const k of objects.keys()) if (k.startsWith(`apps/sites/${org}/`)) objects.delete(k);
      const key = staticBundleKey(org);
      objects.set(key, tarball([...entries]));
      during.put = put;
      const before = puts;
      const e: any = await unpackSite(org, key, async () => {}).then(() => null, (x) => x);
      expect(e?.message, why).toMatch(/is not allowed|refused by the store/);
      expect([why, writing]).toEqual([why, 0]);
      const after = puts;
      await Bun.sleep(100);
      expect([puts, after > before]).toEqual([after, true]);
    }
  });

  test('only a name with a content hash in it is kept for a year', () => {
    const year = 'public, max-age=31536000, immutable', hour = 'public, max-age=3600';
    for (const p of ['app.1a2b3c4d.js', 'assets/index-BcD3fGhJ.js', 'assets/index-BcD3fGhJ.css', 'static/js/main.8e0d9f1a2b.chunk.js', 'img/logo-0a1b2c3d4e5f.svg', 'app.1a2b3c4d.js.map']) {
      expect([p, cacheControlOf(p, 'text/javascript')]).toEqual([p, year]);
    }
    for (const p of ['assets/main.js', 'assets/logo.png', 'assets/my-component.js', 'theme-DarkMode.css', 'report-20261221.pdf', 'photo-IMG_1234.jpg', 'logo-v2-final.png', '1a2b3c4d/main.js', 'my-overview.js']) {
      expect([p, cacheControlOf(p, 'text/javascript')]).toEqual([p, hour]);
    }
    expect(cacheControlOf('assets/page.1a2b3c4d.html', 'text/html; charset=utf-8')).toBe('public, max-age=0, must-revalidate');
  });

  test('gzip is sent only to a client that takes it', () => {
    for (const h of ['gzip', 'br, gzip', 'GZIP;q=0.5', '*', 'gzip; q=1.0, identity;q=0.5', 'x-gzip', 'br;q=1, *;q=0.1']) expect([h, acceptsGzip(h)]).toEqual([h, true]);
    for (const h of [null, '', 'br', 'identity', 'gzip;q=0', 'gzip;q=0.000, *', '*;q=0', 'gzip;q=0.2, identity;q=0.9', 'gzip;q=nope', 'notgzip']) expect([h, acceptsGzip(h)]).toEqual([h, false]);
  });

  test('the in-process cache is bounded by files as well as bytes', () => {
    const c = __blobCacheForTests;
    c.clear();
    for (let i = 0; i < c.maxFiles + 500; i++) c.remember(`empty-${i}`, Buffer.alloc(0));
    expect(c.held()).toEqual({ files: c.maxFiles, bytes: 0 });
    c.clear();
    for (let i = 0; i < 80; i++) c.remember(`mib-${i}`, Buffer.alloc(1024 * 1024));
    expect(c.held()).toEqual({ files: 64, bytes: c.maxBytes });
    c.clear();
  });

  test('paths are named the one way they are served', () => {
    expect(sanitizeSitePath('./a/./b.js')).toBe('a/b.js');
    expect(() => sanitizeSitePath('a//b')).toThrow('empty path segment');
    expect(() => sanitizeSitePath('a\0b')).toThrow('control characters');
    expect(requestSitePath('/')).toBe('');
    expect(requestSitePath('/a/b%20c.html')).toBe('a/b c.html');
    expect(requestSitePath('/a/')).toBe('a/');
    expect(requestSitePath('/a/%2e%2e/b')).toBeNull();
    expect(requestSitePath('/a//b')).toBeNull();
    expect(requestSitePath('/%00')).toBeNull();
    expect(requestSitePath('/%zz')).toBeNull();
  });
});
