// Runners test analytics end to end against real Postgres: upload tokens
// authenticate a runner VM's uploads (and nothing else), reports are stored
// with the job's identity from Platinum's own runner_jobs rows, flaky tests
// are scored with decay, orgs never see each other's tests, the
// /v1/runners/tests routes, retention, and the VM-side scripts (post-job hook
// + uploader) against a live server.

import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../../test/integration';
import { cleanupOrg, makeOrg } from '../../test/factories';
import { K, loadConfig, setConfig } from '../../config';
import { runnersRoute } from '../../api/runners';
import { testsUploadHandler } from './upload';
import { HALF_LIFE_MS, ingest, type UploadMeta } from './ingest';
import { parseGoJson, parseJUnit } from './parse';
import { caseDetail, summary } from './queries';
import { jobCompleted } from './service';
import { mintUploadToken, TOKEN_GRACE_MS, UPLOADS_PER_TOKEN_MAX, verifyUploadToken } from './token';
import { REFUSED_BURST } from './upload';
import { runOnce } from '../maintenance';
import { collectionOff } from './settings';

const pg = intPg();
const FIX = join(import.meta.dir, 'fixtures');
const VM = join(import.meta.dir, 'vm');
const LABEL = 'platinum-2vcpu-ubuntu-2404';
const REPO = 'acme/app';
let org = '', other = '';
let server: ReturnType<typeof Bun.serve> | null = null;
let base = '';
const as: Record<string, { org: string; orgRole: 'owner' | 'admin' | 'member' }> = {};

const fixture = (f: string) => readFileSync(join(FIX, f), 'utf8');
const junit = (cases: Record<string, 'pass' | 'fail' | 'skip'>) => `<testsuite name="s">${Object.entries(cases).map(([n, s]) =>
  `<testcase classname="pkg.T" name="${n}" time="0.25">${s === 'fail' ? `<failure message="boom ${n}">trace</failure>` : s === 'skip' ? '<skipped/>' : ''}</testcase>`).join('')}</testsuite>`;

function app() {
  const a = new Hono<any>();
  a.post('/v1/runners/tests/upload', testsUploadHandler);
  // A stand-in for the auth middleware: the caller says who it is.
  a.use('/v1/runners/*', async (c, next) => {
    const who = as[c.req.header('x-test-as') ?? ''];
    if (!who) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', { apiKeyId: null, role: 'org', orgId: who.org, userId: undefined, orgRole: who.orgRole });
    await next();
  });
  a.route('/v1/runners', runnersRoute);
  return a;
}

