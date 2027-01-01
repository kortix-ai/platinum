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
  const seen: string[] = [], queries: string[] = [], auths: Array<string | null> = [];
  const s = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(r) {
      const p = new URL(r.url).pathname;
      seen.push(p);
      queries.push(new URL(r.url).search);
      auths.push(r.headers.get('x-ci-git-authorization'));
      if (p === '/git/v1/manifest') return manifest === null ? new Response('no', { status: 404 }) : new Response(manifest);
      const m = /^\/git\/v1\/pack\/(pack-[0-9a-f]+\.(pack|idx))$/.exec(p);
      if (m && repo.packs.includes(m[1]!)) return new Response(Bun.file(join(repo.packDir, m[1]!)));
      return new Response('no', { status: 404 });
    },
  });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/`, seen, queries, auths };
}

/** Source the script under a temporary root, as run-job.sh does at boot. */
async function setup(env: Record<string, string>) {
  const root = tempDir('ci-git-root-');
  sh('mkdir -p home/runner/actions-runner && printf "KEEP=1\\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\\n" > home/runner/actions-runner/.env', root);
  const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; echo "mirror=\${CI_GIT_MIRROR:-unset}"`], { env: { ...process.env, RUN_JOB_ROOT: root, ...env } });
  const base = join(root, 'var/lib/ci/git');
  return { root, base, out: r.stdout.toString() + r.stderr.toString(), env: readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8') };
}

