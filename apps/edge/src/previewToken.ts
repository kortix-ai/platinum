// Preview-token extraction for the edge proxy. Kept in its own module so the
// header-precedence contract is unit-testable without booting Bun.serve + the
// DB connection that src/server.ts opens on import.
//
// Accepted forms, all carrying the same HMAC token, same verify path:
//   ?t=<token>                    query  — what platinum mints into expose URLs
//   x-pt-token: <token>           header — platinum SDK / dashboard
//   x-pt-preview-token: <token>   header — platinum's preview header
//   x-daytona-preview-token: <token>  header — what the Daytona SDKs send with
//                                 the token our Daytona-compat getPreviewLink
//                                 returns (compat/daytona/router.ts)
//
// `?t=` is highest precedence; `x-pt-preview-token` is the preferred header for
// callers that must carry the token out-of-band (can't append it to the URL).
//
// The Daytona header was dropped in #78, a rename with no security reason
// behind it, while Platinum shipped no Daytona surface. It now does, and a
// Daytona SDK client of a private preview was refused like one with no token
// at all (giga compat.daytona_preview_token, 2026-10-16). It is the same token
// on the same verify path, only another carrier, so it is read last.
export function extractPreviewToken(headers: Headers, url: URL): string | null {
  return url.searchParams.get('t')
    ?? headers.get('x-pt-token')
    ?? headers.get('x-pt-preview-token')
    ?? headers.get('x-daytona-preview-token');
}

const B64U = /^[A-Za-z0-9_-]+$/;
const B64U_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** One spelling per byte string: what the CP mints (hmac.ts) and nothing else. */
export function isCanonicalB64u(v: string): boolean {
  if (!B64U.test(v) || v.length % 4 === 1) return false;
  // The last character's unused low bits must be zero (2 chars → 4 spare bits, 3 chars → 2).
  const rem = v.length % 4;
  if (rem === 0) return true;
  const last = B64U_ALPHABET.indexOf(v[v.length - 1]!);
  const spare = rem === 2 ? 0b1111 : 0b11;
  return (last & spare) === 0;
}

// The one HMAC verifier for preview tokens. The edge runs it on every private
// preview request; the CP runs it too, before it answers a private port's
// WebSocket upgrade, so a missing or bad token is a clean 404 instead of a 101
// followed by close 1011 (giga network.edge_websocket, 2026-10-16). One module
// for both sides, so the two cannot drift. Token: base64url(payload).base64url(hmac),
// payload {s: sandboxId, p: port, g: generation, x: expiresAtUnix} (apps/api/src/hmac.ts).
export async function verifyPreviewToken(
  token: string, secret: string, sandboxId: string, port: number, expectGeneration = 0,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  // Canonical base64url only: the alphabet, no padding, no whitespace, and
  // nothing left in the unused low bits of the last character. Revocation is
  // an exact-string match on the token (server.ts, previewRevocation.ts), and
  // atob() also accepts `+`, `/`, `=`, spaces and non-zero trailing bits, so
  // one token had many spellings and a revoked one came back by re-spelling it.
  if (!parts.every(isCanonicalB64u)) return false;
  const fromB64u = (v: string) => {
    v = v.replace(/-/g, '+').replace(/_/g, '/'); while (v.length % 4) v += '=';
    const raw = atob(v); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try {
    const payloadBytes = fromB64u(parts[0]);
    const sigBytes = fromB64u(parts[1]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, sigBytes, payloadBytes))) return false;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (payload.s !== sandboxId) return false;
    if (payload.p !== port) return false;
    // Generation gate: bumped on revoke. Old tokens carry a stale g (or omit it = 0).
    if ((payload.g ?? 0) !== expectGeneration) return false;
    // Expiry is REQUIRED. `payload.x < nowSec` alone is false for an absent or
    // non-numeric x (undefined < n, NaN < n, 'never' < n are all false), so a
    // signed payload without a usable expiry verified forever. The CP mints x
    // on every token (apps/api/src/hmac.ts, ttl_seconds is a bounded integer),
    // so only a token nobody should hold lacks one.
    if (typeof payload.x !== 'number' || !Number.isFinite(payload.x) || payload.x < nowSec) return false;
    return true;
  } catch { return false; }
}

/**
 * Whether `token` is one the CP minted for this sandbox and has not expired:
 * canonical encoding, a valid HMAC, `s` = sandboxId and a future `x`. Port and
 * generation are NOT judged (the verifier above does that against the route).
 * The CP gateway asks this before it reads token_revocations, so a request
 * carrying a junk or foreign token never costs a database round trip: only a
 * token the sandbox's owner was handed can be on the revocation list.
 */
