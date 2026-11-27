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
  const seen: string[] = [];
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      seen.push(p);
      if (p === '/git/v1/manifest') return manifest === null ? new Response('no', { status: 404 }) : new Response(manifest);
      const m = /^\/git\/v1\/pack\/(pack-[0-9a-f]+\.(pack|idx))$/.exec(p);
      if (m && repo.packs.includes(m[1]!)) return new Response(Bun.file(join(repo.packDir, m[1]!)));
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/`, seen };
}

/** Source the script under a temporary root; wait for the background download to write `done`. */
async function setup(env: Record<string, string>) {
  const root = tempDir('ci-git-root-');
  sh('mkdir -p home/runner/actions-runner && printf "KEEP=1\\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\\n" > home/runner/actions-runner/.env', root);
  const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; echo "mirror=\${CI_GIT_MIRROR:-unset}"`], { env: { ...process.env, RUN_JOB_ROOT: root, ...env } });
  const base = join(root, 'var/lib/ci/git');
  for (let i = 0; i < 200 && existsSync(base) && !existsSync(join(base, 'done')); i++) await Bun.sleep(25);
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

  test('off, or no runner cache: nothing is set up and the runner env is untouched', async () => {
    for (const env of [{ CI_CACHE_URL: 'http://127.0.0.1:9/' }, { CI_GIT_MIRROR: '1' }] as Record<string, string>[]) {
      const v = await setup(env);
      expect(existsSync(v.base)).toBe(false);
      expect(v.env).toBe('KEEP=1\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\n');
    }
  });
});