describe('run-job.git.sh', () => {
  const JOB = (f: { server: string }) => ({ GITHUB_SERVER_URL: f.server, GITHUB_REPOSITORY: 'acme/app', GITHUB_REPOSITORY_ID: '4242' });

  test('the checkout asks for the mirror, borrows it, and ends up self-contained', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    for (const mode of ['1', 'job']) {
      const cache = fakeCache(repo);
      const v = await setup({ CI_GIT_MIRROR: mode, CI_CACHE_URL: cache.url });
      // The switch is for this script only; nothing was asked for at boot.
      expect(v.out).toContain('mirror=unset');
      expect(cache.seen).toEqual([]);
      const tpl = join(v.base, 'template');
      // The runner gets the template; its job-started hook is left alone.
      expect(v.env).toBe(`KEEP=1\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\nGIT_TEMPLATE_DIR=${tpl}\n`);
      const co = await checkout(tpl, { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
      // One summary line in the checkout's output.
      expect(co.err).toMatch(/Git warm cache: 1 refs, 2 packs \(0 MiB\) in [0-9.]+s/);
      expect(cache.seen[0]).toBe('/git/v1/manifest');
      expect(cache.queries[0]).toBe('?wait=8&repo=4242');
      expect(cache.queries.slice(1).every((q) => q === '?repo=4242')).toBe(true);
      expect(cache.seen.length).toBe(1 + repo.packs.length);
      // Every request carries the checkout's token, and it is on no command line or file left behind.
      expect(cache.auths.every((a) => a === TOKEN_HEADER)).toBe(true);
      expect(Bun.spawnSync(['grep', '-r', 'ghs_job', v.base]).exitCode).toBe(1);
      expect(Bun.spawnSync(['grep', '-r', btoa('x-access-token:ghs_job'), v.base]).exitCode).toBe(1);
      // Only well-formed refs land, and only once their packs are in.
      const mirror = join(v.base, 'mirror.git');
      expect(readFileSync(join(mirror, 'packed-refs'), 'utf8')).toBe(`# pack-refs with: sorted\n${repo.head} refs/heads/main\n`);
      // The hook hardlinked the packs, dropped the alternate, its command and itself, and stripped the template.
      expect(existsSync(join(co.ws, '.git/objects/info/alternates'))).toBe(false);
      expect(existsSync(join(co.ws, '.git/hooks/reference-transaction'))).toBe(false);
      expect(sh('git config --get core.alternateRefsCommand || echo none', co.ws)).toBe('none');
      expect(readdirSync(join(co.ws, '.git/objects/pack')).filter((p) => repo.packs.includes(p)).sort()).toEqual([...repo.packs].sort());
      for (const x of ['objects/info/alternates', 'hooks/reference-transaction', 'config']) expect(existsSync(join(tpl, x))).toBe(false);
      sh('git fsck --no-progress --connectivity-only', co.ws);
      expect(sh('git rev-parse refs/remotes/origin/main', co.ws)).toBe(repo.head);
      // A later git init in the job is an ordinary repository.
      const later = tempDir('ci-git-later-');
      sh('git init -q .', later, { GIT_TEMPLATE_DIR: tpl });
      expect(existsSync(join(later, '.git/objects/info/alternates'))).toBe(false);
    }
  });

  test('a fetch with no token, or without the job\'s repository id, asks nothing and is an ordinary checkout', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    for (const [auth, env] of [[null, JOB(f)], [undefined, { ...JOB(f), GITHUB_REPOSITORY_ID: 'acme/app' }]] as const) {
      const cache = fakeCache(repo);
      const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
      const co = await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, auth, env });
      expect(cache.seen).toEqual([]);
      expect(existsSync(join(co.ws, '.git/objects/info/alternates'))).toBe(false);
      sh('git fsck --no-progress --connectivity-only', co.ws);
    }
  });

  test('refused by the cache: no mirror, the checkout fetches from the source alone', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    const cache = fakeCache(repo, { manifest: null });
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
    const co = await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(co.err).toContain('Git warm cache: no mirror; the checkout fetches from GitHub alone');
    expect(readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8')).toContain('git mirror: no manifest (HTTP 404');
    expect(cache.seen).toEqual(['/git/v1/manifest']);
    sh('git fsck --no-progress --connectivity-only', co.ws);
    expect(sh('git rev-parse refs/remotes/origin/main', co.ws)).toBe(repo.head);
  });

  test('a manifest of another format, or a bad pack name: nothing lands', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    for (const manifest of ['some-other-format 2\n', `runner-git-mirror 1\npack ../../evil 10\nref ${repo.head} refs/heads/main\n`]) {
      const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: fakeCache(repo, { manifest }).url });
      await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
      expect(readFileSync(join(v.base, 'done'), 'utf8')).toBe('');
      expect(existsSync(join(v.base, 'mirror.git/packed-refs'))).toBe(false);
    }
  });

  test('over the relay first, the bridge when the relay does not answer', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    // The relay up, and the cache behind it: the bridge is never asked.
    const relay = fakeCache(repo), bridge = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    const co = await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(co.err).toMatch(/Git warm cache: 1 refs, 2 packs .* over the relay/);
    expect(relay.seen.length).toBe(1 + repo.packs.length);
    expect(bridge.seen).toEqual([]);
    // The relay's 502 (it cannot reach the cache), or nothing listening: the bridge.
    const down = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('runner cache unreachable', { status: 502 }) });
    cleanups.push(() => down.stop(true));
    for (const url of [`http://127.0.0.1:${down.port}/`, 'http://127.0.0.1:9/']) {
      const b = fakeCache(repo);
      const w = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: url, CI_CACHE_BRIDGE_URL: b.url });
      const c = await checkout(join(w.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
      expect(c.err).toMatch(/Git warm cache: 1 refs, 2 packs .* over the bridge/);
      expect(b.queries[0]).toBe('?wait=8&repo=4242');
      expect(b.auths[0]).toBe(TOKEN_HEADER);
      expect(readFileSync(join(w.root, 'var/log/ci-git.log'), 'utf8')).toContain('no manifest over the relay');
    }
  });

  test('a cache that answered over the relay is not asked again over the bridge', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    const relay = fakeCache(repo, { manifest: null }), bridge = fakeCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(relay.seen).toEqual(['/git/v1/manifest']);
    expect(bridge.seen).toEqual([]);
  });

  test('the download bound: 4096 MiB over the relay, 1024 MiB over the bridge, each its own knob', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    // A 3 GiB download: within the relay's bound, so it is tried (here the
    // sizes do not match, so it fails and the bridge is tried), and over the
    // bridge's, so the bridge downloads nothing.
    const big = ['runner-git-mirror 1', ...repo.packs.map((p) => `pack ${p} ${1.5 * 1024 ** 3}`), `ref ${repo.head} refs/heads/main`].join('\n') + '\n';
    const relay = fakeCache(repo, { manifest: big }), bridge = fakeCache(repo, { manifest: big });
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: relay.url, CI_CACHE_BRIDGE_URL: bridge.url });
    await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(relay.seen.filter((p) => p.startsWith('/git/v1/pack/')).length).toBeGreaterThan(0);
    expect(bridge.seen).toEqual(['/git/v1/manifest']);
    const log = readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8');
    expect(log).toContain('failed over the relay');
    expect(log).toContain('a download of 3072 MiB (packs and their indexes) is more than CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB=1024 over the bridge');
    // The bridge alone (no relay): its bound, and its knob raises it.
    const only = fakeCache(repo, { manifest: big });
    const w = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: only.url });
    await checkout(join(w.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(only.seen).toEqual(['/git/v1/manifest']);
    const ok = fakeCache(repo);
    const x = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: ok.url, CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB: '0' });
    await checkout(join(x.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(ok.seen).toEqual(['/git/v1/manifest']);
  });

  test('a cache that stalls costs the checkout at most CI_GIT_JOB_WAIT_S', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    const stall = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async () => { await Bun.sleep(10_000); return new Response('late'); } });
    cleanups.push(() => stall.stop(true));
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: `http://127.0.0.1:${stall.port}/`, CI_GIT_JOB_WAIT_S: '1' });
    const t0 = Date.now();
    const co = await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: JOB(f) });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(co.err).toContain('Git warm cache: no mirror');
    sh('git fsck --no-progress --connectivity-only', co.ws);
  });

  test('off, or no runner cache: nothing is set up and the runner env is untouched', async () => {
    for (const env of [{ CI_CACHE_URL: 'http://127.0.0.1:9/' }, { CI_GIT_MIRROR: '1' }] as Record<string, string>[]) {
      const v = await setup(env);
      expect(existsSync(v.base)).toBe(false);
      expect(v.env).toBe('KEEP=1\nACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/prev.sh\n');
    }
  });
});

