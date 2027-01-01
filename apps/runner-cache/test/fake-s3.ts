// An in-process S3, just enough of the REST API for Bun's S3 client:
// path-style PUT / GET (Range) / HEAD / DELETE, multipart uploads, and
// ListObjectsV2. ETags are computed like AWS (MD5, or MD5 of the part MD5s
// plus "-N"), so the runner cache's upload verification runs against real values.
// No auth: every request is accepted. Faults: `down` answers 503 to
// everything, `failWrites` fails that many writes, `corrupt(key)` flips a
// byte of a stored object.
import { createHash } from 'node:crypto';

type Obj = { data: Uint8Array; etag: string; lastModified: number };

export class FakeS3 {
  objects = new Map<string, Obj>();
  private uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  requests: string[] = [];
  down = false;
  failWrites = 0;
  private server: ReturnType<typeof Bun.serve>;
  readonly bucket = 'runner-cache-test';

  constructor() {
    this.server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => this.handle(req), maxRequestBodySize: 1024 ** 3 });
  }

  get endpoint() { return `http://127.0.0.1:${this.server.port}`; }
  config(prefix = 'rc/') {
    return { endpoint: this.endpoint, bucket: this.bucket, accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1', prefix, partSize: 5 * 1024 * 1024, queueSize: 2 };
  }
  stop() { this.server.stop(true); }
  keys() { return [...this.objects.keys()].sort(); }
  corrupt(key: string) { const o = this.objects.get(key)!; o.data = o.data.slice(); o.data[0] = o.data[0]! ^ 0xff; }

  private xml(body: string, status = 200) {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { 'content-type': 'application/xml' } });
  }
  private err(status: number, code: string) { return this.xml(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`, status); }

  private async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    this.requests.push(`${req.method} ${u.pathname}${u.search}`);
    if (this.down) return this.err(503, 'ServiceUnavailable');
    const [, bucket, ...rest] = u.pathname.split('/');
    if (bucket !== this.bucket) return this.err(404, 'NoSuchBucket');
    const key = decodeURIComponent(rest.join('/'));
    const isWrite = req.method === 'PUT' || req.method === 'POST';
    if (isWrite && this.failWrites > 0) { this.failWrites--; await req.arrayBuffer(); return this.err(500, 'InternalError'); }

    if (!key && req.method === 'GET') return this.list(u);
    const q = u.searchParams;
    if (req.method === 'POST' && q.has('uploads')) {
      const id = crypto.randomUUID();
      this.uploads.set(id, { key, parts: new Map() });
      return this.xml(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === 'PUT' && q.has('uploadId')) {
      const up = this.uploads.get(q.get('uploadId')!);
      if (!up) return this.err(404, 'NoSuchUpload');
      const data = new Uint8Array(await req.arrayBuffer());
      up.parts.set(Number(q.get('partNumber')), data);
      return new Response(null, { headers: { etag: `"${md5(data)}"` } });
    }
    if (req.method === 'POST' && q.has('uploadId')) {
      const up = this.uploads.get(q.get('uploadId')!);
      if (!up) return this.err(404, 'NoSuchUpload');
      const listed = [...(await req.text()).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(m => Number(m[1]));
      const parts = listed.map(n => up.parts.get(n)!);
      if (parts.some(p => !p)) return this.err(400, 'InvalidPart');
      const data = concat(parts);
      const etag = `${createHash('md5').update(Buffer.concat(parts.map(p => createHash('md5').update(p).digest()))).digest('hex')}-${parts.length}`;
      this.objects.set(up.key, { data, etag, lastModified: Date.now() });
      this.uploads.delete(q.get('uploadId')!);
      return this.xml(`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${up.key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
    }
    if (req.method === 'DELETE' && q.has('uploadId')) { this.uploads.delete(q.get('uploadId')!); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const data = new Uint8Array(await req.arrayBuffer());
      const etag = md5(data);
      this.objects.set(key, { data, etag, lastModified: Date.now() });
      return new Response(null, { headers: { etag: `"${etag}"` } });
    }
    if (req.method === 'DELETE') { this.objects.delete(key); return new Response(null, { status: 204 }); }
    const o = this.objects.get(key);
    if (!o) return req.method === 'HEAD' ? new Response(null, { status: 404 }) : this.err(404, 'NoSuchKey');
    const h = { etag: `"${o.etag}"`, 'last-modified': new Date(o.lastModified).toUTCString(), 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' };
    if (req.method === 'HEAD') return new Response(null, { headers: { ...h, 'content-length': String(o.data.length) } });
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '');
    if (m) {
      const s = Number(m[1]), e = m[2] ? Math.min(Number(m[2]), o.data.length - 1) : o.data.length - 1;
      return new Response(o.data.slice(s, e + 1) as BodyInit, { status: 206, headers: { ...h, 'content-range': `bytes ${s}-${e}/${o.data.length}` } });
    }
    return new Response(o.data as BodyInit, { headers: h });
  }

  private list(u: URL) {
    const prefix = u.searchParams.get('prefix') ?? '';
    const max = Number(u.searchParams.get('max-keys') ?? 1000);
    const after = u.searchParams.get('continuation-token') ?? u.searchParams.get('start-after') ?? '';
    const all = this.keys().filter(k => k.startsWith(prefix) && k > after);
    const page = all.slice(0, max);
    const truncated = all.length > page.length;
    const items = page.map(k => {
      const o = this.objects.get(k)!;
      return `<Contents><Key>${k}</Key><LastModified>${new Date(o.lastModified).toISOString()}</LastModified><ETag>"${o.etag}"</ETag><Size>${o.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
    }).join('');
    return this.xml(`<ListBucketResult><Name>${this.bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ''}${items}</ListBucketResult>`);
  }
}

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
