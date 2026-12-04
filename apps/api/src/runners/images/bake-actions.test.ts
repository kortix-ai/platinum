// Runners: the action archives baked into the image (bake-actions.sh),
// locally: a stub git answers ls-remote and a stand-in serves codeload.
// A ref is stored at the commit it names (an annotated tag's peeled commit),
// only as a valid action archive; anything else is a warning.
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ACTION_ARCHIVES, ACTION_SEEDS, recipe } from './recipe';

const SCRIPT = join(import.meta.dir, 'bake-actions.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const SHA_TAG = '1'.repeat(40), SHA_PEELED = '2'.repeat(40), SHA_BRANCH = '3'.repeat(40), SHA_TWO = '4'.repeat(40), SHA_BAD = '5'.repeat(40);

/** A tar.gz holding the given top-level directories, made with the system tar. */
function tarball(dir: string, tops: string[]) {
  const src = mkdtempSync(join(dir, 'src-'));
  for (const t of tops) { mkdirSync(join(src, t)); writeFileSync(join(src, t, 'action.yml'), 'name: x\n'); }
  const out = join(dir, `${tops.join('-')}.tar.gz`);
  const r = Bun.spawnSync(['tar', '-czf', out, '-C', src, ...tops]);
  if (r.exitCode !== 0) throw new Error('tar failed');
  return readFileSync(out);
}

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'ci-bake-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const one = tarball(d, ['actions-checkout-1111']);
  const two = tarball(d, ['a', 'b']);
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      if (p === `/actions/checkout/tar.gz/${SHA_TAG}` || p === `/actions/setup-node/tar.gz/${SHA_PEELED}` || p === `/oven-sh/setup-bun/tar.gz/${SHA_BRANCH}`) return new Response(one);
      if (p === `/two/tops/tar.gz/${SHA_TWO}`) return new Response(two);
      if (p === `/not/gzip/tar.gz/${SHA_BAD}`) return new Response('not an archive');
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  // ls-remote answers per repository: a lightweight tag, an annotated tag and its peeled line, a branch.
  const bin = join(d, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/bash
[ "$1" = ls-remote ] || exit 1
case "$2" in
  */actions/checkout) printf '%s\\trefs/tags/v4\\n' ${SHA_TAG} ;;
  */actions/setup-node) printf '%s\\trefs/tags/v4\\n%s\\trefs/tags/v4^{}\\n' ${'9'.repeat(40)} ${SHA_PEELED} ;;
  */oven-sh/setup-bun) printf '%s\\trefs/heads/main\\n' ${SHA_BRANCH} ;;
  */two/tops) printf '%s\\trefs/tags/v1\\n' ${SHA_TWO} ;;
  */not/gzip) printf '%s\\trefs/tags/v1\\n' ${SHA_BAD} ;;
esac
exit 0
`);
  chmodSync(join(bin, 'git'), 0o755);
  return { d, bin, codeload: `http://127.0.0.1:${s.port}` };
}

async function bake(args: string[]) {
  const { d, bin, codeload } = setup();
  const out = join(d, 'out');
  const p = Bun.spawn(['bash', SCRIPT, out, ...args], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI_BAKE_CODELOAD: codeload, CI_BAKE_GIT_BASE: 'https://example.invalid' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const code = await p.exited;
  return { code, out, bin, log: await new Response(p.stdout).text() };
}

test('each ref is stored at its commit, as the runner names it; bad archives and refs are warnings', async () => {
  const r = await bake(['actions/checkout@v4', 'actions/setup-node@v4', 'oven-sh/setup-bun@main', 'two/tops@v1', 'not/gzip@v1', 'missing/repo@v1', 'no-ref']);
  expect(r.code).toBe(0);
  expect(existsSync(join(r.out, `actions_checkout/${SHA_TAG}.tar.gz`))).toBe(true);
  // The annotated tag's peeled commit, which is what the runner resolves.
  expect(readdirSync(join(r.out, 'actions_setup-node'))).toEqual([`${SHA_PEELED}.tar.gz`]);
  expect(existsSync(join(r.out, `oven-sh_setup-bun/${SHA_BRANCH}.tar.gz`))).toBe(true);
  expect(existsSync(join(r.out, 'two_tops'))).toBe(false);
  expect(existsSync(join(r.out, 'not_gzip'))).toBe(false);
  expect(r.log).toContain('warn: two/tops@v1');
  expect(r.log).toContain('warn: not/gzip@v1');
  expect(r.log).toContain('warn: missing/repo@v1 did not resolve');
  expect(r.log).toContain('warn: not owner/repo@ref: no-ref');
  expect(r.log).toContain('bake-actions: 3 archive(s)');
});

test('a seed already stored (a rerun, or two refs at one commit) counts as stored', async () => {
  const r = await bake(['actions/checkout@v4', 'actions/checkout@v4']);
  expect(r.code).toBe(0);
  expect(r.log).toContain('(already stored)');
  expect(r.log).toContain('bake-actions: 2 archive(s)');
  const again = Bun.spawnSync(['bash', SCRIPT, r.out, 'actions/checkout@v4'], {
    env: { ...process.env, PATH: `${r.bin}:${process.env.PATH}`, CI_BAKE_CODELOAD: 'http://127.0.0.1:9', CI_BAKE_GIT_BASE: 'https://example.invalid' },
  });
  expect(again.exitCode).toBe(0);
});

test('nothing stored at all fails the build', async () => {
  const r = await bake(['missing/repo@v1']);
  expect(r.code).not.toBe(0);
});

test('the image bakes the seeds and points the runner at them', () => {
  const steps = recipe('2404').spec.steps as Array<{ op: string; cmd?: string }>;
  expect(steps.some((s) => s.op === 'run' && s.cmd === `/opt/ci/bake-actions.sh ${ACTION_ARCHIVES} ${ACTION_SEEDS.join(' ')}`)).toBe(true);
  expect(steps.some((s) => s.op === 'run' && !!s.cmd?.includes(`'ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${ACTION_ARCHIVES}'`))).toBe(true);
  for (const s of ACTION_SEEDS) expect(s).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+@v[0-9]+$/);
});
