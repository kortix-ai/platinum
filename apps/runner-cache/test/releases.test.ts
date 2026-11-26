// The release asset cache (src/releases.ts, /releases/v1): the store of
// public GitHub release downloads against a fake github.com, and its routes
// as a runner VM sees them.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier } from '../src/auth.ts';
import { ReleaseAssets } from '../src/releases.ts';
import { createRunnerCache } from '../src/server.ts';
import { binding, tmp } from './helpers.ts';

const VM = '10.42.0.10';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const ZIP = '/electron/electron/releases/download/v39.8.10/electron-v39.8.10-linux-x64.zip';
const TOOL = '/electron-userland/electron-builder-binaries/releases/download/appimage-12.0.1/appimage-12.0.1.7z';
const KEY = { repo: 'electron/electron', tag: 'v39.8.10', file: 'electron-v39.8.10-linux-x64.zip' };

/** github.com release downloads, anonymous: listed paths 200 (through a redirect, as GitHub does), anything else 404. */
function fakeGithub(o: { lie?: boolean } = {}) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>([[ZIP, crypto.getRandomValues(new Uint8Array(new ArrayBuffer(300_000)))], [TOOL, crypto.getRandomValues(new Uint8Array(new ArrayBuffer(5_000)))]]);
  const hits: string[] = [];
  // The connection drops partway through the body: the store must not keep the part.
  const short = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: { data(s) { s.write('HTTP/1.1 200 OK\r\ncontent-length: 300000\r\nconnection: close\r\n\r\n' + 'x'.repeat(1000)); s.flush(); s.end(); } },
  });
  cleanups.push(() => short.stop(true));
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req): Response {
      const u = new URL(req.url);
      hits.push(u.pathname);
      if (req.headers.get('authorization')) return new Response('no', { status: 400 });
      if (u.pathname.startsWith('/objects/')) {
        const b = files.get(u.pathname.slice('/objects'.length));
        if (!b) return new Response('Not Found', { status: 404 });
        if (!o.lie) return new Response(new Blob([b]));
        return Response.redirect(`http://127.0.0.1:${short.port}/`, 302);
      }
      return files.has(u.pathname) ? Response.redirect(`http://127.0.0.1:${server.port}/objects${u.pathname}`, 302) : new Response('Not Found', { status: 404 });
    },
  });
  cleanups.push(() => { server.stop(true); });
  return { url: `http://127.0.0.1:${server.port}`, hits, files };
}

function store(o: Partial<ConstructorParameters<typeof ReleaseAssets>[0]> = {}) {
  const dir = tmp('rc-releases-');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, r: new ReleaseAssets({ dir, ...o }) };
}

describe('the release asset store', () => {
  test('a miss queues a fetch; the next lookup is a hit with the same bytes', async () => {
    const gh = fakeGithub();
    const { r } = store({ upstream: gh.url });
    const k = r.parse('electron', 'electron', 'v39.8.10', 'electron-v39.8.10-linux-x64.zip')!;
    expect(r.lookup(k)).toBeNull();
    expect(r.lookup(k)).toBeNull();   // one fetch, however many ask
    await r.idle();
    const f = r.lookup(k)!;
    expect(f.size).toBe(300_000);
    expect(Buffer.from(readFileSync(f.path)).equals(Buffer.from(gh.files.get(ZIP)!))).toBe(true);
    expect(gh.hits.filter(h => h === ZIP).length).toBe(1);
    expect(r.counters).toMatchObject({ misses: 2, hits: 1, fetched: 1 });
  });

  test('only listed repositories, only clean names', () => {
    const { r } = store();
    expect(r.parse('Electron', 'Electron', 'v1.0.0', 'a.zip')).not.toBeNull();
    expect(r.parse('acme', 'app', 'v1', 'a.zip')).toBeNull();
    expect(r.parse('electron', 'electron', '..', 'a.zip')).toBeNull();
    expect(r.parse('electron', 'electron', 'v1', '../../etc/passwd')).toBeNull();
    expect(r.parse('electron', 'electron', 'v1', '.hidden')).toBeNull();
    const { r: none } = store({ repos: ['acme/tools'] });
    expect(none.parse('electron', 'electron', 'v1', 'a.zip')).toBeNull();
    expect(none.parse('acme', 'tools', 'v1', 'a.zip')).not.toBeNull();
  });

  test('missing upstream or a short body: nothing stored, not retried at once', async () => {
    const gh = fakeGithub({ lie: true });
    const { r, dir } = store({ upstream: gh.url });
    const gone = r.parse('electron', 'electron', 'v0.0.1', 'nope.zip')!;
    expect(r.lookup(gone)).toBeNull();
    expect(r.lookup(KEY)).toBeNull();
    await r.idle();
    expect(r.has(gone)).toBe(false);
    expect(r.has(KEY)).toBe(false);
    expect(r.counters).toMatchObject({ notPublic: 1, fetchFailures: 1, fetched: 0 });
    expect(r.lookup(KEY)).toBeNull();
    await r.idle();
    expect(gh.hits.filter(h => h === ZIP).length).toBe(1);   // negative cache
    expect(Bun.spawnSync(['find', join(dir, 'incoming'), '-type', 'f']).stdout.toString()).toBe('');
  });

  test('the index survives a restart; idle and over-cap assets go, least recently used first', async () => {
    const gh = fakeGithub();
    const { r, dir } = store({ upstream: gh.url });
    const tool = { repo: 'electron-userland/electron-builder-binaries', tag: 'appimage-12.0.1', file: 'appimage-12.0.1.7z' };
    r.lookup(KEY); r.lookup(tool);
    await r.idle();
    r.save();
    const again = new ReleaseAssets({ dir, upstream: gh.url, maxBytes: 300_000 });
    expect(again.has(KEY) && again.has(tool)).toBe(true);
    again.lookup(tool, Date.now() + 1000);   // the tool is now the most recently used
    expect(again.housekeeping(Date.now() + 2000)).toMatchObject({ evicted: 1, assets: 1 });
    expect(again.has(KEY)).toBe(false);
    expect(again.has(tool)).toBe(true);
    expect(again.housekeeping(Date.now() + 31 * 24 * 3600_000)).toMatchObject({ evicted: 1, assets: 0 });
  });

  test('options left undefined keep their defaults (unset env vars in main.ts)', () => {
    const { r } = store({ upstream: undefined, repos: undefined, maxBytes: undefined });
    const o = (r as unknown as { o: { upstream: string; maxBytes: number } }).o;
    expect(o.upstream).toBe('https://github.com');
    expect(o.maxBytes).toBe(20e9);
    expect(r.parse('electron', 'electron', 'v1', 'a.zip')).not.toBeNull();
  });
});

