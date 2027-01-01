// Admission control for POST /api/auth/send-verification-email, and for
// POST /api/auth/request-password-reset, which has the same shape: no session,
// mail to the address in the body. Each path keeps its own buckets.
//
// Also for POST /api/auth/sign-in/email and /sign-up/email, with rates of
// their own (ATTEMPT_RATES below): nothing else limits them once signups are
// public (preAuthGate is log-only, and enforcing it would also refuse
// legitimate high-rate traffic such as process stdin). And for POST
// /api/auth/reset-password, where a reset token is spent: its body names no
// address, so it is held per IP only, at the sign-in IP rate. The same for
// POST /api/auth/change-password and /api/auth/delete-user, which verify the
// current password behind a session. (sign-in/email
// is the only password sign-in route this config serves; /sign-in/social only
// starts a provider redirect.)
//
// This is the one auth route that makes the control plane send mail to an
// address the CALLER names, and better-auth serves it WITHOUT a session: with
// no session it looks the user up by email and sends anyway, behind a 500ms
// constant-time floor (sendVerificationEmail in
// node_modules/better-auth/dist/api/routes/email-verification.mjs). That is an
// unauthenticated trigger for outbound mail to any known-unverified address.
//
// Nothing else covers it:
//   - better-auth's own limiter has a 3/60s rule for exactly this path, but
//     rateLimit.enabled defaults to `NODE_ENV === 'production'` and nothing in
//     this repo sets NODE_ENV. Turning it on is not an option either: it would
//     also impose 3 per 10s on /sign-in, and sign-in must keep behaving
//     identically.
//   - preAuthGate does see the path (POST /api/auth/* at 5/s) but defaults to
//     'log' mode, which counts a denial and lets the request through unless
//     PT_PREAUTH_MODE=enforce.
//
// So this gate is deliberately unconditional. No env flag, no mode, no
// NODE_ENV, and no off switch to misconfigure.

import { rateCheck, clientIp, noteRateDenial, rateIpKey } from './rateLimit';
import { dashboardCorsHeaders } from './dashboardOrigins';
import { brakeShed, spreadRetryAfterSeconds } from './sheddingBrake';
import { mailboxHash } from './credits';
import { createHash } from 'node:crypto';

// Exact paths. Looked up whole, never as a prefix, so no other route can be
// caught by this gate however the router later changes.
export const VERIFY_SEND_PATH = '/api/auth/send-verification-email';
export const RESET_SEND_PATH = '/api/auth/request-password-reset';
export const SIGN_IN_PATH = '/api/auth/sign-in/email';
export const SIGN_UP_PATH = '/api/auth/sign-up/email';
export const RESET_PATH = '/api/auth/reset-password';
// Both take the account's current password with a session: each attempt is an
// argon2 verify, a guess for whoever holds a stolen session or bearer token.
export const CHANGE_PASSWORD_PATH = '/api/auth/change-password';
export const DELETE_USER_PATH = '/api/auth/delete-user';
// Starts an OAuth sign-in: better-auth stores a state row (with the request's
// callback URLs) in the global verification table for 10 minutes before the
// redirect, so an unthrottled caller wrote rows to the primary at request rate.
export const SOCIAL_SIGN_IN_PATH = '/api/auth/sign-in/social';

// Rates. A human who did not get the mail resends once, waits, maybe twice
// more: 3/hour per address covers that with nothing left over for a flood, and
// refills one token per 20 minutes. The per-IP bucket is looser so a shared
// office egress, or one person with two accounts, is not collateral damage,
// while still holding a single origin far below anything that reads as abuse.
export const PER_EMAIL = { ratePerS: 3 / 3600, burst: 3 };    // 3/h,  1 token per 20 min
export const PER_IP    = { ratePerS: 10 / 3600, burst: 10 };  // 10/h, 1 token per 6 min

// Sign-in and sign-up send no mail; what they spend is an argon2id hash each,
// and a guessed password. The per-ADDRESS sign-in bucket is the one that
// matters: it cannot be rotated (the IP key can, by a caller who owns many
// addresses; see clientIp), so it is what holds a password-guessing
// run against one account to 2 a minute after a burst no person reaches by
// mistyping. Sign-up keys mostly on IP: a new address is a new bucket anyway.
export const ATTEMPT_RATES = {
  signIn: { email: { ratePerS: 1 / 30, burst: 20 }, ip: { ratePerS: 1 / 10, burst: 60 } },
  signUp: { email: { ratePerS: 1 / 600, burst: 3 }, ip: { ratePerS: 10 / 3600, burst: 10 } },
};

