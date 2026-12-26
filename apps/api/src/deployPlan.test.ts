// deployPlan.ts: the manifest is untrusted input from any public repository.
// What it may ask for, what is refused and why, and the requests the plan sends.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PlanError, forgetPlans, parseDir, parseRef, parseRepo, planOf, readManifest, readPlan } from './deployPlan';

const SHA = 'a'.repeat(40);
const KAP = {
  name: 'kap',
  image: 'ghcr.io/kubet/kap:0.10.0',
  port: 8080,
  sleep_after_minutes: 10,
  env: { KAP_COUNTRY: 'gb' },
  secrets: [{ env: 'OPENAI_API_KEY', hosts: ['api.openai.com'], description: 'OpenAI key' }],
  residential_proxy: { country: 'gb', bypass: ['api.openai.com'] },
};

const realFetch = globalThis.fetch;
let asked: string[] = [];
function serve(files: Record<string, string | number>) {
  asked = [];
  globalThis.fetch = (async (u: string | URL) => {
    const url = String(u);
    asked.push(url);
    const v = files[url];
    if (typeof v === 'number') return new Response('', { status: v });
    return v === undefined ? new Response('404: Not Found', { status: 404 }) : new Response(v, { status: 200 });
  }) as typeof fetch;
}
const raw = (path: string, commit = SHA) => `https://raw.githubusercontent.com/kubet/kap/${commit}/${path}`;

beforeEach(() => forgetPlans());
afterEach(() => { globalThis.fetch = realFetch; });

describe('repo, ref and dir', () => {
  test('owner/name and its github.com URL', () => {
    expect(parseRepo('kubet/kap')).toEqual({ owner: 'kubet', name: 'kap' });
    expect(parseRepo('https://github.com/kubet/kap.git')).toEqual({ owner: 'kubet', name: 'kap' });
    expect(parseRepo(' https://github.com/kubet/kap/ ')).toEqual({ owner: 'kubet', name: 'kap' });
  });
  test.each(['', 'kap', 'kubet/kap/x', '-kubet/kap', 'kubet/..', 'kubet/ka p', 'https://gitlab.com/kubet/kap', 'kubet/kap?x=1', '../etc/passwd'])('refused repo %p', (r) => {
    expect(() => parseRepo(r)).toThrow(PlanError);
  });
  test('refs', () => {
    expect(parseRef('')).toBeUndefined();
    expect(parseRef('v1.2.3')).toBe('v1.2.3');
    expect(parseRef('feature/x')).toBe('feature/x');
    for (const bad of ['../x', '-x', 'a..b', 'x/', 'a b', 'x.lock', '@{1}', 'a//b']) expect(() => parseRef(bad)).toThrow(PlanError);
  });
  test('dirs stay inside the repository', () => {
    expect(parseDir('/apps/web/')).toBe('apps/web');
    for (const bad of ['..', 'a/../b', 'a/./b', 'a b', 'a\\b']) expect(() => parseDir(bad)).toThrow(PlanError);
  });
});

