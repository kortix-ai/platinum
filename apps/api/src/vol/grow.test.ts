import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { BLOCK_SIZE, SEGMENT_BLOCKS, parseImageJson, parseMapSegment } from './format';
import { encodeImageJson, growImage, padMapSegment, segLen, type GrowIO } from './grow';

const GIB = 1024 ** 3;
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const hex = (c: string) => c.repeat(64);

function segment(shas: string[]): Uint8Array {
  const b = Buffer.alloc(12 + shas.length * 32);
  b.write('PTVM', 0, 'latin1');
  b.writeUInt16LE(1, 4);
  b.writeUInt32LE(shas.length, 8);
  shas.forEach((s, i) => Buffer.from(s, 'hex').copy(b, 12 + i * 32));
  return new Uint8Array(b);
}

/** An in-memory object store holding one source image of sizeBytes whose last segment names `lastBlocks`. */
function store(sizeBytes: number, lastBlocks: Record<number, string>) {
  const objs = new Map<string, Uint8Array>();
  const nseg = Math.ceil(sizeBytes / BLOCK_SIZE / SEGMENT_BLOCKS);
  const segments: (string | null)[] = [];
  for (let i = 0; i < nseg; i++) {
    const n = segLen(sizeBytes, i);
    const shas = Array.from({ length: n }, (_, j) => (i === nseg - 1 && lastBlocks[j]) || (i < nseg - 1 && j === 0 ? hex('a') : '0'.repeat(64)));
    if (shas.every((s) => s === '0'.repeat(64))) { segments.push(null); continue; }
    const body = segment(shas);
    objs.set(`maps/${sha256(body)}`, body);
    segments.push(sha256(body));
  }
  const image = encodeImageJson({ v: 1, blockSize: BLOCK_SIZE, sizeBytes, segmentBlocks: SEGMENT_BLOCKS, segments, fs: { type: 'ext4', blockSize: 4096, uuid: 'u-1' }, nonZeroBlocks: 7 });
  objs.set('src/image.json', image);
  const io: GrowIO = {
    image: async () => objs.get('src/image.json') ?? null,
    segment: async (s) => objs.get(`maps/${s}`) ?? null,
    putSegment: async (s, b) => { objs.set(`maps/${s}`, b); },
    putImage: async (b) => { objs.set('dst/image.json', b); },
  };
  return { objs, io, imageSha: sha256(image), segments };
}

describe('encodeImageJson', () => {
  test('is the contract canonical form (vold ImageDesc.Canonical, pinned in image_canonical_test.go)', () => {
    const out = new TextDecoder().decode(encodeImageJson({
      v: 1, blockSize: 1048576, sizeBytes: 8589934592, segmentBlocks: 4096,
      segments: [hex('b'), null], fs: { uuid: 'x', type: 'ext4', blockSize: 4096 }, nonZeroBlocks: 3,
    }));
    expect(out).toBe(`{"v":1,"blockSize":1048576,"sizeBytes":8589934592,"segmentBlocks":4096,"segments":["${hex('b')}",null],"fs":{"type":"ext4","blockSize":4096,"uuid":"x"},"nonZeroBlocks":3}`);
  });
});

describe('padMapSegment', () => {
  test('appends holes and keeps every named block', () => {
    const padded = padMapSegment(segment([hex('1'), '0'.repeat(64), hex('2')]), 5);
    expect(Buffer.from(padded).readUInt32LE(8)).toBe(5);
    expect(padded.length).toBe(12 + 5 * 32);
    expect(parseMapSegment(padded)).toEqual([hex('1'), hex('2')]);
  });
  test('never shrinks', () => {
    expect(() => padMapSegment(segment([hex('1'), hex('2')]), 1)).toThrow('cannot pad');
  });
});

describe('growImage', () => {
  test('10 GiB -> 100 GiB: same blocks, holes after, only the short last segment re-encoded', async () => {
    const s = store(10 * GIB, { 0: hex('c'), 2047: hex('d') });
    const got = await growImage(s.io, s.imageSha, 100 * GIB);
    expect(got!.sizeBytes).toBe(100 * GIB);
    const raw = s.objs.get('dst/image.json')!;
    expect(got!.imageSha).toBe(sha256(raw));
    const d = parseImageJson(raw);
    expect(d.sizeBytes).toBe(100 * GIB);
    expect(d.segments.length).toBe(25);
    expect(d.segments.slice(0, 2)).toEqual(s.segments.slice(0, 2)); // full segments are shared as they are
    expect(d.segments.slice(3)).toEqual(Array(22).fill(null));
    expect(d.segments[2]).not.toBe(s.segments[2]);
    const last = s.objs.get(`maps/${d.segments[2]}`)!;
    expect(Buffer.from(last).readUInt32LE(8)).toBe(SEGMENT_BLOCKS);
    expect(parseMapSegment(last)).toEqual([hex('c'), hex('d')]);
    expect(d.nonZeroBlocks).toBe(7);
    expect(d.fs).toEqual({ type: 'ext4', blockSize: 4096, uuid: 'u-1' });
  });

  test('a size that ends on a segment boundary writes no segment', async () => {
    const s = store(8 * GIB, {});
    const before = s.objs.size;
    const got = await growImage(s.io, s.imageSha, 12 * GIB);
    expect(s.objs.size).toBe(before + 1); // image.json only
    expect(parseImageJson(s.objs.get('dst/image.json')!).segments).toEqual([...s.segments, null]);
    expect(got!.sizeBytes).toBe(12 * GIB);
  });

  test('an all-hole short last segment stays null', async () => {
    const s = store(10 * GIB, {});
    expect(s.segments[2]).toBeNull();
    await growImage(s.io, s.imageSha, 20 * GIB);
    expect(parseImageJson(s.objs.get('dst/image.json')!).segments.slice(2)).toEqual([null, null, null]);
  });

  test('never shrinks: a source at or above the target is left to the plain copy', async () => {
    const s = store(10 * GIB, { 0: hex('c') });
    expect(await growImage(s.io, s.imageSha, 10 * GIB)).toBeNull();
    expect(await growImage(s.io, s.imageSha, 5 * GIB)).toBeNull();
    expect(s.objs.has('dst/image.json')).toBe(false);
  });

  test('refuses a source image that does not hash to the commit', async () => {
    const s = store(10 * GIB, { 0: hex('c') });
    await expect(growImage(s.io, hex('e'), 100 * GIB)).rejects.toThrow('hashes to');
  });

  test('refuses a last segment that fails verification', async () => {
    const s = store(10 * GIB, { 0: hex('c') });
    s.objs.set(`maps/${s.segments[2]}`, segment([hex('f')]));
    await expect(growImage(s.io, s.imageSha, 100 * GIB)).rejects.toThrow('failed verification');
    expect(s.objs.has('dst/image.json')).toBe(false);
  });
});
