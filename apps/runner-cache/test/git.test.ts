// The git warm cache (src/gitmirror.ts, /git/v1): per-(org, repository)
// mirrors over real HTTP against a local "upstream", and the VM side, the
// image's own run-job.git.sh under a temporary root, reading this server.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier } from '../src/auth.ts';
import { ControlPlaneGitCredentials, GitMirrors, type GitSource } from '../src/gitmirror.ts';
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

async function start(o: { up: string; sources?: Record<string, GitSource>; maxPacks?: number; refreshMinMs?: number; asked?: Tenant[] }) {
  const dir = tmp('rc-git-');
  const git = new GitMirrors({
    dir: join(dir, 'git'), upstream: o.up, maxPacks: o.maxPacks, refreshMinMs: o.refreshMinMs ?? 0,
    credentials: {
      source: async (t) => {
        o.asked?.push(t);
        return (o.sources ?? { [key({ orgId: ORG, repoId: REPO })]: { fullName: 'acme/app', token: 'ghs_never-on-disk' } })[key(t)] ?? null;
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
  });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
  cleanups.push(() => { server.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  const get = (path: string, vm?: string) => fetch(url + path, { headers: vm ? { 'x-test-vm': vm } : {} });
  return { url, git, dir: join(dir, 'git'), get, bindings };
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
    expect(m.refs['refs/tags/v1']).toBe(u.first);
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
    const src = { fullName: 'acme/app', token: null };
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
    // A repository runner reads its own from boot, before any job.
    const REPO_VM = '10.42.0.14';
    rc.bindings.set(REPO_VM, binding({ repoOnly: true, jobId: null, enriched: false }));
    expect((await rc.get('/git/v1/manifest?wait=10', REPO_VM)).status).toBe(200);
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

  test("run-job.git.sh against this server: the mirror lands, and a checkout's fetch borrows it", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    // The VM's requests carry no header: this server sees them as VM.
    const plainServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
      const h = new Headers(req.headers); h.set('x-test-vm', VM);
      return fetch(new Request(rc.url + new URL(req.url).pathname + new URL(req.url).search, { method: req.method, headers: h }));
    } });
    cleanups.push(() => plainServer.stop(true));
    const root = tmp('rc-git-root-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
    writeFileSync(join(root, 'home/runner/actions-runner/.env'), 'KEEP=1\n');
    const r = Bun.spawnSync(['bash', '-c', `. "${RUN_JOB_GIT}"`], {
      env: { ...process.env, RUN_JOB_ROOT: root, CI_GIT_MIRROR: '1', CI_CACHE_URL: `http://127.0.0.1:${plainServer.port}/` },
    });
    expect(r.exitCode).toBe(0);
    const base = join(root, 'var/lib/ci/git');
    for (let i = 0; i < 400 && !existsSync(join(base, 'done')); i++) await Bun.sleep(25);
    expect(readFileSync(join(base, 'done'), 'utf8')).toMatch(/^2 refs, \d+ packs \(\d+ MiB\) in [0-9.]+s\n$/);
    expect(readdirSync(join(base, 'mirror.git/objects/pack')).some(f => f.endsWith('.pack'))).toBe(true);
    // A checkout the way actions/checkout makes one: git init with the template, then a fetch.
    const env = readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8');
    const tpl = /GIT_TEMPLATE_DIR=(.*)\n/.exec(env)![1]!;
    const ws = join(root, 'ws');
    mkdirSync(ws);
    const co = (...args: string[]) => {
      const p = Bun.spawnSync(['git', ...args], { cwd: ws, env: { ...process.env, ...gitEnv, GIT_TEMPLATE_DIR: tpl } });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
      return p.stdout.toString() + p.stderr.toString();
    };
    co('init', '-q');
    co('fetch', '-q', '--no-tags', u.url.replace('file://', '') + '/acme/app.git', '+refs/heads/main:refs/remotes/origin/main');
    expect(co('rev-parse', 'refs/remotes/origin/main').trim()).toBe(u.first);
    // Self-contained afterwards: the alternate is gone and the objects are its own.
    expect(existsSync(join(ws, '.git/objects/info/alternates'))).toBe(false);
    co('fsck', '--no-dangling');
  });
});

describe('an organization runner, end to end', () => {
  test("run-job.git.sh in job mode: nothing at boot, then the job's repository once the webhook has bound the runner", async () => {
    const u = upstream();
    const rc = await start({ up: u.url });
    const ORG_VM = '10.42.0.15';
    const started = binding({ repoId: OTHER_REPO, repoOnly: false, jobId: null, enriched: false, event: null });
    rc.bindings.set(ORG_VM, started);
    const seen: string[] = [];
    const plainServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
      const h = new Headers(req.headers); h.set('x-test-vm', ORG_VM);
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
      env: { ...process.env, RUN_JOB_ROOT: root, CI_GIT_MIRROR: 'job', CI_CACHE_URL: `http://127.0.0.1:${plainServer.port}/` },
    });
    expect(boot.exitCode).toBe(0);
    expect(seen).toEqual([]);
    const base = join(root, 'var/lib/ci/git');
    // The runner took a job of REPO (not OTHER_REPO, the one it was started for); the webhook lands as the hook asks.
    setTimeout(() => rc.bindings.set(ORG_VM, { ...started, repoId: REPO, jobId: 7, enriched: true, event: 'push' }), 300);
    const p = Bun.spawn(['bash', join(base, 'job-started.sh')], { env: { ...process.env, GITHUB_REPOSITORY_ID: String(REPO) }, stdout: 'pipe' });
    const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
    expect(code).toBe(0);
    expect(out).toMatch(/^Git warm cache: 2 refs, \d+ packs/);
    expect(seen[0]).toBe(`/git/v1/manifest?wait=8&repo=${REPO}`);
    const tpl = join(base, 'template');
    const ws = join(root, 'ws');
    mkdirSync(ws);
    const co = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...args], { cwd: ws, env: { ...process.env, ...gitEnv, GIT_TEMPLATE_DIR: tpl } });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString();
    };
    co('init', '-q');
    co('fetch', '-q', '--no-tags', u.url.replace('file://', '') + '/acme/app.git', '+refs/heads/main:refs/remotes/origin/main');
    expect(co('rev-parse', 'refs/remotes/origin/main').trim()).toBe(u.first);
    expect(existsSync(join(ws, '.git/objects/info/alternates'))).toBe(false);
    co('fsck', '--no-dangling');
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
    expect(await c.source({ orgId: ORG, repoId: REPO })).toEqual({ fullName: 'acme/app', token: 'ghs_x', mode: 'listed' });
    expect(await c.source({ orgId: ORG, repoId: OTHER_REPO })).toBeNull();
    expect(await c.source({ orgId: ORG, repoId: OTHER_REPO })).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ path: '/internal/hosts/self/runner-cache/git-source', auth: 'Bearer host-key', body: { orgId: ORG, repoId: REPO } });
  });
});

