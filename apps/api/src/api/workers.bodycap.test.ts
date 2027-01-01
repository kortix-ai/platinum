// A worker bundle upload reads no more than the bundle and manifest caps allow.
//
// POST /v1/workers/:name/versions checked a declared Content-Length against the
// caps, but a chunked body declares none and parseBody buffered all of it, up
// to Bun's 128 MiB request cap, before the bundle size was looked at. The body
// is now read through readBytesCapped: past the caps it is 413 at the cap. The
// stand-in client breaks its stream one chunk past the caps, so only a read
// that stops there can answer 413 (buffering to the end meets the break).
// Run: `bun test src/api/workers.bodycap.test.ts`
import { test, expect } from 'bun:test';
import { Hono } from 'hono';

process.env.PT_S3_BUCKET = 'workers-cap-test';
process.env.PT_S3_ENDPOINT = 'https://s3.example.invalid';
process.env.PT_S3_ACCESS_KEY = 'AKWORKERSCAP';
process.env.PT_S3_SECRET_KEY = 'workers-cap-secret';

const { workersRoute } = await import('./workers');
const { apiOnError } = await import('../apiOnError');

const app = new Hono();
app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: 'org_cap', apiKeyId: null, role: 'org' }); await next(); });
app.route('/', workersRoute);
app.onError(apiOnError);

const MiB = 1024 * 1024;
const CAP = 32 * MiB + 256 * 1024; // MAX_BUNDLE_BYTES + MAX_MANIFEST_BYTES

test('a chunked body past the caps is 413 at the cap, before the rest is read', async () => {
  const boundary = 'ptcapboundary';
  const head = new TextEncoder().encode(`--${boundary}\r\ncontent-disposition: form-data; name="bundle"; filename="index.js"\r\ncontent-type: application/javascript\r\n\r\n`);
  let sent = 0, first = true;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (first) { first = false; sent += head.byteLength; ctl.enqueue(head); return; }
      if (sent > CAP) { ctl.error(new Error('client stream broke past the cap')); return; }
      sent += 256 * 1024;
      ctl.enqueue(new Uint8Array(256 * 1024).fill(0x61));
    },
  });
  const res = await app.request('/pi-agent/versions', {
    method: 'POST', body, duplex: 'half', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  } as any);
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: 'bundle too large', code: 'payload_too_large', max_bytes: 32 * MiB });
});

test('a declared length past the caps is still refused before any read', async () => {
  const res = await app.request('/pi-agent/versions', {
    method: 'POST', body: 'x', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(CAP + 1) },
  });
  expect(res.status).toBe(413);
});

test('a small multipart body is still parsed: its fields are read and checked', async () => {
  const fd = new FormData();
  fd.append('bundle', new Blob([new TextEncoder().encode('export default {}\n')], { type: 'application/javascript' }), 'index.js');
  fd.append('manifest', 'not json');
  const res = await app.request('/pi-agent/versions', { method: 'POST', body: fd });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: 'multipart field "manifest" must be JSON', code: 'bad_request' });

  const noBundle = new FormData();
  noBundle.append('manifest', '{}');
  const r2 = await app.request('/pi-agent/versions', { method: 'POST', body: noBundle });
  expect(r2.status).toBe(400);
  expect((await r2.json() as any).error).toBe('multipart field "bundle" (the built module) is required');
});

test('a body that is not multipart is the same 400 as a missing bundle', async () => {
  const res = await app.request('/pi-agent/versions', { method: 'POST', body: '{"bundle":1}', headers: { 'content-type': 'application/json' } });
  expect(res.status).toBe(400);
  expect((await res.json() as any).error).toBe('multipart field "bundle" (the built module) is required');
});
