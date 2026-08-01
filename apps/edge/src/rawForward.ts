// Raw-TCP HTTP/1.1 forwarder for the edge proxy — extracted from server.ts so
// it can be tested without booting the edge (server.ts connects to Postgres and
// binds the listen port at import time).
//
// Bypasses Bun's `fetch()` entirely so responses with headers larger than
// Bun's internal cap (~16 KiB) pass through unchanged. Body framing handled:
// Transfer-Encoding: chunked, Content-Length, and close-delimited identity.
// Hop-by-hop headers stripped both directions per RFC 7230 §6.1. We send
// `Connection: close` so the upstream signals EOF by closing.

// HTTP forward: max response-headers section size from in-VM service.
// 1 MiB matches Caddy's default and accommodates any sane real-world app
// (1500+ Set-Cookie + CSP + Link/preload + caching headers verified).
// Override via PT_EDGE_MAX_HEADERS_BYTES if a future workload needs more.
export const EDGE_MAX_HEADER_BYTES = parseInt(process.env.PT_EDGE_MAX_HEADERS_BYTES ?? String(1024 * 1024));

export const EDGE_HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

// indexOf for the \r\n\r\n header/body delimiter in a Uint8Array.
function indexOfCRLFCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) return i;
  }
  return -1;
}
function indexOfCRLF(buf: Uint8Array, from = 0): number {
  for (let i = from; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

// No wall-clock dial / first-byte timeout on this path. An app-level deadline
// here just biases against slow-but-legit upstreams during host CPU pressure
// (user-reported false-negative 5xx pattern). What bounds the wait instead:
//   1. The client's own AbortSignal (req.signal) — when the browser /
//      curl gives up we close the upstream socket immediately.
//   2. Kernel TCP retransmit budget — ~75 s max before SYN retries give up.
//   3. The upstream eventually responding or closing.
export async function forwardViaRawSocket(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;  // client gave up → close upstream
}): Promise<Response> {
  // Build the HTTP/1.1 request preamble. Headers come from the caller already
  // stripped of hop-by-hop entries; we add Connection: close + Host (caller
  // gave us a Host header already, we just keep it).
  let reqText = `${opts.method} ${opts.pathAndQs} HTTP/1.1\r\n`;
  let sawHost = false;
  let sawContentLength = false;
  for (const [k, v] of opts.headers) {
    const lk = k.toLowerCase();
    if (EDGE_HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host') sawHost = true;
    if (lk === 'content-length') sawContentLength = true;
    reqText += `${k}: ${v}\r\n`;
  }
  if (!sawHost) reqText += `Host: ${opts.hostname}\r\n`;
  reqText += 'Connection: close\r\n';
  // Body: drain into a buffer first so we can set Content-Length.
  let reqBodyBytes: Uint8Array | null = null;
  if (opts.body) {
    const chunks: Uint8Array[] = [];
    const reader = opts.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    reqBodyBytes = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { reqBodyBytes.set(c, o); o += c.byteLength; }
    if (!sawContentLength) reqText += `Content-Length: ${total}\r\n`;
  }
  reqText += '\r\n';
  const reqBytes = new TextEncoder().encode(reqText);

  return await new Promise<Response>((resolve, _reject) => {
    let headerBuf = new Uint8Array(0);
    let headersDone = false;
    let resolved = false;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let chunked = false;
    let identityRemaining = -1;     // -1 = unknown / close-delimited
    let chunkBuf = new Uint8Array(0);
    let chunkRemaining = 0;
    let chunkExpectSize = true;

    const feedBody = (data: Uint8Array) => {
      if (!chunked) {
        if (identityRemaining === 0) return;
        if (identityRemaining > 0) {
          const take = Math.min(identityRemaining, data.length);
          bodyController?.enqueue(take === data.length ? data : data.subarray(0, take));
          identityRemaining -= take;
          if (identityRemaining === 0) {
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
          }
          return;
        }
        bodyController?.enqueue(data);
        return;
      }
      const merged = new Uint8Array(chunkBuf.length + data.length);
      merged.set(chunkBuf, 0); merged.set(data, chunkBuf.length);
      chunkBuf = merged;
      while (chunkBuf.length > 0) {
        if (chunkExpectSize) {
          const nl = indexOfCRLF(chunkBuf);
          if (nl < 0) return;
          const line = new TextDecoder('windows-1252').decode(chunkBuf.subarray(0, nl));
          const sizeHex = line.split(';')[0].trim();
          chunkRemaining = parseInt(sizeHex, 16);
          chunkBuf = chunkBuf.subarray(nl + 2);
          chunkExpectSize = false;
          if (chunkRemaining === 0) {
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
            return;
          }
        } else {
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            bodyController?.enqueue(chunkBuf.subarray(0, take));
            chunkBuf = chunkBuf.subarray(take);
            chunkRemaining -= take;
            if (chunkRemaining > 0) return;
          }
          if (chunkBuf.length < 2) return;
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
    };

    const finishHeaders = (raw: Uint8Array): boolean => {
      const end = indexOfCRLFCRLF(raw);
      if (end < 0) return false;
      const headBytes = raw.subarray(0, end);
      const rest = raw.subarray(end + 4);
      const headText = new TextDecoder('windows-1252').decode(headBytes);
      const lines = headText.split('\r\n');
      const status = parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      const respHeaders = new Headers();
      let upstreamChunked = false;
      let upstreamContentLength = -1;
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx < 0) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (k === 'transfer-encoding' && v.toLowerCase().includes('chunked')) { upstreamChunked = true; continue; }
        if (k === 'content-length') {
          const n = parseInt(v);
          if (Number.isFinite(n) && n >= 0) upstreamContentLength = n;
        }
        if (EDGE_HOP_BY_HOP.has(k)) continue;
        respHeaders.append(k, v);
      }
      chunked = upstreamChunked;
      if (!chunked && upstreamContentLength >= 0) identityRemaining = upstreamContentLength;
      const body = new ReadableStream<Uint8Array>({
        start(c) { bodyController = c; },
        cancel() { try { sock.end(); } catch {} },
      });
      headersDone = true;
      resolved = true;
      resolve(new Response(body, { status, headers: respHeaders }));
      if (!chunked && identityRemaining === 0) {
        try { bodyController?.close(); } catch {}
        try { sock.end(); } catch {}
      } else if (rest.length) {
        feedBody(rest);
      }
      return true;
    };

    // `Bun.connect` returns a Promise that REJECTS (ECONNREFUSED / EHOSTUNREACH /
    // DNS) BEFORE any socket callback fires. Without a .catch that rejection is an
    // unhandledRejection → Bun exits the edge process. On a single-host fleet that
    // crash-loops the whole cluster's preview/proxy (observed ~194 restarts =
    // cluster-wide "stuck" outage). Mirror the CP fix (sandboxProxy.ts): wrap in
    // Promise.resolve(...).catch and resolve a 502 instead of dying.
    let sock: any;
    // Bun's socket.write() is a PARTIAL write: it returns how many bytes the
    // kernel accepted and does NOT buffer the remainder. A bare write of a
    // body bigger than the socket send buffer (~128KiB) silently drops the
    // tail — the in-VM service sees Content-Length: N with M < N body bytes,
    // waits forever for the rest, and the request dies as
    // upstream-closed-before-headers. That was the fleet-wide ceiling on
    // sandbox uploads. Queue what the kernel didn't take and keep writing
    // from the drain() callback. (Same fix in the CP's sandboxProxy.ts —
    // the two forwarders mirror each other; change both together.)
    const sendQueue: Uint8Array[] = [];
    const sendMore = (s: any) => {
      while (sendQueue.length) {
        const head = sendQueue[0]!;
        let n: number;
        try { n = s.write(head); } catch { sendQueue.length = 0; return; }
        if (n >= head.byteLength) { sendQueue.shift(); continue; }
        if (n > 0) sendQueue[0] = head.subarray(n);
        return; // kernel buffer full — drain() re-enters
      }
    };
    Promise.resolve(Bun.connect({
      hostname: opts.hostname,
      port: opts.port,
      socket: {
        open(s) {
          sock = s;
          sendQueue.push(reqBytes);
          if (reqBodyBytes) sendQueue.push(reqBodyBytes);
          sendMore(s);
          // If the client (browser / curl) gives up while we're still
          // waiting on the upstream, propagate by closing the socket.
          // No app-level timer — the client's own deadline is the only
          // honest one.
          opts.signal?.addEventListener('abort', () => { try { s.end(); } catch {} });
        },
        drain(s) {
          sendMore(s);
        },
        data(_s, chunk) {
          if (headersDone) { feedBody(new Uint8Array(chunk)); return; }
          const merged = new Uint8Array(headerBuf.length + chunk.length);
          merged.set(headerBuf, 0); merged.set(chunk, headerBuf.length);
          headerBuf = merged;
          if (headerBuf.length > EDGE_MAX_HEADER_BYTES) {
            if (!resolved) {
              resolved = true;
              resolve(new Response(`upstream-headers-too-large (>${EDGE_MAX_HEADER_BYTES} bytes)`, { status: 502 }));
            }
            try { sock?.end?.(); } catch {}
            return;
          }
          finishHeaders(headerBuf);
        },
        close() {
          if (bodyController) try { bodyController.close(); } catch {}
          else if (!resolved) {
            resolved = true;
            resolve(new Response('upstream-closed-before-headers', { status: 502 }));
          }
        },
        error(_s, e) {
          if (bodyController) try { bodyController.error(e); } catch {}
          else if (!resolved) {
            resolved = true;
            resolve(new Response(`upstream-error: ${e?.message ?? e}`, { status: 502 }));
          }
        },
      },
    })).catch((e) => {
      // TCP connect itself failed before any socket callback — the case that was
      // crashing the process. Resolve a 502 so the request fails cleanly.
      if (!resolved) {
        resolved = true;
        resolve(new Response(`upstream-unreachable: ${(e as any)?.message ?? e}`, { status: 502 }));
      }
    });
  });
}
