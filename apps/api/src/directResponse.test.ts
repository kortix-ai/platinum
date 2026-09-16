import { describe, expect, test } from 'bun:test';
import { createDirectResponseBridge, directResponseDiagnostics } from './directResponse';

const bytes = (n: number, value = 1) => new Uint8Array(n).fill(value);

describe('direct response bridge', () => {
  test('delivers chunks in order and settles once', async () => {
    let settled = 0;
    const bridge = createDirectResponseBridge({ onSettled: () => settled++ });
    expect(bridge.write(bytes(3, 1))).toBe(true);
    expect(bridge.write(bytes(2, 2))).toBe(true);
    bridge.close();
    expect([...new Uint8Array(await new Response(bridge.stream).arrayBuffer())]).toEqual([1, 1, 1, 2, 2]);
    expect(settled).toBe(1);
    expect(bridge.snapshot().state).toBe('closed');
  });

  test('bounds the producer queue and emits one pause/resume pair', async () => {
    const pressure: boolean[] = [];
    const bridge = createDirectResponseBridge({
      highWaterBytes: 8,
      lowWaterBytes: 2,
      onBackpressure: (paused) => pressure.push(paused),
    });
    expect(bridge.write(bytes(5))).toBe(true);
    expect(bridge.write(bytes(5))).toBe(false);
    expect(() => bridge.write(bytes(1))).toThrow('before waitForDrain');
    bridge.close();
    expect((await new Response(bridge.stream).arrayBuffer()).byteLength).toBe(10);
    expect(pressure).toEqual([true, false]);
    expect(bridge.snapshot().queuedBytes).toBe(0);
  });

  test('error drops queued references and refuses later producer writes', async () => {
    const bridge = createDirectResponseBridge();
    const consumed = new Response(bridge.stream).arrayBuffer();
    bridge.write(bytes(1024));
    bridge.error(new Error('truncated upstream'));
    expect(bridge.snapshot()).toMatchObject({ state: 'errored', queuedBytes: 0 });
    expect(bridge.write(bytes(1))).toBe(false);
    await expect(consumed).rejects.toThrow('truncated upstream');
    expect(directResponseDiagnostics()).toEqual({ active: 0, backpressured: 0, queuedBytes: 0, writingBytes: 0 });
  });

  test('consumer cancellation wins an upstream-error race and settles once', () => {
    let settled = 0;
    let cancelled = 0;
    const bridge = createDirectResponseBridge({ onSettled: () => settled++, onCancel: () => cancelled++ });
    bridge.write(bytes(64));
    bridge.error(new Error('upstream reset'));
    bridge.cancel(new Error('client disconnected'));
    expect(bridge.snapshot()).toEqual({ state: 'cancelled', queuedBytes: 0, writingBytes: 0, backpressured: false });
    expect(settled).toBe(1);
    expect(cancelled).toBe(1);
    expect(directResponseDiagnostics().active).toBe(0);
  });

  test('rejects an oversized producer chunk instead of silently exceeding its envelope', () => {
    const bridge = createDirectResponseBridge({ highWaterBytes: 1024, maxChunkBytes: 256 });
    expect(() => bridge.write(bytes(257))).toThrow('exceeds 256 byte maximum');
    expect(bridge.snapshot().queuedBytes).toBe(0);
  });
});
