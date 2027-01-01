// GET /v1/runners/jobs/:id/logs against real Postgres: jobs, repositories and
// installations are seeded as the webhook and the install flow leave them;
// GitHub is faked at fetch (the job-logs redirect and the blob host behind it).

import { expect, beforeAll, afterAll } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { runnersRoute } from './runners';
import { K, loadConfig, setConfig } from '../config';
import { jobLogResponse, resetRunnerTokens } from '../runners/github';
import { clearJobLogCache, MAX_LOG_BYTES } from '../runners/logs';

const pg = intPg();
const LABEL = 'platinum-2vcpu-ubuntu-2404';
const INST_A = 7101, INST_B = 7102;
const BLOB = 'https://results-receiver.actions.githubusercontent.com';

// What GitHub holds: each (installation, repo, job) log, and the requests it saw.
const logs = new Map<string, { status: number; text?: string }>();
// Set: every log download waits on it.
let hold: (() => Promise<void>) | null = null;
// Set: GitHub never answers a token request.
let noToken = false;
const seen: Array<{ url: string; auth: string | null }> = [];
const logKey = (inst: number, repo: string, job: number) => `${inst} ${repo} ${job}`;
// GitHub's repository ids and the names GitHub gives them.
const NAME_OF_ID: Record<number, string> = { 11: 'acme/api', 12: 'acme/old', 21: 'beta/svc' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const auth = new Headers(init?.headers).get('authorization');
  seen.push({ url: url.toString(), auth });
  let m: RegExpExecArray | null;
  if (url.origin === BLOB) {
    await hold?.();
    const hit = logs.get(decodeURIComponent(url.searchParams.get('k') ?? ''));
    return hit?.text != null ? new Response(hit.text, { status: 200, headers: { 'content-type': 'text/plain' } }) : new Response('gone', { status: 404 });
  }
  if (url.host !== 'api.github.com') return realFetch(input, init);
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname))) {
    if (noToken) return new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason)));
    return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  if ((m = /^\/(?:repos\/([^/]+\/[^/]+)|repositories\/(\d+))\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname))) {
    // The redirect is only for the installation that holds the repository,
    // named by GitHub's id (/repositories/{id}) or by its name.
    const inst = Number(auth?.replace(/^Bearer ghs_/, ''));
    const k = logKey(inst, m[1] ?? NAME_OF_ID[Number(m[2])] ?? `#${m[2]}`, Number(m[3]));
    const hit = logs.get(k);
    if (!hit) return json({ message: 'Not Found' }, 404);
    if (hit.status !== 200) return json({ message: hit.status === 410 ? 'Gone' : 'Not Found' }, hit.status);
    expect(init?.redirect).toBe('manual');
    return new Response(null, { status: 302, headers: { location: `${BLOB}/job-logs?k=${encodeURIComponent(k)}&sig=x` } });
  }
  return json({ message: `not faked: ${url.pathname}` }, 404);
}

let orgA = '', orgB = '';
const appFor = (orgId: string) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role: 'org', orgId, userId: 'u', orgRole: 'member' }); await next(); });
  app.route('/v1/runners', runnersRoute);
  return app;
};
const get = async (path: string, orgId = orgA) => {
  const res = await appFor(orgId).request(path);
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, headers: res.headers };
};

async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, on ? 'Iv23logstest' : '', 'runnersLogs.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, on ? privateKey : '', 'runnersLogs.int.test');
  await loadConfig();
  resetRunnerTokens();
}

