// The request body of a host's POST vol/commits.
//
// A save carries its inline metadata (128 KiB map segments, index pages) in the
// body, almost all of it zeros: a host whose mount policy says zstdBody
// (mounts.ts) sends it as Content-Encoding: zstd. It is decoded here, before
// anything else reads it, so the hash checks and the stored metadata are over
// the raw objects as ever. A body with no Content-Encoding is read as before.

import { promisify } from 'node:util';
import { zstdDecompress, constants } from 'node:zlib';
import { PENDING_BLOCKS_MAX } from './fastack';
import { META_INLINE_MAX_BYTES, META_INLINE_MAX_ENTRIES } from './meta';

const decode = promisify(zstdDecompress);

/**
 * The most a zstd commit body may decode to, from what the schema lets a
 * legitimate commit carry (CommitBody, hostApi.ts): up to META_INLINE_MAX_ENTRIES
 * inline objects, each a base64 string of up to META_INLINE_MAX_BYTES (plus its
 * kind and sha), pendingBlocks and pendingNodes of up to PENDING_BLOCKS_MAX
 * entries (a sha, or a short node name, with quotes and comma), and 1 MiB for
 * everything else. About 99 MB: a bomb is held under the 128 MiB request limit.
 */
const PER_META_JSON_BYTES = Math.ceil(META_INLINE_MAX_BYTES / 3) * 4 + 4 + 256;
const PER_PENDING_JSON_BYTES = 64 + 3;
export const COMMIT_BODY_MAX_DECODED_BYTES =
  META_INLINE_MAX_ENTRIES * PER_META_JSON_BYTES + 2 * PENDING_BLOCKS_MAX * PER_PENDING_JSON_BYTES + 1024 * 1024;

export type CommitBodyRead =
  | { ok: true; json: unknown; wireBytes: number; rawBytes: number; encoding: 'zstd' | 'identity'; readMs: number }
  | { ok: false; status: 400 | 413 | 415; error: string; wireBytes: number; encoding: string; readMs: number };

/** Reads and decodes a commit body. Never throws: a body that is not JSON
 *  gives `json: null`, which the handler's schema refuses with its usual 400. */
export async function readCommitBody(req: Request, maxDecoded = COMMIT_BODY_MAX_DECODED_BYTES): Promise<CommitBodyRead> {
  const t0 = performance.now();
  const header = (req.headers.get('content-encoding') ?? '').trim().toLowerCase();
  // Views, not copies: the body's bytes are decoded and parsed where they are.
  const wire = Buffer.from(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
  const bad = (status: 400 | 413 | 415, error: string): CommitBodyRead =>
    ({ ok: false, status, error, wireBytes: wire.byteLength, encoding: header || 'identity', readMs: Math.round(performance.now() - t0) });
  if (header !== '' && header !== 'identity' && header !== 'zstd') {
    return bad(415, `unsupported content-encoding ${header.slice(0, 32)}`);
  }
  let raw: Buffer = wire;
  if (header === 'zstd') {
    try {
      // maxOutputLength is the zip-bomb guard: decoding stops past the cap.
      raw = await decode(wire, { maxOutputLength: maxDecoded, finishFlush: constants.ZSTD_e_end });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ERR_BUFFER_TOO_LARGE') return bad(413, 'decompressed request body too large');
      return bad(400, 'invalid zstd request body');
    }
  }
  let json: unknown = null;
  try { json = JSON.parse(raw.toString('utf8')); } catch {
    // A truncated frame decodes to whatever came before the cut.
    if (header === 'zstd') return bad(400, 'invalid zstd request body');
  }
  return {
    ok: true, json, wireBytes: wire.byteLength, rawBytes: raw.byteLength,
    encoding: header === 'zstd' ? 'zstd' : 'identity', readMs: Math.round(performance.now() - t0),
  };
}

const LOG_SLOW_MS = 1000;
const LOG_LARGE_BYTES = 1024 * 1024;
const LOG_SAMPLE = 0.01;

/**
 * The commit handler's log line: wire bytes, decoded bytes, encoding, body read
 * time and handling time apart, so an upload is not read as control-plane work.
 * Always for a refusal; otherwise only for a non-200, a slow read or handle, a
 * large body, and about 1% of the rest. handleMs is 0 for a refusal.
 */
export function logCommitBody(hostId: string, b: CommitBodyRead, handleMs: number, status: number, sample = Math.random()): void {
  const raw = b.ok ? b.rawBytes : 0;
  const refused = !b.ok;
  if (!refused && status === 200 && b.readMs <= LOG_SLOW_MS && handleMs <= LOG_SLOW_MS && b.wireBytes <= LOG_LARGE_BYTES && sample >= LOG_SAMPLE) return;
  console.log(`[vol] commit body host=${hostId} ${refused ? 'refused ' : ''}wire=${b.wireBytes}B raw=${raw}B enc=${b.encoding} read=${b.readMs}ms handle=${handleMs}ms status=${status}`);
}
