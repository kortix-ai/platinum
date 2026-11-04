import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { constants, gzipSync, zstdCompressSync as zstdSync } from 'node:zlib';
import { readCommitBody } from './commitBody';

// What a small save carries: two 128 KiB map segments, mostly zeros, base64 in JSON.
const seg = (n: number) => { const b = Buffer.alloc(128 << 10); for (let i = 0; i < b.length; i += 4096) b[i] = n + (i >> 12); return b; };
const commit = {
  volumeId: 'vol_1', commitId: 'vc_1',
  meta: [seg(1), seg(2)].map((b, i) => ({ kind: 'maps', sha: String(i).repeat(64), body: b.toString('base64') })),
};
// The host's encoder writes a content checksum (klauspost/zstd default).
const zstdCompressSync = (b: Uint8Array) => zstdSync(b, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const plain = Buffer.from(JSON.stringify(commit));

// Real sockets: a mocked Request would hide what the server does with the encoding header.
const app = new Hono().post('/c', async (c) => {
  const cap = Number(c.req.query('cap') ?? 0) || undefined;
  const b = await readCommitBody(c.req.raw, cap);
  if (!b.ok) return c.json({ error: b.error }, b.status);
  return c.json({ json: b.json, wire: b.wireBytes, raw: b.rawBytes, enc: b.encoding });
});
const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
afterAll(() => { srv.stop(true); });
const post = (body: Uint8Array | string, encoding?: string, qs = '') => fetch(`${srv.url.origin}/c${qs}`, {
  method: 'POST', body, headers: { 'content-type': 'application/json', ...(encoding ? { 'content-encoding': encoding } : {}) },
});

test('a zstd body decodes to the same JSON as the plain one, and is much smaller', async () => {
  const wire = zstdCompressSync(plain);
  const r = await post(wire, 'zstd');
  expect(r.status).toBe(200);
  const j = await r.json() as any;
  expect(j.json).toEqual(commit);
  expect(j.enc).toBe('zstd');
  expect(j.wire).toBe(wire.byteLength);
  expect(j.raw).toBe(plain.byteLength);
  expect(wire.byteLength * 20).toBeLessThan(plain.byteLength);
});

test('a plain body (a host that predates the encoding) is read as before', async () => {
  const j = await (await post(plain)).json() as any;
  expect(j.json).toEqual(commit);
  expect(j.enc).toBe('identity');
  expect(j.wire).toBe(j.raw);
});

test('a plain body that is not JSON reads as null, left to the handler schema to refuse', async () => {
  const j = await (await post('not json')).json() as any;
  expect(j.json).toBeNull();
});

test('a corrupted zstd body is a 400, not a 500', async () => {
  const wire = Buffer.from(zstdCompressSync(plain));
  wire[wire.length >> 1] ^= 0xff;
  expect((await post(wire, 'zstd')).status).toBe(400);
  expect((await post(Buffer.from('not zstd at all'), 'zstd')).status).toBe(400);
  expect((await post(new Uint8Array(0), 'zstd')).status).toBe(400);
});

test('a truncated zstd frame is a 400', async () => {
  const wire = zstdCompressSync(plain);
  expect((await post(wire.subarray(0, wire.length - 9), 'zstd')).status).toBe(400);
});

test('a zstd body of valid frame but not JSON is a 400', async () => {
  expect((await post(zstdCompressSync(Buffer.from('plain words, no json')), 'zstd')).status).toBe(400);
});

test('the size cap applies after decompression (zip bomb)', async () => {
  const bomb = zstdCompressSync(Buffer.alloc(8 << 20)); // 8 MiB of zeros in a few dozen bytes
  expect(bomb.byteLength).toBeLessThan(1024);
  const r = await post(bomb, 'zstd', `?cap=${1 << 20}`);
  expect(r.status).toBe(413);
  // The same body under a cap that fits is only "not JSON".
  expect((await post(bomb, 'zstd', `?cap=${16 << 20}`)).status).toBe(400);
});

test('a plain body over the cap is a 413', async () => {
  expect((await post(plain, undefined, '?cap=1000')).status).toBe(413);
});

test('an encoding this control plane does not decode is a 415', async () => {
  expect((await post(gzipSync(plain), 'gzip')).status).toBe(415);
  expect((await post(plain, 'br')).status).toBe(415);
});
