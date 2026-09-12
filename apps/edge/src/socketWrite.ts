// A raw-socket request writer that survives backpressure.
//
// Bun's `socket.write(buf)` returns the number of bytes it actually queued and
// can SHORT-WRITE the moment the kernel send buffer fills: the unwritten tail is
// dropped silently — no error, no return-value inspection, no retry. Both
// raw-socket forwarders (the host `apps/edge` proxy and the CP `apps/api` proxy) issued a
// single `s.write(reqBytes); s.write(reqBodyBytes)` per request, so every body
// larger than the socket send buffer was truncated mid-flight. The upstream
// then blocked waiting for the `Content-Length` bytes that never arrived, and
// the request 502'd at the proxy budget (~34 s in prod). This silently broke
// every file upload past ~64 KiB–1 MiB (the exact cliff is `net.ipv4.tcp_wmem`,
// so it varies per host); Kortix `POST /file/upload` was the visible victim.
//
// `createBackpressuredWriter` concatenates the preamble + body once and drains
// it across as many `drain` events as backpressure demands. It is socket-
// agnostic and pure: `pump` takes the raw `write` function so it is testable
// without a real socket, and returns whether the whole buffer is flushed.
//
// Mirror of `apps/api/src/socketWrite.ts` — the two forwarders are deliberate
// twins (see the "Mirror the CP fix" note in `apps/edge/src/server.ts`). Keep
// them identical.
export interface BackpressuredWriter {
  /**
   * Flush as much of the remaining buffer as the socket will take. Returns
   * `true` once the whole buffer is written (further calls are no-ops), `false`
   * if backpressure stopped it — call again from the socket's `drain` handler.
   *
   * `write` is `socket.write` bound to the live socket. A non-positive or
   * non-finite return is treated as "buffer full, resume on drain".
   */
  pump(write: (buf: Uint8Array) => number): boolean;
  /** Bytes not yet handed to the socket. 0 once fully flushed. */
  remaining(): number;
}

export function createBackpressuredWriter(
  chunks: Array<Uint8Array | null | undefined>,
): BackpressuredWriter {
  const parts = chunks.filter((c): c is Uint8Array => !!c && c.length > 0);
  const total = parts.reduce((n, c) => n + c.length, 0);
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    buf.set(part, offset);
    offset += part.length;
  }
  let cursor = 0;
  return {
    pump(write) {
      while (cursor < buf.length) {
        const n = write(buf.subarray(cursor));
        if (!Number.isFinite(n) || n <= 0) return false;
        cursor += n;
      }
      return true;
    },
    remaining() {
      return buf.length - cursor;
    },
  };
}
