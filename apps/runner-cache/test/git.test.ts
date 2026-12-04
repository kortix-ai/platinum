// The git warm cache (src/gitmirror.ts, /git/v1): per-(org, repository)
// mirrors over real HTTP against a local "upstream", and the VM side, the
// image's own run-job.git.sh under a temporary root, reading this server.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier } from '../src/auth.ts';
import { ControlPlaneGitCredentials, GitMirrors, type GitSource } from '../src/gitmirror.ts';
import { GitHubCheckoutVerifier } from '../src/checkout.ts';
import { createRunnerCache } from '../src/server.ts';
import type { Tenant } from '../src/store.ts';
import { binding, ORG, OTHER_ORG, REPO, OTHER_REPO, tmp } from './helpers.ts';

const RUN_JOB_GIT = join(import.meta.dir, '../../api/src/runners/images/run-job.git.sh');
const VM = '10.42.0.10', VM_OTHER_REPO = '10.42.0.11', VM_OTHER_ORG = '10.42.0.12';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const gitEnv = { GIT_TEMPLATE_DIR: '', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...gitEnv } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/** An "upstream" like github.com: <up>/<full>.git, plus a work tree to commit from. */
function upstream(full = 'acme/app') {
  const up = tmp('rc-git-up-');
  const work = join(up, 'work');
  mkdirSync(work, { recursive: true });
  sh(work, 'init', '-q', '-b', 'main');
  mkdirSync(join(up, full.split('/')[0]!), { recursive: true });
  sh(up, 'init', '-q', '--bare', '-b', 'main', join(up, `${full}.git`));
  const commit = (msg: string, n: number) => {
    for (let i = 0; i < n; i++) writeFileSync(join(work, `${msg}-${i}.bin`), crypto.getRandomValues(new Uint8Array(4096)));
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', msg);
    sh(work, 'push', '-q', '--force', join(up, `${full}.git`), 'HEAD:refs/heads/main');
    return sh(work, 'rev-parse', 'HEAD');
  };
  const first = commit('one', 20);
  sh(work, 'tag', 'v1');
  sh(work, 'push', '-q', join(up, `${full}.git`), 'refs/tags/v1');
  cleanups.push(() => rmSync(up, { recursive: true, force: true }));
  return { url: `file://${up}`, commit, first };
}

const key = (t: Tenant) => `${t.orgId}/${t.repoId}`;

/** The token header actions/checkout's fetch carries, as the VM forwards it. */
const auth = (token: string) => `basic ${btoa(`x-access-token:${token}`)}`;
/** The checkout token every test VM shows: it reads acme/app (and, below, acme/other when said so). */
const JOB_AUTH = auth('ghs_job');

