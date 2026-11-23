// Upload tokens: how a runner VM proves which org, repository and job a test
// report belongs to. One per VM, minted when its runner is spawned (the
// controller calls mintUploadToken and writes the token and the upload URL
// into the VM, runners/tests/vm/), hashed at rest, bound to org + runner (so
// one job), expiring after the longest job and TOKEN_GRACE_MS after the job
// completes (webhooks.ts, through jobCompleted in service.ts).

import { createHash, randomBytes } from 'node:crypto';
import { sql } from '../../db/client';
import { cfgNumber, K } from '../../config';

export const TOKEN_PREFIX = 'ptt_';
/** After the job completes: long enough for the post-job hook's upload. */
export const TOKEN_GRACE_MS = 15 * 60_000;
/** The longest job (runners.max_job_minutes) and an hour for boot and the post-job hook. */
export const tokenTtlMs = () => (cfgNumber(K.RUNNERS_MAX_JOB_MINUTES) || 360) * 60_000 + 60 * 60_000;

export type UploadGrant = { orgId: string; repo: string; sandboxId: string; runnerName: string };

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

/** A new token for one runner VM. Only its hash is stored. */
export async function mintUploadToken(g: UploadGrant, now = Date.now()): Promise<string> {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  await sql`INSERT INTO runner_test_tokens (token_hash, org_id, repo, sandbox_id, runner_name, created_at, expires_at)
            VALUES (${hash(token)}, ${g.orgId}, ${g.repo}, ${g.sandboxId}, ${g.runnerName}, ${now}, ${now + tokenTtlMs()})`;
  return token;
}

/** The grant behind a live token, or null (unknown, malformed or expired). Counts the use. */
export async function verifyUploadToken(token: string | null | undefined, now = Date.now()): Promise<UploadGrant | null> {
  if (!token?.startsWith(TOKEN_PREFIX) || token.length > 100) return null;
  const [r] = await sql<Array<{ org_id: string; repo: string; sandbox_id: string; runner_name: string }>>`
    UPDATE runner_test_tokens SET uploads = uploads + 1
    WHERE token_hash = ${hash(token)} AND expires_at > ${now}
    RETURNING org_id, repo, sandbox_id, runner_name`;
  return r ? { orgId: r.org_id, repo: r.repo, sandboxId: r.sandbox_id, runnerName: r.runner_name } : null;
}

/** The runner's job is done: its token lives only `graceMs` more. */
export async function expireTokensFor(orgId: string, runnerName: string, graceMs = TOKEN_GRACE_MS, now = Date.now()): Promise<void> {
  await sql`UPDATE runner_test_tokens SET expires_at = LEAST(expires_at, ${now + graceMs})
            WHERE org_id = ${orgId} AND runner_name = ${runnerName}`;
}

export async function pruneTokens(now = Date.now()): Promise<number> {
  return (await sql`DELETE FROM runner_test_tokens WHERE expires_at < ${now}`).count;
}
