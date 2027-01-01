// Runners: the action archive and release caches (run-job.actions.sh),
// locally: the script under a temporary root against a stand-in for the
// runner cache. Archives land whole or not at all; what the runner resolves
// is reported back; Electron's mirrors and the Node wrappers for JavaScript
// actions only when the cache answers for them.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const SCRIPT = join(import.meta.dir, 'run-job.actions.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const SHA1 = 'a'.repeat(40), SHA2 = 'b'.repeat(40), SHA3 = 'c'.repeat(40);
const GOOD = gzipSync(Buffer.from('an action'));

function fakeCache(o: { manifest?: string | null; releases?: boolean; repos?: string } = {}) {
  const reports: string[] = [];
  const seen: string[] = [];
  const manifest = o.manifest === undefined
    ? ['runner-actions 1', `archive actions_checkout/${SHA1}.tar.gz ${GOOD.length}`, `archive actions_setup-node/${SHA2}.tar.gz 999`,
      `archive ../evil/${SHA3}.tar.gz 1`, 'junk line'].join('\n') + '\n'
    : o.manifest;
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(r) {
      const p = new URL(r.url).pathname;
      seen.push(`${r.method} ${p}`);
      if (p === '/actions/v1/manifest') return manifest === null ? new Response('no', { status: 404 }) : new Response(manifest);
      if (p === `/actions/v1/archive/actions_checkout/${SHA1}.tar.gz`) return new Response(GOOD);
      // Not the size the manifest says: refused.
      if (p === `/actions/v1/archive/actions_setup-node/${SHA2}.tar.gz`) return new Response(GOOD);
      if (p === '/actions/v1/report' && r.method === 'POST') { reports.push(await r.text()); return new Response('ok'); }
      if (o.releases && p === '/releases/v1/ping') return new Response('ok');
      if (o.releases && p === '/releases/v1/repos') return new Response(o.repos ?? 'oven-sh/bun\nnot a repo!\n');
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/`, reports, seen };
}

function vmRoot(o: { wrapper?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-actions-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const d of ['home/runner/actions-runner/_diag', 'home/runner/actions-runner/externals/node20/bin', 'home/runner/actions-runner/externals/node24/bin', 'opt/ci']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'home/runner/actions-runner/.env'), 'KEEP=1\n');
  for (const n of ['node20', 'node24']) writeFileSync(join(root, `home/runner/actions-runner/externals/${n}/bin/node`), `the runner's ${n}`);
  if (o.wrapper) {
    writeFileSync(join(root, 'opt/ci/release-redirect-node'), '#!/bin/sh\necho wrapper\n');
    chmodSync(join(root, 'opt/ci/release-redirect-node'), 0o755);
    writeFileSync(join(root, 'opt/ci/release-redirect.cjs'), '// preload\n');
  }
  return root;
}

/** Source the script (asynchronously: the stand-in cache answers from this process). */
// The test's own environment minus what the script reads: a CI runner that
// already sets a mirror or a cache switch would otherwise decide the result.
const hostEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !/^(ELECTRON_|CI_|https?_proxy$|HTTPS?_PROXY$|no_proxy$|NO_PROXY$)/.test(k)));

