// Verifying a CI provider's OIDC identity token: decode, find the signing key
// through the issuer's discovery document and JWKS, check the signature and the
// time claims. Audience, subject and other claims are matched against a trust
// afterwards (oidc/match.ts); nothing here decides WHO may log in.
//
// The control plane fetches only issuers some organization already trusts: the
// caller passes `issuerTrusted`, checked on the unverified `iss` BEFORE any
// network call, so an anonymous caller cannot make it dial an issuer of their
// choosing. Fetches go through pinnedFetch (net/publicEgress.ts): https only,
// public addresses only, redirects never followed, bodies capped.

import { pinnedFetch } from '../net/publicEgress';
import { normalizeIssuer } from './match';

export class OidcError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Largest token accepted. A GitHub Actions token is ~1.2 KB, a GitLab id_token ~1.5 KB. */
export const TOKEN_MAX_BYTES = 16 * 1024;
/** Clock skew allowed on exp / nbf / iat. */
export const CLOCK_SKEW_S = 60;
/** How long a fetched JWKS answers without asking again. */
export const JWKS_TTL_MS = 15 * 60_000;
/** How long a discovery document answers without asking again. */
export const DISCOVERY_TTL_MS = 60 * 60_000;
/** An unknown `kid` refetches the JWKS at most this often per issuer (key rotation). */
export const JWKS_REFRESH_MIN_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const BODY_MAX_BYTES = 256 * 1024;

type Jwk = Record<string, unknown> & { kid?: string; alg?: string; use?: string; kty: string; crv?: string };
export type JwtHeader = { alg?: string; kid?: string; typ?: string };
export type JwtClaims = Record<string, unknown> & {
  iss?: string; sub?: string; aud?: string | string[]; exp?: number; nbf?: number; iat?: number; jti?: string;
};

// ── fetching ────────────────────────────────────────────────────────────────

