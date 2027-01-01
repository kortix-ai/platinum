// Protocol conformance: the REAL @actions/cache npm package (Node, exactly as
// actions/cache and setup-* bundle it) against the runner cache on localhost,
// the cache's address being the job's results URL. Covers the JSON Twirp
// client, the Azure SDK upload (single shot and staged blocks + blocklist)
// and the plain HTTP download.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acPr, acPush, binding, FORK_REPO, mintToken, OTHER_ORG, REPO, startStack, tmp, VM_MAIN, type Stack } from './helpers.ts';
import { makeLargeFile, makeSmallFiles, toolkit, treeHash } from './toolkit.ts';

let s: Stack;
let work: string;
const ws = (name: string) => { const d = join(work, name); mkdirSync(d, { recursive: true }); return d; };

beforeAll(async () => {
  s = await startStack();
  work = tmp('runner-cache-conf-');
});
afterAll(async () => { await s.stop(); rmSync(work, { recursive: true, force: true }); });

async function run(vm: string, token: string, args: string[], cwd: string, ref = 'refs/heads/main') {
  s.setVm(vm);
  const r = await toolkit({ url: s.url, token, ref, cwd, tmp: ws(`tmp-${Math.random().toString(36).slice(2)}`), args });
  if (r.code !== 0) console.error(r.stdout, r.stderr);
  return r;
}

