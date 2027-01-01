// The action archive cache (src/actions.ts, /actions/v1): the shared store of
// public action tarballs against a fake codeload, its routes as a runner VM
// sees them, and the image's run-job.actions.sh reading this server.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier } from '../src/auth.ts';
import { ACTIONS_MANIFEST_HEADER, ActionArchives, archiveRel, parseReport } from '../src/actions.ts';
import { createRunnerCache } from '../src/server.ts';
import { binding, ORG, OTHER_ORG, REPO, OTHER_REPO, tmp } from './helpers.ts';

const RUN_JOB_ACTIONS = join(import.meta.dir, '../../api/src/runners/images/run-job.actions.sh');
const VM = '10.42.0.10', VM_OTHER_REPO = '10.42.0.11', VM_OTHER_ORG = '10.42.0.12';
const T = { orgId: ORG, repoId: REPO }, T_OTHER = { orgId: ORG, repoId: OTHER_REPO }, T_OTHER_ORG = { orgId: OTHER_ORG, repoId: REPO };
const sha = (c: string) => c.repeat(40).slice(0, 40);
const CHECKOUT = { name: 'actions/checkout', sha: sha('a') };
const SETUP = { name: 'actions/setup-node', sha: sha('b') };
const PRIVATE = { name: 'acme/secret-action', sha: sha('c') };
const BROKEN = { name: 'acme/two-dirs', sha: sha('d') };

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** A tarball shaped like codeload's legacy.tar.gz: one `<owner>-<repo>-<short>/` directory. */
function tarball(dir: string, name: string, s: string, o: { twoDirs?: boolean } = {}): Buffer {
  const top = `${name.replace('/', '-')}-${s.slice(0, 7)}`;
  const src = join(dir, 'src', top);
  mkdirSync(join(src, 'dist'), { recursive: true });
  writeFileSync(join(src, 'action.yml'), `name: ${name}\nruns: { using: node20, main: dist/index.js }\n`);
  writeFileSync(join(src, 'dist/index.js'), crypto.getRandomValues(new Uint8Array(8192)));
  const tops = [top];
  if (o.twoDirs) { mkdirSync(join(dir, 'src', 'extra'), { recursive: true }); writeFileSync(join(dir, 'src/extra/x'), 'x'); tops.push('extra'); }
  const out = join(dir, `${top}.tar.gz`);
  const p = Bun.spawnSync(['tar', '-C', join(dir, 'src'), '-czf', out, ...tops]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  const b = readFileSync(out);
  rmSync(join(dir, 'src'), { recursive: true, force: true });
  return b;
}

/** codeload.github.com: public repositories' tarballs; anything else 404, as for an anonymous caller. */
function fakeCodeload() {
  const dir = tmp('rc-actions-up-');
  const repos = new Map<string, Buffer>();
  const hits: string[] = [];
  for (const k of [CHECKOUT, SETUP]) repos.set(`/${k.name}/legacy.tar.gz/${k.sha}`, tarball(dir, k.name, k.sha));
  repos.set(`/${BROKEN.name}/legacy.tar.gz/${BROKEN.sha}`, tarball(dir, BROKEN.name, BROKEN.sha, { twoDirs: true }));
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req) {
      const p = new URL(req.url).pathname;
      hits.push(p);
      // A request with credentials would be a bug: the store never sends any.
      if (req.headers.get('authorization')) return new Response('no', { status: 400 });
      const b = repos.get(p);
      return b ? new Response(new Blob([new Uint8Array(b)])) : new Response('Not Found', { status: 404 });
    },
  });
  cleanups.push(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${server.port}`, hits };
}

function store(o: Partial<ConstructorParameters<typeof ActionArchives>[0]> = {}) {
  const dir = tmp('rc-actions-store-');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, a: new ActionArchives({ dir, seeds: [], ...o }) };
}

const listed = (m: string) => m.split('\n').filter(l => l.startsWith('archive ')).map(l => l.split(' ')[1]!);

describe('the shared store', () => {
  test('a report fetches public archives once; the manifest is per (org, repository)', async () => {
    const up = fakeCodeload();
    const { a } = store({ upstream: up.url });
    expect(a.report(T, [CHECKOUT, SETUP, PRIVATE])).toBe(3);
    await a.idle();
    expect(a.has(CHECKOUT) && a.has(SETUP)).toBe(true);
    // Private (anonymous 404): never stored, and not asked for again soon.
    expect(a.has(PRIVATE)).toBe(false);
    expect(a.counters.notPublic).toBe(1);
    expect(a.report(T_OTHER, [PRIVATE, CHECKOUT])).toBe(0);
    await a.idle();
    expect(up.hits.filter(h => h.includes('secret-action')).length).toBe(1);
    expect(up.hits.filter(h => h.includes('checkout')).length).toBe(1);
    expect(listed(a.manifest(T)).sort()).toEqual([archiveRel(CHECKOUT), archiveRel(SETUP)].sort());
    // The other repository used checkout only: it does not learn about setup-node.
    expect(listed(a.manifest(T_OTHER))).toEqual([archiveRel(CHECKOUT)]);
    // Nor does the same repository under another org.
    expect(listed(a.manifest(T_OTHER_ORG))).toEqual([]);
    expect(a.diskBytes()).toBe(a.stats().bytes);
  });

  test('an archive the runner could not unwrap, or one too large, is never stored', async () => {
    const up = fakeCodeload();
    const { a } = store({ upstream: up.url });
    a.report(T, [BROKEN]);
    await a.idle();
    expect(a.has(BROKEN)).toBe(false);
    expect(a.counters.rejected).toBe(1);
    const big = store({ upstream: up.url, maxArchiveBytes: 1024 });
    big.a.report(T, [CHECKOUT]);
    await big.a.idle();
    expect(big.a.has(CHECKOUT)).toBe(false);
  });

  test('the index survives a restart; the cap evicts least recently used first', async () => {
    const up = fakeCodeload();
    const s = store({ upstream: up.url });
    s.a.report(T, [CHECKOUT]);
    await s.a.idle();
    await Bun.sleep(5);
    s.a.report(T, [SETUP]);
    await s.a.idle();
    s.a.save();
    const again = new ActionArchives({ dir: s.dir, seeds: [], upstream: up.url });
    expect(again.has(CHECKOUT) && again.has(SETUP)).toBe(true);
    const capped = new ActionArchives({ dir: s.dir, seeds: [], upstream: up.url, maxBytes: again.stats().bytes - 1 });
    expect((await capped.housekeeping()).evicted).toBe(1);
    expect(capped.has(CHECKOUT)).toBe(false);
    expect(capped.has(SETUP)).toBe(true);
  });

  test('seeds are resolved only once a VM has used the cache', async () => {
    const { a } = store({ seeds: ['actions/checkout@v4'], gitUpstream: 'file:///nonexistent' });
    let resolved = 0;
    (a as unknown as { refreshSeeds: () => Promise<void> }).refreshSeeds = async () => { resolved++; };
    await a.housekeeping();
    expect(resolved).toBe(0);
    a.manifest(T);
    await a.housekeeping();
    expect(resolved).toBe(1);
  });

  test('a report is parsed strictly', () => {
    expect(parseReport(`actions/checkout ${sha('a')}\nactions/checkout ${sha('a')}\n../etc ${sha('b')}\nacme/x notasha\nacme/x ${sha('A')}\n`))
      .toEqual([{ name: 'actions/checkout', sha: sha('a') }]);
  });
});

async function start(upstream: string) {
  const dir = tmp('rc-actions-');
  const actions = new ActionArchives({ dir: join(dir, 'actions'), upstream, seeds: [] });
  const rc = createRunnerCache({
    store: { dir: join(dir, 'store') }, urlKey: 'k', verifier: hs256Verifier('s'), resultsUpstream: '', actions,
    bindings: new StaticBindings({ [VM]: binding({ enriched: false }), [VM_OTHER_REPO]: binding({ repoId: OTHER_REPO }), [VM_OTHER_ORG]: binding({ orgId: OTHER_ORG }) }),
    clientAddress: (req) => req.headers.get('x-test-vm') ?? VM,
  });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
  cleanups.push(() => { server.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  const req = (path: string, vm: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { 'x-test-vm': vm } });
  return { url, actions, req };
}

describe('/actions/v1', () => {
  test('runner VMs only; report, manifest, archive; nothing outside the store', async () => {
    const up = fakeCodeload();
    const rc = await start(up.url);
    expect((await rc.req('/actions/v1/manifest', '10.42.0.99')).status).toBe(403);
    const r = await rc.req('/actions/v1/report', VM, { method: 'POST', body: `${CHECKOUT.name} ${CHECKOUT.sha}\n` });
    expect(await r.json()).toEqual({ queued: 1 });
    await rc.actions.idle();
    const m = await (await rc.req('/actions/v1/manifest', VM)).text();
    expect(m).toStartWith(`${ACTIONS_MANIFEST_HEADER}\n`);
    expect(listed(m)).toEqual([archiveRel(CHECKOUT)]);
    expect(listed(await (await rc.req('/actions/v1/manifest', VM_OTHER_REPO)).text())).toEqual([]);
    expect(listed(await (await rc.req('/actions/v1/manifest', VM_OTHER_ORG)).text())).toEqual([]);
    // Public content: any runner VM may download it.
    const a = await rc.req(`/actions/v1/archive/${archiveRel(CHECKOUT)}`, VM_OTHER_ORG);
    expect(a.status).toBe(200);
    expect((await a.arrayBuffer()).byteLength).toBe(rc.actions.stats().bytes);
    for (const p of [`actions_setup-node/${SETUP.sha}.tar.gz`, '..%2F..%2Findex.json', `actions_checkout/${CHECKOUT.sha}.tar.gz/..`, 'index.json', '%E0%A4%A']) {
      expect((await rc.req(`/actions/v1/archive/${p}`, VM)).status).toBe(404);
    }
    // A report body past its cap is refused whole.
    expect((await rc.req('/actions/v1/report', VM, { method: 'POST', body: 'x'.repeat(70 * 1024) })).status).toBe(413);
  });

  test('run-job.actions.sh against this server: archives in before the job, what the runner resolves goes back', async () => {
    const up = fakeCodeload();
    const rc = await start(up.url);
    rc.actions.report({ orgId: ORG, repoId: REPO }, [CHECKOUT]);
    await rc.actions.idle();
    const root = tmp('rc-actions-root-');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'home/runner/actions-runner/_diag'), { recursive: true });
    writeFileSync(join(root, 'home/runner/actions-runner/.env'), 'KEEP=1\n');
    const p = Bun.spawn(['bash', '-c', `. "${RUN_JOB_ACTIONS}"`], {
      env: { ...process.env, RUN_JOB_ROOT: root, CI_ACTION_CACHE: '1', CI_CACHE_URL: `${rc.url}/`, CI_ACTIONS_WATCH_S: '4', CI_ACTIONS_POLL_S: '0.2' },
      stdout: 'ignore', stderr: 'ignore',
    });
    await p.exited;
    const done = join(root, 'var/lib/ci/actions.done');
    for (let i = 0; i < 200 && !existsSync(done); i++) await Bun.sleep(25);
    expect(readFileSync(done, 'utf8')).toMatch(/^1 archives \(\d+ KiB\) in [0-9.]+s\n$/);
    expect(existsSync(join(root, 'var/lib/ci/actions', archiveRel(CHECKOUT)))).toBe(true);
    expect(readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8')).toContain(`ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${root}/var/lib/ci/actions\n`);
    // The runner's diagnostic log names setup-node: the cache is told, and fetches it.
    writeFileSync(join(root, 'home/runner/actions-runner/_diag/Worker_1.log'),
      `[x] Check if action archive '${SETUP.name}@${SETUP.sha}' already exists in cache directory '${root}/var/lib/ci/actions'\n`);
    for (let i = 0; i < 200 && !rc.actions.has(SETUP); i++) await Bun.sleep(25);
    await rc.actions.idle();
    expect(rc.actions.has(SETUP)).toBe(true);
    expect(listed(rc.actions.manifest({ orgId: ORG, repoId: REPO })).sort()).toEqual([archiveRel(CHECKOUT), archiveRel(SETUP)].sort());
  }, 20_000);
});
