// `pt app`: what each command asks of the API and what it tells the user.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceOf, traceLines } from '../src/commands/app';
import { appVolumes, checkSettings, parseEnv, settingsOf } from '../src/commands/appSettings';
import { exposedPort, isFolder, slugOf } from '../src/commands/appFolder';
import { toTable } from '../src/output';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
let end: Record<string, unknown> = {};
let mine: Record<string, unknown>[] = [];
let uploaded: Buffer | null = null;
/** An API from before access rules and release commands: it ignores the fields and answers without them. */
let old = false;
/** Requests that are refused. */
let broken: string[] = [];
let stopped = false;
let verify: 'missing' | 'timeout' | 'failing' | 'ok' = 'missing';
const DNS = { txt: { type: 'TXT', host: '_platinum-verify.shop.dev', value: 'pt-verify=abc' }, cname: { type: 'CNAME', host: 'shop.dev', target: 'shop.apps.test' }, is_apex: true, apex_note: 'Use an ALIAS record at the root.' };
const TRACES = [
  { id: 'abc1', t: '2026-12-27T08:05:00.123Z', name: 'GET /orders/:id', route: 'GET /orders/:id', status: 503, ms: 2041.4, error: true, spans: 4, vm: 'sbx_1', release: 2, partial: false },
  { id: 'abc2', t: '2026-12-27T08:05:01Z', name: null, route: null, status: null, ms: null, error: false, spans: 2, vm: 'sbx_1', release: 2, partial: true },
];
const KEY = 'shown-once';
const step = (id: string, parent: string | null, name: string, at: number, ms: number, more = {}) => ({ id, parent, name, kind: 'internal', start_ms: 1_766_822_700_000 + at, ms, error: false, message: null, attributes: {}, events: [], ...more });
const TEMPLATES = [
  { id: 'reader', name: 'Reader', about: 'Reads the news', docs: 'https://example.com', access_mode: 'password', asks: [{ key: 'DATABASE_URL', ask: 'An empty database' }], note: 'Sign in as admin.' },
  { id: 'board', name: 'Board', about: 'Draws', docs: 'https://example.com', access_mode: 'public', asks: [], note: null },
];
let traced: Record<string, unknown> = {};
// As the API sends them: `value` is null unless it fires.
const ALERTS = [
  { kind: 'app_down', on: true, is_default: true, threshold: null, unit: null, for_minutes: 2, email: true, webhook: true, state: 'firing', since: '2026-12-27T08:05:00.123Z', value: null },
  { kind: 'deploy_failed', on: true, is_default: true, threshold: null, unit: null, for_minutes: null, email: true, webhook: true, state: 'ok', since: null, value: null },
  { kind: 'cpu', on: false, is_default: true, threshold: 90, unit: '%', for_minutes: 10, email: true, webhook: false, state: 'off', since: null, value: null },
  { kind: 'disk', on: true, is_default: false, threshold: 80, unit: '%', for_minutes: 10, email: true, webhook: true, state: 'no_data', since: null, value: null },
];
let channels = { email: true, webhook: true };
const pull = (number: number, more: object) => ({ number, title: `Change ${number}`, sha: String.fromCharCode(90 + number).repeat(40), preview: null, waits: null, held: false, ...more });
const isAt = (number: number, state: string, live_sha: string | null, deployment: object) => ({ id: `app_p${number}`, url: `https://shop-pr-${number}.apps.test/`, state, live_sha, deployment });
const FULL = { code: 'day_builds', message: 'Builds took 4 hours in the last 24.', until: null };
const PULLS = [
  pull(7, { title: `Buy ${'now '.repeat(20)}`, preview: isAt(7, 'sleeping', 'a'.repeat(40), { status: 'live', error: null }) }),
  pull(8, { preview: isAt(8, 'running', 'f'.repeat(40), { status: 'failed', error: { code: 'build_failed', message: 'the build ended with 1' } }) }),
  pull(9, { waits: FULL }), pull(10, { waits: FULL }), pull(11, { title: null, sha: null, held: true }),
];
let pages = false;  // GET /v1/apps comes in pages, of one app here
let previews: Record<string, unknown> = {};
let hooked: { created_at: string } | null = null;
let ranged: unknown = null; // the range of VMs the app has
let notYet = false; // the API knows the start command and the extra port, and does not take them
/** An app's extra port as the API shows it. */
const ported = (ports?: Record<string, number> | null) => ({ ports: ports ?? {}, port_urls: Object.fromEntries(Object.keys(ports ?? {}).map((name) => [name, `https://shop--${name}.apps.test/`])) });
let source: Record<string, unknown> | undefined; // of the app that is read
let sentCmd = false; // the API says the release command of what was ended may have run

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/') return new Response('');   // something on the machine that looks at every port that opens
    if (u.pathname === '/upload') { uploaded = Buffer.from(await req.arrayBuffer()); calls.push({ method: 'PUT', path: '/upload', body: req.headers.get('authorization') }); return new Response(''); }
    const body = req.method === 'GET' ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path: u.pathname + u.search, body });
    const d = { id: 'dpl_1', seq: 4, status: 'queued' }, ran = sentCmd ? { release_cmd_may_have_run: true } : {};
    if (notYet && body?.start_cmd) return Response.json({ error: 'start_cmd: not available yet; the app starts with the command its image names', code: 'bad_request' }, { status: 400 });
    if (notYet && body?.ports) return Response.json({ error: 'ports: not available yet; the app answers on its main port', code: 'bad_request' }, { status: 400 });
    if (refusal && req.method === 'PATCH') return Response.json({ error: refusal, code: 'bad_request' }, { status: 400 });
    if (sourceKept && (req.method === 'PATCH' || u.pathname.endsWith('/start'))) return Response.json({ id: 'app_1', source_not_live: true, ...(req.method === 'PATCH' ? { redeploy_queued: false } : {}) });
    if (broken.includes(`${req.method} ${u.pathname}`)) return Response.json({ error: 'it broke' }, { status: 400 });
    if (u.pathname === '/v1/apps' && req.method === 'GET') {
      if (!pages) return Response.json(mine);   // an API from before the list had pages
      const at = Number(u.searchParams.get('cursor') ?? 0);
      return Response.json({ apps: mine.slice(at, at + 1), next_cursor: at + 1 < mine.length ? String(at + 1) : null });
    }
    if (old && u.pathname.includes('/traces')) return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    if (u.pathname.endsWith('/traces/gone')) return Response.json({ error: 'this trace is not kept', code: 'trace_not_found' }, { status: 404 });
    if (u.pathname.includes('/traces/')) return Response.json({ id: 'abc1', partial: false, truncated: false, spans: [step('a', null, 'GET /orders/:id', 0, 2041.4, { error: true }), step('b', 'a', 'pool.acquire', 3.4, 2000, { error: true, message: 'no connection free' })], ...traced });
    if (u.pathname.endsWith('/traces') && u.searchParams.get('cursor') === 'c1') return Response.json({ traces: [{ ...TRACES[0], id: 'abc3' }], older: null, kept_since: null, capped: [], sampled: [], routes: [] });
    if (u.pathname.endsWith('/traces')) return Response.json({ traces: TRACES, older: 'c1', kept_since: null, capped: [], routes: ['GET /orders/:id'], ...traced });
    if (old && u.pathname.includes('/previews')) return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    if (u.pathname.endsWith('/deploy-hook')) return req.method === 'DELETE' ? Response.json({ deploy_hook: null }) : Response.json({ path: `/v1/apps/app_1/deploy-hook/run?key=${KEY}`, created_at: '2026-12-28T10:00:00Z' }, { status: 201 });
    if (u.pathname.endsWith('/previews/12/deploy')) return Response.json({ error: 'the pull request is closed', code: 'no_preview', reason: 'closed' }, { status: 409 });
    if (u.pathname.includes('/previews/')) return Response.json(PULLS[2], { status: 202 });
    if (u.pathname.endsWith('/previews')) return Response.json({ enabled: true, paused_by: null, total: PULLS.length, pull_requests: PULLS, ...previews });
    if (old && u.pathname.includes('/templates')) return Response.json({ error: 'app not found' }, { status: 404 });
    if (u.pathname === '/v1/apps/templates') return Response.json({ templates: TEMPLATES });
    if (u.pathname.startsWith('/v1/apps/templates/')) return Response.json({ id: 'app_1', slug: body.slug, url: 'https://news.apps.test/', deployment: d, generated: { env: { ADMIN_PASSWORD: 'made-up-1' }, ...(body.access_secret ? {} : { access_secret: 'made-up-2' }) } }, { status: 201 });
    if (old && u.pathname.includes('/alerts')) return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    if (u.pathname === '/v1/apps/app_pr/alerts') return Response.json({ alerts: [], events: [], channels });
    if (u.pathname.startsWith('/v1/apps/app_pr/alerts/')) return Response.json({ error: 'this app is a preview of a pull request. It cannot be changed by itself', code: 'app_is_preview' }, { status: 409 });
    if (u.pathname.endsWith('/alerts/app_dwon')) return Response.json({ error: 'no such alert; there are app_down, deploy_failed, cpu, disk', code: 'not_found' }, { status: 404 });
    if (u.pathname.endsWith('/alerts')) return Response.json({ alerts: ALERTS, events: [
      { id: 'ale_3', kind: 'app_down', fired_at: '2026-12-27T08:05:00.123Z', resolved_at: null, resolution: null, notices: [] }, { id: 'ale_2', kind: 'disk', fired_at: '2026-12-26T08:05:00Z', resolved_at: '2026-12-26T09:05:00Z', resolution: 'asleep', notices: [] },
      { id: 'ale_1', kind: 'app_down', fired_at: '2026-12-20T08:05:00Z', resolved_at: '2026-12-20T08:09:00Z', resolution: 'recovered', notices: [] },
    ], channels });
    if (u.pathname.includes('/alerts/')) return Response.json({ ...ALERTS.find((a) => u.pathname.endsWith(a.kind)), ...body });
    if (u.pathname.endsWith('/domains') && req.method === 'POST' && body?.hostname === 'full.dev') return Response.json({ error: 'an app can have at most 10 custom domains', code: 'domain_limit_exceeded', max: 10 }, { status: 429 });
    if (u.pathname.endsWith('/domains') && req.method === 'POST') return Response.json({ id: 'dom_1', hostname: body.hostname, status: 'pending', verified_at: null, dns_instructions: DNS }, { status: 201 });
    if (u.pathname.endsWith('/domains')) return Response.json([{ id: 'dom_1', hostname: 'shop.dev', status: 'active', verified_at: '2026-12-01T10:00:00Z' }]);
    if (u.pathname.endsWith('/verify') && verify === 'timeout') return Response.json({ error: 'DNS for shop.dev did not answer. Nothing was decided; verify again in a moment.', code: 'dns_timeout', dns_instructions: DNS }, { status: 503, headers: { 'retry-after': '5' } });
    if (u.pathname.endsWith('/verify')) return verify === 'ok' ? Response.json({ id: 'dom_1', hostname: 'shop.dev', status: 'active' }) : Response.json({ error: 'no TXT record "pt-verify=abc" at _platinum-verify.shop.dev yet. Add it, wait for DNS to update, and verify again.', code: 'txt_missing', status: verify === 'failing' ? 'verified' : 'pending', dns_instructions: DNS }, { status: 422 });
    if (req.method === 'DELETE' && u.pathname.includes('/domains/')) return Response.json({ id: 'dom_1', deleted: true });
    if (u.pathname === '/v1/apps/static/presign') return Response.json({ key: 'static-bundles/org_1/01JTESTKEY0000000000000000.tar.gz', upload_url: `http://127.0.0.1:${server.port}/upload`, expires_in_s: 900 });
    if (u.pathname.endsWith('/presign')) return Response.json({ context_s3_key: 'build-contexts/k.tar.gz', upload_url: `http://127.0.0.1:${server.port}/upload` });
    if (u.pathname.endsWith('/logs')) {
      const n = Number(u.searchParams.get('cursor'));
      return Response.json(n === 0 ? { text: 'STEP 1\n', cursor: 7, done: false } : { text: 'STEP 2\n', cursor: 14, done: true });
    }
    if (u.pathname.endsWith('/deployments')) return Response.json([{ ...d, status: 'building' }, { ...d, id: 'dpl_0', status: 'live' }]);
    if (u.pathname.includes('/deployments/dpl_1') && req.method === 'GET') return Response.json({ ...d, ...end });
    if (u.pathname.endsWith('/cancel')) return Response.json({ deployment: d, ...ran }, { status: 202 });
    if (u.pathname.endsWith('/rollback')) return Response.json({ queued: true, rolling_back_to: 2, deployment: d, ...ran }, { status: 202 });
    if (req.method === 'PATCH' && u.pathname.includes('/domains/')) return Response.json({ id: 'dom_1', hostname: 'shop.dev', status: 'active', redirect_to: body.redirect_to });
    if (req.method === 'PATCH' && body?.access_mode) return Response.json({ id: 'app_1', redeploy_queued: false, ...(old ? {} : { access_mode: body.access_mode, has_access_secret: !!body.access_secret }) });
    if (req.method === 'PATCH' && body?.watch_paths) return Response.json({ id: 'app_1', redeploy_queued: false, ...(old ? {} : { watch_paths: body.watch_paths }) });
    if (req.method === 'PATCH' && body?.volumes) return Response.json({ id: 'app_1', source: { kind: 'git', repo: 'https://github.com/me/shop' }, redeploy_queued: false });
    if (req.method === 'PATCH' && body && 'release_cmd' in body) return Response.json({ id: 'app_1', redeploy_queued: true, deployment: d, release_cmd: body.release_cmd });
    if (req.method === 'PATCH' && body && ('health_cmd' in body || body.health_path === null)) return Response.json({ id: 'app_1', redeploy_queued: true, deployment: d, ...body });
    if (req.method === 'PATCH' && body && 'start_cmd' in body) return Response.json({ id: 'app_1', redeploy_queued: true, deployment: d, start_cmd: body.start_cmd });
    if (req.method === 'PATCH' && body && 'ports' in body) return Response.json({ id: 'app_1', redeploy_queued: true, deployment: d, ...ported(body.ports) });
    if (req.method === 'PATCH' && body && ('replicas' in body || 'autoscale' in body)) return Response.json({ id: 'app_1', redeploy_queued: false });
    if (req.method === 'PATCH' && stopped) return Response.json({ id: 'app_1', state: 'stopped', redeploy_queued: false });
    if (req.method === 'GET' && noAddress) return Response.json({ id: 'app_1', slug: 'shop', url: '', access_mode: 'none' });
    if (req.method === 'GET') return Response.json({ id: 'app_1', runtime_env: { TOKEN: { secret: true }, MODE: { secret: false, value: 'a' } }, source, ...(old ? {} : { release_cmd: null, start_cmd: null, health_cmd: null, replicas: 2, autoscale: ranged, ...ported(), deploy_hook: hooked }) });
    if (u.pathname === '/v1/apps' && !old && (body?.access_mode || body?.release_cmd || body?.start_cmd || body?.health_cmd || body?.ports || body?.autoscale)) {
      return Response.json({ id: 'app_1', slug: 'shop', url: body.access_mode === 'none' ? '' : 'https://shop.apps.test/', access_mode: body.access_mode ?? 'public', has_access_secret: !!body.access_secret, release_cmd: body.release_cmd ?? null, start_cmd: body.start_cmd ?? null, health_cmd: body.health_cmd ?? null, autoscale: body.autoscale ?? null, ...ported(body.ports), ...(body.source ? { deployment: d } : {}) }, { status: 201 });
    }
    if (req.method === 'DELETE' || u.pathname.endsWith('/stop')) return Response.json({ id: 'app_1', ...ran });
    return Response.json({ id: 'app_1', slug: 'shop', deployment: d, ...(body?.watch_paths && !old ? { watch_paths: body.watch_paths } : {}) }, { status: 202 });
  } });
});
afterAll(() => server?.stop(true));
let noAddress = false;
let sourceKept = false; // the API says the app's saved source is not live
let refusal = ''; // what an edit is refused with
beforeEach(() => { noAddress = false; sourceKept = false; refusal = ''; calls = []; end = { status: 'live' }; mine = []; uploaded = null; stopped = false; old = false; broken = []; verify = 'missing'; sentCmd = false; notYet = false; ranged = null; hooked = null; traced = {}; previews = {}; pages = false; source = undefined; });
/** The last call of this method: a port scanner on the machine may ask this server a GET of its own. */
const last = (method: string) => calls.filter((c) => c.method === method).at(-1)!;

