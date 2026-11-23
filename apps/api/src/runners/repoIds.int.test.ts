// Repository ids and renames against real Postgres: runner_repos rows learn
// GitHub's id (repoIdFill.ts, GitHub faked at the GhFn boundary), test history
// takes it in batches and only from a row older than itself
// (repoIdBackfill.ts), a rename on GitHub carries the test history and merges
// a test seen under both names, and the stale-run refresh and run backfill
// (runs.ts).

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { db } from '../db/client';
import { GitHubError } from '../github/client';
import type { GhFn } from './github';
import { BATCH, TEST_TARGETS, backfillRepoIds, resetRepoIdBackfill, setBackfillPause } from './repoIdBackfill';
import { ensureRepoIdIndex } from './repoIdFill';
import { fillRepoRowIds, resetRepoIdFill, setFillPause } from './repoIdFill';
import { ensureRun, refreshStaleRuns, resetRunBackfill } from './runs';
import { carryRenames } from './service';
import { ingest } from './tests/ingest';
import { parseJUnit } from './tests/parse';

const pg = intPg();
const INST = 800_000_000 + Math.floor(Math.random() * 99_000_000);
let org = '', other = '';

// GitHub: name (lowercase) -> the repository it answers with; 'gone' = 404.
const ghRepos = new Map<string, { id: number; full_name: string; default_branch?: string } | 'gone'>();
const ghRuns = new Map<number, Record<string, unknown>>();
const calls: string[] = [];
const fakeGh = (_inst: number): GhFn => (async (method: string, path: string) => {
  calls.push(`${method} ${path}`);
  let m: RegExpExecArray | null;
  if ((m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)$/.exec(path))) {
    const r = ghRuns.get(Number(m[2]));
    if (!r) throw new GitHubError(404, 'GitHub 404: Not Found');
    return r;
  }
  if ((m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path))) {
    const r = ghRepos.get(m[1]!.toLowerCase());
    if (!r || r === 'gone') throw new GitHubError(404, 'GitHub 404: Not Found');
    return { ...r, owner: { id: 900 } };
  }
  throw new Error(`fake GitHub: no route for ${method} ${path}`);
}) as GhFn;

const junit = (names: string[], fail: string[] = []) => `<testsuite name="s">${names.map((n) =>
  `<testcase classname="pkg.T" name="${n}">${fail.includes(n) ? '<failure message="x"/>' : ''}</testcase>`).join('')}</testsuite>`;
let seq = 0;
const upload = (repo: string, names: string[], t: number, o: { repoId?: number | null; sha?: string; fail?: string[]; orgId?: string } = {}) =>
  ingest(o.orgId ?? org, {
    repo, repoId: o.repoId ?? null, branch: 'main', sha: o.sha ?? 'a'.repeat(40), workflow: 'CI', jobName: 'test', jobId: null, runId: 1,
    runAttempt: 1, runnerName: `r-${++seq}`, filename: 'junit.xml', format: 'junit', sha256: `s-${seq}`, bytes: 1,
  }, parseJUnit(junit(names, o.fail)), t);
const repoIds = async (table: string) =>
  (await pg.unsafe(`SELECT repo, repo_id FROM ${table} WHERE org_id = $1 ORDER BY id`, [org])).map((r: any) => [r.repo, r.repo_id === null ? null : Number(r.repo_id)]);

