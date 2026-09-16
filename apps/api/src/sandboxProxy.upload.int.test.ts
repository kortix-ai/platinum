import { expect, test } from 'bun:test';
import { forwardOverTcp } from './sandboxProxy';

// Regression for the silent upload truncation: Bun's socket.write() short-writes
// once the kernel send buffer fills, and the old forwarder issued a single
// write() for the request body — so any body larger than the loopback send
// buffer (empirically ~320 KiB here) was dropped mid-flight and the upstream
// hung on the missing Content-Length bytes. This drives the REAL forwarder
// against a REAL upstream that counts the bytes it actually receives.
//
// A raw Bun.listen upstream (not Bun.serve) so we control exactly when the
// response is written: we reply only after the full declared Content-Length has
// arrived. Under the bug that never happens for a large body, so the request
// hangs; the fix drains the whole body across `drain` events and the upstream
// replies with the true received count.
function countingUpstream(): { port: number; stop: () => void } {
  type ConnState = { received: number; expected: number; headerDone: boolean };
  const state = new WeakMap<object, ConnState>();
  const srv = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(s) {
        state.set(s, { received: 0, expected: -1, headerDone: false });
      },
      data(s, chunk) {
        const st = state.get(s);
        if (!st) return;
        const bytes = new Uint8Array(chunk);
        if (!st.headerDone) {
          const text = new TextDecoder().decode(bytes);
          const sep = text.indexOf('\r\n\r\n');
          const cl = /content-length:\s*(\d+)/i.exec(text);
          if (cl) st.expected = Number(cl[1]);
          if (sep >= 0) {
            st.headerDone = true;
            // Bytes after the header separator are body bytes.
            st.received += bytes.length - (sep + 4);
          }
        } else {
          st.received += bytes.length;
        }
        if (st.headerDone && st.expected >= 0 && st.received >= st.expected) {
          const body = JSON.stringify({ received: st.received });
          s.write(
            new TextEncoder().encode(
              `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
            ),
          );
        }
      },
      close() {},
      error() {},
    },
  });
  return { port: srv.port, stop: () => srv.stop(true) };
}

function buildRequest(bodyLen: number): { reqBytes: Uint8Array; reqBodyBytes: Uint8Array } {
  const body = new Uint8Array(bodyLen).fill(66);
  const head =
    `POST /file/upload HTTP/1.1\r\nhost: x\r\ncontent-type: application/octet-stream\r\n` +
    `content-length: ${bodyLen}\r\nconnection: close\r\n\r\n`;
  return { reqBytes: new TextEncoder().encode(head), reqBodyBytes: body };
}

async function uploadOf(bytes: number): Promise<number> {
  const up = countingUpstream();
  try {
    const { reqBytes, reqBodyBytes } = buildRequest(bytes);
    const res = await forwardOverTcp({
      hostname: '127.0.0.1',
      port: up.port,
      reqBytes,
      reqBodyBytes,
      signal: AbortSignal.timeout(15_000),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { received: number };
    return json.received;
  } finally {
    up.stop();
  }
}

test('a 64 KiB body is forwarded whole (the size that already worked)', async () => {
  expect(await uploadOf(64 * 1024)).toBe(64 * 1024);
});

test('a 1 MiB body is forwarded whole across socket backpressure', async () => {
  expect(await uploadOf(1024 * 1024)).toBe(1024 * 1024);
});

test('a 16 MiB body is forwarded whole across many drains', async () => {
  expect(await uploadOf(16 * 1024 * 1024)).toBe(16 * 1024 * 1024);
});

function patternedStream(total: number, chunkSize = 64 * 1024) {
  let offset = 0;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (offset >= total) return controller.close();
      const n = Math.min(chunkSize, total - offset);
      const chunk = new Uint8Array(n);
      for (let i = 0; i < n; i++) chunk[i] = (offset + i) % 251;
      offset += n;
      controller.enqueue(chunk);
    },
  });
  return { stream, pulls: () => pulls };
}

function httpBodyUpstream() {
  let received = 0;
  let checksum = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = new Uint8Array(await req.arrayBuffer());
      received = body.byteLength;
      for (const byte of body) checksum = (checksum + byte) >>> 0;
      return Response.json({ received, checksum });
    },
  });
  if (server.port == null) throw new Error('upload test server did not bind a port');
  return { port: server.port, stop: () => server.stop(true), received: () => received, checksum: () => checksum };
}

test('an unknown-length upload is streamed with valid chunked framing and exact bytes', async () => {
  const total = 8 * 1024 * 1024 + 17;
  const source = patternedStream(total);
  const up = httpBodyUpstream();
  let released = 0;
  try {
    const head = new TextEncoder().encode(
      'POST /upload HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n',
    );
    const res = await forwardOverTcp({
      hostname: '127.0.0.1', port: up.port, reqBytes: head, reqBodyBytes: null,
      reqBodyStream: source.stream, requestBodyLength: null,
      onRequestBytesReleased: () => released++, signal: AbortSignal.timeout(15_000),
    });
    expect(res.status).toBe(200);
    const got = await res.json() as { received: number; checksum: number };
    let expected = 0;
    for (let i = 0; i < total; i++) expected = (expected + (i % 251)) >>> 0;
    expect(got).toEqual({ received: total, checksum: expected });
    expect(released).toBe(1);
    expect(source.pulls()).toBeGreaterThan(1);
  } finally { up.stop(); }
}, 20_000);

test('a declared upload is streamed without transfer re-framing', async () => {
  const total = 4 * 1024 * 1024 + 3;
  const source = patternedStream(total);
  const up = httpBodyUpstream();
  try {
    const head = new TextEncoder().encode(
      `POST /upload HTTP/1.1\r\nhost: x\r\ncontent-length: ${total}\r\nconnection: close\r\n\r\n`,
    );
    const res = await forwardOverTcp({
      hostname: '127.0.0.1', port: up.port, reqBytes: head, reqBodyBytes: null,
      reqBodyStream: source.stream, requestBodyLength: total, signal: AbortSignal.timeout(15_000),
    });
    expect((await res.json() as { received: number }).received).toBe(total);
  } finally { up.stop(); }
}, 20_000);

test('a stalled upstream stops pulling the upload stream and abort releases it', async () => {
  let accepted = 0;
  let closed = 0;
  const listener = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open(s) { accepted++; s.pause(); },
      data() {},
      close() { closed++; },
      error() {},
    },
  });
  const source = patternedStream(128 * 1024 * 1024);
  const ac = new AbortController();
  let released = 0;
  setTimeout(() => ac.abort(), 100);
  try {
    const head = new TextEncoder().encode(
      `POST /upload HTTP/1.1\r\nhost: x\r\ncontent-length: ${128 * 1024 * 1024}\r\nconnection: close\r\n\r\n`,
    );
    const res = await forwardOverTcp({
      hostname: '127.0.0.1', port: listener.port, reqBytes: head, reqBodyBytes: null,
      reqBodyStream: source.stream, requestBodyLength: 128 * 1024 * 1024,
      onRequestBytesReleased: () => released++, signal: ac.signal,
    });
    expect(res.status).toBe(499);
    await Bun.sleep(100);
    expect(accepted).toBe(1);
    expect(closed).toBe(1);
    expect(released).toBe(1);
    expect(source.pulls()).toBeLessThan(128);
  } finally { listener.stop(true); }
}, 10_000);
