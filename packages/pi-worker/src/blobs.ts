// Large content, stored once: <state>/blobs/<sha256>, with its media type
// beside it in <sha256>.json. Events and messages carry a reference
// ({ blob: "sha256:<hex>", mime_type, size }) instead of the bytes, so the log
// stays small however many screenshots a session sees, and a replay or a
// history page never re-sends megabytes. The model still gets the bytes:
// runtime.ts reads them back when it hands content to PI.
//
// On the state volume, so root's alone: the agent's commands cannot read or
// plant a blob. GET /v1/blobs/:id serves them to the control plane.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The most one blob may hold. */
export const MAX_BLOB_BYTES = 50 * 1024 * 1024;
/** Text longer than this is kept as a blob, with a preview inline. */
export const INLINE_TEXT_MAX = 256 * 1024;
/** How much of an offloaded text stays inline. */
export const TEXT_PREVIEW = 16 * 1024;

export interface BlobRef { blob: string; mime_type: string; size: number }

const BLOB_ID = /^sha256:([0-9a-f]{64})$/;

export class BlobStore {
  private readonly dir: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, 'blobs');
    mkdirSync(this.dir, { recursive: true });
  }

  put(bytes: Uint8Array, mimeType: string): BlobRef {
    if (bytes.byteLength > MAX_BLOB_BYTES) throw new BlobError(413, 'blob_too_large', `${bytes.byteLength} bytes, over the ${MAX_BLOB_BYTES} a blob may hold`);
    const hex = createHash('sha256').update(bytes).digest('hex');
    const file = join(this.dir, hex);
    if (!existsSync(file)) {
      // Written whole, then renamed: a reader never sees half a blob.
      writeFileSync(`${file}.tmp`, bytes);
      writeFileSync(`${file}.json`, JSON.stringify({ mime_type: mimeType }));
      renameSync(`${file}.tmp`, file);
    }
    return { blob: `sha256:${hex}`, mime_type: mimeType, size: bytes.byteLength };
  }

  /** A blob's bytes and media type, or null when this session has no such blob. */
  get(id: string): { bytes: Buffer; mime_type: string } | null {
    const m = BLOB_ID.exec(id);
    if (!m) return null;
    const file = join(this.dir, m[1]);
    if (!existsSync(file)) return null;
    let mime = 'application/octet-stream';
    try { mime = JSON.parse(readFileSync(`${file}.json`, 'utf8')).mime_type ?? mime; } catch { /* default */ }
    return { bytes: readFileSync(file), mime_type: mime };
  }

  /** The reference to a blob this session already holds, or null. */
  ref(id: string): BlobRef | null {
    const m = BLOB_ID.exec(id);
    if (!m) return null;
    const file = join(this.dir, m[1]);
    if (!existsSync(file)) return null;
    let mime = 'application/octet-stream';
    try { mime = JSON.parse(readFileSync(`${file}.json`, 'utf8')).mime_type ?? mime; } catch { /* default */ }
    return { blob: id, mime_type: mime, size: statSync(file).size };
  }
}

export class BlobError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
