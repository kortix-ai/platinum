// A recording's chunks sealed at rest (recordingSeal.ts): every byte range of a chunk opens back to
// exactly its bytes, reading only the segments it needs, and nothing opens under another key,
// recording, chunk, place, or cut short.

import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const { SEGMENT_BYTES, newDataKey, openDataKey, openRange, rangeOf, recordingAad, sealChunk, sealDataKey, sealedSize } = await import('./recordingSeal');

const aad = recordingAad('org_1', 'brw_1', 'brec_1');

test('a chunk opens back byte for byte over every range, segment edges included', () => {
  const key = newDataKey();
  for (const size of [1, 100, SEGMENT_BYTES - 1, SEGMENT_BYTES, SEGMENT_BYTES + 1, 3 * SEGMENT_BYTES + 777]) {
    const plain = randomBytes(size);
    const { sealed, nonce } = sealChunk(key, aad, 4, plain);
    expect(sealed.length).toBe(sealedSize(size));
    const cuts = [0, 1, SEGMENT_BYTES - 1, SEGMENT_BYTES, SEGMENT_BYTES + 1, size - 1, size].filter((x) => x >= 0 && x <= size);
    for (const from of cuts) for (const to of cuts) {
      if (from >= to) continue;
      const span = rangeOf(size, from, to);
      const got = openRange(key, aad, 4, nonce, size, sealed.subarray(span.start, span.end), from, to);
      expect(Buffer.compare(got, plain.subarray(from, to))).toBe(0);
      // Only the segments the range touches are read.
      expect(span.end - span.start).toBeLessThanOrEqual((span.last - span.first + 1) * (SEGMENT_BYTES + 16));
    }
  }
});

test('nothing opens under another key, recording, chunk number or nonce, nor a segment moved or cut', () => {
  const key = newDataKey();
  const plain = randomBytes(2 * SEGMENT_BYTES + 10);
  const { sealed, nonce } = sealChunk(key, aad, 7, plain);
  const all = (k: Buffer, a: Buffer, seq: number, n: string, bytes: Uint8Array, size = plain.length) => openRange(k, a, seq, n, size, bytes, 0, size);
  expect(Buffer.compare(all(key, aad, 7, nonce, sealed), plain)).toBe(0);
  expect(() => all(newDataKey(), aad, 7, nonce, sealed)).toThrow();
  expect(() => all(key, recordingAad('org_1', 'brw_1', 'brec_2'), 7, nonce, sealed)).toThrow();
  expect(() => all(key, aad, 8, nonce, sealed)).toThrow();
  expect(() => all(key, aad, 7, randomBytes(8).toString('base64'), sealed)).toThrow();
  // The first two segments swapped.
  const seg = SEGMENT_BYTES + 16;
  const swapped = Buffer.concat([sealed.subarray(seg, 2 * seg), sealed.subarray(0, seg), sealed.subarray(2 * seg)]);
  expect(() => all(key, aad, 7, nonce, swapped)).toThrow();
  // Cut at a segment boundary and presented as a shorter chunk: its last segment was not the last.
  expect(() => openRange(key, aad, 7, nonce, 2 * SEGMENT_BYTES, sealed.subarray(0, 2 * seg), 0, 2 * SEGMENT_BYTES)).toThrow();
  // One flipped bit.
  const flipped = Buffer.from(sealed); flipped[100] ^= 1;
  expect(() => all(key, aad, 7, nonce, flipped)).toThrow();
});

test('the data key round-trips only under its own recording\'s AAD', () => {
  const key = newDataKey();
  const enc = sealDataKey(key, aad);
  expect(Buffer.compare(openDataKey(enc, aad), key)).toBe(0);
  expect(() => openDataKey(enc, recordingAad('org_2', 'brw_1', 'brec_1'))).toThrow();
  expect(JSON.stringify(enc)).not.toContain(key.toString('base64'));
});

test('an empty chunk is never stored, and a range outside the chunk is refused', () => {
  expect(() => sealChunk(newDataKey(), aad, 0, new Uint8Array())).toThrow();
  expect(() => rangeOf(10, 5, 11)).toThrow();
  expect(() => rangeOf(10, 5, 5)).toThrow();
});