const pt = (...args: string[]) => ptWith({}, ...args);
const ptIn = (cwd: string, ...args: string[]) => ptRun({ cwd }, args);
const ptWith = (env: Record<string, string>, ...args: string[]) => ptRun({ env }, args);
async function ptRun({ env, cwd, stdin = '' }: { env?: Record<string, string>; cwd?: string; stdin?: string }, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    cwd, stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json', PT_APP_ACCESS_SECRET: '', PT_APP_IMAGE_TOKEN: '', ...env },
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

  test('create needs a port, except from a repository: that one is made in one request, whatever else is set', async () => {
    const source = { kind: 'git', repo: 'https://github.com/me/shop' }, repo = ['create', 'shop', '--repo', source.repo];
    expect((await pt(...repo)).code).toBe(0);
    expect(calls).toEqual([{ method: 'POST', path: '/v1/apps', body: { slug: 'shop', source } }]);
    calls = [];
    // A server that would drop one of these does not take an app without a port either.
    expect((await pt(...repo, '--access', 'password', '--access-secret', 'open-sesame', '--start-cmd', 'node x.js')).code).toBe(0);
    expect(calls).toEqual([{ method: 'POST', path: '/v1/apps', body: { slug: 'shop', source, access_mode: 'password', access_secret: 'open-sesame', start_cmd: ['sh', '-c', 'node x.js'] } }]);
    calls = [];
    const no = await pt('create', 'shop', '--image', 'nginx:1.27');
    expect([no.code, no.err.includes('which port'), calls]).toEqual([1, true, []]);
  });

  test('a protected app is created empty, and sent its source once the answer shows the rule', async () => {
    const r = await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--access', 'password', '--access-secret', 'open-sesame');
    expect(r.code).toBe(0);
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/apps', body: { slug: 'shop', port: 80, access_mode: 'password', access_secret: 'open-sesame' } },
      { method: 'POST', path: '/v1/apps/app_1/deploy', body: { source: { kind: 'image', image: 'nginx:1.27' } } },
    ]);
    expect(r.err).toContain('release 4 (dpl_1)');
    expect(JSON.parse(r.out)).toMatchObject({ access_mode: 'password', deployment: { id: 'dpl_1' } });
    // One anyone may open has nothing to check first.
    calls = [];
    await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--access', 'public');
    expect(calls).toEqual([{ method: 'POST', path: '/v1/apps', body: { slug: 'shop', port: 80, access_mode: 'public', source: { kind: 'image', image: 'nginx:1.27' } } }]);
  });

  test('a protected app whose source is refused is not left behind', async () => {
    broken = ['POST /v1/apps/app_1/deploy'];
    const args = ['create', 'shop', '--image', 'nginx', '--port', '80', '--access', 'token', '--access-secret', 'open-sesame'];
    const r = await pt(...args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('it broke');
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/apps/app_1' });
    broken.push('DELETE /v1/apps/app_1');
    const left = await pt(...args);
    expect(left.err).toContain('it broke');
    expect(left.err).toContain('pt app rm app_1');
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

  test('the login of an image: its password from the variable or the flag, sent with the image and printed nowhere', async () => {
    const image = 'r.example.com/acme/web:1', token = 'giga-mark', env = { PT_APP_IMAGE_TOKEN: token };
    const made = await ptWith(env, 'create', 'shop', '--image', image, '--image-user', 'robot', '--port', '80');
    expect(calls[0]!.body).toEqual({ slug: 'shop', port: 80, source: { kind: 'image', image, username: 'robot', token } });
    const sent = async (e: Record<string, string>, ...args: string[]) => { calls = []; const r = await ptWith(e, 'deploy', 'app_1', ...args); return [r, calls[0]?.body.source] as const; };
    const [flag, one] = await sent(env, '--image', image, '--image-user', 'robot', '--image-token', 'other-mark');
    expect(one).toEqual({ kind: 'image', image, username: 'robot', token: 'other-mark' });
    // Without a user name the variable stays here; a user name alone is for the login the app has.
    expect((await sent(env, '--image', image))[1]).toEqual({ kind: 'image', image });
    expect((await sent({}, '--image', image, '--image-user', 'robot'))[1]).toEqual({ kind: 'image', image, username: 'robot' });
    broken = ['POST /v1/apps/app_1/deploy'];
    const [bad] = await sent(env, '--image', image, '--image-user', 'robot');
    expect(bad.code).not.toBe(0);
    for (const r of [made, flag, bad]) expect(r.out + r.err).not.toMatch(/giga-mark|other-mark/);
  });

  test('a server that drops the login of an image is told apart, before a deploy is waited for; one that could not be read is not', async () => {
    const image = 'r.example.com/acme/web:1', env = { PT_APP_IMAGE_TOKEN: 'giga-mark' }, login = ['--image', image, '--image-user', 'robot', '--wait'];
    const both = () => Promise.all([ptWith(env, 'deploy', 'app_1', ...login), ptWith(env, 'create', 'shop', '--port', '80', '--start-cmd', 'node a.js', ...login)]);
    source = { kind: 'image', image };
    const dropped = await both();
    for (const r of dropped) expect([r.code, r.err.includes('this server does not support image logins'), (r.out + r.err).includes('giga-mark'), r.err.includes('is live')]).toEqual([1, true, false, false]);
    expect(dropped[1]!.err).toContain('created shop → app_1');
    for (source of [{ kind: 'image', image, username: 'robot', has_token: true }, undefined]) for (const r of await both()) expect([r.code, r.err.includes('is live')]).toEqual([0, true]);
    source = { kind: 'image', image };
    expect((await pt('deploy', 'app_1', '--image', image)).code).toBe(0);
  });

  test('set --clear-image-login names no image, so none that was read before is put back, and says when it was refused', async () => {
    const clear = () => pt('set', 'app_1', '--clear-image-login', '--name', 'Shop');
    expect((await clear()).code).toBe(0);
    expect(calls.filter((c) => c.path.startsWith('/v1/apps'))).toEqual([{ method: 'PATCH', path: '/v1/apps/app_1', body: { name: 'Shop', source: { kind: 'image', token: null } } }]);
    for (const [error, said] of [
      ['this app has no image login, so nothing was changed', 'this app has no image login, so nothing was changed'],
      ['source.image: Invalid input: expected string, received undefined', 'this server does not support --clear-image-login, so nothing was changed'],
    ] as const) {
      refusal = error;
      const no = await clear();
      expect([no.code, no.err.includes(said)]).toEqual([1, true]);
    }
  });

  test('env sends only what it names, without reading the rest first; alone it lists', async () => {
    await pt('env', 'app_1', '--set', 'NEW=1,B=2', '--secret', 'KEY=x=y', '--unset', 'MODE');
    expect(calls.filter((c) => c.path.startsWith('/v1/apps'))).toEqual([{ method: 'PATCH', path: '/v1/apps/app_1', body: {
      env_mode: 'merge', runtime_env: { NEW: { value: '1' }, B: { value: '2' }, KEY: { value: 'x=y', secret: true }, MODE: null } } }]);
    calls = [];
    expect(JSON.parse((await pt('env', 'app_1')).out)).toEqual({ TOKEN: { secret: true }, MODE: { secret: false, value: 'a' } });
    expect(calls.filter((c) => c.path.startsWith('/v1/apps')).map((c) => c.method)).toEqual(['GET']);
  });

  test('an edit and a start say that the saved source is not live, and what deploys it', async () => {
    for (const kept of [true, false]) {
      sourceKept = kept;
      for (const args of [['env', 'app_1', '--set', 'NEW=1'], ['set', 'app_1', '--name', 'n'], ['start', 'app_1']])
        expect([args[0], (await ptRun({}, args)).err.includes('its saved source is not live. To deploy that: pt app deploy app_1')]).toEqual([args[0], kept]);
    }
  });

  test('env --secret KEY reads the value from a pipe as it is, and never prints it', async () => {
    const value = '  DUMMY,B=2\nline two==  ';
    const r = await ptRun({ stdin: `${value}\n` }, ['env', 'app_1', '--secret', 'KEY', '--secret', 'A=1,C=3', '--debug', '--no-input']);
    expect([r.code, last('PATCH')?.body]).toEqual([0, { env_mode: 'merge', runtime_env: { KEY: { value, secret: true }, A: { value: '1', secret: true }, C: { value: '3', secret: true } } }]);
    expect(r.out + r.err).not.toMatch(/DUMMY|line two/);
  });

  test('env --secret KEY sends nothing when the name is wrong or named twice, or there is no value', async () => {
    const refused = [
      [['--secret', 'BAD-NAME'], 'DUMMY', 'letters, digits and _'], [['--secret', '__proto__'], 'DUMMY', 'a name no variable can have'],
      [['--secret', 'A', '--secret', 'B'], 'DUMMY', 'one value'], [['--secret', 'A,B'], 'DUMMY', 'one value'],
      ...[['--set', 'KEY=1'], ['--secret', 'KEY=1'], ['--unset', 'KEY']].map((more) => [['--secret', 'KEY', ...more], 'DUMMY', 'named twice'] as const),
      [['--secret', 'KEY'], '', 'the value is empty'], [['--secret', 'KEY'], '\n', 'the value is empty'],
    ] as const;
    const seen = await Promise.all(refused.map(async ([args, stdin, says]) => {
      const r = await ptRun({ stdin }, ['env', 'app_1', ...args]);
      return [args, r.code, r.err.includes(says) ? says : r.err, r.err.includes('DUMMY')];
    }));
    expect(seen).toEqual(refused.map(([args, , says]) => [args, 1, says, false]));
    expect(calls.filter((c) => c.path.startsWith('/v1/apps'))).toEqual([]);
  });

  test('a rollback is queued, not done, and says auto-deploy is paused', async () => {
    const r = await pt('rollback', 'app_1');
    expect(r.err).toContain('rolling back to release 2 as release 4');
    expect(r.err).not.toContain('rolled back');
    expect(r.err).toContain('auto-deploy is paused');
  });

  test('set sends only the flags given; sleeping needs no redeploy and 0 turns it off', async () => {
    const r = await pt('set', 'app_1', '--sleep-after', '0');
    expect(r.code).toBe(0);
    expect(last('PATCH')).toEqual({ method: 'PATCH', path: '/v1/apps/app_1', body: { sleep_after_minutes: null } });
    expect(r.err).toContain('no redeploy needed');
    // A secret in the environment is for an app that is made, not for this one.
    await ptWith({ PT_APP_ACCESS_SECRET: 'open-sesame' }, 'update', 'app_1', '--sleep-after', '15', '--name', 'Shop');
    expect(last('PATCH').body).toEqual({ name: 'Shop', sleep_after_minutes: 15 });
    await pt('set', 'app_1', '--name', '');
    expect(last('PATCH').body).toEqual({ name: null });
    calls = [];
    // What set cannot change is refused with the rest of the line, not skipped.
    for (const [flags, says] of [[[], 'nothing to change'], [['--name'], '--name needs a value'], [['--port', '1e2'], 'the port must be'], [['--cpu', '4', '--sleep-after', '15'], 'unknown flag --cpu']] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  }, 30_000);

  test('--watch-path says which files a push must change, on a repository only, and needs no redeploy', async () => {
    const r = await pt('set', 'app_1', '--watch-path', 'apps/web', '--watch-path', 'docs/a,b.md');
    expect([r.code, last('PATCH').body, r.err.includes('no redeploy needed')]).toEqual([0, { watch_paths: ['apps/web', 'docs/a,b.md'] }, true]);
    await pt('set', 'app_1', '--clear-watch-paths');
    expect(last('PATCH').body).toEqual({ watch_paths: [] });
    const made = await pt('create', 'shop', '--repo', 'https://github.com/me/shop', '--port', '80', '--watch-path', 'go.mod');
    expect([last('POST').body.watch_paths, made.err.includes('every push')]).toEqual([['go.mod'], false]);
    calls = [];
    for (const [args, says] of [
      [['set', 'app_1', '--watch-path', 'a', '--clear-watch-paths'], 'give one'], [['set', 'app_1', '--watch-path', 'a'.repeat(201)], 'the most is 200'],
      [['set', 'app_1', ...Array.from({ length: 21 }, (_, n) => ['--watch-path', `f${n}`]).flat()], 'at most 20'],
      [['create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--watch-path', 'a'], 'goes with --repo'],
    ] as [string[], string][]) expect((await pt(...args)).err).toContain(says);
    expect(calls).toEqual([]);
    // One from before says so: the app would go on to be deployed by every push.
    old = true;
    const no = await pt('set', 'app_1', '--watch-path', 'a');
    expect([no.code, no.err.includes('every push still deploys')]).toEqual([1, true]);
    expect((await pt('create', 'shop', '--repo', 'https://github.com/me/shop', '--port', '80', '--watch-path', 'a')).err).toContain('every push deploys the app');
  }, 60_000);

  test('a stopped app is not told its sleep setting is at work', async () => {
    stopped = true;
    expect((await pt('set', 'app_1', '--sleep-after', '15')).err).toContain('once started: sleeps after 15 idle minutes');
  });

  test('set --sleep-after says background jobs stop, only when it turns sleep on', async () => {
    const says = 'background jobs stop while your app sleeps';
    expect((await pt('set', 'app_1', '--sleep-after', '15')).err).toContain(says);
    expect((await pt('set', 'app_1', '--sleep-after', '0')).err).not.toContain(says);
  });

  test('an app with no address: none is printed as it is made or taken away, and open says why there is none', async () => {
    const made = await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--access', 'none');
    expect(calls[0]!.body).toMatchObject({ access_mode: 'none' });
    expect([made.code, `${made.out}${made.err}`.includes('shop.apps.test')]).toEqual([0, false]);
    noAddress = true;
    const open = await pt('open', 'app_1');
    expect([open.code, open.err.includes('the app has no address'), open.err.includes('--access public')]).toEqual([1, true, true]);
  });

  test('set --health-cmd is run by a shell, --clear-health-cmd takes it away, and --health-path none leaves it on, as the help says', async () => {
    const help = await ptWith({ NODE_ENV: '' }, 'set', '--help');   // no help is printed in a test
    expect((help.out + help.err).replace(/\s+/g, ' ')).toContain('A health command the app has is still what is asked; --clear-health-cmd takes it away');
    for (const [flags, body] of [
      [['--health-cmd', 'pg_isready -q'], { health_cmd: ['sh', '-c', 'pg_isready -q'] }], [['--clear-health-cmd'], { health_cmd: null }], [['--health-path', 'none'], { health_path: null }],
    ] as const) {
      expect((await pt('set', 'app_1', ...flags)).code).toBe(0);
      expect(last('PATCH').body).toEqual(body);
    }
    calls = [];
    for (const [flags, says] of [[['--health-cmd', 'x', '--clear-health-cmd'], 'give one'], [['--health-cmd', ' '], '--health-cmd needs a value']] as const) expect((await pt('set', 'app_1', ...flags)).err).toContain(says);
    old = true;
    expect((await pt('set', 'app_1', '--health-cmd', 'x')).err).toContain('does not support health commands');
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  test('set --access changes who can open the app; the secret comes from its flag or the variable', async () => {
    const secret = 'open-sesame', env = { PT_APP_ACCESS_SECRET: secret };
    const r = await pt('set', 'app_1', '--access', 'password', '--access-secret', secret);
    expect(last('PATCH').body).toEqual({ access_mode: 'password', access_secret: secret });
    expect([r.code, r.err.includes('no redeploy needed'), r.err.includes(secret)]).toEqual([0, true, false]);
    await ptWith(env, 'set', 'app_1', '--access', 'token');
    expect(last('PATCH').body).toEqual({ access_mode: 'token', access_secret: secret });
    // The variable is not for an app made public, nor for a change of something else.
    await ptWith(env, 'set', 'app_1', '--access', 'public');
    expect(last('PATCH').body).toEqual({ access_mode: 'public' });
    // Nor for one that loses its address.
    const none = await ptWith(env, 'set', 'app_1', '--access', 'none');
    expect([last('PATCH').body, none.code]).toEqual([{ access_mode: 'none' }, 0]);
    await ptWith(env, 'set', 'app_1', '--name', 'Shop');
    expect(last('PATCH').body).toEqual({ name: 'Shop' });
    old = true;
    const kept = await pt('set', 'app_1', '--access', 'password', '--access-secret', secret);
    expect([kept.code, kept.err.includes('does not support --access')]).toEqual([1, true]);
    calls = [];
    for (const [flags, says] of [
      [['--access-secret', secret], 'needs --access password or --access token'], [['--access', 'public', '--access-secret', secret], 'needs --access password or --access token'],
      [['--access', 'password'], '--access password needs the password'], [['--access', 'pasword', '--access-secret', secret], '--access is public, password, token or none'],
      [['--access', 'password', '--access-secret', 'open'], 'the password must be 8 to 512 characters'], [['--access', 'token', '--access-secret', `${secret} `], 'no space at either end'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says), bad.err.includes(secret)]).toEqual([flags, 1, true, false]);
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  }, 30_000);

  test('domain add sends the bare host name and prints the two records, with the root-domain note', async () => {
    const r = await pt('domain', 'add', 'app_1', 'https://Shop.dev/');
    expect(last('POST')).toEqual({ method: 'POST', path: '/v1/apps/app_1/domains', body: { hostname: 'shop.dev' } });
    expect(r.err).toMatch(/CNAME\s+shop\.dev\s+shop\.apps\.test/);
    expect(r.err).toMatch(/TXT\s+_platinum-verify\.shop\.dev\s+pt-verify=abc/);
    expect(r.err).toContain('ALIAS record');
    expect(r.err).toContain('pt app domain verify app_1 dom_1');
    // One trailing dot is the DNS root and two are a mistake: the API reads both, so they reach it as typed.
    await pt('domain', 'add', 'app_1', 'example.com..');
    expect(last('POST').body).toEqual({ hostname: 'example.com..' });
  });

  test('traces asks for what the flags say and lists what came; a partial one says so; -o json is the whole answer', async () => {
    const { out, err } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'traces', 'app_1');
    expect(out).toMatch(/2026-12-27 08:05:00 +GET \/orders\/:id +503 +2\.04s +4 +abc1/);
    expect(out).toMatch(/08:05:01 +- +partial +- +2 +abc2/);
    expect(err).toContain('more: the same command with --cursor c1'); expect(err).not.toContain('kept');
    const asked = () => Object.fromEntries(new URL(last('GET').path, 'http://x').searchParams);
    const { since, ...rest } = asked();
    expect(rest).toEqual({ sort: 'new', limit: '50' });
    expect(Math.abs(Date.now() - 3_600_000 - Date.parse(since))).toBeLessThan(60_000);
    expect(JSON.parse((await pt('traces', 'app_1', '--since', '7d', '--slow', '250ms', '--errors', '--route', 'GET /orders/:id')).out)).toMatchObject({ traces: TRACES, older: 'c1' });
    expect(asked()).toMatchObject({ min_ms: '250', errors: 'true', route: 'GET /orders/:id', sort: 'slow' });
    traced = { traces: [], older: null };
    expect((await ptWith({ PLATINUM_OUTPUT: 'table' }, 'traces', 'app_1', '--errors')).err).toContain('no requests with traces in the last 1h match');
    const day = { since: '2026-12-26T10:00:00.000000Z', until: '2026-12-27T00:00:00.000000Z' }, on = 'from 2026-12-26 10:00:00 to 2026-12-27 00:00:00';
    const said = async (more: Record<string, unknown>) => { traced = more; return (await ptWith({ PLATINUM_OUTPUT: 'table' }, 'traces', 'app_1')).err; };
    const limit = 'the daily limit was used up', gone = ': requests of that time can be missing';
    expect(await said({ capped: [day] })).toContain(`${limit} ${on}${gone}`);
    expect(await said({ capped: [day, { ...day, until: '2999-01-01T00:00:00Z' }] })).toContain(`${limit} ${on}, since 2026-12-26 10:00:00${gone}`);
    // Left out on purpose is not the limit, and is said beside it.
    const busy = await said({ capped: [day], sampled: [{ ...day, one_of: 4 }, { ...day, one_of: 7 }] });
    expect(busy).toContain(`1 in 4 traces kept ${on}, 1 in 7 traces kept ${on}`); expect(busy).toContain(limit);
    expect(await said({ sampled: Array(5).fill({ ...day, one_of: 2 }) })).toMatch(/00:00:00 and 2 more/);
    expect(await said({ sampled: [{ ...day, one_of: 4 }] })).not.toContain(limit);
    traced = { traces: [{ ...TRACES[0], incomplete: true }, TRACES[1]] };
    const some = (await ptWith({ PLATINUM_OUTPUT: 'table' }, 'traces', 'app_1')).out;
    expect(some).toMatch(/2\.04s +4 or more +abc1/); expect(some).toMatch(/- +2 +abc2/);
  }, 30_000);

  test('traces goes on where the last page ended, with the filters and none of the time', async () => {
    const seen: string[] = [], line = ['traces', 'app_1', '--since', '7d', '--slow', '1s', '--errors', '--route', 'GET /orders/:id'];
    let next: string[] = [], err = '';
    for (let n = 0; n < 2; n++) {
      const r = await ptWith({ PLATINUM_OUTPUT: 'table' }, ...line, ...next);
      seen.push(...r.out.match(/abc\d/g) ?? []); err = r.err;
      next = /the same command with (--cursor) (\S+)/.exec(err)?.slice(1) ?? [];
    }
    expect([seen, next]).toEqual([['abc1', 'abc2', 'abc3'], []]); expect(err).not.toContain('more');
    expect(Object.fromEntries(new URL(last('GET').path, 'http://x').searchParams)).toEqual({ cursor: 'c1', min_ms: '1000', errors: 'true', route: 'GET /orders/:id', limit: '50' });
    const { older } = JSON.parse((await pt('traces', 'app_1')).out);
    expect(JSON.parse((await pt('traces', 'app_1', '--cursor', older)).out).traces[0].id).toBe('abc3');
  }, 30_000);

  test('traces says from when on requests are kept, where that is later than what was asked for', async () => {
    const at = new Date(Date.now() - 7.5 * 86_400_000), kept = at.toISOString().slice(0, 19).replace('T', ' ');
    const said = async (more: object, ...args: string[]) => { traced = { kept_since: at.toISOString(), ...more }; return (await ptWith({ PLATINUM_OUTPUT: 'table' }, 'traces', 'app_1', ...args)).err; };
    expect(await said({}, '--since', '30d')).toContain(`kept since ${kept}`);
    expect(await said({}, '--since', '7d')).not.toContain('kept');
    expect(await said({ traces: [], older: null }, '--since', '30d')).toContain(`no requests with traces since ${kept}: older ones are not kept`);
    expect(await said({ traces: [], older: null }, '--since', '30d', '--errors')).toContain(`no requests with traces since ${kept} match: older ones are not kept`);
    expect(await said({ traces: [], older: null }, '--since', '7d')).toContain('no requests with traces in the last 7d');
  }, 30_000);

  test('trace shows the steps under each other, what failed and what has not arrived', async () => {
    const { out } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'trace', 'app_1', 'abc1');
    expect(out).toMatch(/GET \/orders\/:id +0ms +2\.04s +failed *\n {2}pool\.acquire +3\.4ms +2\.00s +no connection free/);
    // Each has words of its own.
    const words = { partial: 'its first step has not arrived', incomplete: 'some of its steps may be missing', truncated: 'it has more steps than fit here, 2 are shown' };
    for (const own of Object.keys(words)) { traced = { [own]: true }; const { err } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'trace', 'app_1', 'abc1'); expect([own, ...Object.entries(words).filter(([, w]) => err.includes(w)).map(([k]) => k)]).toEqual([own, own]); }
    const gone = await pt('trace', 'app_1', 'gone');
    expect([gone.code, gone.err.includes('this trace is not kept')]).toEqual([1, true]);
  }, 30_000);

  test('traces refuses a time it cannot read before any call, and says when the server has none', async () => {
    for (const flags of [['--since', 'yesterday'], ['--slow', '0s'], ['--slow', '5']]) expect([flags, (await pt('traces', 'app_1', ...flags)).err.includes('must be a time')]).toEqual([flags, true]);
    // The API takes whole milliseconds, eight digits of them, and 31 days.
    for (const [flag, v, why] of [['--slow', '0.5ms', 'whole milliseconds'], ['--slow', '1.5ms', 'whole milliseconds'], ['--slow', '0.0001ms', 'whole milliseconds'], ['--slow', '1000000.5ms', 'whole milliseconds'], ['--slow', `1.${'0'.repeat(30)}1s`, 'whole milliseconds'], ['--since', '604800.0001s', 'whole milliseconds'], ['--slow', '2d', 'under 28 hours'], ['--slow', `${'9'.repeat(400)}s`, 'under 28 hours'], ['--since', '31d', 'less than 31 days'], ['--since', '60d', 'less than 31 days']]) expect([v, (await pt('traces', 'app_1', flag, v)).err.includes(why)]).toEqual([v, true]);
    expect(calls).toEqual([]);
    for (const [v, ms] of [['1.001s', '1001'], ['0.29s', '290'], ['99999.999s', '99999999'], ['1.50000s', '1500']]) { await pt('traces', 'app_1', '--slow', v, '--since', '30d'); expect(new URL(last('GET').path, 'http://x').searchParams.get('min_ms')).toBe(ms); }
    old = true;
    for (const args of [['traces', 'app_1'], ['trace', 'app_1', 'abc1']]) { const r = await pt(...args); expect([r.code, r.err.includes('this server has no traces for apps yet')]).toEqual([1, true]); }
  }, 30_000);

  test('steps that ran again and again are one line, and none is lost when its parent is', () => {
    const lines = traceLines([step('r', null, 'root', 0, 100), ...[1, 2, 3, 4].map((n) => step(`q${n}`, 'r', 'SELECT', n * 10, 5)), step('in', 'q2', 'parse', 21, 1), step('o', 'gone', 'orphan', 50, 1), step('x', 'y', 'x', 60, 1), step('y', 'x', 'y', 61, 1)]);
    expect(lines.map((l) => [l.step, l.at, l.ms])).toEqual([['root', 0, 100], ['  SELECT ×3', 10, 15], ['  SELECT', 20, 5], ['    parse', 21, 1], ['orphan', 50, 1], ['x', 60, 1], ['  y', 61, 1]]);
  });

  test('steps that ran at the same time took the time they cover, and requests are never one line', () => {
    const said = (spans: any[]) => traceLines(spans).map((l) => [l.step, l.ms]);
    expect(said([step('r', null, 'root', 0, 100), ...[1, 2, 3].map((n) => step(`q${n}`, 'r', 'SELECT', n * 10, 50))])).toEqual([['root', 100], ['  SELECT ×3', 70]]);
    expect(said([1, 2, 3].map((n) => step(`r${n}`, null, 'GET /', n * 10, 5)))).toEqual([['GET /', 5], ['GET /', 5], ['GET /', 5]]);
  });

  test('requests one request made are lines of their own, beside steps of the same name that are not', () => {
    const own = [1, 2, 3].map((n) => step(`r${n}`, 'r', 'GET /a', n * 10, 5, { entry: true, error: n === 2 })), plain = [4, 5, 6].map((n) => step(`s${n}`, 'r', 'GET /a', n * 10, 5));
    expect(traceLines([step('r', null, 'root', 0, 100, { entry: true }), ...own, ...plain]).map((l) => [l.step, l.at, l.error])).toEqual([['root', 0, null], ['  GET /a', 10, null], ['  GET /a', 20, 'failed'], ['  GET /a', 30, null], ['  GET /a ×3', 40, null]]);
  });

  test('a chain as deep as an answer is long is printed whole, and no wider for it', async () => {
    const chain = (n: number) => Array.from({ length: n }, (_, i) => step(`s${i}`, i ? `s${i - 1}` : null, `step ${i}`, i / 10, 1000 - i / 5)), deep = chain(2000);
    expect(traceLines(chain(50_000))).toHaveLength(50_000);   // nowhere near where a stack ends
    traced = { spans: deep };
    const { code, out } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'trace', 'app_1', 'abc1'), rows = out.trimEnd().split('\n').slice(-2000);
    expect([code, rows[0].startsWith('step 0 '), rows[1].startsWith('  step 1 '), rows[1999].trimStart().split(/ {2,}/)[0]]).toEqual([0, true, true, 'step 1999']);
    expect(Math.max(...rows.map((r) => r.length))).toBeLessThan(100);
  }, 30_000);

  test('alert ls shows how each one stands, what it waits for and how it last ended; -o json is the whole answer', async () => {
    const { out } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'alert', 'ls', 'app_1');
    expect(out).toMatch(/app_down +firing +2m +email, webhook +2026-12-27 08:05:00 +-/);
    expect(out).toMatch(/deploy_failed +ok +- +email, webhook +- +-/);
    expect(out).toMatch(/cpu +off +above 90%, 10m +email +-/);
    expect(out).toMatch(/disk +no recent data +above 80%, 10m +email, webhook +2026-12-26 08:05:00 +app fell asleep/);
    expect(JSON.parse((await pt('alert', 'ls', 'app_1')).out)).toMatchObject({ alerts: ALERTS, channels: { email: true } });
  });

  test('an app without alerts, like a preview, says so; -o json is still the answer, and a change is refused in the server\'s words', async () => {
    const { code, out, err } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'alert', 'ls', 'app_pr');
    expect([code, out, err.includes('this app has no alerts')]).toEqual([0, '', true]);
    expect(JSON.parse((await pt('alert', 'ls', 'app_pr')).out)).toEqual({ alerts: [], events: [], channels: { email: true, webhook: true } });
    const set = await pt('alert', 'set', 'app_pr', 'app_down', '--off');
    expect([set.code, set.err.includes('this app is a preview of a pull request')]).toEqual([1, true]);
  });

  test('alert ls names only those that can be told: no mail set up and no webhook is nobody', async () => {
    channels = { email: false, webhook: false };
    const { out } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'alert', 'ls', 'app_1');
    channels = { email: true, webhook: true };
    expect(out).toMatch(/app_down +firing +2m +nobody +2026/);
  });

  test('alert set sends only what was given, reset asks for the default, and both say how it is now', async () => {
    const r = await pt('alert', 'set', 'app_1', 'cpu', '--on', '--above', '72.5', '--for', '10m', '--webhook', 'on');
    expect(last('PUT')).toEqual({ method: 'PUT', path: '/v1/apps/app_1/alerts/cpu', body: { on: true, threshold: 72.5, for_minutes: 10, webhook: true } });
    expect(r.err).toContain('cpu is on (above 72.5%, 10m), tells by email, webhook');
    expect((await pt('alert', 'set', 'app_1', 'app-down', '--off')).err).toContain('app_down is off');
    expect(last('PUT').body).toEqual({ on: false });
    expect((await pt('alert', 'set', 'app_1', 'app_down', '--email', 'off', '--webhook', 'off')).err).toContain('app_down is on (2m), tells nobody');
    expect((await pt('alert', 'reset', 'app_1', 'cpu')).err).toContain('cpu is off');
    expect(last('DELETE').path).toBe('/v1/apps/app_1/alerts/cpu');
  }, 30_000);

  test('alert set refuses what it cannot read before any call, and says when the server has no alerts', async () => {
    for (const [flags, says] of [
      [[], 'nothing to change'], [['--on', '--off'], 'give one'], [['--above', 'high'], '--above must be a number'], [['--for', '90s'], '--for must be minutes'], [['--email', 'yes'], '--email is on or off'],
    ] as const) {
      const bad = await pt('alert', 'set', 'app_1', 'app_down', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([]);
    const typo = await pt('alert', 'set', 'app_1', 'app_dwon', '--on');
    expect([typo.code, typo.err.includes('no such alert; there are app_down, deploy_failed, cpu, disk')]).toEqual([1, true]);
    old = true;
    for (const args of [['ls', 'app_1'], ['set', 'app_1', 'app_down', '--on'], ['reset', 'app_1', 'app_down']]) {
      const r = await pt('alert', ...args);
      expect([args[0], r.code, r.err.includes('this server has no alerts for apps yet')]).toEqual([args[0], 1, true]);
    }
  }, 30_000);

  test('preview ls shows what became of each pull request, and says once what several wait for; -o json is the whole answer', async () => {
    const { out, err } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'preview', 'ls', 'app_1');
    expect(out).toMatch(/#7 +sleeping +aaaaaaa +aaaaaaa +shop-pr-7\.apps\.test +app_p7 +Buy (now ){11}n…/);
    expect(out).toMatch(/#8 +failed +bbbbbbb +fffffff +shop-pr-8\.apps\.test +app_p8 +Change 8/);
    expect(out).toMatch(/#9 +waiting +ccccccc +- +- +- +Change 9/);
    expect(out).toMatch(/#11 +deleted +- +- +- +- +-/);
    expect(err).toBe('• #8: the build ended with 1\n• #9, #10: Builds took 4 hours in the last 24.\n');
    expect(JSON.parse((await pt('preview', 'ls', 'app_1')).out)).toEqual({ enabled: true, paused_by: null, total: 5, pull_requests: PULLS });
  });

  test('preview ls says when there are none and why, and when there are more', async () => {
    const says = async (its: Record<string, unknown>) => { previews = its; const { code, out, err } = await ptWith({ PLATINUM_OUTPUT: 'table' }, 'preview', 'ls', 'app_1'); return [code, out.split('\n').length - 1, err]; };
    expect(await says({ total: 0, pull_requests: [] })).toEqual([0, 0, 'no pull request has a preview, or waits for one\n']);
    expect(await says({ enabled: false, total: 0, pull_requests: [] })).toEqual([0, 0, '• previews are not turned on for this app\n']);
    expect((await says({ enabled: false, paused_by: 'disconnected', total: 0, pull_requests: [] }))[2]).toBe('• previews are paused: the connection that they were turned on for was removed\n');
    expect(await says({ enabled: false, paused_by: 'later', total: 201, pull_requests: PULLS.slice(0, 1) })).toEqual([0, 2, '• previews are paused\nthe first 1 of 201\n']);
  }, 30_000);

  test('preview deploy asks for the number, with # or without, and refuses what is none before any call', async () => {
    for (const n of ['7', '#7']) {
      const r = await pt('preview', 'deploy', 'app_1', n);
      expect([r.code, r.err, JSON.parse(r.out).number]).toEqual([0, '✓ #7 is in line to be deployed\n  how it goes: pt app preview ls app_1\n', 9]);
      expect(last('POST')).toEqual({ method: 'POST', path: '/v1/apps/app_1/previews/7/deploy', body: {} });
    }
    calls = [];
    for (const n of ['0', '7.5', 'seven', '7/deploy']) expect([n, (await pt('preview', 'deploy', 'app_1', n)).err.includes('NUMBER is the number of a pull request')]).toEqual([n, true]);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    const closed = await pt('preview', 'deploy', 'app_1', '12');
    expect([closed.code, closed.err]).toEqual([1, '✗ (409) the pull request is closed [no_preview]\n']);
    old = true;
    for (const args of [['ls', 'app_1'], ['deploy', 'app_1', '7']]) {
      const r = await pt('preview', ...args);
      expect([args[0], r.code, r.err.includes('this server has no previews of pull requests yet, or this organization has no apps')]).toEqual([args[0], 1, true]);
    }
  }, 30_000);

  test('domain redirect sends one domain to another, and --off serves the app on it again; neither or both is refused', async () => {
    const path = '/v1/apps/app_1/domains/dom_1';
    const on = await pt('domain', 'redirect', 'app_1', 'dom_1', 'www.shop.dev');
    expect([on.code, last('PATCH')]).toEqual([0, { method: 'PATCH', path, body: { redirect_to: 'www.shop.dev' } }]);
    expect(on.err).toContain('shop.dev redirects to www.shop.dev');
    const off = await pt('domain', 'redirect', 'app_1', 'dom_1', '--off');
    expect([off.code, last('PATCH')]).toEqual([0, { method: 'PATCH', path, body: { redirect_to: null } }]);
    expect(off.err).toContain('shop.dev serves the app');
    const sent = calls.length;
    for (const bad of [[], ['www.shop.dev', '--off']]) expect((await pt('domain', 'redirect', 'app_1', 'dom_1', ...bad)).code).not.toBe(0);
    expect(calls.slice(sent).filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  test('hook create prints the key once, in a header; it ends the hook the app has only with --replace; rm removes it', async () => {
    const line = `curl -X POST -H "Authorization: Bearer ${KEY}" http://127.0.0.1:${server.port}/v1/apps/app_1/deploy-hook/run\n`;
    const made = await ptWith({ PLATINUM_OUTPUT: 'table', PLATINUM_DEBUG: '1' }, 'hook', 'create', 'app_1');
    expect([made.code, made.out]).toEqual([0, line]);
    expect(made.err).toContain('shown this once');
    expect(made.err).not.toContain(KEY);
    expect(JSON.parse((await pt('hook', 'create', 'app_1')).out)).toEqual({ url: `http://127.0.0.1:${server.port}/v1/apps/app_1/deploy-hook/run`, key: KEY, created_at: '2026-12-28T10:00:00Z' });
    hooked = { created_at: '2026-12-01T10:00:00Z' }; calls = [];
    const no = await pt('hook', 'create', 'app_1');
    expect([no.code, no.err.includes('--replace'), calls.filter((c) => c.method !== 'GET')]).toEqual([1, true, []]);
    expect((await pt('hook', 'create', 'app_1', '--replace')).code).toBe(0);
    expect(last('POST').path).toBe('/v1/apps/app_1/deploy-hook');
    expect((await pt('hook', 'rm', 'app_1')).code).toBe(0);
    expect(last('DELETE').path).toBe('/v1/apps/app_1/deploy-hook');
    old = true; calls = [];
    expect((await pt('hook', 'create', 'app_1')).err).toContain('has no deploy hooks yet');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  }, 30_000);

  test('domain verify says why it failed and what to add; once DNS is right it says so', async () => {
    const bad = await pt('domain', 'verify', 'app_1', 'dom_1');
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('not verified: no TXT record "pt-verify=abc" at _platinum-verify.shop.dev yet');
    expect(bad.err).toContain('[txt_missing]');
    expect(bad.err).toMatch(/TXT\s+_platinum-verify\.shop\.dev\s+pt-verify=abc/);
    // DNS that did not answer decided nothing: the records may be right, so nothing says to add them.
    verify = 'timeout';
    const later = await pt('domain', 'verify', 'app_1', 'dom_1');
    expect(later.code).not.toBe(0);
    expect(later.err).toContain('did not answer');
    expect(later.err).not.toContain('Add these records');
    // A domain that serves is not cut off by one wrong answer, and is not called unverified.
    verify = 'failing';
    const wrong = await pt('domain', 'verify', 'app_1', 'dom_1');
    expect(wrong.code).not.toBe(0);
    expect(wrong.err).toContain('the domain still serves, but its DNS is wrong: no TXT record');
    verify = 'ok';
    const ok = await pt('domain', 'verify', 'app_1', 'dom_1');
    expect(ok.code).toBe(0);
    expect(ok.err).toContain('shop.dev is active');
  }, 30_000);

  test('domain ls and rm; a domain id that is not one is refused before any call', async () => {
    expect(JSON.parse((await pt('domain', 'ls', 'app_1')).out)[0].hostname).toBe('shop.dev');
    const rm = await pt('domain', 'rm', 'app_1', 'dom_1');
    expect(last('DELETE')).toEqual({ method: 'DELETE', path: '/v1/apps/app_1/domains/dom_1', body: null });
    expect(JSON.parse(rm.out)).toEqual({ id: 'dom_1', deleted: true });
    calls = [];
    expect((await pt('domain', 'rm', 'app_1', '../x')).err).toContain('domain id must be');
    expect((await pt('domain', 'rm', 'app_1', 'dom_1', 'dom_2')).err).toContain('only ID and DOMAIN is expected');
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
  }, 30_000);

  test('an app at its domain limit is told at once, not asked again', async () => {
    const r = await pt('domain', 'add', 'app_1', 'full.dev');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('at most 10 custom domains');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  test('set --release-cmd is run by a shell, as one string, and deploys again; --clear-release-cmd takes it away', async () => {
    const r = await pt('set', 'app_1', '--release-cmd', 'npm run migrate && echo done');
    expect(last('PATCH').body).toEqual({ release_cmd: ['sh', '-c', 'npm run migrate && echo done'] });
    expect([r.code, r.err.includes('saved, deploying as release 4')]).toEqual([0, true]);
    expect((await pt('set', 'app_1', '--clear-release-cmd', '--port', '90')).code).toBe(0);
    expect(last('PATCH').body).toEqual({ release_cmd: null, port: 90 });
    calls = [];
    for (const [flags, says] of [
      [['--release-cmd', 'x', '--clear-release-cmd'], 'give one'], [['--release-cmd', ''], '--release-cmd needs a value'], [['--release-cmd', '  \n'], '--release-cmd needs a value'],
      [['--release-cmd', 'a', '--release-cmd', 'b'], 'more than once'], [['--release-cmd', 'x'.repeat(4097)], 'the most is 4096'], [['--clear-release-cmd=false'], 'nothing to change'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    // An API that would ignore it saves nothing else of the edit either: that would deploy, without the migration.
    old = true;
    for (const flags of [['--release-cmd', 'x', '--port', '90'], ['--clear-release-cmd']]) {
      const no = await pt('set', 'app_1', ...flags);
      expect([no.code, no.err.includes('does not support release commands, so nothing was changed')]).toEqual([1, true]);
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  }, 30_000);

  test('set --start-cmd is run by a shell, as one string, and deploys again; --clear-start-cmd goes back to the image\'s', async () => {
    const start_cmd = ['sh', '-c', 'node worker.js --name "a b"'];
    const r = await pt('set', 'app_1', '--start-cmd', start_cmd[2]!);
    expect([last('PATCH').body, r.code, r.err.includes('saved, deploying as release 4')]).toEqual([{ start_cmd }, 0, true]);
    expect((await pt('set', 'app_1', '--clear-start-cmd', '--port', '90')).code).toBe(0);
    expect(last('PATCH').body).toEqual({ start_cmd: null, port: 90 });
    calls = [];
    for (const [flags, says] of [
      [['--start-cmd', 'x', '--clear-start-cmd'], 'give one'], [['--start-cmd', ''], '--start-cmd needs a value'], [['--start-cmd', '  \n'], '--start-cmd needs a value'],
      [['--start-cmd', 'x'.repeat(4097)], '--start-cmd is 4097 characters; the most is 4096'], [['--clear-start-cmd=false'], 'nothing to change'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    // One that would ignore it is sent nothing: the rest of the edit would deploy. One that refuses it says so itself.
    old = true;
    for (const flags of [['--start-cmd', 'x', '--port', '90'], ['--clear-start-cmd']]) {
      const no = await pt('set', 'app_1', ...flags);
      expect([no.code, no.err.includes('does not support start commands, so nothing was changed')]).toEqual([1, true]);
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    old = false; notYet = true;
    const no = await pt('set', 'app_1', '--start-cmd', 'x');
    expect([no.code, no.err.includes('start_cmd: not available yet')]).toEqual([1, true]);
  }, 30_000);

  test('set --extra-port sends the port by its name, prints its address and deploys again; --clear-extra-port takes it off', async () => {
    const r = await pt('set', 'app_1', '--extra-port', 'admin=9000');
    expect([last('PATCH').body, r.code, r.err.includes('admin: https://shop--admin.apps.test/'), r.err.includes('saved, deploying as release 4')]).toEqual([{ ports: { admin: 9000 } }, 0, true, true]);
    expect((await pt('set', 'app_1', '--clear-extra-port', '--port', '90')).code).toBe(0);
    expect(last('PATCH').body).toEqual({ ports: null, port: 90 });
    calls = [];
    for (const [flags, says] of [
      [['--extra-port', 'a=1', '--clear-extra-port'], 'give one'], [['--extra-port', '9000'], 'NAME=PORT'], [['--extra-port', 'a=1=2'], 'NAME=PORT'], [['--extra-port', '=1'], 'NAME=PORT'],
      [['--extra-port', 'a='], 'a whole number from 1 to 65535'], [['--extra-port', 'a=0'], 'a whole number from 1 to 65535'], [['--extra-port', 'a=1e3'], 'a whole number from 1 to 65535'],
      [['--extra-port', 'Admin=9000'], 'lowercase'], [['--extra-port', 'a--b=9000'], 'lowercase'], [['--extra-port', 'a=90', '--port', '90'], '90 is the main port'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    // One that would ignore it is sent nothing: the rest of the edit would deploy. One that refuses it says so itself.
    old = true;
    for (const flags of [['--extra-port', 'a=1', '--port', '90'], ['--clear-extra-port']]) {
      const no = await pt('set', 'app_1', ...flags);
      expect([no.code, no.err.includes('does not support an extra port, so nothing was changed')]).toEqual([1, true]);
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    old = false; notYet = true;
    const no = await pt('set', 'app_1', '--extra-port', 'a=1');
    expect([no.code, no.err.includes('ports: not available yet')]).toEqual([1, true]);
  });
  test('set --replicas is a number of VMs, or a range that says which CPU load to stay under; neither deploys', async () => {
    const had = { min: 1, max: 3, cpu: 50 };
    for (const [flags, has, body] of [
      [['--replicas', '3'], null, { replicas: 3 }], [['--replicas', '3'], had, { replicas: 3, autoscale: null }],
      [['--replicas', '1-5'], null, { autoscale: { min: 1, max: 5, cpu: 70 } }], [['--replicas', '1-5'], had, { autoscale: { min: 1, max: 5, cpu: 50 } }],
      [['--replicas', ' 2 - 10 ', '--replicas-cpu', '60'], had, { autoscale: { min: 2, max: 10, cpu: 60 } }],
    ] as const) {
      ranged = has;
      const r = await pt('set', 'app_1', ...flags);
      expect([flags, last('PATCH').body, r.code, r.err.includes('no redeploy needed')]).toEqual([flags, body as any, 0, true]);
    }
    calls = [];
    for (const [flags, says] of [
      [['--replicas', '0'], '--replicas must be a whole number from 1 to 10'], [['--replicas', '11'], '--replicas must be a whole number from 1 to 10'], [['--replicas', 'many'], '--replicas must be a whole number from 1 to 10'], [['--replicas', '1-11'], 'a range from 1 to 10'],
      [['--replicas', '5-1'], 'the smaller number first'], [['--replicas', '1-5', '--replicas-cpu', '95'], '--replicas-cpu must be a whole number from 10 to 90'], [['--replicas', '3', '--replicas-cpu', '70'], 'needs a range'], [['--replicas-cpu', '70'], 'needs a range'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    old = true;
    const no = await pt('set', 'app_1', '--replicas', '1-5', '--port', '90');
    expect([no.code, no.err.includes('does not support a range of --replicas, so nothing was changed')]).toEqual([1, true]);
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  }, 60_000);

  test('volumes: create mounts each --volume; set replaces them all, or clears them', async () => {
    const both = { '/data': { volume: 'data' }, '/models': { volume: 'models', read_only: true, subdir: '/v2' } };
    await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--volume', 'data:/data', '--volume', 'models:/models:ro:subdir=/v2');
    expect(last('POST').body.volumes).toEqual(both);
    // -v and --volume together: every mount is kept, whichever way it was written.
    await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '-v', 'data:/data', '--volume', 'models:/models:ro:subdir=/v2');
    expect(last('POST').body.volumes).toEqual(both);
    await pt('set', 'app_1', '--volume=data:/data', '-qv', 'models:/models:ro:subdir=/v2');
    expect(last('PATCH').body).toEqual({ volumes: both });
    const cleared = await pt('set', 'app_1', '--clear-volumes');
    expect(last('PATCH').body).toEqual({ volumes: {} });
    // The API does not say whether the mounts are new ones, so nothing claims the secret changed.
    expect(cleared.err).toContain('if this changed the mounts, the push webhook has a new secret');
    calls = [];
    // set replaces the whole map: a mount or a clear that is misread would take the others away.
    for (const [flags, says] of [
      [['-vq', 'data:/data', '--volume', 'models:/models:ro'], 'write -v on its own'], [['--clear-volumes', '--clear-volumes=false'], 'more than once'],
      [['--clear-volumes=false'], 'nothing to change'], [['-v', 'data:/data', '--volume', ''], '--volume needs a value'], [['-v', 'data:/data', '--clear-volumes'], 'give one'],
      [['-v', 'data:/data:subdir=/public:subdir='], 'give subdir once'], [['-v', 'data:/data:ro:rw'], 'give ro or rw once'],
    ] as const) {
      const bad = await pt('set', 'app_1', ...flags);
      expect([flags, bad.code, bad.err.includes(says)]).toEqual([flags, 1, true]);
    }
    expect(calls.filter((c) => c.method !== 'GET' && c.method !== 'HEAD')).toEqual([]);
  }, 30_000);

  test('cancel finds the deployment that is running', async () => {
    await pt('cancel', 'app_1');
    expect(calls.at(-1)!.path).toBe('/v1/apps/app_1/deployments/dpl_1/cancel');
  });

  test('cancel, rm, stop and rollback say when the release command they ended may have run, however quiet', async () => {
    const all = [['cancel', 'app_1'], ['rm', 'app_1'], ['delete', 'app_1'], ['stop', 'app_1'], ['rollback', 'app_1'], ['cancel', 'app_1', '-q']];
    for (const said of [false, true]) {
      sentCmd = said;
      const now = await Promise.all(all.map((line) => pt(...line)));
      expect(all.map((line, i) => [line.join(' '), now[i]!.code, now[i]!.err.includes('release command had been sent, and may have run')])).toEqual(all.map((line) => [line.join(' '), 0, said]));
    }
  }, 30_000);

  test('--release-cmd is run by a shell, as one string', async () => {
    const r = await pt('create', 'shop', '--image', 'shop:1', '--port', '3000', '--release-cmd', 'npm run migrate && echo done');
    expect(r.code).toBe(0);
    expect(calls[0]!.body.release_cmd).toEqual(['sh', '-c', 'npm run migrate && echo done']);
    expect((await pt('deploy', 'app_1', '--release-cmd', 'x')).err).toContain('--release-cmd: only when deploying a folder');
  });
});

test('flags that contradict or say nothing are refused', () => {
  expect(() => sourceOf({ image: 'a:1', repo: 'https://x/y' })).toThrow('give one');
  expect(() => sourceOf({ branch: 'dev' })).toThrow('go with --repo');
  for (const args of [{ 'image-user': 'a' }, { 'image-token': 'b' }, { 'image-user': 'a', repo: 'https://x/y' }]) expect(() => sourceOf(args)).toThrow('go with --image');
  expect(() => sourceOf({ image: 'a:1', 'image-token': 'b' })).toThrow('needs --image-user');
  expect(() => sourceOf({ image: 'a:1', branch: 'dev' })).toThrow('go with --repo');
  expect(sourceOf({})).toBeUndefined();
  expect(() => parseEnv('A', 'env')).toThrow('entry 1 is not KEY=value');
});

test('a mount says one thing: a word that is missing, repeated or against another is refused', () => {
  expect(appVolumes(['data:/data:rw', 'vol_01TEST00000000000000000001:/m:subdir=/a b:ro'])).toEqual({ '/data': { volume: 'data' }, '/m': { volume: 'vol_01TEST00000000000000000001', read_only: true, subdir: '/a b' } });
  for (const [flags, says] of [
    [['data'], 'where to mount it'], [['data:ro:/data'], 'where to mount it'], [[':/data'], 'name or id'], [['data:/data:optional'], 'takes ro and subdir, nothing else'], [['data:/data:'], 'nothing else'],
    [['data:/data:subdir=/public:subdir='], 'give subdir once'], [['data:/data:subdir='], 'subdir needs a folder'], [['data:/data:ro:rw'], 'give ro or rw once'], [['data:/data:ro:ro'], 'give ro or rw once'], [['a:/x', 'b:/x'], '--volume number 2: another volume'],
  ] as const) expect(() => appVolumes([...flags])).toThrow(says);
});

test('settings are read as typed and checked as they will be sent', () => {
  const read = (args: Record<string, unknown>) => checkSettings(settingsOf(args));
  expect(read({ name: ' Shop ', 'sleep-after': '015' })).toEqual({ name: 'Shop', sleep_after_minutes: 15 });
  expect(read({ name: '', 'sleep-after': '0' })).toEqual({ name: null, sleep_after_minutes: null });
  expect(read({ port: '8080', 'health-path': 'up', cpu: '2', ram: '512', region: 'eu', env: ['A=1'], secret: ['T=x=y'], 'build-env': ['B=2'] })).toEqual({
    port: 8080, health_path: '/up', cpu: 2, ram_mb: 512, region: 'eu', runtime_env: { A: { value: '1' }, T: { value: 'x=y', secret: true } }, build_env: { B: { value: '2' } } });
  expect(read({ volume: ['data:/data:subdir=/a/../b'] })).toEqual({ volumes: { '/data': { volume: 'data', subdir: '/a/../b' } } });
  const x = (n: number) => 'x'.repeat(n);
  expect(read({ 'health-path': x(511) }).health_path).toHaveLength(512);
  for (const [args, says] of [
    [{ port: '0' }, 'the port must be'], [{ port: '65536' }, 'the port must be'], [{ port: '1e2' }, 'the port must be'], [{ port: '0x10' }, 'the port must be'], [{ port: ' 80' }, 'the port must be'],
    [{ cpu: '17' }, 'from 1 to 16'], [{ cpu: 'two' }, 'from 1 to 16'], [{ cpu: '1.5' }, 'from 1 to 16'], [{ cpu: '-1' }, 'from 1 to 16'], [{ ram: '10' }, 'from 384 to 32768'], [{ ram: '1e3' }, 'from 384 to 32768'],
    [{ 'sleep-after': '1441' }, 'from 0 to 1440'], [{ 'sleep-after': '-1' }, 'from 0 to 1440'], [{ 'sleep-after': '2.5' }, 'from 0 to 1440'], [{ name: x(129) }, 'the name is 129'],
    [{ volume: ['data:/'] }, 'is not a folder like /data'], [{ volume: ['data:/a/../b'] }, 'is not a folder like /data'], [{ volume: ['data:/a b'] }, 'is not a folder like /data'], [{ volume: ['data:/etc/app'] }, 'is in /etc, which belongs to the system'],
    [{ volume: [`data:/${'あ'.repeat(350)}`] }, 'is 1051 bytes long; the most is 1024'], [{ volume: ['a:/data', 'b:/data/in'] }, "inside another's"],
    [{ volume: ['data:/data:subdir=public'] }, 'subdir does not start with /'], [{ volume: ['data:/data:subdir=/../uploads'] }, 'subdir leaves the volume'], [{ volume: ['data:/data:subdir=/a/../../b'] }, 'subdir leaves the volume'],
    [{ 'health-path': x(512) }, 'the health path is 513 characters'], [{ region: x(65) }, 'the region is 65'],
    [{ env: [`${x(257)}=1`] }, 'name is 257 characters'], [{ secret: ['1A=x'] }, 'does not start with a digit'], [{ 'build-env': [`A=${x(65537)}`] }, 'value is 65537'],
  ] as const) expect(() => read(args)).toThrow(says);
});

test('a coloured status keeps its colour in a table, while server text is still made safe', () => {
  const cyan = (v: string) => `\x1b[36m${v}\x1b[39m`;
  const out = toTable([{ hostname: 'a\x1b]8;;x\x07', status: 'verified' }], [{ key: 'hostname' }, { key: 'status', color: () => cyan }]);
  expect(out).toContain('\x1b[36mverified\x1b[39m');
  expect(out).not.toContain('?[36m');
  expect(out).toContain('a?]8;;x?');
});

describe('pt app deploy <folder>', () => {
  let root = '';
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'pt-app-test-')); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  /** A folder of these files; `git` makes it a checkout. */
  const folder = (name: string, files: Record<string, string>, git = false): string => {
    const dir = join(root, name);
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); }
    if (git) Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
    return dir;
  };
  const sent = (): string[] => {
    const at = join(root, 'sent.tar.gz');
    require('node:fs').writeFileSync(at, uploaded!);
    return Bun.spawnSync(['tar', '-tzf', at]).stdout.toString().trim().split('\n').map((f) => f.replace(/^\.\//, '')).sort();
  };
  const APP = { Dockerfile: 'FROM nginx:1.27\nEXPOSE 8080/tcp\n', 'src/index.html': 'hi', '-rf': 'a name tar could take for an option', '.env': 'KEY=secret', '.env.example': 'KEY=' };

  test('--release-cmd with nothing to run, or too much, is refused before anything is created or uploaded', async () => {
    const dir = folder('rc', APP);
    const lines = [['--release-cmd'], ['--release-cmd', '--wait'], ['--release-cmd', ''], ['--release-cmd', '  \n'], ['--release-cmd', 'a', '--release-cmd', 'b'], ['--release-cmd', 'x'.repeat(4097)]]
      .flatMap((flag) => [['create', 'shop', '--image', 'shop:1', '--port', '3000', ...flag], ['deploy', dir, ...flag]]);
    const now = await Promise.all(lines.map((line) => pt(...line)));
    expect(now.map((r) => [r.code, r.err.includes('--release-cmd'), r.err.includes('unknown flag')])).toEqual(lines.map(() => [1, true, false]));
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect((await pt('deploy', dir, '--release-cmd', 'x'.repeat(4096))).code).toBe(0);
    expect(calls.find((c) => c.method === 'POST')!.body.release_cmd).toEqual(['sh', '-c', 'x'.repeat(4096)]);
  }, 30_000);

  test('a first deploy with --release-cmd sends its source only once the answer shows the command; an API that would ignore it is left with no app', async () => {
    const dir = folder('rc-first', APP), release_cmd = ['sh', '-c', 'npm run migrate'];
    const git = { kind: 'git', repo: 'https://github.com/me/shop' }, sent = { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' };
    for (const [args, slug, port, source] of [
      [['deploy', dir], 'rc-first', 8080, sent], [['create', 'shop', '--image', 'nginx:1.27', '--port', '80'], 'shop', 80, { kind: 'image', image: 'nginx:1.27' }],
      [['create', 'shop', '--repo', git.repo, '--port', '80'], 'shop', 80, git],
    ] as const) {
      for (const access of [{}, { access_mode: 'password', access_secret: 'open-sesame' }]) for (const api of ['new', 'old']) {
        old = api === 'old'; calls = []; uploaded = null;
        const r = await pt(...args, '--release-cmd', 'npm run migrate', ...('access_mode' in access ? ['--access', 'password', '--access-secret', 'open-sesame'] : []));
        const made = { method: 'POST', path: '/v1/apps', body: { slug, port, release_cmd, ...access } };
        const writes = calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET');
        expect([api, r.code, writes]).toEqual(old ? [api, 1, [made, { method: 'DELETE', path: '/v1/apps/app_1', body: null }]]
          : [api, 0, [made, { method: 'POST', path: '/v1/apps/app_1/deploy', body: { source } }]]);
        expect([r.err.includes('does not support'), uploaded === null]).toEqual([old, old || args[0] === 'create']);
        if (old && !('access_mode' in access)) expect(r.err).toContain('does not support release commands, so nothing was deployed');
      }
    }
  }, 60_000);

  test('an app that nobody opens needs no port, on a create or from a folder, whatever its Dockerfile exposes', async () => {
    const none = ['--access', 'none', '--health-cmd', 'pg_isready -q'], health_cmd = ['sh', '-c', 'pg_isready -q'];
    expect((await pt('create', 'db', '--image', 'postgres:17', ...none)).code).toBe(0);
    // In one request: an API from before asks for the port, and makes nothing.
    expect(calls.map((c) => c.body)).toEqual([{ slug: 'db', access_mode: 'none', health_cmd, source: { kind: 'image', image: 'postgres:17' } }]);
    calls = [];
    expect((await pt('deploy', folder('db-folder', { Dockerfile: 'FROM postgres:17\nEXPOSE 5432\n' }), ...none)).code).toBe(0);
    expect(last('POST')).toMatchObject({ path: '/v1/apps', body: { slug: 'db-folder', access_mode: 'none', health_cmd, source: { kind: 'source' } } });
    expect(last('POST').body.port).toBeUndefined();
    calls = [];
    const open = await pt('create', 'shop', '--image', 'nginx:1.27');
    expect([open.code, open.err.includes('which port does the app listen on?'), open.err.includes('--access none'), calls]).toEqual([1, true, true, []]);
  });

  test('a health path with neither an address nor a port is refused before anything is sent', async () => {
    const asked = ['--access', 'none', '--health-path', '/up'], toml = folder('hp-toml', { ...APP, 'platinum.toml': 'access = "none"\nhealth_path = "/up"\n' });
    for (const [args, says] of [[['create', 'bot', '--image', 'nginx:1.27', ...asked], '--health-path: which port'], [['deploy', folder('hp-folder', APP), ...asked], '--health-path: which port'], [['deploy', toml], 'platinum.toml']] as const) {
      calls = []; uploaded = null;
      const r = await pt(...args);
      expect([r.code, r.err.includes(says), r.err.includes('which port does the app answer it on?'), calls.filter((c) => c.method !== 'GET'), uploaded]).toEqual([1, true, true, [], null]);
    }
    expect((await pt('create', 'bot', '--image', 'nginx:1.27', ...asked, '--port', '80')).code).toBe(0);
    expect((await pt('create', 'bot', '--image', 'nginx:1.27', '--access', 'none', '--health-path', 'none')).code).toBe(0);
  }, 30_000);

  test('a first deploy with --start-cmd sends its source only once the answer shows the command; any other API is left with no app', async () => {
    const dir = folder('sc-first', APP), start_cmd = ['sh', '-c', 'node worker.js'], source = { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' };
    const made = { method: 'POST', path: '/v1/apps', body: { slug: 'sc-first', port: 8080, start_cmd } };
    for (const [api, wrote, says] of [
      ['new', [made, { method: 'POST', path: '/v1/apps/app_1/deploy', body: { source } }], 'created sc-first'],
      ['old', [made, { method: 'DELETE', path: '/v1/apps/app_1', body: null }], 'does not support start commands, so nothing was deployed'],
      ['not yet', [made], 'start_cmd: not available yet'],
    ] as const) {
      old = api === 'old'; notYet = api === 'not yet'; calls = []; uploaded = null;
      const r = await pt('deploy', dir, '--start-cmd', 'node worker.js');
      expect([api, r.code, calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET')]).toEqual([api, api === 'new' ? 0 : 1, wrote as any]);
      expect([api, r.err.includes(says), uploaded === null]).toEqual([api, true, api !== 'new']);
    }
  }, 30_000);

  test('a first deploy with a range of VMs sends its source only once the answer shows it; a number goes with the create', async () => {
    const image = { kind: 'image', image: 'nginx:1.27' }, app = { slug: 'shop', port: 80 }, autoscale = { min: 1, max: 5, cpu: 70 };
    const made = { method: 'POST', path: '/v1/apps', body: { ...app, autoscale } };
    for (const [api, vms, wrote] of [
      ['new', '1-5', [made, { method: 'POST', path: '/v1/apps/app_1/deploy', body: { source: image } }]],
      ['old', '1-5', [made, { method: 'DELETE', path: '/v1/apps/app_1', body: null }]],
      ['new', '3', [{ method: 'POST', path: '/v1/apps', body: { ...app, replicas: 3, source: image } }]],
    ] as const) {
      old = api === 'old'; calls = [];
      const r = await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--replicas', vms);
      expect([api, r.code, calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET')]).toEqual([api, old ? 1 : 0, wrote as any]);
      expect(r.err.includes('does not support a range of --replicas, so nothing was deployed')).toBe(old);
    }
    // With no port it is made in one request, so what an old server made is said.
    for (old of [false, true]) {
      const r = await pt('create', 'shop', '--repo', 'https://github.com/me/shop', '--replicas', '1-5');
      expect([r.code, last('POST').body.autoscale, r.err.includes('the app runs on one VM')]).toEqual([0, { min: 1, max: 5, cpu: 70 }, old]);
    }
  }, 30_000);

  test('--start-cmd changes the one an app has, in the release that brings the folder; an API that would ignore it gets nothing', async () => {
    const dir = folder('sc-again', APP), source = { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' }, start_cmd = ['sh', '-c', 'node worker.js'];
    for (const [has, wrote] of [
      [{ start_cmd: null }, [{ method: 'PATCH', path: '/v1/apps/app_9', body: { start_cmd, source } }]],
      [{ start_cmd }, [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source } }]],
      [{}, []],
    ] as const) {
      mine = [{ id: 'app_9', slug: 'sc-again', source: { kind: 'source' }, ...has }]; calls = [];
      const r = await pt('deploy', dir, '--start-cmd', 'node worker.js');
      expect([has, r.code, r.err.includes('does not support start commands')]).toEqual([has, wrote.length ? 0 : 1, !wrote.length]);
      expect(calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET')).toEqual(wrote as any);
      expect(calls.some((c) => c.path === '/upload')).toBe(wrote.length > 0);
    }
  }, 30_000);

  test('--extra-port: a first deploy sends its source only once the answer shows it, a later one changes it with the folder; an API that would ignore it gets nothing', async () => {
    const dir = folder('ep', { ...APP, Dockerfile: 'FROM nginx:1.27\nEXPOSE 8080/tcp\nEXPOSE 9000\n' }), ports = { admin: 9000 }, source = { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' };
    const made = { method: 'POST', path: '/v1/apps', body: { slug: 'ep', port: 8080, ports } }, no = 'does not support an extra port, so nothing was deployed', there = (has: object) => [{ id: 'app_9', slug: 'ep', source: { kind: 'source' }, ...has }];
    for (const [api, apps, wrote, says] of [
      ['new', [], [made, { method: 'POST', path: '/v1/apps/app_1/deploy', body: { source } }], 'admin: https://shop--admin.apps.test/'],
      ['old', [], [made, { method: 'DELETE', path: '/v1/apps/app_1', body: null }], no],
      ['not yet', [], [made], 'ports: not available yet'],
      ['new', there(ported()), [{ method: 'PATCH', path: '/v1/apps/app_9', body: { ports, source } }], 'also changes ports'],
      ['new', there(ported(ports)), [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source } }], 'admin: https://shop--admin.apps.test/'],
      ['old', there({}), [], no],
    ] as const) {
      old = api === 'old'; notYet = api === 'not yet'; mine = apps as any; calls = []; uploaded = null;
      const r = await pt('deploy', dir, '--extra-port', 'admin=9000');
      expect([api, r.code, calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET')]).toEqual([api, api === 'new' ? 0 : 1, wrote as any]);
      expect([api, r.err.includes(says), uploaded === null]).toEqual([api, true, api !== 'new']);
    }
  }, 60_000);

  test('--release-cmd changes the one an app has, in the release that brings the folder; an API that would ignore it gets nothing', async () => {
    const dir = folder('rc-again', APP), line = ['deploy', dir, '--release-cmd', 'npm run migrate'];
    const source = { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' }, release_cmd = ['sh', '-c', 'npm run migrate'];
    for (const [has, wrote] of [
      [{ release_cmd: null }, [{ method: 'PATCH', path: '/v1/apps/app_9', body: { release_cmd, source } }]],
      [{ release_cmd: ['sh', '-c', 'old'] }, [{ method: 'PATCH', path: '/v1/apps/app_9', body: { release_cmd, source } }]],
      [{ release_cmd }, [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source } }]],
      [{}, []],
    ] as const) {
      mine = [{ id: 'app_9', slug: 'rc-again', source: { kind: 'source' }, ...has }]; calls = [];
      const r = await pt(...line);
      expect([has, r.code, r.err.includes('does not support release commands')]).toEqual([has, wrote.length ? 0 : 1, !wrote.length]);
      expect(calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET')).toEqual(wrote as any);
      expect(calls.some((c) => c.path === '/upload')).toBe(wrote.length > 0);
    }
  }, 30_000);

  test('the first deploy creates an app named after the folder, on the Dockerfile\'s port', async () => {
    const r = await pt('deploy', `${folder('My Shop', { ...APP, 'node_modules/x/index.js': '' })}/`, '--secret', 'KEY=v');
    expect(r.err).toContain('created my-shop');
    expect(r.code).toBe(0);
    expect(sent()).toEqual(['-rf', '.env.example', 'Dockerfile', 'src/index.html']);
    expect(r.err).toContain('left out .env');
    // The upload goes to object storage: the API key is not for it.
    expect(calls.find((c) => c.path === '/upload')!.body).toBeNull();
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps', body: {
      slug: 'my-shop', port: 8080, source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' }, runtime_env: { KEY: { value: 'v', secret: true } } } });
  });

  test('an API from before access rules never gets the source of an app that was to be protected', async () => {
    old = true;
    const dir = folder('old', APP);
    for (const [args, slug, port] of [
      [['deploy', dir], 'old', 8080], [['create', 'shop', '--image', 'nginx:1.27', '--port', '80'], 'shop', 80], [['create', 'shop', '--repo', 'https://github.com/me/shop', '--port', '80'], 'shop', 80],
    ] as const) {
      for (const access of ['password', 'token']) {
        calls = [];
        const r = await pt(...args, '--access', access, '--access-secret', 'open-sesame');
        expect(r.code).not.toBe(0);
        expect(r.err).toContain('does not support --access');
        // Everything it was sent: no source, no upload, no deploy. The empty app is gone again.
        expect(calls.filter((c) => c.method !== 'GET')).toEqual([
          { method: 'POST', path: '/v1/apps', body: { slug, port, access_mode: access, access_secret: 'open-sesame' } },
          { method: 'DELETE', path: '/v1/apps/app_1', body: null },
        ]);
      }
    }
    expect(uploaded).toBeNull();
  });

  test('the first deploy of a protected folder uploads it only after the app has its rule', async () => {
    const r = await ptWith({ PT_APP_ACCESS_SECRET: 'open-sesame' }, 'deploy', folder('guarded', APP), '--access', 'password', '--cpu', '2');
    expect(r.code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/apps?limit=200', 'POST /v1/apps', 'POST /v1/templates/from-build/presign', 'PUT /upload', 'POST /v1/apps/app_1/deploy']);
    expect(calls[1]!.body).toEqual({ slug: 'guarded', port: 8080, cpu: 2, access_mode: 'password', access_secret: 'open-sesame' });
    expect(calls[4]!.body).toEqual({ source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' } });
    expect(r.err).toContain('created guarded');
    expect(r.err).toContain('https://shop.apps.test/');
  });

  test('access flags that contradict, or that the server would drop, are refused before anything is sent', async () => {
    const dir = folder('strict', APP), secret = 'open-sesame', env = { PT_APP_ACCESS_SECRET: secret };
    for (const [flags, why] of [
      [['--access-secret', secret], 'needs --access password or --access token'],
      [['--access', 'public', '--access-secret', secret], 'needs --access password or --access token'],
      [['--access', 'password'], '--access password needs the password'],
      [['--access', 'pasword', '--access-secret', secret], '--access is public, password, token or none'],
      [['--access', 'password', '--access-secret', 'open'], 'the password must be 8 to 512 characters'],
      [['--access', 'token', '--access-secret', `${secret} `], 'no space at either end'],
      [['--access', 'password', '--access-secret', secret, '--access-secret', `${secret}2`], '--access-secret was given more than once'],
      [['--acces', 'password'], 'unknown flag --acces'],
    ] as const) {
      const r = await pt('deploy', dir, ...flags);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(why);
      expect(r.err).not.toContain(secret);
      expect(r.err).not.toContain('pasword');
    }
    const set = await ptWith(env, 'deploy', dir);
    expect(set.err).toContain('PT_APP_ACCESS_SECRET, needs --access');
    expect(set.err).not.toContain(secret);
    const flags = ['--access', 'password', '--access-secret', secret];
    mine = [{ id: 'app_9', slug: 'strict', source: { kind: 'source' } }];
    // An API from before access rules, asked about an app that exists.
    expect((await pt('deploy', dir, ...flags)).err).toContain('does not support --access, so nothing was deployed');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    // One left empty by an interrupted first deploy takes the folder. An app that exists has its rule: the variable is not for it.
    mine = [{ id: 'app_9', slug: 'strict', source: { kind: 'image', image: '' } }];
    expect((await ptWith(env, 'deploy', dir)).code).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/v1/apps/app_9/deploy' });
    // Open on purpose, with the variable set.
    mine = [];
    expect((await ptWith(env, 'deploy', dir, '--access', 'public')).code).toBe(0);
    expect(calls.at(-1)!.body).toMatchObject({ access_mode: 'public', source: { kind: 'source' } });
    expect(calls.at(-1)!.body.access_secret).toBeUndefined();
  });

  test('in a git checkout, what .gitignore names is not sent', async () => {
    await pt('deploy', folder('repo', { ...APP, '.gitignore': 'dist\n', 'dist/big.js': 'x' }, true));
    expect(sent()).toEqual(['-rf', '.env.example', '.gitignore', 'Dockerfile', 'src/index.html']);
  });

  test('an app with that name is deployed again, unless it deploys from somewhere else', async () => {
    const dir = folder('again', APP);
    mine = [{ id: 'app_9', slug: 'again', url: 'https://again.apps.test/', source: { kind: 'source' } }];
    const r = await pt('deploy', dir);
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' } } });
    expect(r.err).toContain('https://again.apps.test/');
    expect(r.err).not.toContain('also changes');
    // A Dockerfile it named and names no more: the next one may be missing.
    mine = [{ id: 'app_9', slug: 'again', source: { kind: 'source', dockerfile: 'Dockerfile' } }];
    expect((await pt('deploy', dir)).err).toContain('also changes dockerfile');
    expect((await pt('deploy', dir, '--dockerfile', 'Dockerfile')).err).not.toContain('also changes');
    mine = [{ id: 'app_9', slug: 'again', source: { kind: 'git' } }];
    calls = [];
    const no = await pt('deploy', dir);
    expect(no.code).not.toBe(0);
    expect(no.err).toContain('deploys from a repository');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect((await pt('deploy', dir, '--app', 'again')).code).toBe(0);
  });

  test('a folder with no Dockerfile is sent as it is, for Railpack to build, and says so', async () => {
    const r = await pt('deploy', folder('plain', { 'package.json': '{}' }), '--port', '3000');
    expect([r.code, r.err.includes('Railpack builds the folder')]).toEqual([0, true]);
    expect(sent()).toEqual(['package.json']);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { port: 3000, source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' } } });
    expect(calls.at(-1)!.body.source).not.toHaveProperty('dockerfile');
  });

  test('a Dockerfile that would not be sent, or is none, never leaves the folder to Railpack', async () => {
    const files = { 'package.json': '{}', Dockerfile: 'FROM nginx:1.27\nEXPOSE 80\n', 'deploy/Dockerfile': 'FROM nginx:1.27\nEXPOSE 80\n', '.gitignore': 'Dockerfile\n' };
    const ignored = folder('ignored', files, true);
    for (const [flags, name] of [[[], 'Dockerfile'], [['--dockerfile', './deploy/Dockerfile'], 'deploy/Dockerfile']] as const) {
      const r = await pt('deploy', ignored, ...flags);
      expect([r.code, r.err.includes(`${name} is in the folder but not among the files that are sent`)]).toEqual([1, true]);
    }
    const dir = folder('dockerfile-dir', { 'package.json': '{}', 'Dockerfile/x': '' }), link = folder('dockerfile-link', { 'package.json': '{}' });
    require('node:fs').symlinkSync('gone', join(link, 'Dockerfile'));
    for (const [at, says] of [[dir, 'Dockerfile is a folder'], [link, 'Dockerfile is a link to nothing']] as const) {
      const r = await pt('deploy', at, '--port', '3000');
      expect([says, r.code, r.err.includes(says)]).toEqual([says, 1, true]);
    }
    expect(uploaded).toBeNull();
    // Not ignored, it is sent and named as given.
    expect((await pt('deploy', folder('named', { ...files, '.gitignore': '' }, true), '--dockerfile', './deploy/Dockerfile')).code).toBe(0);
    expect(calls.at(-1)!.body.source.dockerfile).toBe('./deploy/Dockerfile');
  }, 30_000);

  test('no port, a Dockerfile that is not there, or a setting the API would refuse is said before anything is uploaded', async () => {
    const bare = folder('bare', { 'a.txt': 'a' });
    expect((await pt('deploy', bare)).err).toContain('which port');
    for (const named of ['Dockerfile', 'deploy/Dockerfile']) expect((await pt('deploy', bare, '--port', '80', '--dockerfile', named)).err).toContain('names a file that is not in the folder');
    expect((await pt('deploy', folder('portless', { Dockerfile: 'FROM nginx:1.27\n' }))).err).toContain('which port');
    // The values as they would be sent: a path once it has its slash, a port once the Dockerfile gave it.
    const bad = { ...APP, Dockerfile: 'FROM nginx:1.27\nEXPOSE 99999\n' };
    for (const [files, flags, says] of [
      [bad, [], 'the port must be a whole number from 1 to 65535'], [APP, ['--health-path', 'x'.repeat(512)], 'the health path is 513 characters'],
      [APP, ['--app', 'My_Shop'], 'an app name is'], [APP, ['--env', 'BROKEN'], 'entry 1 is not KEY=value'],
      [APP, ['-v', 'data:/data:subdir=/../uploads'], 'subdir leaves the volume'],
    ] as const) {
      const r = await pt('deploy', folder('flags', files), ...flags);
      expect([says, r.code, r.err.includes(says)]).toEqual([says, 1, true]);
    }
    expect(calls.some((c) => c.path.endsWith('/presign'))).toBe(false);
    expect(uploaded).toBeNull();
  }, 30_000);

  test('--static sends every regular file of the folder, needs no Dockerfile or port, and creates a static app', async () => {
    const dir = folder('site', { 'index.html': '<h1>hi</h1>', 'assets/app.js': 'x', '.env': 'KEY=secret', '.gitignore': 'assets\n' }, true);
    require('node:fs').symlinkSync('/etc/passwd', join(dir, 'link.txt'));
    const r = await pt('deploy', dir, '--static', '--spa');
    expect(r.code).toBe(0);
    // A build folder is usually ignored by git: --static does not ask git what to send.
    expect(sent()).toEqual(['.gitignore', 'assets/app.js', 'index.html']);
    expect(r.err).toContain('left out .env');
    expect(r.err).toContain('left out link.txt');
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps', body: {
      slug: 'site', port: 80, source: { kind: 'static', bundle_s3_key: 'static-bundles/org_1/01JTESTKEY0000000000000000.tar.gz', spa: true } } });
    mine = [{ id: 'app_7', slug: 'site', source: { kind: 'static' } }];
    await pt('deploy', dir, '--static');
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps/app_7/deploy', body: { source: { kind: 'static', bundle_s3_key: 'static-bundles/org_1/01JTESTKEY0000000000000000.tar.gz' } } });
    mine = [{ id: 'app_7', slug: 'site', source: { kind: 'source' } }];
    expect((await pt('deploy', dir, '--static')).err).toContain('deploys from a folder\n');
    mine = [{ id: 'app_7', slug: 'site', source: { kind: 'static' } }];
    writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx:1.27\nEXPOSE 80\n');
    expect((await pt('deploy', dir)).err).toContain('deploys from the files of a static site');
    calls = []; uploaded = null;
    expect((await pt('deploy', dir, '--static', '--app', 'Not A Name')).err).toContain('an app name is up to 63');
    expect(uploaded).toBeNull();
    for (const [flag, value] of [['--port', '80'], ['--replicas', '2'], ['--sleep-after', '80'], ['--volume', 'data:/data'], ['--release-cmd', 'x'], ['--start-cmd', 'x'], ['--extra-port', 'a=1']]) expect((await pt('deploy', dir, '--static', flag!, value!)).err).toContain(`${flag}: a static site runs no process`);
    expect((await pt('deploy', 'app_7', '--static')).err).toContain('only when deploying a folder');
  });

  test('an app that is not on the first page of the list is listed, and a folder is deployed to it and not to a new one', async () => {
    pages = true; mine = ['new', 'middle', 'oldest'].map((slug, i) => ({ id: `app_${9 - i}`, slug, state: 'running', source: { kind: 'source' } }));
    const r = await pt('list');
    expect(mine.map((a) => r.out.includes(String(a.id)))).toEqual([true, true, true]);
    calls = [];
    expect((await pt('deploy', folder('oldest', APP))).code).toBe(0);
    expect(calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v1/apps/app_7/deploy']);
  });

  test('--static with --access uploads nothing before the app has its rule, and never drops the flag', async () => {
    const dir = folder('closed', { 'index.html': 'for us' }), flags = ['--access', 'password', '--access-secret', 'open-sesame'];
    const r = await pt('deploy', dir, '--static', ...flags);
    expect(r.code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/apps?limit=200', 'POST /v1/apps', 'POST /v1/apps/static/presign', 'PUT /upload', 'POST /v1/apps/app_1/deploy']);
    expect(calls[1]!.body).toEqual({ slug: 'closed', port: 80, access_mode: 'password', access_secret: 'open-sesame' });
    // An API that does not know the rule gets no file.
    old = true; calls = []; uploaded = null;
    expect((await pt('deploy', dir, '--static', ...flags)).err).toContain('does not support --access');
    expect([uploaded, calls.at(-1)!.method]).toEqual([null, 'DELETE']);
    // An app that exists gets the rule with the new files, in one request; not from an API that would ignore it.
    old = false; mine = [{ id: 'app_7', slug: 'closed', source: { kind: 'static' }, access_mode: 'public' }];
    expect((await pt('deploy', dir, '--static', ...flags)).code).toBe(0);
    expect(last('PATCH')).toEqual({ method: 'PATCH', path: '/v1/apps/app_7', body: { access_mode: 'password', access_secret: 'open-sesame', source: { kind: 'static', bundle_s3_key: expect.any(String) } } });
    calls = []; mine = [{ id: 'app_7', slug: 'closed', source: { kind: 'static' } }];
    expect((await pt('deploy', dir, '--static', ...flags)).err).toContain('does not support --access');
    mine = [];
    expect((await pt('deploy', dir, '--static', '--access', 'password')).err).toContain('needs the password');
    expect((await ptWith({ PT_APP_ACCESS_SECRET: 'open-sesame' }, 'deploy', dir, '--static')).err).toContain('needs --access');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  }, 30_000);

  test('--static takes its name from platinum.toml, refuses what it says of a process, and does not put the file online', async () => {
    const dir = folder('built', { 'index.html': 'hi', 'platinum.toml': 'name = "docs"\n', 'sub/platinum.toml': 'a page of the site' });
    const r = await pt('deploy', dir, '--static');
    expect([r.code, last('POST').body.slug, sent()]).toEqual([0, 'docs', ['index.html', 'sub/platinum.toml']]);
    expect(r.err).toContain('left out platinum.toml');
    writeFileSync(join(dir, 'platinum.toml'), 'access = "password"\n');
    calls = []; uploaded = null;
    expect((await pt('deploy', dir, '--static')).err).toContain('needs the password');
    expect([uploaded, calls.every((c) => c.method === 'GET')]).toEqual([null, true]);
    expect((await ptWith({ PT_APP_ACCESS_SECRET: 'open-sesame' }, 'deploy', dir, '--static')).code).toBe(0);
    expect(calls.find((c) => c.path === '/v1/apps' && c.method === 'POST')!.body).toMatchObject({ access_mode: 'password', access_secret: 'open-sesame' });
    calls = [];
    for (const [toml, line] of [['name = "docs"\nport = 3000\n', 'platinum.toml line 2: port'], ['[env]\nMODE = "x"\n', 'platinum.toml line 1: env'], ['volumes = ["data:/data"]\n', 'platinum.toml line 1: volume']] as const) {
      writeFileSync(join(dir, 'platinum.toml'), toml);
      expect((await pt('deploy', dir, '--static')).err).toContain(`${line}: a static site runs no process`);
    }
    expect(calls).toEqual([]);
  });

  test('--static packs every file with its own bytes: hard-linked, empty, long and accented names', async () => {
    const long = `${'deep/'.repeat(30)}${'n'.repeat(60)}.txt`;
    const dir = folder('odd', { 'a.txt': 'shared bytes', 'empty.txt': '', 'été.html': 'summer', [long]: 'far down', 'big.bin': 'x'.repeat(300_000) });
    require('node:fs').linkSync(join(dir, 'a.txt'), join(dir, 'b.txt'));
    expect((await pt('deploy', dir, '--static')).code).toBe(0);
    expect(calls.find((c) => c.path === '/v1/apps/static/presign')!.body).toEqual({ size_bytes: uploaded!.length });
    // What another tar reads from it.
    const at = join(root, 'odd.tar.gz'), out = join(root, 'odd-out');
    writeFileSync(at, uploaded!); mkdirSync(out);
    expect(Bun.spawnSync(['tar', '-xzf', at, '-C', out]).exitCode).toBe(0);
    const read = (f: string) => require('node:fs').readFileSync(join(out, f), 'utf8');
    expect([read('a.txt'), read('b.txt'), read('empty.txt'), read('été.html'), read(long), read('big.bin').length]).toEqual(['shared bytes', 'shared bytes', '', 'summer', 'far down', 300_000]);
    // `h` marks a hard link, which the API refuses.
    expect(Bun.spawnSync(['tar', '-tvzf', at]).stdout.toString().split('\n').filter((l) => l && !l.startsWith('-'))).toEqual([]);
  });

  test('--static refuses what the API would, from the folder\'s listing alone, and says which file it could not read', async () => {
    const { truncateSync, chmodSync } = require('node:fs');
    const MB = 1024 ** 2, sized = (name: string, sizes: Record<string, number>) => {
      const dir = folder(name, Object.fromEntries(Object.keys(sizes).map((f) => [f, ''])));
      for (const [f, n] of Object.entries(sizes)) truncateSync(join(dir, f), n);   // holes: as large as a real one, and empty
      return dir;
    };
    const many = folder('many', Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`${i}`, ''])));
    for (const [dir, why] of [
      [sized('one', { 'index.html': 1, 'film.mp4': 50 * MB + 1 }), 'film.mp4 is 51 MB; the limit is 50 MB a file'],
      [sized('all', Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`${i}.bin`, 45 * MB]))), "the folder's files are more than 250 MB"],
      [many, 'more than 10,000 files'],
    ] as const) {
      const r = await pt('deploy', dir, '--static');
      expect([r.code === 0, r.err.includes(why)]).toEqual([false, true]);
    }
    if (process.getuid?.() !== 0) {
      const dir = folder('shut', { 'index.html': 'x', 'secret.txt': 'y' });
      chmodSync(join(dir, 'secret.txt'), 0);
      const r = await pt('deploy', dir, '--static');
      expect([r.code === 0, r.err.includes('secret.txt cannot be read: EACCES')]).toEqual([false, true]);
    }
    expect([uploaded, calls.every((c) => c.method === 'GET')]).toEqual([null, true]);
  }, 60_000);

  test('--static takes a folder by its bare name; without one of that name it is an app id', async () => {
    folder('dist', { 'index.html': 'hi' });
    const r = await ptIn(root, 'deploy', 'dist', '--static');
    expect([r.code, last('POST').body.slug, sent()]).toEqual([0, 'dist', ['index.html']]);
    calls = [];
    expect((await ptIn(root, 'deploy', 'app_7', '--static')).err).toContain('only when deploying a folder');
    // Without --static a bare name still is an app's id, folder or not.
    expect((await ptIn(root, 'deploy', 'dist')).code).toBe(0);
    expect(calls).toEqual([{ method: 'POST', path: '/v1/apps/dist/deploy', body: {} }]);
  });

  test('a folder named through a link is what the link points at', async () => {
    const link = join(root, 'current');
    require('node:fs').symlinkSync(folder('release-42', { ...APP, 'index.html': 'hi' }), link);
    for (const how of [[], ['--static']]) {
      const r = await pt('deploy', link, ...how);
      expect([how, r.code, calls.at(-1)!.body.slug]).toEqual([how, 0, 'current']);
      expect(sent()).toContain('index.html');
    }
    expect((await pt('deploy', join(root, 'nowhere'), '--static')).err).toContain('is not a folder');
  });

  test('--spa without --static is refused before anything is sent', async () => {
    const r = await pt('deploy', folder('spa-only', APP), '--spa');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--spa goes with --static');
    expect([calls, uploaded]).toEqual([[], null]);
  });

  test('a folder is told from an app id; names and ports are read', () => {
    expect(['.', '..', './x', '../x', '/srv/x', 'a/b', 'C:\\x'].every(isFolder)).toBe(true);
    expect(['app_01ABC', 'shop'].some(isFolder)).toBe(false);
    expect(slugOf('/x/My App (2)')).toBe('my-app-2');
    expect(exposedPort('EXPOSE 80\nFROM x\nexpose 3000/tcp')).toBe(3000);
    // One the app has beside its main port is not that.
    expect([exposedPort('EXPOSE 8080\nEXPOSE 9000', [9000]), exposedPort('EXPOSE 9000', [9000])]).toEqual([8080, undefined]);
    expect(exposedPort('EXPOSE $PORT')).toBeUndefined();
    expect(exposedPort('EXPOSE 1e2')).toBeUndefined();   // not port 1
    expect([exposedPort('EXPOSE 8000-8010/tcp'), exposedPort('EXPOSE 99999')]).toEqual([8000, 99999]);
  });
});

describe('pt app template', () => {
  const DB = 'postgres://me:hunter22@db.test/news';
  const table = { PLATINUM_OUTPUT: 'table' };
  test('ls says what each is, how it is opened and what it needs', async () => {
    const r = await ptWith(table, 'template', 'ls');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/reader\s+Reads the news\s+its password\s+DATABASE_URL/);
    expect(r.out).toMatch(/board\s+Draws\s+its link\s+-/);
  });
  test('deploy sends the answers and tells what was made up once, with -q too, and never the answer', async () => {
    const r = await ptWith(table, 'template', 'deploy', 'reader', 'news', '--secret', `DATABASE_URL=${DB}`, '-q');
    expect([r.code, last('POST')]).toEqual([0, { method: 'POST', path: '/v1/apps/templates/reader/deploy', body: { slug: 'news', env: { DATABASE_URL: DB } } }]);
    for (const s of ['ADMIN_PASSWORD: made-up-1', 'the password that opens it: made-up-2']) expect(r.err).toContain(s);
    expect(r.out + r.err).not.toContain('hunter22');
    const json = await pt('template', 'deploy', 'reader', 'news', '--secret', `DATABASE_URL=${DB}`, '--wait');
    expect([json.code, JSON.parse(json.out).generated]).toEqual([0, { env: { ADMIN_PASSWORD: 'made-up-1' }, access_secret: 'made-up-2' }]);
    expect(json.err).not.toContain('made-up');
    expect(json.err).toContain('Sign in as admin.');
  });
  test('the password of the variable is for a template that is opened with one', async () => {
    await ptWith({ PT_APP_ACCESS_SECRET: 'my own secret' }, 'template', 'deploy', 'reader', 'news', '--secret', `DATABASE_URL=${DB}`);
    expect(last('POST')!.body.access_secret).toBe('my own secret');
    await ptWith({ PT_APP_ACCESS_SECRET: 'my own secret' }, 'template', 'deploy', 'board', 'draw');
    expect(last('POST')!.body).toEqual({ slug: 'draw', env: {} });
  });
  test('what cannot work is refused before anything is made', async () => {
    for (const [args, says] of [
      [['reader', 'news'], 'reader needs DATABASE_URL: An empty database'],
      [['reader', 'news', '--secret', `OTHER=${DB}`], 'reader does not ask for OTHER'],
      [['nothing', 'news'], 'there is no template nothing'],
    ] as const) {
      const r = await pt('template', 'deploy', ...args);
      expect([args, r.code, r.err]).toEqual([args, 1, expect.stringContaining(says)]);
      expect(r.err).not.toContain('hunter22');
    }
    old = true;
    expect((await pt('template', 'deploy', 'board', 'draw')).err).toContain('this server has no app templates yet');
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});
