// The binary and JSON formats of contract section 3, as far as the control
// plane reads or writes them. The CP never reads file content: it reads
// image.json and the map segments / index roots only to compute the set of
// objects a commit references (GC), and writes commit.json and tags.json.

import { decodeEnvelope } from './s3';

export const BLOCK_SIZE = 1_048_576;
export const SEGMENT_BLOCKS = 4096;
/**
 * Whether n is an image size in bytes: a whole number of blocks, 0 allowed
 * when zeroOk. Past 8 PiB a byte count is no safe integer, but a multiple of
 * BLOCK_SIZE stays exact as a number (and through JSON) far beyond the
 * largest ext4 filesystem (2^48 blocks of 4 KiB, 1 EiB), which bounds it here.
 */
export function isImageSize(n: number, zeroOk = false): boolean {
  return Number.isInteger(n) && n >= (zeroOk ? 0 : BLOCK_SIZE) && n <= 2 ** 60 && n % BLOCK_SIZE === 0;
}
const ZERO_SHA = '0'.repeat(64);

export type CommitRef = { commitId: string; imageSha: string; indexSha: string; sizeBytes: number; subPath?: string };

export type ImageDescriptor = {
  v: 1; blockSize: number; sizeBytes: number; segmentBlocks: number;
  segments: (string | null)[]; fs?: unknown; nonZeroBlocks?: number;
};

export function parseImageJson(raw: Uint8Array): ImageDescriptor {
  const text = new TextDecoder().decode(decodeEnvelope(raw));
  const d = JSON.parse(text);
  if (!d || d.v !== 1 || !Array.isArray(d.segments)) throw new Error('image.json: unsupported format');
  for (const s of d.segments) {
    if (s !== null && (typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s))) throw new Error('image.json: bad segment sha');
  }
  return d as ImageDescriptor;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function expectMagic(buf: Uint8Array, magic: string, what: string) {
  if (buf.length < 8 || new TextDecoder().decode(buf.subarray(0, 4)) !== magic) throw new Error(`${what}: bad magic`);
  const v = buf[4]! | (buf[5]! << 8);
  if (v !== 1) throw new Error(`${what}: unsupported version ${v}`);
}

/** Block shas of a map segment ("PTVM"). Holes (all-zero sha) are skipped. */
export function parseMapSegment(raw: Uint8Array): string[] {
  const buf = decodeEnvelope(raw);
  expectMagic(buf, 'PTVM', 'map segment');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = dv.getUint32(8, true);
  if (n > SEGMENT_BLOCKS || buf.length < 12 + n * 32) throw new Error('map segment: truncated');
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const sha = hex(buf.subarray(12 + i * 32, 12 + (i + 1) * 32));
    if (sha !== ZERO_SHA) out.push(sha);
  }
  return out;
}

/** parseMapSegment's shas as raw 32-byte records, holes skipped: no hex strings. */
export function mapSegmentRaw(raw: Uint8Array): Buffer {
  const buf = Buffer.from(decodeEnvelope(raw));
  expectMagic(buf, 'PTVM', 'map segment');
  const n = buf.readUInt32LE(8);
  if (n > SEGMENT_BLOCKS || buf.length < 12 + n * 32) throw new Error('map segment: truncated');
  const out = Buffer.allocUnsafe(n * 32);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const at = 12 + i * 32;
    let zero = true;
    for (let j = 0; j < 32; j++) if (buf[at + j]) { zero = false; break; }
    if (!zero) { buf.copy(out, m * 32, at, at + 32); m++; }
  }
  return out.subarray(0, m * 32);
}

/**
 * The packs a format 2 recipe ("PTVR", volimg/chunked.go) names, as raw
 * 32-byte records: what GC needs of it. Layout: magic, u16 version, u16
 * flags, u32 nPacks, nPacks x 32-byte sha, then the chunks and spans.
 */
export function recipePacksRaw(raw: Uint8Array): Buffer {
  const buf = Buffer.from(decodeEnvelope(raw));
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PTVR') throw new Error('recipe: bad magic');
  const v = buf.readUInt16LE(4);
  if (v !== 1) throw new Error(`recipe: unsupported version ${v}`);
  const n = buf.readUInt32LE(8);
  if (n > 4096 || 12 + n * 32 > buf.length) throw new Error('recipe: truncated');
  return buf.subarray(12, 12 + n * 32);
}

/**
 * A format 2 recipe's packs (as recipePacksRaw) and its chunks, each as a
 * 40-byte record: u32 raw length, u32 the chunk's share of its frame's stored
 * bytes (stored x raw / frameRaw), then the chunk's sha. After the pack
 * table: u32 nChunks, then per chunk sha(32) pack(u32) off(u64) stored(u32)
 * frameRaw(u32) at(u32) raw(u32) (volimg EncodeRecipe).
 */
