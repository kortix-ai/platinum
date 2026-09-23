// Directory transfer for `pt volume files upload|download`.
//
// Upload: a tree is planned into tar batches (each at most ARCHIVE_BATCH_BYTES
// of file data) sent as the entries of one batch upload session; files larger
// than that go as parts of the same session. Download: a directory comes down
// as one streamed tar, piped into the local `tar`. One request per batch
// instead of one per file is what makes a tree of small files fast.

import { spawn } from 'node:child_process';
import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

/** The largest file an entries batch may carry, and the file data per batch. */
export const ARCHIVE_BATCH_BYTES = 64 * 1024 * 1024;

export type ArchivePlan = {
  /** Every directory below the root, parents before children. */
  dirs: string[];
  /** Files that fit an entries batch (at most ARCHIVE_BATCH_BYTES each). */
  files: Array<{ rel: string; size: number }>;
  /** Files too large for a batch; sent as parts. */
  large: Array<{ rel: string; size: number }>;
  /** Symlinks and devices. */
  skipped: string[];
};

/** Walk `root` into what an upload sends. */
export function planArchive(root: string, batchBytes = ARCHIVE_BATCH_BYTES): ArchivePlan {
  const plan: ArchivePlan = { dirs: [], files: [], large: [], skipped: [] };
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(root, child));
      if (st.isDirectory()) { plan.dirs.push(child); walk(child); }
      else if (st.isFile()) (st.size > batchBytes ? plan.large : plan.files).push({ rel: child, size: st.size });
      else plan.skipped.push(child);
    }
  };
  walk('');
  return plan;
}

/** Group items into batches of at most `maxBytes` of data and `maxCount`
 * items each, in order. The count bound keeps tar header overhead small. */
export function batchBySize<T extends { size: number }>(items: readonly T[], maxBytes = ARCHIVE_BATCH_BYTES, maxCount = 4096): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (current.length && (bytes + item.size > maxBytes || current.length >= maxCount)) { batches.push(current); current = []; bytes = 0; }
    current.push(item);
    bytes += item.size;
  }
  if (current.length) batches.push(current);
  return batches;
}

function run(cmd: string, args: string[], opts: { stdin?: ReadableStream<Uint8Array> | null; cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: process.env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 500)}`)));
    if (opts.stdin) {
      (async () => {
        const reader = opts.stdin!.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!child.stdin.write(value)) await new Promise((r) => child.stdin.once('drain', r));
          }
          child.stdin.end();
        } catch (error) { child.kill(); reject(error); }
      })();
    } else child.stdin.end();
  });
}

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

/** One ustar header block. */
function ustarHeader(name: Buffer, type: '0' | '5' | 'x', size: number, mode: number, mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, Math.min(name.length, 100));
  h.write(octal(mode & 0o7777, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(Math.max(0, Math.floor(mtime)), 12), 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(type, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}

/** A PAX record: "<len> path=<value>\n", where <len> counts itself. */
function paxRecord(key: string, value: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(` ${key}=`), value, Buffer.from('\n')]);
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return Buffer.concat([Buffer.from(String(len)), body]);
}

function padding(size: number): Buffer {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

/** One tar entry: a directory when `source` is absent, else that local file. */
export type TarEntry = { name: string; source?: string };

/**
 * Pack `entries` (directories first) into one in-memory tar. Names are the
 * volume-relative paths the files land at. Written here rather than by the
 * system tar so names keep their exact bytes (macOS bsdtar rewrites them to
 * NFD, which the API's NFC paths then cannot address) and no AppleDouble `._*`
 * or xattr records are added. A batch is bounded by ARCHIVE_BATCH_BYTES.
 */
export function buildTar(entries: TarEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const entry of entries) {
    const st = entry.source === undefined ? undefined : lstatSync(entry.source);
    const dir = st === undefined;
    const name = Buffer.from(dir ? `${entry.name}/` : entry.name, 'utf8');
    const size = st?.size ?? 0;
    const mode = st?.mode ?? 0o755;
    const mtime = (st?.mtimeMs ?? Date.now()) / 1000;
    if (name.length > 100) {
      const pax = paxRecord('path', name);
      out.push(ustarHeader(Buffer.from('PaxHeader', 'ascii'), 'x', pax.length, 0o644, mtime), pax, padding(pax.length));
    }
    out.push(ustarHeader(name, dir ? '5' : '0', size, mode, mtime));
    if (dir) continue;
    const data = Buffer.alloc(size);
    const fd = openSync(entry.source!, 'r');
    try {
      let copied = 0;
      while (copied < size) {
        const n = readSync(fd, data, copied, size - copied, copied);
        if (n <= 0) throw new Error(`${entry.source} changed size while it was archived`);
        copied += n;
      }
    } finally { closeSync(fd); }
    out.push(data, padding(size));
  }
  out.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(out);
}

/** Extract a streamed tar into `dest`. */
export function extractTar(stream: ReadableStream<Uint8Array> | null, dest: string): Promise<void> {
  return run('tar', ['-xf', '-', '-C', dest], { stdin: stream });
}