describe('real @actions/cache against the runner cache', () => {
  let main: string, feat: string, src: string, hash: string;

  beforeAll(async () => {
    main = await mintToken({ ac: acPush('main') });
    feat = await mintToken({ ac: acPush('feat') });
    src = ws('src');
    makeSmallFiles(join(src, 'store'), 3_000_000);
    writeFileSync(join(src, 'store', 'README'), 'pnpm-store-like');
    hash = treeHash(join(src, 'store'));
  });

  test('toolkit sees the service (v2, ACTIONS_RESULTS_URL)', async () => {
    const r = await run(VM_MAIN, main, ['available', '-'], src);
    expect(r.json.available).toBe(true);
  });

  test('save a directory, then restore it byte-identical (cache-hit)', async () => {
    const save = await run(VM_MAIN, main, ['save', 'pnpm-linux-abc', 'store'], src);
    expect(save.json.saved).toBe(true);
    expect(s.rc.metrics.get('single_shot_total')).toBe(1); // < 128 MiB: one PUT BlockBlob
    const dst = ws('dst1');
    const r = await run(VM_MAIN, main, ['restore', 'pnpm-linux-abc', '-', 'store'], dst);
    expect(r.json).toMatchObject({ matchedKey: 'pnpm-linux-abc', hit: true });
    expect(treeHash(join(dst, 'store'))).toBe(hash);
  });

  test('restore-keys: primary misses, the prefix restore key hits (cache-hit=false)', async () => {
    const dst = ws('dst2');
    const r = await run(VM_MAIN, main, ['restore', 'pnpm-linux-zzz', 'pnpm-linux-,pnpm-', 'store'], dst);
    expect(r.json).toMatchObject({ matchedKey: 'pnpm-linux-abc', hit: false });
    expect(treeHash(join(dst, 'store'))).toBe(hash);
  });

  test('cross-branch: a feature branch restores main\'s cache; main never sees the feature branch\'s', async () => {
    const dst = ws('dst3');
    const r = await run(VM_MAIN, feat, ['restore', 'pnpm-linux-abc', '-', 'store'], dst, 'refs/heads/feat');
    expect(r.json.hit).toBe(true);
    expect(treeHash(join(dst, 'store'))).toBe(hash);
    const fsrc = ws('fsrc');
    cpSync(join(src, 'store'), join(fsrc, 'store'), { recursive: true });
    writeFileSync(join(fsrc, 'store', 'feat-only'), 'f');
    expect((await run(VM_MAIN, feat, ['save', 'feat-key', 'store'], fsrc, 'refs/heads/feat')).json.saved).toBe(true);
    expect((await run(VM_MAIN, main, ['restore', 'feat-key', '-', 'store'], ws('dst4'))).json.matchedKey).toBeNull();
    expect((await run(VM_MAIN, feat, ['restore', 'feat-key', '-', 'store'], ws('dst5'), 'refs/heads/feat')).json.hit).toBe(true);
  });

  test('immutable key: a second save is refused and the job continues', async () => {
    const r = await run(VM_MAIN, main, ['save', 'pnpm-linux-abc', 'store'], src);
    expect(r.code).toBe(0);
    expect(r.continued).toBe(true);
    expect(r.json.saved).toBe(false);
    expect(r.stdout).toContain('another job may be creating this cache');
  });

  test('fork PR: saves land in the PR scope; main misses; the PR reads main', async () => {
    s.bindings.set('10.42.0.11', binding({ event: 'pull_request', headRepoId: FORK_REPO }));
    const pr = await mintToken({ ac: acPr(42) });
    const psrc = ws('psrc');
    mkdirSync(join(psrc, 'store'));
    writeFileSync(join(psrc, 'store', 'evil'), 'poison');
    expect((await run('10.42.0.11', pr, ['save', 'pr-poison', 'store'], psrc, 'refs/pull/42/merge')).json.saved).toBe(true);
    expect((await run(VM_MAIN, main, ['restore', 'pr-poison', '-', 'store'], ws('dst6'))).json.matchedKey).toBeNull();
    const fromMain = await run('10.42.0.11', pr, ['restore', 'pnpm-linux-abc', '-', 'store'], ws('dst7'), 'refs/pull/42/merge');
    expect(fromMain.json.hit).toBe(true);
  });

  test('pull_request_target with a main-write token: save denied with a warning, job continues', async () => {
    s.bindings.set('10.42.0.12', binding({ event: 'pull_request_target', headRepoId: REPO }));
    const r = await run('10.42.0.12', main, ['save', 'prt-key', 'store'], src);
    expect(r.code).toBe(0);
    expect(r.json.saved).toBe(false);
    expect(r.stdout).toContain('cache write denied');
    expect((await run(VM_MAIN, main, ['restore', 'prt-key', '-', 'store'], ws('dst8'))).json.matchedKey).toBeNull();
  });

  test('another org running the same repository never sees this org\'s entries', async () => {
    s.bindings.set('10.42.0.13', binding({ orgId: OTHER_ORG }));
    const r = await run('10.42.0.13', main, ['restore', 'pnpm-linux-abc', 'pnpm-', 'store'], ws('dst9'));
    expect(r.code).toBe(0);
    expect(r.json.matchedKey).toBeNull();
  });

  test('a sandbox that is not a runner VM gets no cache, and the job continues', async () => {
    const r = await run('10.42.0.99', main, ['restore', 'pnpm-linux-abc', '-', 'store'], ws('dst10'));
    expect(r.code).toBe(0);
    expect(r.json.matchedKey).toBeNull();
  });

  test('large incompressible file (>128 MiB): Azure SDK staged blocks + blocklist, byte-identical restore', async () => {
    const big = ws('big');
    makeLargeFile(join(big, 'data'), 200 * 1024 * 1024);
    const h = treeHash(join(big, 'data'));
    const save = await run(VM_MAIN, main, ['save', 'big-200m', 'data'], big);
    expect(save.json.saved).toBe(true);
    expect(s.rc.metrics.get('blocks_staged_total')).toBeGreaterThanOrEqual(4); // 200 MiB / 64 MiB blocks
    expect(s.rc.metrics.get('blocklists_total')).toBe(1);
    expect(s.rc.store.stats.positionalCommits).toBe(1); // the SDK's block ids took the no-copy path
    const dst = ws('bigdst');
    const r = await run(VM_MAIN, main, ['restore', 'big-200m', '-', 'data'], dst);
    expect(r.json.hit).toBe(true);
    expect(treeHash(join(dst, 'data'))).toBe(h);
    rmSync(big, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  }, 180_000);
});
