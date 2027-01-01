// Encoders for the formats lib/formats.ts parses (the inverse, for tests and
// for the e2e seed only). Layouts follow apps/api/src/vol/format.ts.
import { createHash } from 'node:crypto';
import { encodeEnvelope } from '../lib/formats.ts';

export const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const shaBytes = (hex: string) => Buffer.from(hex, 'hex');

function header(magic: string, size: number): Buffer {
  const b = Buffer.alloc(size);
  b.write(magic, 0, 'latin1');
  b.writeUInt16LE(1, 4); // version
  return b;
}

/** "PTVM": magic, u16 version, u16 flags, u32 n, n x 32-byte sha (zero = hole). */
export function encodeMapSegment(shas: (string | null)[]): Uint8Array {
  const b = header('PTVM', 12 + shas.length * 32);
  b.writeUInt32LE(shas.length, 8);
  shas.forEach((s, i) => { if (s) shaBytes(s).copy(b, 12 + i * 32); });
  return b;
}

/** "PTVI": magic, version, u64 entries, u32 pages {u16 kl, key, sha, u32}, u32 inoPages {u64, sha}. */
export function encodeIndexRoot(pages: string[], inoPages: string[], entryCount = pages.length * 10): Uint8Array {
  const parts: Buffer[] = [];
  const h = header('PTVI', 8); parts.push(h);
  const ec = Buffer.alloc(12); ec.writeBigUInt64LE(BigInt(entryCount), 0); ec.writeUInt32LE(pages.length, 8); parts.push(ec);
  pages.forEach((p, i) => {
    const key = Buffer.from(`k${i}`);
    const e = Buffer.alloc(2 + key.length + 32 + 4);
    e.writeUInt16LE(key.length, 0); key.copy(e, 2); shaBytes(p).copy(e, 2 + key.length); e.writeUInt32LE(i, 2 + key.length + 32);
    parts.push(e);
  });
  const ic = Buffer.alloc(4); ic.writeUInt32LE(inoPages.length, 0); parts.push(ic);
  inoPages.forEach((p, i) => { const e = Buffer.alloc(40); e.writeBigUInt64LE(BigInt(i), 0); shaBytes(p).copy(e, 8); parts.push(e); });
  return Buffer.concat(parts);
}

/** "PTVR": magic, u16 version, u16 flags, u32 nPacks, packs, u32 nChunks (0 here). */
export function encodeRecipe(packs: string[]): Uint8Array {
  const b = header('PTVR', 12 + packs.length * 32 + 4);
  b.writeUInt32LE(packs.length, 8);
  packs.forEach((p, i) => shaBytes(p).copy(b, 12 + i * 32));
  return b;
}

export function imageJson(segments: (string | null)[], sizeBytes = segments.length * 4096 * 1048576): Uint8Array {
  return encodeEnvelope(new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes, segmentBlocks: 4096, segments })));
}

export function casManifest(chunks: string[], chunkSize: number, totalSize: number) {
  return { version: 1, chunkSize, totalSize, chunkCount: chunks.length, hashAlgo: 'sha256', chunks };
}
