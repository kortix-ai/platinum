// The object formats restore-drill reads to follow references from a DB row
// down to content objects. Ported, read-only, from:
//   hosts/host-agent/internal/cas/manifest.go        (CAS manifest JSON)
//   hosts/host-agent/internal/cas/materialize.go     (chunkKeyPrefixFromManifest)
//   apps/api/src/vol/s3.ts decodeEnvelope            (CA 5F 00 02 + zstd)
//   apps/api/src/vol/format.ts                       (image.json, PTVM, PTVI, PTVR)
//   apps/api/src/vol/s3.ts commitDir, objKey         (volume key layout)

export const ENVELOPE = [0xca, 0x5f, 0x00, 0x02];

/** v2 envelope (magic + zstd frame) -> raw bytes; anything else is raw v1. */
export function decodeEnvelope(blob: Uint8Array): Uint8Array {
  if (blob.length >= 4 && ENVELOPE.every((b, i) => blob[i] === b)) {
    return new Uint8Array(Bun.zstdDecompressSync(blob.subarray(4)));
  }
  return blob;
}
export function encodeEnvelope(raw: Uint8Array): Uint8Array {
  const z = Bun.zstdCompressSync(raw);
  const out = new Uint8Array(4 + z.length);
  out.set(ENVELOPE, 0); out.set(z, 4);
  return out;
}

// ---------------------------------------------------------------- CAS manifests

export type CasManifest = { version: number; chunkSize: number; totalSize: number; chunkCount: number; hashAlgo: string; chunks: string[] };

export function parseCasManifest(body: Uint8Array): CasManifest {
  const m = JSON.parse(new TextDecoder().decode(body)) as CasManifest;
  if (m.version !== 1) throw new Error(`manifest: unsupported version ${m.version}`);
  if (!(m.chunkSize > 0)) throw new Error(`manifest: invalid chunkSize ${m.chunkSize}`);
  if (m.hashAlgo !== 'sha256') throw new Error(`manifest: unsupported hashAlgo ${m.hashAlgo}`);
  if (!(m.totalSize >= 0)) throw new Error(`manifest: invalid totalSize ${m.totalSize}`);
  const expected = Math.ceil(m.totalSize / m.chunkSize);
  if (expected !== m.chunkCount) throw new Error(`manifest: chunkCount ${m.chunkCount} != ceil(totalSize/chunkSize) ${expected}`);
  if (!Array.isArray(m.chunks) || m.chunks.length !== m.chunkCount) throw new Error('manifest: chunks length != chunkCount');
  for (const s of m.chunks) if (!/^[0-9a-f]{64}$/.test(s)) throw new Error('manifest: bad chunk sha');
  return m;
}

/**
 * The bucket prefix chunks of a manifest live under: anchored on the
 * templates/ or vms/ namespace (generation manifests sit several levels
 * below vms/), else three components up from ".../templates/<id>/manifest.json".
 */
export function chunkPrefixFromManifestKey(manifestKey: string): string {
  const clean = manifestKey.replace(/^\/+/, '');
  for (const ns of ['templates', 'vms']) {
    if (clean.startsWith(`${ns}/`)) return '';
    const idx = clean.indexOf(`/${ns}/`);
    if (idx >= 0) return clean.slice(0, idx);
  }
  const parts = clean.split('/');
  return parts.length > 3 ? parts.slice(0, -3).join('/') : '';
}

export const chunkKey = (prefix: string, sha: string) => `${prefix ? `${prefix}/` : ''}chunks/${sha.slice(0, 2)}/${sha}`;

// ---------------------------------------------------------------- volumes

export type ObjKind = 'blocks' | 'maps' | 'idx' | 'recipes' | 'packs';
export const volRoot = (prefix: string) => (prefix ? `${prefix}/vol/` : 'vol/');
export const commitDir = (prefix: string, org: string, volumeId: string, commitId: string) => `${volRoot(prefix)}${org}/${volumeId}/commits/${commitId}/`;
export const objKey = (prefix: string, org: string, kind: ObjKind, sha: string) => `${volRoot(prefix)}${org}/${kind}/${sha.slice(0, 2)}/${sha}`;
export const PLATFORM_ORG = '_platform';

const ZERO_SHA = '0'.repeat(64);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export type ImageDescriptor = { v: 1; blockSize: number; sizeBytes: number; segmentBlocks: number; segments: (string | null)[] };

export function parseImageJson(raw: Uint8Array): ImageDescriptor {
  const d = JSON.parse(new TextDecoder().decode(decodeEnvelope(raw)));
  if (!d || d.v !== 1 || !Array.isArray(d.segments)) throw new Error('image.json: unsupported format');
  for (const s of d.segments) if (s !== null && (typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s))) throw new Error('image.json: bad segment sha');
  return d as ImageDescriptor;
}

function expectMagic(buf: Uint8Array, magic: string, what: string) {
  if (buf.length < 8 || new TextDecoder().decode(buf.subarray(0, 4)) !== magic) throw new Error(`${what}: bad magic`);
  const v = buf[4]! | (buf[5]! << 8);
  if (v !== 1) throw new Error(`${what}: unsupported version ${v}`);
}

/** Block shas of a map segment ("PTVM"), holes skipped. */
export function parseMapSegment(raw: Uint8Array): string[] {
  const buf = decodeEnvelope(raw);
  expectMagic(buf, 'PTVM', 'map segment');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = dv.getUint32(8, true);
  if (n > 4096 || buf.length < 12 + n * 32) throw new Error('map segment: truncated');
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const sha = hex(buf.subarray(12 + i * 32, 12 + (i + 1) * 32));
    if (sha !== ZERO_SHA) out.push(sha);
  }
  return out;
}

/** Page and ino-page shas of an index root ("PTVI"). */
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

/** The packs a format 2 recipe ("PTVR") names. */
export function parseRecipePacks(raw: Uint8Array): string[] {
  const buf = Buffer.from(decodeEnvelope(raw));
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PTVR') throw new Error('recipe: bad magic');
  if (buf.readUInt16LE(4) !== 1) throw new Error(`recipe: unsupported version ${buf.readUInt16LE(4)}`);
  const n = buf.readUInt32LE(8);
  if (n > 4096 || 12 + n * 32 > buf.length) throw new Error('recipe: truncated');
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(buf.toString('hex', 12 + i * 32, 12 + (i + 1) * 32));
  return out;
}
