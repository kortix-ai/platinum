// The request-body cap, applied per route at ingress.
//
// Bun.serve has one maxRequestBodySize for every route, and it refuses past it
// with a bare 413: no body, nothing naming the limit. A shared volume's file
// write streams straight through to the volume and is bounded by the volume's
// size (api/volumes.ts assertSharedfsRoom), so it must pass Bun's cap. Bun's
// cap is therefore STREAMED_BODY_MAX_BYTES, and every other request is held to
// MAX_REQUEST_BODY_BYTES here, as Bun held it before:
//
//   - a declared Content-Length over the cap: 413 payload_too_large with the
//     limit, before a byte is read;
//   - a chunked body: counted as it is read, and the read fails with
//     RequestBodyTooLargeError once it passes the cap, where Bun failed the
//     read with its own error. It is a JsonBodyTooLargeError (apiOnError: 413
//     with max_bytes; readBytesCapped's callers map it as their own), and its
//     message names maxRequestBodySize as Bun's did (fileUploadSpool.ts).

import { JsonBodyTooLargeError } from './jsonBodyCap';
import { MAX_REQUEST_BODY_BYTES } from './limits';
import { isS3Host } from './api/volumeS3';

/** A chunked body read past the cap. */
export class RequestBodyTooLargeError extends JsonBodyTooLargeError {
  constructor(maxBytes: number) {
    super(maxBytes);
    this.message = `request body over ${maxBytes} bytes (maxRequestBodySize)`;
  }
}

const VOLUME_FILE_PUT = /^\/v1\/volumes\/[^/]+\/files\/content\/?$/;

/**
 * The routes whose body is not held to MAX_REQUEST_BODY_BYTES at ingress: a
 * volume file PUT. A block volume's handler refuses past SINGLE_PUT_MAX_BYTES
 * on the declared length and buffers a chunked body only up to it; a shared
 * volume's handler checks the length against the volume's size. On the S3
 * host (api/volumeS3.ts) every path is /<bucket>/<key>, so that path is an
 * object in bucket "v1" and is held to the cap like any S3 request.
 */
export function bodyCapExempt(method: string, pathname: string, host = ''): boolean {
  return method === 'PUT' && VOLUME_FILE_PUT.test(pathname) && !isS3Host(host);
}

const hostOf = (req: Request) => req.headers.get('host') ?? new URL(req.url).host;

/** A 413 for a declared length over the cap, or null when the request may go on. */
export function declaredBodyRefusal(req: Request, pathname: string, max = MAX_REQUEST_BODY_BYTES): Response | null {
  if (bodyCapExempt(req.method, pathname, hostOf(req))) return null;
  const raw = req.headers.get('content-length');
  if (raw === null) return null;
  const declared = Number(raw);
  if (!Number.isFinite(declared) || declared <= max) return null;
  return Response.json({
    error: `the request body is ${declared} bytes; a request body is at most ${max} bytes`,
    code: 'payload_too_large', limit: 'request_bytes', max, max_bytes: max, requested: declared,
  }, { status: 413, headers: { connection: 'close' } });
}

/**
 * The body to hand on for a request with no declared length: the same bytes,
 * failing once more than `max` have been read. Null when nothing needs
 * wrapping (no body, a declared length, or an exempt route).
 */
export function cappedChunkedBody(req: Request, pathname: string, max = MAX_REQUEST_BODY_BYTES): ReadableStream<Uint8Array> | null {
  if (!req.body || req.headers.get('content-length') !== null || bodyCapExempt(req.method, pathname, hostOf(req))) return null;
  let seen = 0;
  return req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      seen += chunk.byteLength;
      if (seen > max) ctl.error(new RequestBodyTooLargeError(max));
      else ctl.enqueue(chunk);
    },
  }));
}
