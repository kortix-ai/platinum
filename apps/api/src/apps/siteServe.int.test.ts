// A static site as its visitors get it: through the control plane's proxy, on a
// real Postgres, with object storage held in memory.
// Run: bun test src/apps/siteServe.int.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, test, setDefaultTimeout } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { memoryStorage } from './siteStorage.fixture';
import { __siteCacheForTests, byteRange, cacheControlOf, isFingerprinted, representations, requestSitePath, STALL } from './siteServe';
import { __setSiteStorageForTests, sitePrefix } from './siteStore';

setDefaultTimeout(60_000); // a read that keeps failing is tried again for 1.75 s, and one test has three of them
process.env.PT_SBX_DOMAIN = 'siteserve.test';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade, __resetSbxDomainForTests } = await import('../sandboxProxy');
const { STATIC_STREAM_LIMITS } = await import('../proxyAdmission');
const { appHost } = await import('../appDomain');
const { K, setConfig, resetConfig, patchOrgOverride } = await import('../config');

const pg = intPg(2);
const mem = memoryStorage();
let home = '', others: string[] = [];
let n = 0;
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', mp4: 'video/mp4' };

/** A live app serving these files. */
async function site(files: Record<string, string | Buffer>, o: { spa?: boolean; org?: string } = {}): Promise<{ slug: string; app: string }> {
  const org = o.org ?? home, id = `${process.pid}_${++n}`, slug = `s-${process.pid}-${n}`;
  await pg`INSERT INTO app_sites (id, app_id, org_id) VALUES (${`site_${id}`}, ${`app_${id}`}, ${org})`;
  for (const [path, body] of Object.entries(files)) {
    mem.objects.set(sitePrefix(org, `site_${id}`) + sha(body), Buffer.from(body));
    await pg`INSERT INTO app_site_files (site_id, path, sha256, size_bytes, content_type)
             VALUES (${`site_${id}`}, ${path}, ${sha(body)}, ${Buffer.from(body).length}, ${TYPES[path.split('.').at(-1)!] ?? 'application/octet-stream'})`;
  }
  const source = pg.json({ kind: 'static', spa: o.spa ?? false });
  await pg`INSERT INTO apps (id, org_id, slug, source, port, current_deployment_id, current_seq) VALUES (${`app_${id}`}, ${org}, ${slug}, ${source}, 80, ${`dpl_${id}`}, 1)`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, site_id) VALUES (${`dpl_${id}`}, ${`app_${id}`}, ${org}, 1, ${source}, 'live', ${`site_${id}`})`;
  return { slug, app: `app_${id}` };
}
const visitHost = (host: string, path: string, headers: Record<string, string> = {}, method = 'GET') =>
  proxySandboxRequest(new Request(`http://${host}${path}`, { method, headers: { host, ...headers } }));
const visit = (slug: string, path: string, headers: Record<string, string> = {}, method = 'GET') => visitHost(appHost(slug), path, headers, method);

