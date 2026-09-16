import { createBackpressuredWriter } from './socketWrite';
import { createDirectResponseBridge, DIRECT_RESPONSE_MAX_CHUNK_BYTES } from './directResponse';
import { acquireEdgeTransport, EdgeTransportExhausted } from './transportAdmission';
import { appendGuestResponseHeader, edgeVerdict, stampGuestResponse } from './verdict';

const EDGE_MAX_HEADER_BYTES = Number.parseInt(process.env.PT_EDGE_MAX_HEADERS_BYTES ?? String(1024 * 1024));
const EDGE_MAX_REQUEST_BODY_BYTES = Number.parseInt(process.env.PT_EDGE_MAX_REQUEST_BODY_BYTES ?? String(128 * 1024 * 1024));
const MAX_CHUNK_METADATA_BYTES = 64 * 1024;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function indexOfCRLFCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

function indexOfCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
  return -1;
}

/**
 * Raw guest HTTP transport used by the host edge.
 *
 * Both directions have one explicit producer chunk in flight. Request bodies
 * are forwarded with their declared length or HTTP/1.1 chunked framing;
 * responses use Bun's direct stream and pause the guest socket at the bridge's
 * fixed high-water mark. Bun 1.4.2 is required for native HTTP drain support.
 */
function forwardViaRawSocketInner(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  onSettled?: () => void;
}): Promise<Response> {
  if (opts.signal?.aborted) {
    void opts.body?.cancel(new Error('client aborted before edge forward')).catch(() => {});
    opts.onSettled?.();
    return Promise.resolve(edgeVerdict('client aborted', 499, 'client-aborted'));
  }

  let declaredLength: number | null = null;
  const rawLength = opts.headers.get('content-length');
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(Number(rawLength))) {
      void opts.body?.cancel(new Error('invalid content-length')).catch(() => {});
      opts.onSettled?.();
      return Promise.resolve(edgeVerdict('invalid content-length', 400, 'invalid-content-length'));
    }
    declaredLength = Number(rawLength);
    if (declaredLength > EDGE_MAX_REQUEST_BODY_BYTES) {
      void opts.body?.cancel(new Error('request body too large')).catch(() => {});
      opts.onSettled?.();
      return Promise.resolve(edgeVerdict('request body too large', 413, 'request-body-too-large'));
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
    let bodyComplete = false;
    let socketPaused = false;
    let upstreamClosed = false;
    let bridge: ReturnType<typeof createDirectResponseBridge> | undefined;
    let headerBuf = new Uint8Array(0);
    let chunked = false;
    let identityRemaining = -1;
    let chunkBuf = new Uint8Array(0);
    let chunkRemaining = 0;
    let chunkExpectSize = true;
    let readingTrailers = false;
    let pendingIdentity = new Uint8Array(0);
    let onAbort = () => {};
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      opts.onSettled?.();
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
    const fail = (reason: string, status = 502) => {
      if (dead) return;
      dead = true;
      cleanup();
      cancelUpload(new Error(reason));
      if (bridge) bridge.error(new Error(reason));
      else if (!resolved) {
        resolved = true;
        settle();
        resolve(edgeVerdict(reason, status, reason));
      }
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
            return;
          }
          let read;
          try { read = await requestReader.read(); }
          catch { return fail('client-aborted-during-upload', 499); }
          if (dead) return;
          if (read.done) {
            if (declaredLength !== null && requestSeen !== declaredLength) return fail('request-content-length-mismatch', 400);
            requestEndRead = true;
            if (requestChunked) {
              uploadWriter = createBackpressuredWriter([new TextEncoder().encode('0\r\n\r\n')]);
            }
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
      try { sock?.pause?.(); } catch {}
    };
    const resumeSocket = () => {
      if (!socketPaused || dead || bridge?.snapshot().backpressured) return;
      socketPaused = false;
      if (!upstreamClosed) try { sock?.resume?.(); } catch {}
    };
    const emit = (data: Uint8Array, maximum = data.length): number => {
      if (!bridge || dead) return 0;
      let accepted = 0;
      const limit = Math.min(maximum, data.length);
      while (accepted < limit) {
        const size = Math.min(DIRECT_RESPONSE_MAX_CHUNK_BYTES, limit - accepted);
        const writable = bridge.write(data.slice(accepted, accepted + size));
        accepted += size;
        if (!writable) { pauseSocket(); break; }
      }
      return accepted;
    };
    const complete = () => {
      if (bodyComplete) return;
      bodyComplete = true;
      bridge?.close();
      closeSocket();
    };
    const finishClosedResponse = () => {
      if (!upstreamClosed || dead || bodyComplete || !bridge || bridge.snapshot().backpressured) return;
      if (chunked) {
        if (chunkBuf.length) feed(new Uint8Array(0));
        if (bodyComplete || bridge.snapshot().backpressured) return;
        dead = true;
        bridge.error(new Error('upstream-truncated-chunked-body'));
        return;
      }
      if (pendingIdentity.length) feed(new Uint8Array(0));
      if (bodyComplete || bridge.snapshot().backpressured) return;
      if (identityRemaining > 0) {
        dead = true;
        bridge.error(new Error('upstream-truncated-content-length-body'));
      } else {
        bodyComplete = true;
        bridge.close();
      }
    };
    const feed = (data: Uint8Array) => {
      if (dead || bodyComplete || !bridge) return;
      if (!chunked) {
        const input = pendingIdentity.length
          ? (() => { const joined = new Uint8Array(pendingIdentity.length + data.length); joined.set(pendingIdentity); joined.set(data, pendingIdentity.length); return joined; })()
          : data;
        pendingIdentity = new Uint8Array(0);
        if (identityRemaining >= 0) {
          const take = Math.min(identityRemaining, input.length);
          const accepted = emit(input, take);
          identityRemaining -= accepted;
          if (accepted < take) pendingIdentity = new Uint8Array(input.subarray(accepted));
          if (identityRemaining === 0) complete();
          return;
        }
        const accepted = emit(input);
        if (accepted < input.length) pendingIdentity = new Uint8Array(input.subarray(accepted));
        return;
      }

      const joined = new Uint8Array(chunkBuf.length + data.length);
      joined.set(chunkBuf); joined.set(data, chunkBuf.length);
      chunkBuf = joined;
      while (chunkBuf.length) {
        if (readingTrailers) {
          if (chunkBuf.length > MAX_CHUNK_METADATA_BYTES) return fail('upstream-chunk-trailers-too-large');
          if (chunkBuf.length >= 2 && chunkBuf[0] === 13 && chunkBuf[1] === 10) return complete();
          if (indexOfCRLFCRLF(chunkBuf) < 0) return;
          return complete();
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
          chunkExpectSize = false;
          if (chunkRemaining === 0) { readingTrailers = true; continue; }
        } else {
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            const accepted = emit(chunkBuf, take);
            chunkBuf = chunkBuf.subarray(accepted);
            chunkRemaining -= accepted;
            if (accepted < take || chunkRemaining > 0) return;
          }
          if (chunkBuf.length < 2) return;
          if (chunkBuf[0] !== 13 || chunkBuf[1] !== 10) return fail('upstream-invalid-chunk-delimiter');
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
    };
    const finishHeaders = (raw: Uint8Array): boolean => {
      const end = indexOfCRLFCRLF(raw);
      if (end < 0) return false;
      const rest = new Uint8Array(raw.subarray(end + 4));
      const lines = new TextDecoder('windows-1252').decode(raw.subarray(0, end)).split('\r\n');
      const status = Number.parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      if (!Number.isSafeInteger(status) || status < 200 || status > 599) {
        return fail('upstream-invalid-status'), true;
      }
      const headers = new Headers();
      let upstreamLength = -1;
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon < 0) continue;
        const key = lines[i].slice(0, colon).trim().toLowerCase();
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
        appendGuestResponseHeader(headers, key, value);
      }
      if (chunked) headers.delete('content-length');
      else if (upstreamLength >= 0) identityRemaining = upstreamLength;
      headersDone = true;
      resolved = true;
      cancelUpload(new Error('guest responded before upload completed'));
      stampGuestResponse(headers);
      const noBody = opts.method.toUpperCase() === 'HEAD' || status === 204 || status === 304;
      if (noBody) {
        bodyComplete = true;
        settle();
        resolve(new Response(null, { status, headers }));
        closeSocket();
        return true;
      }
      bridge = createDirectResponseBridge({
        onBackpressure(paused) {
          if (paused) return pauseSocket();
          if (chunked && chunkBuf.length) feed(new Uint8Array(0));
          else if (!chunked && pendingIdentity.length) feed(new Uint8Array(0));
          finishClosedResponse();
          resumeSocket();
        },
        onSettled: settle,
        onCancel() {
          dead = true;
          cleanup();
          cancelUpload(new Error('response consumer cancelled'));
          closeSocket(true);
        },
      });
      resolve(new Response(bridge.stream, { status, headers }));
      headerBuf = new Uint8Array(0);
      if (!chunked && identityRemaining === 0) complete();
      else if (rest.length) feed(rest);
      return true;
    };

    Promise.resolve(Bun.connect({
      hostname: opts.hostname,
      port: opts.port,
      socket: {
        open(socket) {
          sock = socket;
          if (dead) { try { socket.end(); } catch {} return; }
          void pumpUpload(socket);
        },
        drain(socket) { void pumpUpload(socket); },
        data(_socket, data) {
          if (dead) return;
          const bytes = new Uint8Array(data);
          if (headersDone) return feed(bytes);
          const joined = new Uint8Array(headerBuf.length + bytes.length);
          joined.set(headerBuf); joined.set(bytes, headerBuf.length);
          headerBuf = joined;
          if (headerBuf.length > EDGE_MAX_HEADER_BYTES) return fail('upstream-headers-too-large');
          finishHeaders(headerBuf);
        },
        close() {
          cleanup();
          cancelUpload(new Error('guest socket closed'));
          if (bridge) {
            upstreamClosed = true;
            finishClosedResponse();
          } else if (!resolved) {
            dead = true;
            resolved = true;
            settle();
            resolve(edgeVerdict('upstream closed before headers', 502, 'upstream-closed-before-headers'));
          } else {
            dead = true;
          }
        },
        error(_socket, error) {
          cleanup();
          dead = true;
          cancelUpload(error);
          if (bridge) bridge.error(error);
          else if (!resolved) {
            resolved = true;
            settle();
            resolve(edgeVerdict(`upstream error: ${error?.message ?? error}`, 502, 'upstream-error'));
          }
        },
      },
    })).then((socket) => {
      sock = socket;
      if (dead) { try { socket.end(); } catch {} }
    }).catch((error) => {
      cleanup();
      dead = true;
      cancelUpload(error);
      if (!resolved) {
        resolved = true;
        settle();
        resolve(edgeVerdict(`upstream unreachable: ${error?.message ?? error}`, 502, 'upstream-unreachable'));
      }
    });

    onAbort = () => {
      // A socket error may have marked the forward dead while the returned
      // direct stream is still waiting for its native consumer. Cancellation
      // must still settle that stream and release its admission slot.
      if (dead && !bridge) return;
      dead = true;
      cleanup();
      cancelUpload(new Error('client-aborted'));
      if (bridge) bridge.cancel(new Error('client-aborted'));
      else if (!resolved) { resolved = true; settle(); resolve(edgeVerdict('client aborted', 499, 'client-aborted')); }
      closeSocket(true);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}


/**
 * Admit raw guest transports before connecting. The slot remains held until
 * the direct response bridge reports native HTTP settlement.
 */
export async function forwardViaRawSocket(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
}): Promise<Response> {
  let release: (() => void) | undefined;
  try {
    release = await acquireEdgeTransport(opts.signal);
  } catch (error) {
    void opts.body?.cancel(error).catch(() => {});
    if ((error as Error).name === 'AbortError') {
      return edgeVerdict('client aborted', 499, 'client-aborted');
    }
    const reason = error instanceof EdgeTransportExhausted ? 'edge-transport-overloaded' : 'edge-transport-unavailable';
    return edgeVerdict('guest transport overloaded', 503, reason);
  }

  return forwardViaRawSocketInner({
    ...opts,
    onSettled: () => {
      release?.();
      release = undefined;
    },
  });
}
