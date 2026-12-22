import { createBackpressuredWriter } from './socketWrite';
import { acquireEdgeTransport, EdgeTransportExhausted, EDGE_TRANSPORT_RETRY_AFTER_S, type EdgeTransportAdmission } from './transportAdmission';
import { appendGuestResponseHeader, edgeVerdict, stampGuestResponse } from './verdict';

// HTTP forward: max response-headers section size from the in-VM service.
// Bun's `fetch()` rejects responses with too many/too-big headers
// ("Malformed_HTTP_Response"); to avoid that the edge talks to the in-VM
// service over raw TCP and parses HTTP/1.1 manually. 1 MiB matches Caddy's
// default and accommodates any sane real-world app (1500+ Set-Cookie + CSP +
// Link/preload + caching headers verified). Override via
// PT_EDGE_MAX_HEADERS_BYTES if a future workload needs more.
const EDGE_MAX_HEADER_BYTES = Number.parseInt(process.env.PT_EDGE_MAX_HEADERS_BYTES ?? String(1024 * 1024));
const EDGE_MAX_REQUEST_BODY_BYTES = Number.parseInt(process.env.PT_EDGE_MAX_REQUEST_BODY_BYTES ?? String(128 * 1024 * 1024));
// A chunk-size line or a trailer block is re-joined and re-scanned on every
// socket read until its CRLF arrives, so a guest trickling one byte per segment
// costs each read up to this many bytes. 64 KiB made that ~2 GiB of copying per
// line; no real server sends chunk extensions or trailers anywhere near 8 KiB.
const MAX_CHUNK_METADATA_BYTES = 8 * 1024;
// Interim responses (100 Continue, 103 Early Hints) a guest may send before its
// final one. Real apps send one or two; the host egress proxy allows the same 8.
// Unbounded, a guest packing thousands into each read kept the edge's event loop
// copying the rest of the buffer once per interim response.
export const MAX_INTERIM_RESPONSES = 8;
// Distinct response header names (set-cookie aside) a guest may send. Bun's
// Headers.append scans the names it already holds, so N distinct names cost
// O(N^2) on the event loop: 20,000 took 1.1 s on Bun 1.4.2, 60,000 ~15 s, all
// inside a 1 MiB head. Real apps send a few dozen.
export const MAX_RESPONSE_HEADER_NAMES = 256;
// Header lines in all, set-cookie aside: one name repeated is quadratic too (Bun
// joins the values into one growing string), 200,000 "x: v" lines took 1.3 s.
export const MAX_RESPONSE_HEADER_LINES = 1024;
export const MAX_SET_COOKIE_HEADERS = 2048;
/**
 * Guest responses are pull-coupled to the client: once this many bytes are
 * queued for a client that is not reading, the guest socket is paused until
 * the client pulls again. Bun >= 1.4.2 stops pulling at the client socket's
 * writable edge (bunRuntime.ts), so a stalled reader holds this queue, one
 * socket read beyond it and the kernel buffers; never the rest of the response.
 */
// A streamed response body is aborted with a one-line string, not the Error: Bun.serve prints a
// body stream's error itself (its error() handler is not called), and an Error prints with a source
// excerpt, nine log lines per truncated response (prod 2026-11-15: 24 in 6 h at
// sandboxProxy.ts:1575, each a block of code lines in Better Stack). The client sees the same abort
// (ECONNRESET) either way.
export function bodyAbortReason(tag: string, reason: unknown, upstream: string): string {
  const why = reason instanceof Error ? reason.message : String(reason);
  return `[${tag}] response body aborted: ${why.replace(/\s+/g, ' ').slice(0, 200)} (upstream ${upstream})`;
}

