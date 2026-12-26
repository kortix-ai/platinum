// Request bodies the cache buffers (Twirp calls, results passthrough) are
// bounded before and while they are read. The listener takes bodies up to
// 1 GiB (for blob uploads, which stream to disk) and the service runs in
// 2 GiB: a guest that could make it buffer two such bodies stopped it for
// every runner VM on the host.
//
// A raw socket sends the request, so a body can be declared and never sent,
// or sent past a cap and then held open: the server must answer without
// waiting for (or keeping) the rest.
import { afterEach, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { hs256Verifier, StaticBindings } from '../src/auth.ts';
import { BLOCKLIST_MAX, createRunnerCache, PASSTHROUGH_MAX, TWIRP_MAX } from '../src/server.ts';
import { Store, StoreError } from '../src/store.ts';
import { TWIRP_PREFIX } from '../src/twirp.ts';
import { acPush, binding, mintToken, TEST_JWT_SECRET, tmp, URL_KEY, VM_MAIN } from './helpers.ts';

const stops: Array<() => void> = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

/** The cache on an ephemeral port, with a results service upstream that answers 200 to anything. */
function stack(o: { bufferedMaxBytes?: number } = {}) {
  const upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) { await req.arrayBuffer(); return new Response('{}'); } });
  const dir = tmp();
  const bindings = new StaticBindings();
  bindings.set(VM_MAIN, binding());
  const rc = createRunnerCache({
    store: { dir }, urlKey: URL_KEY, verifier: hs256Verifier(TEST_JWT_SECRET), bindings,
    clientAddress: () => VM_MAIN, resultsUpstream: `http://127.0.0.1:${upstream.port}`, bindingWaitMs: 100, ...o,
  });
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch, maxRequestBodySize: 1024 ** 3, idleTimeout: 255 });
  stops.push(() => { srv.stop(true); upstream.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  return srv.port!;
}

/**
 * One HTTP/1.1 request on a fresh connection: `head` (request line and
 * headers, without the blank line), then `body`, then the connection is held
 * open. The status and body of the answer, or 'no answer' after `waitMs`.
 */
function raw(port: number, head: string, body: Uint8Array = new Uint8Array(0), waitMs = 3000): Promise<{ status: number; text: string } | 'no answer'> {
  return new Promise((resolve) => {
    let got = '';
    let pending = Buffer.concat([Buffer.from(`${head}\r\n\r\n`), body]);
    let done = false;
    const finish = (v: { status: number; text: string } | 'no answer', s?: { end(): void }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s?.end();
      resolve(v);
    };
    const flush = (s: { write(b: Uint8Array): number }) => {
      while (pending.length) {
        const n = s.write(pending);
        if (n <= 0) return;
        pending = pending.subarray(n);
      }
    };
    let sock: { end(): void } | undefined;
    const timer = setTimeout(() => finish('no answer', sock), waitMs);
    void Bun.connect({
      hostname: '127.0.0.1', port,
      socket: {
        open(s) { sock = s; flush(s); },
        drain(s) { flush(s); },
        data(s, d) {
          got += d.toString('latin1');
          const at = got.indexOf('\r\n\r\n');
          if (at < 0) return;
          const status = Number(got.slice(9, 12));
          const len = Number(/\r\ncontent-length: *(\d+)/i.exec(got.slice(0, at))?.[1] ?? NaN);
          const rest = got.slice(at + 4);
          if (Number.isFinite(len) && rest.length < len) return;
          finish({ status, text: rest }, s);
        },
        close() { finish('no answer'); },
        error() { finish('no answer'); },
      },
    });
  });
}

const twirpHead = (method: string, extra: string[]) =>
  [`POST ${TWIRP_PREFIX}${method} HTTP/1.1`, 'host: 127.0.0.1', 'content-type: application/json', ...extra].join('\r\n');
/** A chunked body of `n` bytes in 64 KiB chunks, never terminated (no last chunk): the sender holds it open. */
const chunked = (n: number) => {
  const parts: Buffer[] = [];
  for (let left = n; left > 0; left -= 65536) {
    const k = Math.min(65536, left);
    parts.push(Buffer.from(`${k.toString(16)}\r\n`), Buffer.alloc(k, 0x61), Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
};

test('Twirp: a declared body over the cap is refused before it is sent', async () => {
  const port = stack();
  const tok = await mintToken({ ac: acPush('main') });
  const r = await raw(port, twirpHead('GetCacheEntryDownloadURL', [`authorization: Bearer ${tok}`, `content-length: ${1024 ** 3}`]));
  expect(r).not.toBe('no answer');
  expect(r).toMatchObject({ status: 200 });
  expect(JSON.parse((r as { text: string }).text)).toMatchObject({ ok: false });
});

test('Twirp: a body without a length is cut off at the cap, not read to its end', async () => {
  const port = stack();
  const tok = await mintToken({ ac: acPush('main') });
  const r = await raw(port, twirpHead('CreateCacheEntry', [`authorization: Bearer ${tok}`, 'transfer-encoding: chunked']), chunked(2 * TWIRP_MAX));
  expect(r).not.toBe('no answer');
  expect(JSON.parse((r as { text: string }).text)).toMatchObject({ ok: false, message: 'request too large' });
});

test('Twirp: a caller with no runtime token is answered without its body being read', async () => {
  const port = stack();
  // A few bytes of a body that never ends: answered from the headers alone.
  const r = await raw(port, twirpHead('CreateCacheEntry', ['transfer-encoding: chunked']), chunked(100));
  expect(r).not.toBe('no answer');
  expect(JSON.parse((r as { text: string }).text)).toMatchObject({ ok: false, message: 'cache unavailable: no runtime token' });
});

test('results passthrough: a declared body over the cap is 413 before it is sent; one without a length is cut off at the cap', async () => {
  const port = stack();
  const path = '/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact';
  const declared = await raw(port, [`POST ${path} HTTP/1.1`, 'host: 127.0.0.1', `content-length: ${1024 ** 3}`].join('\r\n'));
  expect(declared).toMatchObject({ status: 413 });
  const streamed = await raw(port, [`POST ${path} HTTP/1.1`, 'host: 127.0.0.1', 'transfer-encoding: chunked'].join('\r\n'), chunked(PASSTHROUGH_MAX + 65536), 10_000);
  expect(streamed).toMatchObject({ status: 413 });
  // A body under the cap still goes through.
  const ok = await raw(port, [`POST ${path} HTTP/1.1`, 'host: 127.0.0.1', 'content-length: 2', 'connection: close'].join('\r\n'), Buffer.from('{}'));
  expect(ok).toMatchObject({ status: 200, text: '{}' });
});

test('bodies held at once are bounded for every caller together: past the budget a request is refused, and the budget comes back', async () => {
  const port = stack({ bufferedMaxBytes: 3 * 1024 * 1024 });
  const path = '/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact';
  const head = [`POST ${path} HTTP/1.1`, 'host: 127.0.0.1', 'transfer-encoding: chunked'].join('\r\n');
  // Two 1 MiB bodies held open (under the per-request cap, inside the budget), then a third that would pass it.
  const held = [raw(port, head, chunked(1024 * 1024), 1500), raw(port, head, chunked(1024 * 1024), 1500)];
  await Bun.sleep(300);
  const over = await raw(port, head, chunked(2 * 1024 * 1024), 3000);
  expect(over).toMatchObject({ status: 503 });
  // The held ones end without an answer (their senders never finish), and give their bytes back.
  expect(await Promise.all(held)).toEqual(['no answer', 'no answer']);
  await Bun.sleep(100);
  const after = await raw(port, [`POST ${path} HTTP/1.1`, 'host: 127.0.0.1', 'content-length: 2', 'connection: close'].join('\r\n'), Buffer.from('{}'));
  expect(after).toMatchObject({ status: 200 });
});

test('staging cumulative blocks beyond maxEntryBytes is rejected with 413', async () => {
  const dir = tmp();
  const store = new Store({ dir, maxEntryBytes: 1024 });
  stops.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mkBody = (n: number) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(n)); c.close(); } });
  expect(await store.putBlock('u1', 'blk-1', mkBody(600), 600)).toBe(600);
  // Retrying the same block id replaces its budget cleanly.
  expect(await store.putBlock('u1', 'blk-1', mkBody(600), 600)).toBe(600);
  // A second distinct block pushing cumulative staged bytes past maxEntryBytes is refused.
  let err: unknown;
  try {
    await store.putBlock('u1', 'blk-2', mkBody(600), 600);
  } catch (e) { err = e; }
  expect(err).toBeInstanceOf(StoreError);
  expect((err as StoreError).status).toBe(413);
});

test('blocklist body cap is defined and bounded', () => {
  expect(BLOCKLIST_MAX).toBeGreaterThan(0);
  expect(BLOCKLIST_MAX).toBeLessThanOrEqual(8 * 1024 * 1024);
});
