// ── STREAMED RESPONSE BODIES THAT RELEASE WHAT THEY HOLD ────────────────────
//
// A streamed file response holds admission (a transfer slot, a vsock session)
// for as long as the client is downloading, which is long after the handler
// returned. `releaseOnSettle` wraps the source in a pull-based stream and calls
// `release` exactly once when the response settles:
//
//   - the source ends and the stream closes,
//   - the source errors (the stream errors with it),
//   - the consumer cancels (Bun >= 1.4.2 cancels on client disconnect),
//   - or, as a last resort, the wrapper is garbage-collected without ever
//     settling (a Response that was built and then dropped unsent).
//
// Pull-based is the bound: on Bun >= 1.4.2 the native sink stops pulling at the
// socket's writable edge, so a stalled client holds ~7.5 MiB in total rather
// than the file (bunRuntime.ts has the numbers). Each enqueued chunk is at most
// RESPONSE_STREAM_CHUNK_BYTES and owns its own allocation, so a queued chunk
// never pins a large source backing store once the source has moved on.
//
// Content-Length: Bun sends a streamed body chunked even when a length header
// is set, so the size contract for clients is x-total-bytes / x-pt-eof.

export const RESPONSE_STREAM_CHUNK_BYTES = 64 * 1024;

type SettleKind = 'closed' | 'errored' | 'cancelled' | 'collected';

const counters = { active: 0, closed: 0, errored: 0, cancelled: 0, collected: 0, releaseErrors: 0 };

/** Process-wide gauges for /metrics and the memory watch. */
export function responseStreamDiagnostics() {
  return { ...counters };
}

/** Test hook. Only safe with no stream in flight. */
export function _resetResponseStreamDiagnosticsForTests() {
  for (const k of Object.keys(counters) as Array<keyof typeof counters>) counters[k] = 0;
}

// Everything a settle needs, and nothing that references the wrapper stream or
// its controller: the finalization registry holds this strongly, so it must not
// keep the registered stream reachable.
type SettleState = {
  settled: boolean;
  release: (failed: boolean) => void;
  reader: { cancel(reason?: unknown): Promise<void> };
  token: object;
};

function settle(state: SettleState, kind: SettleKind) {
  if (state.settled) return;
  state.settled = true;
  registry.unregister(state.token);
  counters.active--;
  counters[kind]++;
  try {
    state.release(kind !== 'closed');
  } catch (error) {
    counters.releaseErrors++;
    console.error('[responseStream] release threw:', (error as Error)?.stack ?? error);
  }
}

const registry = new FinalizationRegistry<SettleState>((state) => {
  if (state.settled) return;
  state.reader.cancel(new Error('response body collected without settling')).catch(() => {});
  settle(state, 'collected');
});

/** A fresh allocation of at most RESPONSE_STREAM_CHUNK_BYTES that shares nothing with `chunk`. */
function ownedSlice(chunk: Uint8Array, offset: number): Uint8Array {
  const end = Math.min(chunk.byteLength, offset + RESPONSE_STREAM_CHUNK_BYTES);
  // A chunk that already owns exactly its buffer and fits can be passed on as is.
  if (offset === 0 && end === chunk.byteLength && chunk.byteOffset === 0 && chunk.buffer.byteLength === chunk.byteLength) return chunk;
  return chunk.slice(offset, end);
}

function openReader(source: ReadableStream<Uint8Array>) {
  try {
    return { reader: source.getReader() };
  } catch (error) {
    return { error };
  }
}

/**
 * Wrap `source` so `release` runs exactly once with false when the stream closes
 * or true when it errors, is cancelled, or is collected unsettled. `release`
 * must not throw; errors are logged and counted, never propagated into the stream.
 * The caller gives up `source`: it is locked here and cancelled on cancel.
 */
export function releaseOnSettle(source: ReadableStream<Uint8Array>, release: (failed: boolean) => void): ReadableStream<Uint8Array> {
  const opened = openReader(source);
  if ('error' in opened) {
    // A locked or otherwise unusable source: nothing will ever settle it, so
    // release now and hand back a stream that reports the failure.
    try { release(true); } catch {}
    return new ReadableStream<Uint8Array>({ start(c) { c.error(opened.error); } });
  }
  const reader = opened.reader;
  const state: SettleState = { settled: false, release, reader, token: {} };
  counters.active++;
  let pending: Uint8Array | null = null;
  let pendingOffset = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!pending) {
          const { value, done } = await reader.read();
          if (state.settled) return;          // cancelled while the read was in flight
          if (done) {
            controller.close();
            settle(state, 'closed');
            return;
          }
          if (value && value.byteLength > 0) { pending = value; pendingOffset = 0; }
        }
        const out = ownedSlice(pending, pendingOffset);
        pendingOffset += out.byteLength;
        if (pendingOffset >= pending.byteLength) { pending = null; pendingOffset = 0; }
        controller.enqueue(out);
      } catch (error) {
        pending = null;
        if (state.settled) return;
        try { controller.error(error); } catch {}
        try { reader.releaseLock(); } catch {}
        settle(state, 'errored');
      }
    },
    async cancel(reason) {
      pending = null;
      if (state.settled) return;
      settle(state, 'cancelled');
      try { await reader.cancel(reason); } catch {}
    },
  });
  registry.register(stream, state, state.token);
  return stream;
}

