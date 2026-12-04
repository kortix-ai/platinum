// Runners: the git warm cache (run-job.git.sh), locally: the script under a
// temporary root against a stand-in for the runner cache that serves a real
// repository's packs, then a checkout made the way actions/checkout makes
// one (git init with the runner's GIT_TEMPLATE_DIR, then a fetch).
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'run-job.git.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function tempDir(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const sh = (cmd: string, cwd: string, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(['bash', '-c', cmd], {
    cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env },
  });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};

/** sh, without blocking this process: the hook talks to the stand-in cache served from here. */
async function hook(base: string, cwd: string, env: Record<string, string>): Promise<string> {
  const p = Bun.spawn(['bash', `${base}/job-started.sh`], { cwd, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`job-started.sh: ${err}`);
  return out.trim();
}

/** A repository with two commits on main, repacked into one pack: what the cache would mirror. */
function sourceRepo() {
  const src = tempDir('ci-git-src-');
  sh('git init -q -b main . && echo one > a && git add a && git commit -qm one && echo two > b && git add b && git commit -qm two && git repack -qad', src);
  const packDir = join(src, '.git/objects/pack');
  const packs = readdirSync(packDir).filter((f) => /^pack-[0-9a-f]+\.(pack|idx)$/.test(f));
  const head = sh('git rev-parse HEAD', src);
  return { src, packDir, packs, head };
}

/** The runner cache's /git/v1: a manifest, then each pack. `manifest: null` answers 404. */
function fakeCache(repo: ReturnType<typeof sourceRepo>, o: { manifest?: string | null } = {}) {
  const lines = ['runner-git-mirror 1', ...repo.packs.map((f) => `pack ${f} ${statSync(join(repo.packDir, f)).size}`), `ref ${repo.head} refs/heads/main`, 'ref nothex refs/heads/bad'];
  const manifest = o.manifest === undefined ? lines.join('\n') + '\n' : o.manifest;
  const seen: string[] = [], queries: string[] = [];
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      seen.push(p);
      queries.push(new URL(r.url).search);
      if (p === '/git/v1/manifest') return manifest === null ? new Response('no', { status: 404 }) : new Response(manifest);
      const m = /^\/git\/v1\/pack\/(pack-[0-9a-f]+\.(pack|idx))$/.exec(p);
      if (m && repo.packs.includes(m[1]!)) return new Response(Bun.file(join(repo.packDir, m[1]!)));
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/`, seen, queries };
}

/** Source the script under a temporary root; wait for the background download to write `done`. */
async function setup(env: Record<string, string>) {
  const root = tempDir('ci-git-root-');
  sh('mkdir -p home/runner/actions-runner && printf "KEEP=1\\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\\n" > home/runner/actions-runner/.env', root);
  const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; echo "mirror=\${CI_GIT_MIRROR:-unset}"`], { env: { ...process.env, RUN_JOB_ROOT: root, ...env } });
  const base = join(root, 'var/lib/ci/git');
  // An organization runner's mirror comes in the job-started hook, never at boot.
  for (let i = 0; i < 200 && env.CI_GIT_MIRROR !== 'job' && existsSync(base) && !existsSync(join(base, 'done')); i++) await Bun.sleep(25);
  return { root, base, out: r.stdout.toString() + r.stderr.toString(), env: readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8') };
}

