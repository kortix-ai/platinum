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
// is cached in memory for a few minutes per (org, job, end kept), and
// concurrent requests for one log share one download. The cache is per process
// and bounded by the memory it holds; a miss costs one GitHub call. Downloads
// are bounded too (withSlot): each holds up to MAX_LOG_BYTES a few times over.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import type { AuthCtx } from '../auth';
import { GitHubError } from '../github/client';
import { jobLogResponse } from './github';
import { RunnerError } from './service';

/** The most of a log returned: its head, or its tail when asked, cut at a line boundary. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const LOG_TTL_MS = 5 * 60_000;
const CACHE_BYTES = 64 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
/** Logs read from GitHub at once by this process, and for one org. Others wait their turn, inside the same deadline. */
const MAX_DOWNLOADS = 8;
const MAX_ORG_DOWNLOADS = 4;

/** Which part of a log an answer holds. */
export type LogKept = 'all' | 'head' | 'tail';

export type JobLog = {
  job_id: number; run_id: number; repo: string; name: string; conclusion: string | null; html_url: string | null;
  completed_at: string | null; bytes: number; truncated: boolean; kept: LogKept; fetched_at: string; text: string;
};

const cache = new Map<string, { at: number; size: number; log: JobLog }>();
let cachedBytes = 0;
const inflight = new Map<string, Promise<JobLog>>();

/** Forget every cached log (tests). */
export function clearJobLogCache(): void { cache.clear(); cachedBytes = 0; }

/** What a string costs in memory: one byte a character when it is all ASCII, two when it is not. */
const heldBytes = (text: string) => (Buffer.byteLength(text) === text.length ? 1 : 2) * text.length;

function remember(key: string, log: JobLog): void {
  const size = heldBytes(log.text);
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

type Body = { text: string; bytes: number; kept: LogKept };

/** Up to `max` bytes of the body; past that, the head cut at its last newline. */
async function readHead(res: Response, max: number): Promise<Body> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0, kept: 'all' };
  const parts: Uint8Array[] = [];
  let n = 0, cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > max) {
      parts.push(value.subarray(0, max - n)); n = max; cut = true;
      await reader.cancel();
      break;
    }
    parts.push(value); n += value.length;
  }
  let text = new TextDecoder().decode(Buffer.concat(parts));
  if (cut) text = text.slice(0, text.lastIndexOf('\n') + 1 || text.length);
  return { text, bytes: n, kept: cut ? 'head' : 'all' };
}

/** The last `max` bytes of the body, read to its end; when that is not all of it, from the first line that starts there. */
export async function readTail(res: Response, max: number): Promise<Body> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0, kept: 'all' };
  // Byte i of the body is at i % size: the last `max`, and the one before them, which says whether they start a line.
  // The ring starts small and grows to `size`: most logs are short.
  const size = max + 1;
  let ring = Buffer.allocUnsafe(Math.min(64 * 1024, size));
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (ring.length < size && n + value.length > ring.length) {
      const grown = Buffer.allocUnsafe(Math.min(size, Math.max(ring.length * 2, n + value.length)));
      ring.copy(grown, 0, 0, n);
      ring = grown;
    }
    const last = value.subarray(Math.max(0, value.length - size));
    const at = (n + value.length - last.length) % size;
    const first = last.subarray(0, size - at);
    ring.set(first, at);
    ring.set(last.subarray(first.length), 0);
    n += value.length;
  }
  if (n <= max) return { text: new TextDecoder().decode(ring.subarray(0, n)), bytes: n, kept: 'all' };
  const kept = Buffer.concat([ring.subarray(n % size), ring.subarray(0, n % size)]);
  let from = kept.indexOf(10) + 1;
  // One line longer than `max`: its end, from the first whole character.
  if (from === 0 || from === kept.length) for (from = 1; (kept[from]! & 0xc0) === 0x80;) from++;
  return { text: new TextDecoder().decode(kept.subarray(from)), bytes: max, kept: 'tail' };
}

