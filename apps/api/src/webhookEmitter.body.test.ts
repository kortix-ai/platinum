// A receiver's reply is read only as far as the 500-character sample needs, and
// never inflated. Before: `await res.text()` read the whole body on the control
// plane's thread with Bun's automatic decompression, so a receiver answering
// with a gzip of zeros made every delivery attempt allocate the inflated size.
// Run: `bun test src/webhookEmitter.body.test.ts` (own process: it sets
// PT_WEBHOOK_ALLOW_PRIVATE before import so a 127.0.0.1 receiver is dialable).
import { test, expect, afterAll } from 'bun:test';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';
const { __deliverForTests: deliver, COMPRESSED_BODY_NOTE } = await import('./webhookEmitter');

const MiB = 1024 * 1024;
// 64 MiB of zeros gzips to ~64 KB; gzip members concatenate, so 32 of them are
// a valid 2 GiB-inflated body that is only ~2 MB on the wire.
const member = Bun.gzipSync(new Uint8Array(64 * MiB));
let produced = 0;

function endless(fill: Uint8Array, rounds: number): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (i++ >= rounds) { ctrl.close(); return; }
      produced += fill.byteLength;
      ctrl.enqueue(fill);
    },
  });
}

const srv = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req) {
    const path = new URL(req.url).pathname;
    seen.push({ path, ae: req.headers.get('accept-encoding') });
    if (path === '/gzip-bomb') {
      return new Response(endless(member, 32), { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' } });
    }
    if (path === '/huge') {   // 4 GiB of 'a', streamed: never fully read
      return new Response(endless(new Uint8Array(MiB).fill(97), 4096), { headers: { 'content-type': 'text/plain' } });
    }
    if (path === '/huge-500') {
      return new Response(endless(new Uint8Array(MiB).fill(98), 4096), { status: 500 });
    }
    if (path === '/small') return new Response('ok thanks');
    if (path === '/empty') return new Response(null, { status: 204 });
    return new Response('nope', { status: 404 });
  },
});
const seen: Array<{ path: string; ae: string | null }> = [];
afterAll(() => srv.stop(true));
const at = (p: string) => `http://127.0.0.1:${srv.port}${p}`;

const rssMiB = () => process.memoryUsage().rss / MiB;

test('a gzip-bomb reply: delivered as success, fast, never inflated, sampled as a note', async () => {
  Bun.gc(true);
  const before = rssMiB();
  const t = performance.now();
  const r = await deliver('wh_t', 'whd_t', at('/gzip-bomb'), 'secret-secret-secret', 'ping', '{}');
  const ms = performance.now() - t;
  Bun.gc(true);
  expect(r.ok).toBe(true);
  expect(r.code).toBe(200);
  expect(r.body).toBe(COMPRESSED_BODY_NOTE);
  expect(ms).toBeLessThan(2_000);
  // Inflating would be 2 GiB; reading it compressed would be ~2 MB.
  expect(rssMiB() - before).toBeLessThan(128);
});

test('a reply that never ends: success at once, at most 4 KiB read, the server stopped early', async () => {
  produced = 0;
  const t = performance.now();
  const r = await deliver('wh_t', 'whd_t', at('/huge'), 'secret-secret-secret', 'ping', '{}');
  expect(r.ok).toBe(true);
  expect(r.code).toBe(200);
  expect(r.body.length).toBeLessThanOrEqual(4096);
  expect(r.body.startsWith('aaaa')).toBe(true);
  expect(performance.now() - t).toBeLessThan(2_000);
  await Bun.sleep(200);
  // 4 GiB was on offer; only socket buffers' worth was ever produced.
  expect(produced).toBeLessThan(256 * MiB);
});

test('classification is by status code exactly as before: a 500 with a huge body is a failure', async () => {
  const r = await deliver('wh_t', 'whd_t', at('/huge-500'), 'secret-secret-secret', 'ping', '{}');
  expect(r.ok).toBe(false);
  expect(r.code).toBe(500);
  if (!r.ok) expect(r.err).toBe('HTTP 500');
  expect(r.body.length).toBeLessThanOrEqual(4096);
  expect((await deliver('wh_t', 'whd_t', at('/missing'), 'secret-secret-secret', 'ping', '{}')).code).toBe(404);
});

test('an ordinary reply is sampled whole; an empty one is empty', async () => {
  const r = await deliver('wh_t', 'whd_t', at('/small'), 'secret-secret-secret', 'ping', '{}');
  expect(r).toEqual({ ok: true, code: 200, body: 'ok thanks' });
  const e = await deliver('wh_t', 'whd_t', at('/empty'), 'secret-secret-secret', 'ping', '{}');
  expect(e).toEqual({ ok: true, code: 204, body: '' });
});

test('the request asks for an unencoded reply', () => {
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) expect(s.ae).toBe('identity');
});