let jobSeq = 9_000_000 + Math.floor(Math.random() * 1_000_000);
/** A runner VM with its job on record, and the token the controller would put in it. */
async function spawnRunner(o: { sha?: string; branch?: string; orgId?: string; repo?: string } = {}) {
  const id = ++jobSeq, orgId = o.orgId ?? org, repo = o.repo ?? REPO;
  const runner = `platinum-r${id}`, sandboxId = `sbx_t${id}`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, workflow, name, label, status, html_url, head_branch, head_sha, created_at, started_at, runner_name)
           VALUES (${orgId}, ${id}, ${id}, ${repo}, 'CI', ${`job ${id}`}, ${LABEL}, 'in_progress',
                   ${`https://github.com/${repo}/actions/runs/${id}/job/${id}`}, ${o.branch ?? 'main'}, ${o.sha ?? 'a'.repeat(40)}, now(), now(), ${runner})`;
  const token = await mintUploadToken({ orgId, repo, sandboxId, runnerName: runner });
  return { jobId: id, sandboxId, runner, token };
}

const post = (token: string | null, body: string | Uint8Array, q = '', headers: Record<string, string> = {}) =>
  fetch(`${base}/v1/runners/tests/upload?${q.includes('name=') ? '' : 'name=reports/junit.xml'}${q}`, {
    method: 'POST', body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
const get = async (path: string, who: string) => {
  const r = await fetch(`${base}${path}`, { headers: { 'x-test-as': who } });
  return { status: r.status, body: await r.json() as any };
};
const send = async (method: string, path: string, who: string, body: unknown) => {
  const r = await fetch(`${base}${path}`, { method, headers: { 'x-test-as': who, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

async function wipe(o: string) {
  for (const t of ['runner_test_results', 'runner_test_uploads', 'runner_test_cases', 'runner_test_tokens', 'runner_test_settings', 'runner_jobs', 'runner_repos']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  as.member = { org, orgRole: 'member' };
  as.admin = { org, orgRole: 'admin' };
  as.otherMember = { org: other, orgRole: 'member' };
  server = Bun.serve({ port: 0, fetch: app().fetch });
  base = `http://127.0.0.1:${server.port}`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  await wipe(org); await wipe(other);
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled) VALUES (${org}, ${REPO}, NULL, true)`;
});
afterAll(async () => {
  server?.stop(true);
  if (!DB_READY) return;
  await setConfig(K.RUNNERS_TESTS_MAX_UPLOAD_MB, 10, 'tests.int.test');
  await setConfig(K.RUNNERS_TESTS_UPLOAD_URL, '', 'tests.int.test');
  await loadConfig();
  await wipe(org); await wipe(other);
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  await pg.end();
});

// ── tokens ─────────────────────────────────────────────────────────────────

dbTest('a token names its org, repository and runner; only its hash is stored; each VM gets its own', async () => {
  const a = await spawnRunner();
  expect(a.token).toStartWith('ptt_');
  expect(await verifyUploadToken(a.token)).toEqual({ orgId: org, repo: REPO, sandboxId: a.sandboxId, runnerName: a.runner });
  const b = await spawnRunner();
  expect(b.token).not.toBe(a.token);
  const rows = await pg`SELECT token_hash FROM runner_test_tokens WHERE org_id = ${org}`;
  expect(rows.map((r) => r.token_hash)).not.toContain(a.token);
});

dbTest('refused: none, garbage, another repository, collection off for the org, expired', async () => {
  const { token } = await spawnRunner();
  const body = junit({ a: 'pass' });
  expect((await post(null, body)).status).toBe(401);
  expect((await post('ptt_nope', body)).status).toBe(401);
  expect((await post(token, body, '&repo=evil/other')).status).toBe(403);
  expect((await send('PATCH', '/v1/runners/tests/settings', 'admin', { collect: false })).status).toBe(200);
  expect((await post(token, body)).status).toBe(403);
  expect((await send('PATCH', '/v1/runners/tests/settings', 'admin', { collect: true })).status).toBe(200);
  await pg`UPDATE runner_test_tokens SET expires_at = ${Date.now() - 1} WHERE org_id = ${org}`;
  expect((await post(token, body)).status).toBe(401);
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.n).toBe(0);
});

dbTest('refused tokens are limited per address before the database; accepted uploads do not count against it', async () => {
  const { token } = await spawnRunner();
  const from = (ip: string) => ({ 'x-pt-peer-ip': ip });
  const body = junit({ a: 'pass' });
  // A host's runner VMs share its address: their own uploads never use up its budget.
  for (let i = 0; i < REFUSED_BURST + 10; i++) {
    expect((await post(token, junit({ [`t${i}`]: 'pass' }), '', from('198.51.100.7'))).status).toBe(200);
  }
  // Guessing: well-formed, unknown tokens from one address.
  const guess = () => `ptt_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
  for (let i = 0; i < REFUSED_BURST; i++) expect((await post(guess(), body, '', from('198.51.100.8'))).status).toBe(401);
  const limited = await post(guess(), body, '', from('198.51.100.8'));
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('1');
  // Refused before the token is even looked at; another address is unaffected.
  expect((await post(token, junit({ late: 'pass' }), '', from('198.51.100.8'))).status).toBe(429);
  expect((await post(token, junit({ late: 'pass' }), '', from('198.51.100.9'))).status).toBe(200);
});

