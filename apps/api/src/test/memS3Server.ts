// An in-memory S3 server on a loopback port, for the control plane's own
// object storage (PT_S3_*) in tests: what Bun's S3Client sends (PUT, GET with
// Range, HEAD, DELETE, ListObjectsV2, and the multipart upload a streamed
// write uses). Signatures are not checked. It stands in for the bucket the
// volume S3 API stages multipart parts in (vol/s3Multipart.ts); the volumes'
// own bytes are elsewhere (a test metad).
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export type MemS3Server = {
  endpoint: string; bucket: string; objects: Map<string, Uint8Array>; stop(): void; use(): () => void;
  /** Every request served, oldest first: method and key ('' for the bucket). */
  requests: { method: string; key: string }[];
  /** When set and it returns a Response, that is the answer (a 503 to inject, say). */
  fault: ((method: string, key: string) => Response | null | undefined) | null;
};

export function startMemS3Server(bucket = 'pt-test'): MemS3Server {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();
  let nextUpload = 0;
  const self = { requests: [], fault: null } as unknown as MemS3Server;
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', maxRequestBodySize: 1024 ** 3,
    async fetch(req) {
      const url = new URL(req.url);
      const parts = url.pathname.slice(1).split('/');
      if (decodeURIComponent(parts[0]!) !== bucket) return new Response('NoSuchBucket', { status: 404 });
      const key = parts.slice(1).map(decodeURIComponent).join('/');
      self.requests.push({ method: req.method, key });
      const injected = self.fault?.(req.method, key);
      if (injected) return injected;
      const q = url.searchParams;
      if (!key && req.method === 'GET') {
        const prefix = q.get('prefix') ?? '', delim = q.get('delimiter') ?? '';
        const max = Number(q.get('max-keys') ?? 1000);
        let start = Number(q.get('continuation-token') ?? 0);
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        let out = '', n = 0, seen = new Set<string>();
        for (; start < keys.length && n < max; start++) {
          const k = keys[start]!;
          const j = delim ? k.indexOf(delim, prefix.length) : -1;
          if (j >= 0) {
            const p = k.slice(0, j + delim.length);
            if (!seen.has(p)) { seen.add(p); out += `<CommonPrefixes><Prefix>${esc(p)}</Prefix></CommonPrefixes>`; n++; }
            continue;
          }
          out += `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k)!.byteLength}</Size><LastModified>${new Date().toISOString()}</LastModified><ETag>"x"</ETag></Contents>`;
          n++;
        }
        const more = start < keys.length;
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${n}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start}</NextContinuationToken>` : ''}${out}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } });
      }
      if (req.method === 'POST' && q.has('uploads')) {
        const id = `u${++nextUpload}`;
        uploads.set(id, new Map());
        return new Response(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, { headers: { 'content-type': 'application/xml' } });
      }
      if (req.method === 'PUT' && q.has('uploadId')) {
        const u = uploads.get(q.get('uploadId')!);
        if (!u) return new Response('NoSuchUpload', { status: 404 });
        u.set(Number(q.get('partNumber')), new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { headers: { etag: `"p${q.get('partNumber')}"` } });
      }
      if (req.method === 'POST' && q.has('uploadId')) {
        const u = uploads.get(q.get('uploadId')!);
        if (!u) return new Response('NoSuchUpload', { status: 404 });
        await req.text();
        objects.set(key, Buffer.concat([...u.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)));
        uploads.delete(q.get('uploadId')!);
        return new Response(`<CompleteMultipartUploadResult><Key>${esc(key)}</Key><ETag>"c"</ETag></CompleteMultipartUploadResult>`, { headers: { 'content-type': 'application/xml' } });
      }
      if (req.method === 'DELETE' && q.has('uploadId')) { uploads.delete(q.get('uploadId')!); return new Response(null, { status: 204 }); }
      if (req.method === 'PUT') { objects.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null, { headers: { etag: '"x"' } }); }
      if (req.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
      const o = objects.get(key);
      if (!o) return new Response('<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
      if (req.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(o.byteLength), etag: '"x"' } });
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '');
      if (m) {
        const s = Number(m[1]), e = m[2] ? Math.min(Number(m[2]), o.byteLength - 1) : o.byteLength - 1;
        return new Response(o.subarray(s, e + 1), { status: 206, headers: { 'content-range': `bytes ${s}-${e}/${o.byteLength}` } });
      }
      return new Response(o);
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  Object.assign(self, {
    endpoint, bucket, objects,
    stop: () => server.stop(true),
    /** Point PT_S3_* at this server; returns a restore. */
    use() {
      const keys = ['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY', 'PT_S3_PREFIX'] as const;
      const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      Object.assign(process.env, { PT_S3_BUCKET: bucket, PT_S3_ENDPOINT: endpoint, PT_S3_ACCESS_KEY: 'test', PT_S3_SECRET_KEY: 'test', PT_S3_PREFIX: '' });
      return () => { for (const k of keys) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; } };
    },
  });
  return self;
}