async function job(o: string, id: number, repo: string, status: string, conclusion: string | null = null) {
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, workflow, name, label, status, conclusion, html_url, created_at, started_at, completed_at)
           VALUES (${o}, ${id}, ${id * 10}, ${repo}, 'CI', ${'job ' + id}, ${LABEL}, ${status}, ${conclusion},
                   ${`https://github.com/${repo}/actions/runs/${id * 10}/job/${id}`}, now() - interval '10 minutes',
                   now() - interval '9 minutes', ${status === 'completed' ? new Date() : null})`;
}

const LOG_A = [
  '2026-11-22T10:00:00.0000000Z Current runner version: 2.330.0',
  '2026-11-22T10:00:01.0000000Z ##[group]Run npm test',
  '2026-11-22T10:00:01.1000000Z npm test',
  '2026-11-22T10:00:02.0000000Z ##[endgroup]',
  '2026-11-22T10:00:05.0000000Z ##[error]Process completed with exit code 1.',
  '',
].join('\n');

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  await configure(true);
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method)
           VALUES (${INST_A}, ${orgA}, 'acme', 'verified'), (${INST_B}, ${orgB}, 'beta', 'verified')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled) VALUES
           (${orgA}, 'acme/api', 11, ${INST_A}, true), (${orgA}, 'acme/old', 12, NULL, false),
           (${orgB}, 'beta/svc', 21, ${INST_B}, true)`;
  await job(orgA, 501, 'acme/api', 'completed', 'failure');
  await job(orgA, 502, 'acme/api', 'in_progress');
  await job(orgA, 503, 'acme/old', 'completed', 'success');
  await job(orgA, 504, 'acme/api', 'completed', 'success');
  await job(orgA, 505, 'acme/api', 'completed', 'success');
  await job(orgA, 506, 'acme/api', 'completed', 'success');
  // Org B holds a job with the same GitHub id as one of org A's, in its own repository.
  await job(orgB, 501, 'beta/svc', 'completed', 'success');
  await job(orgB, 601, 'beta/svc', 'completed', 'success');
  logs.set(logKey(INST_A, 'acme/api', 501), { status: 200, text: LOG_A });
  logs.set(logKey(INST_B, 'beta/svc', 501), { status: 200, text: 'beta log\n' });
  logs.set(logKey(INST_A, 'acme/api', 504), { status: 410 });
  // 505 is not on GitHub at all (404). 506 is longer than the cap.
  const line = 'x'.repeat(99) + '\n';
  logs.set(logKey(INST_A, 'acme/api', 506), { status: 200, text: line.repeat(Math.ceil(MAX_LOG_BYTES / line.length) + 50) });
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await configure(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('a finished job\'s log comes from GitHub with the installation token, which never reaches the blob host', async () => {
  clearJobLogCache();
  seen.length = 0;
  const r = await get('/v1/runners/jobs/501/logs');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({
    job_id: 501, run_id: 5010, repo: 'acme/api', name: 'job 501', conclusion: 'failure', truncated: false,
    bytes: Buffer.byteLength(LOG_A), text: LOG_A,
  });
  const api = seen.find((s) => s.url.includes('/actions/jobs/501/logs'))!;
  const blob = seen.find((s) => s.url.startsWith(BLOB))!;
  expect(api.auth).toBe(`Bearer ghs_${INST_A}`);
  expect(blob.auth).toBeNull();

  // Cached: a second read, JSON or text, is not another download.
  const before = seen.length;
  const again = await get('/v1/runners/jobs/501/logs');
  expect(again.body.text).toBe(LOG_A);
  const text = await get('/v1/runners/jobs/501/logs?format=text');
  expect(text.status).toBe(200);
  expect(text.headers.get('content-type')).toContain('text/plain');
  expect(text.body).toBe(LOG_A);
  expect(seen.length).toBe(before);

  // Concurrent first reads share one download.
  clearJobLogCache();
  seen.length = 0;
  const both = await Promise.all([get('/v1/runners/jobs/501/logs'), get('/v1/runners/jobs/501/logs')]);
  expect(both.map((x) => x.status)).toEqual([200, 200]);
  expect(seen.filter((s) => s.url.startsWith(BLOB)).length).toBe(1);
}, 30_000);

dbTest('another org cannot read a job\'s log, even holding a job with the same GitHub id', async () => {
  clearJobLogCache();
  await get('/v1/runners/jobs/501/logs');                          // org A's, now cached
  seen.length = 0;
  // Org B's own job 501 is its own log, from its own installation.
  const mine = await get('/v1/runners/jobs/501/logs', orgB);
  expect(mine.status).toBe(200);
  expect(mine.body).toMatchObject({ job_id: 501, repo: 'beta/svc', text: 'beta log\n' });
  expect(seen.find((s) => s.url.includes('/actions/jobs/'))!.auth).toBe(`Bearer ghs_${INST_B}`);
  // Org A's other jobs are not found for B, with no GitHub call; and B's are not found for A.
  seen.length = 0;
  for (const id of [502, 503, 504, 506]) {
    const r = await get(`/v1/runners/jobs/${id}/logs`, orgB);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  }
  expect((await get('/v1/runners/jobs/601/logs?format=text', orgA)).status).toBe(404);
  expect(seen).toEqual([]);
}, 30_000);

dbTest('every answer that is not a log says why', async () => {
  clearJobLogCache();
  const cases: Array<[string, number, string]> = [
    ['/v1/runners/jobs/502/logs', 409, 'log_not_ready'],     // still running
    ['/v1/runners/jobs/503/logs', 409, 'repo_not_linked'],   // its repository lost its installation
    ['/v1/runners/jobs/504/logs', 410, 'log_expired'],       // past GitHub's retention
    ['/v1/runners/jobs/505/logs', 404, 'log_unavailable'],   // GitHub has none
    ['/v1/runners/jobs/999/logs', 404, 'not_found'],
    ['/v1/runners/jobs/abc/logs', 400, 'bad_request'],
    ['/v1/runners/jobs/0/logs', 400, 'bad_request'],
  ];
  for (const [path, status, code] of cases) {
    const r = await get(path);
    expect([path, r.status, r.body.code]).toEqual([path, status, code]);
  }
  // Errors are not cached: the log that appears later is read.
  logs.set(logKey(INST_A, 'acme/api', 505), { status: 200, text: 'late\n' });
  expect((await get('/v1/runners/jobs/505/logs')).body.text).toBe('late\n');
  logs.delete(logKey(INST_A, 'acme/api', 505));
}, 30_000);

dbTest('a log past the cap is its head, cut at a line, and marked truncated', async () => {
  clearJobLogCache();
  const r = await get('/v1/runners/jobs/506/logs');
  expect(r.status).toBe(200);
  expect(r.body.truncated).toBe(true);
  expect(r.body.text.length).toBeLessThanOrEqual(MAX_LOG_BYTES);
  expect(r.body.text.length).toBeGreaterThan(MAX_LOG_BYTES - 100);
  expect(r.body.text.endsWith('\n')).toBe(true);
  expect(r.body.kept).toBe('head');
  const text = await get('/v1/runners/jobs/506/logs?format=text');
  expect([text.headers.get('x-log-truncated'), text.headers.get('x-log-kept')]).toEqual(['true', 'head']);
}, 30_000);

dbTest('?tail=1 keeps the end of a log past the cap, from a whole line, and is cached apart from the head', async () => {
  clearJobLogCache();
  const start = 'the first line\n', end = '##[error]Process completed with exit code 1.\n';
  await job(orgA, 509, 'acme/api', 'completed', 'failure');
  logs.set(logKey(INST_A, 'acme/api', 509), { status: 200, text: start + `${'é'.repeat(50)}\n`.repeat(100_000) + end });
  // Asked at once: neither answer is the other's.
  const [head, tail] = await Promise.all([get('/v1/runners/jobs/509/logs'), get('/v1/runners/jobs/509/logs?tail=1')]);
  expect([head!.body.kept, head!.body.truncated, head!.body.text.startsWith(start), head!.body.text.endsWith(end)]).toEqual(['head', true, true, false]);
  expect([tail!.body.kept, tail!.body.truncated, tail!.body.text.startsWith(start), tail!.body.text.endsWith(end)]).toEqual(['tail', true, false, true]);
  expect(tail!.body.text.split('\n', 1)[0]).toBe('é'.repeat(50));
  expect(Buffer.byteLength(tail!.body.text)).toBeLessThanOrEqual(MAX_LOG_BYTES);
  expect(Buffer.byteLength(tail!.body.text)).toBeGreaterThan(MAX_LOG_BYTES - 102);
  // Both cached now.
  seen.length = 0;
  expect((await get('/v1/runners/jobs/509/logs')).body.kept).toBe('head');
  const text = await get('/v1/runners/jobs/509/logs?tail=1&format=text');
  expect([text.headers.get('x-log-kept'), text.headers.get('x-log-truncated')]).toEqual(['tail', 'true']);
  expect(seen).toEqual([]);
  // A log within the cap is whole either way.
  const whole = await get('/v1/runners/jobs/501/logs?tail=1');
  expect(whole.body).toMatchObject({ text: LOG_A, truncated: false, kept: 'all' });
  expect((await get('/v1/runners/jobs/501/logs?tail=yes')).status).toBe(400);
}, 30_000);

dbTest('the cache is bounded by the memory its logs hold, not by their characters', async () => {
  clearJobLogCache();
  // Nine logs of 8 MiB in memory each (4 Mi two-byte characters): the ninth pushes the first out of 64 MiB.
  for (let i = 0; i < 9; i++) {
    await job(orgA, 520 + i, 'acme/api', 'completed', 'success');
    logs.set(logKey(INST_A, 'acme/api', 520 + i), { status: 200, text: `${'é'.repeat(127)}\n`.repeat(32_000) });
    expect((await get(`/v1/runners/jobs/${520 + i}/logs?format=text`)).status).toBe(200);
  }
  seen.length = 0;
  await get('/v1/runners/jobs/528/logs?format=text');
  expect(seen.length).toBe(0);
  await get('/v1/runners/jobs/520/logs?format=text');
  expect(seen.length).toBeGreaterThan(0);
  clearJobLogCache();
}, 60_000);

dbTest('an org reads at most 4 logs from GitHub at once: the rest wait, and another org is not behind them', async () => {
  clearJobLogCache();
  const ids = Array.from({ length: 6 }, (_, i) => 540 + i);
  for (const id of ids) {
    await job(orgA, id, 'acme/api', 'completed', 'success');
    logs.set(logKey(INST_A, 'acme/api', id), { status: 200, text: `log ${id}\n` });
  }
  let open = 0, most = 0, release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  hold = async () => { most = Math.max(most, ++open); await held; open--; };
  try {
    const mine = ids.map((id) => get(`/v1/runners/jobs/${id}/logs`));
    while (open < 4) await Bun.sleep(5);
    // Another org is not behind them.
    const other = get('/v1/runners/jobs/601/logs', orgB);
    logs.set(logKey(INST_B, 'beta/svc', 601), { status: 200, text: 'beta 601\n' });
    while (open < 5) await Bun.sleep(5);
    await Bun.sleep(50);
    expect(open).toBe(5);
    release();
    expect((await Promise.all(mine)).map((r) => r.body.text)).toEqual(ids.map((id) => `log ${id}\n`));
    expect((await other).body.text).toBe('beta 601\n');
    expect(most).toBe(5);
  } finally { hold = null; release(); }
}, 30_000);

dbTest('a job recorded under a name its repository no longer has is read by GitHub\'s repository id, with its repository\'s installation', async () => {
  clearJobLogCache();
  seen.length = 0;
  await job(orgA, 507, 'acme/api-before-rename', 'completed', 'success');
  await pg`UPDATE runner_jobs SET repo_id = 11 WHERE org_id = ${orgA} AND id = 507`;
  logs.set(logKey(INST_A, 'acme/api', 507), { status: 200, text: 'renamed\n' });
  const r = await get('/v1/runners/jobs/507/logs');
  expect(r.status).toBe(200);
  expect(r.body.text).toBe('renamed\n');
  expect(seen[0]!.url).toBe('https://api.github.com/repositories/11/actions/jobs/507/logs');
  // A job of another repository that had a name (another id) never takes this one's credential.
  await job(orgA, 508, 'acme/api', 'completed', 'success');
  await pg`UPDATE runner_jobs SET repo_id = 99 WHERE org_id = ${orgA} AND id = 508`;
  expect((await get('/v1/runners/jobs/508/logs')).status).toBe(409);
});

dbTest('the deadline of a log covers getting the installation token', async () => {
  resetRunnerTokens();
  noToken = true;
  try {
    const at = Date.now();
    const e = await jobLogResponse(INST_A, 'acme/api', 501, AbortSignal.timeout(300)).catch((x) => x);
    expect(e.name).toBe('TimeoutError');
    expect(Date.now() - at).toBeLessThan(3_000);
  } finally { noToken = false; }
}, 30_000);

dbTest('unconfigured: the logs route is a 503 like the rest', async () => {
  await configure(false);
  try {
    const r = await get('/v1/runners/jobs/501/logs');
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('runners_unconfigured');
  } finally { await configure(true); }
}, 30_000);
