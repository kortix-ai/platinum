// pt runner usage | repos: what each asks the API, what it prints, and wrong values refused before any request.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { onTerminal } from './on-terminal';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const spend = { jobs: 10, minutes: 2.13, cost_usd: 0.01, hosted_usd: 0.02, saved_usd: 0.01 };
const usage = {
  start: '2026-12-16T10:34:47.318Z', end: '2026-12-23T10:34:47.318Z', total: { ...spend, jobs: 12, cost_usd: 3, saved_usd: -1.5 }, buckets: [],
  by_repo: [{ repo: 'acme/app', repo_id: 1, ...spend }], by_label: [{ label: 'platinum-2vcpu-ubuntu-2404', ...spend }], by_workflow: [{ workflow: 'ci\u001b[2J', ...spend }],
};
const repo = { full_name: 'acme/app', repo_id: 1, private: true, default_branch: 'main', installation_id: 5, enabled: true, sticky_disk: true, debug_hold_minutes: 30, jobs_7d: 10, last_job_at: '2026-12-21T15:17:34.000Z' };
const gone = { ...repo, full_name: 'acme/old', installation_id: null, enabled: false, sticky_disk: false, debug_hold_minutes: 0, jobs_7d: 0, last_job_at: null };
let errors: object[] = [];
let seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    const body = await req.text();
    seen.push(`${req.method} ${url.pathname}${url.search}${body && ` ${body}`}`);
    if (url.pathname === '/v1/runners/usage') return Response.json(usage);
    if (url.pathname === '/v1/runners/repos') return Response.json({ repos: [repo, gone] });
    if (url.pathname === '/v1/runners/repos/sync') return Response.json({ repos: [repo], errors });
    if (url.pathname === '/v1/runners/repos/acme/app') return Response.json({ ...repo, ...JSON.parse(body) });
    return Response.json({ error: 'only an org owner or admin can manage runners', code: 'forbidden' }, { status: 403 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; errors = []; });

