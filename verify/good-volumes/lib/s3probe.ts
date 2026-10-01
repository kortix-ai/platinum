// Lists the rig prefix with the CP's own credentials (run with
// `bun --env-file=.rig.env`). Prints one JSON line: reachable, and object counts
// under <prefix>/vol/ and <prefix>/ overall (first page only).
import { S3Client } from 'bun';

const endpoint = process.env.PT_S3_ENDPOINT ?? '';
const client = new S3Client({
  endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
  region: process.env.PT_S3_REGION,
  bucket: process.env.PT_S3_BUCKET,
  accessKeyId: process.env.PT_S3_ACCESS_KEY,
  secretAccessKey: process.env.PT_S3_SECRET_KEY,
});
const prefix = (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, '');
try {
  const all = await client.list({ prefix: `${prefix}/`, maxKeys: 1000 });
  const vol = await client.list({ prefix: `${prefix}/vol/`, maxKeys: 1000 });
  console.log(JSON.stringify({
    ok: true, bucket: process.env.PT_S3_BUCKET, prefix,
    objects: all.contents?.length ?? 0, vol_objects: vol.contents?.length ?? 0,
    truncated: Boolean(all.isTruncated),
  }));
} catch (e: any) {
  console.log(JSON.stringify({ ok: false, error: String(e?.code ?? e?.message ?? e) }));
  process.exit(1);
}