/** GET a JSON document. Overridable for tests (no network there). */
export type JsonFetch = (url: string) => Promise<unknown>;

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > BODY_MAX_BYTES) { reader.cancel().catch(() => {}); throw new Error('response too large'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return new TextDecoder().decode(out);
}

// PT_OIDC_ALLOW_PRIVATE=1 (self-hosting only): a self-managed GitLab on a
// private network. Plain fetch, still https-only and never following redirects.
const defaultFetch: JsonFetch = async (url) => {
  const init = { headers: { accept: 'application/json' }, timeoutMs: FETCH_TIMEOUT_MS };
  let res: Response;
  if (process.env.PT_OIDC_ALLOW_PRIVATE === '1') {
    if (!url.startsWith('https://')) throw new Error('only https endpoints are allowed');
    res = await fetch(url, { headers: init.headers, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } else {
    res = await pinnedFetch(url, init);
  }
  if (res.status !== 200) { res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  return JSON.parse(await readCapped(res));
};
let jsonFetch: JsonFetch = defaultFetch;
export function __setOidcFetchForTests(fn: JsonFetch | null): void { jsonFetch = fn ?? defaultFetch; __resetOidcCachesForTests(); }

// ── discovery + JWKS cache ─────────────────────────────────────────────────

type KeySet = { keys: Jwk[]; at: number };
const discovery = new Map<string, { jwksUri: string; at: number }>();
const jwks = new Map<string, KeySet>();
const inflight = new Map<string, Promise<KeySet>>();
const lastForced = new Map<string, number>();

export function __resetOidcCachesForTests(): void {
  discovery.clear(); jwks.clear(); inflight.clear(); lastForced.clear();
}

async function jwksUriFor(issuer: string, now: number): Promise<string> {
  const hit = discovery.get(issuer);
  if (hit && now - hit.at < DISCOVERY_TTL_MS) return hit.jwksUri;
  let doc: any;
  try { doc = await jsonFetch(`${issuer}/.well-known/openid-configuration`); }
  catch (e: any) {
    if (hit) return hit.jwksUri;   // a stale answer beats refusing every exchange while the issuer blips
    throw new OidcError(502, 'issuer_unreachable', `could not read ${issuer}'s OpenID configuration: ${e?.message ?? e}`);
  }
  // OpenID Connect Discovery 1.0 §4.3: the document's issuer MUST be the one asked for.
  let docIssuer: string | null = null;
  try { docIssuer = typeof doc?.issuer === 'string' ? normalizeIssuer(doc.issuer) : null; } catch { /* below */ }
  if (docIssuer !== issuer) throw new OidcError(502, 'issuer_mismatch', `${issuer}'s OpenID configuration names a different issuer`);
  const uri = doc?.jwks_uri;
  if (typeof uri !== 'string' || !uri.startsWith('https://')) {
    throw new OidcError(502, 'issuer_bad_config', `${issuer}'s OpenID configuration has no https jwks_uri`);
  }
  discovery.set(issuer, { jwksUri: uri, at: now });
  return uri;
}

async function loadKeys(issuer: string, now: number): Promise<KeySet> {
  const running = inflight.get(issuer);
  if (running) return running;
  const p = (async () => {
    const uri = await jwksUriFor(issuer, now);
    let doc: any;
    try { doc = await jsonFetch(uri); }
    catch (e: any) { throw new OidcError(502, 'issuer_unreachable', `could not read ${issuer}'s signing keys: ${e?.message ?? e}`); }
    const keys = Array.isArray(doc?.keys) ? (doc.keys as Jwk[]).filter((k) => k && typeof k.kty === 'string' && (!k.use || k.use === 'sig')) : [];
    const set = { keys: keys.slice(0, 64), at: now };
    jwks.set(issuer, set);
    return set;
  })().finally(() => inflight.delete(issuer));
  inflight.set(issuer, p);
  return p;
}

/** The issuer's key for this token: cached, refetched once on an unknown kid (rotation). */
async function keyFor(issuer: string, header: JwtHeader, now: number): Promise<Jwk> {
  const pick = (s: KeySet): Jwk | undefined => {
    const fit = s.keys.filter((k) => keyFitsAlg(k, header.alg!));
    if (header.kid !== undefined) return fit.find((k) => k.kid === header.kid);
    return fit.length === 1 ? fit[0] : undefined;
  };
  let set = jwks.get(issuer);
  if (!set || now - set.at >= JWKS_TTL_MS) {
    try { set = await loadKeys(issuer, now); }
    catch (e) { if (!set) throw e; }   // keep serving the last good set while the issuer blips
  }
  let k = pick(set!);
  if (!k && now - (lastForced.get(issuer) ?? 0) >= JWKS_REFRESH_MIN_MS && set!.at !== now) {
    lastForced.set(issuer, now);
    set = await loadKeys(issuer, now);
    k = pick(set);
  }
  if (!k) throw new OidcError(401, 'unknown_signing_key', `no signing key of ${issuer} matches this token's kid`);
  return k;
}

// ── signature ───────────────────────────────────────────────────────────────

type AlgSpec = { kty: string; crv?: string; import: any; verify: any };
const ALGS: Record<string, AlgSpec> = {
  RS256: { kty: 'RSA', import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  RS384: { kty: 'RSA', import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  RS512: { kty: 'RSA', import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  PS256: { kty: 'RSA', import: { name: 'RSA-PSS', hash: 'SHA-256' }, verify: { name: 'RSA-PSS', saltLength: 32 } },
  ES256: { kty: 'EC', crv: 'P-256', import: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } },
  ES384: { kty: 'EC', crv: 'P-384', import: { name: 'ECDSA', namedCurve: 'P-384' }, verify: { name: 'ECDSA', hash: 'SHA-384' } },
  EdDSA: { kty: 'OKP', crv: 'Ed25519', import: { name: 'Ed25519' }, verify: { name: 'Ed25519' } },
};
export const SUPPORTED_ALGS = Object.keys(ALGS);

function keyFitsAlg(k: Jwk, alg: string): boolean {
  const spec = ALGS[alg];
  if (!spec || k.kty !== spec.kty) return false;
  if (spec.crv && (k as any).crv !== spec.crv) return false;
  return !k.alg || k.alg === alg;
}

function b64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new OidcError(400, 'malformed_token', 'token is not a compact JWS');
  return new Uint8Array(Buffer.from(s, 'base64url'));
}

function parseJson(seg: string): any {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64urlBytes(seg)));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch (e) {
    if (e instanceof OidcError) throw e;
    throw new OidcError(400, 'malformed_token', 'token is not a compact JWS');
  }
}

/** Header and claims, UNVERIFIED. Only for picking the issuer to verify against. */
export function decodeUnverified(token: string): { header: JwtHeader; claims: JwtClaims; parts: string[] } {
  if (typeof token !== 'string' || token.length === 0) throw new OidcError(400, 'malformed_token', 'token is required');
  if (token.length > TOKEN_MAX_BYTES) throw new OidcError(400, 'malformed_token', `token is longer than ${TOKEN_MAX_BYTES} bytes`);
  const parts = token.split('.');
  if (parts.length !== 3) throw new OidcError(400, 'malformed_token', 'token is not a compact JWS (three dot-separated parts)');
  return { header: parseJson(parts[0]), claims: parseJson(parts[1]), parts };
}

async function verifySignature(parts: string[], alg: string, jwk: Jwk): Promise<boolean> {
  const spec = ALGS[alg];
  const { kid: _k, alg: _a, use: _u, key_ops: _o, ...material } = jwk as any;
  let key: CryptoKey;
  try { key = await crypto.subtle.importKey('jwk', material as any, spec.import, false, ['verify']); }
  catch { throw new OidcError(502, 'issuer_bad_key', 'the issuer published a signing key that cannot be used'); }
  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  return crypto.subtle.verify(spec.verify, key, b64urlBytes(parts[2]), data);
}

export type Verified = { issuer: string; header: JwtHeader; claims: JwtClaims };

/**
 * Verify `token`. `issuerTrusted(normalizedIssuer)` must answer true before
 * anything is fetched; a false is `untrusted_issuer`.
 */
export async function verifyOidcToken(
  token: string, issuerTrusted: (issuer: string) => boolean | Promise<boolean>, nowMs: number = Date.now(),
): Promise<Verified> {
  const { header, claims, parts } = decodeUnverified(token);
  const alg = header.alg;
  // An allowlist, so `none` and the HMAC family (whose "key" would be the public JWK) never verify.
  if (typeof alg !== 'string' || !ALGS[alg]) {
    throw new OidcError(400, 'unsupported_alg', `token alg ${JSON.stringify(alg ?? null)} is not one of ${SUPPORTED_ALGS.join(', ')}`);
  }
  if (header.kid !== undefined && typeof header.kid !== 'string') throw new OidcError(400, 'malformed_token', 'token kid is not a string');
  if (typeof claims.iss !== 'string') throw new OidcError(400, 'malformed_token', 'token has no iss claim');
  let issuer: string;
  try { issuer = normalizeIssuer(claims.iss); }
  catch { throw new OidcError(401, 'untrusted_issuer', 'no trust admits this token'); }
  if (!(await issuerTrusted(issuer))) throw new OidcError(401, 'untrusted_issuer', 'no trust admits this token');

  const jwk = await keyFor(issuer, header, nowMs);
  if (!(await verifySignature(parts, alg, jwk))) throw new OidcError(401, 'bad_signature', 'token signature does not verify');

  const now = Math.floor(nowMs / 1000);
  if (typeof claims.exp !== 'number') throw new OidcError(401, 'malformed_token', 'token has no exp claim');
  if (claims.exp + CLOCK_SKEW_S <= now) throw new OidcError(401, 'token_expired', 'token has expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - CLOCK_SKEW_S > now)) {
    throw new OidcError(401, 'token_not_yet_valid', 'token is not valid yet (nbf)');
  }
  if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat - CLOCK_SKEW_S > now)) {
    throw new OidcError(401, 'token_not_yet_valid', 'token was issued in the future (iat)');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) throw new OidcError(401, 'malformed_token', 'token has no sub claim');
  return { issuer, header, claims };
}
