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
// Keys: PT_WEB_BOT_AUTH_KEYS, comma-separated 32-byte Ed25519 seeds
// (base64url). The first signs requests; every one is published, so a new key
// is added second, published long enough for verifiers' caches, then moved
// first, and the old one removed later. Unset: the feature is off (a create
// that asks for it is refused) and the directory answers 404. No key is ever
// generated at boot: an ephemeral key would be an identity no one registered.
// PT_WEB_BOT_AUTH_AGENT overrides the Signature-Agent origin (default: the
// public API origin, which serves the directory).

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, timingSafeEqual, type KeyObject } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { browsers } from './schema';
import { publicApiUrl } from '../publicUrl';
import { browsersEnabled } from '../config';

export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
export const SIGN_PATH = '/v1/web-bot-auth/sign';
/** How long one request signature is good for: a short life is the replay defence (deployed verifiers keep no nonce list). */
export const SIGNATURE_TTL_S = 60;
/** The directory's own proofs, and how long verifiers may cache it. */
const DIRECTORY_SIG_TTL_S = 300;
const DIRECTORY_MAX_AGE_S = 3600;
/** Per browser, per minute: a page loads tens of hosts, and the guest reuses each answer. */
const SIGNS_PER_MINUTE = 600;

type Key = { priv: KeyObject; x: string; kid: string };

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** RFC 7638 thumbprint of an Ed25519 public JWK: members in lexical order, no spaces. */
export function jwkThumbprint(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
}

export function parseKeys(env: string | undefined): Key[] {
  const out: Key[] = [];
  for (const s of (env ?? '').split(',').map((v) => v.trim()).filter(Boolean)) {
    const seed = Buffer.from(s, 'base64url');
    // The message never carries the value.
    if (seed.length !== 32) throw new Error(`PT_WEB_BOT_AUTH_KEYS: entry ${out.length + 1} is not a 32-byte base64url seed`);
    const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
    const x = (createPublicKey(priv).export({ format: 'jwk' }) as { x: string }).x;
    out.push({ priv, x, kid: jwkThumbprint(x) });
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

/** The three headers for a request to `authority`, and when they stop verifying (unix s). */
export function signRequest(authority: string, nowS = Math.floor(Date.now() / 1000), k: Key = keys()[0]):
  { headers: Record<string, string>; expires: number } {
  const agent = sfString(signatureAgent());
  const expires = nowS + SIGNATURE_TTL_S;
  const nonce = randomBytes(64).toString('base64');
  const params = `("@authority" "signature-agent");created=${nowS};keyid="${k.kid}";alg="ed25519";expires=${expires};nonce="${nonce}";tag="web-bot-auth"`;
  const base = `"@authority": ${authority}\n"signature-agent": ${agent}\n"@signature-params": ${params}`;
  const sig = edSign(null, Buffer.from(base), k.priv).toString('base64');
  return { headers: { 'Signature-Agent': agent, 'Signature-Input': `sig1=${params}`, Signature: `sig1=:${sig}:` }, expires };
}

/** The key directory as served to a request for `authority` (its Host). */
export function directoryResponse(authority: string, nowS = Math.floor(Date.now() / 1000)):
  { body: string; headers: Record<string, string> } {
  const ks = keys();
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
      'cache-control': `public, max-age=${DIRECTORY_MAX_AGE_S}`,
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

/** The browser a token belongs to, while that browser is alive and its org may use browsers. */
async function browserForToken(token: string): Promise<string | null> {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [row] = await db.select({ orgId: browsers.orgId, hash: browsers.webBotAuthTokenHash }).from(browsers)
    .where(and(eq(browsers.id, m[1]), isNull(browsers.deletedAt))).limit(1);
  if (!row?.hash) return null;
  const a = Buffer.from(row.hash, 'hex'), b = Buffer.from(hashToken(token), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return browsersEnabled(row.orgId, false) ? m[1] : null;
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

// ── routes ───────────────────────────────────────────────────────────────────

/** Public: mounted before the /v1/* API-key middleware. The sign route has its own (token) auth. */
export const webBotAuthRoute = new Hono()
  .get(DIRECTORY_PATH, (c) => {
    if (!webBotAuthConfigured()) return c.json({ error: 'no such route', code: 'not_found' }, 404);
    const host = (c.req.header('host') ?? new URL(c.req.url).host).toLowerCase();
    const { body, headers } = directoryResponse(host);
    return c.body(body, 200, headers);
  })
  .post(SIGN_PATH, async (c) => {
    if (!webBotAuthConfigured()) return c.json({ error: 'web bot auth is not configured', code: 'not_found' }, 404);
    const auth = c.req.header('authorization') ?? '';
    const id = auth.startsWith('Bearer ') ? await browserForToken(auth.slice(7).trim()) : null;
    if (!id) return c.json({ error: 'invalid token', code: 'unauthorized' }, 401);
    const body = await c.req.json().catch(() => null) as { authority?: unknown } | null;
    if (!validAuthority(body?.authority)) return c.json({ error: 'authority must be a lowercase host[:port]', code: 'bad_request' }, 400);
    if (!allow(id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many signatures for this browser', code: 'rate_limited' }, 429); }
    return c.json(signRequest(body.authority));
  });