async function start(o: { up: string; sources?: Record<string, GitSource>; maxPacks?: number; refreshMinMs?: number; asked?: Tenant[]; reads?: Record<string, string[]>; verified?: string[] }) {
  const dir = tmp('rc-git-');
  const git = new GitMirrors({
    dir: join(dir, 'git'), upstream: o.up, maxPacks: o.maxPacks, refreshMinMs: o.refreshMinMs ?? 0,
    credentials: {
      source: async (t) => {
        o.asked?.push(t);
        return (o.sources ?? { [key({ orgId: ORG, repoId: REPO })]: { fullName: 'acme/app', token: 'ghs_never-on-disk', defaultBranch: 'main' } })[key(t)] ?? null;
      },
    },
  });
  const bindings = new StaticBindings({
    [VM]: binding({ enriched: false }),
    [VM_OTHER_REPO]: binding({ repoId: OTHER_REPO, enriched: false }),
    [VM_OTHER_ORG]: binding({ orgId: OTHER_ORG, enriched: false }),
  });
  const rc = createRunnerCache({
    store: { dir: join(dir, 'store') }, urlKey: 'k', verifier: hs256Verifier('s'), bindings, git, resultsUpstream: '',
    clientAddress: (req) => req.headers.get('x-test-vm'), bindingWaitMs: 1000,
    // GitHub's answer to "can this checkout token read that repository": by full name.
    gitCheckout: {
      canRead: async (fullName: string, authorization: string) => {
        o.verified?.push(`${fullName} ${authorization}`);
        return (o.reads ?? { [JOB_AUTH]: ['acme/app'] })[authorization]?.includes(fullName) ?? false;
      },
    },
  } as Parameters<typeof createRunnerCache>[0]);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
  cleanups.push(() => { server.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  const get = (path: string, vm?: string, authorization: string | null = JOB_AUTH) => fetch(url + path, {
    headers: { ...(vm ? { 'x-test-vm': vm } : {}), ...(authorization ? { 'x-ci-git-authorization': authorization } : {}) },
  });
  return { url, git, dir: join(dir, 'git'), get, bindings, up: o.up };
}

const manifestOf = (m: string) => ({
  header: m.split('\n')[0],
  packs: m.split('\n').filter(l => l.startsWith('pack ')).map(l => l.split(' ')[1]!),
  refs: Object.fromEntries(m.split('\n').filter(l => l.startsWith('ref ')).map(l => [l.split(' ')[2]!, l.split(' ')[1]!])),
});

describe('/git/v1', () => {
  test('a runner VM gets its own (org, repository) mirror and nothing else', async () => {
    const u = upstream();
    const asked: Tenant[] = [];
    const rc = await start({ up: u.url, asked });
    // No address, or an address that is no runner VM.
    expect((await rc.get('/git/v1/manifest')).status).toBe(403);
    expect((await rc.get('/git/v1/manifest', '10.42.0.99')).status).toBe(403);
    // Another repository, and the same repository under another org: no source, no mirror.
    expect((await rc.get('/git/v1/manifest?wait=5', VM_OTHER_REPO)).status).toBe(404);
    expect((await rc.get('/git/v1/manifest?wait=5', VM_OTHER_ORG)).status).toBe(404);

    const r = await rc.get('/git/v1/manifest?wait=10', VM);
    expect(r.status).toBe(200);
    const m = manifestOf(await r.text());
    expect(m.header).toBe('runner-git-mirror 1');
    expect(m.refs['refs/heads/main']).toBe(u.first);
    // The default branch alone: no tag.
    expect(Object.keys(m.refs)).toEqual(['refs/heads/main']);
    const pack = m.packs.find(p => p.endsWith('.pack'))!;
    const body = await (await rc.get(`/git/v1/pack/${pack}`, VM)).arrayBuffer();
    expect(new TextDecoder().decode(body.slice(0, 4))).toBe('PACK');
    // The same pack name from another tenant's VM, or a path, is not there.
    expect((await rc.get(`/git/v1/pack/${pack}`, VM_OTHER_REPO)).status).toBe(404);
    expect((await rc.get(`/git/v1/pack/${pack}`, VM_OTHER_ORG)).status).toBe(404);
    expect((await rc.get(`/git/v1/pack/..%2F${REPO}.json`, VM)).status).toBe(404);
    expect((await rc.get('/git/v1/pack/HEAD', VM)).status).toBe(404);
    // Only GET and HEAD.
    expect((await fetch(`${rc.url}/git/v1/manifest`, { method: 'POST', headers: { 'x-test-vm': VM } })).status).toBe(404);
    // The tenant asked about is the binding's, never anything in the request.
    expect(asked.map(key)).toEqual(expect.arrayContaining([key({ orgId: ORG, repoId: REPO }), key({ orgId: OTHER_ORG, repoId: REPO }), key({ orgId: ORG, repoId: OTHER_REPO })]));
    // The token reached git through its environment only.
    expect(Bun.spawnSync(['grep', '-r', 'ghs_never-on-disk', rc.dir]).exitCode).toBe(1);
    expect(existsSync(join(rc.dir, ORG, `${REPO}.git`))).toBe(true);
  });

  test("an organization's runner: nothing before its job, then only its job's repository, as the control plane recorded it", async () => {
    const u = upstream();
    const src = { fullName: 'acme/app', token: null, defaultBranch: 'main' };
    const rc = await start({ up: u.url, sources: { [key({ orgId: ORG, repoId: REPO })]: src, [key({ orgId: ORG, repoId: OTHER_REPO })]: src } });
    const ORG_VM = '10.42.0.13';
    // Started for REPO's queued job; GitHub has not said which job it took.
    const started = binding({ repoOnly: false, jobId: null, enriched: false, event: null });
    rc.bindings.set(ORG_VM, started);
    expect((await rc.get('/git/v1/manifest?wait=5', ORG_VM)).status).toBe(404);
    expect((await rc.get(`/git/v1/manifest?wait=5&repo=${REPO}`, ORG_VM)).status).toBe(404);
    expect((await rc.get('/git/v1/manifest?repo=acme%2Fapp', ORG_VM)).status).toBe(400);
    expect((await rc.get('/git/v1/manifest?repo=0', ORG_VM)).status).toBe(400);
    // The webhook lands while the job-started hook waits: the job is OTHER_REPO's.
    setTimeout(() => rc.bindings.set(ORG_VM, { ...started, repoId: OTHER_REPO, jobId: 9, enriched: true, event: 'pull_request' }), 200);
    const r = await rc.get(`/git/v1/manifest?wait=10&repo=${OTHER_REPO}`, ORG_VM);
    expect(r.status).toBe(200);
    const m = manifestOf(await r.text());
    expect(m.refs['refs/heads/main']).toBe(u.first);
    const pack = m.packs.find(p => p.endsWith('.pack'))!;
    expect((await rc.get(`/git/v1/pack/${pack}?repo=${OTHER_REPO}`, ORG_VM)).status).toBe(200);
    // The repository it was started for is not its job's: refused, and at once.
    const t0 = Date.now();
    expect((await rc.get(`/git/v1/manifest?wait=5&repo=${REPO}`, ORG_VM)).status).toBe(404);
    expect(Date.now() - t0).toBeLessThan(800);
    expect((await rc.get(`/git/v1/pack/${pack}?repo=${REPO}`, ORG_VM)).status).toBe(404);
    // Once its job is known, the binding alone names the same repository.
    expect(manifestOf(await (await rc.get('/git/v1/manifest', ORG_VM)).text()).refs['refs/heads/main']).toBe(u.first);
    // A repository runner is no different: nothing before its job.
    const REPO_VM = '10.42.0.14';
    rc.bindings.set(REPO_VM, binding({ repoOnly: true, jobId: null, enriched: false }));
    expect((await rc.get('/git/v1/manifest?wait=1', REPO_VM)).status).toBe(404);
  });

  test("an organization's runner naming repositories: no control-plane lookup once its job is known, one at a time before", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    const ORG_VM = '10.42.0.16';
    let asked = 0;
    const resolve = rc.bindings.resolve.bind(rc.bindings);
    rc.bindings.resolve = async (ip: string) => { asked++; await Bun.sleep(20); return resolve(ip); };
    // Before its job: concurrent requests share each lookup.
    const started = binding({ repoOnly: false, jobId: null, enriched: false, event: null });
    rc.bindings.set(ORG_VM, started);
    asked = 0;
    const rs = await Promise.all(Array.from({ length: 20 }, () => rc.get(`/git/v1/pack/pack-${'a'.repeat(40)}.pack?repo=${OTHER_REPO}`, ORG_VM)));
    expect(rs.every((r) => r.status === 404)).toBe(true);
    expect(asked).toBeLessThan(20 + 3);
    // Its job is REPO's: asking for any other repository costs no lookup beyond the VM's own.
    rc.bindings.set(ORG_VM, { ...started, jobId: 7, enriched: true, event: 'push' });
    asked = 0;
    for (const r of [OTHER_REPO, 997, 998, 999]) expect((await rc.get(`/git/v1/manifest?wait=1&repo=${r}`, ORG_VM)).status).toBe(404);
    expect(asked).toBe(4);
  });

  test('refresh: new commits land; a repack keeps the old packs downloadable', async () => {
    const u = upstream();
    const rc = await start({ up: u.url, maxPacks: 2 });
    const m1 = manifestOf(await (await rc.get('/git/v1/manifest?wait=10', VM)).text());
    let head = u.first;
    for (let i = 0; i < 3; i++) {
      head = u.commit(`c${i}`, 3);
      await rc.git.refresh({ orgId: ORG, repoId: REPO });
    }
    const m2 = manifestOf(await (await rc.get('/git/v1/manifest?wait=10', VM)).text());
    expect(m2.refs['refs/heads/main']).toBe(head);
    expect(rc.git.counters.repacks).toBeGreaterThan(0);
    for (const p of m1.packs) expect((await rc.get(`/git/v1/pack/${p}`, VM)).status).toBe(200);
  });

  test('housekeeping: active mirrors refresh, idle ones go', async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    await rc.get('/git/v1/manifest?wait=10', VM);
    expect((await rc.git.housekeeping(Date.now() + 6 * 60_000)).refreshed).toBe(1);
    expect((await rc.git.housekeeping(Date.now() + 8 * 24 * 3600_000)).deleted).toBe(1);
    expect(existsSync(join(rc.dir, ORG, `${REPO}.git`))).toBe(false);
  });

  test('a first clone that fails leaves nothing behind and is not retried on every request', async () => {
    const rc = await start({ up: 'file:///nonexistent', refreshMinMs: 60_000 });
    expect((await rc.get('/git/v1/manifest?wait=5', VM)).status).toBe(404);
    expect(rc.git.counters.refreshFailures).toBe(1);
    expect((await rc.get('/git/v1/manifest?wait=5', VM)).status).toBe(404);
    expect(rc.git.counters.refreshFailures).toBe(1);
    expect(existsSync(join(rc.dir, ORG, `${REPO}.git`))).toBe(false);
  });

  test('off (no git in the config): every path answers 404', async () => {
    const dir = tmp('rc-git-off-');
    const rc = createRunnerCache({ store: { dir }, urlKey: 'k', verifier: hs256Verifier('s'), bindings: new StaticBindings({ [VM]: binding() }), resultsUpstream: '', clientAddress: () => VM });
    cleanups.push(() => { rc.close(); rmSync(dir, { recursive: true, force: true }); });
    expect((await rc.fetch(new Request('http://x/git/v1/manifest'), {} as never)).status).toBe(404);
  });

  test("run-job.git.sh against this server: nothing at boot; the checkout's fetch brings the mirror and borrows it", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    const vm = await bootVm(rc, VM, '1');
    expect(vm.seen).toEqual([]);
    const ws = await vm.checkout(REPO);
    expect(vm.seen[0]).toBe(`/git/v1/manifest?wait=8&repo=${REPO}`);
    expect(readFileSync(join(vm.base, 'done'), 'utf8')).toMatch(/^1 refs, \d+ packs \(\d+ MiB\) in [0-9.]+s\n$/);
    expect(vm.co(ws, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(u.first);
    // Self-contained afterwards: the alternate is gone and the objects are its own.
    expect(existsSync(join(ws, '.git/objects/info/alternates'))).toBe(false);
    expect(readdirSync(join(ws, '.git/objects/pack')).some(f => f.endsWith('.pack'))).toBe(true);
    vm.co(ws, 'fsck', '--no-dangling');
  });
});

/** A VM: run-job.git.sh under a temporary root, its requests reaching this server as `ip`; and the checkout actions/checkout would run in it. */
async function bootVm(rc: Awaited<ReturnType<typeof start>>, ip: string, mode: string, token = 'ghs_job') {
  const seen: string[] = [];
  const plainServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
    const h = new Headers(req.headers); h.set('x-test-vm', ip);
    const u2 = new URL(req.url);
    seen.push(u2.pathname + u2.search);
    return fetch(new Request(rc.url + u2.pathname + u2.search, { method: req.method, headers: h }));
  } });
  cleanups.push(() => plainServer.stop(true));
  const root = tmp('rc-git-root-');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
  writeFileSync(join(root, 'home/runner/actions-runner/.env'), 'KEEP=1\n');
  const boot = Bun.spawnSync(['bash', '-c', `. "${RUN_JOB_GIT}"`], {
    env: { ...process.env, RUN_JOB_ROOT: root, CI_GIT_MIRROR: mode, CI_CACHE_URL: `http://127.0.0.1:${plainServer.port}/` },
  });
  if (boot.exitCode !== 0) throw new Error(boot.stderr.toString());
  const base = join(root, 'var/lib/ci/git');
  const tpl = /GIT_TEMPLATE_DIR=(.*)\n/.exec(readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8'))![1]!;
  const server = rc.up;
  const co = (ws: string, ...args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd: ws, env: { ...process.env, ...gitEnv, GIT_TEMPLATE_DIR: tpl } });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  };
  /** actions/checkout's commands, in the job of repository `repoId` (acme/app). Async: git asks this process's server. */
  const checkout = async (repoId: number) => {
    const ws = join(root, `ws-${seen.length}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(ws);
    co(ws, 'init', '-q');
    co(ws, 'remote', 'add', 'origin', `${server}/acme/app.git`);
    co(ws, 'config', '--local', `http.${server}/.extraheader`, `AUTHORIZATION: ${auth(token)}`);
    const p = Bun.spawn(['git', 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/origin/main'], {
      cwd: ws, stderr: 'pipe',
      env: { ...process.env, ...gitEnv, GIT_TEMPLATE_DIR: tpl, GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: 'acme/app', GITHUB_REPOSITORY_ID: String(repoId) },
    });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    if (code !== 0) throw new Error(err);
    return ws;
  };
  return { root, base, seen, co, checkout };
}

describe('an organization runner, end to end', () => {
  test("run-job.git.sh in job mode: nothing at boot or job start, then the job's repository at its checkout once the webhook has bound the runner", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    const ORG_VM = '10.42.0.15';
    const started = binding({ repoId: OTHER_REPO, repoOnly: false, jobId: null, enriched: false, event: null });
    rc.bindings.set(ORG_VM, started);
    const vm = await bootVm(rc, ORG_VM, 'job');
    expect(vm.seen).toEqual([]);
    // The runner took a job of REPO (not OTHER_REPO, the one it was started for); the webhook lands as the checkout asks.
    setTimeout(() => rc.bindings.set(ORG_VM, { ...started, repoId: REPO, jobId: 7, enriched: true, event: 'push' }), 300);
    const ws = await vm.checkout(REPO);
    expect(vm.seen[0]).toBe(`/git/v1/manifest?wait=8&repo=${REPO}`);
    expect(readFileSync(join(vm.base, 'done'), 'utf8')).toMatch(/^1 refs, \d+ packs/);
    expect(vm.co(ws, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(u.first);
    expect(existsSync(join(ws, '.git/objects/info/alternates'))).toBe(false);
    vm.co(ws, 'fsck', '--no-dangling');
  });

  test("a checkout whose token cannot read the repository: refused by the cache, an ordinary checkout", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    const vm = await bootVm(rc, VM, 'job', 'ghs_no_contents');
    const ws = await vm.checkout(REPO);
    expect(vm.seen).toEqual([`/git/v1/manifest?wait=8&repo=${REPO}`]);
    expect(readFileSync(join(vm.base, 'done'), 'utf8')).toBe('');
    expect(readFileSync(join(vm.root, 'var/log/ci-git.log'), 'utf8')).toContain('no manifest (HTTP 403');
    expect(vm.co(ws, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(u.first);
    vm.co(ws, 'fsck', '--no-dangling');
  });
});

describe('review findings', () => {
  test('finding 1: a mirror only once the checkout token is shown to read that very repository; unknown is no', async () => {
    const u = upstream();
    const verified: string[] = [];
    const rc = await start({ up: u.url, verified });
    // The VM's job is known (jobId 1, of REPO), but no checkout token: refused, and GitHub is not asked.
    expect((await rc.get('/git/v1/manifest?wait=10', VM, null)).status).toBe(403);
    expect((await rc.get(`/git/v1/manifest?wait=10&repo=${REPO}`, VM, null)).status).toBe(403);
    // A token that cannot read acme/app (a job whose workflow gave it no contents: read): refused.
    expect((await rc.get('/git/v1/manifest?wait=10', VM, auth('ghs_no_contents'))).status).toBe(403);
    // Something that is not a token at all is refused before GitHub is asked.
    expect((await rc.get('/git/v1/manifest?wait=10', VM, 'bearer x')).status).toBe(403);
    expect(verified.every((v) => v.startsWith('acme/app basic '))).toBe(true);
    expect(verified.length).toBe(1);
    // The token that reads acme/app: the mirror.
    const r = await rc.get('/git/v1/manifest?wait=10', VM);
    expect(r.status).toBe(200);
    const pack = manifestOf(await r.text()).packs.find((p) => p.endsWith('.pack'))!;
    expect((await rc.get(`/git/v1/pack/${pack}`, VM)).status).toBe(200);
    // Each pack needs it too.
    expect((await rc.get(`/git/v1/pack/${pack}`, VM, null)).status).toBe(403);
    // A repository runner before GitHub has said which job it took: no job, no mirror.
    const EARLY = '10.42.0.20';
    rc.bindings.set(EARLY, binding({ repoOnly: true, jobId: null, enriched: false, event: null }));
    expect((await rc.get('/git/v1/manifest?wait=1', EARLY)).status).toBe(404);
    // A host whose cache has no way to check a token serves nothing.
    const dir = tmp('rc-git-nocheck-');
    const bare = createRunnerCache({ store: { dir }, urlKey: 'k', verifier: hs256Verifier('s'), bindings: new StaticBindings({ [VM]: binding() }), git: rc.git, resultsUpstream: '', clientAddress: () => VM });
    cleanups.push(() => { bare.close(); rmSync(dir, { recursive: true, force: true }); });
    expect((await bare.fetch(new Request('http://x/git/v1/manifest', { headers: { 'x-ci-git-authorization': JOB_AUTH } }), {} as never)).status).toBe(403);
  });

  test('finding 3: a job of another repository on the same VM (or host) gets neither repository', async () => {
    const u = upstream();
    const up = u.url.replace('file://', '');
    sh(up, 'clone', '-q', '--bare', join(up, 'acme/app.git'), join(up, 'acme/other.git'));
    const src = { fullName: 'acme/app', token: null, defaultBranch: 'main' };
    const rc = await start({
      up: u.url,
      sources: { [key({ orgId: ORG, repoId: REPO })]: src, [key({ orgId: ORG, repoId: OTHER_REPO })]: { ...src, fullName: 'acme/other' } },
      reads: { [JOB_AUTH]: ['acme/app'], [auth('ghs_other')]: ['acme/other'] },
    });
    // Started for REPO; its job is OTHER_REPO's.
    const VM_X = '10.42.0.21';
    rc.bindings.set(VM_X, binding({ repoId: OTHER_REPO, repo: 'acme/other', repoOnly: false, jobId: 5 }));
    // The repository it was started for is not its job's, whatever token it shows.
    expect((await rc.get(`/git/v1/manifest?wait=1&repo=${REPO}`, VM_X)).status).toBe(404);
    // Its job's repository, with a token that reads only acme/app: refused.
    expect((await rc.get(`/git/v1/manifest?wait=1&repo=${OTHER_REPO}`, VM_X)).status).toBe(403);
    expect((await rc.get('/git/v1/manifest?wait=1', VM_X)).status).toBe(403);
    // With its own checkout's token: its job's repository.
    expect((await rc.get(`/git/v1/manifest?wait=10&repo=${OTHER_REPO}`, VM_X, auth('ghs_other'))).status).toBe(200);
  });

  test('finding 4: the mirror holds the default branch alone: no other branch, no tag, none of their objects', async () => {
    const u = upstream();
    const up = u.url.replace('file://', '');
    const work = join(up, 'work');
    // A branch with a file of its own, and a tag on it.
    sh(work, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(work, 'secret.txt'), 'only on feature\n');
    sh(work, 'add', 'secret.txt');
    sh(work, 'commit', '-qm', 'feature');
    const blob = sh(work, 'rev-parse', 'HEAD:secret.txt');
    sh(work, 'tag', 'v2');
    sh(work, 'push', '-q', join(up, 'acme/app.git'), 'refs/heads/feature', 'refs/tags/v2');
    sh(work, 'checkout', '-q', 'main');
    const rc = await start({ up: u.url, sources: { [key({ orgId: ORG, repoId: REPO })]: { fullName: 'acme/app', token: null, defaultBranch: 'main' } } });
    const m = manifestOf(await (await rc.get('/git/v1/manifest?wait=10', VM)).text());
    expect(Object.keys(m.refs)).toEqual(['refs/heads/main']);
    const mirror = join(rc.dir, ORG, `${REPO}.git`);
    expect(Bun.spawnSync(['git', '-C', mirror, 'cat-file', '-e', blob]).exitCode).not.toBe(0);
    // A default branch the control plane does not know: no mirror at all.
    const rc2 = await start({ up: u.url, sources: { [key({ orgId: ORG, repoId: REPO })]: { fullName: 'acme/app', token: null, defaultBranch: null } } });
    expect((await rc2.get('/git/v1/manifest?wait=10', VM)).status).toBe(404);
  });

  test('finding 4: a mirror made with every branch and tag is cut to the default branch, its other objects gone', async () => {
    const u = upstream();
    const up = u.url.replace('file://', '');
    const work = join(up, 'work');
    sh(work, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(work, 'secret.txt'), 'only on feature\n');
    sh(work, 'add', 'secret.txt');
    sh(work, 'commit', '-qm', 'feature');
    const blob = sh(work, 'rev-parse', 'HEAD:secret.txt');
    sh(work, 'push', '-q', join(up, 'acme/app.git'), 'refs/heads/feature');
    sh(work, 'checkout', '-q', 'main');
    const rc = await start({ up: u.url, sources: { [key({ orgId: ORG, repoId: REPO })]: { fullName: 'acme/app', token: null, defaultBranch: 'main' } } });
    // The mirror as an earlier version left it: every branch and tag.
    const mirror = join(rc.dir, ORG, `${REPO}.git`);
    mkdirSync(join(rc.dir, ORG), { recursive: true });
    sh(rc.dir, 'init', '-q', '--bare', mirror);
    sh(mirror, 'fetch', '-q', join(up, 'acme/app.git'), '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*');
    sh(mirror, 'repack', '-adq');
    expect(Bun.spawnSync(['git', '-C', mirror, 'cat-file', '-e', blob]).exitCode).toBe(0);
    const m = manifestOf(await (await rc.get('/git/v1/manifest?wait=10', VM)).text());
    expect(Object.keys(m.refs)).toEqual(['refs/heads/main']);
    expect(Bun.spawnSync(['git', '-C', mirror, 'cat-file', '-e', blob]).exitCode).not.toBe(0);
    // Not even in a pack kept for downloads in flight.
    for (const p of readdirSync(join(mirror, 'objects/pack')).filter((f) => f.endsWith('.idx'))) {
      expect(Bun.spawnSync(['git', 'show-index'], { stdin: Bun.file(join(mirror, 'objects/pack', p)) }).stdout.toString()).not.toContain(blob);
    }
    if (existsSync(join(mirror, 'retired'))) expect(readdirSync(join(mirror, 'retired'))).toEqual([]);
  });
});

describe('the checkout token check against the forge', () => {
  test("asks for the repository's git ref advertisement with the checkout's token; only a 200 advertisement is yes", async () => {
    const seen: Array<{ path: string; auth: string | null; proto: string | null }> = [];
    const forge = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
      const u = new URL(req.url);
      seen.push({ path: u.pathname + u.search, auth: req.headers.get('authorization'), proto: req.headers.get('git-protocol') });
      if (u.pathname === '/acme/app.git/info/refs' && req.headers.get('authorization') === JOB_AUTH) {
        return new Response('001e# service=git-upload-pack\n0000', { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
      }
      if (u.pathname === '/acme/html.git/info/refs') return new Response('<html>', { headers: { 'content-type': 'text/html' } });
      return new Response('Repository not found.', { status: 404 });
    } });
    cleanups.push(() => forge.stop(true));
    const v = new GitHubCheckoutVerifier({ upstream: `http://127.0.0.1:${forge.port}` });
    expect(await v.canRead('acme/app', JOB_AUTH)).toBe(true);
    expect(seen[0]).toEqual({ path: '/acme/app.git/info/refs?service=git-upload-pack', auth: JOB_AUTH, proto: 'version=2' });
    expect(await v.canRead('acme/app', auth('ghs_no_contents'))).toBe(false);
    expect(await v.canRead('acme/other', JOB_AUTH)).toBe(false);
    expect(await v.canRead('acme/html', JOB_AUTH)).toBe(false);
    // Not a token, or not a repository name: no request at all.
    const n = seen.length;
    expect(await v.canRead('acme/app', 'bearer x')).toBe(false);
    expect(await v.canRead('../etc', JOB_AUTH)).toBe(false);
    expect(seen.length).toBe(n);
    // A forge that is a local path, or does not answer: no.
    expect(await new GitHubCheckoutVerifier({ upstream: '/srv/git' }).canRead('acme/app', JOB_AUTH)).toBe(false);
    expect(await new GitHubCheckoutVerifier({ upstream: 'http://127.0.0.1:9', timeoutMs: 1000 }).canRead('acme/app', JOB_AUTH)).toBe(false);
  });
});

describe('credentials from the control plane', () => {
  test('asks as this host for (org, repository); a 404 is "not mirrored" and is cached', async () => {
    const seen: Array<{ path: string; auth: string | null; body: unknown }> = [];
    const cp = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.json() as { orgId: string; repoId: number };
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body });
      if (body.repoId === REPO) return Response.json({ fullName: 'acme/app', token: 'ghs_x', mode: 'listed' });
      return Response.json({ error: 'not mirrored' }, { status: 404 });
    } });
    cleanups.push(() => cp.stop(true));
    const c = new ControlPlaneGitCredentials({ url: `http://127.0.0.1:${cp.port}`, hostKey: 'host-key' });
    expect(await c.source({ orgId: ORG, repoId: REPO })).toEqual({ fullName: 'acme/app', token: 'ghs_x', mode: 'listed', defaultBranch: null });
    expect(await c.source({ orgId: ORG, repoId: OTHER_REPO })).toBeNull();
    expect(await c.source({ orgId: ORG, repoId: OTHER_REPO })).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ path: '/internal/hosts/self/runner-cache/git-source', auth: 'Bearer host-key', body: { orgId: ORG, repoId: REPO } });
  });
});