// Path → bucket prefix, the denial reason's stem, the 429's wording, and the
// two rates. A Map, so a path like `/__proto__` can never resolve to anything.
type Rate = { ratePerS: number; burst: number };
// `fold`: the paths that SEND mail key the address bucket on the mailbox it
// lands in (credits.ts mailboxHash: +tags, gmail dots, googlemail), the way the
// trial and promo codes count a person. Keyed on the lowercased string, every
// `a.b+1@gmail.com`, `a.b+2@…` variant was a fresh bucket for one inbox.
// Sign-in and reset-token attempts stay on the exact address: they mail nothing.
type Gate = { bucket: string; reason: string; what: string; email: Rate; ip: Rate; fold?: true };
const GATED = new Map<string, Gate>([
  [VERIFY_SEND_PATH, { bucket: 'vemail', reason: 'verify_email', what: 'verification emails requested', email: PER_EMAIL, ip: PER_IP, fold: true }],
  [RESET_SEND_PATH,  { bucket: 'preset', reason: 'password_reset', what: 'password reset emails requested', email: PER_EMAIL, ip: PER_IP, fold: true }],
  [SIGN_IN_PATH,     { bucket: 'signin', reason: 'sign_in', what: 'sign-in attempts', ...ATTEMPT_RATES.signIn }],
  [SIGN_UP_PATH,     { bucket: 'signup', reason: 'sign_up', what: 'sign-up attempts', ...ATTEMPT_RATES.signUp, fold: true }],
  [RESET_PATH,       { bucket: 'pwreset', reason: 'password_reset_use', what: 'password reset attempts', email: ATTEMPT_RATES.signIn.email, ip: ATTEMPT_RATES.signIn.ip }],
  // No address in either body, so like RESET_PATH they are held per IP, at the
  // sign-in IP rate: far above a person changing a password or closing an
  // account, far below a guessing run.
  [CHANGE_PASSWORD_PATH, { bucket: 'chpw', reason: 'change_password', what: 'password change attempts', email: ATTEMPT_RATES.signIn.email, ip: ATTEMPT_RATES.signIn.ip }],
  [DELETE_USER_PATH,     { bucket: 'deluser', reason: 'delete_user', what: 'account deletion attempts', email: ATTEMPT_RATES.signIn.email, ip: ATTEMPT_RATES.signIn.ip }],
  // No address in the body either: per IP, at the sign-in rate (60, then 1 per
  // 10 s), far above a person clicking "Sign in with Google" again.
  [SOCIAL_SIGN_IN_PATH,  { bucket: 'social', reason: 'social_sign_in', what: 'social sign-in attempts', email: ATTEMPT_RATES.signIn.email, ip: ATTEMPT_RATES.signIn.ip }],
]);

// Ceiling on what the address peek will buffer, and on the body a gated path
// accepts at all: a body over it is refused 413 (see verifySendTarget). It is
// 16 KiB, not the 4 KiB it was, because sign-up legitimately carries more than
// an address: a password (up to 256 characters), a name (80), an image and a
// callbackURL (2048 each; auth/index.ts caps all four). The dashboard sends a
// few hundred bytes to every gated path; nothing we ship sends an image.
export const MAX_PEEK_BYTES = 16 * 1024;

// better-call's own JSON test (node_modules/better-call/dist/utils.mjs getBody),
// applied to the lowercased content-type exactly as it applies it. What
// better-auth parses as JSON this parses as JSON, and the same for forms: any
// content-type better-call reads as a form (urlencoded or multipart, matched
// anywhere in the header) is parsed here by the same runtime parser. A body
// better-auth would not parse into an object at all cannot sign anyone in.
const JSON_CT = /^application\/([a-z0-9.+-]*\+)?json/i;

type Peek = { tooLarge: true } | { tooLarge: false; email: string | null };

/**
 * The body of a CLONE, at most maxBytes of it, or null when it is longer. The
 * clone is read through a reader and cancelled past the cap, so a body with no
 * Content-Length (chunked, or built in-process) is never buffered whole.
 */
