// Uploads a pg_dump archive and its sidecar to the DR bucket (used by
// db-export.sh):
//   <root>db/<ts>.dump        the archive (multipart above 64 MiB, every part with Content-MD5)
//   <root>db/<ts>.dump.json   {key, sha256, size, compression, startedAt, finishedAt, pgDump, server, ...}
// The sidecar is written only after the archive's size is read back, so a
// sidecar always names a complete dump. Prints the sidecar key.
//
//   DRX_*=... bun lib/dbupload.ts --region R --file F --ts TS [--target-env FILE]   (sidecar fields from DRX_* variables)
import {
  PutObjectCommand, HeadObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { GuardedS3, TARGET_COMMANDS, drRoot, loadSide, makeS3, newRetryStats, withRetry, normEtag } from './creds.ts';
import { hexToB64, md5hex, multipartEtag } from './etag.ts';

const PART = 64 << 20;

async function main() {
  const argv = process.argv.slice(2);
  const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const region = opt('--region'), file = opt('--file'), ts = opt('--ts');
  if (!region || !file || !ts) { console.error('usage: DRX_*=... dbupload.ts --region R --file F --ts TS [--target-env FILE]'); process.exit(2); }
  if (!/^\d{8}T\d{6}Z$/.test(ts)) { console.error(`dbupload: --ts must look like 20261221T040000Z: ${ts}`); process.exit(2); }
  if (process.env.PT_DR_ENABLED !== '1') { console.error('dbupload: refusing to write: set PT_DR_ENABLED=1'); process.exit(2); }
  const cred = loadSide('PT_DR_S3_', opt('--target-env'));
  const root = drRoot(cred, region);
  const s3 = new GuardedS3(makeS3(cred), TARGET_COMMANDS, 'target');
  const rs = newRetryStats();
  const e = (k: string) => process.env[`DRX_${k}`] ?? '';
  const meta = {
    format: 'pg_dump custom',
    compression: e('COMPRESSION'),
    startedAt: e('STARTED'),
    finishedAt: e('FINISHED'),
    snapshotNote: 'pg_dump takes its snapshot after startedAt and before finishedAt',
    tocEntries: Number(e('TOC')),
    pgDump: { version: e('PGDUMP_VERSION'), options: ['--format=custom', `--compress=${e('COMPRESSION')}`, `--lock-wait-timeout=${e('LOCK_WAIT')}`] },
    server: { version: e('SERVER_VERSION'), inRecovery: e('IN_RECOVERY') === 't', host: e('HOST'), database: e('DATABASE') },
    region: e('REGION') || region,
  };
  if (!Date.parse(meta.startedAt) || !Date.parse(meta.finishedAt)) { console.error('dbupload: DRX_STARTED / DRX_FINISHED must be ISO timestamps'); process.exit(2); }
  const key = `${root}db/${ts}.dump`;
  const size = statSync(file).size;

  // One pass: sha256 of the whole file, uploaded in parts.
  const sha = createHash('sha256');
  const fd = openSync(file, 'r');
  let etag: string;
  try {
    const readAt = (off: number, n: number) => { const b = Buffer.allocUnsafe(n); let got = 0; while (got < n) { const r = readSync(fd, b, got, n - got, off + got); if (r === 0) break; got += r; } return b.subarray(0, got); };
    if (size <= PART) {
      const body = readAt(0, size);
      sha.update(body);
      const md5 = md5hex(body);
      const p = await withRetry(() => s3.send<any>(new PutObjectCommand({ Bucket: cred.bucket, Key: key, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5), ContentType: 'application/octet-stream' })), rs);
      etag = normEtag(p.ETag);
      if (etag !== md5) throw new Error(`uploaded dump ETag ${etag} != MD5 ${md5}`);
    } else {
      const { UploadId } = await withRetry(() => s3.send<any>(new CreateMultipartUploadCommand({ Bucket: cred.bucket, Key: key, ContentType: 'application/octet-stream' })), rs);
      try {
        const md5s: string[] = []; const parts: { ETag: string; PartNumber: number }[] = [];
        for (let off = 0, n = 1; off < size; off += PART, n++) {
          const body = readAt(off, Math.min(PART, size - off));
          sha.update(body);
          const md5 = md5hex(body); md5s.push(md5);
          const u = await withRetry(() => s3.send<any>(new UploadPartCommand({ Bucket: cred.bucket, Key: key, UploadId, PartNumber: n, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5) })), rs);
          parts.push({ ETag: u.ETag, PartNumber: n });
        }
        const c = await withRetry(() => s3.send<any>(new CompleteMultipartUploadCommand({ Bucket: cred.bucket, Key: key, UploadId, MultipartUpload: { Parts: parts } })), rs);
        etag = normEtag(c.ETag);
        if (etag !== multipartEtag(md5s)) throw new Error(`uploaded dump ETag ${etag} != computed ${multipartEtag(md5s)}`);
      } catch (e) {
        await s3.send(new AbortMultipartUploadCommand({ Bucket: cred.bucket, Key: key, UploadId })).catch(() => {});
        throw e;
      }
    }
  } finally { closeSync(fd); }
  const h = await withRetry(() => s3.send<any>(new HeadObjectCommand({ Bucket: cred.bucket, Key: key })), rs);
  if (Number(h.ContentLength) !== size) throw new Error(`DR holds ${h.ContentLength} bytes of ${key}, uploaded ${size}`);

  const sidecar = { ...meta, key, etag, sha256: sha.digest('hex'), size, uploadedAt: new Date().toISOString() };
  const body = Buffer.from(JSON.stringify(sidecar, null, 2) + '\n');
  const sidecarKey = `${key}.json`;
  await withRetry(() => s3.send(new PutObjectCommand({ Bucket: cred.bucket, Key: sidecarKey, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5hex(body)), ContentType: 'application/json' })), rs);
  console.log(JSON.stringify({ dumpKey: key, sidecarKey, sidecarRelative: sidecarKey.slice(root.length), size, sha256: sidecar.sha256, etag }));
}

main().catch((e) => { console.error(`dbupload: ${e?.message ?? e}`); process.exit(1); });
