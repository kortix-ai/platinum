// DIRECT ROUTING: A CLIENT REACHES THE HOST THAT RUNS ITS SANDBOX, NOT THE REGION'S CONTROL PLANE.
//
// The ordinary path for a preview or a browser's CDP connection is
//
//   client → Caddy on the CP (*.<region>.sbx.<dom>, TLS) → Bun CP → host public_ip:80 → guest
//
// and the host's :80 refuses every peer but its CP (peerGate.ts). A host 7 ms from its CP pays
// those 7 ms on every CDP round trip, about 75 of them per agent action loop.
//
// The direct path is a second listener on the host edge (server.ts, EDGE_DIRECT_PORT, TLS):
//
//   client → host public_ip:443 (`<port>-<sbx short id>.<host label>.<suffix>`) → guest
//
// It keeps the CP path's guarantees by splitting them in two:
//
//   - what needs no database, the edge checks itself with the code the CP path already shares
//     with it: the Host names THIS host; a preview token is present, signed by this installation,
//     unexpired, for this sandbox and port; route hints, TCP-tunnel claims and every x-pt-* header
//     from the client are ignored; platform cookies are stripped both ways (forwardHeaders.ts,
//     platformCookies.ts); a browser's display stream and live links never go direct;
//   - what needs the database, the CP decides, once per connection (and at most once per
//     admission TTL for plain HTTP): POST /internal/hosts/self/direct-admit (the org's grant, the
//     sandbox placed on this host, the port's exposure and generation, the revocation list, an
//     active handoff, a restricted browser not yet current, a session that ends on idle). The
//     route it answers is the only route a direct request is ever served with.
//
// An open direct socket is held to its grant: the edge reports every open socket every
// EDGE_DIRECT_SYNC_MS (POST /internal/hosts/self/direct-sync, with the requests served and the
// sandboxes active since the last report, which the CP meters and counts as activity), the CP
// judges each one again and names the ones to close, and a socket no report has covered for
// EDGE_DIRECT_LEASE_MS is closed by the edge itself. A handoff (a person takes the browser) does
// not wait for that: the CP tells the host edge to close the browser's direct sockets and to
// refuse new ones for a while before the person's input can open (DIRECT_CLOSE_*, below).
//
// This module is the part both sides need to agree on byte for byte: the hostname grammar, the
// refusals, and the close claim. The CP imports it the way it imports previewToken.ts.

/** The label of a host in direct hostnames: its id without `host_`, lower case, one DNS label.
 *  Null for an id that cannot be one (a legacy hand-picked id with `.` or `_`): no direct
 *  routing for that host. */
export function directHostLabel(hostId: string | null | undefined): string | null {
  const l = String(hostId ?? '').trim().replace(/^host_/i, '').toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l) ? l : null;
}

// The suffix every host's direct names sit under is its own registrable domain, never the
// dashboard's (apps/api/src/directSuffix.ts says why and refuses one that is): EDGE_DIRECT_SUFFIX
// here, PT_DIRECT_SUFFIX on the control plane, the same value.

/** One host's wildcard: `*.<label>.<suffix>`, the only name its certificate carries. */
export function directWildcard(label: string, suffix: string): string {
  return `*.${label}.${suffix}`;
}

/** The direct hostname of a sandbox port on a host. */
export function directHostname(port: number, sbxId: string, label: string, suffix: string): string {
  return `${port}-${sbxId.replace(/^sbx_/i, '').toLowerCase()}.${label}.${suffix}`;
}

/**
 * `<port>-<short id>.<label>.<suffix>` exactly, for THIS host's label and suffix: the first label
 * is the sandbox grammar (sandboxHost.ts), and nothing may sit between it and the host's label.
 * Anything else (another host's label, the region's preview domain, an IP, an extra label) is
 * null: a request for it is not this listener's to serve. A `:port` on the Host is ignored.
 */
export function parseDirectHost(host: string, label: string, suffix: string): { port: number; shortId: string } | null {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  const tail = `.${label}.${suffix}`;
  if (!label || !suffix || !h.endsWith(tail)) return null;
  const first = h.slice(0, h.length - tail.length);
  const m = /^(\d{1,5})-([0-9a-hjkmnp-tv-z]{26})$/.exec(first);
  if (!m) return null;
  const port = Number(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2]! };
}

/** A live link's token (apps/api/src/browsers/live.ts): `lv1.<payload>.<sig>`. Live links are the
 *  control plane's to relay message by message (liveRelay.ts); one never goes direct. */
export const LIVE_TOKEN_PREFIX = 'lv1';
export const isLiveTokenShape = (t: string | null | undefined): boolean => typeof t === 'string' && t.startsWith(`${LIVE_TOKEN_PREFIX}.`);

/** A path the browser's guest could take for its display stream (SCREEN_PATH, `/.pt/screen`). It
 *  takes SCREEN_PATH exactly as it receives it (guest/screen.cjs); this judges loosely (any `.pt`
 *  segment, any case, decoded), so no spelling a proxy might normalize on the way reaches the
 *  screen unchecked. The stream is a person's view, opened only with a live link through a control
 *  plane: liveRelay.ts screenRefusal refuses a preview token on it, and the direct listener refuses
 *  it on a browser's port whatever the token. */
export function screenPathLike(pathname: string): boolean {
  let p = pathname;
  for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { break; } }
  return /(^|[/\\])\.pt([/\\?#;]|$)/i.test(p);
}

// ── responses ────────────────────────────────────────────────────────────────

/**
 * The headers Caddy adds to every preview on the CP path (infra/caddy/Caddyfile
 * security_headers_frameable): the direct listener is the TLS terminator now, so it adds them.
 * The CSP is APPENDED (Caddy's `+Content-Security-Policy`): a second header line never replaces
 * an app's own policy, and a browser enforces both.
 */
export const DIRECT_FRAME_ANCESTORS = 'frame-ancestors https://platinum.dev https://www.platinum.dev https://app.platinum.dev';
export function applyDirectSecurityHeaders(h: Headers): void {
  h.delete('server');
  h.delete('x-powered-by');
  h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'no-referrer');
  h.append('content-security-policy', DIRECT_FRAME_ANCESTORS);
}

