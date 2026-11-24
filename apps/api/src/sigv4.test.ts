// The signed aws-chunked body, checked against AWS's own published example
// (SigV4 streaming upload: 66,560 bytes of 'a' in 64 KiB chunks): the seed
// signature and every chunk signature verify, the bytes come out unframed, and
// one altered byte fails the chunk it is in.
import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { parseSigV4, signingKeyIfValid, verifiedBody, type SigV4Request } from './sigv4';

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const SEED = '4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9';
const CHUNKS = ['ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648', '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497', 'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9'];

/** The example request; with `piece`, its body arrives in reads of that many bytes. */
function exampleRequest(body: Uint8Array, piece = 0): Request {
  const stream = piece ? new ReadableStream<Uint8Array>({
    start(c) { for (let o = 0; o < body.byteLength; o += piece) c.enqueue(body.slice(o, o + piece)); c.close(); },
  }) : body;
  return new Request('http://s3.amazonaws.com/examplebucket/chunkObject.txt', {
    method: 'PUT', body: stream, duplex: 'half',
    headers: {
      host: 's3.amazonaws.com', 'x-amz-date': '20130524T000000Z', 'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      authorization: `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=content-encoding;content-length;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length;x-amz-storage-class,Signature=${SEED}`,
      'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD', 'content-encoding': 'aws-chunked',
      'x-amz-decoded-content-length': '66560', 'content-length': String(body.byteLength),
    },
  } as RequestInit);
}

test('the AWS streaming example verifies, unframes, and fails on one altered byte', async () => {
  const enc = new TextEncoder();
  const body = Buffer.concat([
    enc.encode(`10000;chunk-signature=${CHUNKS[0]}\r\n`), new Uint8Array(65536).fill(97),
    enc.encode(`\r\n400;chunk-signature=${CHUNKS[1]}\r\n`), new Uint8Array(1024).fill(97),
    enc.encode(`\r\n0;chunk-signature=${CHUNKS[2]}\r\n\r\n`),
  ]);
  expect(body.byteLength).toBe(66824);   // the example's Content-Length
  const now = Date.UTC(2013, 4, 24, 0, 1);
  const p = parseSigV4(exampleRequest(body), { streaming: true, now })!;
  expect(p).not.toBeNull();
  expect(parseSigV4(exampleRequest(body), { now })).toBeNull();   // streaming is opt-in
  const key = signingKeyIfValid(p, SECRET)!;
  expect(key).not.toBeNull();
  expect(signingKeyIfValid(p, SECRET.replace('K', 'X'))).toBeNull();

  const out = new Uint8Array(await new Response(verifiedBody(exampleRequest(body), p, key).body).arrayBuffer());
  expect(out.byteLength).toBe(66560);
  expect(out.every((b) => b === 97)).toBe(true);

  const altered = Buffer.from(body);
  altered[66_000] = 98;   // inside the second chunk
  await expect(new Response(verifiedBody(exampleRequest(altered), p, key).body).arrayBuffer()).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });

  // Framing split anywhere across reads (inside a header, between CR and LF, inside a chunk) unframes the same.
  for (const piece of [1, 2, 7, 85, 4096, 65_537]) {
    const got = new Uint8Array(await new Response(verifiedBody(exampleRequest(body, piece), p, key).body).arrayBuffer());
    expect(got.byteLength, `piece ${piece}`).toBe(66560);
    expect(got.every((b) => b === 97), `piece ${piece}`).toBe(true);
  }
  await expect(new Response(verifiedBody(exampleRequest(altered, 7), p, key).body).arrayBuffer()).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  await expect(new Response(verifiedBody(exampleRequest(body.subarray(0, 66_000), 7), p, key).body).arrayBuffer()).rejects.toMatchObject({ code: 'IncompleteBody' });
});

/** An unsigned-trailer aws-chunked request whose body arrives in `piece`-byte reads. */
function chunkedRequest(framed: Uint8Array, decoded: number, piece: number): { req: Request; p: SigV4Request } {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let o = 0; o < framed.byteLength; o += piece) c.enqueue(framed.slice(o, o + piece));
      c.close();
    },
  });
  const req = new Request('http://s3.example.test/b/k', {
    method: 'PUT', body, duplex: 'half',
    headers: { 'x-amz-content-sha256': 'STREAMING-UNSIGNED-PAYLOAD-TRAILER', 'x-amz-decoded-content-length': String(decoded) },
  } as RequestInit);
  const p: SigV4Request = { accessKeyId: 'k', region: 'r', payload: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER', presigned: false, scopeDate: '', amzDate: '', signature: '', stringToSign: '' };
  return { req, p };
}