async function cloneBytesCapped(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const body = req.clone().body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > maxBytes) {
      // Not awaited: a tee branch's cancel settles only once the other branch
      // (the original, still unread) is consumed or cancelled too.
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

/**
 * The target address, or that the body is over MAX_PEEK_BYTES.
 *
 * Peeks at a CLONE: a Request body reads exactly once, and the downstream
 * handler still has to parse it. Every reason not to get a clean address
 * (absent body, a content-type better-auth would not parse, unparseable JSON
 * or form, no email field) degrades to IP-only limiting and lets the request
 * through: better-auth owns the 400 for a bad body, and none of those can sign
 * in or send mail. Only a body over the cap is refused here, because skipping
 * the address bucket for it was a way around the address bucket: pad a sign-in
 * past the cap and only the rotatable IP bucket counted it.
 */
export async function verifySendTarget(req: Request, maxBytes: number = MAX_PEEK_BYTES): Promise<Peek> {
  const none: Peek = { tooLarge: false, email: null };
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  const kind = JSON_CT.test(ct) ? 'json'
    : ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data') ? 'form'
    : null;
  if (!kind) return none;
  // Content-Length is only a fast path, not the guard: it is absent on a
  // chunked request (and on a Request built in-process).
  const len = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(len) && len > maxBytes) return { tooLarge: true };
  let bytes: Uint8Array | null;
  try { bytes = await cloneBytesCapped(req, maxBytes); } catch { return none; }
  if (!bytes) return { tooLarge: true };
  try {
    let email: unknown;
    if (kind === 'json') {
      email = (JSON.parse(new TextDecoder().decode(bytes)) as any)?.email;
    } else {
      // The runtime's own form parser, handed the request's content-type, as
      // better-call's request.formData() is. A repeated field is the LAST one
      // there (formData.forEach overwrites), so the last one here too.
      const all = (await new Response(bytes, { headers: { 'content-type': req.headers.get('content-type') ?? '' } }).formData()).getAll('email');
      email = all[all.length - 1];
    }
    const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
    return { tooLarge: false, email: e || null };
  } catch {
    return none;
  }
}

/** Best-effort read of the target address; null for anything without one, an oversize body included. */
export async function verifySendTargetEmail(req: Request): Promise<string | null> {
  const p = await verifySendTarget(req);
  return p.tooLarge ? null : p.email;
}

// A bucket key's address part: a sha256, never the address itself. An address
// is caller-sized (up to the peek cap), and the bucket is made before the IP
// check, so raw keys let one IP park a 16 KiB key per request in the map.
const addrKey = (gate: Gate, email: string): string =>
  gate.fold && email.includes('@') ? mailboxHash(email) : createHash('sha256').update(email).digest('hex');

// 413 for a gated path's oversize body, in the /api/auth body cap's shape
// (auth/bodyLimit.ts). Like denied() below, it answers ahead of Hono, so the
// dashboard CORS headers are set by hand.
function tooLarge(req: Request): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  Object.assign(headers, dashboardCorsHeaders(req.headers.get('origin')));
  return new Response(JSON.stringify({
    error: 'request body too large', code: 'payload_too_large', max_bytes: MAX_PEEK_BYTES,
  }), { status: 413, headers });
}

// 429 in the API's normal error envelope.
//
// This answers from Bun.serve's fetch, ahead of Hono, so neither the CORS
// middleware nor ensureErrorCode runs for it: the code and the dashboard CORS
// headers have to be set by hand or the browser reports an opaque network
// error instead of a 429 it could surface. Same reasoning, and the same header
// set, as deniedResponse() in rateLimit.ts.
function denied(req: Request, retryAfterS: number, reason: string, what: string): Response {
  noteRateDenial(reason);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // Spread upward from what the bucket computed, never below it: a caller that
    // honours this header is genuinely admitted when it returns, and a
    // population of them does not come back in one wavefront. See
    // spreadRetryAfterSeconds in sheddingBrake.ts.
    'retry-after': String(spreadRetryAfterSeconds(retryAfterS)),
  };
  Object.assign(headers, dashboardCorsHeaders(req.headers.get('origin')));
  return new Response(JSON.stringify({
    error: `too many ${what}, try again shortly`,
    code: 'rate_limited',
  }), { status: 429, headers });
}

