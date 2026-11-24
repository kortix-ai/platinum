import { expect, test } from 'bun:test';
import { bodyCapExempt, cappedChunkedBody, declaredBodyRefusal, RequestBodyTooLargeError } from './requestBodyCap';
import { JsonBodyTooLargeError } from './jsonBodyCap';

const chunked = (n: number, method = 'POST') => new Request('http://cp/x', {
  method, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(n)); c.close(); } }), duplex: 'half',
} as RequestInit);

test('only a volume file PUT is exempt', () => {
  expect(bodyCapExempt('PUT', '/v1/volumes/vol_1/files/content')).toBe(true);
  expect(bodyCapExempt('PUT', '/v1/volumes/my-drive/files/content/')).toBe(true);
  expect(bodyCapExempt('GET', '/v1/volumes/vol_1/files/content')).toBe(false);
  expect(bodyCapExempt('POST', '/v1/volumes/vol_1/files/content')).toBe(false);
  expect(bodyCapExempt('PUT', '/v1/volumes/vol_1/files/upload/u/blocks/s')).toBe(false);
  expect(bodyCapExempt('PUT', '/v1/sandboxes/s/files/content')).toBe(false);
});

test('a declared length over the cap is a 413 naming the limit; an exempt route passes', async () => {
  const req = new Request('http://cp/v1/sandboxes/s/files', { method: 'PUT', headers: { 'content-length': '200000000' }, body: 'x' });
  const r = declaredBodyRefusal(req, '/v1/sandboxes/s/files', 1000)!;
  expect(r.status).toBe(413);
  expect(await r.json()).toMatchObject({ code: 'payload_too_large', limit: 'request_bytes', max: 1000, max_bytes: 1000, requested: 200000000 });
  const vol = new Request('http://cp/v1/volumes/v/files/content', { method: 'PUT', headers: { 'content-length': '200000000' }, body: 'x' });
  expect(declaredBodyRefusal(vol, '/v1/volumes/v/files/content', 1000)).toBeNull();
  const small = new Request('http://cp/x', { method: 'PUT', headers: { 'content-length': '10' }, body: 'x' });
  expect(declaredBodyRefusal(small, '/x', 1000)).toBeNull();
});

test('a chunked body fails past the cap with a 413-mapped error; under it the bytes pass', async () => {
  const over = cappedChunkedBody(chunked(1001), '/x', 1000)!;
  const err = await new Response(over).arrayBuffer().catch((e) => e);
  expect(err).toBeInstanceOf(RequestBodyTooLargeError);
  expect(err).toBeInstanceOf(JsonBodyTooLargeError);
  expect(String(err.message)).toContain('maxRequestBodySize');
  const under = cappedChunkedBody(chunked(1000), '/x', 1000)!;
  expect((await new Response(under).arrayBuffer()).byteLength).toBe(1000);
  expect(cappedChunkedBody(new Request('http://cp/x'), '/x', 1000)).toBeNull();
  expect(cappedChunkedBody(chunked(5000, 'PUT'), '/v1/volumes/v/files/content', 1000)).toBeNull();
});

test('on the S3 host a volume-file path is an S3 object (bucket "v1"), held to the cap like every other S3 request', async () => {
  const path = '/v1/volumes/x/files/content';
  const put = (host: string, headers: Record<string, string> = {}, body: ReadableStream<Uint8Array> | string = 'x') =>
    new Request(`http://${host}${path}?partNumber=1&uploadId=u`, { method: 'PUT', headers: { host, ...headers }, body, duplex: 'half' } as RequestInit);
  // Before: exempt by path alone, so an UploadPart into bucket "v1" streamed with no byte cap.
  for (const host of ['s3.platinum.dev', 'S3.platinum.dev:443', 's3.localhost']) {
    expect(declaredBodyRefusal(put(host, { 'content-length': '200000000' }), path, 1000)?.status, host).toBe(413);
    const capped = cappedChunkedBody(put(host, {}, chunked(5000, 'PUT').body!), path, 1000);
    expect(capped, host).not.toBeNull();
    expect(await new Response(capped).arrayBuffer().catch((e) => e)).toBeInstanceOf(RequestBodyTooLargeError);
  }
  // The files API's own host keeps the exemption.
  for (const host of ['api.platinum.dev', 'localhost:3000', 'files3.platinum.dev']) {
    expect(declaredBodyRefusal(put(host, { 'content-length': '200000000' }), path, 1000), host).toBeNull();
    expect(cappedChunkedBody(put(host, {}, chunked(5000, 'PUT').body!), path, 1000), host).toBeNull();
  }
});
