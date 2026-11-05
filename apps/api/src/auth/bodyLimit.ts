// Request-body cap for the Better Auth routes (/api/auth/*).
//
// Better Auth reads and parses the whole body of every request it serves, and
// most of its routes (sign-in, sign-up, OAuth token and client registration)
// take no session. Their only limit was the CP-wide 128 MiB request cap: on
// 2026-11-04 a 64 MB sign-in on Dev passed Cloudflare and was parsed in full
// before the 401. Every auth payload is a few hundred bytes. Profile images go
// through /v1/auth/profile, not here.

import { bodyLimit } from 'hono/body-limit';

/** Largest body any /api/auth route accepts. */
export const AUTH_BODY_MAX_BYTES = 1024 * 1024;

/** Refuses an over-cap body with 413 before any auth code reads it: by the
 *  declared Content-Length, or (chunked) by counting at most the cap. */
export const authBodyLimit = bodyLimit({
  maxSize: AUTH_BODY_MAX_BYTES,
  onError: (c) => c.json(
    { error: 'request body too large', code: 'payload_too_large', max_bytes: AUTH_BODY_MAX_BYTES },
    413,
  ),
});
