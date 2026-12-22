// The CP → host-edge route hint: decode + verify, in its own module so the
// security checks are unit-testable without booting Bun.serve and the DB
// connection that src/server.ts opens on import (same reason as previewToken.ts).
//
// The hint lets a firewalled host skip its own Postgres lookup: the CP resolves
// the route, signs {id, internalIp, ports, orgId, state, deleted, exposures,
// autoResume, publicHost, iat} with EDGE_HINT_SECRET (HMAC-SHA256 over the base64 payload),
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
//      The window was 5 minutes: that long, a hint read off the plain-HTTP
//      CP → edge leg routed a request to whatever its internal IP held next.
//      It is 30 s now. CP and host clocks agree to within a few ms (every EU/US
//      prod and Dev CP and host NTP-synchronised, measured 2026-10-23), and a
//      hint is read once, on arrival, even when the edge then waits for a wake.

import { createHmac } from 'node:crypto';
import { PUBLISHED_DEV_PREVIEW_SECRET } from './previewToken';

export const HINT_MAX_AGE_MS_DEFAULT = 30 * 1000;

/** Domain-separation label: what EDGE_HMAC_SECRET signs to derive the route-hint key. Public by design. */
export const ROUTE_HINT_LABEL = 'platinum-route-hint-v1';

/**
 * The key both ends use for route hints. The CP signs with it (sandboxProxy.ts
 * buildRouteHint) and the host edge verifies with it (server.ts routeFromHint).
 * One function for both sides, so they cannot drift.
 *
 *   1. EDGE_HINT_SECRET when it is set (Dev, Staging and self-host set it).
 *   2. Else a key derived from EDGE_HMAC_SECRET:
 *      HMAC-SHA256 over ROUTE_HINT_LABEL, keyed by the preview secret, hex.
 *      The CP and every host already hold EDGE_HMAC_SECRET, and the two must be
 *      equal (render-edge-env.sh refuses a host without it). So no new secret
 *      has to reach a host. The label keeps this key distinct from the
 *      preview-token key.
 *   3. Else '' (hints off: the CP signs nothing, the edge accepts nothing).
 *      Nothing is derived from an empty value or from the published dev
 *      default: a hint key anyone can compute would let anyone forge a route.
 *
 * Why step 2 exists (kortix-ai/platinum#3249, 2026-11-11). Prod never set
 * EDGE_HINT_SECRET, on the CP or on any host. So the CP sent no hint, and every
 * preview request on every prod host was a Postgres query from the host. When
 * PlanetScale reset connections at 18:37 UTC, two hosts' queries hung for 490 s
 * and every preview on those hosts hung with them. With the derived key, the
 * route comes from the CP's signed hint and the host's database is a fallback.
 *
 * EDGE_HINT_SECRET does not move: resolveAppsRootSecret (apps/api bootSecrets.ts)
 * roots every app's git webhook secret in it. Setting it on prod would change
 * those secrets and break every GitHub push-to-deploy.
 */
export function resolveRouteHintSecret(env: Record<string, string | undefined>): string {
  const explicit = (env.EDGE_HINT_SECRET ?? '').trim();
  if (explicit) return explicit;
  const preview = (env.EDGE_HMAC_SECRET ?? '').trim();
  if (!preview || preview === PUBLISHED_DEV_PREVIEW_SECRET) return '';
  return createHmac('sha256', preview).update(ROUTE_HINT_LABEL).digest('hex');
}

/** A max-age knob from the environment: a positive number of ms, or the
 *  default. Never NaN: `age > NaN` is false, which would accept any age. */
export function maxAgeMsFromEnv(raw: string | undefined, dflt: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0 ? n : dflt;
}

export type HintPayload = {
  id: string;
  internalIp: string;
  hostId?: string | null;
  ports?: number[];
  orgId?: string;
  state?: string;
  deleted?: boolean;
  exposures?: Record<string, { public: boolean; has_token: boolean }>;
  autoResume?: boolean;
  /** The public hostname the visitor used, when it is not the request's Host: an
   *  app's own URL. The app is told this one (forwardHeaders.ts). */
  publicHost?: string;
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
  opts: { secret: string; nowMs?: number; maxAgeMs?: number; requireIat?: boolean },
): Promise<HintPayload | null> {
  if (!hintB64 || !sigB64u) return null;
  if (!(await verifyHintSig(hintB64, sigB64u, opts.secret))) return null;
  let j: HintPayload;
  try { j = JSON.parse(atob(hintB64)); } catch { return null; }
  if (typeof j.id !== 'string' || typeof j.internalIp !== 'string') return null;
  // 1. host binding
  if (j.id.replace(/^sbx_/i, '').toLowerCase() !== expectShortId) return null;
  // 2. expiry (only when stamped; see module note on mixed-version rollout)
  if (typeof j.iat === 'number' && (opts.nowMs ?? Date.now()) - j.iat * 1000 > (opts.maxAgeMs ?? HINT_MAX_AGE_MS_DEFAULT)) return null;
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

/**
 * Sign a hint payload exactly as the CP's request path does (sandboxProxy.ts
 * buildRouteHint): HMAC-SHA256 over the base64 JSON, base64url signature. For
 * callers off the request path: the CP's edge probe (hostHealth.ts) signs one
 * for a sandbox that does not exist, so the probe travels the same verify path
 * a real preview does.
 */
export async function signRouteHint(payload: HintPayload, secret: string): Promise<{ payload: string; sig: string }> {
  const b64 = btoa(JSON.stringify(payload));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(b64)));
  let s = ''; for (const b of sig) s += String.fromCharCode(b);
  return { payload: b64, sig: btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
}
