// Growing a volume's image to a bigger size class.
//
// Two callers. A fork is made at least at the size a new volume of its org
// gets (forkVolume). Any volume moves up one size class when a writable mount
// is prepared and its filesystem is past GROW_AT_FULLNESS (growTarget,
// service.ts growOnDemand), up to its org's volMaxGiB: the volume never has
// to be made big up front, so one that holds little keeps the small class's
// host costs (a mount's dirty bitmap, write sequence and image map all scale
// with the image size, not with the data).
//
// A fork used to take its source commit's size for good: a volume created
// when the org's limit was 10 GiB stayed 10 GiB through every fork, however
// far the limit rose since. A fork now gets a new image.json naming the same
// blocks in a bigger image: the new space is holes, so nothing is uploaded
// and the blocks stay shared with the source. Only the last map segment can
// change, when the old size ended inside it: it is re-encoded with holes
// appended. The guest grows its ext4 into the new space on its next writable
// mount (invm-agent vol.go growMountedFS); an agent that cannot leaves the
// filesystem at its old size on a bigger disk, which is what it had before.
// The image never shrinks.

import { createHash } from 'node:crypto';
import { BLOCK_SIZE, SEGMENT_BLOCKS, isImageSize, parseImageJson, type ImageDescriptor } from './format';
import { decodeEnvelope } from './s3';
import { VOL_GROW_MAX_GIB, VOL_SIZE_CLASSES_GIB } from '../config';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Blocks in segment i of an image of sizeBytes (the last may be short). */
export function segLen(sizeBytes: number, i: number): number {
  return Math.max(0, Math.min(SEGMENT_BLOCKS, sizeBytes / BLOCK_SIZE - i * SEGMENT_BLOCKS));
}

/**
 * image.json byte for byte as the contract fixes it (vold ImageDesc.Canonical):
 * this key order and no whitespace. imageSha is the sha256 of these bytes.
 */
export function encodeImageJson(d: ImageDescriptor): Uint8Array {
  const fs = (d.fs ?? {}) as { type?: string; blockSize?: number; uuid?: string };
  const fsJson = JSON.stringify({ type: fs.type || 'ext4', blockSize: fs.blockSize || 4096, uuid: fs.uuid ?? '' });
  const segs = d.segments.map((s) => (s === null ? 'null' : `"${s}"`)).join(',');
  return new TextEncoder().encode(
    `{"v":1,"blockSize":${d.blockSize},"sizeBytes":${d.sizeBytes},"segmentBlocks":${d.segmentBlocks},`
    + `"segments":[${segs}],"fs":${fsJson},"nonZeroBlocks":${d.nonZeroBlocks ?? 0}}`,
  );
}

/** A map segment ("PTVM" v1) with holes appended up to n blocks. */
export function padMapSegment(raw: Uint8Array, n: number): Uint8Array {
  const buf = Buffer.from(decodeEnvelope(raw));
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PTVM' || buf.readUInt16LE(4) !== 1) throw new Error('map segment: bad header');
  const have = buf.readUInt32LE(8);
  if (buf.length !== 12 + have * 32) throw new Error('map segment: truncated');
  if (n < have || n > SEGMENT_BLOCKS) throw new Error(`map segment: cannot pad ${have} blocks to ${n}`);
  const out = Buffer.alloc(12 + n * 32);
  buf.copy(out, 0, 0, 12 + have * 32);
  out.writeUInt32LE(n, 8);
  return new Uint8Array(out);
}

export type GrowIO = {
  /** The source commit's image.json. */
  image(): Promise<Uint8Array | null>;
  /** A map segment by sha, wherever a reader of the source finds it (org, trash, _platform). */
  segment(sha: string): Promise<Uint8Array | null>;
  putSegment(sha: string, body: Uint8Array): Promise<void>;
  putImage(body: Uint8Array): Promise<void>;
};

/**
 * Write a grown image.json for a fork: the source image (which must hash to
 * imageSha) at toBytes. Null when the source is already at least that big:
 * the caller copies image.json as it is. The new segment, if any, is written
 * before image.json, so a reader that finds the image finds what it names.
 */
