// The CP → host-edge route hint: decode + verify, in its own module so the
// security checks are unit-testable without booting Bun.serve and the DB
// connection that src/server.ts opens on import (same reason as previewToken.ts).
//
// The hint lets a firewalled host skip its own Postgres lookup: the CP resolves
// the route, signs {id, internalIp, ports, orgId, state, deleted, exposures,
// autoResume, iat} with EDGE_HINT_SECRET (HMAC-SHA256 over the base64 payload),
// and the host edge trusts a valid signature. Because it is a signed credential
// that names an internal IP, two properties matter beyond the signature:
//
//   1. HOST BINDING. The hint must describe the sandbox the request's Host
//      names. Without it a hint validly signed for sandbox A is accepted on a
//      request whose Host is sandbox B — so a hint captured anywhere, replayed
//      against any Host, routes to A's internal IP and exposures.
//   2. EXPIRY. The hint carries an issue time (`iat`, seconds). The edge refuses
//      one older than maxAgeMs. A live request is consumed in milliseconds; this
//      only bounds how long a captured hint can be replayed. Enforced only when
//      `iat` is present, so an older CP that does not stamp it still works during
//      a rollout (the edge still has the host-binding check and the signature).

export type HintPayload = {
  id: string;
  internalIp: string;
  ports?: number[];
  orgId?: string;
  state?: string;
  deleted?: boolean;
  exposures?: Record<string, { public: boolean; has_token: boolean }>;
  autoResume?: boolean;
  iat?: number;
};

// Returns Uint8Array<ArrayBuffer>, not the wider Uint8Array<ArrayBufferLike>:
// crypto.subtle wants a BufferSource, which a SharedArrayBuffer-backed view is not.
const fromB64u = (s: string): Uint8Array<ArrayBuffer> => {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const raw = atob(s); const u = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
};

/** HMAC-SHA256 verify of a base64 payload against a base64url signature. */
export async function verifyHintSig(payload: string, sigB64u: string, secret: string): Promise<boolean> {
  if (!secret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  try { return await crypto.subtle.verify('HMAC', key, fromB64u(sigB64u), enc.encode(payload)); }
  catch { return false; }
}

/**
 * Decode + fully validate a hint. Returns the payload, or null if anything is
 * wrong: missing parts, bad signature, shape, Host mismatch, or expiry. The
 * caller maps a non-null result onto its own Route type.
 *
 * `expectShortId` is the lowercase ulid tail parsed from the request's Host.
 */
export async function decodeRouteHint(
  hintB64: string | null,
  sigB64u: string | null,
  expectShortId: string,
  opts: { secret: string; nowMs?: number; maxAgeMs: number; requireIat?: boolean },
): Promise<HintPayload | null> {
  if (!hintB64 || !sigB64u) return null;
  if (!(await verifyHintSig(hintB64, sigB64u, opts.secret))) return null;
  let j: HintPayload;
  try { j = JSON.parse(atob(hintB64)); } catch { return null; }
  if (typeof j.id !== 'string' || typeof j.internalIp !== 'string') return null;
  // 1. host binding
  if (j.id.replace(/^sbx_/i, '').toLowerCase() !== expectShortId) return null;
  // 2. expiry (only when stamped; see module note on mixed-version rollout)
  if (typeof j.iat === 'number' && (opts.nowMs ?? Date.now()) - j.iat * 1000 > opts.maxAgeMs) return null;
  // 3. strict mode: refuse an unstamped hint. A hint issued before the CP
  //    stamped iat can never expire, and host binding alone does not stop it
  //    being replayed against its own Host after that sandbox's internal IP has
  //    been recycled. Off by default so an edge never runs ahead of its CP into
  //    an outage; turn it on (EDGE_HINT_REQUIRE_IAT=1) once both are on a
  //    stamping build. Rotating EDGE_HINT_SECRET kills the same hints, at the
  //    cost of a coordinated CP + host change.
  if (opts.requireIat && typeof j.iat !== 'number') return null;
  return j;
}
