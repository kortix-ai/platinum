// Runs GitHub did not tell us about. The App's workflow_run deliveries record
// a run (webhooks.ts); when they are missing (the App not subscribed to the
// event yet, a delivery lost), the run is read from GitHub instead:
//
//   ensureRun         one lookup on the first workflow_job of a run never
//                     seen, as the installation; a run GitHub would not
//                     describe is not asked about again for TRIED_TTL_MS
//   refreshStaleRuns  a run still open on record whose runner jobs have all
//                     finished for a minute: its "completed" never came, so it
//                     is read again (region leader, service loops)

import { and, eq } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { installationGh, repoPath, type GhFn } from './github';
import { recordRun, type GhRun, type RepoRef } from './jobs';
import { runnerRuns } from './schema';

export const TRIED_TTL_MS = 10 * 60_000;
const TRIED_MAX = 10_000;
// `${org}|${run}` -> when it was last asked about.
const tried = new Map<string, number>();
/** Tests: forget what was asked. */
export const resetRunBackfill = () => tried.clear();

/** The run is recorded after this, if GitHub describes it. True when it was recorded now. */
export async function ensureRun(read: (runId: number) => Promise<GhRun>, repo: RepoRef, runId: number, now = Date.now()): Promise<boolean> {
  const key = `${repo.orgId}|${runId}`;
  const last = tried.get(key);
  if (last != null && now - last < TRIED_TTL_MS) return false;
  try {
    const [hit] = await db.select({ id: runnerRuns.id }).from(runnerRuns)
      .where(and(eq(runnerRuns.orgId, repo.orgId), eq(runnerRuns.id, runId))).limit(1);
    if (hit) return false;
    tried.delete(key);
    tried.set(key, now);
    if (tried.size > TRIED_MAX) tried.delete(tried.keys().next().value!);
    const run = await read(runId);
    return await db.transaction((tx) => recordRun(tx, repo, run));
  } catch {
    return false;
  }
}

/**
 * Runs still open on record whose runner jobs have all finished for a
 * minute. Read each again, at most `max` per call, each at most once a minute
 * (a read bumps updated_at). Returns how many were recorded.
 */
export async function refreshStaleRuns(now = Date.now(), max = 20, ghFor: (installationId: number) => GhFn = installationGh): Promise<number> {
  // The run's repository row by GitHub's id (by name only where one side has none).
  const stale = await sql<Array<{ org_id: string; id: string; repo: string; repo_id: string | null; installation_id: string | null }>>`
    SELECT r.org_id, r.id, r.repo, COALESCE(r.repo_id, rr.repo_id) AS repo_id, rr.installation_id FROM runner_runs r
    LEFT JOIN LATERAL (
      SELECT rr.repo_id, rr.installation_id FROM runner_repos rr
      WHERE rr.org_id = r.org_id AND (rr.repo_id = r.repo_id OR (rr.full_name = r.repo AND (rr.repo_id IS NULL OR r.repo_id IS NULL)))
      ORDER BY rr.repo_id = r.repo_id IS TRUE DESC LIMIT 1) rr ON TRUE
    WHERE r.status <> 'completed'
      AND r.created_at > ${new Date(now - 24 * 3_600_000).toISOString()}::timestamptz AND r.updated_at < ${new Date(now - 60_000).toISOString()}::timestamptz
      AND EXISTS (SELECT 1 FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id
                        AND (j.status <> 'completed' OR j.completed_at > ${new Date(now - 60_000).toISOString()}::timestamptz))
    ORDER BY r.created_at LIMIT ${max}`;
  let n = 0;
  for (const s of stale) {
    const touch = () => sql`UPDATE runner_runs SET updated_at = ${new Date(now).toISOString()}::timestamptz WHERE org_id = ${s.org_id} AND id = ${s.id}`;
    if (!s.installation_id) { await touch(); continue; }
    try {
      const repoId = s.repo_id == null ? null : Number(s.repo_id);
      const run = await ghFor(Number(s.installation_id))<GhRun>('GET', `${repoPath(s.repo, repoId)}/actions/runs/${s.id}`);
      if (await db.transaction((tx) => recordRun(tx, { orgId: s.org_id, fullName: s.repo, repoId }, run, new Date(now)))) n++;
      else await touch();
    } catch {
      await touch();
    }
  }
  return n;
}