export async function previewTokenSignedFor(
  token: string, secret: string, sandboxId: string, nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const c = await previewTokenClaims(token, secret, nowSec);
  return c !== null && c.s === sandboxId;
}

/** What a preview token this installation signed says (apps/api/src/hmac.ts). */
export type PreviewTokenClaims = { s: string; p: number; g: number; x: number };

/**
 * The claims of a token the CP signed with `secret` that has not expired:
 * canonical encoding, a valid HMAC, a string `s`, an integer `p`, a finite `x`
 * no earlier than `nowSec`. Null for anything else. Port, sandbox and
 * generation are the caller's to judge (verifyPreviewToken judges all three).
 * The direct listener (directRouting.ts) reads `s` and `p` from here before it
 * asks the control plane anything, so a junk or foreign token costs no
 * round trip.
 */
export async function previewTokenClaims(
  token: string, secret: string, nowSec: number = Math.floor(Date.now() / 1000),
): Promise<PreviewTokenClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts.every(isCanonicalB64u)) return null;
  const fromB64u = (v: string) => {
    v = v.replace(/-/g, '+').replace(/_/g, '/'); while (v.length % 4) v += '=';
    const raw = atob(v); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try {
    const payloadBytes = fromB64u(parts[0]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, fromB64u(parts[1]), payloadBytes))) return null;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (typeof payload?.s !== 'string' || !Number.isSafeInteger(payload.p)) return null;
    if (typeof payload.x !== 'number' || !Number.isFinite(payload.x) || payload.x < nowSec) return null;
    const g = payload.g ?? 0;
    if (!Number.isSafeInteger(g)) return null;
    return { s: payload.s, p: payload.p, g, x: payload.x };
  } catch { return null; }
}

// ── the secret the EDGE verifies with ────────────────────────────────────────
//
// This literal is in the public source (and in apps/api/src/hmac.ts, which
// signs with it on a local dev control plane). A verifier keyed with it accepts
// a token anyone can mint for any (sandbox, port) — a private preview becomes a
// public one. The edge used to fall back to it whenever EDGE_HMAC_SECRET was
// unset, and its only guard (`PT_PRODUCTION === '1'`) could never fire: no
// edge-env writer set PT_PRODUCTION on a host (read-only audit 2026-10-22: 0 of
// 9 Dev/Prod/US edges had it; every one did hold a real 64-char secret). The
// historical trigger is prod node-4, 2026-08-03, which booted with no
// edge-proxy.env at all.
export const PUBLISHED_DEV_PREVIEW_SECRET = 'dev-hmac-secret-change-in-production-please';

export type EdgePreviewSecret = {
  /** The key to verify with, or null: verification is OFF and every private
   *  preview token is refused (public exposures and tunnels still serve). */
  secret: string | null;
  /** Say this at boot when set — the edge is not verifying with a real key. */
  warning?: string;
};

/**
 * Which key the edge verifies preview tokens with. Fails CLOSED:
 *
 *   - a real EDGE_HMAC_SECRET           → that secret
 *   - unset/empty/the published default:
 *       PT_PRODUCTION=1                 → throws: refuse to start (render-edge-env.sh
 *                                         writes PT_PRODUCTION=1 on every host, and
 *                                         refuses to render without a real secret,
 *                                         so a roll can never reach this)
 *       PT_EDGE_ALLOW_DEV_SECRET=1      → the published default (local dev only;
 *                                         `bun run dev` sets it)
 *       otherwise                       → null: refuse every private token, keep
 *                                         serving public ones. Not a throw: a host
 *                                         whose env lost the secret should lose its
 *                                         private previews, not all of :80.
 */
export function resolveEdgePreviewSecret(env: Record<string, string | undefined>): EdgePreviewSecret {
  const configured = env.EDGE_HMAC_SECRET ?? '';
  if (configured && configured !== PUBLISHED_DEV_PREVIEW_SECRET) return { secret: configured };
  const what = configured ? 'the published dev default' : 'unset';
  if (env.PT_PRODUCTION === '1') {
    throw new Error(`refusing to start: EDGE_HMAC_SECRET is ${what} but PT_PRODUCTION=1 — generate a real secret (openssl rand -hex 32) and match it to the CP`);
  }
  if (env.PT_EDGE_ALLOW_DEV_SECRET === '1') {
    return { secret: PUBLISHED_DEV_PREVIEW_SECRET, warning: 'verifying preview tokens with the PUBLISHED dev secret (PT_EDGE_ALLOW_DEV_SECRET=1) — anyone can mint a token; never on a reachable host' };
  }
  return { secret: null, warning: `EDGE_HMAC_SECRET is ${what}: every private preview token is REFUSED until a real secret matching the CP is set (local dev: PT_EDGE_ALLOW_DEV_SECRET=1)` };
}
