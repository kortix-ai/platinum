// Runners: one job's log, read from GitHub when asked. api/runners.ts is the
// HTTP shell (GET /v1/runners/jobs/:id/logs).
//
// Nothing is stored. GitHub keeps every completed job's log for the
// repository's retention (90 days by default), so fetching it on demand with
// the repository's installation token answers the question a run drawer asks
// ("why did this job fail?") with no table, no ingestion queue and no
// retention sweep. Storing would only pay for itself with search across logs
// or logs kept past GitHub's retention, neither of which this does.
//
// A finished job's log never changes (a re-run is a new job id), so an answer
// is cached in memory for a few minutes per (org, job), and concurrent
// requests for one log share one download. The cache is per process and
// bounded by bytes; a miss costs one GitHub call.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import type { AuthCtx } from '../auth';
import { GitHubError } from '../github/client';
import { jobLogResponse } from './github';
import { RunnerError } from './service';

/** The most of a log returned: the head, cut at a line boundary. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const LOG_TTL_MS = 5 * 60_000;
const CACHE_BYTES = 64 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export type JobLog = {
  job_id: number; run_id: number; repo: string; name: string; conclusion: string | null; html_url: string | null;
  completed_at: string | null; bytes: number; truncated: boolean; fetched_at: string; text: string;
};

const cache = new Map<string, { at: number; size: number; log: JobLog }>();
let cachedBytes = 0;
const inflight = new Map<string, Promise<JobLog>>();

/** Forget every cached log (tests). */
export function clearJobLogCache(): void { cache.clear(); cachedBytes = 0; }

function remember(key: string, log: JobLog): void {
  const size = log.text.length;
  if (size > CACHE_BYTES) return;
  const old = cache.get(key);
  if (old) { cache.delete(key); cachedBytes -= old.size; }
  // Oldest first (Map keeps insertion order) until it fits.
  for (const [k, v] of cache) {
    if (cachedBytes + size <= CACHE_BYTES) break;
    cache.delete(k); cachedBytes -= v.size;
  }
  cache.set(key, { at: Date.now(), size, log });
  cachedBytes += size;
}

/** Up to `max` bytes of the body; past that, the head cut at its last newline. */
async function readCapped(res: Response, max: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0, truncated: false };
  const parts: Uint8Array[] = [];
  let n = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > max) {
      parts.push(value.subarray(0, max - n)); n = max; truncated = true;
      await reader.cancel();
      break;
    }
    parts.push(value); n += value.length;
  }
  let text = new TextDecoder().decode(Buffer.concat(parts));
  if (truncated) text = text.slice(0, text.lastIndexOf('\n') + 1 || text.length);
  return { text, bytes: n, truncated };
}

type Row = {
  id: string; run_id: string; repo: string; repo_id: string | null; name: string; status: string; conclusion: string | null;
  html_url: string | null; completed_at: string | null; installation_id: string | null;
};

/** One of the org's jobs' log. Throws RunnerError for every answer that is not a log. */
export async function jobLog(auth: AuthCtx, jobId: number): Promise<JobLog> {
  const key = `${auth.orgId}:${jobId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < LOG_TTL_MS) return hit.log;
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = fetchLog(auth.orgId, jobId).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function fetchLog(orgId: string, jobId: number): Promise<JobLog> {
  // The job's repository row carries the installation; both keyed by org, so another org's job is not found.
  const [j] = (await db.execute(sql`
    SELECT j.id, j.run_id, j.repo, COALESCE(j.repo_id, r.repo_id) AS repo_id, j.name, j.status, j.conclusion, j.html_url,
           j.completed_at, r.installation_id
    FROM runner_jobs j LEFT JOIN LATERAL (
      -- The job's repository by GitHub's id; by name only where either side has none.
      SELECT r.repo_id, r.installation_id FROM runner_repos r
      WHERE r.org_id = j.org_id AND (r.repo_id = j.repo_id OR (r.full_name = j.repo AND (r.repo_id IS NULL OR j.repo_id IS NULL)))
      ORDER BY r.repo_id = j.repo_id IS TRUE DESC LIMIT 1) r ON TRUE
    WHERE j.org_id = ${orgId} AND j.id = ${jobId}`)) as unknown as Row[];
  if (!j) throw new RunnerError(404, 'not_found', 'job not found');
  if (j.status !== 'completed') {
    throw new RunnerError(409, 'log_not_ready', 'GitHub publishes a job\'s log once the job finishes');
  }
  if (j.installation_id == null) {
    throw new RunnerError(409, 'repo_not_linked', `${j.repo} is no longer granted to a linked GitHub installation, so its logs cannot be read`);
  }
  let body: Awaited<ReturnType<typeof readCapped>>;
  try {
    // One deadline for the redirect, the download and reading it.
    // By the repository's id: a repository renamed on GitHub keeps answering there.
    const res = await jobLogResponse(Number(j.installation_id), j.repo, jobId, AbortSignal.timeout(FETCH_TIMEOUT_MS), j.repo_id == null ? null : Number(j.repo_id));
    body = await readCapped(res, MAX_LOG_BYTES);
  } catch (e) {
    if (e instanceof GitHubError) {
      if (e.status === 404) throw new RunnerError(404, 'log_unavailable', 'GitHub has no log for this job: it never ran, or GitHub is still assembling it');
      if (e.status === 410) throw new RunnerError(410, 'log_expired', 'GitHub no longer keeps this job\'s log (past the repository\'s log retention)');
      throw new RunnerError(502, 'github_error', e.message);
    }
    const name = (e as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new RunnerError(504, 'github_timeout', 'GitHub did not send the log in time');
    throw e;
  }
  const log: JobLog = {
    job_id: Number(j.id), run_id: Number(j.run_id), repo: j.repo, name: j.name, conclusion: j.conclusion, html_url: j.html_url,
    completed_at: j.completed_at == null ? null : new Date(j.completed_at).toISOString(),
    bytes: body.bytes, truncated: body.truncated, fetched_at: new Date().toISOString(), text: body.text,
  };
  remember(`${orgId}:${jobId}`, log);
  return log;
}
