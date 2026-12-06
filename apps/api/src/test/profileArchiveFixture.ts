// Profile archives for tests (browsers/profileArchive.ts): a tar writer that can produce every
// entry kind the inspector must judge, and a small Chromium user-data-dir to put in it.

import { zstdCompressSync } from 'node:zlib';

export type TarEntry = {
  name: string; type?: string; body?: string | Uint8Array; mode?: number; link?: string;
  /** A pax header ('x', or 'g' with paxGlobal) before the entry. */
  pax?: Record<string, string>; paxGlobal?: boolean;
  /** A GNU long-name ('L') header before the entry. */
  gnuLong?: boolean;
  /** The size the header states, whatever the type; with `raw`, bytes that follow the header as its body. */
  size?: number; raw?: Uint8Array;
};

export function header(name: string, type: string, size: number, mode: number, link = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'latin1');
  h.write('0001750\0', 108, 'latin1');
  h.write('0001750\0', 116, 'latin1');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  h.write('14700000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write(link, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}
const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
function paxBody(r: Record<string, string>): Buffer {
  return Buffer.concat(Object.entries(r).map(([k, v]) => {
    const rest = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(rest) + 1;
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
    return Buffer.from(`${len}${rest}`);
  }));
}

/** A tar stream of these entries, ended with the two zero blocks unless `end` is false. */
export function tar(entries: TarEntry[], end = true): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const type = e.type ?? '0';
    const body = typeof e.body === 'string' ? Buffer.from(e.body) : Buffer.from(e.body ?? new Uint8Array());
    if (e.pax) { const p = paxBody(e.pax); out.push(header(e.paxGlobal ? 'GlobalHead' : 'PaxHeader', e.paxGlobal ? 'g' : 'x', p.length, 0o644), p, pad(p.length)); }
    if (e.gnuLong) { const n = Buffer.from(e.name + '\0'); out.push(header('././@LongLink', 'L', n.length, 0o644), n, pad(n.length)); }
    const size = e.size ?? (type === '0' ? body.length : 0);
    out.push(header(e.gnuLong ? e.name.slice(0, 99) : e.name, type, size, e.mode ?? 0o644, e.link ?? ''));
    if (e.raw) out.push(Buffer.from(e.raw), pad(e.raw.length));
    else if (type === '0' && body.length) out.push(body, pad(body.length));
  }
  if (end) out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

export const zst = (b: Uint8Array): Buffer => zstdCompressSync(b);

/** A small user-data-dir as GNU tar lists it (`tar -C dir -cf - .`), written by `chromium`. */
export const userDataDir = (chromium = '155.0.8059.84', marker = 'm'): TarEntry[] => [
  { name: './', type: '5', mode: 0o755 },
  { name: './Local State', body: '{"browser":{}}' },
  { name: './Last Version', body: chromium },
  { name: './Default/', type: '5', mode: 0o700 },
  { name: './Default/Cookies', body: `SQLite format 3\0${marker}` },
  { name: './Default/IndexedDB/', type: '5', mode: 0o700 },
  { name: './Default/IndexedDB/http_127.0.0.1_8080.indexeddb.leveldb/', type: '5', mode: 0o700 },
  { name: './Default/IndexedDB/http_127.0.0.1_8080.indexeddb.leveldb/000003.log', body: `leveldb ${marker}` },
];

/** A tar.zst of userDataDir(). */
export const profileArchive = (chromium?: string, marker?: string): Buffer => zst(tar(userDataDir(chromium, marker)));
