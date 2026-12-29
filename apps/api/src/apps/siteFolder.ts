// Where a build puts the site it made of a repository.
//
// The host that builds such a site keeps one folder of the finished image and packs it as an
// uploaded site is packed (host-agent build_folder.go). It then asks where to put it. The answer
// is a right to write one object, of the size it named, for a quarter of an hour. The host names no
// key: that is the release's own, so a second try writes the same one.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { refused } from '../buildToken';
import { db } from '../db/client';
import { clientS3Cfg, presignObjectUrl, s3Cfg } from '../s3';
import { bucketKey } from './siteStore';
import { MAX_STATIC_BUNDLE_BYTES, builtKey } from './siteUpload';

/** As long as the address of an uploaded site is good. */
const PUT_S = 900;
const NOT_NOW = { status: 404, body: { error: 'no such build', code: 'not_found' } } as const;
const AskZ = z.object({ commandId: z.string().min(1).max(64), size: z.number().int().min(1).max(MAX_STATIC_BUNDLE_BYTES) }).strict();

/**
 * The address for the site of the build that `hostId` runs, once for each run of the command. Only while its release is
 * being built: one that was cancelled, has failed or was replaced gets none, nor does one of a deleted app.
 *
 * A 409 is final. After any other refusal the host asks again for a few minutes (host-agent build_ask.go): so does one
 * whose release does not say yet which build is its own.
 */
export async function siteFolderUpload(hostId: string, asked: unknown): Promise<{ status: number; body: Record<string, string> }> {
  const ask = AskZ.safeParse(asked), cfg = s3Cfg();
  if (!ask.success) return NOT_NOW;
  if (!cfg) return { status: 503, body: { error: 'static sites need object storage (PT_S3_* not configured)', code: 'unavailable' } };
  const its = sql`c.id = ${ask.data.commandId} AND c.host_id = ${hostId} AND c.op = 'template.build_from_git' AND jsonb_typeof(c.payload->'staticDir') = 'string'`;
  const key = await db.transaction(async (tx) => {
    // Both rows are locked, the release first, as the worker does: two that ask at once are not both answered, and a cancel
    // comes before the answer or after it. A retry has another picked_at.
    const [run] = await tx.execute(sql`
      SELECT d.id, d.org_id AS org FROM host_commands c
        JOIN app_deployments d ON d.app_id = c.payload->>'appId' AND d.template_id = c.payload->>'templateId'
        JOIN apps a ON a.id = d.app_id
       WHERE ${its} AND c.status = 'in_progress' AND c.finished_at IS NULL AND c.picked_at IS NOT NULL
         AND c.payload->>'folderGiven' IS DISTINCT FROM extract(epoch FROM c.picked_at)::text
         AND d.status = 'building' AND d.source->>'kind' = 'git' AND d.source ? 'static_dir' AND a.deleted_at IS NULL
       FOR UPDATE OF d, c`) as unknown as { id: string; org: string }[];
    if (!run) return null;
    await tx.execute(sql`UPDATE host_commands c SET payload = c.payload || jsonb_build_object('folderGiven', extract(epoch FROM c.picked_at)::text) WHERE ${its}`);
    return builtKey({ orgId: run.org, id: run.id });
  });
  if (key) return { status: 200, body: { url: await presignObjectUrl(clientS3Cfg(cfg), await bucketKey(cfg, key), { method: 'PUT', expiresIn: PUT_S, contentLength: ask.data.size }) } };
  // Its release may not have written down yet that this is its build.
  const [known] = await db.execute(sql`
    SELECT c.finished_at IS NULL AND c.status = 'in_progress' AND c.payload->>'folderGiven' IS NULL
       AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = c.payload->>'appId' AND d.template_id = c.payload->>'templateId')
       AND EXISTS (SELECT 1 FROM apps a WHERE a.id = c.payload->>'appId' AND a.deleted_at IS NULL) AS early
      FROM host_commands c WHERE ${its}`) as unknown as { early: boolean }[];
  return known && !known.early ? refused('the address for this site was given already, or the build or its release has ended', 'not_given') : NOT_NOW;
}
