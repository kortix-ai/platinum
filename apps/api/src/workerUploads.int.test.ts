// The multipart client against a real S3 (MinIO): PT_INT_S3_* names it, as
// in workers.int.test.ts. MinIO lists unfinished uploads for an exact key
// only (a folder prefix answers none), so these use exact keys; Scaleway's
// prefix listing, which the meter and Worker DELETE rely on, was run against
// the Development bucket (PR notes) and is pinned by workerUploads.test.ts.
import { test, expect } from 'bun:test';
import { AwsClient } from 'aws4fetch';
import { workerUploadsClient, sweepUploads } from './workerUploads';

const S3 = process.env.PT_INT_S3_ENDPOINT ?? '';
const s3Test = S3 ? test : ((name: string, _fn: any) => test.skip(`SKIP: PT_INT_S3_ENDPOINT not set — ${name}`, () => {}));
const cfg = {
  bucket: process.env.PT_INT_S3_BUCKET ?? 'pt-int', endpoint: S3,
  access: process.env.PT_INT_S3_ACCESS_KEY ?? '', secret: process.env.PT_INT_S3_SECRET_KEY ?? '',
  region: process.env.PT_INT_S3_REGION ?? 'us-east-1', prefix: '',
};
const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');

async function startUpload(key: string, parts: number[]): Promise<string> {
  const aws = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3' });
  const base = `${cfg.endpoint.replace(/\/+$/, '')}/${cfg.bucket}`;
  await aws.fetch(base, { method: 'PUT' }).catch(() => {});   // the bucket, if this is the first test to need it
  const r = await aws.fetch(`${base}/${enc(key)}?uploads`, { method: 'POST' });
  const body = await r.text();
  expect(r.status, body).toBe(200);
  const id = body.match(/<UploadId>(.*?)<\/UploadId>/)![1]!;
  let n = 1;
  for (const size of parts) {
    const p = await aws.fetch(`${base}/${enc(key)}?partNumber=${n++}&uploadId=${encodeURIComponent(id)}`, { method: 'PUT', body: new Uint8Array(size) });
    expect(p.status, await p.text()).toBe(200);
  }
  return id;
}

s3Test('an unfinished upload is listed with its start time, its parts are sized exactly, and an abort removes it', async () => {
  const c = workerUploadsClient(cfg);
  // A key with characters XML and URLs both escape.
  const key = `orgs/int_${Date.now()}/workers/w1/r2/a&b <x> +.bin`;
  const id = await startUpload(key, [5 * 1024 * 1024, 1234]);
  const listed = await c.list(key);
  const mine = listed.uploads.find((u) => u.uploadId === id);
  expect(mine?.key).toBe(key);
  expect(Math.abs(Date.now() - mine!.initiated)).toBeLessThan(5 * 60_000);
  expect(await c.partBytes(key, id)).toBe(5 * 1024 * 1024 + 1234);
  await c.abort(key, id);
  expect((await c.list(key)).uploads.find((u) => u.uploadId === id)).toBeUndefined();
  // Aborting what is already gone is not an error: a completed upload, or a second pass.
  await c.abort(key, id);
});

s3Test('the sweep aborts by age and keeps (and sizes) what is newer, on a real store', async () => {
  const c = workerUploadsClient(cfg);
  const key = `orgs/int_${Date.now()}/workers/w2/x.bin`;
  const id = await startUpload(key, [7]);
  const kept = await sweepUploads(c, key, Date.now() - 3_600_000, () => 'w2');
  expect(kept).toMatchObject({ uploads: 1, aborted: 0, failed: 0 });
  expect(kept.bytes.get('w2')).toBe(7);
  const gone = await sweepUploads(c, key, Infinity, () => 'w2');
  expect(gone).toMatchObject({ uploads: 1, aborted: 1, failed: 0 });
  expect((await c.list(key)).uploads.find((u) => u.uploadId === id)).toBeUndefined();
});