async function wipe(o: string) {
  for (const t of ['runner_test_results', 'runner_test_uploads', 'runner_test_cases', 'runner_test_tokens', 'runner_jobs', 'runner_runs', 'runner_repos']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${INST}, ${org}, 'acme', 'manual')`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  await wipe(org); await wipe(other);
  ghRepos.clear(); ghRuns.clear(); calls.length = 0;
  resetRepoIdBackfill(); resetRepoIdFill(); resetRunBackfill();
  setBackfillPause(async () => {}); setFillPause(async () => {});
});
afterAll(async () => {
  if (!DB_READY) return;
  await wipe(org); await wipe(other);
  await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  await pg.end();
});

// ── repo id fill ───────────────────────────────────────────────────────────

dbTest('a row without an id asks GitHub once and keeps the answer; one GitHub does not know waits a day', async () => {
  await pg`INSERT INTO runner_repos (org_id, full_name, installation_id, enabled) VALUES
    (${org}, 'acme/app', ${INST}, true), (${org}, 'acme/gone', ${INST}, true), (${org}, 'acme/nolink', NULL, false)`;
  ghRepos.set('acme/app', { id: 501, full_name: 'acme/app', default_branch: 'trunk' });
  ghRepos.set('acme/gone', 'gone');
  const now = Date.now();
  expect(await fillRepoRowIds({ ghFor: fakeGh, now })).toEqual({ filled: 1, unresolved: 1, renamed: [] });
  // Rows without an installation have no credential: never asked.
  expect(calls.sort()).toEqual(['GET /repos/acme/app', 'GET /repos/acme/gone']);
  const [app] = await pg`SELECT repo_id, owner_id, default_branch FROM runner_repos WHERE org_id = ${org} AND full_name = 'acme/app'`;
  expect([Number(app!.repo_id), Number(app!.owner_id), app!.default_branch]).toEqual([501, 900, 'trunk']);
  calls.length = 0;
  expect(await fillRepoRowIds({ ghFor: fakeGh, now: now + 1000 })).toEqual({ filled: 0, unresolved: 0, renamed: [] });
  expect(calls).toEqual([]);
  ghRepos.set('acme/gone', { id: 502, full_name: 'acme/gone' });
  expect((await fillRepoRowIds({ ghFor: fakeGh, now: now + 25 * 3_600_000 })).filled).toBe(1);
});

dbTest('a redirect is a rename on GitHub: the row takes the id and the new name, with its test history', async () => {
  await pg`INSERT INTO runner_repos (org_id, full_name, installation_id, enabled, added_at) VALUES (${org}, 'acme/old', ${INST}, true, now() - interval '1 day')`;
  await upload('acme/old', ['t1', 't2'], Date.now());
  ghRepos.set('acme/old', { id: 601, full_name: 'acme/new' });
  const r = await fillRepoRowIds({ ghFor: fakeGh });
  expect(r).toMatchObject({ filled: 1, renamed: [{ org_id: org, from: 'acme/old', to: 'acme/new' }] });
  expect((await pg`SELECT full_name, repo_id FROM runner_repos WHERE org_id = ${org}`).map((x) => [x.full_name, Number(x.repo_id)])).toEqual([['acme/new', 601]]);
  expect(await repoIds('runner_test_cases')).toEqual([['acme/new', null], ['acme/new', null]]);
  // The history then takes the id.
  expect(await backfillRepoIds(TEST_TARGETS)).toBe(5);
  expect(await repoIds('runner_test_cases')).toEqual([['acme/new', 601], ['acme/new', 601]]);
});

// ── backfill ───────────────────────────────────────────────────────────────

dbTest('history takes the id of its name\'s row, in batches; a row older than that row (a reused name) and another org\'s keep NULL', async () => {
  const added = Date.now() - 3_600_000;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled, added_at) VALUES (${org}, 'acme/app', 555, true, ${new Date(added).toISOString()}::timestamptz)`;
  await upload('acme/app', ['old'], added - 60_000);              // before the row: maybe another repository's
  const names = Array.from({ length: BATCH + 3 }, (_, i) => `t${i}`);
  await upload('acme/app', names, Date.now());
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled, added_at) VALUES (${other}, 'acme/app', 777, true, now() - interval '1 day')`;
  await upload('acme/app', ['theirs'], Date.now(), { orgId: other });
  await pg`UPDATE runner_test_cases SET repo_id = NULL WHERE org_id = ${other}`;
  await pg`UPDATE runner_repos SET repo_id = NULL WHERE org_id = ${other}`;
  const filled = await backfillRepoIds(TEST_TARGETS);
  // uploads 1 + results BATCH+3 + cases BATCH+3 (the old test's rows keep NULL).
  expect(filled).toBe(1 + 2 * (BATCH + 3));
  const cases = await repoIds('runner_test_cases');
  expect(cases[0]).toEqual(['acme/app', null]);
  expect(cases.slice(1).every(([, id]) => id === 555)).toBe(true);
  expect((await pg`SELECT repo_id FROM runner_test_cases WHERE org_id = ${other}`)[0]!.repo_id).toBeNull();
  // Done until something changes.
  expect(await backfillRepoIds(TEST_TARGETS)).toBe(0);
});

dbTest('a test seen under its old and new names, both unfilled, is not filled twice into one (repository id, test)', async () => {
  // Two rows of one id: only a database whose one-row-per-id index migration
  // 2026-11-23-runner-repo-id-indexes.sql had to skip (repoIdFill.ts ensureRepoIdIndex) can hold them.
  await pg`DROP INDEX runner_repos_org_repo_id_key`;
  try {
    await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled, added_at) VALUES
      (${org}, 'acme/a', 900, true, now() - interval '2 days'), (${org}, 'acme/b', 900, false, now() - interval '2 days')`;
    expect(await ensureRepoIdIndex()).toBe('duplicates');
    await upload('acme/a', ['same'], Date.now());
    await upload('acme/b', ['same'], Date.now());
    await backfillRepoIds(TEST_TARGETS);
    const ids = (await pg`SELECT repo_id FROM runner_test_cases WHERE org_id = ${org} ORDER BY id`).map((r) => r.repo_id);
    expect(ids.filter((x) => x !== null).length).toBeLessThanOrEqual(1);
  } finally {
    await pg`DELETE FROM runner_repos WHERE org_id = ${org} AND full_name = 'acme/b'`;
    // Merged: the leader builds the index now.
    expect(await ensureRepoIdIndex()).toBe('built');
    expect(await ensureRepoIdIndex()).toBe('present');
  }
});

