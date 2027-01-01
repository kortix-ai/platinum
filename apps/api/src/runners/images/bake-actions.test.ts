// Runners: the action archives baked into the image (bake-actions.sh),
// locally: a stand-in serves codeload. A seed is a pinned commit and is
// stored only as a valid action archive; anything else is a warning, and
// the image build goes on (exit 0) even when no seed downloaded.
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACTION_ARCHIVES, ACTION_SEED_ARGS, ACTION_SEEDS, recipe } from './recipe';

const SCRIPT = join(import.meta.dir, 'bake-actions.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const SHA1 = '1'.repeat(40), SHA2 = '2'.repeat(40), SHA3 = '3'.repeat(40), SHA_TWO = '4'.repeat(40), SHA_BAD = '5'.repeat(40), SHA_GONE = '6'.repeat(40);

/** A tar.gz holding the given top-level directories, made with the system tar. */
function tarball(dir: string, tops: string[]) {
  const src = mkdtempSync(join(dir, 'src-'));
  for (const t of tops) { mkdirSync(join(src, t)); writeFileSync(join(src, t, 'action.yml'), 'name: x\n'); }
  const out = join(dir, `${tops.join('-')}.tar.gz`);
  const r = Bun.spawnSync(['tar', '-czf', out, '-C', src, ...tops]);
  if (r.exitCode !== 0) throw new Error('tar failed');
  return readFileSync(out);
}

function exe(path: string, body: string) { writeFileSync(path, body); chmodSync(path, 0o755); }

/**
 * A codeload stand-in, and a bin dir first on PATH whose git records any
 * call (seeds are commits: nothing is resolved). `bsd` adds the BSD/macOS
 * behaviour of stat (no -c) and wc (a padded count).
 */
function setup(o: { bsd?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'ci-bake-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const one = tarball(d, ['actions-checkout-1111']);
  const two = tarball(d, ['a', 'b']);
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      if (p === `/actions/checkout/tar.gz/${SHA1}` || p === `/actions/setup-node/tar.gz/${SHA2}` || p === `/oven-sh/setup-bun/tar.gz/${SHA3}`) return new Response(one);
      if (p === `/two/tops/tar.gz/${SHA_TWO}`) return new Response(two);
      if (p === `/not/gzip/tar.gz/${SHA_BAD}`) return new Response('not an archive');
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  const bin = join(d, 'bin');
  mkdirSync(bin);
  const gitLog = join(d, 'git.log');
  exe(join(bin, 'git'), `#!/bin/bash\necho "$*" >> '${gitLog}'\nexit 1\n`);
  if (o.bsd) {
    const wc = Bun.which('wc');
    if (!wc) throw new Error('no wc');
    exe(join(bin, 'stat'), `#!/bin/bash\necho "stat: illegal option -- c" >&2\nexit 1\n`);
    exe(join(bin, 'wc'), `#!/bin/bash\nset -- $('${wc}' "$@")\nprintf '%8s\\n' "$1"\n`);
  }
  return { d, bin, gitLog, codeload: `http://127.0.0.1:${s.port}` };
}

async function bake(args: string[], o: { bsd?: boolean } = {}) {
  const { d, bin, gitLog, codeload } = setup(o);
  const out = join(d, 'out');
  const p = Bun.spawn(['bash', SCRIPT, out, ...args], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI_BAKE_CODELOAD: codeload, CI_BAKE_GIT_BASE: 'https://example.invalid' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const code = await p.exited;
  return { code, out, bin, gitLog, log: await new Response(p.stdout).text() };
}

test('each seed is stored at its commit, as the runner names it; bad archives and seeds are warnings', async () => {
  const r = await bake([`actions/checkout@${SHA1}`, `actions/setup-node@${SHA2}`, `oven-sh/setup-bun@${SHA3}`, `two/tops@${SHA_TWO}`, `not/gzip@${SHA_BAD}`, `missing/repo@${SHA_GONE}`, 'no-ref']);
  expect(r.code).toBe(0);
  expect(existsSync(join(r.out, `actions_checkout/${SHA1}.tar.gz`))).toBe(true);
  expect(readdirSync(join(r.out, 'actions_setup-node'))).toEqual([`${SHA2}.tar.gz`]);
  expect(existsSync(join(r.out, `oven-sh_setup-bun/${SHA3}.tar.gz`))).toBe(true);
  expect(existsSync(join(r.out, 'two_tops'))).toBe(false);
  expect(existsSync(join(r.out, 'not_gzip'))).toBe(false);
  expect(existsSync(join(r.out, 'missing_repo'))).toBe(false);
  expect(r.log).toContain(`warn: two/tops@${SHA_TWO}`);
  expect(r.log).toContain(`warn: not/gzip@${SHA_BAD}`);
  expect(r.log).toContain(`warn: missing/repo@${SHA_GONE} did not download`);
  expect(r.log).toContain('warn: not owner/repo@<commit sha>: no-ref');
  expect(r.log).toContain('bake-actions: 3 archive(s)');
  expect(r.log).toContain('4 seed(s) skipped');
});

test('a seed already stored (a rerun, or listed twice) counts as stored', async () => {
  const r = await bake([`actions/checkout@${SHA1}`, `actions/checkout@${SHA1}`]);
  expect(r.code).toBe(0);
  expect(r.log).toContain('(already stored)');
  expect(r.log).toContain('bake-actions: 2 archive(s)');
  const again = Bun.spawnSync(['bash', SCRIPT, r.out, `actions/checkout@${SHA1}`], {
    env: { ...process.env, PATH: `${r.bin}:${process.env.PATH}`, CI_BAKE_CODELOAD: 'http://127.0.0.1:9' },
  });
  expect(again.exitCode).toBe(0);
});

// Review finding: the archives are an optimisation, so GitHub being
// unreachable during the build must not fail the image build.
test('no seed downloads at all: logged, skipped, and the build goes on', async () => {
  const r = await bake([`missing/repo@${SHA_GONE}`, `not/gzip@${SHA_BAD}`]);
  expect(r.code).toBe(0);
  expect(existsSync(r.out)).toBe(true);
  expect(readdirSync(r.out)).toEqual([]);
  expect(r.log).toContain(`warn: missing/repo@${SHA_GONE} did not download`);
  expect(r.log).toContain('bake-actions: 0 archive(s), 0 KiB');
  expect(r.log).toContain('2 seed(s) skipped');
});

// Review finding, the blackholed case: when GitHub drops packets instead of
// refusing, each seed waited up to 4 x 120 s (curl --retry 3 --max-time 120),
// so 17 seeds ran far past the host's 45-min build ceiling and the build was
// killed anyway. All downloads now share one budget; the rest are skipped.
test('a codeload that never answers: the download budget bounds the bake, and the build goes on', async () => {
  const d = mkdtempSync(join(tmpdir(), 'ci-bake-hang-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
  cleanups.push(() => s.stop(true));
  const out = join(d, 'out');
  const t0 = Date.now();
  const p = Bun.spawn(['bash', SCRIPT, out, `actions/checkout@${SHA1}`, `actions/setup-node@${SHA2}`, `oven-sh/setup-bun@${SHA3}`], {
    env: { ...process.env, CI_BAKE_CODELOAD: `http://127.0.0.1:${s.port}`, CI_BAKE_BUDGET_S: '2' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const code = await p.exited;
  const log = await new Response(p.stdout).text();
  expect(code).toBe(0);
  expect(Date.now() - t0).toBeLessThan(15_000);
  expect(log).toContain(`warn: oven-sh/setup-bun@${SHA3} skipped: the 2s download budget is spent`);
  expect(log).toContain('bake-actions: 0 archive(s), 0 KiB');
  expect(log).toContain('3 seed(s) skipped');
}, 60_000);

// Review finding: a tag seed made the same recipe bake whatever the tag
// pointed at on build day. Only commits are taken, and nothing is resolved.
test('a tag or branch seed is refused, never resolved', async () => {
  const r = await bake(['actions/checkout@v4', `actions/checkout@${SHA1.slice(0, 12)}`, `actions/checkout@${'ab'.repeat(20).toUpperCase()}`]);
  expect(r.code).toBe(0);
  expect(existsSync(join(r.out, 'actions_checkout'))).toBe(false);
  expect(r.log).toContain('warn: not owner/repo@<commit sha>: actions/checkout@v4');
  expect(r.log).toContain('bake-actions: 0 archive(s)');
  expect(existsSync(r.gitLog)).toBe(false);
});

// Review finding: these archive tests failed on macOS. BSD stat has no -c,
// and BSD wc pads its count ("       1"), which failed the one-top-level
// check and the size sum. The shims reproduce both on Linux.
test('BSD/macOS stat and wc: archives are still stored and counted', async () => {
  const r = await bake([`actions/checkout@${SHA1}`, `two/tops@${SHA_TWO}`], { bsd: true });
  expect(r.code).toBe(0);
  expect(existsSync(join(r.out, `actions_checkout/${SHA1}.tar.gz`))).toBe(true);
  expect(existsSync(join(r.out, 'two_tops'))).toBe(false);
  expect(r.log).toContain('bake-actions: 1 archive(s)');
  expect(r.log).toMatch(/bake-actions: 1 archive\(s\), \d+ KiB/);
});

test('the image bakes the pinned seeds and points the runner at them', () => {
  const steps = recipe('2404').spec.steps as Array<{ op: string; cmd?: string }>;
  const cmd = `/opt/ci/bake-actions.sh ${ACTION_ARCHIVES} ${ACTION_SEEDS.map((s) => `${s.action}@${s.sha}`).join(' ')}`;
  expect(steps.some((s) => s.op === 'run' && s.cmd === cmd)).toBe(true);
  expect(steps.some((s) => s.op === 'run' && !!s.cmd?.includes(`'ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${ACTION_ARCHIVES}'`))).toBe(true);
  expect(ACTION_SEED_ARGS.length).toBe(ACTION_SEEDS.length);
  for (const s of ACTION_SEEDS) {
    expect(s.action).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
    expect(s.tag).toMatch(/^v[0-9]+$/);
    expect(s.sha).toMatch(/^[0-9a-f]{40}$/);
  }
  // One pin per action and tag.
  expect(new Set(ACTION_SEEDS.map((s) => `${s.action}@${s.tag}`)).size).toBe(ACTION_SEEDS.length);
});
