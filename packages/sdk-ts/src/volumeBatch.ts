// Client-side pieces of volume file uploads: path normalization, a local
// directory walk, and a streaming tar builder for PUT .../files/archive.
//
// Names in an archive are NFC-normalized here. The API only addresses NFC
// paths, and the host extracts a tar entry byte for byte, so a decomposed name
// (what macOS file APIs often hand back) would land on the volume under a
// spelling no later API call can reach.

import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { BatchUploadError, ConflictError, NotFoundError, PlatinumError, ValidationError, type BatchUploadFailure } from './errors.js';
import type {
  MultipartUploadOptions, Platinum, SharedVolumeFileEntry, Volume, VolumeCreateSpec, VolumeDriver,
} from './index.js';

const fsp = fs.promises;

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
  if (p.includes('\uFFFD') || new TextDecoder('utf-8', { fatal: true }).decode(encoder.encode(p)) !== p) {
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

// ───────────────────────── volume handle ─────────────────────────

/** What a volume file can be uploaded from. A string is a local file path. A
 *  ReadableStream is read into memory when the batch is sent, since the API
 *  needs every length up front. */
export type VolumeFileSource = string | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>;

export interface BatchUploadProgress {
  phase: 'archive' | 'file' | 'multipart';
  /** The file being sent (file and multipart phases). */
  path?: string;
  /** 1-based archive request number (archive phase). */
  batch?: number;
  batches: number;
  /** Files and bytes confirmed so far. */
  files: number;
  bytes: number;
  totalFiles: number;
  totalBytes: number;
}

export interface BatchUploadOptions {
  onProgress?: (p: BatchUploadProgress) => void;
  signal?: AbortSignal;
  /** File data per archive request (default 64 MiB). Files this size or larger
   *  are sent on their own, as multipart uploads when over 64 MiB. */
  batchBytes?: number;
  /** Options for the multipart uploads of large files (default 4 parts in flight). */
  multipart?: Omit<MultipartUploadOptions, 'onProgress' | 'signal'>;
}

export interface BatchUploadResult {
  files: number;
  directories: number;
  bytes: number;
  /** Archive requests sent. */
  batches: number;
  /** Files sent as multipart uploads. */
  multipart: number;
  /** Symbolic links and special files left out of directory uploads. */
  skipped: number;
  /** `archive` on JuiceFS volumes; `files` where archives are unavailable (one request per entry). */
  engine: 'archive' | 'files';
}

export interface VolumeFromNameOptions {
  /** Create the volume when no volume has this name. */
  createIfMissing?: boolean;
  /** Spec for a created volume. Defaults to a JuiceFS Shared Volume sized by
   *  the organization's defaults (`volumes.limits()`). */
  create?: Omit<VolumeCreateSpec, 'name'>;
  /** How long to wait for a JuiceFS create to finish (default 60 s). */
  timeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
}

const VOLUME_ID = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/;

type ResolvedFile = { remote: string; size: number; source: TarSource; mode?: number; mtimeMs?: number };
type PendingItem =
  | { kind: 'file'; remote: string; source: VolumeFileSource }
  | { kind: 'dir'; remote: string; localDir: string };

function unsupported(volume: VolumeHandle): ValidationError {
  return new ValidationError(0, undefined,
    `volume ${volume.name || volume.id} is a Local Volume; its files are reachable only from the sandbox it is attached to`,
    'volume_files_unsupported');
}

function checkLocalFile(path: string): void {
  let st: fs.Stats;
  try { st = fs.statSync(path); } catch {
    throw new ValidationError(0, undefined, `local file not found: ${path}`, 'local_path_not_found');
  }
  if (!st.isFile()) throw new ValidationError(0, undefined, `not a regular file: ${path}`, 'local_path_not_file');
}

function checkLocalDir(path: string): void {
  let st: fs.Stats;
  try { st = fs.statSync(path); } catch {
    throw new ValidationError(0, undefined, `local directory not found: ${path}`, 'local_path_not_found');
  }
  if (!st.isDirectory()) throw new ValidationError(0, undefined, `not a directory: ${path}`, 'local_path_not_directory');
}

/** A Blob over a local file that reads lazily where the runtime allows it. */
async function localFileBlob(path: string): Promise<Blob> {
  const bun = (globalThis as { Bun?: { file(p: string): Blob } }).Bun;
  if (bun) return bun.file(path);
  const openAsBlob = (fs as { openAsBlob?: (p: string) => Promise<Blob> }).openAsBlob;
  if (openAsBlob) return openAsBlob(path);
  return new Blob([await fsp.readFile(path)]);
}

async function resolveSource(remote: string, source: VolumeFileSource): Promise<ResolvedFile> {
  if (typeof source === 'string') {
    const st = await fsp.stat(source);
    if (!st.isFile()) throw new ValidationError(0, undefined, `not a regular file: ${source}`, 'local_path_not_file');
    return { remote, size: st.size, source: { localPath: source }, mode: st.mode, mtimeMs: st.mtimeMs };
  }
  if (source instanceof Uint8Array) return { remote, size: source.byteLength, source };
  if (source instanceof ArrayBuffer) return { remote, size: source.byteLength, source: new Uint8Array(source) };
  if (source instanceof Blob) return { remote, size: source.size, source };
  const bytes = new Uint8Array(await new Response(source).arrayBuffer());
  return { remote, size: bytes.byteLength, source: bytes };
}

async function uploadBody(file: ResolvedFile): Promise<Uint8Array | Blob> {
  const src = file.source;
  if (src instanceof Uint8Array || src instanceof Blob) return src;
  const blob = await localFileBlob(src.localPath);
  return blob.size === file.size ? blob : blob.slice(0, file.size);
}

function ancestors(path: string): string[] {
  const parts = path.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}

function failureOf(path: string, e: unknown, uncertain: boolean): BatchUploadFailure {
  return {
    path, uncertain,
    code: e instanceof PlatinumError ? e.code : undefined,
    message: e instanceof Error ? e.message : String(e),
  };
}

/**
 * A group of uploads sent together when the batch is flushed. Nothing is sent
 * while `putFile`/`putDirectory` are called; paths and local files are checked
 * right away so a mistake fails before any request.
 *
 * On a JuiceFS volume small files travel as tar archives (up to 64 MiB of
 * data or 5000 entries per request) and files of 64 MiB or more as resumable
 * multipart uploads. Requests are sent one at a time: a JuiceFS volume admits
 * one writer at a time. An existing file at the same path is replaced.
 *
 *     await vol.batchUpload(async (b) => {
 *       b.putFile('./model.bin', '/models/model.bin');
 *       b.putDirectory('./data', '/data');
 *     });
 *
 * or, where `await using` is available, the batch flushes when it goes out of
 * scope (call `discard()` first to cancel it):
 *
 *     await using b = vol.batchUpload();
 *     b.putFile(bytes, 'a/b.txt');
 */
export class VolumeBatchUpload {
  private readonly items: PendingItem[] = [];
  private state: 'open' | 'flushing' | 'done' | 'discarded' = 'open';
  private pending?: Promise<BatchUploadResult>;
  private outcome?: { result?: BatchUploadResult; error?: unknown };

  constructor(readonly volume: VolumeHandle, private readonly opts: BatchUploadOptions = {}) {}

  /** The result once the batch has been flushed successfully. */
  get result(): BatchUploadResult | undefined { return this.outcome?.result; }

  private open(): void {
    if (this.state !== 'open') {
      throw new PlatinumError(0, undefined, `this batch upload was already ${this.state === 'discarded' ? 'discarded' : 'sent'}`, 'batch_closed');
    }
  }

  /** Upload one file to `remotePath`. */
  putFile(source: VolumeFileSource, remotePath: string): this {
    this.open();
    const remote = normalizeVolumePath(remotePath);
    if (typeof source === 'string') checkLocalFile(source);
    this.items.push({ kind: 'file', remote, source });
    return this;
  }

  /** Upload a local directory tree below `remoteDir` (`'/'` = volume root).
   *  Symbolic links and special files are skipped and counted. */
  putDirectory(localDir: string, remoteDir: string): this {
    this.open();
    const remote = normalizeVolumePath(remoteDir, { allowRoot: true });
    checkLocalDir(localDir);
    this.items.push({ kind: 'dir', remote, localDir });
    return this;
  }

  /** Send everything queued. Calling it again returns the same outcome. */
  flush(): Promise<BatchUploadResult> {
    if (this.outcome) return this.outcome.error !== undefined ? Promise.reject(this.outcome.error) : Promise.resolve(this.outcome.result!);
    if (this.pending) return this.pending;
    if (this.state === 'discarded') return Promise.reject(new PlatinumError(0, undefined, 'this batch upload was discarded', 'batch_discarded'));
    this.state = 'flushing';
    this.pending = this.run().then(
      (result) => { this.outcome = { result }; this.state = 'done'; return result; },
      (error) => { this.outcome = { error }; this.state = 'done'; throw error; },
    );
    return this.pending;
  }

  /** Drop everything queued without sending it. A no-op once flushed. */
  discard(): void {
    if (this.state === 'open') { this.state = 'discarded'; this.items.length = 0; }
  }

  /** `await using`: flush unless discarded or already sent. */
  async [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  private async dispose(): Promise<void> {
    if (this.state === 'open') await this.flush();
    else if (this.pending) await this.pending;
  }

  private async plan(): Promise<{ dirs: string[]; files: ResolvedFile[]; skipped: number }> {
    const dirs = new Set<string>();
    const files = new Map<string, ResolvedFile>();
    let skipped = 0;
    const addFile = (file: ResolvedFile) => {
      for (const d of ancestors(file.remote)) dirs.add(d);
      files.delete(file.remote);
      files.set(file.remote, file);
    };
    for (const item of this.items) {
      if (item.kind === 'file') {
        addFile(await resolveSource(item.remote, item.source));
        continue;
      }
      const plan = await planDirectory(item.localDir);
      skipped += plan.skipped.length;
      if (item.remote) { for (const d of ancestors(item.remote)) dirs.add(d); dirs.add(item.remote); }
      for (const d of plan.directories) dirs.add(normalizeVolumePath(joinVolumePath(item.remote, d)));
      for (const f of plan.files) {
        addFile({ remote: normalizeVolumePath(joinVolumePath(item.remote, f.rel)), size: f.size, source: { localPath: f.localPath }, mode: f.mode, mtimeMs: f.mtimeMs });
      }
    }
    return { dirs: [...dirs].sort(), files: [...files.values()], skipped };
  }

  private async run(): Promise<BatchUploadResult> {
    const vol = this.volume;
    if (vol.driver === 'local') throw unsupported(vol);
    const client = vol.client;
    const signal = this.opts.signal;
    const batchBytes = this.opts.batchBytes ?? VOLUME_BATCH_BYTES;
    // Everything local is read and validated before the first request.
    const { dirs, files, skipped } = await this.plan();
    const small = files.filter((f) => f.size < batchBytes);
    const large = files.filter((f) => f.size >= batchBytes);
    const totalFiles = files.length;
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    const result: BatchUploadResult = { files: 0, directories: 0, bytes: 0, batches: 0, multipart: 0, skipped, engine: vol.driver === 'object_fuse' ? 'files' : 'archive' };
    const uploaded: string[] = [];

    type Batch = { entries: TarEntry[]; files: ResolvedFile[] };
    const batches: Batch[] = [];
    let current: Batch = { entries: [], files: [] };
    let currentBytes = 0;
    const push = () => { if (current.entries.length) batches.push(current); current = { entries: [], files: [] }; currentBytes = 0; };
    for (const d of dirs) {
      if (current.entries.length >= VOLUME_BATCH_MAX_ENTRIES) push();
      current.entries.push({ name: d, type: 'directory', size: 0 });
    }
    for (const f of small) {
      if (current.entries.length >= VOLUME_BATCH_MAX_ENTRIES || (currentBytes + f.size > batchBytes && current.files.length)) push();
      current.entries.push({ name: f.remote, type: 'file', size: f.size, source: f.source, mode: f.mode, mtimeMs: f.mtimeMs });
      current.files.push(f);
      currentBytes += f.size;
    }
    push();

    const report = (p: Partial<BatchUploadProgress> & Pick<BatchUploadProgress, 'phase'>) =>
      this.opts.onProgress?.({ batches: batches.length, files: result.files, bytes: result.bytes, totalFiles, totalBytes, ...p });
    const stop = (e: unknown, failed: BatchUploadFailure[], remaining: ResolvedFile[]): never => {
      throw new BatchUploadError(
        `batch upload to ${vol.name || vol.id} stopped after ${uploaded.length} of ${totalFiles} files: ${e instanceof Error ? e.message : String(e)}`,
        [...uploaded], failed, remaining.map((f) => f.remote), e);
    };

    const sendFile = async (f: ResolvedFile, rest: ResolvedFile[]) => {
      const multipart = vol.driver !== 'object_fuse' && f.size > MULTIPART_THRESHOLD;
      report({ phase: multipart ? 'multipart' : 'file', path: f.remote });
      try {
        const out = await client.volumes.files.upload(vol.id, f.remote, await uploadBody(f), {
          signal,
          multipart: 'auto',
          multipartOptions: {
            ...this.opts.multipart, concurrency: this.opts.multipart?.concurrency ?? 4,
            onProgress: (p) => report({ phase: 'multipart', path: f.remote, bytes: result.bytes + p.uploadedBytes }),
          },
        });
        if ((out as { upload_id?: unknown }).upload_id !== undefined) result.multipart++;
      } catch (e) {
        stop(e, [failureOf(f.remote, e, false)], rest);
      }
      uploaded.push(f.remote);
      result.files++;
      result.bytes += f.size;
    };

    const perEntry = async (fromBatch: number) => {
      result.engine = 'files';
      const pendingDirs = batches.slice(fromBatch).flatMap((b) => b.entries.filter((e) => e.type === 'directory').map((e) => e.name));
      const pendingFiles = [...batches.slice(fromBatch).flatMap((b) => b.files), ...large];
      for (const d of pendingDirs) {
        try {
          await client.volumes.files.mkdir(vol.id, d);
        } catch (e) {
          if (!(e instanceof ConflictError)) stop(e, [], pendingFiles);
        }
        result.directories++;
      }
      for (let i = 0; i < pendingFiles.length; i++) await sendFile(pendingFiles[i]!, pendingFiles.slice(i + 1));
    };

    if (result.engine === 'files') {
      await perEntry(0);
      return result;
    }
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      report({ phase: 'archive', batch: i + 1 });
      let out: { files: number; directories: number; bytes: number };
      try {
        out = await client.volumes.files.uploadArchive(vol.id, '', tarStream(batch.entries), { contentLength: tarLength(batch.entries), signal });
      } catch (e) {
        if (i === 0 && e instanceof ConflictError && e.code === 'shared_archive_unavailable') {
          await perEntry(0);
          return result;
        }
        const rest = [...batches.slice(i + 1).flatMap((b) => b.files), ...large];
        return stop(e, batch.files.map((f) => failureOf(f.remote, e, true)), rest);
      }
      result.batches++;
      result.files += out.files;
      result.directories += out.directories;
      result.bytes += out.bytes;
      uploaded.push(...batch.files.map((f) => f.remote));
    }
    for (let i = 0; i < large.length; i++) await sendFile(large[i]!, large.slice(i + 1));
    return result;
  }
}

// Where Symbol.asyncDispose is missing (Node 18), TypeScript's `await using`
// helper looks the method up under this registered symbol instead.
if (typeof (Symbol as { asyncDispose?: symbol }).asyncDispose !== 'symbol') {
  Object.defineProperty(VolumeBatchUpload.prototype, Symbol.for('Symbol.asyncDispose'), {
    value(this: VolumeBatchUpload) { return (this as unknown as { dispose(): Promise<void> }).dispose(); },
  });
}

const MULTIPART_THRESHOLD = 64 * 1024 * 1024;

/**
 * A volume addressed by name or id, with file operations that take plain
 * paths. Paths are volume-relative; a leading `/` is accepted and ignored.
 *
 *     const vol = await VolumeHandle.fromName(pt, 'datasets', { createIfMissing: true });
 *     await vol.putFile('./train.csv', '/raw/train.csv');
 *     for (const e of await vol.listdir('/raw')) console.log(e.path, e.size_bytes);
 */
export class VolumeHandle {
  readonly id: string;
  readonly name: string;
  readonly driver: VolumeDriver;

  constructor(readonly client: Platinum, private row: Volume) {
    this.id = row.id;
    this.name = row.name;
    this.driver = row.driver ?? (row.type === 'shared' ? 'object_fuse' : 'local');
  }

  /** The volume by name. With `createIfMissing`, a missing volume is created
   *  (a JuiceFS Shared Volume sized by the organization's defaults unless
   *  `create` says otherwise) and its create is waited on. */
  static async fromName(client: Platinum, name: string, opts: VolumeFromNameOptions = {}): Promise<VolumeHandle> {
    if (!opts.createIfMissing) return new VolumeHandle(client, await client.volumes.getByName(name));
    try {
      return new VolumeHandle(client, await client.volumes.getByName(name));
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
    let spec: Omit<VolumeCreateSpec, 'name'> = opts.create ?? { type: 'shared', driver: 'juicefs' };
    const needsDefaults = spec.type === 'shared' && (spec.size_gb === undefined && spec.sizeGiB === undefined
      || spec.driver === 'juicefs' && spec.inode_quota === undefined);
    if (needsDefaults) {
      const limits = await client.volumes.limits();
      spec = {
        ...spec,
        ...(spec.size_gb === undefined && spec.sizeGiB === undefined ? { sizeGiB: limits.capacity?.default_gib } : {}),
        ...(spec.driver === 'juicefs' && spec.inode_quota === undefined ? { inode_quota: limits.inodes?.default } : {}),
      };
    }
    return new VolumeHandle(client, await client.volumes.getOrCreate(name, spec, {
      timeoutMs: opts.timeoutMs, signal: opts.signal, idempotencyKey: opts.idempotencyKey,
    }));
  }

  static async fromId(client: Platinum, id: string): Promise<VolumeHandle> {
    return new VolumeHandle(client, await client.volumes.get(id));
  }

  /** A `vol_…` id is looked up by id first (then by name if that misses);
   *  anything else by name. */
  static async lookup(client: Platinum, nameOrId: string): Promise<VolumeHandle> {
    if (VOLUME_ID.test(nameOrId)) {
      try {
        return await VolumeHandle.fromId(client, nameOrId);
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    return VolumeHandle.fromName(client, nameOrId);
  }

  /** The volume row as last fetched. */
  get volume(): Volume { return this.row; }

  /** Fetch the volume row again. */
  async info(): Promise<Volume> {
    this.row = await this.client.volumes.get(this.id);
    return this.row;
  }

  private files(): void {
    if (this.driver === 'local') throw unsupported(this);
  }

  /** Upload one file, replacing any file already at `remotePath`. Files over
   *  64 MiB go as resumable multipart uploads on JuiceFS volumes. */
  async putFile(source: VolumeFileSource, remotePath: string, opts: { signal?: AbortSignal; multipart?: BatchUploadOptions['multipart'] } = {}): Promise<{ path: string; size_bytes: number }> {
    this.files();
    const remote = normalizeVolumePath(remotePath);
    if (typeof source === 'string') checkLocalFile(source);
    const file = await resolveSource(remote, source);
    return this.client.volumes.files.upload(this.id, remote, await uploadBody(file), {
      signal: opts.signal, multipart: 'auto', multipartOptions: { ...opts.multipart, concurrency: opts.multipart?.concurrency ?? 4 },
    });
  }

  /** A batch to fill and flush yourself (or with `await using`). */
  batchUpload(opts?: BatchUploadOptions): VolumeBatchUpload;
  /** Fill a batch in `fn`; it is sent when `fn` resolves and discarded if it throws. */
  batchUpload(fn: (batch: VolumeBatchUpload) => unknown, opts?: BatchUploadOptions): Promise<BatchUploadResult>;
  batchUpload(fnOrOpts?: ((batch: VolumeBatchUpload) => unknown) | BatchUploadOptions, maybeOpts?: BatchUploadOptions): VolumeBatchUpload | Promise<BatchUploadResult> {
    if (typeof fnOrOpts !== 'function') return new VolumeBatchUpload(this, fnOrOpts);
    const batch = new VolumeBatchUpload(this, maybeOpts);
    return (async () => {
      try {
        await fnOrOpts(batch);
      } catch (e) {
        batch.discard();
        throw e;
      }
      return batch.flush();
    })();
  }

  /** The file's bytes as a stream. */
  async readFile(path: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ReadableStream<Uint8Array>> {
    this.files();
    const res = await this.client.volumes.files.download(this.id, normalizeVolumePath(path), opts);
    if (!res.body) throw new PlatinumError(0, undefined, `download of ${path} returned no body`, 'empty_response');
    return res.body;
  }

  /** Entries of a directory (`'/'` = root). `recursive` walks subdirectories
   *  too, one listing per directory. Entry paths are volume-relative. */
  async listdir(path = '/', opts: { recursive?: boolean } = {}): Promise<SharedVolumeFileEntry[]> {
    this.files();
    const out: SharedVolumeFileEntry[] = [];
    const queue = [normalizeVolumePath(path, { allowRoot: true })];
    while (queue.length) {
      const dir = queue.shift()!;
      let cursor: string | undefined;
      do {
        const page = await this.client.volumes.files.list(this.id, { path: dir, cursor, limit: 1000 });
        for (const e of page.entries) {
          out.push(e);
          if (opts.recursive && e.type === 'directory') queue.push(e.path);
        }
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
    }
    return out;
  }

  async stat(path: string): Promise<{ path: string; type?: string; size_bytes: number; last_modified: string; [key: string]: unknown }> {
    this.files();
    return this.client.volumes.files.stat(this.id, normalizeVolumePath(path));
  }

  /** Create a directory (and its parents on JuiceFS volumes). */
  async mkdir(path: string): Promise<{ path: string; type: 'directory' }> {
    this.files();
    return this.client.volumes.files.mkdir(this.id, normalizeVolumePath(path));
  }

  /** Delete a file, or a directory with `recursive`. */
  async removeFile(path: string, opts: { recursive?: boolean } = {}): Promise<{ path: string; deleted: number; recursive: boolean }> {
    this.files();
    return this.client.volumes.files.delete(this.id, normalizeVolumePath(path), opts);
  }

  /** Copy files into the directory `dstDir`, keeping their base names. One
   *  copy at a time; directories are not copied. */
  async copyFiles(srcPaths: string | string[], dstDir: string): Promise<Array<Record<string, unknown>>> {
    this.files();
    const dst = normalizeVolumePath(dstDir, { allowRoot: true });
    const out: Array<Record<string, unknown>> = [];
    for (const src of Array.isArray(srcPaths) ? srcPaths : [srcPaths]) {
      const from = normalizeVolumePath(src);
      out.push(await this.client.volumes.files.copy(this.id, from, joinVolumePath(dst, basename(from))));
    }
    return out;
  }
}
