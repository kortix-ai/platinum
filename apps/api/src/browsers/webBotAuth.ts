// Web Bot Auth for Platinum Browsers: browsers created with `web_bot_auth: true`
// send every http(s) request with an HTTP Message Signature (RFC 9421) in the
// web-bot-auth profile, so a site (or its bot manager) can tell the traffic
// comes from Platinum's browsers and verify it against our public keys.
//
// The keys are the platform's, never an org's, and never leave the control
// plane. A browser's guest holds only a per-browser token (a random secret
// whose hash is on the browser row); its signer (webBotAuthGuest.ts) trades
// the token for a signature over one authority, valid SIGNATURE_TTL_S. The
// token dies with the browser. A platform key in the guest would be readable
// by the org that owns the browser (it can exec into the sandbox), and from
// then on sign as Platinum anywhere; a signature scoped to one host for a
// minute, asked for by an identifiable browser, is all a guest can take.
//
// What is signed: ("@authority" "signature-agent"), with created, expires,
// keyid (the key's JWK thumbprint, RFC 7638), alg, nonce and tag="web-bot-auth".
// Signature-Agent is a quoted sf-string naming the origin that serves our key
// directory. The protocol draft's later dictionary form (sig1="…" covered as
// "signature-agent";key="sig1") is refused by the largest deployed verifier
// today, which accepts only the sf-string; the reference verifier takes both.
//
// The key directory (GET /.well-known/http-message-signatures-directory) lists
// every configured key and is itself signed, once per key, over
// ("@authority";req "content-digest") with tag="http-message-signatures-directory".
//
// An organization can bring or have Platinum generate its own key instead
// (browsers/signingKeys.ts), chosen per browser with `web_bot_auth: { key_id }`.
// Such a browser signs exactly as above, under that key, with the key's own
// Signature-Agent: by default the org's directory here,
// GET /v1/web-bot-auth/directories/<wbd_id>, which lists only that org's keys
// and proves each the same way. The token model is unchanged: the org's private
// key never enters the guest either.
//
// Keys: PT_WEB_BOT_AUTH_KEYS, comma-separated 32-byte Ed25519 seeds
// (base64url). The first signs requests; every one is published, so a new key
// is added second, published long enough for verifiers' caches, then moved
// first, and the old one removed later. Unset: the feature is off (a create
// that asks for it is refused) and the directory answers 404. No key is ever
// generated at boot: an ephemeral key would be an identity no one registered.
// PT_WEB_BOT_AUTH_AGENT overrides the Signature-Agent origin (default: the
// public API origin, which serves the directory).

import { createHash, randomBytes, sign as edSign, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { browsers } from './schema';
import { publicApiUrl } from '../publicUrl';
import { browsersEnabled } from '../config';
import { DIRECTORY_PREFIX, jwkThumbprint, keyForSigning, keyFromSeed, publishedKeys, type EdKey } from './signingKeys';

export { jwkThumbprint };

export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
export const SIGN_PATH = '/v1/web-bot-auth/sign';
/** How long one request signature is good for: a short life is the replay defence (deployed verifiers keep no nonce list). */
export const SIGNATURE_TTL_S = 60;
/** The directory's own proofs, and how long verifiers may cache it. */
const DIRECTORY_SIG_TTL_S = 300;
const DIRECTORY_MAX_AGE_S = 3600;
/** An org's directory changes with every key it rotates or deletes, so verifiers cache it for less. */
export const ORG_DIRECTORY_MAX_AGE_S = 300;
/** Per browser, per minute: a page loads tens of hosts, and the guest reuses each answer. */
const SIGNS_PER_MINUTE = 600;

type Key = EdKey;

export function parseKeys(env: string | undefined): Key[] {
  const out: Key[] = [];
  for (const s of (env ?? '').split(',').map((v) => v.trim()).filter(Boolean)) {
    const seed = Buffer.from(s, 'base64url');
    // The message never carries the value.
    if (seed.length !== 32) throw new Error(`PT_WEB_BOT_AUTH_KEYS: entry ${out.length + 1} is not a 32-byte base64url seed`);
    out.push(keyFromSeed(seed));
  }
  return out;
}

let cached: { env: string | undefined; keys: Key[] } | null = null;
function keys(): Key[] {
  const env = process.env.PT_WEB_BOT_AUTH_KEYS;
  if (!cached || cached.env !== env) cached = { env, keys: parseKeys(env) };
  return cached.keys;
}

export const webBotAuthConfigured = (): boolean => keys().length > 0;

export function signatureAgent(): string {
  return new URL(process.env.PT_WEB_BOT_AUTH_AGENT || publicApiUrl()).origin;
}

/** A request's @authority as a client sends it: a lowercase host (or bracketed IPv6) and a non-default port. */
export function validAuthority(a: unknown): a is string {
  return typeof a === 'string' && a.length <= 261
    && /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)(:\d{1,5})?$/.test(a);
}