// ── renames carry test history ─────────────────────────────────────────────

dbTest('a rename moves uploads, results, tokens and tests; a test under both names merges into one with the whole history', async () => {
  const t = Date.now();
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled) VALUES (${org}, 'acme/old', 700, ${INST}, true)`;
  await upload('acme/old', ['shared', 'only-old'], t - 2000, { fail: ['shared'] });
  // A row already at the new name (an unmerged duplicate) with its own copy of one test.
  await pg`INSERT INTO runner_repos (org_id, full_name, enabled) VALUES (${org}, 'acme/new', false)`;
  await upload('acme/new', ['shared'], t - 1000);
  await pg`INSERT INTO runner_test_tokens (token_hash, org_id, repo, sandbox_id, runner_name, created_at, expires_at)
           VALUES (${`h-${t}`}, ${org}, 'acme/old', 's', 'r', ${t}, ${t + 60_000})`;
  await db.transaction((tx) => carryRenames(tx, org, [{ id: 700, full_name: 'acme/new' }]));
  expect((await pg`SELECT full_name FROM runner_repos WHERE org_id = ${org}`).map((r) => r.full_name)).toEqual(['acme/new']);
  const cases = await pg`SELECT name, repo, runs, fails FROM runner_test_cases WHERE org_id = ${org} ORDER BY name`;
  expect(cases.map((c) => [c.name, c.repo, c.runs, c.fails])).toEqual([['only-old', 'acme/new', 1, 0], ['shared', 'acme/new', 2, 1]]);
  expect((await pg`SELECT DISTINCT repo FROM runner_test_results WHERE org_id = ${org}`).map((r) => r.repo)).toEqual(['acme/new']);
  expect((await pg`SELECT DISTINCT repo FROM runner_test_uploads WHERE org_id = ${org}`).map((r) => r.repo)).toEqual(['acme/new']);
  expect((await pg`SELECT repo FROM runner_test_tokens WHERE org_id = ${org}`)[0]!.repo).toBe('acme/new');
  // The merged test keeps both results.
  const [shared] = await pg`SELECT id FROM runner_test_cases WHERE org_id = ${org} AND name = 'shared'`;
  expect((await pg`SELECT COUNT(*)::int AS n FROM runner_test_results WHERE case_id = ${shared!.id}`)[0]!.n).toBe(2);
});

// ── runs GitHub did not deliver ────────────────────────────────────────────

const ghRun = (id: number, o: Record<string, unknown> = {}) => ({
  id, name: 'CI', run_number: 1, run_attempt: 1, event: 'push', status: 'completed', conclusion: 'success',
  created_at: new Date(Date.now() - 600_000).toISOString(), run_started_at: new Date(Date.now() - 600_000).toISOString(),
  updated_at: new Date().toISOString(), head_branch: 'main', head_sha: 'abc', ...o,
});

dbTest('backfill: one call per unseen run, not again while recently tried, never once recorded', async () => {
  const read = (id: number) => fakeGh(INST)<any>('GET', `/repos/acme/app/actions/runs/${id}`);
  const ref = { orgId: org, fullName: 'acme/app' };
  const now = Date.now();
  expect(await ensureRun(read, ref, 11, now)).toBe(false);                 // GitHub 404
  expect(await ensureRun(read, ref, 11, now + 1000)).toBe(false);          // tried recently: no call
  expect(calls).toEqual(['GET /repos/acme/app/actions/runs/11']);
  ghRuns.set(11, ghRun(11));
  expect(await ensureRun(read, ref, 11, now + 11 * 60_000)).toBe(true);
  expect(await ensureRun(read, ref, 11, now + 30 * 60_000)).toBe(false);   // on record
  expect(calls.length).toBe(2);
  expect((await pg`SELECT status, conclusion FROM runner_runs WHERE org_id = ${org} AND id = 11`)[0]).toEqual({ status: 'completed', conclusion: 'success' });
});

dbTest('a run whose completed event never came is read again once its jobs are done', async () => {
  await pg`INSERT INTO runner_repos (org_id, full_name, installation_id, enabled) VALUES (${org}, 'acme/app', ${INST}, true)`;
  await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, created_at, updated_at)
           VALUES (${org}, 30, 'acme/app', 'CI', 'in_progress', now() - interval '10 minutes', now() - interval '10 minutes'),
                  (${org}, 31, 'acme/app', 'CI', 'in_progress', now() - interval '10 minutes', now() - interval '10 minutes')`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, conclusion, created_at, completed_at)
           VALUES (${org}, 1, 30, 'acme/app', 'a', 'platinum-2vcpu-ubuntu-2404', 'completed', 'failure', now() - interval '9 minutes', now() - interval '5 minutes'),
                  (${org}, 2, 31, 'acme/app', 'b', 'platinum-2vcpu-ubuntu-2404', 'in_progress', NULL, now() - interval '9 minutes', NULL)`;
  ghRuns.set(30, ghRun(30, { conclusion: 'failure' }));
  ghRuns.set(31, ghRun(31));
  expect(await refreshStaleRuns(Date.now(), 20, fakeGh)).toBe(1);
  expect((await pg`SELECT id, status, conclusion FROM runner_runs WHERE org_id = ${org} ORDER BY id`).map((r) => [Number(r.id), r.status, r.conclusion]))
    .toEqual([[30, 'completed', 'failure'], [31, 'in_progress', null]]);       // 31 still has a job running: not asked
  expect(calls).toEqual(['GET /repos/acme/app/actions/runs/30']);
  expect(await refreshStaleRuns(Date.now(), 20, fakeGh)).toBe(0);
});
