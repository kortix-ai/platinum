// POST /v1/runners/tests/upload: one report file from a runner VM. PUBLIC,
// mounted in server.ts before the /v1/* auth middleware, like the runner
// webhook: the VM's upload token (token.ts) is the credential, never a
// session or an API key.
//
//   Authorization: Bearer <PT_TESTS_TOKEN>
//   Content-Encoding: gzip                          optional
//   ?name=<path>&format=junit|gojson|tap|auto&run_id=&run_attempt=&job=&workflow=&sha=&branch=&repo=&repo_id=
//   body: the file
//
// The token decides the org, the repository and the runner; the job, its
// commit and branch come from Platinum's own runner_jobs row when the job is
// on record, and only otherwise from the query (the uploader's GITHUB_*
// variables). A repo in the query that is not the token's is refused, so a
// token cannot write into another repository's history. GitHub's repository
// id decides when both sides have one: a VM spawned before Platinum learned
// of a rename sends the new name with the same id, and is accepted (stored
// under the token's repository, which the rename then moves); a different id
// is refused whatever the names. Without an id on either side (an older
// uploader, a repository whose id is not recorded) the names must match.

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { Context } from 'hono';
import { sql } from '../../db/client';
import { runnersOn } from '../../config';
import { isOrgTombstoned } from '../../orgTombstone';
import { getOrgSuspension } from '../../orgSuspension';
import { readBoundedBody } from '../../api/stripeWebhook';
import { clientIp, rateCheck, rateIpKey, rateRefund } from '../../rateLimit';
import { ingest } from './ingest';
import { detectFormat, FORMATS, parseReport, ParseError, type Format } from './parse';
import { testSettings, testsConfig } from './settings';
import { UPLOADS_PER_TOKEN_MAX, verifyUploadToken, type UploadGrant } from './token';

const str = (v: string | null | undefined, max = 200) => (v ? v.slice(0, max) : null);
const int = (v: string | null | undefined) => (v && /^\d{1,15}$/.test(v) ? Number(v) : null);

/**
 * Refused tokens per client address (unknown, expired or capped): the route
 * is public, and each attempt is a database statement. Charged before the
 * token is checked and given back when it is accepted, so the runner VMs
 * behind one host's address never use it up with their own uploads.
 */
export const REFUSED_PER_S = 1;
export const REFUSED_BURST = 30;