beforeAll(async () => {
  if (!DB_READY) return;
  __setSiteStorageForTests(mem);
  await setConfig(K.APPS_ENABLED, true, 'siteserve');
  [home, ...others] = await Promise.all([makeOrg(pg), makeOrg(pg), makeOrg(pg)]) as [string, ...string[]];
  for (const org of [home, ...others]) await patchOrgOverride(org, { set: { apps: true } }, 'siteserve');
});
beforeEach(() => { process.env.PT_SBX_DOMAIN = 'siteserve.test'; __resetSbxDomainForTests(); __siteCacheForTests.clear(); mem.during = {}; });
afterAll(async () => {
  __setSiteStorageForTests(null);
  if (DB_READY) {
    await resetConfig(K.APPS_ENABLED, 'siteserve');
    for (const org of [home, ...others]) {
      for (const t of ['app_deployments', 'app_sites', 'apps', 'org_tombstones']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
  }
  await pg.end();
});

const CSS = 'body{color:red}'.repeat(200);

describe('a static site', () => {
  dbTest('serves its files, its folders and nothing else', async () => {
    const { slug } = await site({ 'index.html': '<h1>home</h1>', 'sub/index.html': 'sub', 'app.1a2b3c4d.js': 'js', 'style.css': 'css' });
    const home = await visit(slug, '/');
    expect([home.status, await home.text()]).toEqual([200, '<h1>home</h1>']);
    expect(Object.fromEntries(home.headers)).toMatchObject({ 'content-type': TYPES.html!, 'cache-control': 'public, max-age=0, must-revalidate', 'x-content-type-options': 'nosniff', etag: `"${sha('<h1>home</h1>')}"` });
    expect((await visit(slug, '/app.1a2b3c4d.js')).headers.get('cache-control')).toContain('immutable');
    // Or a page of this release would be shown with the last one's.
    expect((await visit(slug, '/style.css')).headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(await (await visit(slug, '/sub/')).text()).toBe('sub');
    const slashless = await visit(slug, '/sub?x=1&y=%2F');
    expect([slashless.status, slashless.headers.get('location')]).toEqual([308, '/sub/?x=1&y=%2F']);
    expect([(await visit(slug, '//evil.example/sub')).status, (await visit(slug, '/sub/..%2f..%2fetc')).status]).toEqual([400, 400]);
    expect([(await visit(slug, '/missing.js')).status, (await visit(slug, '/users/42')).status]).toEqual([404, 404]);
    const post = await visit(slug, '/', {}, 'POST');
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    const ws = await resolveSandboxWebSocketUpgrade(new Request(`http://${appHost(slug)}/`, { headers: { host: appHost(slug), upgrade: 'websocket' } }));
    expect(ws.kind === 'response' && ws.response.status).toBe(400);
  });

  dbTest('with spa answers an unknown page with index.html, never an unknown file', async () => {
    const { slug } = await site({ 'index.html': 'app', 'about/index.html': 'about', '404.html': 'gone' }, { spa: true });
    for (const p of ['/users/42', '/users/42/']) {
      const r = await visit(slug, p);
      expect([p, r.status, await r.text(), r.headers.get('cache-control')]).toEqual([p, 200, 'app', 'public, max-age=0, must-revalidate']);
    }
    expect((await visit(slug, '/about')).headers.get('location')).toBe('/about/');
    for (const p of ['/missing.js', '/missing.js/']) { const r = await visit(slug, p); expect([p, r.status, await r.text()]).toEqual([p, 404, 'gone']); }
  });

  dbTest('is one of two representations, each with its own tag and length', async () => {
    const { slug } = await site({ 'style.css': CSS, 'small.html': 'small', 'big.bin': randomBytes(5 * 1024 * 1024) });
    const zip = await visit(slug, '/style.css', { 'accept-encoding': 'gzip, br' });
    const plain = await visit(slug, '/style.css', { 'accept-encoding': 'br' });
    expect([zip.headers.get('content-encoding'), plain.headers.get('content-encoding'), zip.headers.get('vary'), plain.headers.get('vary')]).toEqual(['gzip', null, 'Accept-Encoding', 'Accept-Encoding']);
    expect([gunzipSync(Buffer.from(await zip.arrayBuffer())).toString() === CSS, await plain.text() === CSS]).toEqual([true, true]);
    const tags = [zip.headers.get('etag')!, plain.headers.get('etag')!];
    expect(tags).toEqual([`"${sha(CSS)}-gzip"`, `"${sha(CSS)}"`]);
    const ask = async (enc: string, tag: string) => (await visit(slug, '/style.css', { 'accept-encoding': enc, 'if-none-match': tag })).status;
    expect([await ask('gzip', tags[0]!), await ask('gzip', tags[1]!), await ask('identity', tags[1]!), await ask('identity', tags[0]!)]).toEqual([304, 200, 304, 200]);
    for (const [path, enc] of [['/style.css', 'gzip'], ['/style.css', 'identity'], ['/small.html', 'gzip, identity;q=0'], ['/big.bin', 'gzip']]) {
      const [g, h] = [await visit(slug, path!, { 'accept-encoding': enc! }), await visit(slug, path!, { 'accept-encoding': enc! }, 'HEAD')];
      expect(Object.fromEntries(h.headers)).toEqual(Object.fromEntries(g.headers));
      expect([Number(h.headers.get('content-length')), await h.text()]).toEqual([(await g.arrayBuffer()).byteLength, '']);
    }
    // What the client refuses is not sent, however small the file or little it gains.
    const forced = await visit(slug, '/small.html', { 'accept-encoding': 'gzip, identity;q=0' });
    expect([forced.headers.get('content-encoding'), gunzipSync(Buffer.from(await forced.arrayBuffer())).toString()]).toEqual(['gzip', 'small']);
    for (const [path, enc] of [['/small.html', '*;q=0'], ['/small.html', 'br, identity;q=0'], ['/big.bin', 'gzip, identity;q=0']]) for (const m of ['GET', 'HEAD']) {
      expect([path, enc, m, (await visit(slug, path!, { 'accept-encoding': enc! }, m)).status]).toEqual([path!, enc!, m, 406]);
    }
  });

  dbTest('sends the part of a file a player asks for', async () => {
    const big = randomBytes(3 * 1024 * 1024);
    const { slug } = await site({ 'v.mp4': '0123456789', 'big.mp4': big, 'style.css': CSS });
    const part = async (path: string, range: string, extra: Record<string, string> = {}) => {
      const r = await visit(slug, path, { range, ...extra });
      return { status: r.status, range: r.headers.get('content-range'), length: Number(r.headers.get('content-length')), body: Buffer.from(await r.arrayBuffer()) };
    };
    expect((await visit(slug, '/v.mp4')).headers.get('accept-ranges')).toBe('bytes');
    for (const [range, want, header] of [['bytes=2-5', '2345', 'bytes 2-5/10'], ['bytes=7-', '789', 'bytes 7-9/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-99', '89', 'bytes 8-9/10'], ['bytes=0-0', '0', 'bytes 0-0/10']]) {
      const r = await part('/v.mp4', range!);
      expect([range, r.status, r.range, r.length, r.body.toString()]).toEqual([range!, 206, header!, want!.length, want!]);
    }
    const late = await part('/big.mp4', 'bytes=2000000-2999999');
    expect([late.status, late.length, late.body.equals(big.subarray(2_000_000, 3_000_000))]).toEqual([206, 1_000_000, true]);
    for (const range of ['bytes=10-', 'bytes=-0']) expect((({ status, range: c }) => [range, status, c])(await part('/v.mp4', range))).toEqual([range, 416, 'bytes */10']);
    // Not one range of bytes: the whole file, as if it had not been asked.
    for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=5-2', 'bytes=-', 'nonsense']) expect([range, (await part('/v.mp4', range)).status]).toEqual([range, 200]);
    // A range of a file that has changed since would join two versions.
    const tag = `"${sha('0123456789')}"`;
    expect([(await part('/v.mp4', 'bytes=2-5', { 'if-range': tag })).status, (await part('/v.mp4', 'bytes=2-5', { 'if-range': '"old"' })).status]).toEqual([206, 200]);
    // Nor of a compressed one, whose bytes are not the file's.
    expect((await part('/style.css', 'bytes=2-5', { 'accept-encoding': 'gzip' })).status).toBe(200);
  });

  dbTest('behind a password or a token shows nothing without it, and lets no shared cache keep what it shows', async () => {
    const { encrypt } = await import('../secrets');
    const { APP_TOKEN_HEADER } = await import('./access');
    const { slug, app } = await site({ 'index.html': 'private page', 'app.1a2b3c4d.js': 'private code', 'sub/index.html': 'x', 'v.mp4': '0123456789' });
    await pg`UPDATE apps SET access_mode = 'token', access_secret_enc = ${pg.json(encrypt('s3cr3t-token'))} WHERE id = ${app}`;
    for (const [path, headers] of [['/', {}], ['/app.1a2b3c4d.js', {}], ['/sub', {}], ['/v.mp4', { range: 'bytes=0-1' }], ['/', { [APP_TOKEN_HEADER]: 'wrong' }]] as const) for (const m of ['GET', 'HEAD', 'POST']) {
      const r = await visit(slug, path, { ...headers }, m);
      expect([path, m, r.status, /private|0123/.test(await r.text())]).toEqual([path, m, 401, false]);
    }
    const right = { [APP_TOKEN_HEADER]: 's3cr3t-token' };
    const js = await visit(slug, '/app.1a2b3c4d.js', right);
    expect([js.status, await js.text(), js.headers.get('cache-control')]).toEqual([200, 'private code', 'private, max-age=31536000, immutable']);
    for (const [path, extra, status] of [['/', {}, 200], ['/sub', {}, 308], ['/v.mp4', { range: 'bytes=0-1' }, 206], ['/app.1a2b3c4d.js', { 'if-none-match': js.headers.get('etag')! }, 304], ['/nope', {}, 404]] as const) {
      const r = await visit(slug, path, { ...right, ...extra });
      expect([path, r.status, /public/.test(r.headers.get('cache-control')!)]).toEqual([path, status, false]);
    }
    await pg`UPDATE apps SET access_mode = 'password' WHERE id = ${app}`;
    await Bun.sleep(1100); // a route is kept for a second
    const page = await visit(slug, '/', { accept: 'text/html', ...right });
    expect([page.status, (await page.text()).includes('private page')]).toEqual([401, false]);
  });

  dbTest('answers at its app\'s custom domain as at its URL, once that is verified, and may have a certificate for it', async () => {
    const { encrypt } = await import('../secrets');
    const { APP_TOKEN_HEADER } = await import('./access');
    const { customDomainTlsAllowed, customSiteRefusal } = await import('../sandboxProxy');
    const { slug, app } = await site({ 'index.html': 'our shop', 'sub/index.html': 'x', 'v.mp4': '0123456789' }, { spa: true });
    const host = `www-${slug}.example.com`, tls = () => customDomainTlsAllowed(host), refused = async () => (await customSiteRefusal(host, new Headers()))?.status ?? null;
    const later = () => Bun.sleep(1100); // a route is kept for a second
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token) VALUES (${`dom_${app}`}, ${app}, ${home}, ${host}, 't')`;
    expect([(await visitHost(host, '/')).status, await refused()]).toEqual([404, 404]);
    await pg`UPDATE app_custom_domains SET status = 'verified', verified_at = now() WHERE hostname = ${host}`;
    await later();
    expect([await tls(), await refused()]).toEqual([true, null]);
    for (const [path, headers, status] of [['/', {}, 200], ['/users/42', {}, 200], ['/sub', {}, 308], ['/nope.js', {}, 404], ['/v.mp4', { range: 'bytes=2-5' }, 206]] as const) {
      const [a, b] = [await visitHost(host, path, headers), await visit(slug, path, headers)];
      expect([path, a.status, await a.text(), Object.fromEntries(a.headers)]).toEqual([path, status, await b.text(), Object.fromEntries(b.headers)]);
    }
    const ws = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/`, { headers: { host, upgrade: 'websocket', connection: 'Upgrade' } }));
    expect(ws.kind === 'response' && ws.response.status).toBe(400);
    // Its gate stands at every address.
    await pg`UPDATE apps SET access_mode = 'token', access_secret_enc = ${pg.json(encrypt('s3cr3t-token'))} WHERE id = ${app}`;
    await later();
    const shut = await visitHost(host, '/');
    expect([shut.status, (await shut.text()).includes('our shop')]).toEqual([401, false]);
    const open = await visitHost(host, '/', { [APP_TOKEN_HEADER]: 's3cr3t-token' });
    expect([open.status, await open.text(), open.headers.get('cache-control')]).toEqual([200, 'our shop', expect.stringMatching(/^private/)] as any);
    // An app of this kind with nothing live, and one of an archived org, have neither a route nor a certificate.
    await pg`UPDATE apps SET current_deployment_id = NULL WHERE id = ${app}`;
    await later();
    expect([await tls(), (await visitHost(host, '/')).status]).toEqual([false, 404]);
    await pg`DELETE FROM app_custom_domains WHERE hostname = ${host}`;
  });

  dbTest('stops answering when its organization is archived', async () => {
    const a = await site({ 'index.html': 'mine' });
    expect((await visit(a.slug, '/')).status).toBe(200);
    await pg`INSERT INTO org_tombstones (org_id, name, reason) VALUES (${home}, 'gone', 'test')`;
    await Bun.sleep(1100); // a route is kept for a second
    const gone = await visit(a.slug, '/');
    expect([gone.status, await gone.text()]).toEqual([404, expect.stringContaining('no-such-app')] as any);
    await pg`DELETE FROM org_tombstones WHERE org_id = ${home}`;
  });

  dbTest('asks the database for a file once, found or not, and says 503 while it does not answer', async () => {
    const { db } = await import('../db/client');
    const real = db.execute.bind(db);
    let asked = 0, down = false, slow: Promise<void> | null = null;
    (db as any).execute = (q: any) => {
      if (!JSON.stringify(q.queryChunks ?? '').includes('app_site_files')) return real(q);
      asked++;
      return down ? Promise.reject(new Error('the database is away')) : slow ? slow.then(() => real(q)) : real(q);
    };
    try {
      const { slug } = await site({ 'index.html': 'home', 'a.html': 'a' });
      const many = await Promise.all(Array.from({ length: 40 }, () => visit(slug, '/a.html')));
      expect([asked, new Set(many.map((x) => x.status))]).toEqual([1, new Set([200])]);
      for (let i = 0; i < 5; i++) { await visit(slug, '/a.html'); await visit(slug, '/none.html'); }
      expect(asked).toBe(2);
      down = true;
      const no = await visit(slug, '/other.html');
      expect([no.status, no.headers.get('retry-after'), (await visit(slug, '/a.html')).status]).toEqual([503, '2', 200]);
      down = false;
      expect((await visit(slug, '/other.html')).status).toBe(404);
      // Made-up paths push out only their own kind, and are bounded.
      for (let i = 0; i < 6000; i += 200) await Promise.all(Array.from({ length: 200 }, (_, k) => visit(slug, `/scan${i + k}`)));
      const before = asked;
      expect([(await visit(slug, '/a.html')).status, asked, __siteCacheForTests.held().absent]).toEqual([200, before, 5000]);
      // While the database takes its time, only so many wait for it; what is known is still served.
      let go!: () => void;
      slow = new Promise<void>((r) => { go = r; });
      const waiting = Array.from({ length: 400 }, (_, i) => visit(slug, `/slow${i}`));
      const early = await Promise.race([Promise.all(waiting.slice(200)), Bun.sleep(5000).then(() => null)]);
      expect([early?.every((r) => r.status === 503), __siteCacheForTests.held().asking <= __siteCacheForTests.maxAsking, (await visit(slug, '/a.html')).status]).toEqual([true, true, 200]);
      // Another organization's visitors do not wait behind them.
      const theirs = visit((await site({ 'index.html': 'theirs' }, { org: others[0] })).slug, '/');
      expect(await Promise.race([theirs.then((r) => r.status), Bun.sleep(300).then(() => 'waits')])).toBe('waits');
      go();
      expect((await theirs).status).toBe(200);
      const answers = (await Promise.all(waiting)).map((r) => r.status);
      expect([new Set(answers.slice(0, 100)), new Set(answers)]).toEqual([new Set([404]), new Set([404, 503])]);
      expect(__siteCacheForTests.held().asking).toBe(0);
      // Longer than any path there can be: not asked at all.
      await visit(slug, '/none.html');
      const settled = asked;
      expect([(await visit(slug, `/${'x'.repeat(1100)}/`)).status, asked]).toEqual([404, settled]);
    } finally { (db as any).execute = real; }
  });

  dbTest('is read and compressed once however many ask, within a budget, and not for a HEAD', async () => {
    const text = (i: number) => Buffer.alloc(3 * 1024 * 1024, `${i} compresses well. `);
    const { slug } = await site(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.css`, text(i)])));
    mem.gets = [];
    const head = await visit(slug, '/0.css', { 'accept-encoding': 'gzip' }, 'HEAD');
    expect([head.headers.get('content-length'), head.headers.get('content-encoding'), mem.gets]).toEqual([String(text(0).length), null, []]);
    // Nor for one that would take only the compressed file: it is told that the length is not known.
    const cold = await visit(slug, '/0.css', { 'accept-encoding': 'gzip, identity;q=0' }, 'HEAD');
    expect([cold.status, cold.headers.get('content-encoding'), cold.headers.get('content-length'), cold.headers.get('transfer-encoding'), cold.headers.get('etag'), mem.gets]).toEqual([200, 'gzip', null, 'chunked', `"${sha(text(0))}-gzip"`, []]);
    const same = await Promise.all(Array.from({ length: 30 }, () => visit(slug, '/0.css', { 'accept-encoding': 'gzip' })));
    expect([mem.gets.length, new Set(same.map((x) => x.headers.get('content-encoding')))]).toEqual([1, new Set(['gzip'])]);
    __siteCacheForTests.clear();
    let most = 0;
    mem.during.read = async () => { most = Math.max(most, __siteCacheForTests.held().loading); await Bun.sleep(30); };
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => visit(slug, `/${i}.css`, { 'accept-encoding': 'gzip' })));
    const how = all.map((x) => x.headers.get('content-encoding'));
    expect([how.includes('gzip'), how.includes(null), most <= __siteCacheForTests.loadBudget]).toEqual([true, true, true]);
    for (const [i, x] of all.entries()) {
      const b = Buffer.from(await x.arrayBuffer());
      expect((how[i] ? gunzipSync(b) : b).equals(text(i))).toBe(true);
      expect(x.headers.get('etag')).toBe(how[i] ? `"${sha(text(i))}-gzip"` : `"${sha(text(i))}"`);
    }
    // Only compressed will do, and there is no room: later.
    __siteCacheForTests.clear();
    const only = await Promise.all(Array.from({ length: 12 }, (_, i) => visit(slug, `/${i}.css`, { 'accept-encoding': 'gzip, identity;q=0' })));
    expect(new Set(only.map((x) => x.status))).toEqual(new Set([200, 503]));
    expect(__siteCacheForTests.held().loading).toBe(0);
  });

  dbTest('goes on where storage broke off, and reads no further for a client that left or stalled', async () => {
    const { staticStreamStats } = await import('../proxyAdmission');
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const big = randomBytes(6 * 1024 * 1024);
    const { slug } = await site({ 'v.mp4': big }), places = staticStreamStats().active;
    // Gives a part of what it is asked, then an error, then nothing, then all of it, and once more than that.
    let n = 0;
    mem.during.read = async (_k, { start, end }) => {
      const bytes = (to: number) => new Uint8Array(big.subarray(start, to));
      switch (n++ % 5) {
        case 0: return bytes(Math.min(start + 100_000, end));
        case 1: throw new Error('The socket connection was closed unexpectedly');
        case 2: return new Uint8Array(0);
        case 3: return bytes(end);
        default: return Buffer.concat([bytes(end), Buffer.from('more')]);
      }
    };
    expect(Buffer.from(await (await visit(slug, '/v.mp4')).arrayBuffer()).equals(big)).toBe(true);
    const part = await visit(slug, '/v.mp4', { range: 'bytes=1500000-4999999' });
    expect(Buffer.from(await part.arrayBuffer()).equals(big.subarray(1_500_000, 5_000_000))).toBe(true);
    // It never gets further: the answer fails, and is not passed off as the whole file. Before the first byte it is none.
    n = 0;
    mem.during.read = async (_k, { start }) => (n++ ? new Uint8Array(0) : new Uint8Array(big.subarray(start, start + 1000)));
    await expect((await visit(slug, '/v.mp4')).arrayBuffer()).rejects.toThrow('gave nothing at byte 1000');
    expect([(await visit(slug, '/v.mp4')).status, staticStreamStats().active]).toEqual([503, places]);
    // A small file that is not all there is not sent either.
    const tiny = await site({ 'index.html': 'tiny' });
    mem.during.read = async () => new Uint8Array(3);
    expect((await visit(tiny.slug, '/')).status).toBe(503);

    mem.during = {};
    const ask = (signal?: AbortSignal) => proxySandboxRequest(new Request(`http://${appHost(slug)}/v.mp4`, { headers: { host: appHost(slug) } }), signal);
    const left = new AbortController(), a = (await ask(left.signal)).body!.getReader();
    await a.read(); left.abort();
    await expect(a.read()).rejects.toThrow('the client left');
    const b = (await ask()).body!.getReader();
    await b.read(); await b.cancel();
    expect(staticStreamStats().active).toBe(places);
    const was = STALL.ms;
    STALL.ms = 100;
    try {
      const c = (await ask()).body!.getReader();
      await c.read();
      mem.gets = [];
      expect(staticStreamStats().active).toBe(places + 1);
      // It takes nothing, and does not ask again either.
      await Bun.sleep(300);
      expect([mem.gets, staticStreamStats().active]).toEqual([[], places]);
    } finally { STALL.ms = was; }
  });

  dbTest('is sent whole to a client that pauses for longer than the server lets a connection idle', async () => {
    const { suspendServerIdleTimeout } = await import('../responseStream');
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const big = randomBytes(24 * 1024 * 1024);
    const { slug } = await site({ 'v.mp4': big });
    const srv = Bun.serve({ port: 0, idleTimeout: 1, fetch: (q, sv) => proxySandboxRequest(q, q.signal, () => suspendServerIdleTimeout(sv, q)) });
    try {
      const got: Buffer[] = [];
      let bytes = 0, done!: () => void;
      const closed = new Promise<void>((r) => { done = r; });
      const sock = await Bun.connect({ hostname: '127.0.0.1', port: srv.port!, socket: {
        data(so, d) {
          if (bytes === 0) { so.pause(); setTimeout(() => so.resume(), 5000); }
          got.push(Buffer.from(d)); bytes += d.length;
          if (d.subarray(-5).toString('latin1') === '0\r\n\r\n') so.end(); // the last chunk
        },
        close() { done(); },
      } });
      sock.write(`GET /v.mp4 HTTP/1.1\r\nHost: ${appHost(slug)}\r\n\r\n`);
      await closed;
      // Bun sends any stream in chunks, whatever length it was given.
      const raw = Buffer.concat(got), body: Buffer[] = [];
      for (let at = raw.indexOf('\r\n\r\n') + 4; at < raw.length;) {
        const eol = raw.indexOf('\r\n', at), n = parseInt(raw.subarray(at, eol).toString('latin1'), 16);
        if (!n) break;
        body.push(raw.subarray(eol + 2, eol + 2 + n)); at = eol + 2 + n + 2;
      }
      expect(Buffer.concat(body).equals(big)).toBe(true);
    } finally { srv.stop(true); }
  }, 60_000);

  dbTest('streams only so many large files at once, of one app, of one organization and in all, and still shows their pages', async () => {
    const { STATIC_STREAM_LIMITS: MAX, acquireProxyResponse, proxyAdmissionStats, staticStreamStats } = await import('../proxyAdmission');
    const files = { 'index.html': 'home', 'v.mp4': randomBytes(2 * 1024 * 1024) }, was = staticStreamStats().active, vms = proxyAdmissionStats().active;
    const held = () => staticStreamStats().active - was;
    const open: Response[] = [];
    /** Visitors who take nothing of what they asked for; the first one that is refused is the last. */
    const crowd = async (org: string, apps: number) => {
      for (let a = 0; a < apps; a++) {
        const { slug } = await site(files, { org });
        for (;;) {
          const r = await visit(slug, '/v.mp4');
          if (r.status === 200) { open.push(r); continue; }
          expect([r.status, Number(r.headers.get('retry-after')) > 0]).toEqual([503, true]);
          expect([(await visit(slug, '/')).status, (await visit(slug, '/v.mp4', {}, 'HEAD')).status]).toEqual([200, 200]);
          break;
        }
      }
      return held();
    };
    expect(await crowd(home, 1)).toBe(MAX.perApp);
    expect(await crowd(home, Math.ceil(MAX.perOrg / MAX.perApp) + 1)).toBe(MAX.perOrg);
    expect(MAX.perOrg).toBeLessThan(MAX.total);
    // However many apps one organization has, another's visitors are served.
    const theirs = await visit((await site(files, { org: others[0] })).slug, '/v.mp4');
    expect([theirs.status, (await theirs.arrayBuffer()).byteLength]).toEqual([200, 2 * 1024 * 1024]);
    for (const org of others) await crowd(org, Math.ceil(MAX.perOrg / MAX.perApp));
    expect(held()).toBe(Math.min(MAX.total, 3 * MAX.perOrg));
    // An app with a VM has places of its own.
    expect(proxyAdmissionStats().active).toBe(vms);
    acquireProxyResponse('sbx_x')();
    // One leaves, one is served to its end: both places are free again. One that storage does not give takes none.
    const full = held();
    await open[0]!.body!.cancel(); await open[1]!.arrayBuffer();
    expect(held()).toBe(full - 2);
    const { slug } = await site(files, { org: home });
    mem.during.read = async () => { throw new Error('storage is away'); };
    expect([(await visit(slug, '/v.mp4')).status, held()]).toEqual([503, full - 2]);
    await Promise.all(open.slice(2).map((r) => r.body!.cancel()));
    expect(held()).toBe(0);
  });

  dbTest('gives its place back when it is over, however that comes about, and not before', async () => {
    const { staticStreamStats } = await import('../proxyAdmission');
    const { slug } = await site({ 'v.mp4': randomBytes(2 * 1024 * 1024) }), was = staticStreamStats().active;
    const ask = (signal: AbortSignal) => proxySandboxRequest(new Request(`http://${appHost(slug)}/v.mp4`, { headers: { host: appHost(slug) } }), signal);
    // Its client leaves while storage is asked for the very first of it, which would fail and be asked again.
    const early = new AbortController();
    let first!: () => void, told: AbortSignal | undefined;
    const begun = new Promise<void>((r) => { first = r; });
    mem.during.read = async (_k, _r, signal) => { told = signal; first(); await Bun.sleep(100); throw new Error('The socket connection was closed unexpectedly'); };
    mem.gets = [];
    const never = ask(early.signal);
    await begun;
    expect(staticStreamStats().active).toBe(was + 1);
    early.abort();
    await never;
    expect([staticStreamStats().active, told!.aborted]).toEqual([was, true]);
    await Bun.sleep(1000);
    expect(mem.gets.length).toBe(1);
    // Its client leaves while storage is asked for more: free at once, and what storage answers then is for no one.
    let answer!: (b: Uint8Array) => void, asked!: () => void;
    const second = new Promise<void>((r) => { asked = r; });
    mem.during.read = async (_k, { start }) => (start ? new Promise((r) => { answer = r; asked(); }) : undefined);
    const left = new AbortController();
    const body = (await ask(left.signal)).body!.getReader();
    await body.read();
    const next = body.read().catch((e) => e.message);
    await second;
    left.abort();
    expect([await next, staticStreamStats().active]).toEqual(['the client left', was]);
    mem.gets = [];
    answer(new Uint8Array(512 * 1024));
    await Bun.sleep(20);
    expect([mem.gets, staticStreamStats().active]).toEqual([[], was]);
    // The last byte is not the end while nobody has taken it.
    mem.during = {};
    const tail = (await visit(slug, '/v.mp4', { range: 'bytes=0-9' })).body!.getReader();
    expect([(await tail.read()).value!.length, staticStreamStats().active]).toEqual([10, was + 1]);
    expect([(await tail.read()).done, staticStreamStats().active]).toEqual([true, was]);
    // Storage that does not answer again ends it, and nothing of it stays behind.
    mem.during.read = async (_k, { start }) => { if (start) throw new Error('storage is away'); };
    const stays = new AbortController();
    let listening = 0;
    const { addEventListener: on, removeEventListener: off } = stays.signal;
    stays.signal.addEventListener = function (this: any, ...a: any) { listening++; return (on as any).apply(stays.signal, a); } as any;
    stays.signal.removeEventListener = function (this: any, ...a: any) { listening--; return (off as any).apply(stays.signal, a); } as any;
    await expect((await ask(stays.signal)).arrayBuffer()).rejects.toThrow('storage is away');
    expect([listening, staticStreamStats().active]).toEqual([0, was]);
  });

  dbTest('costs this process no more memory than it may, however many files are asked for at once', async () => {
    const p = Bun.spawn(['bun', 'src/apps/siteServe.memory.fixture.ts'], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env } });
    const seen = JSON.parse((await new Response(p.stdout).text()).trim().split('\n').at(-1)!);
    console.log('[siteServe] 240 requests for 80 files of 4 MiB:', seen);
    // Each is served, compressed or as it is, or told to come back; as many as have a place get the file as it is.
    expect([seen.wrong, seen.compressed + seen.plain + seen.refused]).toEqual([0, 240]);
    expect([seen.compressed >= 12, seen.plain]).toEqual([true, STATIC_STREAM_LIMITS.perApp]);
    // Budget 32 MiB and cache 64 MiB, and as much again for what the collector has not taken back yet.
    expect(seen.peakMiB).toBeLessThan(260);
  }, 60_000);

  dbTest('holds a piece of a large file for each client that has a place, and nothing for one that has none', async () => {
    const p = Bun.spawn(['bun', 'src/apps/siteServe.slow.fixture.ts'], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env } });
    const seen = JSON.parse((await new Response(p.stdout).text()).trim().split('\n').at(-1)!);
    console.log('[siteServe] large files, more clients than places:', seen);
    expect([seen.streamed, seen.refused]).toEqual([STATIC_STREAM_LIMITS.total, seen.asked - STATIC_STREAM_LIMITS.total]);
    // A piece each, and what the collector has yet to take back.
    expect(seen.peakMiB / seen.streamed).toBeLessThan(2);
  }, 60_000);

  dbTest('says so when storage does not have a file', async () => {
    const { slug } = await site({ 'index.html': 'lost', 'big.bin': Buffer.alloc(2 * 1024 * 1024) });
    mem.objects.clear();
    expect([(await visit(slug, '/')).status, (await visit(slug, '/big.bin')).status]).toEqual([502, 502]);
  });
});

