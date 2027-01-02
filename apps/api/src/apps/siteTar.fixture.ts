// A tar writer for tests of static sites, so that one can make any entry a real
// tool would refuse to.
import { gzipSync } from 'node:zlib';

export type Entry = { name: string; data?: string | Buffer; type?: string; /** Claimed, with nothing written. */ size?: number; link?: string };

function header(e: Entry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write(e.type ?? '0', 156);
  if (e.link) h.write(e.link, 157);
  h.write('ustar\0', 257); h.write('00', 263);
  h.fill(32, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
/** The entries alone, without the two zero blocks that end an archive. */
export function records(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = typeof e.data === 'string' ? Buffer.from(e.data) : e.data ?? Buffer.alloc(0);
    parts.push(header(e, e.size ?? data.length));
    if (e.size === undefined) parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat(parts);
}
export const tarball = (entries: Entry[]): Buffer => gzipSync(Buffer.concat([records(entries), Buffer.alloc(1024)]));
export const files = (f: Record<string, string | Buffer>): Entry[] => Object.entries(f).map(([name, data]) => ({ name, data }));
/** One pax record, its length counting itself. */
export function pax(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(rest);
  let n = bytes + 1;
  while (String(n).length + bytes !== n) n++;
  return `${n}${rest}`;
}
