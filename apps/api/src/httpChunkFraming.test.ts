import { expect, test } from 'bun:test';
import { parseChunkSizeLine } from './httpChunkFraming';

test('strict chunk-size parsing rejects ambiguous and unbounded lines', () => {
  expect(parseChunkSizeLine(new TextEncoder().encode('ff'))).toBe(255);
  expect(parseChunkSizeLine(new TextEncoder().encode('a;name=value'))).toBe(10);
  for (const line of ['', '+1', '-1', '1z', ' 1', '20000000000000']) {
    expect(() => parseChunkSizeLine(new TextEncoder().encode(line))).toThrow();
  }
});
