// The signed aws-chunked body, checked against AWS's own published example
// (SigV4 streaming upload: 66,560 bytes of 'a' in 64 KiB chunks): the seed
// signature and every chunk signature verify, the bytes come out unframed, and
// one altered byte fails the chunk it is in.
import { expect, test } from 'bun:test';
import { parseSigV4, signingKeyIfValid, verifiedBody } from './sigv4';

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const SEED = '4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9';
const CHUNKS = ['ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648', '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497', 'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9'];

function exampleRequest(body: Uint8Array): Request {
  return new Request('http://s3.amazonaws.com/examplebucket/chunkObject.txt', {
    method: 'PUT', body,
    headers: {
      host: 's3.amazonaws.com', 'x-amz-date': '20130524T000000Z', 'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      authorization: `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=content-encoding;content-length;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length;x-amz-storage-class,Signature=${SEED}`,
      'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD', 'content-encoding': 'aws-chunked',
      'x-amz-decoded-content-length': '66560', 'content-length': String(body.byteLength),
    },
  });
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
});
