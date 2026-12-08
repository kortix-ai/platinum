// The S3 flexible checksums a request may carry (x-amz-checksum-<algo>, as a
// header or an aws-chunked trailer), computed as the body streams. S3 clients
// send one on every PutObject and UploadPart by default (CRC32 unless told
// otherwise), and some read it back on HEAD with x-amz-checksum-mode: ENABLED.
// A value is base64 of the big-endian digest, as S3 spells it.
//
// CRC64NVME is not computed here: a request naming it is answered without
// checking it, and nothing about it is stored (vol/s3Objects.ts).
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';

export const CHECKSUM_ALGOS = ['crc32', 'crc32c', 'sha1', 'sha256'] as const;
export type ChecksumAlgo = (typeof CHECKSUM_ALGOS)[number];
export const isChecksumAlgo = (a: string): a is ChecksumAlgo => (CHECKSUM_ALGOS as readonly string[]).includes(a);

// CRC32C (Castagnoli, reflected 0x82F63B78), slicing by 8.
const C_TABLES: Uint32Array[] = (() => {
  const t = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[0]![i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    for (let s = 1; s < 8; s++) t[s]![i] = (t[s - 1]![i]! >>> 8) ^ t[0]![t[s - 1]![i]! & 0xff]!;
  }
  return t;
})();

/** CRC32C of `b`, continuing from `crc` (0 to start). Pure. */
export function crc32c(b: Uint8Array, crc = 0): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = C_TABLES as [Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array];
  let c = ~crc >>> 0;
  let i = 0;
  const n = b.byteLength;
  for (; i + 8 <= n; i += 8) {
    const lo = (c ^ (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24))) >>> 0;
    c = t7[lo & 0xff]! ^ t6[(lo >>> 8) & 0xff]! ^ t5[(lo >>> 16) & 0xff]! ^ t4[lo >>> 24]!
      ^ t3[b[i + 4]!]! ^ t2[b[i + 5]!]! ^ t1[b[i + 6]!]! ^ t0[b[i + 7]!]!;
  }
  for (; i < n; i++) c = t0[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

const be32 = (n: number) => { const o = Buffer.alloc(4); o.writeUInt32BE(n >>> 0); return o.toString('base64'); };

/** One running checksum. */
export function checksummer(algo: ChecksumAlgo): { update(b: Uint8Array): void; digest(): string } {
  if (algo === 'sha1' || algo === 'sha256') {
    const h = createHash(algo);
    return { update: (b) => { h.update(b); }, digest: () => h.digest('base64') };
  }
  let c = 0;
  const step = algo === 'crc32' ? (b: Uint8Array) => (zlib as any).crc32(b, c) as number : (b: Uint8Array) => crc32c(b, c);
  return { update: (b) => { c = step(b); }, digest: () => be32(c) };
}

/** The checksum of whole bytes. Pure. */
export function checksumOf(algo: ChecksumAlgo, b: Uint8Array): string {
  const s = checksummer(algo);
  s.update(b);
  return s.digest();
}

/** A well-formed base64 value for `algo` (its digest's length), or false. Pure. */
export function checksumShapeOk(algo: ChecksumAlgo, v: string): boolean {
  const len = algo === 'sha256' ? 32 : algo === 'sha1' ? 20 : 4;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false;
  return Buffer.from(v, 'base64').byteLength === len && Buffer.from(v, 'base64').toString('base64') === v;
}

/**
 * The checksum of a multipart object as S3 composes it: the algorithm over
 * the parts' raw digests in order, then "-<parts>". Pure.
 */
export function compositeChecksum(algo: ChecksumAlgo, parts: string[]): string {
  const s = checksummer(algo);
  for (const p of parts) s.update(Buffer.from(p, 'base64'));
  return `${s.digest()}-${parts.length}`;
}