dbTest('a token makes at most UPLOADS_PER_TOKEN_MAX uploads, then 429', async () => {
  const { token } = await spawnRunner();
  const from = { 'x-pt-peer-ip': '198.51.100.20' };
  await pg`UPDATE runner_test_tokens SET uploads = ${UPLOADS_PER_TOKEN_MAX - 1} WHERE org_id = ${org}`;
  expect((await post(token, junit({ last: 'pass' }), '', from)).status).toBe(200);
  const r = await post(token, junit({ over: 'pass' }), '', from);
  expect(r.status).toBe(429);
  expect(await r.json()).toMatchObject({ code: 'upload_limit' });
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.n).toBe(1);
});

dbTest('a rename the VM saw first: the same repository id is accepted under the token\'s repository; another id is refused', async () => {
  const { token } = await spawnRunner();
  await pg`UPDATE runner_repos SET repo_id = 4242 WHERE org_id = ${org} AND full_name = ${REPO}`;
  const body = (n: string) => junit({ [n]: 'pass' });
  expect((await post(token, body('renamed'), '&repo=acme/new-name&repo_id=4242')).status).toBe(200);
  expect((await post(token, body('same-name-other-id'), `&repo=${REPO}&repo_id=999`)).status).toBe(403);
  expect((await post(token, body('other-repo'), '&repo=evil/other&repo_id=999')).status).toBe(403);
  // No id from the uploader (an older one): the names must match.
  expect((await post(token, body('old-client'), '&repo=acme/new-name')).status).toBe(403);
  expect((await post(token, body('old-client'), `&repo=${REPO}`)).status).toBe(200);
  expect((await pg`SELECT DISTINCT repo FROM runner_test_uploads WHERE org_id = ${org}`).map((r) => r.repo)).toEqual([REPO]);
  expect((await pg`SELECT DISTINCT repo_id FROM runner_test_uploads WHERE org_id = ${org}`).map((r) => Number(r.repo_id))).toEqual([4242]);
  expect((await pg`SELECT DISTINCT repo_id FROM runner_test_cases WHERE org_id = ${org}`).map((r) => Number(r.repo_id))).toEqual([4242]);
});

dbTest('no repository id on record: an id from the uploader does not stand in for the name', async () => {
  const { token } = await spawnRunner();
  expect((await post(token, junit({ a: 'pass' }), '&repo=acme/new-name&repo_id=4242')).status).toBe(403);
  expect((await post(token, junit({ a: 'pass' }), `&repo=${REPO}&repo_id=4242`)).status).toBe(200);
});

dbTest('the job completing leaves the token a short grace and links early uploads to the job', async () => {
  const { token, runner, jobId } = await spawnRunner();
  await pg`DELETE FROM runner_jobs WHERE org_id = ${org} AND id = ${jobId}`;   // the upload arrives before the job is on record
  expect((await post(token, junit({ early: 'pass' }))).status).toBe(200);
  expect((await pg`SELECT job_id FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.job_id).toBeNull();
  const before = Date.now();
  await jobCompleted(org, runner, jobId);
  const [t] = await pg`SELECT expires_at FROM runner_test_tokens WHERE org_id = ${org} AND runner_name = ${runner}`;
  expect(Number(t!.expires_at)).toBeGreaterThanOrEqual(before + TOKEN_GRACE_MS);
  expect(Number(t!.expires_at)).toBeLessThanOrEqual(Date.now() + TOKEN_GRACE_MS);
  expect(await verifyUploadToken(token)).not.toBeNull();
  expect(Number((await pg`SELECT job_id FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.job_id)).toBe(jobId);
});

// ── ingest ─────────────────────────────────────────────────────────────────

