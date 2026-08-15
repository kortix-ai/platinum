import { describe, expect, test } from 'bun:test';
import { BodyTooLargeError, parseChunkSizeLine, readBoundedBody } from './httpFraming';

const stream = (...chunks: string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
    controller.close();
  },
});

describe('bounded request bodies', () => {
  test('keeps streaming chunks without a second whole-body copy', async () => {
    const body = await readBoundedBody(stream('ab', 'cde'), 5);
    expect(body.total).toBe(5);
    expect(body.chunks.map((c) => c.byteLength)).toEqual([2, 3]);
  });

  test('cancels as soon as the limit is crossed', async () => {
    expect(readBoundedBody(stream('1234', '5'), 4)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe('chunk-size parsing', () => {
  test('accepts strict hex and an extension', () => {
    expect(parseChunkSizeLine(new TextEncoder().encode('1a'))).toBe(26);
    expect(parseChunkSizeLine(new TextEncoder().encode('A;foo=bar'))).toBe(10);
  });

  test('rejects junk, signs, empty input, and unsafe integers', () => {
    for (const line of ['', '+1', '-1', '1z', ' 1', '20000000000000']) {
      expect(() => parseChunkSizeLine(new TextEncoder().encode(line))).toThrow();
    }
  });
});
