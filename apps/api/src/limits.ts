// Request-body size limits. One source of truth so the Bun transport cap and
// the per-route application checks agree.
//
// MAX_REQUEST_BODY_BYTES is the hard cap on Bun.serve (server.ts). Without it
// Bun applies its built-in 128 MiB default; we set it explicitly so the cap is
// documented and operator-tunable. When a request body EXCEEDS this, Bun aborts
// it mid-stream — and for a route that streams the body straight upstream, that
// abort surfaces to the caller as a confusing 500, not a 413, because the
// upstream fetch breaks while the proxy is still forwarding bytes. So any
// streamed-body route should reject oversize UP FRONT on the Content-Length
// header and return a clean 413, before a single byte is read.
// Parse a byte-count env var: accept only a finite, positive integer; anything
// else (unset, non-numeric, 0, negative, fractional) falls back to the default.
// Guards against footguns like PT_MAX_REQUEST_BODY_BYTES=-1, which is truthy and
// would otherwise propagate straight into Bun.serve and reject every request.
function byteEnv(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}

export const MAX_REQUEST_BODY_BYTES = byteEnv('PT_MAX_REQUEST_BODY_BYTES', 128 * 1024 * 1024);

// Bun.serve's own cap (server.ts): the largest body a route exempt from
// MAX_REQUEST_BODY_BYTES takes, a shared volume's file PUT, which streams to
// the volume and is bounded by the volume's size. Every other route is held to
// MAX_REQUEST_BODY_BYTES at ingress (requestBodyCap.ts).
export const STREAMED_BODY_MAX_BYTES = Math.max(MAX_REQUEST_BODY_BYTES, byteEnv('PT_MAX_STREAMED_BODY_BYTES', 1024 ** 4));

// Bun.serve idleTimeout (server.ts). A connection that reads or writes nothing
// for this long is closed, so every route-level receive idle limit must sit
// below it or it can never answer (see fileUploadSpool.ts).
export const SERVER_IDLE_TIMEOUT_S = 60;

// The Keep-Alive hint on every Bun response (automationPolicy.ts): how long a
// client may keep an idle HTTP/1.1 connection to this server. Node's fetch
// keeps one only 4 s without a hint, so a client calling every 5 s or more
// reconnected each time. Below SERVER_IDLE_TIMEOUT_S, so Bun never closes a
// connection a client still trusts. Caddy drops it (hop-by-hop) and sends its
// own on the public API names (infra/caddy/install-api-keepalive.sh).
// A per-request server.timeout() (responseStream.ts setServerRequestTimeout)
// outlives its request and becomes the connection's idle timeout: a healthy
// response must never leave it below this hint (today 85, 150 or 255 s; 1 s
// only after a failed stream, whose connection the client drops anyway).
export const KEEP_ALIVE_HINT_S = SERVER_IDLE_TIMEOUT_S - 10;

// Per-request cap for a single ranged file read (GET /v1/sandboxes/:id/files with
// offset/limit). A ranged read exists to fetch a small window cheaply, so the cap
// is deliberately far below the 256 MiB whole-file buffer — callers wanting the
// whole file omit the range params and hit the unchanged full-read path.
export const MAX_RANGE_READ_BYTES = byteEnv('PT_MAX_RANGE_READ_BYTES', 50 * 1024 * 1024);