async function start(upstream: string, on = true) {
  const dir = tmp('rc-releases-');
  const releases = on ? new ReleaseAssets({ dir: join(dir, 'releases'), upstream }) : undefined;
  const rc = createRunnerCache({
    store: { dir: join(dir, 'store') }, urlKey: 'k', verifier: hs256Verifier('s'), resultsUpstream: '', releases,
    bindings: new StaticBindings({ [VM]: binding({ enriched: false }) }),
    clientAddress: (req) => req.headers.get('x-test-vm'),
  });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
  cleanups.push(() => { server.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${server.port}`, releases };
}

/** A request from the runner VM (the harness says which address it comes from). */
const vmFetch = (url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), 'x-test-vm': VM } });

describe('/releases/v1', () => {
  test('runner VMs only; a miss redirects to GitHub, then the file is served with ranges', async () => {
    const gh = fakeGithub();
    const vc = await start(gh.url);
    const path = '/releases/v1/electron/electron/v39.8.10/electron-v39.8.10-linux-x64.zip';
    expect(await (await vmFetch(vc.url + '/releases/v1/ping')).text()).toBe('ok\n');
    const miss = await vmFetch(vc.url + path, { redirect: 'manual' });
    expect(miss.status).toBe(302);
    expect(miss.headers.get('location')).toBe(gh.url + ZIP);
    // A client that follows the redirect gets GitHub's bytes, as before.
    expect(Buffer.from(await (await vmFetch(vc.url + path)).arrayBuffer()).equals(Buffer.from(gh.files.get(ZIP)!))).toBe(true);
    await vc.releases!.idle();
    const hit = await vmFetch(vc.url + path, { redirect: 'manual' });
    expect(hit.status).toBe(200);
    expect(hit.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await hit.arrayBuffer()).equals(Buffer.from(gh.files.get(ZIP)!))).toBe(true);
    // electron-builder downloads in parts.
    const part = await vmFetch(vc.url + path, { headers: { range: 'bytes=1000-1999' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 1000-1999/300000');
    expect(Buffer.from(await part.arrayBuffer()).equals(Buffer.from(gh.files.get(ZIP)!.slice(1000, 2000)))).toBe(true);
    expect((await vmFetch(vc.url + path, { headers: { range: 'bytes=400000-' } })).status).toBe(416);
    expect((await vmFetch(vc.url + path, { method: 'HEAD' })).headers.get('content-length')).toBe('300000');
    // Nothing else is fetched, whatever is asked for.
    for (const p of ['/releases/v1/acme/app/v1/a.zip', '/releases/v1/electron/electron/v1/..%2F..%2Fx', '/releases/v1/electron/electron/v1']) {
      expect((await vmFetch(vc.url + p, { redirect: 'manual' })).status).toBe(404);
    }
    expect((await vmFetch(vc.url + path, { method: 'POST' })).status).toBe(404);
    // electron-builder 26 tool tags carry an @ (7zip@1.0.0): keyed and stored like any versioned tag.
    const tool = await vmFetch(vc.url + '/releases/v1/electron-userland/electron-builder-binaries/7zip@1.0.0/7zip-linux-x64.tar.gz', { redirect: 'manual' });
    expect(tool.status).toBe(302);
    expect(tool.headers.get('location')).toBe(gh.url + '/electron-userland/electron-builder-binaries/releases/download/7zip%401.0.0/7zip-linux-x64.tar.gz');
    // A listed repo's asset the store can't key still reaches GitHub instead of failing the download.
    const odd = await vmFetch(vc.url + '/releases/v1/electron/electron/v1~x/a.zip', { redirect: 'manual' });
    expect(odd.status).toBe(302);
    expect(odd.headers.get('location')).toBe('https://github.com/electron/electron/releases/download/v1~x/a.zip');
  });


  test('not a runner VM: refused, the ping too', async () => {
    const vc = await start('http://127.0.0.1:9');
    expect((await fetch(vc.url + '/releases/v1/ping')).status).toBe(403);
    expect((await fetch(vc.url + '/releases/v1/electron/electron/v1.0.0/a.zip', { headers: { 'x-test-vm': '10.42.0.99' }, redirect: 'manual' })).status).toBe(403);
  });

  test('off: every path answers 404, the ping too', async () => {
    const vc = await start('http://127.0.0.1:9', false);
    expect((await vmFetch(vc.url + '/releases/v1/ping')).status).toBe(404);
    expect((await vmFetch(vc.url + '/releases/v1/electron/electron/v1/a.zip', { redirect: 'manual' })).status).toBe(404);
  });
});