export async function growImage(io: GrowIO, imageSha: string, toBytes: number): Promise<{ imageSha: string; sizeBytes: number } | null> {
  if (!isImageSize(toBytes)) throw new Error(`grow: bad size ${toBytes}`);
  const raw = await io.image();
  if (!raw) throw new Error(`grow: image.json ${imageSha} not found`);
  if (sha256(raw) !== imageSha) throw new Error(`grow: image.json hashes to ${sha256(raw)}, want ${imageSha}`);
  const d = parseImageJson(raw);
  if (d.blockSize !== BLOCK_SIZE || d.segmentBlocks !== SEGMENT_BLOCKS || d.sizeBytes % BLOCK_SIZE !== 0) throw new Error('grow: unsupported image geometry');
  if (d.sizeBytes >= toBytes) return null;
  const nseg = Math.ceil(toBytes / BLOCK_SIZE / SEGMENT_BLOCKS);
  const segments = [...d.segments, ...Array<string | null>(nseg - d.segments.length).fill(null)];
  const last = d.segments.length - 1;
  const sha = last >= 0 ? d.segments[last] : null;
  if (sha && segLen(d.sizeBytes, last) < segLen(toBytes, last)) {
    const body = await io.segment(sha);
    if (!body) throw new Error(`grow: map segment ${sha} not found`);
    if (sha256(decodeEnvelope(body)) !== sha) throw new Error(`grow: map segment ${sha} failed verification`);
    const padded = padMapSegment(body, segLen(toBytes, last));
    const next = sha256(padded);
    await io.putSegment(next, padded);
    segments[last] = next;
  }
  const out = encodeImageJson({ ...d, sizeBytes: toBytes, segments });
  await io.putImage(out);
  return { imageSha: sha256(out), sizeBytes: toBytes };
}

const GIB = 1024 ** 3;

/**
 * How full a filesystem may be when a writable mount of it is prepared
 * before its volume moves up a class. A mount cannot grow while it runs (a
 * ublk device keeps its size, diskGrow.ts), so the free space at mount is
 * all one session gets: at half full the next class (at least twice the
 * size) leaves the session at least three quarters of the new size free, and
 * a volume below it still has half its class free. One step is always
 * enough: the next class is at least twice the size, so a volume at the
 * threshold lands at or below a quarter full.
 */
export const GROW_AT_FULLNESS = 0.5;
/** Bytes per inode in a volume's ext4 (pt-volfs mkfs -i 16384); a grown filesystem keeps its ratio. */
export const BYTES_PER_INODE = 16 * 1024;

/**
 * The size (bytes) a volume should move to, or null to stay. Fullness is the
 * larger of data over size and files over inodes, both from the head commit
 * (volumes.logical_bytes and file_count): a tree of many small files runs
 * out of inodes long before bytes. The next class above the current size, if
 * it is within the org's ceiling. Never smaller: a volume above its ceiling
 * (an override lowered since) keeps its size.
 */
export function growTarget(v: { sizeBytes: number; logicalBytes: number; fileCount: number }, ceilingGiB: number): number | null {
  const size = Number(v.sizeBytes);
  if (!(size > 0)) return null;
  const full = Math.max(Number(v.logicalBytes) / size, Number(v.fileCount) / (size / BYTES_PER_INODE));
  if (!(full >= GROW_AT_FULLNESS)) return null;
  // Only within VOL_GROW_MAX_GIB: a class past it is made at its size, never grown into.
  const next = VOL_SIZE_CLASSES_GIB.find((c) => c * GIB > size);
  return next !== undefined && next <= Math.min(ceilingGiB, VOL_GROW_MAX_GIB) ? next * GIB : null;
}

/** The most of a class a conversion to block may fill: past it the volume is too large to convert. */
export const CONVERT_MAX_FULLNESS = 0.9;

/**
 * The size class (GiB) to hold `bytes` in `files` as a block volume, from
 * `fromGiB` up to `ceilingGiB`: the first one a mount would not grow out of
 * at once (below GROW_AT_FULLNESS), else the ceiling while it is below
 * CONVERT_MAX_FULLNESS, else null (too large for a block volume of this org).
 * Fullness as growTarget counts it: bytes over size, or files over inodes.
 */
export function classFor(bytes: number, files: number, fromGiB: number, ceilingGiB: number): number | null {
  const full = (gib: number) => Math.max(bytes / (gib * GIB), files / ((gib * GIB) / BYTES_PER_INODE));
  const classes = VOL_SIZE_CLASSES_GIB.filter((c) => c >= fromGiB && c <= ceilingGiB);
  const roomy = classes.find((c) => full(c) < GROW_AT_FULLNESS);
  if (roomy !== undefined) return roomy;
  const top = classes[classes.length - 1];
  return top !== undefined && full(top) < CONVERT_MAX_FULLNESS ? top : null;
}
