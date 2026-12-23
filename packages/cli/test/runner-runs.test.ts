// pt runner runs | logs: what each asks the API, what it prints, and wrong values refused before any request.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { duration, logLine, parseRunRef } from '../src/commands/runnerRuns';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const run = {
  kind: 'run', id: 111, run_id: 111, repo: 'acme/app', workflow: 'ci', run_number: 7, title: 'fix \u001b[31mit', branch: 'main', sha: '43b90cc62fe9',
  state: 'fail', html_url: 'https://github.com/acme/app/actions/runs/111', created_at: '2026-12-21T15:17:33.000Z', duration_ms: 132000, failed_job: 'unit', waiting: null,
};
const job = {
  kind: 'job', id: 222, run_id: 111, repo: 'acme/app', workflow: 'ci', name: 'unit', label: 'platinum-4vcpu-ubuntu-2404', state: 'queued', branch: 'main',
  created_at: '2026-12-21T15:17:34.000Z', queue_ms: 52000, duration_ms: null, waiting: 'Next free machine',
};
const TEXT = '\uFEFF2026-12-21T15:18:00Z \u001b[36;1mmake\u001b[0m\ttest\r\n2026-12-21T15:18:01Z ##[error]Boom \u001b]0;title\u0007\n2026-12-21T15:18:02Z done\n';
let truncated = false;
let seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    seen.push(`${req.method} ${url.pathname}${decodeURIComponent(url.search)}`);
    if (url.pathname === '/v1/runners/runs') {
      const q = url.searchParams;
      if (q.get('repo') === 'acme/none') return Response.json({ view: 'workflows', rows: [], next: null, empty: 'filters' });
      return Response.json(q.get('view') === 'jobs' ? { view: 'jobs', rows: [job], next: null, empty: null } : { view: 'workflows', rows: [run], next: 'abc', empty: null });
    }
    if (url.pathname === '/v1/runners/runs/111') return Response.json({ run, repo: run.repo, workflow: 'ci', branch: 'main', sha: run.sha, html_url: run.html_url, jobs: [{ ...job, machine: '4 vCPU · 16 GB · Ubuntu 24.04', waiting: null }] });
    // Only its jobs are on record: there is no run.
    if (url.pathname === '/v1/runners/runs/112') return Response.json({ run: null, repo: 'acme/app', workflow: null, branch: null, sha: null, html_url: null, jobs: [job] });
    if (url.pathname === '/v1/runners/jobs/222/logs') return Response.json({ job_id: 222, html_url: `${run.html_url}/job/222`, bytes: 8 * 1024 * 1024, truncated, text: TEXT });
    if (url.pathname === '/v1/runners/jobs/333/logs') return Response.json({ error: "GitHub publishes a job's log once the job finishes", code: 'log_not_ready' }, { status: 409 });
    return Response.json({ error: 'run not found', code: 'not_found' }, { status: 404 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; truncated = false; });