export async function testsUploadHandler(c: Context): Promise<Response> {
  const fail = (status: number, error: string, code: string) => c.json({ error, code }, status as any);
  if (!runnersOn()) return fail(404, 'no such route', 'not_found');
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  const ipKey = `tests-upload:ip:${rateIpKey(clientIp(c.req.raw.headers)) || 'noip'}`;
  const limit = rateCheck(ipKey, REFUSED_PER_S, REFUSED_BURST);
  if (!limit.ok) {
    c.header('retry-after', String(limit.retryAfterS));
    return fail(429, 'too many refused upload tokens from this address', 'rate_limited');
  }
  const grant = await verifyUploadToken(bearer);
  if (grant === 'capped') return fail(429, `this runner's upload token has made its ${UPLOADS_PER_TOKEN_MAX} uploads`, 'upload_limit');
  if (!grant) return fail(401, 'invalid or expired upload token', 'unauthorized');
  rateRefund(ipKey, REFUSED_BURST);
  if (await isOrgTombstoned(grant.orgId)) return fail(401, 'organization has been deleted', 'organization_deleted');
  if (await getOrgSuspension(grant.orgId)) return fail(403, 'this organization is suspended', 'organization_suspended');
  // The org comes from the verified token, never from the request.
  if (!(await testSettings(grant.orgId)).collect) return fail(403, 'test report collection is off for this org', 'collection_off');

  const q = new URL(c.req.url).searchParams;
  if (!await sameRepo(grant, q.get('repo'), int(q.get('repo_id')))) return fail(403, `token is for ${grant.repo}`, 'wrong_repository');
  const { maxUploadBytes } = testsConfig();
  const read = await readBoundedBody(c, maxUploadBytes);
  if (!read.ok) return read.tooLarge ? fail(413, `report over ${maxUploadBytes} bytes`, 'payload_too_large') : fail(400, 'could not read the body', 'bad_request');
  let raw = Buffer.from(read.payload);
  if (/gzip/i.test(c.req.header('content-encoding') ?? '')) {
    try {
      raw = gunzipSync(raw, { maxOutputLength: maxUploadBytes });
    } catch (e) {
      return /RangeError|ERR_BUFFER_TOO_LARGE|maxOutputLength/i.test(String((e as { code?: string }).code ?? e))
        ? fail(413, `report over ${maxUploadBytes} bytes uncompressed`, 'payload_too_large') : fail(400, 'bad gzip body', 'bad_request');
    }
  }
  if (!raw.length) return fail(400, 'empty report', 'bad_request');
  const body = raw.toString('utf8');
  const filename = str(q.get('name'), 500);
  const asked = q.get('format') ?? 'auto';
  if (asked !== 'auto' && !FORMATS.includes(asked as Format)) return fail(400, `format: one of auto, ${FORMATS.join(', ')}`, 'bad_request');
  const format = asked === 'auto' ? detectFormat(body, filename ?? '') : (asked as Format);
  if (!format) return fail(415, 'not a JUnit XML, go test -json or TAP report', 'unsupported_format');

  let results;
  try {
    results = parseReport(body, format, filename ?? '');
  } catch (e) {
    if (e instanceof ParseError) return fail(422, `${format}: ${e.message}`, 'unparseable');
    throw e;
  }

  const [job] = await sql<Array<{ id: string; run_id: string; name: string; workflow: string | null; head_branch: string | null; head_sha: string | null }>>`
    SELECT id, run_id, name, workflow, head_branch, head_sha FROM runner_jobs
    WHERE org_id = ${grant.orgId} AND runner_name = ${grant.runnerName} ORDER BY created_at DESC LIMIT 1`;
  const sha = job?.head_sha ?? (/^[0-9a-f]{7,64}$/i.test(q.get('sha') ?? '') ? q.get('sha')!.toLowerCase() : null);
  const attempt = int(q.get('run_attempt'));
  const rid = await grantRepoId(grant);
  try {
    const s = await ingest(grant.orgId, {
      repo: grant.repo, repoId: rid, sha,
      branch: job?.head_branch ?? str(q.get('branch')),
      workflow: job?.workflow ?? str(q.get('workflow')),
      jobName: job?.name ?? str(q.get('job')),
      jobId: job ? Number(job.id) : null,
      runId: job ? Number(job.run_id) : int(q.get('run_id')),
      runAttempt: attempt && attempt < 1000 ? attempt : 1,
      runnerName: grant.runnerName, filename, format,
      sha256: createHash('sha256').update(raw).digest('hex'), bytes: raw.length,
    }, results);
    return c.json({ ok: true, format, ...s });
  } catch (e) {
    if (/at most/.test(String(e))) return fail(413, String((e as Error).message), 'payload_too_large');
    throw e;
  }
}

/** Whether the uploader's GITHUB_REPOSITORY / GITHUB_REPOSITORY_ID name the token's repository. */
async function sameRepo(grant: UploadGrant, name: string | null, id: number | null): Promise<boolean> {
  if (id !== null) {
    const known = await grantRepoId(grant);
    if (known !== null) return known === id;
  }
  return !name || name === grant.repo;
}

/** GitHub's id of the token's repository: the org's runner_repos row of that name, when it has one. */
async function grantRepoId(grant: UploadGrant): Promise<number | null> {
  const [r] = await sql<Array<{ repo_id: string | null }>>`
    SELECT repo_id FROM runner_repos WHERE org_id = ${grant.orgId} AND full_name = ${grant.repo}`;
  return r?.repo_id == null ? null : Number(r.repo_id);
}