describe('run-job.git.sh', () => {
  test('mirror in; a checkout borrows it and ends up self-contained', async () => {
    const repo = sourceRepo();
    const cache = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: '1', CI_CACHE_URL: cache.url });
    // The switch is for this script only.
    expect(v.out).toContain('mirror=unset');
    expect(readFileSync(join(v.base, 'done'), 'utf8')).toMatch(/^1 refs, 2 packs \(0 MiB\) in [0-9.]+s\n$/);
    expect(cache.seen[0]).toBe('/git/v1/manifest');
    const tpl = join(v.base, 'template');
    // The runner gets the template and the job-started hook, which chains the one it replaced.
    expect(v.env).toContain(`GIT_TEMPLATE_DIR=${tpl}\n`);
    expect(v.env).toContain(`ACTIONS_RUNNER_HOOK_JOB_STARTED=${v.base}/job-started.sh\n`);
    expect(v.env).not.toContain('/opt/prev.sh');
    expect(v.env).toStartWith('KEEP=1\n');
    const hook = readFileSync(join(v.base, 'job-started.sh'), 'utf8');
    expect(hook).toContain("prev='/opt/prev.sh'");
    expect(sh(`bash "${v.base}/job-started.sh"`, v.root)).toMatch(/^Git warm cache: 1 refs, 2 packs/);
    // Only well-formed refs land, and only once their packs are in.
    const mirror = join(v.base, 'mirror.git');
    expect(readFileSync(join(mirror, 'packed-refs'), 'utf8')).toBe(`# pack-refs with: sorted\n${repo.head} refs/heads/main\n`);
    expect(readdirSync(join(mirror, 'objects/pack')).sort()).toEqual([...repo.packs].sort());
    // The checkout: git init with the template, then fetch.
    const work = tempDir('ci-git-work-');
    sh('git init -q .', work, { GIT_TEMPLATE_DIR: tpl });
    expect(readFileSync(join(work, '.git/objects/info/alternates'), 'utf8')).toBe(`${mirror}/objects\n`);
    sh(`git fetch -q "${repo.src}" main:refs/remotes/origin/main`, work, { GIT_TEMPLATE_DIR: tpl });
    // The hook hardlinked the packs, dropped the alternate and itself, and stripped the template.
    expect(existsSync(join(work, '.git/objects/info/alternates'))).toBe(false);
    expect(existsSync(join(work, '.git/hooks/reference-transaction'))).toBe(false);
    expect(readdirSync(join(work, '.git/objects/pack')).filter((f) => repo.packs.includes(f)).sort()).toEqual([...repo.packs].sort());
    expect(existsSync(join(tpl, 'objects/info/alternates'))).toBe(false);
    expect(existsSync(join(tpl, 'hooks/reference-transaction'))).toBe(false);
    sh('git fsck --no-progress --connectivity-only', work);
    expect(sh('git rev-parse refs/remotes/origin/main', work)).toBe(repo.head);
    // A later git init in the job is an ordinary repository.
    const later = tempDir('ci-git-later-');
    sh('git init -q .', later, { GIT_TEMPLATE_DIR: tpl });
    expect(existsSync(join(later, '.git/objects/info/alternates'))).toBe(false);
  });

  test('no mirror at the cache: done is empty, the hook says so, and the template still works', async () => {
    const repo = sourceRepo();
    const cache = fakeCache(repo, { manifest: null });
    const v = await setup({ CI_GIT_MIRROR: '1', CI_CACHE_URL: cache.url });
    expect(readFileSync(join(v.base, 'done'), 'utf8')).toBe('');
    expect(sh(`bash "${v.base}/job-started.sh"`, v.root)).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
    expect(readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8')).toContain('git mirror: no manifest');
    const work = tempDir('ci-git-work-');
    sh('git init -q .', work, { GIT_TEMPLATE_DIR: join(v.base, 'template') });
    sh(`git fetch -q "${repo.src}" main:refs/remotes/origin/main`, work);
    sh('git fsck --no-progress --connectivity-only', work);
  });

  test('a manifest of another format, or a bad pack name: nothing lands', async () => {
    const repo = sourceRepo();
    for (const manifest of ['some-other-format 2\n', `runner-git-mirror 1\npack ../../evil 10\nref ${repo.head} refs/heads/main\n`]) {
      const v = await setup({ CI_GIT_MIRROR: '1', CI_CACHE_URL: fakeCache(repo, { manifest }).url });
      expect(readFileSync(join(v.base, 'done'), 'utf8')).toBe('');
      expect(existsSync(join(v.base, 'mirror.git/packed-refs'))).toBe(false);
    }
  });

  test('organization runner (job): nothing at boot; the job-started hook gets the job repository\'s mirror', async () => {
    const repo = sourceRepo();
    const cache = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
    // Nothing was asked for before the job: the VM holds no repository's objects.
    expect(cache.seen).toEqual([]);
    expect(existsSync(join(v.base, 'done'))).toBe(false);
    const tpl = join(v.base, 'template');
    expect(v.env).toContain(`GIT_TEMPLATE_DIR=${tpl}\n`);
    expect(v.env).toContain(`ACTIONS_RUNNER_HOOK_JOB_STARTED=${v.base}/job-started.sh\n`);
    // The hook, as the runner runs it: the job's repository id from its environment.
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toMatch(/^Git warm cache: 1 refs, 2 packs/);
    expect(cache.seen[0]).toBe('/git/v1/manifest');
    expect(cache.queries[0]).toBe('?wait=8&repo=4242');
    expect(cache.queries.slice(1).every((q) => q === '?repo=4242')).toBe(true);
    expect(cache.seen.length).toBe(1 + repo.packs.length);
    // A second run of the hook (it never is, but) asks for nothing more.
    await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' });
    expect(cache.seen.length).toBe(1 + repo.packs.length);
    // The checkout borrows the mirror and ends up self-contained, as with a repository runner.
    const work = tempDir('ci-git-work-');
    sh('git init -q .', work, { GIT_TEMPLATE_DIR: tpl });
    sh(`git fetch -q "${repo.src}" main:refs/remotes/origin/main`, work, { GIT_TEMPLATE_DIR: tpl });
    expect(existsSync(join(work, '.git/objects/info/alternates'))).toBe(false);
    expect(readdirSync(join(work, '.git/objects/pack')).filter((f) => repo.packs.includes(f)).sort()).toEqual([...repo.packs].sort());
    sh('git fsck --no-progress --connectivity-only', work);
  });

  test('organization runner (job): refused, or no repository id: an ordinary checkout, the template stripped', async () => {
    const repo = sourceRepo();
    for (const [env, asked] of [[{ GITHUB_REPOSITORY_ID: '4242' }, 1], [{ GITHUB_REPOSITORY_ID: 'acme/app' }, 0]] as const) {
      const cache = fakeCache(repo, { manifest: null });
      const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
      const tpl = join(v.base, 'template');
      expect(await hook(v.base, v.root, env)).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
      expect(cache.seen.length).toBe(asked);
      expect(existsSync(join(tpl, 'objects/info/alternates'))).toBe(false);
      expect(existsSync(join(tpl, 'hooks/reference-transaction'))).toBe(false);
      const work = tempDir('ci-git-work-');
      sh('git init -q .', work, { GIT_TEMPLATE_DIR: tpl });
      expect(existsSync(join(work, '.git/objects/info/alternates'))).toBe(false);
      sh(`git fetch -q "${repo.src}" main:refs/remotes/origin/main`, work);
    }
  });

  test('organization runner (job): a mirror too big to download at job start is not downloaded', async () => {
    const repo = sourceRepo();
    const big = ['runner-git-mirror 1', ...repo.packs.map((f) => `pack ${f} ${3 * 1024 ** 3}`), `ref ${repo.head} refs/heads/main`].join('\n') + '\n';
    const cache = fakeCache(repo, { manifest: big });
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
    expect(cache.seen).toEqual(['/git/v1/manifest']);
    expect(existsSync(join(v.base, 'template/objects/info/alternates'))).toBe(false);
    expect(readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8')).toContain('more than the job-start bound of 1024 MiB');
    // The bound is the controller's to raise.
    const cache2 = fakeCache(repo);
    const v2 = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache2.url, CI_GIT_JOB_MAX_MB: '1' });
    expect(await hook(v2.base, v2.root, { GITHUB_REPOSITORY_ID: '4242' })).toMatch(/^Git warm cache: 1 refs/);
  });

  test('organization runner (job): over the relay first, the bridge when the relay does not answer', async () => {
    const repo = sourceRepo();
    // The relay up, and the cache behind it: the bridge is never asked.
    const relay = fakeCache(repo), bridge = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toMatch(/^Git warm cache: 1 refs, 2 packs .* over the relay$/);
    expect(relay.seen.length).toBe(1 + repo.packs.length);
    expect(bridge.seen).toEqual([]);
    // The relay's 502 (it cannot reach the cache), or nothing listening: the bridge.
    const down = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('runner cache unreachable', { status: 502 }) });
    cleanups.push(() => down.stop(true));
    for (const url of [`http://127.0.0.1:${down.port}/`, 'http://127.0.0.1:9/']) {
      const b = fakeCache(repo);
      const w = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: url, CI_CACHE_BRIDGE_URL: b.url });
      expect(await hook(w.base, w.root, { GITHUB_REPOSITORY_ID: '4242' })).toMatch(/^Git warm cache: 1 refs, 2 packs .* over the bridge$/);
      expect(b.queries[0]).toBe('?wait=8&repo=4242');
      expect(readFileSync(join(w.root, 'var/log/ci-git.log'), 'utf8')).toContain('no manifest over the relay');
    }
  });

  test('organization runner (job): a cache that answered over the relay is not asked again over the bridge', async () => {
    const repo = sourceRepo();
    const relay = fakeCache(repo, { manifest: null }), bridge = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
    expect(relay.seen).toEqual(['/git/v1/manifest']);
    expect(bridge.seen).toEqual([]);
  });

  test('organization runner (job): the relay takes mirrors up to 4096 MiB, the bridge up to 1024 MiB', async () => {
    const repo = sourceRepo();
    // 3 GiB of packs: within the relay's bound, so it is downloaded (here the
    // sizes do not match, so it fails and the bridge is tried), and over the
    // bridge's, so the bridge downloads nothing.
    const big = ['runner-git-mirror 1', ...repo.packs.map((f) => `pack ${f} ${1.5 * 1024 ** 3}`), `ref ${repo.head} refs/heads/main`].join('\n') + '\n';
    const relay = fakeCache(repo, { manifest: big }), bridge = fakeCache(repo, { manifest: big });
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
    expect(relay.seen.filter((p) => p.startsWith('/git/v1/pack/')).length).toBeGreaterThan(0);
    expect(bridge.seen).toEqual(['/git/v1/manifest']);
    const log = readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8');
    expect(log).toContain('failed over the relay');
    expect(log).toContain('3072 MiB is more than the job-start bound over the bridge of 1024 MiB');
  });

  test('organization runner (job): a cache that stalls costs at most CI_GIT_JOB_WAIT_S', async () => {
    const stall = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async () => { await Bun.sleep(10_000); return new Response('late'); } });
    cleanups.push(() => stall.stop(true));
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: `http://127.0.0.1:${stall.port}/`, CI_GIT_JOB_WAIT_S: '1' });
    const t0 = Date.now();
    expect(await hook(v.base, v.root, { GITHUB_REPOSITORY_ID: '4242' })).toBe('Git warm cache: not ready; checkout fetches from GitHub alone');
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(existsSync(join(v.base, 'template/objects/info/alternates'))).toBe(false);
  });

  test('off, or no runner cache: nothing is set up and the runner env is untouched', async () => {
    for (const env of [{ CI_CACHE_URL: 'http://127.0.0.1:9/' }, { CI_GIT_MIRROR: '1' }] as Record<string, string>[]) {
      const v = await setup(env);
      expect(existsSync(v.base)).toBe(false);
      expect(v.env).toBe('KEEP=1\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\n');
    }
  });
});
