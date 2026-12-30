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
import { isS3Host, VOLUME_S3_PATH } from './api/volumeS3';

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
 * volume file PUT, and the S3 API's single PutObject, which is one. A block
 * volume's handler refuses past SINGLE_PUT_MAX_BYTES on the declared length
 * and buffers a chunked body only up to it; a shared volume's handler checks
 * the length against the volume's size. The S3 front sends a PutObject there
 * only with a declared length (411 without one), and an aws-chunked body ends
 * at its x-amz-decoded-content-length (sigv4.ts). On the S3 host every path
 * is /<bucket>/<key> (a files-API path there is an object in bucket "v1");
 * on the API host the S3 API is under VOLUME_S3_PATH. UploadPart (uploadId or
 * partNumber) stays held to the cap, a part's own limit.
 */
export function bodyCapExempt(method: string, pathname: string, host = '', search = ''): boolean {
  // Host-authenticated fixed relay counts its opaque stream at 1 GiB in the
  // handler. Do not truncate it at the generic JSON cap before authentication.
  if (method === 'POST' && /^\/internal\/hosts\/[A-Za-z0-9._-]+\/kortix-relay\/[A-Za-z0-9_-]+\/(broker|relay|probe)$/.test(pathname)) return true;
  if (method !== 'PUT') return false;
  const s3 = isS3Host(host) ? pathname : pathname.startsWith(`${VOLUME_S3_PATH}/`) ? pathname.slice(VOLUME_S3_PATH.length) : null;
  if (s3 === null) return VOLUME_FILE_PUT.test(pathname);
  const q = new URLSearchParams(search);
  return /^\/[^/]+\/./.test(s3) && !q.has('uploadId') && !q.has('partNumber');
}

const hostOf = (req: Request) => req.headers.get('host') ?? new URL(req.url).host;
const exempt = (req: Request, pathname: string) => bodyCapExempt(req.method, pathname, hostOf(req), new URL(req.url).search);

/** A 413 for a declared length over the cap, or null when the request may go on. */
export function declaredBodyRefusal(req: Request, pathname: string, max = MAX_REQUEST_BODY_BYTES): Response | null {
  if (exempt(req, pathname)) return null;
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
  if (!req.body || req.headers.get('content-length') !== null || exempt(req, pathname)) return null;
  let seen = 0;
  return req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      seen += chunk.byteLength;
      if (seen > max) ctl.error(new RequestBodyTooLargeError(max));
      else ctl.enqueue(chunk);
    },
  }));
}