// ── the control plane's close claim ──────────────────────────────────────────
//
// A handoff (apps/api/src/browsers/live.ts startHandoff) must not let the person's input open while
// an agent can still drive the browser on a direct socket: the CP path holds that socket's
// commands (liveRelay.ts), the direct path cannot. So, after the handoff's row is written and
// before its input can open, the CP sends the host edge one request over the path it already uses
// for every preview (CP → host public_ip:EDGE_PORT): Host DIRECT_CONTROL_HOST, the claim in
// DIRECT_CLOSE_HEADER. The edge closes every direct socket of that sandbox and refuses direct
// requests for it for `b` ms, longer than any admission can be in flight (an admission answered
// before the handoff committed must not open a socket after this close), and answers 200 only
// once it has. The CP fails the handoff's start without that 200. Admissions read after the row
// committed refuse the handoff themselves, and the sync closes anything else on its next report.
//
// The claim is an HMAC under a key derived from EDGE_HMAC_SECRET (both sides hold it; no new
// secret), bound to the sandbox and an issue time; one older than DIRECT_CLOSE_MAX_AGE_S is
// refused. A replay inside that window repeats an idempotent close: it can cut a sandbox's direct
// sockets again, and the client reconnects (or uses its control-plane URL). It is never served by
// the peer gate's audit mode alone: no valid claim, no close.

export const DIRECT_CONTROL_HOST = 'direct-control.pt.invalid';
export const DIRECT_CLOSE_HEADER = 'x-pt-direct-close';
export const DIRECT_CLOSE_MAX_AGE_S = 30;
/** How long a close keeps refusing direct requests for its sandbox, unless the claim names less. */
export const DIRECT_CLOSE_BLOCK_MS_DEFAULT = 30_000;
export const DIRECT_CLOSE_BLOCK_MS_MAX = 120_000;

export type DirectCloseClaim = { s: string; b: number; iat: number };

const b64u = (u: Uint8Array): string => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64u = (v: string): Uint8Array<ArrayBuffer> => {
  v = v.replace(/-/g, '+').replace(/_/g, '/'); while (v.length % 4) v += '=';
  const raw = atob(v); const u = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
};

async function closeKey(secret: string, usage: 'sign' | 'verify', label = 'pt-direct-close/v1'): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = new Uint8Array(await crypto.subtle.sign('HMAC', root, new TextEncoder().encode(label)));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

const SANDBOX_ID = /^sbx_[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$/;

export async function signDirectClose(secret: string, claim: DirectCloseClaim): Promise<string> {
  const payload = b64u(new TextEncoder().encode(JSON.stringify(claim)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await closeKey(secret, 'sign'), new TextEncoder().encode(payload)));
  return `${payload}.${b64u(sig)}`;
}

/** The claim when the header is one this installation signed, recently, for a sandbox id;
 *  null otherwise. `b` comes back clamped to (0, DIRECT_CLOSE_BLOCK_MS_MAX]. */
export async function verifyDirectClose(secret: string | null, header: string | null, nowSec = Math.floor(Date.now() / 1000)): Promise<DirectCloseClaim | null> {
  if (!secret || !header || header.length > 1024) return null;
  const parts = header.split('.');
  if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await closeKey(secret, 'verify'), fromB64u(parts[1]!), new TextEncoder().encode(parts[0]!));
    if (!ok) return null;
    const c = JSON.parse(new TextDecoder().decode(fromB64u(parts[0]!)));
    if (typeof c?.s !== 'string' || !SANDBOX_ID.test(c.s)) return null;
    if (!Number.isSafeInteger(c.iat) || Math.abs(nowSec - c.iat) > DIRECT_CLOSE_MAX_AGE_S) return null;
    const b = Number.isSafeInteger(c.b) && c.b > 0 ? Math.min(c.b, DIRECT_CLOSE_BLOCK_MS_MAX) : DIRECT_CLOSE_BLOCK_MS_DEFAULT;
    return { s: c.s, b, iat: c.iat };
  } catch { return null; }
}

// ── the direct process's answer to a relayed close ─────────────────────────────
//
// When the listener runs in its own process, :80 relays the CP's close to it over a unix socket
// and relays its answer back. The answer is signed (a key derived from EDGE_HMAC_SECRET apart from
// the claim's, bound to the claim, the status and the body), so nothing else that could listen on
// that path can answer "closed" for it: an unsigned or altered answer is a 503 and the handoff waits.

export const DIRECT_CLOSE_ACK_HEADER = 'x-pt-direct-close-ack';
const ackPayload = (claim: string, status: number, body: string) => new TextEncoder().encode(`${claim}\n${status}\n${body}`);

export async function signDirectCloseAck(secret: string, claim: string, status: number, body: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', await closeKey(secret, 'sign', 'pt-direct-close-ack/v1'), ackPayload(claim, status, body))));
}

export async function verifyDirectCloseAck(secret: string | null, claim: string, status: number, body: string, ack: string | null): Promise<boolean> {
  if (!secret || !ack || !/^[A-Za-z0-9_-]{20,100}$/.test(ack)) return false;
  try { return await crypto.subtle.verify('HMAC', await closeKey(secret, 'verify', 'pt-direct-close-ack/v1'), fromB64u(ack), ackPayload(claim, status, body)); }
  catch { return false; }
}
