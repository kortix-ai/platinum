// `pt deploy` and the create flags it shares, against a fake API: what reaches each body, that nothing is created
// without a yes, keys from the environment, the build retry with one Idempotency-Key, the residential fallback and
// the cleanup of a failed deploy. The live run is the giga check deploy.button_runs_repo.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { parseLinkTtl, parseMinutes, parsePorts } from '../src/commands/sandbox';
import { describePlan, secretName } from '../src/commands/deploy';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SHA = 'a'.repeat(40);
const PLAN = {
  repo: 'kubet/kap', ref: null, commit: SHA, dir: null, manifest_url: '', source_url: '', name: 'kap', description: null,
  image: 'ghcr.io/kubet/kap:0.10.1', command: null, port: 8080, cpu: 1, ram_mb: 1024, disk_gb: 4, sleep_after_minutes: 10, env: {},
  secrets: [{ env: 'OPENAI_API_KEY', hosts: ['api.openai.com'], description: null, optional: false }],
  residential_proxy: { country: 'gb', bypass: [] },
  estimate: { running_usd_per_hour: 0.0435, asleep_usd_per_month: 0.2102 },
  sandbox: { image: { base_image: 'ghcr.io/kubet/kap:0.10.1' }, cpu: 1, ram_mb: 1024, disk_gb: 4, auto_stop_minutes: 10, network: { residential_proxy: { country: 'gb' } }, metadata: { deploy: { repo: 'kubet/kap', commit: SHA } } },
  expose: { port: 8080, ttl_seconds: 31536000 },
};

