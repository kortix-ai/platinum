// Runners: JavaScript actions' release downloads through the cache, locally:
// the preload (release-redirect.cjs) under node against a stand-in cache and
// a stand-in GitHub, and the Node wrapper (release-redirect-node.c) built
// with its paths pointed at a temporary directory.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PRELOAD = join(import.meta.dir, 'release-redirect.cjs');
const NODE = Bun.which('node');
const CC = Bun.which('cc');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'ci-release-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The cache: has /releases/v1/oven-sh/bun/bun-v1.2.3/bun.zip; anything else is a miss (302). */
function servers() {
  const cacheHits: string[] = [];
  const cache = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      cacheHits.push(p);
      if (p === '/releases/v1/oven-sh/bun/bun-v1.2.3/bun.zip') return new Response('from the cache');
      return new Response(null, { status: 302, headers: { location: 'https://github.com/' } });
    },
  });
  const github = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('from GitHub') });
  cleanups.push(() => { cache.stop(true); github.stop(true); });
  return { cache: `http://127.0.0.1:${cache.port}`, github: `http://127.0.0.1:${github.port}`, cacheHits };
}

async function download(cfg: object, url: string, o: { env?: Record<string, string>; how?: 'fetch' | 'http'; headers?: Record<string, string> } = {}) {
  const d = tempDir();
  writeFileSync(join(d, 'cfg.json'), JSON.stringify(cfg));
  const js = o.how === 'http'
    ? `require('http').get(${JSON.stringify(url)}, { headers: ${JSON.stringify(o.headers ?? {})} }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => process.stdout.write(b)); })`
    : `fetch(${JSON.stringify(url)}, { headers: ${JSON.stringify(o.headers ?? {})} }).then(r => r.text()).then(t => process.stdout.write(t))`;
  const p = Bun.spawn([NODE!, '--require', PRELOAD, '-e', js], {
    env: { PATH: process.env.PATH ?? '', CI_RELEASE_REDIRECT_CONFIG: join(d, 'cfg.json'), ...o.env }, stdout: 'pipe', stderr: 'pipe',
  });
  const [out] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return out;
}

describe.skipIf(!NODE)('release-redirect.cjs, under node', () => {
  test('a listed repository\'s versioned asset comes from the cache, by fetch() and by http; a miss from GitHub', async () => {
    const s = servers();
    const cfg = { url: s.cache, repos: ['oven-sh/bun'], origin: s.github };
    for (const how of ['fetch', 'http'] as const) {
      expect(await download(cfg, `${s.github}/oven-sh/bun/releases/download/bun-v1.2.3/bun.zip`, { how })).toBe('from the cache');
      expect(await download(cfg, `${s.github}/oven-sh/bun/releases/download/bun-v1.2.3/other.zip`, { how })).toBe('from GitHub');
    }
    expect(s.cacheHits).toContain('/releases/v1/oven-sh/bun/bun-v1.2.3/bun.zip');
  });

  test('left alone: unlisted repositories, moving tags, credentials, other paths, CI_RELEASE_REDIRECT=0', async () => {
    const s = servers();
    const cfg = { url: s.cache, repos: ['oven-sh/bun'], origin: s.github };
    const asset = `${s.github}/oven-sh/bun/releases/download/bun-v1.2.3/bun.zip`;
    expect(await download(cfg, `${s.github}/other/repo/releases/download/v1.2.3/bun.zip`)).toBe('from GitHub');
    expect(await download(cfg, `${s.github}/oven-sh/bun/releases/download/canary/bun.zip`)).toBe('from GitHub');
    expect(await download(cfg, asset, { headers: { authorization: 'token x' } })).toBe('from GitHub');
    expect(await download(cfg, `${s.github}/oven-sh/bun/archive/v1.2.3.zip`)).toBe('from GitHub');
    expect(await download(cfg, asset, { env: { CI_RELEASE_REDIRECT: '0' } })).toBe('from GitHub');
    expect(s.cacheHits).toEqual([]);
  });

  test('the cache down: the download comes from GitHub all the same', async () => {
    const s = servers();
    const cfg = { url: 'http://127.0.0.1:9', repos: ['oven-sh/bun'], origin: s.github };
    expect(await download(cfg, `${s.github}/oven-sh/bun/releases/download/bun-v1.2.3/bun.zip`)).toBe('from GitHub');
  });
});

describe.skipIf(!CC)('release-redirect-node.c', () => {
  /** The wrapper built with its preload and config under `d`, and a node.real that prints how it was started. */
  function wrapper(d: string) {
    const bin = join(d, 'node');
    const r = Bun.spawnSync([CC!, '-O2', `-DPRELOAD="${join(d, 'preload.cjs')}"`, `-DCONFIG="${join(d, 'cfg.json')}"`, '-o', bin, join(import.meta.dir, 'release-redirect-node.c')]);
    expect(r.stderr.toString()).toBe('');
    writeFileSync(`${bin}.real`, '#!/bin/sh\nprintf "%s\\n" "$@"\necho "config=${CI_RELEASE_REDIRECT_CONFIG:-none}"\necho "input=${INPUT_X:-}"\n');
    chmodSync(`${bin}.real`, 0o755);
    return bin;
  }

  test('with the preload and its config: node.real gets --require and the config; arguments and environment kept', () => {
    const d = tempDir();
    const bin = wrapper(d);
    writeFileSync(join(d, 'preload.cjs'), '');
    writeFileSync(join(d, 'cfg.json'), '{}');
    const r = Bun.spawnSync([bin, 'main.js', '--flag'], { env: { INPUT_X: 'kept' } });
    expect(r.stdout.toString()).toBe(`--require\n${join(d, 'preload.cjs')}\nmain.js\n--flag\nconfig=${join(d, 'cfg.json')}\ninput=kept\n`);
  });

  test('no config (a container job), or CI_RELEASE_REDIRECT=0: plain node.real', () => {
    const d = tempDir();
    const bin = wrapper(d);
    writeFileSync(join(d, 'preload.cjs'), '');
    expect(Bun.spawnSync([bin, 'main.js']).stdout.toString()).toBe('main.js\nconfig=none\ninput=\n');
    writeFileSync(join(d, 'cfg.json'), '{}');
    expect(Bun.spawnSync([bin, 'main.js'], { env: { CI_RELEASE_REDIRECT: '0' } }).stdout.toString()).toBe('main.js\nconfig=none\ninput=\n');
  });
});
