// pt runner tests: what each command asks the API, what it prints, and wrong values refused before any request.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const T = Date.parse('2026-12-21T15:17:33.000Z');
const row = { id: 7, repo: 'acme/app', repoId: 1, suite: 'auth', name: 'logs in \u001b[2J', runs: 40, fails: 3, skips: 0, flakes: 2, last_status: 'passed', last_seen: T, last_flake_at: T, score: 1.84, quarantined_at: null };
const kpis = { results: 80, failed: 3, tests: 2, duration_ms: 132000, flaky: 1, quarantined: 1, suggested: 0 };
let seen: string[] = [];
let empty = false;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    const body = await req.text();
    seen.push(`${req.method} ${url.pathname}${decodeURIComponent(url.search)}${body && ` ${body}`}`);
    if (url.pathname === '/v1/runners/tests/summary') {
      return Response.json(empty ? { days: 14, kpis: { ...kpis, results: 0, duration_ms: null }, flakiest: [], failing: [], slowest: [] }
        : { days: 14, kpis, flakiest: [row], failing: [{ ...row, id: 8, suite: '', name: 'pays', window_runs: 40, window_fails: 3 }], slowest: [] });
    }
    if (url.pathname === '/v1/runners/tests/quarantine') return Response.json({ tests: [{ ...row, id: 9, quarantined_at: T, suggested: false }, { ...row, suggested: true }] });
    if (url.pathname === '/v1/runners/tests/cases/7') return Response.json({ case: row });
    if (url.pathname === '/v1/runners/tests/cases/7/quarantine') return Response.json({ ok: true, ...JSON.parse(body) });
    return Response.json({ error: 'test not found', code: 'not_found' }, { status: 404 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; empty = false; });

async function pt(...args: string[]) {
  const { PLATINUM_OUTPUT: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'runner', 'tests', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const cells = (out: string) => out.trim().split('\n').slice(1).map((l) => l.trim().split(/\s{2,}/));

test('summary prints the counts and what failed most', async () => {
  const r = await pt('summary', '--repo', 'acme/app', '--days', '7');
  expect([r.code, r.err, seen]).toEqual([0, '', ['GET /v1/runners/tests/summary?repo=acme/app&days=7']]);
  const [counts, failing] = r.out.split('\n\n');
  expect(counts).toMatch(/^tests, last 14 days\s+2\nresults, last 14 days\s+80\nfailed results, last 14 days\s+3\ntime spent, last 14 days\s+2m12s\nflaky tests, right now\s+1\nquarantined tests, right now\s+1$/);
  expect(cells(failing!)).toEqual([['8', 'pays', 'acme/app', '3 of 40', 'passed']]);
  empty = true;
  expect((await pt('summary')).err).toContain('no test result was recorded');
});

test('flaky lists the flakiest, and quarantined only what is quarantined', async () => {
  expect(cells((await pt('flaky')).out)).toEqual([['7', 'auth › logs in ?[2J', 'acme/app', '1.8', '2', '40', 'passed', '2026-12-21 15:17:33', '-']]);
  expect(cells((await pt('quarantined')).out).map((c) => [c[0], c.at(-1)])).toEqual([['9', 'yes']]);
  expect(JSON.parse((await pt('quarantined', '-o', 'json')).out).map((t: any) => t.id)).toEqual([9]);
});

test('quarantine and unquarantine mark that one test', async () => {
  expect(await pt('quarantine', '7')).toMatchObject({ code: 0, err: '✓ test 7 (acme/app, auth › logs in ?[2J) quarantined\n' });
  expect(await pt('unquarantine', '7')).toMatchObject({ code: 0, err: '✓ test 7 (acme/app, auth › logs in ?[2J) no longer quarantined\n' });
  expect(seen).toEqual(['GET /v1/runners/tests/cases/7', 'PUT /v1/runners/tests/cases/7/quarantine {"quarantined":true}', 'GET /v1/runners/tests/cases/7', 'PUT /v1/runners/tests/cases/7/quarantine {"quarantined":false}']);
  expect((await pt('quarantine', '99')).err).toContain('(404) test not found [not_found]');
});

test('a wrong value is refused and nothing is sent', async () => {
  for (const [args, message] of [...['91', '0', '0x7', '1e1'].map((d) => [['summary', '--days', d], '--days must be 1 to 90'] as const), [['flaky', '--repo', ''], '--repo needs a value'], ...['summary', 'flaky', 'quarantined'].map((c) => [[c, '--repo', ' '], '--repo needs a value'] as const), [['quarantine', 'logs in'], 'not a test id']] as const) {
    const r = await pt(...args);
    expect([args, r.code, r.err.includes(message)]).toEqual([args, 1, true]);
  }
  expect(seen).toEqual([]);
});

test('a write with a flag or a word it does not know sends nothing', async () => {
  for (const args of [
    ...['quarantine', 'unquarantine'].flatMap((c) => [['--dry-run'], ['-dry-run'], ['8'], ['--quiet=no'], ['--', '8'], ['-o', 'jsn']].map((more) => [c, '7', ...more])),
    ['--dry-run', 'quarantine', '7'],
  ]) expect([args, (await pt(...args)).code]).toEqual([args, 1]);
  expect(seen).toEqual([]);
});
