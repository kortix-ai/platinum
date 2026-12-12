// Multipart bounds the volume S3 API decides before staging a byte
// (api/volumeS3.ts): how much one UploadPartCopy may copy server-side, and
// how many part writes one org may have running on this server.
import { expect, test } from 'bun:test';
import { PART_COPY_MAX_BYTES, partCopyRange, takePartSlot } from './volumeS3';

const GiB = 1024 ** 3;

test('a copied part is at most 5 GiB, S3\'s own part maximum: a bigger source needs a range', () => {
  expect(PART_COPY_MAX_BYTES).toBe(5 * GiB);
  // Before: no range copied the whole source, whatever its size.
  expect(() => partCopyRange(null, 5 * GiB + 1)).toThrow(expect.objectContaining({ status: 400, code: 'EntityTooLarge' }));
  expect(() => partCopyRange('bytes=0-5368709120', 6 * GiB)).toThrow(expect.objectContaining({ code: 'EntityTooLarge' }));
  expect(partCopyRange(null, 5 * GiB)).toEqual({ start: 0, end: 5 * GiB - 1 });
  expect(partCopyRange('bytes=0-5368709119', 6 * GiB)).toEqual({ start: 0, end: 5 * GiB - 1 });
  expect(partCopyRange('bytes=100-199', 6 * GiB)).toEqual({ start: 100, end: 199 });
  expect(partCopyRange(null, 0)).toEqual({ start: 0, end: -1 });
  expect(() => partCopyRange('bytes=10-20', 5)).toThrow(expect.objectContaining({ code: 'InvalidRange' }));
});

test('part writes in flight are capped per org: past the cap SlowDown, another org unaffected, a release frees one', () => {
  const held = Array.from({ length: 16 }, () => takePartSlot('org_cap', 'copy'));
  expect(() => takePartSlot('org_cap', 'copy')).toThrow(expect.objectContaining({ status: 503, code: 'SlowDown' }));
  const other = takePartSlot('org_other', 'copy');
  const body = takePartSlot('org_cap', 'upload');   // body parts count apart from copies
  held[0]!();
  held[0]!();   // a second release frees nothing more
  const again = takePartSlot('org_cap', 'copy');
  expect(() => takePartSlot('org_cap', 'copy')).toThrow(expect.objectContaining({ code: 'SlowDown' }));
  for (const r of [...held, other, body, again]) r();
  const uploads = Array.from({ length: 64 }, () => takePartSlot('org_cap', 'upload'));
  expect(() => takePartSlot('org_cap', 'upload')).toThrow(expect.objectContaining({ code: 'SlowDown' }));
  for (const r of uploads) r();
});
