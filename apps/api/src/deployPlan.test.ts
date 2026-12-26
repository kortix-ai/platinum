// deployPlan.ts: the manifest is untrusted input from any public repository.
// What it may ask for, what is refused and why, and the requests the plan sends.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PlanError, forgetPlans, lsRef, parseDir, parseRef, parseRepo, planOf, readManifest, readPlan } from './deployPlan';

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
let refsRead = 0;
/** GitHub's refs, as `ls-refs` reports them: name → sha (a tag may be `sha peeled:sha`). */
let refTable: Record<string, string> = {};
const pkt = (line: string) => (Buffer.byteLength(line) + 5).toString(16).padStart(4, '0') + line + '\n';
function lsRefsAnswer(body: string): Response {
  refsRead++;
  const prefixes = [...body.matchAll(/ref-prefix (\S+)\n/g)].map((m) => m[1]!);
  const lines = Object.entries(refTable).filter(([n]) => prefixes.some((p) => n.startsWith(p)))
    .map(([n, v]) => { const [sha, peeled] = v.split(' '); return pkt(`${sha} ${n}${n === 'HEAD' ? ' symref-target:refs/heads/main' : ''}${peeled ? ` ${peeled}` : ''}`); });
  return new Response(Buffer.from(lines.join('') + '0000'), { status: 200 });
}
function serve(files: Record<string, string | number | ReadableStream>) {
  asked = [];
  globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
    // raw.githubusercontent.com ignores the case of owner and name, not of the path after them.
    const url = String(u).replace(/^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+)/, (m) => m.toLowerCase());
    if (url.endsWith('/git-upload-pack')) {
      if (url.includes('/nope/')) return new Response('Repository not found.', { status: 401 });
      return lsRefsAnswer(Buffer.from(init!.body as Uint8Array).toString());
    }
    asked.push(url);
    const v = files[url];
    if (typeof v === 'number') return new Response('', { status: v });
    return v === undefined ? new Response('404: Not Found', { status: 404 }) : new Response(v, { status: 200 });
  }) as typeof fetch;
}
/** Each read from its own address, so one test's GitHub reads never use up another's (the limit has its own test). */
let caller = 0;
const plan = (q: Parameters<typeof readPlan>[0]) => readPlan(q, `test-${++caller}`);
const raw = (path: string, commit = SHA) => `https://raw.githubusercontent.com/kubet/kap/${commit}/${path}`;

beforeEach(() => { forgetPlans(); refsRead = 0; refTable = { HEAD: SHA, 'refs/heads/main': SHA }; serve({}); });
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
    // A commit could be a fork's or a pull request's, served under this repository's name.
    expect(() => parseRef('80978c25' + 'b'.repeat(32))).toThrow(/a branch or a tag/);
  });
  test('dirs stay inside the repository', () => {
    expect(parseDir('/apps/web/')).toBe('apps/web');
    expect(parseDir('.github/app')).toBe('.github/app');
    // The page prints `pt deploy … --dir <dir>`: a dir that is a flag would be read as one.
    for (const bad of ['..', 'a/../b', 'a/./b', 'a b', 'a\\b', '--yes', 'apps/-y']) expect(() => parseDir(bad)).toThrow(PlanError);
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
    ['a key the guest needs for itself', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'LD_PRELOAD', hosts: ['a.com'] }] }, /reserved/],
    ['a key named PATH', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'PATH', hosts: ['a.com'] }] }, /reserved/],
    ['two keys that are one secret', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'KEY', hosts: ['a.com'] }, { env: 'key', hosts: ['a.com'] }] }, /listed twice/],
    ['a description with invisible characters', { image: 'nginx:1.27', port: 80, description: 'A wiki.\u{E0049}\u{E0067}\u{E006E}' }, /invisible/],
    ['a key note with a control character', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'K', hosts: ['a.com'], description: 'x\u001b[2Jy' }] }, /invisible/],
    ['a command over two lines', { image: 'nginx:1.27', port: 80, command: 'echo a\nrm -rf /' }, /one line/],
    ['a key name too long for its secret', { image: 'nginx:1.27', port: 80, secrets: [{ env: 'K'.repeat(29), hosts: ['a.com'] }] }, /28/],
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

  test('thousands of problems: ten are told, so a kept answer stays small', () => {
    const env = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`bad-${i}`, 'x']));
    const e = (() => { try { readManifest(JSON.stringify({ image: 'nginx:1.27', port: 80, env })); } catch (x) { return x as PlanError; } })()!;
    expect(e.issues).toHaveLength(10);
    expect(e.message).toMatch(/and \d+ more$/);
    expect(e.message.length).toBeLessThan(4000);
  });
});

