// WORKER STORAGE METER: the bytes each Worker's object-storage folder holds,
// billed as stored GiB-hours at the volume rate.
//
// A Worker's folder (orgs/<org>/workers/<worker>/ at the bucket root,
// api/workers.ts) holds its deploy bundles and everything its cells keep in
// object storage: celld's R2 buckets, fleet/ and nodes/ state. The object
// store bills Platinum for those bytes every month. Before 2026-11-01 nothing
// billed them: the gateway meter (api/workerStorage.ts) records the bytes a
// PUT writes at pricing.worker_storage_gib_micros, whose shipped default is 0,
// and the host's cell gateway (cell_s3_forward.go) writes to the same folders
// without passing the control plane at all. Only a LIST sees every byte.
//
// So this lists the bucket, sums each folder, and writes worker_storage_usage.
// A trigger on that table (migration 0165) opens and closes the folder's
// volume_billing_intervals interval (resource_kind 'worker_storage'), and the
// volume meter settles it at billing.volume_gib_hour_micros, like a volume:
// receipts, the settlement outbox, spend limits and GET /v1/billing/events.
//
// Unfinished multipart uploads are not objects, so the LIST misses their
// parts (workerUploads.ts): each pass also lists the uploads under orgs/,
// counts the parts of every upload in a Worker folder into that folder, and
// aborts any older than WORKER_UPLOAD_ABORT_MS. An upload listing that fails
// leaves the pass to objects alone, as every pass was before.
//
// Fail closed both ways. An org whose listing fails keeps its last
// measurement (no folder is marked gone on a partial view), and a folder of an
// org this database does not know is not billed (the interval's org foreign
// key would refuse it, and there is nobody to bill).
//
// One bucket, one meter. Each region's leader measures its own PT_S3_BUCKET.
// Outside the home region it does so only when that bucket is not the home
// region's (PT_S3_PEER_BUCKET), so a single-bucket multi-region deployment
// never bills a folder twice.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { s3Cfg, makeClient } from './s3';
import { isHomeRegion } from './cpRegion';
import { workerUploadsClient, sweepUploads, WORKER_UPLOAD_ABORT_MS, type UploadsClient } from './workerUploads';

const ORG = /^[A-Za-z0-9_-]{1,128}$/;
const WORKER = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Folders written per statement. */
const WRITE_PAGE = 500;

/** The part of Bun's S3Client this needs; tests pass a fake. */
export type ListClient = {
  list(opts: { prefix: string; delimiter?: string; maxKeys?: number; continuationToken?: string }): Promise<{
    contents?: Array<{ key: string; size?: number }>;
    commonPrefixes?: Array<{ prefix: string }>;
    isTruncated?: boolean;
    nextContinuationToken?: string;
  }>;
};