/**
 * Returns a 429 (or, for a body over MAX_PEEK_BYTES, a 413) to send, or null
 * to let the request continue.
 *
 * Matches METHOD + EXACT PATH only. The caller wraps this so any internal
 * error fails OPEN, the same posture as the preAuthGate call beside it.
 *
 * Both buckets must pass, and the EMAIL bucket is checked first. That ordering
 * is the rule spawnAdmit already documents: rateCheck always admits, and
 * creates a bucket for, a never-seen key, so checking the rotatable axis first
 * would sell one free send per fresh IP. The un-rotatable axis here is the
 * target mailbox, which is precisely what an attacker is trying to bomb. The
 * cost of this ordering is that an IP-denied request has already burned an
 * email token, which is acceptable: an IP-denied request is abusive anyway.
 */
export async function verifyEmailSendGate(
  req: Request, method: string, url: URL, isPreviewHost: boolean, now: number = Date.now(),
): Promise<Response | null> {
  const gate = method === 'POST' ? GATED.get(url.pathname) : undefined;
  if (!gate) return null;
  // A tenant app on a preview host may legitimately serve this exact path.
  // That is their traffic, not ours. Same carve-out preAuthGate makes.
  if (isPreviewHost) return null;

  const peek = await verifySendTarget(req);
  if (peek.tooLarge) return tooLarge(req);
  // Bucket keys live in the in-process Map only and are never logged.
  const refused = await takeAttempt(gate, peek.email, req.headers, now);
  return refused ? denied(req, refused.retryAfterS, refused.reason, gate.what) : null;
}

/**
 * Both buckets of one gated path, email first (see verifyEmailSendGate). The
 * refusal is braked, like every other refusal decided from an in-memory
 * bucket: it answers without sending mail or touching the database, so
 * unbraked it is the cheapest possible reply to a mail-bombing or
 * password-guessing script. Nothing is held: the token is already taken or
 * refused.
 */
async function takeAttempt(
  gate: Gate, email: string | null, headers: Headers, now: number,
): Promise<{ retryAfterS: number; reason: string } | null> {
  if (email) {
    const d = rateCheck(`${gate.bucket}:addr:${addrKey(gate, email)}`, gate.email.ratePerS, gate.email.burst, now);
    if (!d.ok) { await brakeShed('ratelimit'); return { retryAfterS: d.retryAfterS, reason: `${gate.reason}_addr` }; }
  }
  const d = rateCheck(`${gate.bucket}:ip:${rateIpKey(clientIp(headers))}`, gate.ip.ratePerS, gate.ip.burst, now);
  if (!d.ok) { await brakeShed('ratelimit'); return { retryAfterS: d.retryAfterS, reason: `${gate.reason}_ip` }; }
  return null;
}

/**
 * The sign-in gate for a password sign-in that does not arrive at
 * SIGN_IN_PATH. The OAuth login screen (POST /oauth/login, server.ts) takes a
 * form and hands it to Better Auth's sign-in IN-PROCESS, so it never passes
 * verifyEmailSendGate: with an anonymously registered client and the signed
 * oauth_query its authorize step hands out, it was an unthrottled password
 * oracle (one argon2 verify per guess, any rate). Same buckets as
 * SIGN_IN_PATH, so the two doors share one allowance per address and per IP.
 * Returns the Retry-After seconds of a refusal, or null to go ahead.
 */
/**
 * The social sign-in gate for the OAuth login screen's "Continue with Google"
 * (POST /oauth/social, server.ts). Like /oauth/login it calls Better Auth
 * in-process, so verifyEmailSendGate never sees it, yet every call writes a
 * 10-minute state row to the verification table. Same per-IP bucket as
 * SOCIAL_SIGN_IN_PATH (there is no address). Returns the Retry-After seconds
 * of a refusal, or null to go ahead.
 */
export async function socialSignInAttemptGate(headers: Headers, now: number = Date.now()): Promise<number | null> {
  const gate = GATED.get(SOCIAL_SIGN_IN_PATH)!;
  const refused = await takeAttempt(gate, null, headers, now);
  if (!refused) return null;
  noteRateDenial(refused.reason);
  return spreadRetryAfterSeconds(refused.retryAfterS);
}

export async function signInAttemptGate(email: string, headers: Headers, now: number = Date.now()): Promise<number | null> {
  const gate = GATED.get(SIGN_IN_PATH)!;
  const refused = await takeAttempt(gate, email.trim().toLowerCase() || null, headers, now);
  if (!refused) return null;
  noteRateDenial(refused.reason);
  return spreadRetryAfterSeconds(refused.retryAfterS);
}
