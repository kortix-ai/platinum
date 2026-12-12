// The chunk filters' snapshot as a file (vol/chunkFilter.ts, SnapshotStore).
//
// Layout: 'PTCF', format version (u32), header length (u32), the header as
// JSON padded with spaces to a multiple of 4, then every org's Bloom layers
// as little-endian u32 words, in header order. The header names each layer's
// word count, so the data's size is known before a byte of it is read.
// Written to a temporary name and renamed, so a reader sees a whole file or
// the previous one; a crash mid-write leaves only the temporary.
//
// Blue and green share the unit's state directory, so whichever colour saved
// last is what the next start reads. The file name carries the format and a
// tag of the database it was read from: a control plane pointed at another
// database never starts from this one's shas, and a colour of another format
// (format 1 held sorted prefixes) neither reads nor replaces this one's file.
import { createHash } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FilterSnapshot, SnapshotStore } from './chunkFilter';

const MAGIC = 0x46435450; // 'PTCF' read as a little-endian u32
const VERSION = 2;
/** A header past this is not one this code wrote. */
const MAX_HEADER = 1 << 20;

type Header = { passAt: number; pages: number; orgs: Array<{ id: string; layers: Array<{ k: number; cap: number; n: number; words: number }> }> };

export function encodeHeader(s: FilterSnapshot): Buffer {
  const h: Header = {
    passAt: s.passAt,
    pages: s.pages,
    orgs: s.orgs.map((o) => ({ id: o.id, layers: o.layers.map((l) => ({ k: l.k, cap: l.cap, n: l.n, words: l.bits.length })) })),
  };
  let json = JSON.stringify(h);
  const pad = (4 - ((12 + Buffer.byteLength(json)) % 4)) % 4;
  json += ' '.repeat(pad);
  const body = Buffer.from(json);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(MAGIC, 0);
  head.writeUInt32LE(VERSION, 4);
  head.writeUInt32LE(body.length, 8);
  return Buffer.concat([head, body]);
}

/** The snapshot in `buf`, or a reason it is not one. */
export function decode(buf: Buffer): FilterSnapshot | string {
  if (buf.length < 12) return 'shorter than its header';
  if (buf.readUInt32LE(0) !== MAGIC) return 'not a chunk filter snapshot';
  if (buf.readUInt32LE(4) !== VERSION) return `format ${buf.readUInt32LE(4)}, not ${VERSION}`;
  const hlen = buf.readUInt32LE(8);
  if (hlen > MAX_HEADER || 12 + hlen > buf.length || (12 + hlen) % 4 !== 0) return 'header length out of range';
  let h: Header;
  try { h = JSON.parse(buf.subarray(12, 12 + hlen).toString('utf8')); } catch { return 'header is not JSON'; }
  if (!h || !Array.isArray(h.orgs)) return 'header has no org list';
  let total = 0;
  for (const o of h.orgs) {
    if (typeof o?.id !== 'string' || !Array.isArray(o.layers) || !o.layers.length) return 'an org has no layers';
    for (const l of o.layers) {
      if (!Number.isInteger(l?.words) || l.words < 0) return 'a layer length is not a count';
      total += l.words;
    }
  }
  const at = 12 + hlen;
  if (buf.length !== at + total * 4) return `holds ${buf.length - at} data bytes, the header names ${total * 4}`;
  // Views need 4-byte alignment in the underlying buffer: copy when it has none.
  const ab = buf.byteOffset % 4 === 0 ? buf.buffer : new Uint8Array(buf).buffer;
  let off = (buf.byteOffset % 4 === 0 ? buf.byteOffset : 0) + at;
  const orgs = h.orgs.map((o) => ({
    id: o.id,
    layers: o.layers.map((l) => {
      const bits = new Uint32Array(ab, off, l.words);
      off += l.words * 4;
      return { k: Number(l.k), cap: Number(l.cap), n: Number(l.n), bits };
    }),
  }));
  return { passAt: Number(h.passAt), pages: Number(h.pages), orgs };
}

/** A tag of the database a snapshot was read from: host, port and database name, never the password. */
export function databaseTag(url: string): string {
  let ident = url;
  try { const u = new URL(url); ident = `${u.username}@${u.hostname}:${u.port}${u.pathname}`; } catch { /* the raw string, hashed */ }
  return createHash('sha256').update(ident).digest('hex').slice(0, 16);
}

/** The snapshot file in `dir` for the database at `url`. */
export function fileSnapshotStore(dir: string, url: string, log: (m: string) => void = (m) => console.warn(m), name = 'chunk-filter'): SnapshotStore {
  const path = join(dir, `${name}.v${VERSION}.${databaseTag(url)}.bin`);
  return {
    async load() {
      let buf: Buffer;
      try { buf = await readFile(path); } catch (err: any) {
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
      const s = decode(buf);
      if (typeof s === 'string') { log(`[vol] chunk filter snapshot ${path} ignored: ${s}`); return null; }
      return s;
    },
    async save(s) {
      const tmp = `${path}.${process.pid}.tmp`;
      const fh = await open(tmp, 'w', 0o600);
      try {
        await fh.write(encodeHeader(s));
        for (const o of s.orgs) {
          for (const l of o.layers) if (l.bits.length) await fh.write(new Uint8Array(l.bits.buffer, l.bits.byteOffset, l.bits.byteLength));
        }
        await fh.sync();
      } catch (err) {
        await fh.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await fh.close();
      await rename(tmp, path);
    },
  };
}
