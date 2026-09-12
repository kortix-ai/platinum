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
