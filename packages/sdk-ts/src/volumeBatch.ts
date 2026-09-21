// Client-side pieces of volume file uploads: path normalization, a local
// directory walk, and a streaming tar builder for PUT .../files/archive.
//
// Names in an archive are NFC-normalized here. The API only addresses NFC
// paths, and the host extracts a tar entry byte for byte, so a decomposed name
// (what macOS file APIs often hand back) would land on the volume under a
// spelling no later API call can reach.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { ValidationError } from './errors.js';

const BLOCK = 512;
const READ_CHUNK = 1024 * 1024;
const encoder = new TextEncoder();

/** File data per archive request. */
export const VOLUME_BATCH_BYTES = 64 * 1024 * 1024;
/** Entries per archive request. */
export const VOLUME_BATCH_MAX_ENTRIES = 5000;

const RESERVED_PREFIXES = ['.pt-upload-', '.pt-mpu-'];

function invalidPath(input: string, why: string): ValidationError {
  return new ValidationError(0, undefined, `invalid volume path ${JSON.stringify(input)}: ${why}`, 'invalid_volume_path');
}

/**
 * Normalize a volume path the way the API expects it: leading and trailing
 * slashes dropped, NFC, and the same refusals the control plane applies, so a
 * bad path fails before any byte is sent. `''`, `'/'` and `'.'` name the
 * volume root, which is only accepted with `allowRoot`.
 */
export function normalizeVolumePath(input: string, opts: { allowRoot?: boolean } = {}): string {
  if (typeof input !== 'string') throw invalidPath(String(input), 'must be a string');
  const p = input.normalize('NFC').replace(/^\/+/, '').replace(/\/+$/, '');
  if (p === '' || p === '.') {
    if (opts.allowRoot) return '';
    throw invalidPath(input, 'names the volume root, not a file');
  }
  if (p.length > 1024) throw invalidPath(input, 'longer than 1024 characters');
  if (/%[0-9a-f]{2}/i.test(p)) throw invalidPath(input, 'percent-encoded sequences are not allowed');
  if (p.includes('\\')) throw invalidPath(input, 'use forward slashes');
  if (/[\u0000-\u001f\u007f]/.test(p)) throw invalidPath(input, 'contains a control character');
  if (p.includes('�') || new TextDecoder('utf-8', { fatal: true }).decode(encoder.encode(p)) !== p) {
    throw invalidPath(input, 'contains malformed Unicode');
  }
  for (const part of p.split('/')) {
    if (part === '' || part === '.' || part === '..') throw invalidPath(input, 'contains an empty, dot, or traversal segment');
    if (part === '.platinum-dir' || RESERVED_PREFIXES.some((r) => part.startsWith(r))) throw invalidPath(input, `"${part}" is a reserved name`);
    if (encoder.encode(part).byteLength > 255) throw invalidPath(input, 'a path component is longer than 255 bytes');
  }
  return p;
}

/** Join a normalized directory and a relative child. */
export function joinVolumePath(dir: string, child: string): string {
  return dir ? (child ? `${dir}/${child}` : dir) : child;
}

// ───────────────────────── tar ─────────────────────────

/** A file's bytes: in memory, a Blob (read in slices), or a local file. */
export type TarSource = Uint8Array | Blob | { localPath: string };

export interface TarEntry {
  /** Volume-relative name; NFC-normalized when the archive is written. */
  name: string;
  type: 'file' | 'directory';
  /** Bytes for a file; exactly this many are written, or the archive fails. */
  size: number;
  source?: TarSource;
  mode?: number;
  mtimeMs?: number;
}

function paddingFor(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function entryName(entry: TarEntry): Uint8Array {
  const name = entry.name.normalize('NFC').replace(/\/+$/, '');
  return encoder.encode(entry.type === 'directory' ? `${name}/` : name);
}

/** A PAX record, `"<len> path=<value>\n"`, where <len> counts itself. */
function paxRecord(key: string, value: Uint8Array): Uint8Array {
  const head = encoder.encode(` ${key}=`);
  const bodyLen = head.byteLength + value.byteLength + 1;
  let len = bodyLen + 1;
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;
  const out = new Uint8Array(len);
  const prefix = encoder.encode(String(len));
  out.set(prefix, 0);
  out.set(head, prefix.byteLength);
  out.set(value, prefix.byteLength + head.byteLength);
  out[len - 1] = 0x0a;
  return out;
}

function writeAscii(h: Uint8Array, text: string, offset: number): void {
  for (let i = 0; i < text.length; i++) h[offset + i] = text.charCodeAt(i) & 0x7f;
}

function octal(value: number, width: number): string {
  return Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, '0') + '\0';
}