dbTest('stores every result with the job\'s identity from Platinum\'s records, not the uploader\'s claims', async () => {
  const { token, jobId, runner } = await spawnRunner({ sha: 'b'.repeat(40), branch: 'feat/x' });
  const r = await post(token, fixture('pytest-junit.xml'), '&sha=cccccccc&branch=lies&run_attempt=2&job=test');
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ ok: true, format: 'junit', duplicate: false, tests: 5, failed: 2, skipped: 1, flaky: 0 });
  const [u] = await pg`SELECT * FROM runner_test_uploads WHERE org_id = ${org}`;
  expect({ ...u, job_id: Number(u!.job_id) }).toMatchObject({ org_id: org, repo: REPO, sha: 'b'.repeat(40), branch: 'feat/x', job_id: jobId,
    run_attempt: 2, runner_name: runner, workflow: 'CI', job_name: `job ${jobId}`, filename: 'reports/junit.xml', tests: 5 });
  const cases = await pg`SELECT name, last_status FROM runner_test_cases WHERE org_id = ${org} ORDER BY id`;
  expect(cases.map((c) => [c.name, c.last_status])).toEqual([
    ['test_health', 'passed'], ['test_create_user[postgres]', 'passed'], ['test_create_user[sqlite]', 'failed'],
    ['test_migrations', 'skipped'], ['test_seed', 'failed'],
  ]);
});