export const CHUNK_REC = 40;
export function recipeRefsRaw(raw: Uint8Array): { packs: Buffer; chunks: Buffer } {
  const buf = Buffer.from(decodeEnvelope(raw));
  const packs = recipePacksRaw(buf);
  let at = 12 + packs.length;
  if (at + 4 > buf.length) throw new Error('recipe: truncated');
  const n = buf.readUInt32LE(at);
  at += 4;
  if (n > 4096 || at + n * 60 > buf.length) throw new Error('recipe: truncated');
  const chunks = Buffer.allocUnsafe(n * CHUNK_REC);
  for (let i = 0; i < n; i++, at += 60) {
    const rawLen = buf.readUInt32LE(at + 56);
    const stored = buf.readUInt32LE(at + 44);
    const frameRaw = buf.readUInt32LE(at + 48);
    // A chunk's frame is stored once however many chunks share it, so the
    // chunk carries its share. A frame that does not parse counts as raw.
    const share = frameRaw > 0 ? Math.min(Math.round((stored * rawLen) / frameRaw), rawLen) : rawLen;
    chunks.writeUInt32LE(rawLen, i * CHUNK_REC);
    chunks.writeUInt32LE(share, i * CHUNK_REC + 4);
    buf.copy(chunks, i * CHUNK_REC + 8, at, at + 32);
  }
  return { packs, chunks };
}

/** Page and ino-page shas named by an index root ("PTVI"). */
export function parseIndexRoot(raw: Uint8Array): { pages: string[]; inoPages: string[]; entryCount: number } {
  const buf = decodeEnvelope(raw);
  expectMagic(buf, 'PTVI', 'index root');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 8;
  const need = (n: number) => { if (off + n > buf.length) throw new Error('index root: truncated'); };
  need(12);
  const entryCount = Number(dv.getBigUint64(off, true)); off += 8;
  const pageCount = dv.getUint32(off, true); off += 4;
  const pages: string[] = [];
  for (let i = 0; i < pageCount; i++) {
    need(2); const kl = dv.getUint16(off, true); off += 2;
    need(kl + 36); off += kl;
    pages.push(hex(buf.subarray(off, off + 32))); off += 32;
    off += 4;
  }
  need(4);
  const inoCount = dv.getUint32(off, true); off += 4;
  const inoPages: string[] = [];
  for (let i = 0; i < inoCount; i++) {
    need(40); off += 8;
    inoPages.push(hex(buf.subarray(off, off + 32))); off += 32;
  }
  return { pages, inoPages, entryCount };
}

// ── commit.json ───────────────────────────────────────────────────────────

export type CommitRow = {
  id: string; volumeId: string; orgId: string; seq: number | null; onHead: boolean; kind: string;
  parentId: string | null; baseId: string | null; mergedFrom: string[];
  authorKind: string; authorId: string | null; sandboxId: string | null; mountId: string | null;
  onBehalfOf?: { kind: string; id: string; label: string } | null; message?: string | null;
  imageSha: string; indexSha: string | null; sizeBytes: number; logicalBytes: number; fileCount: number;
  stats: unknown; overwrittenCount: number; createdAt: Date | string;
};

/** RFC 3339 with microseconds and a Z, the form commit.json uses. */
function rfc3339Micro(d: Date | string): string {
  const iso = new Date(d).toISOString(); // ms precision
  return `${iso.slice(0, 23)}000Z`;
}

export function commitJson(c: CommitRow): string {
  const author: Record<string, unknown> = { kind: c.authorKind, id: c.authorId ?? c.sandboxId ?? null };
  if (c.mountId) author.mountId = c.mountId;
  return JSON.stringify({
    v: 1, volumeId: c.volumeId, orgId: c.orgId, commitId: c.id, seq: c.seq, onHead: c.onHead, kind: c.kind,
    parentId: c.parentId, baseId: c.baseId, mergedFrom: c.mergedFrom ?? [],
    image: { key: `commits/${c.id}/image.json`, sha: c.imageSha },
    // null: accepted without its index (ptxp-v2 P1); hostCommitIndexed
    // writes commit.json again once it lands.
    index: c.indexSha ? { key: `commits/${c.id}/index.bin`, sha: c.indexSha } : null,
    sizeBytes: c.sizeBytes, logicalBytes: c.logicalBytes, fileCount: c.fileCount, author,
    createdAt: rfc3339Micro(c.createdAt), stats: c.stats ?? {}, overwrittenCount: c.overwrittenCount ?? 0,
    // Only when the writer named them: every other commit.json stays as it was.
    ...(c.onBehalfOf ? { onBehalfOf: c.onBehalfOf } : {}),
    ...(c.message != null ? { message: c.message } : {}),
  });
}

export function tagsJson(tags: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(tags).sort()) sorted[k] = tags[k]!;
  return JSON.stringify({ v: 1, tags: sorted });
}