const sfString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The three headers for a request to `authority`, and when they stop verifying (unix s), under
 * key `k` and Signature-Agent `agentUrl` (the platform's by default).
 *
 * The shape is the one Cloudflare's verifier accepts
 * (https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/): an Ed25519
 * signature; Signature-Agent as a double-quoted sf-string (RFC 8941 section 3.3.3) holding an
 * https URL, covered as plain "signature-agent", since Cloudflare refuses the later dictionary
 * form and the `key` parameter it needs; `created`, `expires` a minute later (Cloudflare keeps
 * no nonce list and advises about a minute); `keyid`, the JWK thumbprint; and
 * tag="web-bot-auth". draft-ietf-webbotauth-httpsig-protocol-01 asks signers for the dictionary
 * form (section 5.2.1) and lets verifiers take this one as a one-member dictionary; its
 * parameters (created, expires, keyid, tag, section 5.2) are the same.
 */
export function signRequest(authority: string, nowS = Math.floor(Date.now() / 1000), k: Key = keys()[0], agentUrl = signatureAgent()):
  { headers: Record<string, string>; expires: number } {
  const agent = sfString(agentUrl);
  const expires = nowS + SIGNATURE_TTL_S;
  const nonce = randomBytes(64).toString('base64');
  const params = `("@authority" "signature-agent");created=${nowS};keyid="${k.kid}";alg="ed25519";expires=${expires};nonce="${nonce}";tag="web-bot-auth"`;
  const base = `"@authority": ${authority}\n"signature-agent": ${agent}\n"@signature-params": ${params}`;
  const sig = edSign(null, Buffer.from(base), k.priv).toString('base64');
  return { headers: { 'Signature-Agent': agent, 'Signature-Input': `sig1=${params}`, Signature: `sig1=:${sig}:` }, expires };
}

/** The key directory of `ks` (the platform's by default) as served to a request for `authority` (its Host). */
export function directoryResponse(authority: string, nowS = Math.floor(Date.now() / 1000), ks: Key[] = keys(), maxAgeS = DIRECTORY_MAX_AGE_S):
  { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({ keys: ks.map((k) => ({ kty: 'OKP', crv: 'Ed25519', x: k.x, kid: k.kid })) });
  const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
  const inputs: string[] = [];
  const sigs: string[] = [];
  ks.forEach((k, i) => {
    const params = `("@authority";req "content-digest");created=${nowS};expires=${nowS + DIRECTORY_SIG_TTL_S};keyid="${k.kid}";alg="ed25519";tag="http-message-signatures-directory"`;
    const base = `"@authority";req: ${authority}\n"content-digest": ${digest}\n"@signature-params": ${params}`;
    inputs.push(`binding${i}=${params}`);
    sigs.push(`binding${i}=:${edSign(null, Buffer.from(base), k.priv).toString('base64')}:`);
  });
  return {
    body,
    headers: {
      'content-type': DIRECTORY_MEDIA_TYPE, 'content-digest': digest,
      'signature-input': inputs.join(', '), signature: sigs.join(', '),
      'cache-control': `public, max-age=${maxAgeS}`,
    },
  };
}

// ── per-browser token ────────────────────────────────────────────────────────

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** A new token for browser `id` and the hash its row keeps. The token names the browser, so a check is one primary-key read. */
export function mintToken(id: string): { token: string; hash: string } {
  const token = `wba_${id}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashToken(token) };
}

const TOKEN = /^wba_(brw_[0-9A-HJKMNP-TV-Z]{26})_[A-Za-z0-9_-]{43}$/;

type TokenBrowser = { id: string; orgId: string; keyId: string | null; lineage: string | null };

/** The browser a token belongs to and the key it signs with, while that browser is alive and its org may use browsers. */
async function browserForToken(token: string): Promise<TokenBrowser | null> {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [row] = await db.select({
    orgId: browsers.orgId, hash: browsers.webBotAuthTokenHash,
    keyId: browsers.webBotAuthKeyId, lineage: browsers.webBotAuthKeyLineage,
  }).from(browsers).where(and(eq(browsers.id, m[1]), isNull(browsers.deletedAt))).limit(1);
  if (!row?.hash) return null;
  const a = Buffer.from(row.hash, 'hex'), b = Buffer.from(hashToken(token), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (!browsersEnabled(row.orgId, false)) return null;
  const { isOrgTombstoned } = await import('../orgTombstone');
  if (await isOrgTombstoned(row.orgId)) return null;
  const { getOrgSuspension } = await import('../orgSuspension');
  if (await getOrgSuspension(row.orgId)) return null;
  return { id: m[1], orgId: row.orgId, keyId: row.keyId, lineage: row.lineage };
}

const windows = new Map<string, { start: number; n: number }>();
function allow(id: string, now = Date.now()): boolean {
  const w = windows.get(id);
  if (!w || now - w.start >= 60_000) {
    if (windows.size > 10_000) for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
    windows.set(id, { start: now, n: 1 });
    return true;
  }
  return ++w.n <= SIGNS_PER_MINUTE;
}

/**
 * An org's directory as served to a request for `authority`. With `asked` (the ?authority=
 * parameter) it lists the org's own-agent keys whose URL names that host, proven for that host,
 * for the org to serve from its own /.well-known path; without it, the org's hosted keys. Null
 * when there is nothing to list.
 */
export async function orgDirectoryResponse(directoryId: string, authority: string, asked: boolean, now = Date.now()):
  Promise<{ body: string; headers: Record<string, string> } | null> {
  // The keys are cached (signingKeys.ts publishedKeys); the proofs are made per response, as
  // for the platform's directory, since each names the authority it was asked under.
  const pub = await publishedKeys(directoryId, asked ? authority : null, SIGNATURE_TTL_S, now);
  if (!pub || !pub.keys.length || !browsersEnabled(pub.orgId, false)) return null;
  return directoryResponse(authority, Math.floor(now / 1000), pub.keys, ORG_DIRECTORY_MAX_AGE_S);
}

/** Test-only. */
export function __resetWebBotAuthCachesForTests(): void { windows.clear(); }

// ── routes ───────────────────────────────────────────────────────────────────

const noRoute = (c: any) => c.json({ error: 'no such route', code: 'not_found' }, 404);
const hostOf = (c: any) => (c.req.header('host') ?? new URL(c.req.url).host).toLowerCase();

/** Public: mounted before the /v1/* API-key middleware. The sign route has its own (token) auth. */
export const webBotAuthRoute = new Hono()
  .get(DIRECTORY_PATH, (c) => {
    if (!webBotAuthConfigured()) return noRoute(c);
    const { body, headers } = directoryResponse(hostOf(c));
    return c.body(body, 200, headers);
  })
  .get(`${DIRECTORY_PREFIX}/:id`, async (c) => {
    const asked = c.req.query('authority');
    if (asked !== undefined && !validAuthority(asked)) return c.json({ error: 'authority must be a lowercase host[:port]', code: 'bad_request' }, 400);
    const out = await orgDirectoryResponse(c.req.param('id'), asked ?? hostOf(c), asked !== undefined);
    return out ? c.body(out.body, 200, out.headers) : noRoute(c);
  })
  .post(SIGN_PATH, async (c) => {
    const auth = c.req.header('authorization') ?? '';
    const b = auth.startsWith('Bearer ') ? await browserForToken(auth.slice(7).trim()) : null;
    if (!b) return c.json({ error: 'invalid token', code: 'unauthorized' }, 401);
    const body = await c.req.json().catch(() => null) as { authority?: unknown } | null;
    if (!validAuthority(body?.authority)) return c.json({ error: 'authority must be a lowercase host[:port]', code: 'bad_request' }, 400);
    if (!allow(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many signatures for this browser', code: 'rate_limited' }, 429); }
    if (!b.keyId) {
      if (!webBotAuthConfigured()) return c.json({ error: 'web bot auth is not configured', code: 'not_found' }, 404);
      return c.json(signRequest(body.authority));
    }
    const k = await keyForSigning(b.orgId, b.keyId, b.lineage);
    if (!k) return c.json({ error: 'this browser\'s signing key was deleted', code: 'signing_key_not_found' }, 404);
    return c.json(signRequest(body.authority, Math.floor(Date.now() / 1000), k.key, k.agent));
  });
