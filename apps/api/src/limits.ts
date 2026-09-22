// Request-body size limits. One source of truth so the Bun transport cap and
// the per-route application checks agree.
//
// MAX_REQUEST_BODY_BYTES is the hard cap on Bun.serve (server.ts). Without it
// Bun applies its built-in 128 MiB default; we set it explicitly so the cap is
// documented and operator-tunable. When a request body EXCEEDS this, Bun aborts
// it mid-stream — and for a route that streams the body straight upstream (the
// share upload proxies c.req.raw.body to the host-agent), that abort surfaces to
// the caller as a confusing 500, not a 413, because the upstream fetch breaks
// while the proxy is still forwarding bytes. So any streamed-body route should
// reject oversize UP FRONT on the Content-Length header and return a clean 413,
// before a single byte is read — that is what SHARE_MAX_PUT_BYTES is for.
// Parse a byte-count env var: accept only a finite, positive integer; anything
// else (unset, non-numeric, 0, negative, fractional) falls back to the default.
// Guards against footguns like PT_MAX_REQUEST_BODY_BYTES=-1, which is truthy and
// would otherwise propagate straight into Bun.serve and reject every request.
function byteEnv(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}

export const MAX_REQUEST_BODY_BYTES = byteEnv('PT_MAX_REQUEST_BODY_BYTES', 128 * 1024 * 1024);

// Bun.serve idleTimeout (server.ts). A connection that reads or writes nothing
// for this long is closed, so every route-level receive idle limit must sit
// below it or it can never answer (see fileUploadSpool.ts).
export const SERVER_IDLE_TIMEOUT_S = 60;

// Per-request cap for POST /v1/sandboxes/:id/share/put. Defaults to the global
// transport cap and is clamped to it: promising more than Bun will actually
// read would just move the failure back to a mid-stream 500, defeating the
// clean 413. To allow genuinely larger share uploads, raise BOTH this and
// PT_MAX_REQUEST_BODY_BYTES.
//
// NOTE: this caps a single HTTP upload only. It is NOT a defense against a
// tenant filling the host disk — a process inside the guest writes to the
// virtio-fs share directly (no quota), bypassing the control plane entirely.
// That requires a filesystem quota on the share, tracked separately.
export const SHARE_MAX_PUT_BYTES = Math.min(
  byteEnv('PT_SHARE_MAX_PUT_BYTES', MAX_REQUEST_BODY_BYTES),
  MAX_REQUEST_BODY_BYTES,
);

// Per-request cap for a single ranged file read (GET /v1/sandboxes/:id/files with
// offset/limit). A ranged read exists to fetch a small window cheaply, so the cap
// is deliberately far below the 256 MiB whole-file buffer — callers wanting the
// whole file omit the range params and hit the unchanged full-read path.
export const MAX_RANGE_READ_BYTES = byteEnv('PT_MAX_RANGE_READ_BYTES', 50 * 1024 * 1024);