async function pt(...args: string[]) {
  const { PLATINUM_OUTPUT: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'runner', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('runs sends every filter, and prints the runs with the way to the next page', async () => {
  const r = await pt('runs', '--status', 'fail', '--status', 'running', '--repo', 'acme/app', '--branch', 'main', '--workflow', 'ci', '--label', 'l1', '--search', '#7', '--range', '7d', '--limit', '5', '--cursor', 'c0');
  expect([r.code, r.err]).toEqual([0, 'more: the same command with --cursor abc\n']);
  expect(seen).toEqual(['GET /v1/runners/runs?repo=acme/app&branch=main&workflow=ci&label=l1&status=fail,running&range=7d&limit=5&q=#7&cursor=c0']);
  for (const s of ['111', 'fail', 'acme/app', '2m12s', '2026-12-21 15:17:33', 'failed: unit', 'fix ?[31mit']) expect(r.out).toContain(s);
});

test('runs --jobs lists jobs; an empty list says why; -o json is the whole answer', async () => {
  const jobs = await pt('runs', '--jobs');
  expect(seen).toEqual(['GET /v1/runners/runs?view=jobs']);
  for (const s of ['222', 'ci › unit', '52s', 'Next free machine']) expect(jobs.out).toContain(s);
  expect((await pt('runs', '--repo', 'acme/none')).err).toContain('nothing matches these filters');
  expect(JSON.parse((await pt('runs', '-o', 'json')).out).next).toBe('abc');
});

test('runs <run> takes an id or a URL and prints the run and its jobs', async () => {
  for (const ref of ['111', 'https://github.com/acme/app/actions/runs/111/job/222']) {
    const r = await pt('runs', ref);
    expect([r.code, r.out.split('\n')[0]]).toEqual([0, 'acme/app · ci #7 · main · 43b90cc · fix ?[31mit · fail · 2m12s']);
    expect(r.out).toContain('4 vCPU · 16 GB');
  }
  expect((await pt('runs', '112')).out).toStartWith('acme/app · -\n\n');
  expect((await pt('runs', '999')).err).toContain('(404) run not found [not_found]');
});

test('a wrong value is refused and nothing is sent', async () => {
  for (const [args, message] of [
    [['runs', '--status', 'failed'], '--status failed: expected ok, fail'], [['runs', '--range', '30d'], '--range must be one of'], [['runs', '--limit', '0'], '--limit must be 1 to 200'],
    [['runs', '--repo', ''], '--repo needs a value'], [['runs', 'latest'], 'not a GitHub run id'], [['runs', '111', '--status', 'fail'], 'leave them out with a run id'],
    [['runs', '--stauts', 'fail'], 'unknown flag --stauts'], [['runs', '111', '112'], 'too many words'], [['runs', '-o', 'jsn'], '--output is not table'], [['logs', '222', 'error'], 'too many words'],
    [['logs', 'https://github.com/acme/app/actions/runs/111'], 'not a GitHub job id'], [['logs', '222', '--grep', '('], '--grep: '],
  ] as const) {
    const r = await pt(...args);
    expect([args, r.code, r.err.includes(message)]).toEqual([args, 1, true]);
  }
  expect(seen).toEqual([]);
});

test('logs prints text a terminal can be given, and --grep only the lines that match', async () => {
  const all = await pt('logs', 'https://github.com/acme/app/actions/runs/111/job/222');
  expect([all.code, all.out, all.err]).toEqual([0, '2026-12-21T15:18:00Z make\ttest\n2026-12-21T15:18:01Z ##[error]Boom ?]0;title?\n2026-12-21T15:18:02Z done\n', '']);
  expect((await pt('logs', '222', '--grep', 'BOOM|done$', '-i')).out.split('\n')).toHaveLength(3);
  expect((await pt('logs', '222', '--grep', 'make\\ttest')).out).toBe('2026-12-21T15:18:00Z make\ttest\n');
  expect(await pt('logs', '222', '--grep', 'BOOM')).toMatchObject({ code: 1, out: '' });
  expect(JSON.parse((await pt('logs', '222', '--grep', 'done', '-o', 'json')).out).text).toBe('2026-12-21T15:18:02Z done\n');
});

test('logs says when the log was cut, and passes on why there is none', async () => {
  truncated = true;
  expect((await pt('logs', '222')).err).toContain('only its first 8 MiB are here');
  expect(await pt('logs', '333')).toMatchObject({ code: 1, err: "✗ (409) GitHub publishes a job's log once the job finishes [log_not_ready]\n" });
});

test('help is shown for each command, and the runner VM commands are read as before', async () => {
  const { NODE_ENV: _, ...env } = process.env;
  const line = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' } });
    return [await new Response(p.stdout).text(), await p.exited] as const;
  };
  for (const [args, shows] of [[['runner', '--help'], 'finish|rm|delete|caches'], [['runner'], 'finish|rm|delete|caches'], [['runner', 'runs', '--help'], '--range'], [['runner', 'create', '--help'], '--cache']] as const) {
    const [out, code] = await line(...args);
    expect([args, code, out.includes(shows)]).toEqual([args, 0, true]);
  }
  expect(seen).toEqual([]);
  await line('-q', 'runner', 'rm', 'sbx_1', '--unknown');
  await line('--profile', 'p', 'runner', 'runs', '111');
  expect(seen).toEqual(['DELETE /v1/sandboxes/sbx_1', 'GET /v1/runners/runs/111']);
});

test('the small readers', () => {
  expect(['https://github.com/a/b/actions/runs/5/attempts/2', 'https://platinum.dev/dashboard/runners/runs/6?job=7', '/runs/x', ''].map(parseRunRef)).toEqual([5, 6, null, null]);
  expect([null, 0, 850, 59_600, 132_000, 3_900_000].map(duration)).toEqual(['-', '0 ms', '850 ms', '1m00s', '2m12s', '1h05m']);
  expect(logLine('\u001b[1;31mred\u001b[0m\u202e')).toBe('red?');
});