// Who is downloading, and who waits, oldest first.
const downloading = new Map<string, number>();
let downloads = 0;
const waiting: Array<{ orgId: string; start: () => void }> = [];

const hasRoom = (orgId: string) => downloads < MAX_DOWNLOADS && (downloading.get(orgId) ?? 0) < MAX_ORG_DOWNLOADS;
function take(orgId: string): void {
  downloads++;
  downloading.set(orgId, (downloading.get(orgId) ?? 0) + 1);
}
function give(orgId: string): void {
  downloads--;
  const left = downloading.get(orgId)! - 1;
  if (left) downloading.set(orgId, left); else downloading.delete(orgId);
  const i = waiting.findIndex((w) => hasRoom(w.orgId));
  if (i >= 0) waiting.splice(i, 1)[0]!.start();
}

/** Run a download when there is room for it. Rejects with log_busy when `signal` ends the wait first. */
async function withSlot<T>(orgId: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  if (hasRoom(orgId)) take(orgId);
  else {
    await new Promise<void>((resolve, reject) => {
      const w = { orgId, start: () => { signal.removeEventListener('abort', late); take(orgId); resolve(); } };
      const late = () => {
        waiting.splice(waiting.indexOf(w), 1);
        reject(new RunnerError(503, 'log_busy', 'too many job logs are being read right now; try again shortly'));
      };
      signal.addEventListener('abort', late, { once: true });
      waiting.push(w);
    });
  }
  try { return await run(); } finally { give(orgId); }
}

type Row = {
  id: string; run_id: string; repo: string; repo_id: string | null; name: string; status: string; conclusion: string | null;
  html_url: string | null; completed_at: string | null; installation_id: string | null;
};

/**
 * One of the org's jobs' log: past MAX_LOG_BYTES its head, or with `tail` its
 * end. Throws RunnerError for every answer that is not a log.
 */
export async function jobLog(auth: AuthCtx, jobId: number, { tail = false } = {}): Promise<JobLog> {
  const key = `${auth.orgId}:${jobId}:${tail ? 'tail' : 'head'}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < LOG_TTL_MS) return hit.log;
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = fetchLog(key, auth.orgId, jobId, tail).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function fetchLog(key: string, orgId: string, jobId: number, tail: boolean): Promise<JobLog> {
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
  let body: Body;
  // One deadline for the wait, the installation token, the redirect, the download and reading it.
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    body = await withSlot(orgId, deadline, async () => {
      // By the repository's id: a repository renamed on GitHub keeps answering there.
      const res = await jobLogResponse(Number(j.installation_id), j.repo, jobId, deadline, j.repo_id == null ? null : Number(j.repo_id));
      return (tail ? readTail : readHead)(res, MAX_LOG_BYTES);
    });
  } catch (e) {
    const name = (e as Error)?.name;
    if (!(e instanceof RunnerError) && (deadline.aborted || name === 'TimeoutError' || name === 'AbortError')) {
      throw new RunnerError(504, 'github_timeout', 'GitHub did not send the log in time');
    }
    if (e instanceof GitHubError) {
      if (e.status === 404) throw new RunnerError(404, 'log_unavailable', 'GitHub has no log for this job: it never ran, or GitHub is still assembling it');
      if (e.status === 410) throw new RunnerError(410, 'log_expired', 'GitHub no longer keeps this job\'s log (past the repository\'s log retention)');
      throw new RunnerError(502, 'github_error', e.message);
    }
    throw e;
  }
  const log: JobLog = {
    job_id: Number(j.id), run_id: Number(j.run_id), repo: j.repo, name: j.name, conclusion: j.conclusion, html_url: j.html_url,
    completed_at: j.completed_at == null ? null : new Date(j.completed_at).toISOString(),
    bytes: body.bytes, truncated: body.kept !== 'all', kept: body.kept, fetched_at: new Date().toISOString(), text: body.text,
  };
  remember(key, log);
  return log;
}
