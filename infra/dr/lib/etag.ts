// ETag shapes and multipart layouts.
//
// A single-PUT object's ETag is the hex MD5 of its bytes. A multipart
// object's ETag is md5(concat(md5(part_i)))-N: only the part COUNT is visible,
// so reproducing it needs the exact part boundaries. dr-sync asks the source
// for them (HEAD ?partNumber=i returns that part's length, S3 and MinIO
// answer it); when a store does not, it falls back to the part sizes known
// writers use (the s3-migrate differ's candidate list: 64 MiB minio-go /
// host agent, 5 MiB Bun S3Client and aws-sdk lib-storage, 8 MiB aws cli, ...).
// A guessed layout is proven by computing the composite ETag of what was
// uploaded before completing the upload.
import { createHash } from 'node:crypto';

const MiB = 1024 * 1024;
export const PART_CANDIDATES_MIB = [64, 5, 8, 16, 10, 15, 32, 100, 128, 6, 7, 12, 20, 25, 50, 256, 512];
export const MAX_PARTS = 10_000;
export const MIN_PART = 5 * MiB;

export type EtagShape = { kind: 'md5'; md5: string } | { kind: 'multipart'; parts: number } | { kind: 'other' };

export function etagShape(etag: string): EtagShape {
  const m = /^([0-9a-f]{32})(?:-(\d+))?$/.exec(etag);
  if (!m) return { kind: 'other' };
  if (m[2] === undefined) return { kind: 'md5', md5: m[1]! };
  const n = Number(m[2]);
  return n >= 1 && n <= MAX_PARTS ? { kind: 'multipart', parts: n } : { kind: 'other' };
}

/** Part lengths of `size` bytes cut at `partSize` (the last part shorter). */
export function uniformLayout(size: number, partSize: number): number[] {
  if (partSize <= 0) throw new Error('part size must be > 0');
  if (size === 0) return [0];
  const out: number[] = [];
  for (let off = 0; off < size; off += partSize) out.push(Math.min(partSize, size - off));
  return out;
}

/**
 * Candidate uniform part sizes giving exactly `parts` parts for `size`
 * bytes, most likely first; at most `limit`.
 */
export function candidatePartSizes(size: number, parts: number, limit = 3): number[] {
  const out: number[] = [];
  const ok = (p: number) => p > 0 && Math.max(1, Math.ceil(size / p)) === parts && !out.includes(p);
  for (const mib of PART_CANDIDATES_MIB) { if (ok(mib * MiB)) out.push(mib * MiB); if (out.length >= limit) return out; }
  // Integer-MiB sizes near size/parts.
  const lo = Math.ceil(size / parts / MiB);
  for (let p = Math.max(1, lo); p <= lo + 2; p++) { if (ok(p * MiB)) out.push(p * MiB); if (out.length >= limit) return out; }
  // The exact byte size that a writer cutting at size/parts would use.
  const exact = Math.ceil(size / parts);
  if (ok(exact)) out.push(exact);
  return out.slice(0, limit);
}

/**
 * The layout from a HEAD ?partNumber=1 answer: uniform when part 1's length
 * and the part count explain the size, else null (ask every part).
 */
export function layoutFromFirstPart(size: number, parts: number, firstLen: number): number[] | null {
  if (parts === 1) return firstLen === size ? [size] : null;
  if (firstLen <= 0 || firstLen >= size) return null;
  const last = size - (parts - 1) * firstLen;
  if (last <= 0 || last > firstLen) return null;
  return [...Array(parts - 1).fill(firstLen), last];
}

export const md5hex = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
export const hexToB64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');

/** The multipart ETag of parts whose MD5s (hex) are given. */
export function multipartEtag(partMd5s: string[]): string {
  const h = createHash('md5');
  for (const m of partMd5s) h.update(Buffer.from(m, 'hex'));
  return `${h.digest('hex')}-${partMd5s.length}`;
}
