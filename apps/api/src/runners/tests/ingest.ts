// Storing a parsed test report, and flake detection.
//
// A flake event is evidence that a test's outcome does not follow from the
// code:
//   - it disagrees (passed vs failed) with the last result of the same test
//     on the same commit: a re-run attempt, or another workflow or schedule
//     on an unchanged commit, that flipped;
//   - the framework retried it into a pass inside one report (Surefire's
//     <flakyFailure>, rerun plugins).
// Skips are neither. Each event adds 1 to the test's flaky score, which
// halves every HALF_LIFE_MS without new events, so a test that was fixed
// drops out on its own and one that keeps flipping stays on top. A score at
// or above the org's threshold (runner_test_settings.flaky_threshold) is a
// quarantine suggestion.
//
// Ingest of one repository is serialised (a transaction-scoped advisory
// lock), so two reports of the same commit cannot both miss each other.
//
// A test is one per (org, GitHub repository id, test key) when the upload's
// repository id is known (runner_test_cases_org_repo_id_key_idx): a renamed
// repository keeps its tests, and a new repository that took a renamed one's
// old name does not merge into the old one's tests. Rows stored before the id
// was known are adopted by the id at their name. The name-keyed unique index
// stays, so an old repository's test still sitting at a reused name is first
// moved to that repository's current name; when it cannot be (no current
// name known, or the test is already there), the report merges into it by
// name and a warning says so.

import { sql } from '../../db/client';
import { repoNames } from '../repoNames';
import type { Format, TestResult, TestStatus } from './parse';

type Tx = any;

export const HALF_LIFE_MS = 7 * 24 * 60 * 60_000;
/** The advisory-lock namespace of test ingest (its first key). */
export const LOCK_NS_TESTS = 0x52545354;
/** Results one report may carry: beyond this it is refused, not truncated. */
export const MAX_RESULTS = 50_000;

/** The flaky score of a runner_test_cases row now, as SQL (alias: the table's). */
export const scoreAt = (now: number, alias = 'c', q: Tx = sql) =>
  q`(${q(alias)}.flaky_score * power(0.5, (${now}::float8 - ${q(alias)}.score_at) / ${HALF_LIFE_MS}))`;

/** In JS, the same decay. */
export const decayed = (score: number, scoreAt: number, now = Date.now()) => score * 0.5 ** ((now - scoreAt) / HALF_LIFE_MS);

export const testKey = (suite: string, name: string) => (suite ? `${suite}::${name}` : name);

export type UploadMeta = {
  /** repoId: GitHub's id of the repository (null when not known: the name alone decides). */
  repo: string; repoId?: number | null; branch: string | null; sha: string | null; workflow: string | null; jobName: string | null;
  jobId: number | null; runId: number | null; runAttempt: number; runnerName: string;
  filename: string | null; format: Format; sha256: string; bytes: number;
};
export type IngestSummary = { uploadId: number | null; duplicate: boolean; tests: number; failed: number; skipped: number; flaky: number };

type Agg = {
  suite: string; name: string; file: string | null; runs: number; fails: number; skips: number; flakes: number;
  lastStatus: TestStatus; lastFailureAt: number | null; lastMessage: string | null; lastFlakeAt: number | null;
};

const CHUNK = 1000;
const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));
const clampMs = (ms: number | null) => (ms == null ? null : Math.min(Math.round(ms), 2 ** 31 - 1));

/** The case columns a report adds to, for an upsert's DO UPDATE (`tx`: the statement's own tag). */
const ADD_TO_CASE = (tx: Tx) => tx`
          last_seen = EXCLUDED.last_seen,
          file = COALESCE(EXCLUDED.file, runner_test_cases.file),
          runs = runner_test_cases.runs + EXCLUDED.runs,
          fails = runner_test_cases.fails + EXCLUDED.fails,
          skips = runner_test_cases.skips + EXCLUDED.skips,
          flakes = runner_test_cases.flakes + EXCLUDED.flakes,
          last_status = EXCLUDED.last_status,
          last_failure_at = COALESCE(EXCLUDED.last_failure_at, runner_test_cases.last_failure_at),
          last_message = CASE WHEN EXCLUDED.last_failure_at IS NOT NULL THEN EXCLUDED.last_message ELSE runner_test_cases.last_message END,
          last_flake_at = COALESCE(EXCLUDED.last_flake_at, runner_test_cases.last_flake_at),
          flaky_score = CASE WHEN EXCLUDED.flakes > 0
            THEN runner_test_cases.flaky_score * power(0.5, (EXCLUDED.score_at - runner_test_cases.score_at)::float8 / ${HALF_LIFE_MS}) + EXCLUDED.flakes
            ELSE runner_test_cases.flaky_score END,
          score_at = CASE WHEN EXCLUDED.flakes > 0 THEN EXCLUDED.score_at ELSE runner_test_cases.score_at END`;

