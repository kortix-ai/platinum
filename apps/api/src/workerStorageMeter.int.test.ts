// Worker object storage is billed for the bytes it holds, at the volume rate.
//
// Before 2026-11-01 it was recorded at $0: the gateway meter priced each PUT
// at pricing.worker_storage_gib_micros (shipped 0), and the host's cell
// gateway writes the same folders without passing the control plane. The
// object store bills Platinum for those bytes every month. Now the bucket is
// listed, each Worker folder's bytes land in worker_storage_usage, and the
// volume meter settles them (resource_kind 'worker_storage').
//
// Run:
//   DATABASE_URL=... bun test src/workerStorageMeter.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __resetPolicyForTest } from './config';
import { measureWorkerStorage, measuresOwnBucket, uploadFolder, type ListClient } from './workerStorageMeter';
import { WORKER_UPLOAD_ABORT_MS, type UploadsClient, type WorkerUpload } from './workerUploads';

const ACTOR = 'workerStorageMeter.int';
let pg: ReturnType<typeof postgres> | null = null;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILL_VOLUMES, K.VOLUME_PRICE] as const;
const ORGS: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await setConfig(K.VOLUME_PRICE, 82, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) {
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM worker_storage_usage WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

/** A bucket held in memory, listed the way S3 lists: prefix, delimiter, pages of `pageSize`. */
function bucket(objects: Record<string, number>, opts: { pageSize?: number; failPrefix?: string } = {}): ListClient & { objects: Record<string, number> } {
  const size = opts.pageSize ?? 2;
  return {
    objects,
    async list({ prefix, delimiter, continuationToken }) {
      if (opts.failPrefix && prefix.startsWith(opts.failPrefix)) throw new Error('503 SlowDown');
      const keys = Object.keys(objects).filter((k) => k.startsWith(prefix)).sort();
      if (delimiter) {
        const prefixes = [...new Set(keys.map((k) => prefix + k.slice(prefix.length).split(delimiter)[0] + delimiter))];
        return { commonPrefixes: prefixes.map((p) => ({ prefix: p })), isTruncated: false };
      }
      const at = Number(continuationToken ?? 0);
      const page = keys.slice(at, at + size);
      const more = at + size < keys.length;
      return { contents: page.map((key) => ({ key, size: objects[key] })), isTruncated: more, nextContinuationToken: more ? String(at + size) : undefined };
    },
  };
}

const usage = async (org: string) => await pg!`SELECT worker, stored_bytes::bigint AS b, objects, gone_at FROM worker_storage_usage WHERE org_id = ${org} ORDER BY worker` as any[];
const open = async (org: string) => await pg!`SELECT resource_id, billable_bytes::bigint AS b FROM volume_billing_intervals
                                               WHERE org_id = ${org} AND resource_kind = 'worker_storage' AND ended_at IS NULL ORDER BY resource_id` as any[];

dbTest('each Worker folder is measured by listing it, and its bytes open a billing interval', async () => {
  const org = await makeOrg(pg!); ORGS.push(org);
  await makeCreditAccount(pg!, org, 1_000_000);
  const s3 = bucket({
    [`orgs/${org}/workers/shop/deploy/main/v1/index.js`]: 1000,
    [`orgs/${org}/workers/shop/deploy/main/v1/manifest.json`]: 24,
    [`orgs/${org}/workers/shop/r2/images/a.png`]: 5_000_000,
    [`orgs/${org}/workers/blog/deploy/current.json`]: 80,
    [`orgs/${org}/volumes/not-a-worker.bin`]: 999_999,                  // outside workers/: not this meter's
    [`orgs/org_unknown_${Date.now()}/workers/x/a`]: 7,                     // an org this database does not know
  });
  const r = await measureWorkerStorage({ client: s3 });
  expect(r.failedOrgs).toEqual([]);
  expect((await usage(org)).map((u) => [u.worker, Number(u.b), u.objects])).toEqual([['blog', 80, 1], ['shop', 5_001_024, 3]]);
  expect((await open(org)).map((i) => [i.resource_id, Number(i.b)])).toEqual([[`${org}/blog`, 80], [`${org}/shop`, 5_001_024]]);

  // Growth re-opens the interval at the new size; a deleted folder stops billing.
  s3.objects[`orgs/${org}/workers/shop/r2/images/b.png`] = 1_000_000;
  for (const k of Object.keys(s3.objects)) if (k.startsWith(`orgs/${org}/workers/blog/`)) delete s3.objects[k];
  await measureWorkerStorage({ client: s3 });
  expect((await open(org)).map((i) => [i.resource_id, Number(i.b)])).toEqual([[`${org}/shop`, 6_001_024]]);
  const blog = (await usage(org)).find((u) => u.worker === 'blog');
  expect(blog.gone_at).not.toBeNull();
}, 60_000);

dbTest('a failed listing keeps the last measurement: nothing is marked gone on a partial view', async () => {
  const org = await makeOrg(pg!); ORGS.push(org);
  const objects = { [`orgs/${org}/workers/api/deploy/current.json`]: 4096 };
  await measureWorkerStorage({ client: bucket(objects) });
  expect((await open(org)).length).toBe(1);
  const r = await measureWorkerStorage({ client: bucket(objects, { failPrefix: `orgs/${org}/workers/` }) });
  expect(r.failedOrgs).toEqual([org]);
  expect((await open(org)).map((i) => Number(i.b))).toEqual([4096]);
  expect((await usage(org))[0].gone_at).toBeNull();
}, 60_000);

/** Unfinished uploads held in memory, listed by prefix the way S3 (not MinIO) lists them. */
function uploadStore(uploads: Array<WorkerUpload & { bytes: number }>, opts: { failList?: boolean } = {}): UploadsClient & { live: typeof uploads } {
  const live = [...uploads];
  return {
    live,
    async list(prefix) {
      if (opts.failList) throw new Error('ListMultipartUploads HTTP 503');
      return { uploads: live.filter((u) => u.key.startsWith(prefix)).map(({ key, uploadId, initiated }) => ({ key, uploadId, initiated })) };
    },
    async partBytes(key, uploadId) { return live.find((u) => u.key === key && u.uploadId === uploadId)?.bytes ?? 0; },
    async abort(key, uploadId) { const i = live.findIndex((u) => u.key === key && u.uploadId === uploadId); if (i >= 0) live.splice(i, 1); },
  };
}

// 2026-11-16 abuse audit: an unfinished multipart upload's parts are stored
// and billed to Platinum, but an object LIST does not show them, so a Worker
// could keep up to 10,000 x 5 GiB per upload unmeasured, for good.
dbTest('unfinished uploads are measured into their Worker folder, and one older than seven days is aborted', async () => {
  const org = await makeOrg(pg!); ORGS.push(org);
  await makeCreditAccount(pg!, org, 1_000_000);
  const now = new Date();
  const s3 = bucket({ [`orgs/${org}/workers/shop/deploy/current.json`]: 100 });
  const up = uploadStore([
    { key: `orgs/${org}/workers/shop/r2/big.bin`, uploadId: 'u-new', initiated: now.getTime() - 3_600_000, bytes: 5_000_000 },
    { key: `orgs/${org}/workers/shop/r2/old.bin`, uploadId: 'u-old', initiated: now.getTime() - WORKER_UPLOAD_ABORT_MS - 60_000, bytes: 9_000_000 },
    // A folder that holds nothing but an upload, in an org with no object at all under orgs/<org>/.
    { key: `orgs/${org}/workers/parts-only/x`, uploadId: 'u-only', initiated: now.getTime(), bytes: 42 },
    { key: `orgs/${org}/volumes/v/chunk`, uploadId: 'u-vol', initiated: 0, bytes: 1 },          // not a Worker folder: untouched
  ]);
  const r = await measureWorkerStorage({ client: s3, uploads: up, now });
  expect(r.uploads).toEqual({ seen: 3, aborted: 1, failed: 0, bytes: 5_000_042 });
  expect(up.live.map((u) => u.uploadId).sort()).toEqual(['u-new', 'u-only', 'u-vol']);
  expect((await usage(org)).map((u) => [u.worker, Number(u.b), u.objects])).toEqual([['parts-only', 42, 0], ['shop', 5_000_100, 1]]);
  expect((await open(org)).map((i) => [i.resource_id, Number(i.b)])).toEqual([[`${org}/parts-only`, 42], [`${org}/shop`, 5_000_100]]);
  expect(r.bytes).toBeGreaterThanOrEqual(5_000_142);
}, 60_000);

dbTest('an org whose only Worker storage is unfinished uploads is measured, and stops billing once they go', async () => {
  const org = await makeOrg(pg!); ORGS.push(org);
  await makeCreditAccount(pg!, org, 1_000_000);
  const up = uploadStore([{ key: `orgs/${org}/workers/w/x`, uploadId: 'u1', initiated: Date.now(), bytes: 1_000 }]);
  await measureWorkerStorage({ client: bucket({}), uploads: up });
  expect((await open(org)).map((i) => [i.resource_id, Number(i.b)])).toEqual([[`${org}/w`, 1_000]]);
  up.live.length = 0;
  await measureWorkerStorage({ client: bucket({}), uploads: up });
  expect(await open(org)).toEqual([]);
  expect((await usage(org))[0].gone_at).not.toBeNull();
}, 60_000);

dbTest('an upload listing that fails leaves the pass to objects alone, as before uploads were counted', async () => {
  const org = await makeOrg(pg!); ORGS.push(org);
  await makeCreditAccount(pg!, org, 1_000_000);
  const r = await measureWorkerStorage({ client: bucket({ [`orgs/${org}/workers/api/a`]: 10 }), uploads: uploadStore([], { failList: true }) });
  expect(r.uploads.listFailed).toBe(true);
  expect(r.failedOrgs).toEqual([]);
  expect((await usage(org)).map((u) => [u.worker, Number(u.b)])).toEqual([['api', 10]]);
}, 60_000);

dbTest('an upload key names its folder only under orgs/<org>/workers/<worker>/', () => {
  expect(uploadFolder('orgs/org_1/workers/shop/r2/a')).toBe('org_1/shop');
  expect(uploadFolder('orgs/org_1/workers/shop')).toBeNull();                 // no folder below it
  expect(uploadFolder('orgs/org_1/workers/Shop/a')).toBeNull();               // not a Worker name
  expect(uploadFolder('orgs/org_1/volumes/shop/a')).toBeNull();
  expect(uploadFolder('xorgs/org_1/workers/shop/a')).toBeNull();
  expect(uploadFolder('orgs/../workers/shop/a')).toBeNull();
});

dbTest('outside the home region the meter runs only on a bucket of its own', () => {
  expect(measuresOwnBucket({}, true)).toBe(true);
  expect(measuresOwnBucket({ PT_S3_BUCKET: 'eu' }, false)).toBe(false);                       // peer unknown: assume shared
  expect(measuresOwnBucket({ PT_S3_BUCKET: 'eu', PT_S3_PEER_BUCKET: 'eu' }, false)).toBe(false);
  expect(measuresOwnBucket({ PT_S3_BUCKET: 'us', PT_S3_PEER_BUCKET: 'eu' }, false)).toBe(true);
});
