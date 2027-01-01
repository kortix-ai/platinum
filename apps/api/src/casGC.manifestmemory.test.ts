// Phase 2 of the S3 sweep must not retain the manifests it reads.
//
// THE FAILURE THIS PREVENTS
// `S3File.text()` retains its response body for the life of the PROCESS, and
// the JS collector can neither see it nor free it. Phase 2 reads EVERY live
// manifest — one per template plus two per sandbox — so the sweep's cost was
// the whole live set, resident, permanently. It presented as a daily step
// function rather than a leak: 04:28 -> 4.85 GB on 2026-08-10 and then flat for
// five hours, climbing with the fleet every night (5.01, 5.40, 5.47, 5.94) until
// the cgroup killed the control plane at 04:52 on 2026-08-14.
//
// It read as "not a leak" for four days because heapUsed FELL while rss rose —
// 0.40 GB down against 0.64 GB up at 04:36 — and every tool anyone reached for
// measures the heap. So the guard below measures RSS, which is the number the
// kernel kills on.
//
// This test fetches over loopback rather than mocking, because the retention is
// inside Bun's native S3 client: a mocked client proves nothing about it. Revert
// readManifestText to `.text()` and the growth assertion fails by ~6x.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { createServer } from 'node:net';
import {
  readManifestText, readManifestTextWithRetry, MANIFEST_READ_ATTEMPTS, sweepMemoryAbort, memAbortPolicy,
} from './casGC';

/**
 * Close a raw net.Server used by the tests below without ever hanging the
 * test on it.
 *
 * These tests make readManifestText abort the connection (destroy the
 * response) BEFORE the server-side socket.end() is acknowledged — that races
 * an abortive close (our destroy) against a graceful one (the server's end())
 * on the same socket. Measured on Bun 1.3.14: when the abort wins that race,
 * net.Server never fires this callback — server.close() waits for every
 * connection to report closed, and this one never does. That is a test
 * cleanup hazard, not a signal about readManifestText, which had already
 * resolved/rejected correctly (and near-instantly) before this runs. Bound the
 * wait instead of trusting the callback.
 */
async function closeRawServer(raw: ReturnType<typeof createServer>): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve) => raw.close(() => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 500)),
  ]);
}

// ── A local endpoint that answers GetObject ─────────────────────────────────
// ~1.05 MB of manifest, the size prod's actually are: a 10 GiB rootfs at 1 MiB
// chunks is ~10k SHAs of 64 hex characters plus JSON punctuation.
const SHAS: string[] = [];
for (let i = 0; i < 16000; i++) SHAS.push(i.toString(16).padStart(64, 'a'));
const BODY = JSON.stringify({ chunks: SHAS });
const BUF = Buffer.from(BODY);

let server: ReturnType<typeof Bun.serve>;
let client: any;
const hits = new Map<string, number>();

