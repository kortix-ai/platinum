// The catalog's sample (vol/chunks.ts catalogKeep): the same rule as the
// host's volimg.CatalogKeep, so a report from any host costs the same rows.
import { test, expect } from 'bun:test';
import { catalogKeep, isCatalogHook } from './chunks';

const sha = (lead: string, n: number) => (lead + n.toString(16).padStart(8, '0')).padEnd(64, 'a');
const ref = (s: string, pack: string) => ({ sha: s, pack, off: 0, stored: 10, frameRaw: 10, at: 0, raw: 10 });

test('a hook is a sha whose first byte is below 4', () => {
  expect(isCatalogHook('00' + 'f'.repeat(62))).toBe(true);
  expect(isCatalogHook('03' + 'f'.repeat(62))).toBe(true);
  expect(isCatalogHook('04' + '0'.repeat(62))).toBe(false);
  expect(isCatalogHook('10' + '0'.repeat(62))).toBe(false);
  expect(isCatalogHook('f0' + '0'.repeat(62))).toBe(false);
});

test('a report keeps its hooks and the first chunk of each pack', () => {
  const p1 = 'b'.repeat(64), p2 = 'c'.repeat(64);
  const refs = [
    ref(sha('9', 1), p1), ref(sha('02', 2), p1), ref(sha('5', 3), p1), ref(sha('7', 4), p1),
    ref(sha('e', 5), p2), ref(sha('d', 6), p2),
  ];
  const kept = catalogKeep(refs).map((r) => r.sha);
  // p1: its first chunk 9.. and the hook 02..; p2: its first chunk e...
  expect(kept).toEqual([sha('9', 1), sha('02', 2), sha('e', 5)]);
});

test('a pack of 64k chunks is recorded as about a sixty-fourth of them', () => {
  const p = 'e'.repeat(64);
  const refs = [];
  for (let i = 0; i < 65536; i++) refs.push(ref(((i * 2654435761) >>> 0).toString(16).padStart(8, '0').padEnd(64, '1'), p));
  const n = catalogKeep(refs).length;
  expect(n).toBeGreaterThan(65536 / 64 * 0.8);
  expect(n).toBeLessThan(65536 / 64 * 1.2 + 1);
});
