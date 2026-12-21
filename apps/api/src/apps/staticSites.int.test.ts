// Static sites over the real routes, queue and proxy and a real Postgres, with
// object storage held in memory (apps/testRig.ts says what else stands in).
// Run: bun test src/apps/staticSites.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import {
  MAX_STATIC_FILES, MAX_STATIC_FILE_BYTES, StaticBundleError, __setStaticStorageForTests, readSiteBundle,
  requestSitePath, sanitizeSitePath, staticBundleKey,
} from './staticSites';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING;

/** Object storage, in memory. */
const objects = new Map<string, Buffer>();
let puts = 0;
__setStaticStorageForTests({
  async get(key) { const b = objects.get(key); return b ? new Blob([b]).stream() : null; },
  async has(key) { return objects.has(key); },
  async put(key, bytes) { puts++; objects.set(key, Buffer.from(bytes)); },
});

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(() => { if (TUNING) TUNING.keepReleases = 10; });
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
function tarball(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = typeof e.data === 'string' ? Buffer.from(e.data) : e.data ?? Buffer.alloc(0);
    parts.push(header(e, e.size ?? data.length));
    if (e.size === undefined) parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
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
    expect(await (await visit(a.slug, '/sub')).text()).toBe('<h1>sub</h1>');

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
    expect(await (await visit(a.slug, '/about')).text()).toBe('about');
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
    expect(puts - before).toBeLessThanOrEqual(1); // index.html may have been stored before the bad entry was read
    expect((await rig.app(a.id)).state).toBe('failed');
    expect((await visit(a.slug, '/')).status).toBe(404);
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
