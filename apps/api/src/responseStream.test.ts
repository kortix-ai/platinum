import { beforeEach, expect, test } from 'bun:test';
import { bunAtLeast } from './bunRuntime';
import { releaseOnSettle, responseStreamDiagnostics, RESPONSE_STREAM_CHUNK_BYTES, _resetResponseStreamDiagnosticsForTests } from './responseStream';

beforeEach(() => _resetResponseStreamDiagnosticsForTests());

const KiB = 1024;

function pattern(n: number, seed = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) % 251;
  return out;
}

/** A source over fixed chunks that records what happened to it. */
function recordingSource(chunks: Uint8Array[], opts: { errorAfter?: number; hangAfter?: number } = {}) {
  const log = { pulls: 0, cancels: 0, cancelReason: undefined as unknown };
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      log.pulls++;
      if (opts.hangAfter !== undefined && i >= opts.hangAfter) return new Promise<void>(() => {});
      if (opts.errorAfter !== undefined && i >= opts.errorAfter) { c.error(new Error('source broke')); return; }
      if (i >= chunks.length) { c.close(); return; }
      c.enqueue(chunks[i++]);
    },
    cancel(reason) { log.cancels++; log.cancelReason = reason; },
  }, { highWaterMark: 0 });
  return { stream, log };
}

async function readAll(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
};

test('bytes arrive intact in chunks of at most 64 KiB, and release runs once, after the last byte', async () => {
  const data = pattern(RESPONSE_STREAM_CHUNK_BYTES * 3 + 17);
  // Odd boundaries, an empty chunk, and a chunk larger than the slice size.
  const src = recordingSource([data.subarray(0, 5), new Uint8Array(0), data.subarray(5, RESPONSE_STREAM_CHUNK_BYTES * 2 + 1), data.subarray(RESPONSE_STREAM_CHUNK_BYTES * 2 + 1)]);
  let released = 0;
  const outcomes: boolean[] = [];
  const reader = releaseOnSettle(src.stream, (failed) => { released++; outcomes.push(failed); }).getReader();
  const parts: Uint8Array[] = [];
  const first = await reader.read();
  parts.push(first.value!);
  expect(released).toBe(0);
  expect(responseStreamDiagnostics().active).toBe(1);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  expect(concat(parts)).toEqual(data);
  expect(Math.max(...parts.map((p) => p.byteLength))).toBeLessThanOrEqual(RESPONSE_STREAM_CHUNK_BYTES);
  expect(parts.every((p) => p.byteLength > 0)).toBe(true);
  expect(released).toBe(1);
  expect(outcomes).toEqual([false]);
  expect(responseStreamDiagnostics()).toMatchObject({ active: 0, closed: 1, errored: 0, cancelled: 0 });
  await reader.cancel().catch(() => {});
  expect(released).toBe(1);
});

test('an enqueued chunk never shares a backing store with a large source chunk', async () => {
  const big = pattern(8 * RESPONSE_STREAM_CHUNK_BYTES);
  const view = big.subarray(10, 10 + 1000);            // small, but a view over 512 KiB
  const owned = pattern(1000, 3);                      // small and owns its buffer
  const parts = await readAll(releaseOnSettle(recordingSource([big, view, owned]).stream, () => {}));
  for (const p of parts) expect(p.buffer).not.toBe(big.buffer);
  expect(parts.at(-1)!.buffer.byteLength).toBe(1000);
  expect(concat(parts)).toEqual(concat([big, view, owned]));
});

test('a zero-byte source closes and releases', async () => {
  let released = 0;
  expect(await readAll(releaseOnSettle(recordingSource([]).stream, () => { released++; }))).toEqual([]);
  expect(released).toBe(1);
});

test('a source error mid-stream errors the response and releases once', async () => {
  const src = recordingSource([pattern(100), pattern(100)], { errorAfter: 1 });
  let released = 0;
  const outcomes: boolean[] = [];
  const reader = releaseOnSettle(src.stream, (failed) => { released++; outcomes.push(failed); }).getReader();
  expect((await reader.read()).value!.byteLength).toBe(100);
  await expect(reader.read()).rejects.toThrow('source broke');
  expect(released).toBe(1);
  await reader.cancel().catch(() => {});
  expect(released).toBe(1);
  expect(outcomes).toEqual([true]);
  expect(responseStreamDiagnostics()).toMatchObject({ active: 0, errored: 1, cancelled: 0 });
});

