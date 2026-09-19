// Shared cases for writeFileStream deadlines, run over the host proxy by
// invmAgent.writedeadline.proxy.test.ts and over a local vsock session by
// invmAgent.writedeadline.session.test.ts (the transport is picked at module
// load, so each needs its own process). A slow upload that keeps moving is not
// cut by the caller's timeoutMs (which bounds only connect and the ack), a
// stalled one fails on the idle limit, and the ceiling and ack wait stay
// bounded. Timers are scaled ~100x down through the `limits` option.
import { expect, test } from 'bun:test';
import type { WriteFileLimits } from './invmAgent';

export const MiB = 1024 * 1024;
// 24 MiB at ~200 KiB/s takes ~120 s; scaled, it is ~1.2 s at ~20 MiB/s.
const SIZE = 24 * MiB;
const CHUNK = 256 * 1024;
const PACE_MS = 12;
const OLD_WINDOW_MS = 400; // stands in for the old absolute 120 s
const LIMITS: WriteFileLimits = { idleMs: 600, ceilingMs: 20_000 };

export function frame(value: object): Buffer {
  const json = Buffer.from(JSON.stringify(value));
  const out = Buffer.alloc(4 + json.length);
  out.writeUInt32BE(json.length, 0); json.copy(out, 4);
  return out;
}

/** A paced source; `stallAfter` bytes in, it stops producing (never closes). */
function pacedSource(size: number, opts: { stallAfter?: number } = {}) {
  let sent = 0;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (opts.stallAfter !== undefined && sent >= opts.stallAfter) return new Promise<void>(() => {});
      await Bun.sleep(PACE_MS);
      if (sent >= size) { c.close(); return; }
      const n = Math.min(CHUNK, size - sent);
      c.enqueue(new Uint8Array(n));
      sent += n;
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state };
}

export type Sink = { received(): number; aborted(): boolean };
type WriteFileStream = typeof import('./invmAgent').writeFileStream;

export function defineWriteDeadlineTests(
  transport: string,
  writeFileStream: WriteFileStream,
  setup: (sandboxId: string, reply: 'ack' | 'silent') => Promise<Sink>,
) {
  const id = (name: string) => `sbx_${transport}_${name}`;
  const settled = async (sink: Sink) => { for (let i = 0; i < 100 && !sink.aborted(); i++) await Bun.sleep(20); return sink.aborted(); };

  test(`${transport}: a paced 24 MiB upload completes well past the old absolute window`, async () => {
    const sink = await setup(id('slow'), 'ack');
    const src = pacedSource(SIZE);
    const started = performance.now();
    await writeFileStream(id('slow'), '/w', src.stream, SIZE, 0o644, OLD_WINDOW_MS, undefined, LIMITS);
    expect(performance.now() - started).toBeGreaterThan(OLD_WINDOW_MS * 2);
    expect(sink.received()).toBe(SIZE);
  }, 20_000);

  test(`${transport}: an upload that stops moving fails on the idle limit and closes the transfer`, async () => {
    const sink = await setup(id('stall'), 'ack');
    const src = pacedSource(SIZE, { stallAfter: 2 * MiB });
    const started = performance.now();
    await expect(writeFileStream(id('stall'), '/w', src.stream, SIZE, 0o644, OLD_WINDOW_MS, undefined, { idleMs: 300, ceilingMs: 20_000 }))
      .rejects.toThrow(/no upload progress for 300 ms at \d+\/25165824 bytes/);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThan(300);
    expect(elapsed).toBeLessThan(3_000);
    expect(src.state.cancelled).toBe(true);
    expect(await settled(sink)).toBe(true);
  }, 20_000);

  test(`${transport}: the ceiling bounds an upload that keeps moving`, async () => {
    const sink = await setup(id('ceiling'), 'ack');
    const src = pacedSource(SIZE);
    await expect(writeFileStream(id('ceiling'), '/w', src.stream, SIZE, 0o644, OLD_WINDOW_MS, undefined, { idleMs: 600, ceilingMs: 500 }))
      .rejects.toThrow(/not done within 500 ms \(\d+\/25165824 bytes sent\)/);
    expect(src.state.cancelled).toBe(true);
    expect(await settled(sink)).toBe(true);
  }, 20_000);

  test(`${transport}: once the payload is sent the ack wait is bounded by timeoutMs`, async () => {
    const sink = await setup(id('noack'), 'silent');
    const src = pacedSource(MiB);
    const started = performance.now();
    await expect(writeFileStream(id('noack'), '/w', src.stream, MiB, 0o644, 300, undefined, LIMITS))
      .rejects.toThrow('vsock write_file: no ack within 300 ms');
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(sink.received()).toBe(MiB);
    expect(await settled(sink)).toBe(true);
  }, 20_000);
}
