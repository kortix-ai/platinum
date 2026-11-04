// The request body of a host's POST vol/commits.
//
// A save carries its inline metadata (128 KiB map segments, index pages) in the
// body, almost all of it zeros: a host whose mount policy says zstdBody
// (mounts.ts) sends it as Content-Encoding: zstd. It is decoded here, before
// anything else reads it, so the hash checks and the stored metadata are over
// the raw objects as ever. A body with no Content-Encoding is read as before.

import { promisify } from 'node:util';
import { zstdDecompress, constants } from 'node:zlib';
import { MAX_REQUEST_BODY_BYTES } from '../limits';

const decode = promisify(zstdDecompress);

export type CommitBodyRead =
  | { ok: true; json: unknown; wireBytes: number; rawBytes: number; encoding: 'zstd' | 'identity'; readMs: number }
  | { ok: false; status: 400 | 413 | 415; error: string; wireBytes: number; encoding: string; readMs: number };

/** Reads and decodes a commit body. Never throws: a body that is not JSON
 *  gives `json: null`, which the handler's schema refuses with its usual 400. */
export async function readCommitBody(req: Request, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<CommitBodyRead> {
  const t0 = performance.now();
  const header = (req.headers.get('content-encoding') ?? '').trim().toLowerCase();
  const wire = new Uint8Array(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
  const bad = (status: 400 | 413 | 415, error: string): CommitBodyRead =>
    ({ ok: false, status, error, wireBytes: wire.byteLength, encoding: header || 'identity', readMs: Math.round(performance.now() - t0) });
  if (header !== '' && header !== 'identity' && header !== 'zstd') {
    return bad(415, `unsupported content-encoding ${header.slice(0, 32)}`);
  }
  let raw = wire;
  if (header === 'zstd') {
    try {
      // maxOutputLength is the zip-bomb guard: decoding stops past the cap.
      raw = new Uint8Array(await decode(wire, { maxOutputLength: maxBytes, finishFlush: constants.ZSTD_e_end }));
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ERR_BUFFER_TOO_LARGE') return bad(413, 'decompressed request body too large');
      return bad(400, 'invalid zstd request body');
    }
  } else if (wire.byteLength > maxBytes) {
    return bad(413, 'request body too large');
  }
  let json: unknown = null;
  try { json = JSON.parse(new TextDecoder().decode(raw)); } catch {
    // A truncated frame decodes to whatever came before the cut.
    if (header === 'zstd') return bad(400, 'invalid zstd request body');
  }
  return {
    ok: true, json, wireBytes: wire.byteLength, rawBytes: raw.byteLength,
    encoding: header === 'zstd' ? 'zstd' : 'identity', readMs: Math.round(performance.now() - t0),
  };
}
