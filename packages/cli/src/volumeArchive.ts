// Directory transfer for `pt volume files upload|download` on JuiceFS volumes.
//
// A directory goes up as tar batches (each at most ARCHIVE_BATCH_BYTES of file
// data) to PUT /v1/volumes/:id/files/archive and comes down as one streamed
// tar from GET .../files/archive, piped into the local `tar`. One request per
// batch instead of one per file is what makes a tree of small files fast.

import { spawn } from 'node:child_process';
import { closeSync, lstatSync, openSync, readdirSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const ARCHIVE_BATCH_BYTES = 64 * 1024 * 1024;

export type ArchivePlan = {
  /** Each batch: relative paths (directories first) packed into one tar. */
  batches: string[][];
  /** Files too large for a batch; uploaded with a single-file PUT each. */
  large: Array<{ rel: string; size: number }>;
  /** Symlinks and devices. */
  skipped: string[];
  files: number;
  directories: number;
};

/** Walk `root` and group its entries into upload batches. */
export function planArchive(root: string, batchBytes = ARCHIVE_BATCH_BYTES): ArchivePlan {
  const dirs: string[] = [];
  const files: Array<{ rel: string; size: number }> = [];
  const skipped: string[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(root, child));
      if (st.isDirectory()) { dirs.push(child); walk(child); }
      else if (st.isFile()) files.push({ rel: child, size: st.size });
      else skipped.push(child);
    }
  };
  walk('');
  const batches: string[][] = [];
  const large: Array<{ rel: string; size: number }> = [];
  let current: string[] = [...dirs];
  let bytes = 0;
  for (const f of files) {
    if (f.size > batchBytes) { large.push(f); continue; }
    if (bytes + f.size > batchBytes && current.length) { batches.push(current); current = []; bytes = 0; }
    current.push(f.rel);
    bytes += f.size;
  }
  if (current.length) batches.push(current);
  return { batches, large, skipped, files: files.length, directories: dirs.length };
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

/**
 * Pack `entries` (relative to `root`, directories first) into the tar file
 * `out`. Written here rather than by the system tar so names keep their exact
 * bytes (macOS bsdtar rewrites them to NFD, which the API's NFC paths then
 * cannot address) and no AppleDouble `._*` or xattr records are added.
 */
export async function buildTar(root: string, entries: string[], out: string): Promise<void> {
  const fd = openSync(out, 'w');
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (const rel of entries) {
      const st = lstatSync(join(root, rel));
      const dir = st.isDirectory();
      const name = Buffer.from(dir ? `${rel}/` : rel, 'utf8');
      const size = dir ? 0 : st.size;
      if (name.length > 100) {
        const pax = paxRecord('path', name);
        writeSync(fd, ustarHeader(Buffer.from('PaxHeader', 'ascii'), 'x', pax.length, 0o644, st.mtimeMs / 1000));
        writeSync(fd, Buffer.concat([pax, padding(pax.length)]));
      }
      writeSync(fd, ustarHeader(name, dir ? '5' : '0', size, st.mode, st.mtimeMs / 1000));
      if (dir) continue;
      const src = openSync(join(root, rel), 'r');
      try {
        let copied = 0;
        while (copied < size) {
          const n = readSync(src, chunk, 0, Math.min(chunk.length, size - copied), copied);
          if (n <= 0) throw new Error(`${rel} changed size while it was archived`);
          writeSync(fd, chunk, 0, n);
          copied += n;
        }
      } finally { closeSync(src); }
      writeSync(fd, padding(size));
    }
    writeSync(fd, Buffer.alloc(BLOCK * 2));
  } finally { closeSync(fd); }
}

/** Extract a streamed tar into `dest`. */
export function extractTar(stream: ReadableStream<Uint8Array> | null, dest: string): Promise<void> {
  return run('tar', ['-xf', '-', '-C', dest], { stdin: stream });
}