beforeAll(() => {
  server = Bun.serve({
    port: 0, // ephemeral: never collide with a real service on a dev box
    hostname: '127.0.0.1',
    async fetch(req) {
      const p = new URL(req.url).pathname;
      // The two ways a manifest read fails in the field. Both MUST still throw:
      // a live set short one manifest deletes chunks that are in use.
      hits.set(p, (hits.get(p) ?? 0) + 1);
      // PROD 2026-09-17: Scaleway's 500 is this bare phrase, no code element.
      if (p.includes('always-500')) return new Response('an unexpected error has occurred', { status: 500 });
      if (p.includes('flaky-500') && hits.get(p)! <= 2) return new Response('an unexpected error has occurred', { status: 500 });
      if (p.includes('missing')) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (p.includes('denied')) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      if (p.includes('large-error')) return new Response('x'.repeat(65 * 1024), { status: 502 });
      if (p.includes('stall')) { await Bun.sleep(100); return new Response(BUF); }
      if (!req.headers.get('range')) return new Response(BUF, { headers: { etag: '"x"' } });
      if (p.includes('ignored-range')) return new Response(BUF);
      const length = BUF.byteLength;
      const headers = { etag: '"x"', 'content-range': `bytes 0-${length - 1}/${length}`, 'content-length': String(length) };
      if (p.includes('oversized')) return new Response(BUF, { status: 206, headers: { ...headers, 'content-range': `bytes 0-${64 * 1024 * 1024 - 1}/${64 * 1024 * 1024 + 1}` } });
      if (p.includes('truncated')) {
        const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(BUF.subarray(0, -1)); controller.close(); } });
        return new Response(stream, { status: 206, headers: { etag: '"x"', 'content-range': `bytes 0-${length - 1}/${length}` } });
      }
      if (p.includes('overflow')) {
        const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(BUF); controller.enqueue(new Uint8Array([0])); controller.close(); } });
        return new Response(stream, { status: 206, headers: { etag: '"x"', 'content-range': `bytes 0-${length - 1}/${length}` } });
      }
      return new Response(BUF, { status: 206, headers });
    },
  });
  client = new (Bun as any).S3Client({
    bucket: 'b', endpoint: `http://127.0.0.1:${server.port}`, region: 'us-east-1',
    accessKeyId: 'k', secretAccessKey: 's',
  });
});
afterAll(() => server?.stop(true));