describe('manifest', () => {
  test('kap: every field becomes the request that carries it', () => {
    const p = planOf(readManifest(JSON.stringify(KAP)), { owner: 'kubet', name: 'kap', commit: SHA });
    expect(p.sandbox).toEqual({
      image: { base_image: 'ghcr.io/kubet/kap:0.10.0' },
      cpu: 1, ram_mb: 1024, disk_gb: 4,
      auto_stop_minutes: 10,
      env: { KAP_COUNTRY: 'gb' },
      network: { residential_proxy: { country: 'gb', bypass: ['api.openai.com'] } },
      metadata: { deploy: { repo: 'kubet/kap', commit: SHA } },
    });
    expect(p.expose).toEqual({ port: 8080, ttl_seconds: 31_536_000 });
    expect(p.secrets).toEqual([{ env: 'OPENAI_API_KEY', hosts: ['api.openai.com'], description: 'OpenAI key', optional: false }]);
    // 1 vCPU, 1 GiB and 4 GB of disk at the list prices (billing.md): $0.0324 + $0.0108 + 4 x $0.000072.
    expect(p.estimate).toEqual({ running_usd_per_hour: 0.0435, asleep_usd_per_month: 0.2102 });
    expect(p.manifest_url).toBe(`https://github.com/kubet/kap/blob/${SHA}/platinum.json`);
  });

  test('command replaces the image\'s CMD', () => {
    const p = planOf(readManifest('{"image":"python:3.13-alpine","port":8080,"command":"python3 -m http.server 8080"}'), { owner: 'a', name: 'b', commit: SHA });
    expect(p.command).toBe('python3 -m http.server 8080');
    expect(p.sandbox.image).toEqual({ base_image: 'python:3.13-alpine', entrypoint: 'python3 -m http.server 8080' });
  });

  test('a manifest with only an image and a port', () => {
    const p = planOf(readManifest('{"image":"nginx:1.27-alpine","port":80}'), { owner: 'Acme', name: 'My_App.js', commit: SHA, dir: 'apps/web' });
    expect(p.name).toBe('my-app-js');
    expect(p.sandbox).toEqual({ image: { base_image: 'nginx:1.27-alpine' }, cpu: 1, ram_mb: 1024, disk_gb: 4, auto_stop_minutes: 10, metadata: { deploy: { repo: 'Acme/My_App.js', commit: SHA, dir: 'apps/web' } } });
    expect(p.residential_proxy).toBeNull();
  });

  const refused: [string, unknown, RegExp][] = [
    ['a floating tag', { image: 'nginx:latest', port: 80 }, /image: image tag must be pinned/],
    ['no tag at all', { image: 'ghcr.io/kubet/kap', port: 80 }, /image: image tag must be pinned/],
    ['no port', { image: 'nginx:1.27' }, /port:/],
    ['an unknown field', { image: 'nginx:1.27', port: 80, volumes: ['/'] }, /Unrecognized key/],
    ['a wildcard host', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'K', hosts: ['*.openai.com'] }] }, /secrets\.0\.hosts: wildcard/],
    ['a key twice', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'K', hosts: ['a.com'] }, { env: 'K', hosts: ['b.com'] }] }, /listed twice/],
    ['a key that is also a value', { image: 'nginx:1.27', port: 80, env: { K: 'v' }, secrets: [{ env: 'K', hosts: ['a.com'] }] }, /not both/],
    ['a field the secret does not have', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'K', hosts: ['a.com'], value: 'sk-1' }] }, /Unrecognized key/],
    ['too many vCPUs', { image: 'nginx:1.27', port: 80, cpu: 64 }, /cpu:/],
    ['an env name with a dash', { image: 'nginx:1.27', port: 80, env: { 'A-B': '1' } }, /env/],
  ];
  test.each(refused)('refuses %s', (_why, m, said) => {
    let e: unknown;
    try { readManifest(JSON.stringify(m)); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(PlanError);
    expect((e as PlanError).status).toBe(422);
    expect((e as PlanError).code).toBe('manifest_invalid');
    expect((e as PlanError).message).toMatch(said);
    expect((e as PlanError).issues?.length).toBeGreaterThan(0);
  });

  test('not JSON', () => {
    expect(() => readManifest('{"image":')).toThrow(/not valid JSON/);
  });
});

describe('readPlan reads GitHub at one commit', () => {
  test('raw.githubusercontent.com at the commit, nowhere else', async () => {
    serve({ [raw('platinum.json')]: JSON.stringify(KAP) });
    const p = await readPlan({ repo: 'kubet/kap', ref: SHA });
    expect(p.commit).toBe(SHA);
    expect(asked).toEqual([raw('platinum.json')]);
    // The same commit is answered from memory.
    await readPlan({ repo: 'kubet/kap', ref: SHA });
    expect(asked).toHaveLength(1);
  });

  test('a folder', async () => {
    serve({ [raw('deploy/platinum.json')]: '{"image":"nginx:1.27-alpine","port":80}' });
    expect((await readPlan({ repo: 'kubet/kap', ref: SHA, dir: 'deploy' })).dir).toBe('deploy');
  });

  test('no manifest: 404 manifest_missing, naming the commit and the docs', async () => {
    serve({});
    const e = await readPlan({ repo: 'kubet/kap', ref: SHA }).catch((x) => x);
    expect(e).toBeInstanceOf(PlanError);
    expect([e.status, e.code]).toEqual([404, 'manifest_missing']);
    expect(e.message).toContain('platinum.dev/docs/deploy-button');
  });

  test('GitHub down is a 502 and is not kept', async () => {
    serve({ [raw('platinum.json')]: 503 });
    const e = await readPlan({ repo: 'kubet/kap', ref: SHA }).catch((x) => x);
    expect([e.status, e.code]).toEqual([502, 'github_unreachable']);
    serve({ [raw('platinum.json')]: JSON.stringify(KAP) });
    expect((await readPlan({ repo: 'kubet/kap', ref: SHA })).name).toBe('kap');
  });

  test('a manifest past 64 KiB', async () => {
    serve({ [raw('platinum.json')]: JSON.stringify({ ...KAP, description: 'x'.repeat(70_000) }) });
    const e = await readPlan({ repo: 'kubet/kap', ref: SHA }).catch((x) => x);
    expect([e.status, e.code]).toEqual([422, 'manifest_invalid']);
  });
});