async function pt(...args: string[]) {
  const { PLATINUM_OUTPUT: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'runner', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('usage prints a row for each repository, label or workflow, and the total', async () => {
  const r = await pt('usage');
  expect([r.code, r.out.trim().split('\n').slice(1).map((l) => l.trim().split(/\s{2,}/))]).toEqual([0, [
    ['acme/app', '10', '2.1', '$0.01', '$0.02', '$0.01'], ['total', '12', '2.1', '$3.00', '$0.02', '-$1.50'],
  ]]);
  expect(r.err).toContain('2026-12-16 10:34:47 to 2026-12-23 10:34:47 UTC');
  expect((await pt('usage', '--by', 'label', '--range', '30d')).out).toContain('platinum-2vcpu-ubuntu-2404');
  expect((await pt('usage', '--by', 'workflow', '--period', '2026-11')).out).toContain('ci?[2J');
  expect(JSON.parse((await pt('usage', '-o', 'json')).out)).toEqual(usage);
  expect(seen).toEqual(['GET /v1/runners/usage', 'GET /v1/runners/usage?range=30d', 'GET /v1/runners/usage?period=2026-11', 'GET /v1/runners/usage']);
});

test('repos ls prints each repository and its settings', async () => {
  const rows = (await pt('repos', 'ls')).out.trim().split('\n').slice(1).map((l) => l.trim().split(/\s{2,}/));
  expect(rows).toEqual([['acme/app', 'yes', '10', '2026-12-21 15:17:34', 'yes', '30 min', 'granted'], ['acme/old', 'no', '0', '-', 'no', 'no', 'not granted']]);
});

test('repos sync prints the repositories, and fails when GitHub did not answer for an installation', async () => {
  expect(await pt('repos', 'sync')).toMatchObject({ code: 0, err: '' });
  errors = [{ installation_id: 5, error: 'GitHub answered 502' }];
  const r = await pt('repos', 'sync');
  expect([r.code, r.out.includes('acme/app'), r.err]).toEqual([1, true, '✗ GitHub installation 5 was not read: GitHub answered 502\n']);
  expect(seen).toEqual(['POST /v1/runners/repos/sync', 'POST /v1/runners/repos/sync']);
});

test('repos enable and disable change that one setting', async () => {
  expect(await pt('repos', 'enable', 'acme/app')).toMatchObject({ code: 0, err: '✓ acme/app enabled\n' });
  expect(await pt('repos', 'disable', 'acme/app', '--yes')).toMatchObject({ code: 0, err: '✓ acme/app disabled\n' });
  expect(seen).toEqual(['PATCH /v1/runners/repos/acme/app {"enabled":true}', 'PATCH /v1/runners/repos/acme/app {"enabled":false}']);
  expect((await pt('repos', 'enable', 'acme/other')).err).toContain('(403) only an org owner or admin can manage runners [forbidden]');
});

test('repos disable asks first, says what happens, and needs --yes without a terminal', async () => {
  const off = await pt('repos', 'disable', 'acme/app');
  expect([off.code, off.err.includes('pass --yes'), seen]).toEqual([1, true, []]);
  const env = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: undefined, NO_COLOR: '1' };
  const argv = [process.execPath, MAIN, 'runner', 'repos', 'disable', 'acme/app'];
  for (const reply of ['n\n', '\n', 'yep\n']) {
    const r = await onTerminal(reply, argv, env);
    expect([r.code, r.shown.includes('nothing was changed')]).toEqual([1, true]);
    for (const s of ['No new runners are started', 'Running jobs continue', 'may still take its jobs', 'Turn acme/app off? [y/N]']) expect(r.shown).toContain(s);
  }
  expect(seen).toEqual([]);
  expect((await onTerminal('y\n', argv, env)).code).toBe(0);
  expect(seen).toEqual(['PATCH /v1/runners/repos/acme/app {"enabled":false}']);
}, 30_000);

test('the current month is not a future one', async () => {
  const month = new Date().toISOString().slice(0, 7);
  expect([(await pt('usage', '--period', month)).code, seen]).toEqual([0, [`GET /v1/runners/usage?period=${month}`]]);
});

test('a wrong value is refused and nothing is sent', async () => {
  for (const [args, message] of [
    [['usage', '--range', '2d'], '--range must be one of'], [['usage', '--period', '2026-13'], 'YYYY-MM'], [['usage', '--period', '2999-01'], 'or an earlier one'], [['usage', '--range', '7d', '--period', '2026-11'], 'not both'], [['usage', '--by', 'day'], '--by must be one of'],
    [['repos', 'enable', 'app'], 'owner/name'], [['repos', 'disable', 'acme/..'], 'owner/name'], [['repos', 'enable', 'acme/app/x'], 'owner/name'],
  ] as const) {
    const r = await pt(...args);
    expect([args, r.code, r.err.includes(message)]).toEqual([args, 1, true]);
  }
  expect(seen).toEqual([]);
});

test('a write with a flag or a word it does not know sends nothing', async () => {
  for (const args of [
    ['repos', 'sync', '--dry-run'], ['repos', 'sync', '-n'], ['repos', 'sync', 'acme/app'], ['repos', 'sync', '-o', 'jsn'], ['repos', '--dry-run', 'sync'],
    ...['enable', 'disable'].flatMap((c) => [['--dry-run'], ['-dry-run'], ['acme/two'], ['--quiet=no'], ['--', 'acme/two'], ['-ojson'], ['--yes', '--dry-run'], ['--yes=no'], ['-yn']].map((more) => ['repos', c, 'acme/app', ...more])),
    ['repos', 'disable', 'acme/app', '--no-yes'], ['repos', 'disable', '--yes'],
  ]) expect([args, (await pt(...args)).code]).toEqual([args, 1]);
  expect(seen).toEqual([]);
});