dbTest('gzip bodies; the same file twice is stored once; size and format limits', async () => {
  const { token } = await spawnRunner();
  const body = fixture('go-test.json');
  const r1 = await post(token, gzipSync(body), '', { 'content-encoding': 'gzip' });
  expect(await r1.json()).toMatchObject({ format: 'gojson', tests: 5 });
  expect(await (await post(token, body)).json()).toMatchObject({ duplicate: true });
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_results WHERE org_id = ${org}`)[0]!.n).toBe(5);
  expect((await post(token, 'hello world', '&name=out.txt')).status).toBe(415);
  expect((await post(token, 'hello world')).status).toBe(422); // a .xml name: read as JUnit
  expect((await post(token, '<html><body>no</body></html>')).status).toBe(422);
  expect((await post(token, body, '&format=xunit')).status).toBe(400);
  await setConfig(K.RUNNERS_TESTS_MAX_UPLOAD_MB, 1, 'tests.int.test');
  await loadConfig();
  try {
    const big = `<testsuite>${'<testcase name="x"/>'.repeat(60_000)}</testsuite>`; // ~1.2 MB
    expect((await post(token, big)).status).toBe(413);
    // A small gzip that inflates past the limit is refused too.
    expect((await post(token, gzipSync(big), '', { 'content-encoding': 'gzip' })).status).toBe(413);
  } finally {
    await setConfig(K.RUNNERS_TESTS_MAX_UPLOAD_MB, 10, 'tests.int.test');
    await loadConfig();
  }
});

// ── flaky detection ────────────────────────────────────────────────────────

const meta = (over: Partial<UploadMeta> = {}): UploadMeta => ({
  repo: REPO, branch: 'main', sha: 'f'.repeat(40), workflow: 'CI', jobName: 'test', jobId: null, runId: 1, runAttempt: 1,
  runnerName: `r-${Math.random()}`, filename: 'junit.xml', format: 'junit', sha256: String(Math.random()), bytes: 1, ...over,
});
const caseOf = async (name: string) => {
  const [c] = await pg`SELECT * FROM runner_test_cases WHERE org_id = ${org} AND name = ${name}`;
  return { ...c, flaky_score: Number(c!.flaky_score) } as any;
};

dbTest('fails then passes on a re-run of the same commit: flaky; on a new commit: not', async () => {
  const t0 = Date.now();
  await ingest(org, meta({ runAttempt: 1 }), parseJUnit(junit({ a: 'fail', b: 'pass', c: 'fail' })), t0);
  const second = await ingest(org, meta({ runAttempt: 2 }), parseJUnit(junit({ a: 'pass', b: 'pass', c: 'fail' })), t0 + 1000);
  expect(second.flaky).toBe(1);
  expect(await caseOf('a')).toMatchObject({ flakes: 1, flaky_score: 1, runs: 2, fails: 1, last_status: 'passed' });
  expect(await caseOf('b')).toMatchObject({ flakes: 0, flaky_score: 0 });
  expect(await caseOf('c')).toMatchObject({ flakes: 0, fails: 2 }); // consistently broken is not flaky
  await ingest(org, meta({ sha: 'e'.repeat(40) }), parseJUnit(junit({ c: 'pass' })), t0 + 2000);
  expect(await caseOf('c')).toMatchObject({ flakes: 0 });
  const flagged = await pg`SELECT c.name FROM runner_test_results r JOIN runner_test_cases c ON c.id = r.case_id WHERE r.org_id = ${org} AND r.flaky`;
  expect(flagged.map((f) => f.name)).toEqual(['a']);
});

dbTest('flips across separate runs of an unchanged commit, skips ignored, retries inside one report', async () => {
  const t0 = Date.now();
  await ingest(org, meta(), parseJUnit(junit({ a: 'pass' })), t0);
  await ingest(org, meta(), parseJUnit(junit({ a: 'skip' })), t0 + 1);
  expect(await caseOf('a')).toMatchObject({ flakes: 0 });
  await ingest(org, meta(), parseJUnit(junit({ a: 'fail' })), t0 + 2);
  expect(await caseOf('a')).toMatchObject({ flakes: 1 });
  await ingest(org, meta({ sha: '1'.repeat(40) }), parseJUnit(fixture('TEST-com.example.SurefireFlakyTest.xml')), t0 + 3);
  expect(await caseOf('connectsEventually')).toMatchObject({ flakes: 1, runs: 1, last_status: 'passed' });
  expect(await caseOf('alwaysBroken')).toMatchObject({ flakes: 0 });
  const go = ['run', 'fail', 'run', 'pass'].map((a) => JSON.stringify({ Action: a, Package: 'p', Test: 'TestF' })).join('\n');
  const s = await ingest(org, meta({ format: 'gojson' }), parseGoJson(go), t0 + 4);
  expect(s.flaky).toBe(1);
});

dbTest('the score decays by half per half-life and grows with new flakes; at the threshold it is a suggestion', async () => {
  const t0 = Date.now() - 3 * HALF_LIFE_MS;
  const flip = async (t: number) => {
    const sha = String(t).padStart(40, '0');
    await ingest(org, meta({ sha }), parseJUnit(junit({ a: 'fail' })), t);
    await ingest(org, meta({ sha }), parseJUnit(junit({ a: 'pass' })), t + 1);
  };
  await flip(t0);
  await flip(t0 + 1000);
  const now = t0 + 1001 + 3 * HALF_LIFE_MS;
  let d = (await caseDetail(org, Number((await caseOf('a')).id), 2, now))!;
  expect(d.case.score).toBeCloseTo(0.25, 2);
  expect(d.case.suggested).toBe(false);
  await flip(now);
  await flip(now + 1);
  d = (await caseDetail(org, Number((await caseOf('a')).id), 2, now + 2))!;
  expect(d.case.score).toBeCloseTo(2.25, 2);
  expect(d.case.suggested).toBe(true);
  const s = await summary(org, { threshold: 2 }, now + 2);
  expect(s.flakiest.map((c) => c.name)).toEqual(['a']);
  expect(s.kpis).toMatchObject({ flaky: 1, suggested: 1, quarantined: 0 });
});

// ── routes and tenancy ─────────────────────────────────────────────────────

dbTest('summary, detail with linked jobs, quarantine by owners and admins only, settings', async () => {
  const run1 = await spawnRunner({ sha: 'd'.repeat(40) });
  expect((await post(run1.token, junit({ slow: 'pass', shaky: 'fail' }), '&run_attempt=1')).status).toBe(200);
  const run2 = await spawnRunner({ sha: 'd'.repeat(40) });
  expect((await post(run2.token, junit({ slow: 'pass', shaky: 'pass' }), '&run_attempt=2')).status).toBe(200);
  const s = await get('/v1/runners/tests/summary?days=7', 'member');
  expect(s.status).toBe(200);
  expect(s.body.repos).toEqual([REPO]);
  expect(s.body.kpis).toMatchObject({ results: 4, failed: 1, tests: 2, flaky: 1 });
  expect(s.body.flakiest.map((c: any) => [c.name, c.history.map((h: any) => [h.status, h.flaky])]))
    .toEqual([['shaky', [['failed', false], ['passed', true]]]]);
  expect(s.body.failing.map((c: any) => [c.name, c.window_fails, c.window_runs])).toEqual([['shaky', 1, 2]]);
  expect(s.body.slowest.map((c: any) => c.p95_ms)).toEqual([250, 250]);
  expect(s.body.uploads.length).toBe(2);

  const id = s.body.flakiest[0].id;
  expect(typeof id).toBe('number');
  const d = await get(`/v1/runners/tests/cases/${id}`, 'member');
  expect(d.body.case).toMatchObject({ name: 'shaky', suite: 'pkg.T', runs: 2, fails: 1, flakes: 1, last_message: 'boom shaky\ntrace', repo: REPO });
  expect(d.body.results.map((r: any) => [r.status, r.run_attempt, r.job_id, r.html_url])).toEqual([
    ['passed', 2, run2.jobId, `https://github.com/acme/app/actions/runs/${run2.jobId}/job/${run2.jobId}`],
    ['failed', 1, run1.jobId, `https://github.com/acme/app/actions/runs/${run1.jobId}/job/${run1.jobId}`],
  ]);
  expect((await get('/v1/runners/tests/cases/999999999', 'member')).status).toBe(404);
  expect((await get('/v1/runners/tests/cases/abc', 'member')).status).toBe(404);

  const q = `/v1/runners/tests/cases/${id}/quarantine`;
  expect((await send('PUT', q, 'member', { quarantined: true })).status).toBe(403);
  expect((await send('PUT', q, 'admin', { quarantined: 'yes' })).status).toBe(400);
  expect((await send('PUT', q, 'admin', { quarantined: true })).body).toEqual({ ok: true, quarantined: true });
  const list = await get('/v1/runners/tests/quarantine', 'member');
  expect(list.body.tests.map((c: any) => [c.name, c.suggested])).toEqual([['shaky', false]]);
  expect((await get('/v1/runners/tests/summary', 'member')).body.kpis.quarantined).toBe(1);

  // Settings: anyone reads, owners and admins change, with bounds.
  const st = await get('/v1/runners/tests/settings', 'member');
  expect(st.body).toMatchObject({ collect: true, flaky_threshold: 2, retention_days: 90, has_results: true });
  expect((await send('PATCH', '/v1/runners/tests/settings', 'member', { flaky_threshold: 3 })).status).toBe(403);
  expect((await send('PATCH', '/v1/runners/tests/settings', 'admin', { flaky_threshold: -1 })).status).toBe(400);
  expect((await send('PATCH', '/v1/runners/tests/settings', 'admin', {})).status).toBe(400);
  expect((await send('PATCH', '/v1/runners/tests/settings', 'admin', { flaky_threshold: 0.5 })).body).toMatchObject({ flaky_threshold: 0.5 });
  // At 0.5 the shaky test (score 1) is a suggestion: the threshold is the org's.
  expect((await get(`/v1/runners/tests/cases/${id}`, 'member')).body.threshold).toBe(0.5);
});