// ── review findings ─────────────────────────────────────────────────────────

/** A command run without blocking this process (git may talk to a stand-in cache served from here). */
async function run(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, {
    cwd, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env },
  });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`${cmd.join(' ')}: ${err}`);
  return { out: out.trim(), err: err.trim() };
}

/** The source repository as a forge serves it: <server>/acme/app.git. */
function forge(repo: ReturnType<typeof sourceRepo>) {
  const f = tempDir('ci-git-forge-');
  sh(`mkdir -p acme && git clone -q --bare "${repo.src}" acme/app.git`, f);
  return { server: `file://${f}`, url: `file://${f}/acme/app.git` };
}

const TOKEN_HEADER = `basic ${btoa('x-access-token:ghs_job')}`;

/** The runner at job start: the job-started hook the script left in the runner's .env, if any. */
async function jobStart(v: Awaited<ReturnType<typeof setup>>, env: Record<string, string>) {
  const h = /ACTIONS_RUNNER_HOOK_JOB_STARTED=(.*)\n/.exec(v.env)?.[1];
  if (h && h !== '/opt/prev.sh' && existsSync(h)) await run(['bash', h], v.root, env);
}

/** What actions/checkout runs: git init with the runner's template, the remote, its token as an extraheader, a depth-1 fetch. */
async function checkout(tpl: string, o: { server: string; url: string; sha: string; auth?: string | null; env: Record<string, string> }) {
  const ws = tempDir('ci-git-ws-');
  const env = { GIT_TEMPLATE_DIR: tpl, ...o.env };
  await run(['git', 'init', '-q', '.'], ws, env);
  await run(['git', 'remote', 'add', 'origin', o.url], ws, env);
  if (o.auth !== null) await run(['git', 'config', '--local', `http.${o.server}/.extraheader`, `AUTHORIZATION: ${o.auth ?? TOKEN_HEADER}`], ws, env);
  const r = await run(['git', '-c', 'protocol.version=2', 'fetch', '--no-tags', '--prune', '--depth=1', 'origin', `+${o.sha}:refs/remotes/origin/main`], ws, env);
  return { ws, err: r.err };
}