/**
 * Before an upsert by id (`repoId` known): the cases of `keys` at the
 * upload's name that are this repository's take its id; another repository's
 * (a renamed one's, at a name since reused) move to that repository's
 * current name. Returns the keys whose case could not move: those merge by
 * name, as before ids.
 */
async function claimCases(tx: Tx, orgId: string, name: string, repoId: number, keys: string[],
                          currentName: (id: number) => string | null): Promise<Set<string>> {
  const stuck = new Set<string>();
  for (const part of chunks(keys)) {
    await tx`UPDATE runner_test_cases c SET repo_id = ${repoId}
             WHERE c.org_id = ${orgId} AND c.repo = ${name} AND c.repo_id IS NULL AND c.test_key = ANY(${tx.array(part)})
               AND NOT EXISTS (SELECT 1 FROM runner_test_cases o WHERE o.org_id = c.org_id AND o.repo_id = ${repoId} AND o.test_key = c.test_key)`;
    const others = await tx`
      SELECT id, test_key, repo_id FROM runner_test_cases
      WHERE org_id = ${orgId} AND repo = ${name} AND repo_id IS NOT NULL AND repo_id <> ${repoId} AND test_key = ANY(${tx.array(part)})` as Array<{ id: string; test_key: string; repo_id: string }>;
    for (const o of others) {
      const to = currentName(Number(o.repo_id));
      const moved = to && to !== name ? (await tx`
        UPDATE runner_test_cases SET repo = ${to} WHERE id = ${o.id}
          AND NOT EXISTS (SELECT 1 FROM runner_test_cases x WHERE x.org_id = ${orgId} AND x.repo = ${to} AND x.test_key = ${o.test_key})`).count : 0;
      if (moved) await tx`UPDATE runner_test_results SET repo_id = ${o.repo_id} WHERE case_id = ${o.id} AND repo_id IS NULL`;
      else stuck.add(o.test_key);
    }
  }
  return stuck;
}