export type WorkerStorageMeasure = {
  orgs: number; folders: number; bytes: number; failedOrgs: string[]; gone: number; skipped?: string;
  /** Unfinished uploads in Worker folders: seen, aborted for age, failed (left for the next pass), and their part bytes (in `bytes`). */
  uploads: { seen: number; aborted: number; failed: number; bytes: number; listFailed?: boolean };
};
/** orgs/<org>/workers/<worker>/... -> "<org>/<worker>", else null. */
const UPLOAD_FOLDER = /^orgs\/([A-Za-z0-9_-]{1,128})\/workers\/([a-z0-9][a-z0-9-]{0,62})\//;
export function uploadFolder(key: string): string | null {
  const m = UPLOAD_FOLDER.exec(key);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** True when this control plane owns the measurement of its bucket. */
export function measuresOwnBucket(env: Record<string, string | undefined> = process.env, home = isHomeRegion()): boolean {
  if (home) return true;
  const own = (env.PT_S3_BUCKET ?? '').trim();
  const peer = (env.PT_S3_PEER_BUCKET ?? '').trim();
  return !!own && !!peer && own !== peer;
}

async function* pages(client: ListClient, prefix: string, delimiter?: string) {
  let token: string | undefined;
  do {
    const page = await client.list({ prefix, delimiter, maxKeys: 1000, continuationToken: token });
    yield page;
    token = page.isTruncated ? page.nextContinuationToken : undefined;
    if (page.isTruncated && !token) throw new Error(`listing ${prefix} is truncated without a continuation token`);
  } while (token);
}

/** Measure every Worker folder in the bucket and record it. Never throws for one org. */
/**
 * opts.uploads: the multipart client; a test that passes `client` alone
 * measures objects only (null skips uploads), and without `client` it is
 * built from the same bucket.
 */
export async function measureWorkerStorage(opts: { client?: ListClient; uploads?: UploadsClient | null; now?: Date } = {}): Promise<WorkerStorageMeasure> {
  const out: WorkerStorageMeasure = { orgs: 0, folders: 0, bytes: 0, failedOrgs: [], gone: 0, uploads: { seen: 0, aborted: 0, failed: 0, bytes: 0 } };
  let client = opts.client;
  let uploads = opts.uploads ?? null;
  if (!client) {
    if (!measuresOwnBucket()) return { ...out, skipped: 'this region shares the home region bucket' };
    const cfg = s3Cfg();
    if (!cfg) return { ...out, skipped: 'object storage not configured' };
    client = makeClient(cfg) as ListClient;
    if (opts.uploads === undefined) uploads = workerUploadsClient(cfg);
  }
  const nowDate = opts.now ?? new Date();
  const now = nowDate.toISOString();
  // Unfinished uploads first: their folders are measured with the objects,
  // and an org that holds nothing but uploads is still visited.
  const uploadBytes = new Map<string, number>();
  if (uploads) {
    try {
      const sw = await sweepUploads(uploads, 'orgs/', nowDate.getTime() - WORKER_UPLOAD_ABORT_MS, uploadFolder);
      out.uploads = { seen: sw.uploads, aborted: sw.aborted, failed: sw.failed, bytes: [...sw.bytes.values()].reduce((a, b) => a + b, 0) };
      for (const [id, b] of sw.bytes) uploadBytes.set(id, b);
    } catch (e: any) {
      out.uploads.listFailed = true;
      console.warn(`[worker-storage-meter] listing unfinished uploads failed, this pass measures objects only: ${e?.message ?? e}`);
    }
  }
  // Every org with anything at the bucket root. A failure here measures
  // nothing and marks nothing gone.
  const orgs: string[] = [];
  for await (const page of pages(client, 'orgs/', '/')) {
    for (const p of page.commonPrefixes ?? []) {
      const org = p.prefix.slice('orgs/'.length).replace(/\/$/, '');
      if (ORG.test(org)) orgs.push(org);
    }
  }
  for (const id of uploadBytes.keys()) {
    const org = id.slice(0, id.indexOf('/'));
    if (!orgs.includes(org)) orgs.push(org);
  }
  const measured = new Set<string>();
  for (const org of orgs) {
    const root = `orgs/${org}/workers/`;
    const folders = new Map<string, { bytes: number; objects: number }>();
    try {
      for await (const page of pages(client, root)) {
        for (const o of page.contents ?? []) {
          const worker = o.key.slice(root.length).split('/')[0] ?? '';
          if (!WORKER.test(worker)) continue;
          const f = folders.get(worker) ?? { bytes: 0, objects: 0 };
          f.bytes += Math.max(0, Math.trunc(Number(o.size ?? 0)) || 0);
          f.objects += 1;
          folders.set(worker, f);
        }
      }
    } catch (e: any) {
      console.warn(`[worker-storage-meter] listing ${root} failed, its last measurement stands: ${e?.message ?? e}`);
      out.failedOrgs.push(org);
      continue;
    }
    for (const [id, b] of uploadBytes) {
      if (!id.startsWith(`${org}/`)) continue;
      const worker = id.slice(org.length + 1);
      const f = folders.get(worker) ?? { bytes: 0, objects: 0 };
      f.bytes += b;
      folders.set(worker, f);
    }
    measured.add(org);
    out.orgs++;
    const rows = [...folders].map(([worker, f]) => ({ id: `${org}/${worker}`, org_id: org, worker, bytes: f.bytes, objects: f.objects }));
    for (let i = 0; i < rows.length; i += WRITE_PAGE) {
      const part = rows.slice(i, i + WRITE_PAGE);
      // Only orgs this database knows: the interval references the org.
      await db.execute(sql`
        INSERT INTO worker_storage_usage (id, org_id, worker, stored_bytes, objects, measured_at, gone_at)
        SELECT x.id, x.org_id, x.worker, x.bytes, x.objects, ${now}::timestamptz, NULL
          FROM jsonb_to_recordset(${JSON.stringify(part)}::jsonb) AS x(id text, org_id text, worker text, bytes bigint, objects int)
         WHERE EXISTS (SELECT 1 FROM bauth_organization o WHERE o.id = x.org_id)
        ON CONFLICT (id) DO UPDATE SET stored_bytes = excluded.stored_bytes, objects = excluded.objects,
          measured_at = excluded.measured_at, gone_at = NULL`);
    }
    out.folders += rows.length;
    out.bytes += rows.reduce((a, r) => a + r.bytes, 0);
    // A folder of this org that the listing no longer shows is gone: its
    // interval closes, so it stops billing from now.
    const ids = rows.map((r) => r.id);
    const gone = await db.execute(sql`
      UPDATE worker_storage_usage SET gone_at = ${now}::timestamptz, stored_bytes = 0, objects = 0
       WHERE org_id = ${org} AND gone_at IS NULL AND NOT (id = ANY(${`{${ids.map((id) => `"${id}"`).join(',')}}`}::text[]))
      RETURNING id`) as unknown as unknown[];
    out.gone += gone.length;
  }
  // An org whose prefix is gone from the bucket entirely: every folder is gone.
  const goneOrgs = await db.execute(sql`
    UPDATE worker_storage_usage SET gone_at = ${now}::timestamptz, stored_bytes = 0, objects = 0
     WHERE gone_at IS NULL AND NOT (org_id = ANY(${`{${orgs.map((o) => `"${o}"`).join(',')}}`}::text[]))
    RETURNING id`) as unknown as unknown[];
  out.gone += goneOrgs.length;
  return out;
}

/** How often the billing loop measures. Each measurement bills from its own time on. */
export const WORKER_STORAGE_MEASURE_MS = 6 * 3_600_000;