test('an aws-chunked chunk is unframed in time linear in its size, whatever the read size', async () => {
  const size = 8 * 1024 * 1024;
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31) & 0xff;
  const enc = new TextEncoder();
  const framed = Buffer.concat([enc.encode(`${size.toString(16)}\r\n`), data, enc.encode('\r\n0\r\nx-amz-checksum-crc32:AAAAAA==\r\n\r\n')]);
  const { req, p } = chunkedRequest(framed, size, 1024);
  const t0 = performance.now();
  const out = new Uint8Array(await new Response(verifiedBody(req, p, Buffer.alloc(32)).body).arrayBuffer());
  const ms = performance.now() - t0;
  expect(Buffer.compare(out, data)).toBe(0);
  // Before: every 1 KiB read copied everything buffered so far (~34 GB copied for this chunk, seconds).
  expect(ms).toBeLessThan(150);
});

test('an aws-chunked chunk over 16 MiB is refused before it is buffered', async () => {
  const enc = new TextEncoder();
  const framed = enc.encode(`${(16 * 1024 * 1024 + 1).toString(16)}\r\n`);
  const { req, p } = chunkedRequest(framed, 16 * 1024 * 1024 + 1, 1024);
  await expect(new Response(verifiedBody(req, p, Buffer.alloc(32)).body).arrayBuffer()).rejects.toMatchObject({ code: 'InvalidRequest', message: 'an aws-chunked chunk is too large' });
});

// The AWS CLI v2's CRT transfer client signs `content-length: 0` on its
// bodyless requests (DeleteObject, GetObject, the HeadObject before a
// download); the classic client does not. A Go reverse proxy in front of the
// control plane (net/http, as the CP's TLS frontend is) sends no
// Content-Length for an empty GET, HEAD or DELETE, so the header the client
// signed arrived missing and every such call was refused as unsigned.
test('a signed content-length: 0 a proxy dropped from a bodyless request still verifies', () => {
  const secret = 'crt-test-secret';
  const now = Date.UTC(2026, 10, 24, 22, 41, 0);
  // The recorded shape of the CRT client's DeleteObject (aws-cli/2.34, preferred_transfer_client = crt).
  const shape = (headers: Record<string, string>, signature = '0'.repeat(64)) => new Request('http://s3.platinum.test/b/x.txt', {
    method: 'DELETE',
    headers: {
      host: 's3.platinum.test', 'x-amz-date': '20261124T224100Z', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      authorization: `AWS4-HMAC-SHA256 Credential=AKIATEST/20261124/us-east-1/s3/aws4_request, SignedHeaders=content-length;host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
      ...headers,
    },
  });
  const signed = parseSigV4(shape({ 'content-length': '0' }), { now })!;
  const kDate = createHmac('sha256', `AWS4${secret}`).update('20261124').digest();
  const key = ['us-east-1', 's3', 'aws4_request'].reduce((k, s) => createHmac('sha256', k).update(s).digest(), kDate);
  const sig = createHmac('sha256', key).update(signed.stringToSign).digest('hex');

  const sent = parseSigV4(shape({ 'content-length': '0' }, sig), { now })!;
  expect(signingKeyIfValid(sent, secret)).not.toBeNull();
  // as it arrives through the proxy: the same request, no Content-Length
  const proxied = parseSigV4(shape({}, sig), { now });
  expect(proxied).not.toBeNull();
  expect(signingKeyIfValid(proxied!, secret)).not.toBeNull();
  // a body framed some other way is not taken for an empty one
  expect(parseSigV4(shape({ 'transfer-encoding': 'chunked' }, sig), { now })).toBeNull();
  // a length other than the one signed still fails the signature
  expect(signingKeyIfValid(parseSigV4(shape({ 'content-length': '5' }, sig), { now })!, secret)).toBeNull();
});