dbTest('another org\'s uploads, tests and quarantine are invisible and untouchable', async () => {
  await pg`INSERT INTO runner_repos (org_id, full_name, enabled) VALUES (${other}, 'globex/api', true)`;
  const g = await spawnRunner({ orgId: other, repo: 'globex/api' });
  // A Globex VM's token writes only into Globex, whatever it claims.
  expect((await post(g.token, junit({ secret: 'fail' }), '&repo=acme/app')).status).toBe(403);
  expect((await post(g.token, junit({ secret: 'fail' }))).status).toBe(200);
  const [gc] = await pg`SELECT id FROM runner_test_cases WHERE org_id = ${other} AND name = 'secret'`;
  const s = await get('/v1/runners/tests/summary', 'member');
  expect(s.body).toMatchObject({ repos: [], flakiest: [], failing: [], slowest: [], uploads: [] });
  expect(s.body.kpis).toMatchObject({ results: 0, tests: 0 });
  expect((await get(`/v1/runners/tests/cases/${gc!.id}`, 'member')).status).toBe(404);
  expect((await send('PUT', `/v1/runners/tests/cases/${gc!.id}/quarantine`, 'admin', { quarantined: true })).status).toBe(404);
  expect((await pg`SELECT quarantined_at FROM runner_test_cases WHERE id = ${gc!.id}`)[0]!.quarantined_at).toBeNull();
  expect((await get('/v1/runners/tests/summary', 'otherMember')).body.failing.map((c: any) => c.name)).toEqual(['secret']);
  expect((await fetch(`${base}/v1/runners/tests/summary`)).status).toBe(401);
});

