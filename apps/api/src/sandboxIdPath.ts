// The sandbox id a compat surface hands out is not the one native routes match.
//
// Daytona and E2B callers get the DNS-safe short id: the ULID lowercased,
// without `sbx_` (compat/core/sandboxService.ts shortId). Platinum stores
// `sbx_<ULID>` uppercase and every native /v1/sandboxes/:id handler matches it
// exactly, so a caller who took an id from a compat response and used it on
// /v1 got 404 for a sandbox it owns. The ingress canonicalizes the path
// segment once, ahead of the terminal upgrade and of Hono, so every route,
// cache key and scope check sees the stored id.
//
// Only a segment that IS a ULID (optionally `sbx_`-prefixed, any case) is
// touched: Crockford base32, 26 chars, a timestamp that starts 0-7. A literal
// route word never has that shape.
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const SBX_PATH = /^\/v1\/sandboxes\/([^/]+)(\/.*)?$/;

/** `sbx_<ULID>` uppercase for any spelling of a sandbox ULID, else null. */
export function canonicalSandboxId(seg: string): string | null {
  const body = /^sbx_/i.test(seg) ? seg.slice(4) : seg;
  return ULID.test(body) ? `sbx_${body.toUpperCase()}` : null;
}

/** The /v1/sandboxes/:id path with the stored id spelling, or null when it already has it
 *  (or is not a sandbox-id path). */
export function canonicalSandboxPath(pathname: string): string | null {
  const m = SBX_PATH.exec(pathname);
  if (!m) return null;
  const canon = canonicalSandboxId(m[1]);
  if (!canon || canon === m[1]) return null;
  return `/v1/sandboxes/${canon}${m[2] ?? ''}`;
}

/** The same request addressed to the canonical path, or null when it already is.
 *  Body, headers, method and abort signal carry over; the body is streamed, not read. */
export function canonicalSandboxRequest(req: Request): Request | null {
  const url = new URL(req.url);
  const path = canonicalSandboxPath(url.pathname);
  if (!path) return null;
  const withBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(new URL(path + url.search, url).toString(), {
    method: req.method, headers: req.headers, signal: req.signal,
    body: withBody ? req.body : undefined, duplex: 'half',
  } as RequestInit);
}