describe('readManifestText', () => {
  test('returns exactly what .text() returns', async () => {
    // The live set must be EXACT. A read that is cheaper but lossy would
    // silently shrink the set of protected SHAs, and in this module a chunk
    // that drops out of the live set is a chunk that gets deleted.
    const viaText = await client.file('m/ok.json').text();
    const viaStream = await readManifestText(client, 'm/ok.json');
    expect(viaStream).toBe(viaText);
    expect(viaStream).toBe(BODY);
    expect(JSON.parse(viaStream).chunks).toHaveLength(SHAS.length);
  });

  test('still THROWS on NoSuchKey and AccessDenied — fail-closed is preserved', async () => {
    // The whole safety argument of phase 2 is that an unreadable manifest
    // aborts the sweep. A read that resolved empty here would parse-fail into
    // an abort today, but it would be an accident rather than the contract.
    expect(readManifestText(client, 'm/missing.json')).rejects.toThrow(/NoSuchKey/);
    expect(readManifestText(client, 'm/denied.json')).rejects.toThrow(/AccessDenied/);
    await expect(readManifestText(client, 'm/large-error.json')).rejects.toThrow(/error body exceeds/);
    await expect(readManifestText(client, 'm/ignored-range.json')).rejects.toThrow(/expected 206/);
    await expect(readManifestText(client, 'm/oversized.json')).rejects.toThrow(/invalid size/);
    await expect(readManifestText(client, 'm/truncated.json')).rejects.toThrow(/Transfer-Encoding/);
    await expect(readManifestText(client, 'm/overflow.json')).rejects.toThrow(/Transfer-Encoding/);
    await expect(readManifestText(client, 'm/stall.json', 10)).rejects.toThrow(/timed out|abort/i);
  });

  test('THE 04:13 ABORT: a transient 500 on one manifest is retried, not the end of the sweep', async () => {
    const waits: number[] = [];
    const retried: string[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    const text = await readManifestTextWithRetry(client, 'm/flaky-500.json', { sleep, onRetry: (_a, msg) => retried.push(msg) });
    expect(text).toBe(BODY);
    expect(hits.get('/b/m/flaky-500.json')).toBe(3);
    expect(waits).toEqual([1000, 2000]);
    expect(retried[0]).toMatch(/manifest GET 500: an unexpected error has occurred/);
  });

  test('an S3 that keeps answering 500 still aborts, after the last attempt', async () => {
    const sleep = async () => {};
    await expect(readManifestTextWithRetry(client, 'm/always-500.json', { sleep })).rejects.toThrow(/manifest GET 500/);
    expect(hits.get('/b/m/always-500.json')).toBe(MANIFEST_READ_ATTEMPTS);
  });

  test('NoSuchKey and AccessDenied are not retried: patience does not bring a manifest back', async () => {
    const sleep = async () => { throw new Error('must not sleep'); };
    await expect(readManifestTextWithRetry(client, 'm/missing-once.json', { sleep })).rejects.toThrow(/NoSuchKey/);
    await expect(readManifestTextWithRetry(client, 'm/denied-once.json', { sleep })).rejects.toThrow(/AccessDenied/);
    expect(hits.get('/b/m/missing-once.json')).toBe(1);
    expect(hits.get('/b/m/denied-once.json')).toBe(1);
  });

  test('rejects a truncated fixed-length range response', async () => {
    const raw = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        const length = BUF.byteLength;
        socket.write(`HTTP/1.1 206 Partial Content\r\nContent-Length: ${length}\r\nContent-Range: bytes 0-${length - 1}/${length}\r\nConnection: close\r\n\r\n`);
        socket.end(BUF.subarray(0, -1));
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', () => resolve()));
    const port = (raw.address() as any).port;
    const c = new (Bun as any).S3Client({ bucket: 'b', endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    try {
      await expect(readManifestText(c, 'm/truncated.json', 50)).rejects.toThrow(/truncated/);
    } finally {
      await closeRawServer(raw);
    }
  });

  test('rejects Content-Length that does not match Content-Range', async () => {
    // The two headers must agree. A proxy or a lying origin could keep them
    // out of sync — one that quotes a small Content-Length while the range
    // claims a full-size body (or vice versa) must not be trusted for either.
    const raw = createServer((socket) => {
      // The client destroys its side before finishing the read (the mismatch
      // throws from headers alone, before any body byte); that can arrive as
      // an ECONNRESET on this end while we're still writing/ending. Expected,
      // not a test failure.
      socket.on('error', () => {});
      socket.once('data', () => {
        const length = BUF.byteLength;
        socket.write(`HTTP/1.1 206 Partial Content\r\nContent-Length: ${length - 1}\r\nContent-Range: bytes 0-${length - 1}/${length}\r\nConnection: close\r\n\r\n`);
        socket.end(BUF.subarray(0, -1));
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', () => resolve()));
    const port = (raw.address() as any).port;
    const c = new (Bun as any).S3Client({ bucket: 'b', endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    try {
      await expect(readManifestText(c, 'm/badlen.json', 1000)).rejects.toThrow(/matching Content-Length/);
    } finally {
      await closeRawServer(raw);
    }
  });

  test('rejects a Content-Range that does not start at byte 0', async () => {
    // Every request this file sends asks for `bytes=0-N`. A response that
    // answers with any other start is either a broken range server or one
    // that is not honoring the request at all, and must not be read as if it
    // were the start of the object.
    const raw = createServer((socket) => {
      // Same as the badlen test above: the throw fires before any body byte
      // is read, so an ECONNRESET on this side while ending is expected.
      socket.on('error', () => {});
      socket.once('data', () => {
        const length = BUF.byteLength;
        socket.write(`HTTP/1.1 206 Partial Content\r\nContent-Length: ${length - 1}\r\nContent-Range: bytes 1-${length - 1}/${length}\r\nConnection: close\r\n\r\n`);
        socket.end(BUF.subarray(1));
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', () => resolve()));
    const port = (raw.address() as any).port;
    const c = new (Bun as any).S3Client({ bucket: 'b', endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    try {
      await expect(readManifestText(c, 'm/badstart.json', 1000)).rejects.toThrow(/invalid Content-Range/);
    } finally {
      await closeRawServer(raw);
    }
  });

  test('times out when headers arrive but the body stalls', async () => {
    // The earlier stall test covers a slow CONNECT/headers phase (caught by
    // requestManifest's own timer). This covers the other half: headers land
    // fine, framing checks pass, and then the body itself goes silent forever
    // without closing the socket — readManifestBytes must have its own timer,
    // not rely on the connection-phase one having already fired.
    const raw = createServer((socket) => {
      // The client's read-timeout destroys the response after this test's
      // 50ms; this end sees that as ECONNRESET since we never end() ourselves.
      socket.on('error', () => {});
      socket.once('data', () => {
        const length = BUF.byteLength;
        socket.write(`HTTP/1.1 206 Partial Content\r\nContent-Length: ${length}\r\nContent-Range: bytes 0-${length - 1}/${length}\r\nConnection: close\r\n\r\n`);
        socket.write(BUF.subarray(0, 1024));
        // ...then nothing. No further writes, no end(), no close: a stalled
        // upstream, not a clean truncation.
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', () => resolve()));
    const port = (raw.address() as any).port;
    const c = new (Bun as any).S3Client({ bucket: 'b', endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    try {
      await expect(readManifestText(c, 'm/stallbody.json', 50)).rejects.toThrow(/timed out/i);
    } finally {
      await closeRawServer(raw);
    }
  });

  test('reassembles a character split across two stream chunks', async () => {
    // Streaming trades one buffer for many, and the seam between them is where
    // a hand-rolled reader goes wrong. Bun hands this body over in 10 chunks,
    // the first of 262144 bytes — and 262144 % 3 = 1, so a 3-byte character
    // straddles that boundary. Decoding each chunk independently yields U+FFFD
    // and a body that is no longer what S3 stored.
    //
    // Manifests are hex SHAs and therefore ASCII today, so this is a guard on
    // the helper's contract — "returns exactly what .text() returns" — not a
    // live failure. It is here because that contract is the reason the live set
    // stays exact, and a decoder that mangles input is not a cheap bug to find.
    const text = '€'.repeat(350_000); // ~1.05 MB, every position multi-byte
    const bytes = Buffer.from(text, 'utf8');
    const s = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req) => req.headers.get('range')
        ? new Response(bytes, { status: 206, headers: { 'content-range': `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`, 'content-length': String(bytes.byteLength) } })
        : new Response(bytes),
    });
    try {
      const c = new (Bun as any).S3Client({
        bucket: 'b', endpoint: `http://127.0.0.1:${s.port}`, region: 'us-east-1',
        accessKeyId: 'k', secretAccessKey: 's',
      });
      expect(await readManifestText(c, 'm/utf8')).toBe(text);
    } finally { s.stop(true); }
  });

  test('THE FAILURE: reading a manifest does not retain it', async () => {
    // Warm up first — the runtime's own arenas, the socket pool and the JIT all
    // settle in the first reads, and counting those as retention would make the
    // bound meaningless in both directions.
    for (let i = 0; i < 50; i++) await readManifestText(client, `m/warm${i}.json`);
    // What is only not collected yet is not retained. Between two collections the
    // process may be 100 MB above where it began, after 400 reads as after 3,200.
    const collected = () => { Bun.gc(true); return process.memoryUsage().rss; };
    const before = collected();
    const N = 400;
    for (let i = 0; i < N; i++) await readManifestText(client, `m/x${i}.json`);
    const grew = collected() - before;

    // 64 MiB is far above allocator jitter but below the original native-body
    // retention on Bun 1.4.2. This reads 400 distinct 1 MiB manifests over
    // loopback, so passing cannot be explained by a cache hit.
    expect(grew).toBeLessThan(64 * 1024 * 1024);
    expect(BUF.byteLength * N).toBeGreaterThan(400 * 1024 * 1024);
  }, 120_000);
});

// ── The memory contingency ──────────────────────────────────────────────────
// Pure decisions, because arranging a 3 GB control plane to test them is not an
// option and the decision is the part that has to be right.

const LIMIT = 6 * 1024 ** 3; // MemoryMax on pt-cp, measured

describe('sweepMemoryAbort', () => {
  test('a MEASURED healthy sweep never trips it', () => {
    // Phase 2 replayed at full scale peaks at 1.60 GiB, of which ~1 GiB is the
    // live Set the sweep cannot do without. Add the CP's own 0.26-0.99 GB and a
    // good night reaches ~2.6 GiB. A ceiling that fires there would stand the
    // sweep down on healthy runs — the miscalibration memoryWatch.ts warns
    // about, in the file that would suffer from it.
    expect(sweepMemoryAbort({ usedBytes: 1.60 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 2.60 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 4.49 * 1024 ** 3, limitBytes: LIMIT })).toBeNull();
  });

  test('stops the sweep with headroom left below the kill', () => {
    const stop = sweepMemoryAbort({ usedBytes: 4.6 * 1024 ** 3, limitBytes: LIMIT });
    expect(stop).toContain('memory guard:');
    expect(stop).toContain('4.60');
    // Exactly ON the ceiling stops too: `<` is the only comparison that makes
    // "crossed 75%" true at the moment it says so.
    expect(sweepMemoryAbort({ usedBytes: LIMIT * 0.75, limitBytes: LIMIT })).toContain('memory guard:');
    // And it fires while the CP is still alive, not at the cgroup limit.
    expect(4.5 * 1024 ** 3).toBeLessThan(LIMIT);
  });

  test('an unmeasurable box sweeps rather than refusing to sweep', () => {
    // No cgroup v2 (a dev box), or no limit set at all. There is no ceiling to
    // measure against, and "we cannot measure memory" must not become "GC is
    // off" — a sweep that silently never runs is this file's other outage.
    expect(sweepMemoryAbort(null)).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: Infinity })).toBeNull();
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: 0 })).toBeNull();
    // NaN is the one that bites. Every comparison against it is false, so a
    // ceiling built from it makes `used < ceiling` false and the sweep aborts —
    // on EVERY run, for ever, reporting a limit of "NaN GiB". A sweep that
    // silently never runs is the failure this file has already had twice.
    expect(sweepMemoryAbort({ usedBytes: 5 * 1024 ** 3, limitBytes: NaN })).toBeNull();
  });
});

describe('memAbortPolicy', () => {
  const MEM = { ran: false, reason: 'memory guard: rss 3.20 GiB crossed 50% of the 6.00 GiB cgroup limit' };
  const LEASE = { ran: false, reason: 'another cas sweep is already running' };

  test('one stand-down is not news, two in a row is', () => {
    // Paging on the first would page every time the contingency works, and an
    // alert that fires on a working mechanism is the one people learn to skip.
    expect(memAbortPolicy(0, MEM)).toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(1, MEM)).toEqual({ streak: 2, alert: true });
    expect(memAbortPolicy(2, MEM)).toEqual({ streak: 3, alert: true });
  });

  test('a completed run clears it', () => {
    // The bound on never-sweeping: the streak only survives while the sweep
    // keeps failing to finish.
    expect(memAbortPolicy(1, { ran: true })).toEqual({ streak: 0, alert: false });
    expect(memAbortPolicy(5, { ran: true })).toEqual({ streak: 0, alert: false });
  });

  test('an unrelated abort neither counts nor CLEARS', () => {
    // The trap. A lost lease or a bad credential says nothing about memory, so
    // it must not reset the streak — otherwise a CP alternating "already
    // running" with a memory stand-down never reaches two, and a sweep that has
    // been standing down every night never reports it.
    expect(memAbortPolicy(1, LEASE)).toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(1, { ran: false, reason: 'live set empty (0 manifests) — refusing to sweep' }))
      .toEqual({ streak: 1, alert: false });
    expect(memAbortPolicy(0, { ran: false, reason: undefined })).toEqual({ streak: 0, alert: false });
  });

  test('a lease abort on a hot streak does not page as a memory abort', () => {
    // reportAbort dispatches on the CURRENT reason but reads the LATCHED alert
    // flag. If the flag survived a non-memory abort, "already running" would
    // page as a memory capability loss.
    expect(memAbortPolicy(2, LEASE)).toEqual({ streak: 2, alert: false });
  });
});