export async function ingest(orgId: string, meta: UploadMeta, results: TestResult[], now = Date.now()): Promise<IngestSummary> {
  if (results.length > MAX_RESULTS) throw new Error(`report has ${results.length} results; at most ${MAX_RESULTS}`);
  const repoId = meta.repoId ?? null;
  const rn = repoId === null ? null : await repoNames(orgId);
  // Every name this repository's results may be stored under (the flake check reads them by name, for its index).
  const names = rn ? [...new Set([meta.repo, ...rn.namesOf(rn.nameOf(repoId!) ?? meta.repo).names])] : [meta.repo];
  let stuck = new Set<string>();
  const out = await sql.begin(async (tx: Tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK_NS_TESTS}, hashtext(${repoId === null ? `${orgId}:${meta.repo}` : `${orgId}:id:${repoId}`}))`;
    const [up] = await tx`
      INSERT INTO runner_test_uploads (org_id, repo, branch, sha, workflow, job_name, job_id, run_id, run_attempt, runner_name,
                                filename, format, sha256, bytes, created_at, repo_id)
      VALUES (${orgId}, ${meta.repo}, ${meta.branch}, ${meta.sha}, ${meta.workflow}, ${meta.jobName}, ${meta.jobId},
              ${meta.runId}, ${meta.runAttempt}, ${meta.runnerName}, ${meta.filename}, ${meta.format}, ${meta.sha256},
              ${meta.bytes}, ${now}, ${repoId})
      ON CONFLICT (org_id, runner_name, sha256) DO NOTHING
      RETURNING id` as Array<{ id: string }>;
    if (!up) return { uploadId: null, duplicate: true, tests: 0, failed: 0, skipped: 0, flaky: 0 };
    const uploadId = Number(up.id);

    const keys = [...new Set(results.map(r => testKey(r.suite, r.name)))];
    if (repoId !== null) stuck = await claimCases(tx, orgId, meta.repo, repoId, keys, id => rn!.nameOf(id));
    const mine = repoId === null ? tx`c.repo = ${meta.repo}`
      : tx`(c.repo_id = ${repoId} OR (c.repo_id IS NULL AND c.repo = ${meta.repo}))`;
    // The last decided outcome of each of these tests on this commit.
    const last = new Map<string, TestStatus>();
    if (meta.sha && keys.length) {
      for (const part of chunks(keys)) {
        const rows = await tx`
          SELECT DISTINCT ON (c.test_key) c.test_key, r.status
          FROM runner_test_results r JOIN runner_test_cases c ON c.id = r.case_id
          WHERE r.org_id = ${orgId} AND r.repo IN ${tx(names)} AND r.sha = ${meta.sha} AND r.status <> 'skipped'
            AND c.org_id = ${orgId} AND ${mine} AND c.test_key = ANY(${tx.array(part)})
          ORDER BY c.test_key, r.t DESC, r.id DESC` as Array<{ test_key: string; status: TestStatus }>;
        for (const r of rows) last.set(r.test_key, r.status);
      }
    }

    // Walk in report order: a test reported twice (go test -count=2, a
    // retry listed as its own testcase) is compared with itself too.
    const aggs = new Map<string, Agg>();
    const flagged: boolean[] = [];
    for (const r of results) {
      const key = testKey(r.suite, r.name);
      let flake = r.flaky;
      if (r.status !== 'skipped') {
        const prev = last.get(key);
        if (prev && prev !== r.status) flake = true;
        last.set(key, r.status);
      }
      flagged.push(flake);
      const a = aggs.get(key) ?? {
        suite: r.suite, name: r.name, file: r.file, runs: 0, fails: 0, skips: 0, flakes: 0,
        lastStatus: r.status, lastFailureAt: null, lastMessage: null, lastFlakeAt: null,
      };
      a.runs++;
      a.file ??= r.file;
      a.lastStatus = r.status;
      if (r.status === 'failed') { a.fails++; a.lastFailureAt = now; a.lastMessage = r.message; }
      if (r.status === 'skipped') a.skips++;
      if (flake) { a.flakes++; a.lastFlakeAt = now; }
      aggs.set(key, a);
    }

    const ids = new Map<string, number>();
    // By id (a renamed repository's tests, wherever its rows are), except the keys stuck behind another repository's case.
    const byId = [...aggs].filter(([k]) => repoId !== null && !stuck.has(k));
    const byName = [...aggs].filter(([k]) => repoId === null || stuck.has(k));
    for (const [part, withId] of [...chunks(byId).map(p => [p, true] as const), ...chunks(byName).map(p => [p, false] as const)]) {
      const rows = part.map(([key, a]) => ({
        org_id: orgId, repo: meta.repo, repo_id: withId ? repoId : null, test_key: key, suite: a.suite, name: a.name, file: a.file,
        first_seen: now, last_seen: now, runs: a.runs, fails: a.fails, skips: a.skips, flakes: a.flakes,
        last_status: a.lastStatus, last_failure_at: a.lastFailureAt, last_message: a.lastMessage, last_flake_at: a.lastFlakeAt,
        flaky_score: a.flakes, score_at: now,
      }));
      const got = (withId
        ? await tx`
            INSERT INTO runner_test_cases ${tx(rows)}
            ON CONFLICT (org_id, repo_id, test_key) WHERE repo_id IS NOT NULL DO UPDATE SET ${ADD_TO_CASE(tx)}
            RETURNING id, test_key`
        : await tx`
            INSERT INTO runner_test_cases ${tx(rows)}
            ON CONFLICT (org_id, repo, test_key) DO UPDATE SET ${ADD_TO_CASE(tx)}
            RETURNING id, test_key`) as Array<{ id: string; test_key: string }>;
      for (const g of got) ids.set(g.test_key, Number(g.id));
    }

    const rows = results.map((r, i) => ({
      org_id: orgId, case_id: ids.get(testKey(r.suite, r.name))!, upload_id: uploadId, repo: meta.repo, repo_id: repoId, sha: meta.sha,
      status: r.status, duration_ms: clampMs(r.durationMs), flaky: flagged[i]!, retries: r.retries, message: r.message, t: now,
    }));
    for (const part of chunks(rows)) await tx`INSERT INTO runner_test_results ${tx(part)}`;

    const summary = {
      uploadId, duplicate: false, tests: results.length,
      failed: results.filter(r => r.status === 'failed').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      flaky: flagged.filter(Boolean).length,
    };
    await tx`UPDATE runner_test_uploads SET tests = ${summary.tests}, failed = ${summary.failed}, skipped = ${summary.skipped},
               flaky = ${summary.flaky} WHERE id = ${uploadId}`;
    return summary;
  }) as IngestSummary;
  if (stuck.size) {
    console.warn(`[runners] tests: another repository's tests at ${meta.repo} (org ${orgId}, repo_id ${repoId}); ${stuck.size} merged by name`);
  }
  return out;
}

/** The job behind a runner reached the database after its upload: link them. */
export async function linkJob(orgId: string, runnerName: string, jobId: number): Promise<void> {
  await sql`UPDATE runner_test_uploads SET job_id = ${jobId} WHERE org_id = ${orgId} AND runner_name = ${runnerName} AND job_id IS NULL`;
}

/** Retention: results and uploads older than `days`, and tests not seen since (quarantined ones stay). */
export async function prune(days: number, now = Date.now()): Promise<{ uploads: number; cases: number }> {
  const before = now - days * 24 * 60 * 60_000;
  const uploads = (await sql`DELETE FROM runner_test_uploads WHERE created_at < ${before}`).count;
  const cases = (await sql`DELETE FROM runner_test_cases WHERE last_seen < ${before} AND quarantined_at IS NULL`).count;
  return { uploads, cases };
}