export const EDGE_RESPONSE_HIGH_WATER_BYTES = 256 * 1024;
/** Each enqueued chunk is a fresh allocation of at most this size. */
export const EDGE_RESPONSE_MAX_CHUNK_BYTES = 64 * 1024;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function indexOfCRLFCRLF(buf: Uint8Array, from = 0): number {
  for (let i = from; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

function indexOfCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
  return -1;
}

/**
 * Bun.serve's idleTimeout counts only the server's own reads and writes, so a
 * response write-blocked on a slow but progressing reader looks idle: with the
 * kernel and client buffers full, Bun neither writes nor pulls until the
 * reader drains most of them. That can exceed the server timer even for a
 * progressing download. A forward given `idle` holds the server timer
 * at EDGE_DRAIN_IDLE_TIMEOUT_S (never off) while its body is open and bounds
 * the body itself:
 *  - paused (EDGE_RESPONSE_HIGH_WATER_BYTES queued, guest paused): the client
 *    must pull within `clientStallMs`. A live reader pulls each time it has
 *    drained its buffers. The allowed minimum rate depends on those buffers,
 *    which may span several MiB; a stalled pull is not proof of zero wire reads.
 *  - otherwise: guest bytes or a pull within `upstreamIdleMs`, the bound the
 *    server timer gave a silent guest before.
 * Once the body completes the server timer is re-armed for a healthy drain.
 * A failed body instead gets a short timeout: erroring its stream drops the
 * guest socket, but Bun may still hold client output behind a stalled reader.
 */
export const EDGE_CLIENT_STALL_MS = 300_000;
/** Bun caps a per-request timeout at 255 s. */
export const EDGE_DRAIN_IDLE_TIMEOUT_S = 255;
/**
 * How long a guest may take to start its response (the status line and
 * headers) once the edge has handed it the request. Past it the edge answers
 * 504 `response-header-timeout` itself.
 *
 * Before this existed nobody chose the number: the wait was bounded only by
 * Bun's idle timer on the CP's connection (EDGE_IDLE_TIMEOUT_S, 35 s), which a
 * request waiting on a guest's first byte does not reset. Every preview whose
 * app took longer than about 34 s to answer (a non-streaming LLM call, a slow
 * report, a Worker awaiting a slow upstream) came back as a 502 "this sandbox
 * URL is not active", measured on Dev 2026-11-16. 100 s is Cloudflare's
 * origin limit (its 524), the bound most HTTP apps are already written for.
 * Once headers arrive the body has its own limits (EdgeIdleControl), so a
 * streaming response is never cut by this.
 */
export const EDGE_RESPONSE_HEAD_TIMEOUT_MS = 100_000;
/**
 * How long a started response body may send nothing before the edge closes it
 * (EdgeIdleControl.upstreamIdleMs in production). It was the server idle
 * timer's 35 s. Measured on Dev 2026-11-16: a response that sent its headers
 * and then nothing for 45, 70 or 110 s was cut at 35.06 s (curl exit 92). That
 * is the shape of a reasoning model's stream before its first token, or of a
 * job reporting only when done. 100 s, like the head: Cloudflare's limit
 * between two reads from an origin.
 */
export const EDGE_RESPONSE_IDLE_MS = 100_000;
export type EdgeIdleControl = {
  /** Returns the once-only restore: healthy drains stay long, failures are cut. */
  suspend: () => (failed: boolean) => void;
  upstreamIdleMs: number;
  clientStallMs?: number;
};

/**
 * Put `request` (the Request Bun.serve gave fetch()) under a finite drain
 * timeout while its body is open. On normal completion re-arm that timeout so
 * buffered output can drain; on failure give Bun's client connection a 1 s
 * idle timeout instead. Stream errors alone do not close write-blocked output.
 * Idempotent, and never 0 (which would disable the timeout).
 */
export function suspendServerIdleTimeout(server: { timeout: (request: Request, seconds: number) => void }, request: Request, restoreSeconds = EDGE_DRAIN_IDLE_TIMEOUT_S): (failed: boolean) => void {
  // The client may already have disconnected when the body settles.
  const set = (seconds: number) => { try { server.timeout(request, seconds); } catch {} };
  set(restoreSeconds);
  let restored = false;
  return (failed) => {
    if (restored) return;
    restored = true;
    set(failed ? 1 : restoreSeconds);
  };
}

let pausedForwards = 0;
/** Guest forwards whose socket is paused because their client stopped reading. */
export const rawHttpForwardDiagnostics = () => ({ pausedForwards });

/**
 * Forward an HTTP/1.1 request to the guest over a raw TCP socket and stream
 * the response back. Bypasses Bun's `fetch()` so responses with headers larger
 * than Bun's internal cap pass unchanged.
 *
 * Both directions are bounded. Request bodies are streamed one chunk at a time
 * with their declared length or HTTP/1.1 chunked framing. Response bodies are
 * pull-coupled (EDGE_RESPONSE_HIGH_WATER_BYTES). Hop-by-hop headers are
 * stripped both ways (RFC 7230 §6.1); `Connection: close` lets the guest mark
 * a close-delimited body by closing.
 *
 * `onSettled` runs exactly once: at the headers for a refusal or a response
 * without a body, otherwise when the response body closes, errors or is
 * cancelled.
 *
 * No wall-clock dial timeout: a short app-level deadline only biases against
 * slow-but-legit guests under host CPU pressure. The client's own AbortSignal,
 * the kernel TCP retransmit budget (~75 s) and the guest closing bound the
 * connect. The guest's time to start its response is bounded only when
 * `headTimeoutMs` is given (EDGE_RESPONSE_HEAD_TIMEOUT_MS, 100 s, in
 * production), counted from the last request byte.
 */
export function forwardViaRawSocketInner(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  onSettled?: () => void;
  /** Replace the server idle timeout with body-level limits while the body is open. */
  idle?: EdgeIdleControl;
  /**
   * Answer 504 `response-header-timeout` when the guest has not finished its
   * response head this long after the forward began (EDGE_RESPONSE_HEAD_TIMEOUT_MS
   * in production). Absent: no limit of its own.
   */
  headTimeoutMs?: number;
}): Promise<Response> {
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    opts.onSettled?.();
  };
  const refuse = (message: string, status: number, reason: string) => {
    void opts.body?.cancel(new Error(message)).catch(() => {});
    settle();
    return Promise.resolve(edgeVerdict(message, status, reason));
  };
  if (opts.signal?.aborted) return refuse('client aborted', 499, 'client-aborted');

  let declaredLength: number | null = null;
  const rawLength = opts.headers.get('content-length');
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(Number(rawLength))) {
      return refuse('invalid content-length', 400, 'invalid-content-length');
    }
    declaredLength = Number(rawLength);
    if (declaredLength > EDGE_MAX_REQUEST_BODY_BYTES) {
      return refuse('request body too large', 413, 'request-body-too-large');
    }
  }

  let reqText = `${opts.method} ${opts.pathAndQs} HTTP/1.1\r\n`;
  let sawHost = false;
  for (const [key, value] of opts.headers) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'content-length') continue;
    if (lower === 'host') sawHost = true;
    reqText += `${key}: ${value}\r\n`;
  }
  if (!sawHost) reqText += `Host: ${opts.hostname}\r\n`;
  if (opts.body) {
    if (declaredLength !== null) reqText += `Content-Length: ${declaredLength}\r\n`;
    else reqText += 'Transfer-Encoding: chunked\r\n';
  } else if (declaredLength === 0) {
    reqText += 'Content-Length: 0\r\n';
  }
  reqText += 'Connection: close\r\n\r\n';

  const requestReader = opts.body?.getReader();
  const requestChunked = !!requestReader && declaredLength === null;
  let requestSeen = 0;
  let requestEndRead = !requestReader;
  let uploadFinished = false;
  let uploadRunning = false;
  let uploadWriter: ReturnType<typeof createBackpressuredWriter> | undefined =
    createBackpressuredWriter([new TextEncoder().encode(reqText)]);

  return new Promise<Response>((resolve) => {
    let sock: any;
    let resolved = false;
    let dead = false;
    let headersDone = false;
    let body: 'none' | 'open' | 'settled' = 'none';
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let socketPaused = false;
    // The response head accumulates in a buffer that grows by doubling, and the
    // CRLFCRLF search resumes where the last read's search stopped. Before, each
    // socket read copied the whole head so far and re-scanned it from byte 0: a
    // guest trickling a 1 MiB head in small segments cost the edge's single event
    // loop O(n^2) (hundreds of GB of copying), stalling every preview on the host.
    let headerBuf: Uint8Array = new Uint8Array(0);
    let headerLen = 0;
    let headerScan = 0;
    let interim = 0;
    let chunked = false;
    let identityRemaining = -1;
    let chunkBuf: Uint8Array = new Uint8Array(0);
    let chunkRemaining = 0;
    let chunkExpectSize = true;
    let readingTrailers = false;
    // Body-level idle limits (EdgeIdleControl); armed only while the body is open.
    let restoreIdle: ((failed: boolean) => void) | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastProgressAt = 0;
    let pausedAt = 0;
    let headTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHeadTimer = () => { if (headTimer) { clearTimeout(headTimer); headTimer = undefined; } };
    // The guest's time to start answering, counted from the moment the whole
    // request has been written to it (Cloudflare counts its 524 the same way).
    // Counting from the connect would cut a large upload that is still
    // arriving: the guest cannot answer it before the last byte.
    const armHeadTimer = () => {
      const limitMs = opts.headTimeoutMs;
      if (limitMs === undefined || !(limitMs > 0) || headTimer || headersDone || resolved || dead) return;
      headTimer = setTimeout(() => {
        headTimer = undefined;
        if (headersDone || resolved || dead) return;
        console.warn(`[edge] no response head from ${opts.hostname}:${opts.port} within ${limitMs} ms of the request; answering 504`);
        fail('response-header-timeout', 504, new Error('response-header-timeout'),
          `The app in this sandbox did not start its response within ${Math.round(limitMs / 1000)} s (response-header-timeout).`);
      }, limitMs);
    };

    const finish = (failed = false) => {
      clearHeadTimer();
      if (socketPaused) { socketPaused = false; pausedForwards--; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      try { settle(); } finally { const restore = restoreIdle; restoreIdle = undefined; try { restore?.(failed); } catch {} }
    };
    const cleanup = () => { try { opts.signal?.removeEventListener('abort', onAbort); } catch {} };
    const closeSocket = (abrupt = false) => {
      try { abrupt ? sock?.terminate?.() : sock?.end?.(); } catch {}
    };
    const cancelUpload = (reason: unknown) => {
      if (uploadFinished) return;
      uploadFinished = true;
      uploadWriter = undefined;
      void requestReader?.cancel(reason).catch(() => {});
    };
    const closeBody = () => {
      if (body !== 'open') return;
      body = 'settled';
      try { controller!.close(); } catch {}
      finish();
    };
    const errorBody = (reason: unknown) => {
      if (body !== 'open') return;
      body = 'settled';
      try { controller!.error(bodyAbortReason('edge', reason, `${opts.hostname}:${opts.port}`)); } catch {}
      finish(true);
    };
    // Every terminal failure: settle whatever exists, then drop the socket.
    // Resolve BEFORE ending the socket: Bun can deliver `close` synchronously.
    const fail = (reason: string, status = 502, error: unknown = new Error(reason), message = reason) => {
      dead = true;
      cleanup();
      cancelUpload(error);
      errorBody(error);
      if (!resolved) { resolved = true; resolve(edgeVerdict(message, status, reason)); }
      finish(true);
      closeSocket(true);
    };
    const pumpUpload = async (socket: any) => {
      if (uploadRunning || uploadFinished || dead) return;
      uploadRunning = true;
      try {
        while (!dead && !uploadFinished) {
          if (uploadWriter) {
            if (!uploadWriter.pump((bytes) => socket.write(bytes))) return;
            uploadWriter = undefined;
          }
          if (requestEndRead || !requestReader) {
            uploadFinished = true;
            armHeadTimer();
            return;
          }
          let read;
          try { read = await requestReader.read(); }
          catch { return fail('client-aborted-during-upload', 499); }
          if (dead || uploadFinished) return;
          if (read.done) {
            if (declaredLength !== null && requestSeen !== declaredLength) return fail('request-content-length-mismatch', 400);
            requestEndRead = true;
            if (requestChunked) uploadWriter = createBackpressuredWriter([new TextEncoder().encode('0\r\n\r\n')]);
            continue;
          }
          const bytes = read.value;
          requestSeen += bytes.byteLength;
          if (requestSeen > EDGE_MAX_REQUEST_BODY_BYTES) return fail('request-body-too-large', 413);
          if (declaredLength !== null && requestSeen > declaredLength) return fail('request-content-length-mismatch', 400);
          uploadWriter = requestChunked
            ? createBackpressuredWriter([
                new TextEncoder().encode(bytes.byteLength.toString(16) + '\r\n'),
                bytes,
                new TextEncoder().encode('\r\n'),
              ])
            : createBackpressuredWriter([bytes]);
        }
      } finally {
        uploadRunning = false;
      }
    };
    const pauseSocket = () => {
      if (socketPaused || dead) return;
      socketPaused = true;
      pausedAt = Date.now();
      pausedForwards++;
      try { sock?.pause?.(); } catch {}
    };
    const resumeSocket = () => {
      if (!socketPaused) return;
      socketPaused = false;
      pausedForwards--;
      if (!dead) try { sock?.resume?.(); } catch {}
    };
    // Copy into owned chunks (a view would pin the socket read or the header
    // accumulator) and pause the guest once the client queue is full. One
    // socket read can overshoot the high-water mark; nothing more.
    const emit = (data: Uint8Array) => {
      if (body !== 'open' || data.length === 0) return;
      for (let off = 0; off < data.length; off += EDGE_RESPONSE_MAX_CHUNK_BYTES) {
        controller!.enqueue(data.slice(off, Math.min(data.length, off + EDGE_RESPONSE_MAX_CHUNK_BYTES)));
      }
      if ((controller!.desiredSize ?? 1) <= 0) pauseSocket();
    };
    const complete = () => {
      closeBody();
      closeSocket();
    };
    const feed = (data: Uint8Array) => {
      if (dead || body !== 'open') return;
      if (!chunked) {
        if (identityRemaining === 0) return;
        if (identityRemaining > 0) {
          const take = Math.min(identityRemaining, data.length);
          emit(data.subarray(0, take));
          identityRemaining -= take;
          if (identityRemaining === 0) complete();
          return;
        }
        emit(data);
        return;
      }
      if (chunkBuf.length) {
        const joined = new Uint8Array(chunkBuf.length + data.length);
        joined.set(chunkBuf); joined.set(data, chunkBuf.length);
        chunkBuf = joined;
      } else {
        chunkBuf = data;
      }
      while (chunkBuf.length && body === 'open') {
        if (readingTrailers) {
          // Trailers are not forwarded; the body ends at the final CRLF.
          if (chunkBuf.length >= 2 && chunkBuf[0] === 13 && chunkBuf[1] === 10) return complete();
          if (indexOfCRLFCRLF(chunkBuf) >= 0) return complete();
          if (chunkBuf.length > MAX_CHUNK_METADATA_BYTES) return fail('upstream-chunk-trailers-too-large');
          return;
        }
        if (chunkExpectSize) {
          const nl = indexOfCRLF(chunkBuf);
          if (nl < 0) {
            if (chunkBuf.length > MAX_CHUNK_METADATA_BYTES) fail('upstream-chunk-size-too-large');
            return;
          }
          const sizeHex = new TextDecoder('windows-1252').decode(chunkBuf.subarray(0, nl)).split(';')[0].trim();
          if (!/^[0-9a-f]+$/i.test(sizeHex)) return fail('upstream-invalid-chunk-size');
          chunkRemaining = Number.parseInt(sizeHex, 16);
          if (!Number.isSafeInteger(chunkRemaining)) return fail('upstream-invalid-chunk-size');
          chunkBuf = chunkBuf.subarray(nl + 2);
          if (chunkRemaining === 0) { readingTrailers = true; continue; }
          chunkExpectSize = false;
        } else {
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            emit(chunkBuf.subarray(0, take));
            chunkBuf = chunkBuf.subarray(take);
            chunkRemaining -= take;
            if (chunkRemaining > 0) return;
          }
          if (chunkBuf.length < 2) return;
          if (chunkBuf[0] !== 13 || chunkBuf[1] !== 10) return fail('upstream-invalid-chunk-delimiter');
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
      // A leftover view would pin the whole socket read it came from.
      if (chunkBuf.length && chunkBuf.byteLength !== chunkBuf.buffer.byteLength) chunkBuf = chunkBuf.slice();
    };
    const finishHeaders = (): boolean => {
      const raw = headerBuf.subarray(0, headerLen);
      const end = indexOfCRLFCRLF(raw, headerScan);
      // A terminator can straddle two reads: resume 3 bytes back.
      if (end < 0) { headerScan = Math.max(0, headerLen - 3); return false; }
      const rest = raw.subarray(end + 4);
      const lines = new TextDecoder('windows-1252').decode(raw.subarray(0, end)).split('\r\n');
      const status = Number.parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      // A WebSocket upgrade never takes this path (server.ts upgrades with
      // wsProxy.ts, and Upgrade is stripped above), so a 101 here is a guest
      // switching protocols on a request that did not ask to.
      if (status === 101) return fail('upstream-unexpected-upgrade'), true;
      if (status >= 100 && status < 200) {
        // Interim response (100 Continue, 103 Early Hints): not forwarded; the
        // final response follows on the same socket.
        if (++interim > MAX_INTERIM_RESPONSES) return fail('upstream-too-many-interim-responses'), true;
        headerBuf.copyWithin(0, end + 4, headerLen);
        headerLen -= end + 4;
        headerScan = 0;
        return finishHeaders();
      }
      if (!Number.isSafeInteger(status) || status < 200 || status > 599) {
        return fail('upstream-invalid-status'), true;
      }
      const headers = new Headers();
      let upstreamLength = -1;
      const names = new Set<string>();
      let headerLines = 0;
      let setCookieLines = 0;
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon < 0) continue;
        const key = lines[i].slice(0, colon).trim().toLowerCase();
        if (key === 'set-cookie') {
          if (++setCookieLines > MAX_SET_COOKIE_HEADERS) {
            return fail('upstream-too-many-headers'), true;
          }
        } else if (names.add(key).size > MAX_RESPONSE_HEADER_NAMES || ++headerLines > MAX_RESPONSE_HEADER_LINES) {
          return fail('upstream-too-many-headers'), true;
        }
        const value = lines[i].slice(colon + 1).trim();
        if (key === 'transfer-encoding' && value.toLowerCase().includes('chunked')) { chunked = true; continue; }
        if (key === 'content-length') {
          if (!/^\d+$/.test(value)) return fail('upstream-invalid-content-length'), true;
          const parsed = Number(value);
          if (!Number.isSafeInteger(parsed) || (upstreamLength >= 0 && upstreamLength !== parsed)) {
            return fail('upstream-invalid-content-length'), true;
          }
          upstreamLength = parsed;
        }
        if (HOP_BY_HOP.has(key)) continue;
        appendGuestResponseHeader(headers, key, value); // guest cannot forge edge protocol facts
      }
      if (chunked) headers.delete('content-length');
      else if (upstreamLength >= 0) identityRemaining = upstreamLength;
      headersDone = true;
      resolved = true;
      clearHeadTimer();
      headerBuf = new Uint8Array(0);
      headerLen = 0;
      cancelUpload(new Error('guest responded before upload completed'));
      // Only this proxy has established that the response came from the guest.
      // Strip any guest forgery above, then stamp the reserved protocol marker.
      stampGuestResponse(headers);
      const noBody = opts.method.toUpperCase() === 'HEAD' || status === 204 || status === 304
        || (!chunked && identityRemaining === 0);
      if (noBody) {
        resolve(new Response(null, { status, headers }));
        finish();
        closeSocket();
        return true;
      }
      body = 'open';
      if (opts.idle) {
        const { upstreamIdleMs, clientStallMs = EDGE_CLIENT_STALL_MS } = opts.idle;
        // Checked on a coarse tick; a deadline is at most half the shorter limit late.
        const tick = Math.max(50, Math.min(upstreamIdleMs, clientStallMs) / 2);
        const check = () => {
          idleTimer = undefined;
          if (body !== 'open' || dead) return;
          const now = Date.now();
          const stalled = socketPaused;
          const deadline = stalled ? pausedAt + clientStallMs : lastProgressAt + upstreamIdleMs;
          if (now < deadline) { idleTimer = setTimeout(check, Math.min(tick, deadline - now)); return; }
          console.warn(`[edge] ${stalled ? `client read nothing for ${clientStallMs} ms` : `no progress for ${upstreamIdleMs} ms`}; closing ${opts.hostname}:${opts.port}`);
          fail(stalled ? 'client-stalled' : 'response-idle', 504);
        };
        lastProgressAt = Date.now();
        restoreIdle = opts.idle.suspend();
        idleTimer = setTimeout(check, tick);
      }
      const stream = new ReadableStream<Uint8Array>({
        start(c) { controller = c; },
        // The client drained below the high-water mark: read the guest again.
        pull() { lastProgressAt = Date.now(); resumeSocket(); },
        // Client disconnect (Bun >= 1.4.2 cancels the body) or a consumer that
        // gave up. Drop the guest socket and release admission.
        cancel(reason) {
          if (body !== 'open') return;
          body = 'settled';
          dead = true;
          cleanup();
          cancelUpload(reason);
          finish(true);
          closeSocket(true);
        },
      }, { highWaterMark: EDGE_RESPONSE_HIGH_WATER_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
      resolve(new Response(stream, { status, headers }));
      // `rest` is a view into the header accumulator; emit() copies it.
      if (rest.length) feed(rest);
      return true;
    };

    // `Bun.connect` returns a Promise that REJECTS (ECONNREFUSED / EHOSTUNREACH /
    // DNS) BEFORE any socket callback fires. Without a .catch that rejection is an
    // unhandledRejection → Bun exits the edge process. On a single-host fleet that
    // crash-loops the whole cluster's preview/proxy (observed ~194 restarts =
    // cluster-wide "stuck" outage). Resolve a 502 instead of dying.
    Promise.resolve(Bun.connect({
      hostname: opts.hostname,
      port: opts.port,
      socket: {
        open(socket) {
          sock = socket;
          if (dead) { try { socket.end(); } catch {} return; }
          // Bun's socket.write() SHORT-WRITES once the kernel send buffer fills;
          // the request is drained across `drain` events (socketWrite.ts).
          void pumpUpload(socket);
        },
        drain(socket) { if (!dead) void pumpUpload(socket); },
        data(_socket, data) {
          if (dead) return;
          try {
            const bytes = new Uint8Array(data);
            if (headersDone) { lastProgressAt = Date.now(); return feed(bytes); }
            const total = headerLen + bytes.length;
            if (total > EDGE_MAX_HEADER_BYTES) return fail('upstream-headers-too-large');
            if (total > headerBuf.length) {
              const want = Math.max(total, headerBuf.length * 2, 4096);
              const grown = new Uint8Array(total <= EDGE_MAX_HEADER_BYTES ? Math.min(want, EDGE_MAX_HEADER_BYTES) : want);
              grown.set(headerBuf.subarray(0, headerLen));
              headerBuf = grown;
            }
            headerBuf.set(bytes, headerLen);
            headerLen = total;
            finishHeaders();
          } catch (error) {
            // A response head Headers refuses, or a body the consumer already
            // tore down: either way this forward is over and must settle.
            fail(headersDone ? 'upstream-body-error' : 'upstream-invalid-response-head', 502, error);
          }
        },
        close() {
          cleanup();
          cancelUpload(new Error('guest socket closed'));
          if (body === 'open') {
            // Every byte the socket delivered was parsed in data(), so a body
            // still open here is either close-delimited (done) or truncated.
            if (chunked) errorBody(new Error('upstream-truncated-chunked-body'));
            else if (identityRemaining > 0) errorBody(new Error('upstream-truncated-content-length-body'));
            else closeBody();
          } else if (!resolved) {
            resolved = true;
            resolve(edgeVerdict('upstream closed before headers', 502, 'upstream-closed-before-headers'));
          }
          dead = true;
          finish();
        },
        error(_socket, error) {
          if (!resolved) {
            dead = true;
            cleanup();
            cancelUpload(error);
            resolved = true;
            resolve(edgeVerdict(`upstream error: ${error?.message ?? error}`, 502, 'upstream-error'));
            finish();
            closeSocket(true);
            return;
          }
          fail('upstream-error', 502, error);
        },
      },
    })).then((socket) => {
      sock = socket;
      if (dead) { try { socket.end(); } catch {} }
    }).catch((error) => {
      if (!resolved) {
        dead = true;
        cleanup();
        cancelUpload(error);
        resolved = true;
        resolve(edgeVerdict(`upstream unreachable: ${error?.message ?? error}`, 502, 'upstream-unreachable'));
        finish();
        return;
      }
      fail('upstream-unreachable', 502, error);
    });

    // The client went away (disconnect, or Bun.serve reaping an idle
    // connection): drop the guest socket and settle.
    const onAbort = () => fail('client-aborted', 499, new Error('client-aborted'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Admit a guest transport before connecting (transportAdmission.ts: count-only,
 * per process and per sandbox, never waits). The slot is held until the
 * response settles.
 */
export async function forwardViaRawSocket(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  idle?: EdgeIdleControl;
  headTimeoutMs?: number;
  /** Admission key: the sandbox this request is for. */
  sandboxKey?: string;
  /** The process-wide admission unless a test supplies its own. */
  admission?: Pick<EdgeTransportAdmission, 'acquire'>;
}): Promise<Response> {
  const { admission, sandboxKey, ...forward } = opts;
  let release: () => void;
  try {
    const key = sandboxKey ?? `${opts.hostname}:${opts.port}`;
    release = admission ? admission.acquire(key) : acquireEdgeTransport(key);
  } catch (error) {
    void opts.body?.cancel(error).catch(() => {});
    if (!(error instanceof EdgeTransportExhausted)) throw error;
    return edgeVerdict('guest transport overloaded', 503, 'edge-transport-overloaded', {
      'retry-after': String(EDGE_TRANSPORT_RETRY_AFTER_S),
    });
  }
  return forwardViaRawSocketInner({ ...forward, onSettled: release });
}