/** The stand-in cache, recording each request's checkout token header. */
function headerCache(repo: ReturnType<typeof sourceRepo>, manifest?: string) {
  const c = fakeCache(repo, manifest === undefined ? {} : { manifest });
  return c;
}

describe('run-job.git.sh: review findings', () => {
  test('finding 2: nothing reaches the VM at job start; only a checkout of the job\'s repository, with its token, asks the cache', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    const cache = headerCache(repo);
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url });
    const jobEnv = { GITHUB_SERVER_URL: f.server, GITHUB_REPOSITORY: 'acme/app', GITHUB_REPOSITORY_ID: '4242' };
    // The job starts: no checkout yet, so nothing is asked for.
    await jobStart(v, jobEnv);
    expect(cache.seen).toEqual([]);
    const tpl = join(v.base, 'template');
    // A fetch of another repository (a tool the job clones) asks for nothing either.
    const other = sourceRepo();
    const of = tempDir('ci-git-forge-');
    sh(`mkdir -p acme && git clone -q --bare "${other.src}" acme/tool.git`, of);
    await checkout(tpl, { server: f.server, url: `file://${of}/acme/tool.git`, sha: other.head, env: jobEnv });
    expect(cache.seen).toEqual([]);
    // The job's checkout of its own repository asks, forwarding its token.
    await checkout(tpl, { server: f.server, url: f.url, sha: repo.head, env: jobEnv });
    expect(cache.seen[0]).toBe('/git/v1/manifest');
    expect(cache.auths.every((a) => a === TOKEN_HEADER)).toBe(true);
  });

  test('finding 5: the job-start bound is on the download (packs and their indexes), and its knob says so', async () => {
    const repo = sourceRepo();
    const f = forge(repo);
    const MiB = 1024 * 1024;
    const pack = repo.packs.find((p) => p.endsWith('.pack'))!, idx = repo.packs.find((p) => p.endsWith('.idx'))!;
    // 1.5 MiB of pack fits a 2 MiB bound; with its 1 MiB index the download does not.
    const manifest = ['runner-git-mirror 1', `pack ${pack} ${1.5 * MiB}`, `pack ${idx} ${1 * MiB}`, `ref ${repo.head} refs/heads/main`].join('\n') + '\n';
    const cache = headerCache(repo, manifest);
    // The cache over the relay (the bridge behind it never answers): the relay's bound.
    const v = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: cache.url, CI_CACHE_BRIDGE_URL: 'http://127.0.0.1:9/', CI_GIT_JOB_MAX_DOWNLOAD_MB: '2' });
    const jobEnv = { GITHUB_SERVER_URL: f.server, GITHUB_REPOSITORY: 'acme/app', GITHUB_REPOSITORY_ID: '4242' };
    await jobStart(v, jobEnv);
    await checkout(join(v.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: jobEnv });
    expect(cache.seen).toEqual(['/git/v1/manifest']);
    expect(readFileSync(join(v.root, 'var/log/ci-git.log'), 'utf8'))
      .toContain('git mirror: a download of 2 MiB (packs and their indexes) is more than CI_GIT_JOB_MAX_DOWNLOAD_MB=2 over the relay');
    // At the bound exactly, it downloads (here the sizes do not match, so the packs fail, but they were asked for).
    const at = ['runner-git-mirror 1', `pack ${pack} ${1 * MiB}`, `pack ${idx} ${1 * MiB}`, `ref ${repo.head} refs/heads/main`].join('\n') + '\n';
    const c2 = headerCache(repo, at);
    const w = await setup({ CI_GIT_MIRROR: 'job', CI_CACHE_URL: c2.url, CI_CACHE_BRIDGE_URL: 'http://127.0.0.1:9/', CI_GIT_JOB_MAX_DOWNLOAD_MB: '2' });
    await jobStart(w, jobEnv);
    await checkout(join(w.base, 'template'), { server: f.server, url: f.url, sha: repo.head, env: jobEnv });
    expect(c2.seen.some((p) => p.startsWith('/git/v1/pack/'))).toBe(true);
  });
});