async function source(root: string, env: Record<string, string>) {
  const p = Bun.spawn(['bash', '-c', `. "${SCRIPT}"; echo "flags=\${CI_ACTION_CACHE:-}\${CI_RELEASE_CACHE:-}\${CI_RELEASE_REDIRECT:-}"`], {
    env: { ...hostEnv(), RUN_JOB_ROOT: root, CI_ACTIONS_WATCH_S: '3', CI_ACTIONS_POLL_S: '0.2', ...env }, stdout: 'pipe', stderr: 'pipe',
  });
  // Not waiting for the pipes to close: the background download keeps them open.
  await p.exited;
  const [out, err] = await Promise.all([readSome(p.stdout), readSome(p.stderr)]);
  return { out, err, env: readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8') };
}

/** What a pipe holds now (a background child of the script may keep it open). */
async function readSome(s: ReadableStream<Uint8Array>) {
  const r = s.getReader();
  let text = '';
  for (;;) {
    const x = await Promise.race([r.read(), Bun.sleep(200).then(() => null)]);
    if (!x || x.done) break;
    text += new TextDecoder().decode(x.value);
  }
  r.releaseLock();
  return text;
}

async function until(f: () => boolean, ms = 5000) {
  for (let t = 0; t < ms && !f(); t += 25) await Bun.sleep(25);
  return f();
}

describe('run-job.actions.sh: action archives', () => {
  test('the runner gets the archive directory; checked archives land, others do not; resolved actions are reported once', async () => {
    const cache = fakeCache();
    const root = vmRoot();
    const r = await source(root, { CI_ACTION_CACHE: '1', CI_CACHE_URL: cache.url });
    expect(r.out).toContain('flags=\n');
    const dir = join(root, 'var/lib/ci/actions');
    expect(r.env).toBe(`KEEP=1\nACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${dir}\n`);
    expect(await until(() => existsSync(join(root, 'var/lib/ci/actions.done')))).toBe(true);
    expect(readFileSync(join(root, 'var/lib/ci/actions.done'), 'utf8')).toMatch(/^1 archives \(0 KiB\) in [0-9.]+s\n$/);
    expect(readFileSync(join(dir, `actions_checkout/${SHA1}.tar.gz`))).toEqual(GOOD);
    expect(existsSync(join(dir, `actions_setup-node/${SHA2}.tar.gz`))).toBe(false);
    expect(cache.seen.some((s) => s.includes('evil'))).toBe(false);
    // The runner's log names what it resolves; each pair goes to the cache once.
    const log = (sha: string, a: string) => `[2026-11-25 10:00:00Z INFO] Check if action archive '${a}@${sha}' already exists in cache directory '${dir}'\n`;
    writeFileSync(join(root, 'home/runner/actions-runner/_diag/Worker_20261125.log'), log(SHA1, 'actions/checkout') + log(SHA2, 'actions/setup-node') + log(SHA1, 'actions/checkout'));
    expect(await until(() => cache.reports.length > 0)).toBe(true);
    expect(cache.reports[0]).toBe(`actions/checkout ${SHA1}\nactions/setup-node ${SHA2}\n`);
    await Bun.sleep(600);
    expect(cache.reports).toHaveLength(1);
  });

  test('no manifest: an empty directory, and the runner downloads from GitHub as before', async () => {
    const root = vmRoot();
    await source(root, { CI_ACTION_CACHE: '1', CI_CACHE_URL: fakeCache({ manifest: null }).url });
    expect(await until(() => existsSync(join(root, 'var/lib/ci/actions.done')))).toBe(true);
    expect(readFileSync(join(root, 'var/lib/ci/actions.done'), 'utf8')).toMatch(/^0 archives/);
    expect(readFileSync(join(root, 'var/log/ci-actions.log'), 'utf8')).toContain('action cache: no manifest');
  });

  test("the image's baked archives are in the directory from the start; the cache's land beside them", async () => {
    const cache = fakeCache();
    const root = vmRoot();
    mkdirSync(join(root, 'opt/ci/action-archives/oven-sh_setup-bun'), { recursive: true });
    writeFileSync(join(root, `opt/ci/action-archives/oven-sh_setup-bun/${SHA3}.tar.gz`), GOOD);
    await source(root, { CI_ACTION_CACHE: '1', CI_CACHE_URL: cache.url });
    const dir = join(root, 'var/lib/ci/actions');
    expect(readFileSync(join(dir, `oven-sh_setup-bun/${SHA3}.tar.gz`))).toEqual(GOOD);
    expect(await until(() => existsSync(join(root, 'var/lib/ci/actions.done')))).toBe(true);
    expect(readFileSync(join(dir, `actions_checkout/${SHA1}.tar.gz`))).toEqual(GOOD);
    // The image's copy is untouched.
    expect(readFileSync(join(root, `opt/ci/action-archives/oven-sh_setup-bun/${SHA3}.tar.gz`))).toEqual(GOOD);
  });

  test('off, or no runner cache: nothing changes', async () => {
    for (const env of [{ CI_CACHE_URL: 'http://127.0.0.1:9/' }, { CI_ACTION_CACHE: '1' }] as Record<string, string>[]) {
      const root = vmRoot();
      expect((await source(root, env)).env).toBe('KEEP=1\n');
      expect(existsSync(join(root, 'var/lib/ci/actions'))).toBe(false);
    }
  });
});

describe('run-job.actions.sh: release downloads', () => {
  test('Electron mirrors through the cache, unless the job set its own', async () => {
    const cache = fakeCache({ releases: true, manifest: null });
    const url = cache.url.replace(/\/$/, '');
    const r = await source(vmRoot(), { CI_RELEASE_CACHE: '1', CI_CACHE_URL: cache.url });
    expect(r.env).toBe(`KEEP=1\nELECTRON_MIRROR=${url}/releases/v1/electron/electron/\n`
      + `ELECTRON_BUILDER_BINARIES_MIRROR=${url}/releases/v1/electron-userland/electron-builder-binaries/\nELECTRON_BUILDER_BINARIES_ALLOW_HTTP=true\n`);
    const own = vmRoot();
    writeFileSync(join(own, 'home/runner/actions-runner/.env'), 'ELECTRON_MIRROR=https://mine/\n');
    expect((await source(own, { CI_RELEASE_CACHE: '1', CI_CACHE_URL: cache.url })).env).not.toContain('releases/v1/electron/electron');
  });

  test('the redirect: each runner Node becomes the wrapper, with the listed repositories in its config', async () => {
    const cache = fakeCache({ releases: true, manifest: null });
    const root = vmRoot({ wrapper: true });
    const r = await source(root, { CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_CACHE_URL: cache.url });
    expect(r.err).toContain('(2 Node wrappers)');
    expect(JSON.parse(readFileSync(join(root, 'etc/ci/release-redirect.json'), 'utf8'))).toEqual({ url: cache.url.replace(/\/$/, ''), repos: ['oven-sh/bun'] });
    for (const n of ['node20', 'node24']) {
      const bin = join(root, `home/runner/actions-runner/externals/${n}/bin/node`);
      expect(readFileSync(`${bin}.real`, 'utf8')).toBe(`the runner's ${n}`);
      expect(readFileSync(bin, 'utf8')).toContain('echo wrapper');
    }
    // Run twice (a second job on the same disk never happens, but): the real Node is never wrapped twice.
    await source(root, { CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_CACHE_URL: cache.url });
    expect(readFileSync(join(root, 'home/runner/actions-runner/externals/node20/bin/node.real'), 'utf8')).toBe("the runner's node20");
  });

  test('no release cache, no wrapper in the template, or https: the runner\'s Node untouched', async () => {
    const cases: Array<[Record<string, string>, boolean]> = [
      [{ CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_CACHE_URL: fakeCache({ manifest: null }).url }, true],
      [{ CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_CACHE_URL: fakeCache({ releases: true, manifest: null }).url }, false],
      [{ CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_CACHE_URL: 'https://127.0.0.1:9/' }, true],
    ];
    for (const [env, wrapper] of cases) {
      const root = vmRoot({ wrapper });
      await source(root, env);
      expect(existsSync(join(root, 'home/runner/actions-runner/externals/node20/bin/node.real'))).toBe(false);
      expect(existsSync(join(root, 'etc/ci/release-redirect.json'))).toBe(false);
    }
  });
});