type Seen = { method: string; path: string; query: string; body: any; idem: string | null };
let seen: Seen[] = [];
let script: { pending: number; residentialRefused: boolean; createFails: boolean; bare502?: boolean } = { pending: 0, residentialRefused: false, createFails: false };
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json().catch(() => undefined);
      seen.push({ method: req.method, path: u.pathname, query: u.search, body, idem: req.headers.get('idempotency-key') });
      if (u.pathname === '/v1/deploy/plan') return Response.json(PLAN);
      if (u.pathname === '/v1/secrets' && req.method === 'POST') return Response.json({ id: `sec_${seen.length}`, name: body.name }, { status: 201 });
      if (u.pathname.startsWith('/v1/secrets/') && req.method === 'DELETE') return Response.json({ deleted: true });
      if (u.pathname === '/v1/sandboxes' && req.method === 'POST') {
        if (script.residentialRefused && body.network) return Response.json({ error: 'buy credits', code: 'residential_proxy_requires_payment' }, { status: 402 });
        if (script.bare502) return new Response('error code: 502', { status: 502 });
        if (script.pending-- > 0) return Response.json({ error: 'building', code: 'image_build_pending', retryable: true, retry_after: 0 }, { status: 503 });
        if (script.createFails) return Response.json({ error: 'insufficient credits', code: 'insufficient_credits' }, { status: 402 });
        return Response.json({ id: 'sbx_1', state: 'running', ...(body.expose ? { exposed: body.expose.map((e: any) => ({ port: e.port, url: `https://${e.port}-sbx.example/?t=x`, public: false })) } : {}) }, { status: 201 });
      }
      if (u.pathname === '/v1/sandboxes/sbx_1/expose') return Response.json({ port: body.port, url: 'https://8080-sbx.example/?t=x', public: false });
      if (u.pathname === '/v1/sandboxes/sbx_1') return Response.json({ id: 'sbx_1', state: 'running', cpu: 1, ram_mb: 1024 });
      return Response.json({ error: 'no route ' + u.pathname }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table', OPENAI_API_KEY: '', ...env },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}
const reset = (s: Partial<typeof script> = {}) => { seen = []; script = { pending: 0, residentialRefused: false, createFails: false, ...s }; };
const sent = (method: string, path: string) => seen.filter((s) => s.method === method && s.path === path);

describe('pt deploy', () => {
  test('keys named with --key come from the environment: secret, create, link; the link alone on stdout', async () => {
    reset();
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe('https://8080-sbx.example/?t=x\n');
    expect(r.err).toContain('OPENAI_API_KEY: from the environment');
    expect(r.err).not.toContain('sk-test');
    expect(sent('GET', '/v1/deploy/plan')[0].query).toBe('?repo=kubet%2Fkap');
    const [sec] = sent('POST', '/v1/secrets');
    expect(sec.body).toMatchObject({ value: 'sk-test', allow: ['api.openai.com'], mode: 'placeholder' });
    expect(sec.body.name).toMatch(/^kap-[0-9a-f]{4}-openai-api-key$/);
    const [create] = sent('POST', '/v1/sandboxes');
    expect(create.body).toEqual({ ...PLAN.sandbox, name: sec.body.name.replace('-openai-api-key', ''), secrets: [{ secret: sec.body.name, env: 'OPENAI_API_KEY' }] });
    expect(create.query).toContain('wait_for_state=running');
    expect(sent('POST', '/v1/sandboxes/sbx_1/expose')[0].body).toEqual({ port: 8080, ttl_seconds: 31536000 });
  });

  test('no --yes and no terminal: nothing is created', async () => {
    reset();
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('pass --yes');
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  test('a key the manifest names is never read from the environment unless --key names it', async () => {
    reset();
    const r = await pt(['deploy', 'kubet/kap', '--yes'], { OPENAI_API_KEY: 'sk-ambient' });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('OPENAI_API_KEY is required');
    expect(r.err).toContain('ask the person for it');
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  test('--key for a key the manifest does not ask for is refused', async () => {
    reset();
    const r = await pt(['deploy', 'kubet/kap', '--key', 'GITHUB_TOKEN', '--yes'], { GITHUB_TOKEN: 'ghp-test' });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('asks for no such key');
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  test('--key for a variable that is not set is refused', async () => {
    reset();
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('is not set');
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  test('a build in progress is waited out with one Idempotency-Key', async () => {
    reset({ pending: 2 });
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code, r.err).toBe(0);
    const creates = sent('POST', '/v1/sandboxes');
    expect(creates.length).toBe(3);
    expect(new Set(creates.map((c) => c.idem)).size).toBe(1);
    expect(creates[0].idem).toMatch(/^cli-/);
  });

  test('the same 502 every time is given up after a few tries; each step is a line without a terminal', async () => {
    reset({ bare502: true });
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code).not.toBe(0);
    expect(sent('POST', '/v1/sandboxes').length).toBe(5);
    expect(r.err).toContain('preparing the image');
    expect(sent('DELETE', '/v1/secrets/sec_2').length).toBe(1);
  }, 60_000);

  test('no bought credit: it starts without the residential IP and says so', async () => {
    reset({ residentialRefused: true });
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('without the residential IP');
    const creates = sent('POST', '/v1/sandboxes');
    expect(creates.map((c) => !!c.body.network)).toEqual([true, false]);
  });

  test('a refused create deletes the secret it stored', async () => {
    reset({ createFails: true });
    const r = await pt(['deploy', 'kubet/kap', '--key', 'OPENAI_API_KEY', '--yes'], { OPENAI_API_KEY: 'sk-test' });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('insufficient credits');
    expect(sent('DELETE', `/v1/secrets/${'sec_2'}`).length).toBe(1);
  });

  test('the plan as a person reads it', () => {
    const text = describePlan(PLAN as any).join('\n');
    expect(text).toContain('ghcr.io/kubet/kap:0.10.1, port 8080, behind a private link');
    expect(text).toContain('$0.0435 per hour running, $0.21 per month asleep');
    expect(text).toContain('OPENAI_API_KEY, sent only to api.openai.com');
    expect(secretName('kap-ab12', 'OPENAI_API_KEY')).toBe('kap-ab12-openai-api-key');
  });
});

describe('pt sandbox create --image --expose --auto-stop', () => {
  test('the image, the stop and the ports reach the create; the links are printed', async () => {
    reset();
    const r = await pt(['sandbox', 'create', '--image', 'nginx:1.27-alpine', '--expose', '80,8080', '--auto-stop', '10m']);
    expect(r.code, r.err).toBe(0);
    const [create] = sent('POST', '/v1/sandboxes');
    expect(create.body).toEqual({ image: { base_image: 'nginx:1.27-alpine' }, auto_stop_minutes: 10, expose: [{ port: 80 }, { port: 8080 }] });
    expect(create.query).toContain('wait_for_state=running');
    expect(create.idem).toMatch(/^cli-/);
    expect(r.err).toContain('port 80: https://80-sbx.example/?t=x');
  });

  test('--expose with --no-wait is refused before anything is sent', async () => {
    reset();
    const r = await pt(['sandbox', 'create', '--image', 'nginx:1.27', '--expose', '80', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('drop --no-wait');
    expect(seen.length).toBe(0);
  });

  test('--image with --template is refused before anything is sent', async () => {
    reset();
    const r = await pt(['sandbox', 'create', '--image', 'nginx:1.27', '-t', 'pt-base']);
    expect(r.code).not.toBe(0);
    expect(seen.length).toBe(0);
  });

  test('durations and ports', () => {
    expect([parseMinutes('10', 'x'), parseMinutes('2h', 'x'), parseMinutes('1d', 'x'), parseMinutes('0', 'x')]).toEqual([10, 120, 1440, 0]);
    expect(() => parseMinutes('31d', 'x')).toThrow();
    expect(parsePorts('8080, 3000,8080')).toEqual([8080, 3000]);
    expect(() => parsePorts('0')).toThrow();
    expect([parseLinkTtl('90'), parseLinkTtl('30d'), parseLinkTtl('1y')]).toEqual([90, 2_592_000, 31_536_000]);
    expect(() => parseLinkTtl('2y')).toThrow();
  });
});

describe('pt sandbox expose --ttl', () => {
  test('reaches the expose body as ttl_seconds', async () => {
    reset();
    const r = await pt(['sandbox', 'expose', 'sbx_1', '8080', '--ttl', '30d']);
    expect(r.code, r.err).toBe(0);
    expect(sent('POST', '/v1/sandboxes/sbx_1/expose')[0].body).toEqual({ port: 8080, ttl_seconds: 2_592_000 });
  });
});
