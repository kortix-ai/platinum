// Inline commit metadata is rehashed before the CP holds it: a host must never
// get bytes stored (and later written to S3) under a name they do not hash to,
// or an image.json / index.bin that is not the commit's own.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { verifyInlineMeta, MetaRejected, META_INLINE_MAX_BYTES } from './meta';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

function mapSegment(blocks: string[]): Uint8Array {
  const buf = Buffer.alloc(12 + blocks.length * 32);
  buf.write('PTVM', 0); buf.writeUInt16LE(1, 4); buf.writeUInt16LE(0, 6); buf.writeUInt32LE(blocks.length, 8);
  blocks.forEach((b, i) => Buffer.from(b, 'hex').copy(buf, 12 + i * 32));
  return new Uint8Array(buf);
}
function indexRoot(): Uint8Array {
  const buf = Buffer.alloc(24);
  buf.write('PTVI', 0); buf.writeUInt16LE(1, 4); buf.writeBigUInt64LE(0n, 8); buf.writeUInt32LE(0, 16); buf.writeUInt32LE(0, 20);
  return new Uint8Array(buf);
}
function page(): Uint8Array {
  const buf = Buffer.alloc(10);
  buf.write('PTVP', 0); buf.writeUInt16LE(1, 4); buf.writeUInt32LE(0, 6);
  return new Uint8Array(buf);
}

const map = mapSegment(['ab'.repeat(32)]);
const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1048576, segmentBlocks: 4096, segments: [sha(map)], nonZeroBlocks: 1 }));
const index = indexRoot();
const pg = page();
const commit = { imageSha: sha(image), indexSha: sha(index) };
const entry = (kind: string, body: Uint8Array, name = sha(body)) => ({ kind, sha: name, body: b64(body) });

describe('inline commit metadata', () => {
  test('a well-formed set is accepted, duplicates collapse', () => {
    const out = verifyInlineMeta([entry('image', image), entry('index', index), entry('maps', map), entry('idx', pg), entry('idx', pg)], commit);
    expect(out.map((e) => e.kind)).toEqual(['image', 'index', 'maps', 'idx']);
    expect(Buffer.from(out[0]!.body).equals(Buffer.from(image))).toBe(true);
  });

  const rejects: Array<[string, () => unknown]> = [
    ['a body that does not hash to its sha', () => verifyInlineMeta([entry('maps', map, sha(pg))], commit)],
    ['an image.json that is not the commit\'s', () => verifyInlineMeta([entry('image', image)], { ...commit, imageSha: sha(index) })],
    ['an index.bin that is not the commit\'s', () => verifyInlineMeta([entry('index', index)], { ...commit, indexSha: sha(image) })],
    ['a map segment that does not parse', () => verifyInlineMeta([entry('maps', pg)], commit)],
    ['an index page with the wrong magic', () => verifyInlineMeta([entry('idx', map)], commit)],
    ['an unknown kind', () => verifyInlineMeta([entry('blocks', map)], commit)],
    ['more than the byte budget', () => {
      const big = new Uint8Array(META_INLINE_MAX_BYTES + 1);
      big.set(new TextEncoder().encode('PTVP'), 0); big[4] = 1;
      return verifyInlineMeta([entry('idx', big)], commit);
    }],
  ];
  for (const [what, fn] of rejects) {
    test(`refused: ${what}`, () => { expect(fn).toThrow(MetaRejected); });
  }
});