test('a consumer cancel mid-stream cancels the source with the reason and releases once', async () => {
  const src = recordingSource([pattern(100), pattern(100), pattern(100)]);
  let released = 0;
  const outcomes: boolean[] = [];
  const reader = releaseOnSettle(src.stream, (failed) => { released++; outcomes.push(failed); }).getReader();
  await reader.read();
  await reader.cancel('client went away');
  await reader.cancel('again').catch(() => {});
  expect(released).toBe(1);
  expect(outcomes).toEqual([true]);
  expect(src.log.cancels).toBe(1);
  expect(src.log.cancelReason).toBe('client went away');
  expect(responseStreamDiagnostics()).toMatchObject({ active: 0, cancelled: 1, closed: 0 });
});

test('a cancel before the first pull still releases and cancels the source', async () => {
  const src = recordingSource([pattern(100)]);
  let released = 0;
  const wrapped = releaseOnSettle(src.stream, () => { released++; });
  await wrapped.cancel('never started');
  expect(released).toBe(1);
  expect(src.log.cancels).toBe(1);
  expect(src.log.pulls).toBe(0);
});

test('a cancel while the source read is still pending releases without waiting for the source', async () => {
  const src = recordingSource([pattern(100)], { hangAfter: 1 });
  let released = 0;
  const reader = releaseOnSettle(src.stream, () => { released++; }).getReader();
  await reader.read();
  const pendingRead = reader.read();
  await Bun.sleep(5);
  await reader.cancel('stalled source');
  expect(await pendingRead).toEqual({ done: true, value: undefined });
  expect(released).toBe(1);
  expect(responseStreamDiagnostics().active).toBe(0);
});

test('a release that throws is contained and counted', async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const parts = await readAll(releaseOnSettle(recordingSource([pattern(10)]).stream, () => { throw new Error('boom'); }));
    expect(parts).toHaveLength(1);
  } finally {
    console.error = original;
  }
  expect(errors).toHaveLength(1);
  expect(responseStreamDiagnostics()).toMatchObject({ active: 0, closed: 1, releaseErrors: 1 });
});

test('a source that cannot be read releases at once and reports the failure', async () => {
  const src = recordingSource([pattern(10)]);
  src.stream.getReader();                              // locked by someone else
  let released = 0;
  const outcomes: boolean[] = [];
  const wrapped = releaseOnSettle(src.stream, (failed) => { released++; outcomes.push(failed); });
  expect(released).toBe(1);
  expect(outcomes).toEqual([true]);
  await expect(wrapped.getReader().read()).rejects.toThrow();
  expect(responseStreamDiagnostics().active).toBe(0);
});

test('a response body that is built and dropped unread is released when collected', async () => {
  let released = 0;
  const outcomes: boolean[] = [];
  const src = recordingSource([pattern(10)]);
  (() => { new Response(releaseOnSettle(src.stream, (failed) => { released++; outcomes.push(failed); })); })();
  for (let i = 0; i < 50 && released === 0; i++) {
    Bun.gc(true);
    await Bun.sleep(10);
  }
  expect(released).toBe(1);
  expect(outcomes).toEqual([true]);
  expect(src.log.cancels).toBe(1);
  expect(responseStreamDiagnostics()).toMatchObject({ active: 0, collected: 1 });
});

// Below the runtime floor Bun never cancels a response stream on disconnect;
// that is the defect the floor exists for, so the HTTP case asserts it only there.
test.skipIf(!bunAtLeast())('over HTTP: a full download releases once, and a client abort mid-download releases once', async () => {
  const MiB = 1024 * KiB;
  const size = 4 * MiB + 3;
  const data = pattern(size, 9);
  let released = 0;
  let sourceCancels = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const total = new URL(req.url).pathname === '/huge' ? 512 * MiB : size;
      let offset = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(c) {
          if (offset >= total) { c.close(); return; }
          const n = Math.min(256 * KiB, total - offset);
          c.enqueue(total === size ? data.slice(offset, offset + n) : new Uint8Array(n));
          offset += n;
        },
        cancel() { sourceCancels++; },
      }, { highWaterMark: 0 });
      return new Response(releaseOnSettle(source, () => { released++; }), { headers: { 'x-total-bytes': String(total) } });
    },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data);
    for (let i = 0; i < 50 && released < 1; i++) await Bun.sleep(10);
    expect(released).toBe(1);

    const abort = new AbortController();
    const huge = await fetch(`http://127.0.0.1:${server.port}/huge`, { signal: abort.signal });
    const reader = huge.body!.getReader();
    await reader.read();
    abort.abort();
    await reader.read().catch(() => {});
    for (let i = 0; i < 200 && released < 2; i++) await Bun.sleep(10);
    expect(released).toBe(2);
    expect(sourceCancels).toBe(1);
    expect(responseStreamDiagnostics().active).toBe(0);
  } finally {
    server.stop(true);
  }
});
