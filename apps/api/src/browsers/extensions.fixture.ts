// Test fixtures for browsers/extensions.ts: a zip writer and CRX2/CRX3 wrappers, so tests build
// real archives byte by byte (including malformed ones) without a zip dependency.

import { createHash, generateKeyPairSync } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  data?: Buffer | string;
  /** 0 stored, 8 deflate (default), anything else written as given. */
  method?: number;
  /** General purpose flags (bit 0: encrypted). */
  flags?: number;
  /** A Unix mode in the external attributes (e.g. 0o120777 for a symlink). */
  unixMode?: number;
  /** Override the stated uncompressed size or CRC (a lying entry). */
  usize?: number;
  crc?: number;
}

/** A zip of `entries`; `count` overrides the directory's entry count (0xffff: a zip64 marker). */
export function makeZip(entries: ZipEntry[], opts: { count?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '');
    const method = e.method ?? 8;
    const body = method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name, 'utf8');
    const crc = e.crc ?? (Bun.hash.crc32(data) >>> 0);
    const usize = e.usize ?? data.length;
    const flags = (e.flags ?? 0) | 0x800;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.unixMode !== undefined ? (3 << 8) | 20 : 20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(usize, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(e.unixMode !== undefined ? (e.unixMode << 16) >>> 0 : 0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(opts.count ?? entries.length, 8); end.writeUInt16LE(opts.count ?? entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A manifest_version 3 extension's files: a content script that marks the page with its ID. */
export function probeExtension(over: Record<string, unknown> = {}, matches = ['http://*/*']): ZipEntry[] {
  const manifest = {
    manifest_version: 3, name: 'pt-probe', version: '1.0.0', description: 'marks the page',
    content_scripts: [{ matches, js: ['cs.js'], run_at: 'document_start' }], ...over,
  };
  return [
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'cs.js', data: "document.documentElement.setAttribute('data-pt-ext', chrome.runtime.id);" },
  ];
}

const varint = (n: number) => { const out: number[] = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return Buffer.from(out); };
const field = (n: number, b: Buffer) => Buffer.concat([varint(n * 8 + 2), varint(b.length), b]);
/** One length-delimited protobuf field. */
export const protoField = field;

/** A CRX3 of this raw header (protobuf bytes, any shape) and zip. */
export function crx3Header(header: Buffer, zip: Buffer): Buffer {
  const pre = Buffer.alloc(12);
  pre.write('Cr24', 0, 'latin1'); pre.writeUInt32LE(3, 4); pre.writeUInt32LE(header.length, 8);
  return Buffer.concat([pre, header, zip]);
}

/** A key pair's public half, DER (SubjectPublicKeyInfo), as a CRX carries it. */
export function rsaPublicKey(): Buffer {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
}

/** A CRX3 around `zip`, its ID the key's (the signature is not real: the store never checks it). */
export function makeCrx3(zip: Buffer, key: Buffer): Buffer {
  const crxId = createHash('sha256').update(key).digest().subarray(0, 16);
  const header = Buffer.concat([
    field(2, Buffer.concat([field(1, key), field(2, Buffer.alloc(256, 7))])),
    field(10000, field(1, crxId)),
  ]);
  const pre = Buffer.alloc(12);
  pre.write('Cr24', 0, 'latin1'); pre.writeUInt32LE(3, 4); pre.writeUInt32LE(header.length, 8);
  return Buffer.concat([pre, header, zip]);
}

export function makeCrx2(zip: Buffer, key: Buffer): Buffer {
  const pre = Buffer.alloc(16);
  pre.write('Cr24', 0, 'latin1'); pre.writeUInt32LE(2, 4); pre.writeUInt32LE(key.length, 8); pre.writeUInt32LE(64, 12);
  return Buffer.concat([pre, key, Buffer.alloc(64, 1), zip]);
}