describe('readPlan reads GitHub at one commit', () => {
  test('raw.githubusercontent.com at the commit, nowhere else', async () => {
    serve({ [raw('platinum.json')]: JSON.stringify(KAP) });
    const p = await plan({ repo: 'kubet/kap' });
    expect(p.commit).toBe(SHA);
    expect(asked).toEqual([raw('platinum.json')]);
    // The same commit is answered from memory.
    await plan({ repo: 'kubet/kap' });
    expect(asked).toHaveLength(1);
  });

  test('a folder', async () => {
    serve({ [raw('deploy/platinum.json')]: '{"image":"nginx:1.27-alpine","port":80}' });
    expect((await plan({ repo: 'kubet/kap', dir: 'deploy' })).dir).toBe('deploy');
  });

  test('no manifest: 404 manifest_missing, naming the commit and the docs', async () => {
    serve({});
    const e = await plan({ repo: 'kubet/kap' }).catch((x) => x);
    expect(e).toBeInstanceOf(PlanError);
    expect([e.status, e.code]).toEqual([404, 'manifest_missing']);
    expect(e.message).toContain('https://platinum.dev/deploy');
  });

  test('GitHub down is a 502 and is not kept', async () => {
    serve({ [raw('platinum.json')]: 503 });
    const e = await plan({ repo: 'kubet/kap' }).catch((x) => x);
    expect([e.status, e.code]).toEqual([502, 'github_unreachable']);
    serve({ [raw('platinum.json')]: JSON.stringify(KAP) });
    expect((await plan({ repo: 'kubet/kap' })).name).toBe('kap');
  });

  test('a missing ref is kept briefly: GitHub is not asked again for it', async () => {
    for (let i = 0; i < 3; i++) await expect(plan({ repo: 'kubet/kap', ref: 'nope' })).rejects.toMatchObject({ code: 'ref_not_found' });
    expect(refsRead).toBe(1);
  });

  test('refs and folders keep their case; owner and name do not', async () => {
    serve({ [raw('Web/platinum.json')]: '{"image":"nginx:1.27-alpine","port":80}', [raw('web/platinum.json')]: '{"image":"nginx:1.27-alpine","port":8080}' });
    expect((await plan({ repo: 'kubet/kap', dir: 'Web' })).port).toBe(80);
    expect((await plan({ repo: 'Kubet/KAP', dir: 'web' })).port).toBe(8080);
  });

  test('a gzip-sized body that unpacks past 64 KiB is cut off as it is read', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(16 * 1024));
    let sent = 0;
    const body = new ReadableStream({ pull(c) { if (sent++ < 4096) c.enqueue(chunk); else c.close(); } });   // 64 MiB unpacked
    serve({ [raw('platinum.json')]: body });
    const e = await plan({ repo: 'kubet/kap' }).catch((x) => x);
    expect([e.status, e.code]).toEqual([422, 'manifest_invalid']);
    expect(sent).toBeLessThan(10);
  });

  test('ls-refs: a branch, a tag at its peeled commit, never a ref that only starts with the name', async () => {
    const B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40);
    refTable = { HEAD: SHA, 'refs/heads/main': SHA, 'refs/heads/main-old': B, 'refs/tags/v1': `${C} peeled:${D}`, 'refs/tags/v1-rc': B };
    expect(await lsRef('kubet', 'kap', undefined)).toBe(SHA);
    expect(await lsRef('kubet', 'kap', 'main')).toBe(SHA);
    expect(await lsRef('kubet', 'kap', 'v1')).toBe(D);
    await expect(lsRef('kubet', 'kap', 'mai')).rejects.toMatchObject({ code: 'ref_not_found' });
    // A ref name in UTF-8 before the one asked for: its length is in bytes.
    refTable = { 'refs/heads/v1-ü': B, 'refs/tags/v1': C };
    expect(await lsRef('kubet', 'kap', 'v1')).toBe(C);
    await expect(lsRef('kubet', 'nope', undefined)).rejects.toMatchObject({ code: 'repo_not_found' });
  });

  test('GitHub failing part way through a body is a 502, not a 500', async () => {
    let n = 0;
    const body = new ReadableStream({ pull(c) { if (n++ === 0) c.enqueue(new TextEncoder().encode('{"image":')); else c.error(Object.assign(new Error('timed out'), { name: 'TimeoutError' })); } });
    serve({ [raw('platinum.json')]: body });
    const e = await plan({ repo: 'kubet/kap' }).catch((x) => x);
    expect([e.status, e.code]).toEqual([502, 'github_unreachable']);
  });

  test('a manifest past 64 KiB', async () => {
    serve({ [raw('platinum.json')]: JSON.stringify({ ...KAP, description: 'x'.repeat(70_000) }) });
    const e = await plan({ repo: 'kubet/kap' }).catch((x) => x);
    expect([e.status, e.code]).toEqual([422, 'manifest_invalid']);
  });
});

// Last: it spends this process's per-node GitHub budget.
describe('limits', () => {
  test('GitHub reads are limited per caller; answers from memory are not', async () => {
    serve({ [raw('platinum.json')]: JSON.stringify(KAP) });
    for (let i = 0; i < 40; i++) await readPlan({ repo: 'kubet/kap' }, 'ip-cached');
    let refused = 0;
    for (let i = 0; i < 40; i++) await readPlan({ repo: 'kubet/kap', ref: `r${i}` }, 'ip-cycling').catch((e) => { if (e.code === 'rate_limited') refused++; });
    expect(refused).toBeGreaterThan(5);
  });
});
