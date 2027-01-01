// `pt app` with --start-timeout and --release-timeout, run as a user runs it, against a stand-in for the API.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
let old = false;   // an API from before the fields: it ignores them and shows none
let mine: object[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'pt-limits-'));

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname, body = req.method === 'GET' || path === '/upload' ? null : await req.json().catch(() => null);
    if (path === '/') return new Response('');
    calls.push({ method: req.method, path, body });
    const shows = old ? {} : { start_timeout_minutes: body?.start_timeout_minutes ?? null, release_timeout_minutes: body?.release_timeout_minutes ?? null };
    if (path === '/upload') return new Response('');
    if (path.endsWith('/presign')) return Response.json({ context_s3_key: 'k', upload_url: `http://127.0.0.1:${server.port}/upload` });
    if (path === '/v1/apps' && req.method === 'GET') return Response.json(mine);
    if (path.endsWith('/deploy') || body?.source || body?.port) return Response.json({ id: 'app_1', slug: 'shop', ...shows, redeploy_queued: true, deployment: { id: 'dpl_1', seq: 2, status: 'queued' } }, { status: 202 });
    return Response.json({ id: 'app_1', slug: 'shop', ...shows, redeploy_queued: false });
  } });
});
afterAll(() => { server?.stop(true); rmSync(tmp, { recursive: true, force: true }); });
beforeEach(() => { calls = []; old = false; mine = []; });

const wrote = () => calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/v1/apps')).map((c) => [c.method, c.path, c.body]);
async function pt(...args: string[]): Promise<{ code: number; err: string }> {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PT_APP_ACCESS_SECRET: '' },
  });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  return { code, err };
}
const folder = (name: string) => {
  const dir = join(tmp, name);
  mkdirSync(dir); writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx\nEXPOSE 80\n');
  return dir;
};
const MINUTES = ['--start-timeout', '10', '--release-timeout', '30'], BOTH = { start_timeout_minutes: 10, release_timeout_minutes: 30 };

test('set sends minutes, 0 as the usual time, and says when they count', async () => {
  const r = await pt('set', 'app_1', ...MINUTES);
  expect([r.code, wrote(), r.err.includes('it takes effect with the next deploy')]).toEqual([0, [['PATCH', '/v1/apps/app_1', BOTH]], true]);
  calls = [];
  expect((await pt('set', 'app_1', '--start-timeout', '0', '--release-timeout', '0')).code).toBe(0);
  expect(wrote()).toEqual([['PATCH', '/v1/apps/app_1', { start_timeout_minutes: null, release_timeout_minutes: null }]]);
}, 30_000);

test('what is no such number of minutes is refused before the API is asked', async () => {
  for (const [flag, value, most] of [['--start-timeout', '16', 15], ['--start-timeout', '1.5', 15], ['--release-timeout', '31', 30], ['--release-timeout', '5m', 30], ['--release-timeout', '-1', 30]] as const) {
    const r = await pt('set', 'app_1', `${flag}=${value}`);
    expect([flag, value, r.code, r.err.includes(`${flag} must be a whole number from 0 to ${most}`)]).toEqual([flag, value, 1, true]);
  }
  expect(calls).toEqual([]);
}, 30_000);

test('create and a folder\'s deploy take them; a static site has no use for them', async () => {
  const image = { kind: 'image', image: 'nginx' }, uploaded = { kind: 'source', context_s3_key: 'k' };
  expect((await pt('create', 'shop', '--image', 'nginx', '--port', '80', ...MINUTES)).code).toBe(0);
  expect(wrote()).toEqual([['POST', '/v1/apps', { slug: 'shop', port: 80, ...BOTH }], ['POST', '/v1/apps/app_1/deploy', { source: image }]]);
  const dir = folder('shop');
  mine = [{ id: 'app_1', slug: 'shop', source: { kind: 'source' }, start_timeout_minutes: 10, release_timeout_minutes: null }]; calls = [];
  const r = await pt('deploy', dir, ...MINUTES);
  // Only what differs is an edit, in the one release that brings the folder.
  expect([r.code, wrote(), r.err.includes('also changes release_timeout_minutes')]).toEqual([0, [['PATCH', '/v1/apps/app_1', { release_timeout_minutes: 30, source: uploaded }]], true]);
  // And so from its platinum.toml: one that is wrong names the line it is on.
  writeFileSync(join(dir, 'platinum.toml'), 'name = "shop"\nstart_timeout = 10\nrelease_timeout = 25\n'); calls = [];
  expect([(await pt('deploy', dir)).code, wrote()]).toEqual([0, [['PATCH', '/v1/apps/app_1', { release_timeout_minutes: 25, source: uploaded }]]]);
  writeFileSync(join(dir, 'platinum.toml'), 'name = "shop"\nstart_timeout = 16\n'); calls = [];
  expect([(await pt('deploy', dir)).err.includes('platinum.toml line 2: --start-timeout must be a whole number from 0 to 15'), wrote()]).toEqual([true, []]);
  rmSync(join(dir, 'platinum.toml'));
  calls = [];
  expect((await pt('deploy', dir, '--static', '--start-timeout', '5')).err).toContain('--start-timeout: a static site runs no process');
  expect((await pt('deploy', 'app_1', '--start-timeout', '5')).err).toContain('--start-timeout: only when deploying a folder');
  expect(wrote()).toEqual([]);
}, 30_000);

test('an API that would ignore them deploys nothing', async () => {
  old = true;
  const set = await pt('set', 'app_1', '--port', '90', '--start-timeout', '5');
  expect([set.code, set.err.includes('does not support --start-timeout, so nothing was changed'), wrote()]).toEqual([1, true, []]);
  const made = await pt('create', 'shop', '--image', 'nginx', '--port', '80', '--release-timeout', '5');
  expect([made.code, made.err.includes('does not support --release-timeout, so nothing was deployed'), wrote().map(([m]) => m)]).toEqual([1, true, ['POST', 'DELETE']]);
}, 30_000);
