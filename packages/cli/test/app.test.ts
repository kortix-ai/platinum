// `pt app`: what each command asks of the API and what it tells the user.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { parseEnv, sourceOf } from '../src/commands/app';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
let end: Record<string, unknown> = {};

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url);
    const body = req.method === 'GET' ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path: u.pathname + u.search, body });
    const d = { id: 'dpl_1', seq: 4, status: 'queued' };
    if (u.pathname.endsWith('/logs')) {
      const n = Number(u.searchParams.get('cursor'));
      return Response.json(n === 0 ? { text: 'STEP 1\n', cursor: 7, done: false } : { text: 'STEP 2\n', cursor: 14, done: true });
    }
    if (u.pathname.endsWith('/deployments')) return Response.json([{ ...d, status: 'building' }, { ...d, id: 'dpl_0', status: 'live' }]);
    if (u.pathname.includes('/deployments/dpl_1') && req.method === 'GET') return Response.json({ ...d, ...end });
    if (u.pathname.endsWith('/cancel')) return Response.json({ deployment: d }, { status: 202 });
    if (u.pathname.endsWith('/rollback')) return Response.json({ queued: true, rolling_back_to: 2, deployment: d }, { status: 202 });
    if (req.method === 'GET') return Response.json({ id: 'app_1', runtime_env: { TOKEN: { secret: true }, MODE: { secret: false, value: 'a' } } });
    return Response.json({ id: 'app_1', slug: 'shop', deployment: d }, { status: 202 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { calls = []; end = { status: 'live' }; });

async function pt(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

describe('pt app', () => {
  test('create from a repository, with secrets and build variables', async () => {
    const r = await pt('create', 'shop', '--repo', 'https://github.com/me/shop', '--branch', 'dev', '--port', '3000', '--env', 'A=1', '--secret', 'T=x=y', '--build-env', 'B=2');
    expect(r.code).toBe(0);
    expect(calls[0]!.body).toEqual({
      slug: 'shop', port: 3000, source: { kind: 'git', repo: 'https://github.com/me/shop', ref: 'dev' },
      runtime_env: { A: { value: '1' }, T: { value: 'x=y', secret: true } }, build_env: { B: { value: '2' } },
    });
    expect(r.err).toContain('release 4 (dpl_1)');
  });

  test('deploy --wait prints the log once and says it is live; a release that fails is a failure with its hint', async () => {
    const ok = await pt('deploy', 'app_1', '--image', 'nginx:1.28', '--wait');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/apps/app_1/deploy', body: { source: { kind: 'image', image: 'nginx:1.28' } } });
    expect(ok.err.match(/STEP \d/g)).toEqual(['STEP 1', 'STEP 2']);
    expect(ok.err).toContain('release 4 is live');
    end = { status: 'failed', error: { code: 'health_failed', message: 'answered 500', hint: 'look at the app log' } };
    const bad = await pt('deploy', 'app_1', '--wait');
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('release 4 failed: answered 500');
    expect(bad.err).toContain('look at the app log');
  });

  test('env changes only what it names', async () => {
    await pt('env', 'app_1', '--set', 'NEW=1', '--unset', 'MODE');
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/v1/apps/app_1', body: { runtime_env: { TOKEN: { keep: true }, MODE: null, NEW: { value: '1' } } } });
  });

  test('a rollback is queued, not done, and says auto-deploy is paused', async () => {
    const r = await pt('rollback', 'app_1');
    expect(r.err).toContain('rolling back to release 2 as release 4');
    expect(r.err).not.toContain('rolled back');
    expect(r.err).toContain('auto-deploy is paused');
  });

  test('cancel finds the deployment that is running', async () => {
    await pt('cancel', 'app_1');
    expect(calls.at(-1)!.path).toBe('/v1/apps/app_1/deployments/dpl_1/cancel');
  });
});

test('flags that contradict or say nothing are refused', () => {
  expect(() => sourceOf({ image: 'a:1', repo: 'https://x/y' })).toThrow('give one');
  expect(() => sourceOf({ branch: 'dev' })).toThrow('go with --repo');
  expect(sourceOf({})).toBeUndefined();
  expect(() => parseEnv('A', 'env')).toThrow('not KEY=value');
});