// ── BUN.SERVE idleTimeout AND SLOW DOWNLOADS ────────────────────────────────
//
// Bun.serve's idleTimeout (60 s in server.ts) counts only what the server does
// on the socket: reading the request, writing a chunk the body produced. A
// response draining to a slow reader looks idle. A pull-based body fills the
// kernel and client buffers (~0.85-1.5 MiB on loopback), and Bun then neither
// writes nor pulls until the reader has drained most of that; at 8 KiB/s that
// takes ~100 s, so the timer closes a download that is still moving. Nothing
// is logged (the body sees a cancel), and the client only notices once it has
// read what was already buffered: the dev rig's `curl --limit-rate 8k`
// downloads ended at 100-170 s. Bun 1.4.2 repro: idleTimeout 10 s and
// `curl --limit-rate 8k`: 13 pulls (0.85 MiB) in 2 s, none after, closed at 17 s.
//
// A streamed download therefore runs under a longer per-request timeout,
// DRAIN_IDLE_TIMEOUT_S, while its body is open, never under none: a slow reader
// still forces a write every ~100 s at 8 KiB/s, so 255 s serves readers down to
// ~4 KiB/s. A client that stops reading stops Bun pulling, so nothing on the
// body side (the consumer-idle limit in invmAgent.ts included) is ever
// observed; the timer is what cuts it, which cancels the body and settles it.
// Healthy completion re-arms that drain timeout. An error/cancel instead uses
// the minimum nonzero timeout: erroring a backpressured stream alone does not
// close its downstream socket while Bun's native sink has stopped pulling.

/** Bun caps a per-request timeout at 255 s. */
export const DRAIN_IDLE_TIMEOUT_S = 255;

type TimeoutServer = { timeout(request: Request, seconds: number): void };

// server.timeout() acts on the Request Bun handed to fetch(). server.ts hands
// the app a reconstructed one (new Request(req, { headers })), on which the call
// is silently unreliable (Bun 1.4.2: honoured on some connections, ignored on
// others), so the ingress records which original each reconstruction stands for.
const originals = new WeakMap<Request, Request>();

/** Record that `forwarded` stands for `original`, the Request Bun.serve gave fetch(). */
export function bindServerRequest(forwarded: Request, original: Request): void {
  if (forwarded !== original) originals.set(forwarded, original);
}

/**
 * Set the idle timeout of the connection carrying `request` to `seconds`,
 * clamped to Bun's 1..255 (0 would disable it, and a client that stops reading
 * must still be cut). A no-op when `server` is not a Bun server.
 */
export function setServerRequestTimeout(server: unknown, request: Request, seconds: number): void {
  const timeout = (server as Partial<TimeoutServer> | null | undefined)?.timeout;
  if (typeof timeout !== 'function') return;
  const s = Math.max(1, Math.min(DRAIN_IDLE_TIMEOUT_S, Math.ceil(seconds)));
  try { timeout.call(server, originals.get(request) ?? request, s); } catch {}
}

/** Fixed provider relay owns a 600s idle timer which cancels both legs. Bun's
 * per-request timer caps at 255s, so only that explicitly bounded relay may
 * suspend the native timer. Ingress's original request mapping still applies. */
export function disableRelayServerTimeout(server: unknown, request: Request): void {
  const timeout = (server as Partial<TimeoutServer> | null | undefined)?.timeout;
  if (typeof timeout !== 'function') return;
  try { timeout.call(server, originals.get(request) ?? request, 0); } catch {}
}

/**
 * Put `request`'s response under an idle timeout of `restoreSeconds` instead of
 * the server's; the returned function re-arms it on normal completion, or arms
 * a short timeout on failure to close a write-blocked downstream connection.
 * Idempotent. Never 0: a client that stops reading must still be cut. A no-op
 * when `server` is not a Bun server (tests, other runtimes).
 */
export function suspendServerIdleTimeout(server: unknown, request: Request, restoreSeconds = DRAIN_IDLE_TIMEOUT_S): (failed: boolean) => void {
  if (typeof (server as Partial<TimeoutServer> | null | undefined)?.timeout !== 'function') return () => {};
  const set = (seconds: number) => setServerRequestTimeout(server, request, seconds);
  set(restoreSeconds);
  let restored = false;
  return (failed: boolean) => {
    if (restored) return;
    restored = true;
    set(failed ? 1 : restoreSeconds);
  };
}