function ustarHeader(name: Uint8Array, type: '0' | '5' | 'x', size: number, mode: number, mtimeMs: number): Uint8Array {
  const h = new Uint8Array(BLOCK);
  h.set(name.subarray(0, Math.min(name.byteLength, 100)), 0);
  writeAscii(h, octal(mode & 0o7777, 8), 100);
  writeAscii(h, octal(0, 8), 108);
  writeAscii(h, octal(0, 8), 116);
  writeAscii(h, octal(size, 12), 124);
  writeAscii(h, octal(mtimeMs / 1000, 12), 136);
  writeAscii(h, '        ', 148);
  writeAscii(h, type, 156);
  writeAscii(h, 'ustar\0', 257);
  writeAscii(h, '00', 263);
  let sum = 0;
  for (const byte of h) sum += byte;
  writeAscii(h, sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

/** The header blocks for one entry (a PAX header first when the name needs it). */
function headerBlocks(entry: TarEntry): Uint8Array[] {
  const name = entryName(entry);
  const dir = entry.type === 'directory';
  const mode = entry.mode ?? (dir ? 0o755 : 0o644);
  const mtimeMs = entry.mtimeMs ?? Date.now();
  const blocks: Uint8Array[] = [];
  if (name.byteLength > 100) {
    const pax = paxRecord('path', name);
    blocks.push(ustarHeader(encoder.encode('PaxHeader'), 'x', pax.byteLength, 0o644, mtimeMs));
    const body = new Uint8Array(pax.byteLength + paddingFor(pax.byteLength));
    body.set(pax, 0);
    blocks.push(body);
  }
  blocks.push(ustarHeader(name, dir ? '5' : '0', dir ? 0 : entry.size, mode, mtimeMs));
  return blocks;
}

/** Exact byte length of the archive {@link tarStream} writes for `entries`. */
export function tarLength(entries: readonly TarEntry[]): number {
  let total = BLOCK * 2;
  for (const entry of entries) {
    const name = entryName(entry);
    if (name.byteLength > 100) {
      const pax = paxRecord('path', name).byteLength;
      total += BLOCK + pax + paddingFor(pax);
    }
    total += BLOCK;
    if (entry.type === 'file') total += entry.size + paddingFor(entry.size);
  }
  return total;
}

function changedSize(entry: TarEntry): ValidationError {
  return new ValidationError(0, undefined, `${entry.name} changed size while it was being uploaded`, 'upload_source_changed');
}

async function* fileChunks(entry: TarEntry): AsyncGenerator<Uint8Array> {
  const src = entry.source;
  const size = entry.size;
  if (src === undefined) {
    if (size !== 0) throw changedSize(entry);
    return;
  }
  if (src instanceof Uint8Array) {
    if (src.byteLength !== size) throw changedSize(entry);
    for (let off = 0; off < size; off += READ_CHUNK) yield src.subarray(off, Math.min(size, off + READ_CHUNK));
    return;
  }
  if (src instanceof Blob) {
    if (src.size < size) throw changedSize(entry);
    for (let off = 0; off < size; off += READ_CHUNK) {
      const bytes = new Uint8Array(await src.slice(off, Math.min(size, off + READ_CHUNK)).arrayBuffer());
      if (bytes.byteLength !== Math.min(READ_CHUNK, size - off)) throw changedSize(entry);
      yield bytes;
    }
    return;
  }
  // A local file: read exactly `size` bytes at explicit offsets, so a file that
  // grew is cut at its planned size and one that shrank fails the archive.
  const handle = await fsp.open(src.localPath, 'r');
  try {
    let off = 0;
    while (off < size) {
      const buf = new Uint8Array(Math.min(READ_CHUNK, size - off));
      let filled = 0;
      while (filled < buf.byteLength) {
        const { bytesRead } = await handle.read(buf, filled, buf.byteLength - filled, off + filled);
        if (bytesRead <= 0) throw changedSize(entry);
        filled += bytesRead;
      }
      off += filled;
      yield buf;
    }
  } finally {
    await handle.close();
  }
}

async function* tarChunks(entries: readonly TarEntry[]): AsyncGenerator<Uint8Array> {
  for (const entry of entries) {
    for (const block of headerBlocks(entry)) yield block;
    if (entry.type !== 'file') continue;
    yield* fileChunks(entry);
    const pad = paddingFor(entry.size);
    if (pad) yield new Uint8Array(pad);
  }
  yield new Uint8Array(BLOCK * 2);
}

/**
 * Stream `entries` as a ustar archive (PAX `path` records for names longer
 * than 100 bytes). Directories carry no data; files are read 1 MiB at a time.
 * The stream is exactly {@link tarLength} bytes long.
 */
export function tarStream(entries: readonly TarEntry[]): ReadableStream<Uint8Array> {
  const it = tarChunks(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await it.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() {
      await it.return(undefined);
    },
  });
}

// ───────────────────────── local directory walk ─────────────────────────

export interface PlannedFile { rel: string; localPath: string; size: number; mode: number; mtimeMs: number }
export interface DirectoryPlan {
  /** Relative directory names (NFC), parents before children. */
  directories: string[];
  files: PlannedFile[];
  /** Symbolic links, sockets, devices and other non-regular entries. */
  skipped: string[];
}

/**
 * Walk `root` without following symbolic links: regular files and
 * directories (empty ones included) are kept, everything else is counted as
 * skipped. Names are NFC-normalized and sorted so a plan is deterministic.
 */
export async function planDirectory(root: string): Promise<DirectoryPlan> {
  const plan: DirectoryPlan = { directories: [], files: [], skipped: [] };
  const walk = async (localDir: string, rel: string): Promise<void> => {
    const names = (await fsp.readdir(localDir)).sort();
    for (const name of names) {
      const localPath = join(localDir, name);
      const child = rel ? `${rel}/${name.normalize('NFC')}` : name.normalize('NFC');
      const st = await fsp.lstat(localPath);
      if (st.isDirectory()) {
        plan.directories.push(child);
        await walk(localPath, child);
      } else if (st.isFile()) {
        plan.files.push({ rel: child, localPath, size: st.size, mode: st.mode, mtimeMs: st.mtimeMs });
      } else {
        plan.skipped.push(child);
      }
    }
  };
  await walk(root, '');
  return plan;
}