test('only a name with a content hash in it is kept for a year', () => {
  for (const p of ['app.1a2b3c4d.js', 'assets/index-BcD3fGhJ.js', 'assets/index-4QK7JB2A.css', 'static/js/main.8e0d9f1a2b.chunk.js', 'chunks/webpack-0a1b2c3d4e5f6a7b.mjs']) expect([p, isFingerprinted(p)]).toEqual([p, true]);
  for (const p of ['assets/main.js', 'style.css', 'assets/my-component.js', 'theme-DarkMode.css', 'style-iPhone5S.css', 'theme-Retina2x.css', 'print-2ndStyle.css', 'app-facade12.js', 'app-20261221.js', '1a2b3c4d/main.js',
    // Not a script or a style: the name may be a person's, or an id.
    'logo-0a1b2c3d4e5f.svg', 'photo-IMG_1234.jpg', 'report-1a2b3c4d.pdf', 'avatar-507f1f77bcf86cd799439011.png', 'page.1a2b3c4d.html']) expect([p, isFingerprinted(p)]).toEqual([p, false]);
  expect([cacheControlOf('app.1a2b3c4d.js'), cacheControlOf('style.css')]).toEqual(['public, max-age=31536000, immutable', 'public, max-age=0, must-revalidate']);
});

test('the encoding is one the client takes, and the one it prefers', () => {
  const css = { type: 'text/css', size: 5000 };
  for (const h of ['gzip', 'br, gzip', 'GZIP;q=0.5', '*', 'gzip; q=1.0, identity;q=0.5', 'x-gzip']) expect([h, representations(h, css)[0]]).toEqual([h, 'gzip']);
  for (const h of [null, '', 'br', 'identity', 'gzip;q=0', 'gzip;q=0.000, *', 'gzip;q=0.2, identity;q=0.9', 'gzip;q=nope', 'notgzip']) expect([h, representations(h, css)[0]]).toEqual([h, 'identity']);
  for (const h of ['*;q=0', 'identity;q=0', 'gzip;q=0, *;q=0', 'br, identity;q=0.0']) expect([h, representations(h, css)]).toEqual([h, []]);
  expect(representations('identity, *;q=0', css)).toEqual(['identity']);
  expect(representations('gzip', { type: 'image/png', size: 5000 })).toEqual(['identity']);
  expect(byteRange('bytes=0-', 0)).toBe('none');
});

test('a request names a file the one way it is stored', () => {
  expect(['/', '/a/b%20c.html', '/a/'].map(requestSitePath)).toEqual(['', 'a/b c.html', 'a/']);
  for (const p of ['/a/%2e%2e/b', '/a//b', '/%00', '/%zz', '/a%5Cb']) expect([p, requestSitePath(p)]).toEqual([p, null]);
});

test('the in-process cache is bounded by files as well as bytes', () => {
  const c = __siteCacheForTests;
  for (let i = 0; i < c.maxFiles + 500; i++) c.remember(`empty-${i}`, Buffer.alloc(0));
  expect(c.held()).toMatchObject({ files: c.maxFiles, bytes: 0 });
  c.clear();
  for (let i = 0; i < 80; i++) c.remember(`mib-${i}`, Buffer.alloc(1024 * 1024));
  expect(c.held()).toMatchObject({ files: 64, bytes: c.maxBytes });
  c.clear();
});