dbTest('retention prunes old results, uploads and expired tokens; quarantined tests stay', async () => {
  const old = Date.now() - 200 * 24 * 60 * 60_000;
  await ingest(org, meta(), parseJUnit(junit({ ancient: 'pass', kept: 'pass' })), old);
  await pg`UPDATE runner_test_cases SET quarantined_at = ${old} WHERE org_id = ${org} AND name = 'kept'`;
  await ingest(org, meta(), parseJUnit(junit({ recent: 'pass' })));
  await mintUploadToken({ orgId: org, repo: REPO, sandboxId: 'x', runnerName: 'platinum-x' }, old - 30 * 86_400_000);
  const r = await runOnce('retention') as { uploads: number; cases: number; tokens: number };
  expect(r.uploads).toBeGreaterThanOrEqual(1);
  expect((await pg`SELECT name FROM runner_test_cases WHERE org_id = ${org} ORDER BY name`).map((x) => x.name)).toEqual(['kept', 'recent']);
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.n).toBe(1);
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_tokens WHERE org_id = ${org}`)[0]!.n).toBe(0);
});

dbTest('collection is off without a VM-reachable upload URL', async () => {
  await setConfig(K.RUNNERS_TESTS_UPLOAD_URL, 'http://localhost:4400', 'tests.int.test');
  await loadConfig();
  expect(collectionOff()).toContain('loopback');
  await setConfig(K.RUNNERS_TESTS_UPLOAD_URL, 'https://api.example.test', 'tests.int.test');
  await loadConfig();
  expect(collectionOff()).toBeNull();
  expect((await get('/v1/runners/tests/settings', 'member')).body).toMatchObject({ upload_url: 'https://api.example.test', collection_off_reason: null });
});

// ── the VM scripts ─────────────────────────────────────────────────────────

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'platinum-tests-')); });
afterEach(() => { if (dir.startsWith(join(tmpdir(), 'platinum-tests-'))) rmSync(dir, { recursive: true, force: true }); });

const runScript = async (script: string, args: string[], env: Record<string, string>) => {
  const p = Bun.spawn(['bash', script, ...args], { env: { PATH: process.env.PATH!, HOME: dir, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  return { out: out + err, code };
};

dbTest('the post-job hook finds the usual report paths (not node_modules) and uploads each once', async () => {
  const { token, jobId } = await spawnRunner();
  const ws = join(dir, 'work');
  for (const d of ['app/reports', 'app/build/test-results/test', 'app/target/surefire-reports', 'app/node_modules/x', 'app/other']) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(join(ws, 'app/reports/junit.xml'), fixture('jest-junit.xml'));
  writeFileSync(join(ws, 'app/build/test-results/test/TEST-com.example.CalculatorTest.xml'), fixture('TEST-com.example.CalculatorTest.xml'));
  writeFileSync(join(ws, 'app/target/surefire-reports/TEST-com.example.SurefireFlakyTest.xml'), fixture('TEST-com.example.SurefireFlakyTest.xml'));
  writeFileSync(join(ws, 'app/node_modules/x/junit.xml'), fixture('vitest-junit.xml'));
  writeFileSync(join(ws, 'app/other/results.xml'), fixture('vitest-junit.xml'));
  const envFile = join(dir, 'agent.env');
  writeFileSync(envFile, `PT_TESTS_TOKEN=${token}\nPT_OTHER_URL=http://elsewhere.invalid\nPT_TESTS_URL=${base}\n`);
  const env = {
    GITHUB_WORKSPACE: ws, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: String(jobId), GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: 'test', GITHUB_WORKFLOW: 'CI ✓ / nightly', GITHUB_SHA: 'a'.repeat(40), GITHUB_REF_NAME: 'main',
    PT_TESTS_ENV_FILE: envFile, PT_TESTS_UPLOAD: join(VM, 'upload.sh'),
  };
  const r = await runScript(join(VM, 'job-completed.sh'), [], env);
  expect(r.code).toBe(0);
  expect(r.out).toContain('uploading 3 report file(s)');
  const ups = await pg`SELECT filename, tests, job_id FROM runner_test_uploads WHERE org_id = ${org} ORDER BY filename`;
  expect(ups.map((u) => [u.filename, u.tests, Number(u.job_id)])).toEqual([
    ['app/build/test-results/test/TEST-com.example.CalculatorTest.xml', 3, jobId],
    ['app/reports/junit.xml', 4, jobId],
    ['app/target/surefire-reports/TEST-com.example.SurefireFlakyTest.xml', 3, jobId],
  ]);
  const again = await runScript(join(VM, 'upload.sh'), [join(ws, 'app/reports/junit.xml'), join(ws, 'app/other/results.xml')], env);
  expect(again.code).toBe(0);
  expect(again.out).toContain('"duplicate":true');
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_uploads WHERE org_id = ${org}`)[0]!.n).toBe(4);
});

dbTest('the uploader sends GITHUB_REPOSITORY_ID, so a VM that saw a rename first still uploads', async () => {
  const { token } = await spawnRunner();
  await pg`UPDATE runner_repos SET repo_id = 4242 WHERE org_id = ${org} AND full_name = ${REPO}`;
  const ws = join(dir, 'work');
  mkdirSync(ws);
  writeFileSync(join(ws, 'junit.xml'), junit({ a: 'pass' }));
  const up = join(VM, 'upload.sh');
  const env = { GITHUB_WORKSPACE: ws, GITHUB_REPOSITORY: 'acme/new-name', PT_TESTS_URL: base, PT_TESTS_TOKEN: token };
  expect((await runScript(up, [join(ws, 'junit.xml')], env)).out).toContain('not uploaded (403)');
  const r = await runScript(up, [join(ws, 'junit.xml')], { ...env, GITHUB_REPOSITORY_ID: '4242' });
  expect(r.code).toBe(0);
  expect(r.out).toContain('uploaded junit.xml');
  expect((await pg`SELECT repo FROM runner_test_uploads WHERE org_id = ${org}`).map((u) => u.repo)).toEqual([REPO]);
  expect((await runScript(up, [join(ws, 'junit.xml')], { ...env, GITHUB_REPOSITORY_ID: '999' })).out).toContain('not uploaded (403)');
});

dbTest('without a token (not a Platinum runner) or with a bad one, nothing fails the job', async () => {
  const ws = join(dir, 'work');
  mkdirSync(ws);
  writeFileSync(join(ws, 'junit.xml'), junit({ a: 'pass' }));
  const env = { GITHUB_WORKSPACE: ws, PT_TESTS_ENV_FILE: join(dir, 'missing.env'), PT_TESTS_UPLOAD: join(VM, 'upload.sh') };
  const r = await runScript(join(VM, 'job-completed.sh'), [], env);
  expect(r).toMatchObject({ code: 0 });
  expect(r.out).toContain('no upload token');
  const bad = await runScript(join(VM, 'upload.sh'), [join(ws, 'junit.xml')], { ...env, PT_TESTS_URL: base, PT_TESTS_TOKEN: 'ptt_forged' });
  expect(bad.code).toBe(0);
  expect(bad.out).toContain('not uploaded (401)');
  const down = await runScript(join(VM, 'upload.sh'), [join(ws, 'junit.xml')], { ...env, PT_TESTS_URL: 'http://127.0.0.1:1', PT_TESTS_TOKEN: 'ptt_x' });
  expect(down.code).toBe(0);
});
