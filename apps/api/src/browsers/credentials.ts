// Browser login credentials: an organization's username, password and optional TOTP secret for
// an exact set of https origins, which its browsers sign in with (POST /v1/browsers/:id/login)
// without the caller, its agent or any CDP client ever holding them.
//
// This module owns:
//   - the store (a global table, through dbGlobal, like browser_profiles): write-only secret
//     fields; a read shows the name, the origins, the login URL and whether there is a TOTP
//     secret, never a username, a password or a secret;
//   - the seal: secrets.ts AES-256-GCM with an AAD that names the org, the credential, its origin
//     set and its login URL. Which origins a password may be typed on decides where the plaintext
//     goes, so it is bound as the org-secret envelope binds its allowlist (orgSecrets/crypto.ts):
//     an origin added by a database write alone leaves a row that does not open, never a
//     password sent somewhere new. A rename does not touch the seal;
//   - origins: exact https origins (scheme, host, port), canonical as the URL standard writes
//     them (lowercase, punycode, no default port), compared as strings. No wildcard, no http, no
//     path: `https://example.com` does not cover `https://www.example.com`;
//   - TOTP (RFC 6238 over RFC 4226 HOTP; SHA-1/256/512, 6-8 digits, a 15-120 s period, a base32
//     secret or an otpauth:// URI). The secret stays here: a login sends the guest the codes of
//     the windows around now, and the guest types the one of the moment it types;
//   - the login: who may (the credential attached to the browser, the org's own), how often
//     (LOGIN_PACE per credential, and LOGIN_REFUSALS_MAX refusals in a row stop it until it is
//     updated, so an agent's retries cannot lock the account), and the guest step
//     (credentialGuest.ts), which types only in a browser context no CDP client can see, and
//     only when the browser's CDP is restricted.
// The routes (api/browserCredentials.ts, api/browsers.ts) audit every write and every login.

import { createHmac } from 'node:crypto';
import { ulid } from 'ulid';
import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { db } from '../db/client';
import { isUniqueViolation } from '../db/pgErrors';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import type { AuthCtx } from '../auth';
import { browserCredentials, browsers } from './schema';
import { BrowserError, getBrowser } from './service';
import { LAUNCH_DIR } from './image';
import { loginCmd } from './credentialGuest';

type Row = typeof browserCredentials.$inferSelect;
const t = browserCredentials;

export const MAX_CREDENTIALS = 200;
export const MAX_ORIGINS = 10;
/** Credentials one browser may have attached. */
export const MAX_PER_BROWSER = 20;
export const MAX_FIELD_CHARS = 1024;
/** Logins per credential per window: a site locks an account after a few failed sign-ins. */
export const LOGIN_PACE = Object.freeze({ max: 10, windowS: 600 });
/** Refusals in a row (login_failed) after which a credential stops until it is updated. */
export const LOGIN_REFUSALS_MAX = 3;
/** The guest step: a few page loads and up to MAX_STEPS forms. The script stops itself before it
 *  (credentialGuest.ts LOGIN_DEADLINE_MS), so it is never killed with a login's tab open. */
export const LOGIN_TIMEOUT_MS = 120_000;
/** One login per credential at a time; a mark older than this (a crashed control plane) is stale. */
export const LOGIN_LOCK_S = 150;

export class CredentialInputError extends Error {}
const bad = (msg: string) => new CredentialInputError(msg);
const notFound = (what = 'browser credential') => new BrowserError(404, 'credential_not_found', `${what} not found`);

// ── origins ─────────────────────────────────────────────────────────────────

/** One https origin, as the URL standard writes it. A path of `/` is allowed and dropped; anything
 *  else (another scheme, credentials, a path, a query, a fragment, a wildcard) is refused. */
export function canonicalOrigin(input: string): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 512) throw bad('an origin must be a non-empty string of at most 512 characters');
  const raw = input.trim();
  if (raw.includes('*')) throw bad(`origin ${JSON.stringify(raw)}: wildcards are not allowed; name each origin`);
  let u: URL;
  try { u = new URL(raw); } catch { throw bad(`origin ${JSON.stringify(raw)} is not a URL; give it as https://host[:port]`); }
  if (u.protocol !== 'https:') throw bad(`origin ${JSON.stringify(raw)} must be https://; a password is never typed on a page that is not`);
  if (u.username || u.password) throw bad(`origin ${JSON.stringify(raw)} must not carry credentials`);
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw bad(`origin ${JSON.stringify(raw)} must be an origin only (no path, query or fragment)`);
  if (!u.hostname || u.hostname.endsWith('.')) throw bad(`origin ${JSON.stringify(raw)} has no usable host`);
  return u.origin;
}

/** The canonical, deduplicated, sorted origin set: what is stored and what the seal binds. */
export function canonicalOrigins(list: readonly string[]): string[] {
  if (!Array.isArray(list) || !list.length) throw bad('origins: give at least one https origin');
  const out = Array.from(new Set(list.map(canonicalOrigin))).sort();
  if (out.length > MAX_ORIGINS) throw bad(`origins: at most ${MAX_ORIGINS}`);
  return out;
}

/** A login URL: https, on one of the origins, without credentials. Returned as the URL parser writes it. */
export function checkLoginUrl(input: string, origins: readonly string[]): string {
  let u: URL;
  try { u = new URL(input); } catch { throw bad('login_url is not a URL'); }
  if (u.protocol !== 'https:') throw bad('login_url must be https://');
  if (u.username || u.password) throw bad('login_url must not carry credentials');
  if (!origins.includes(u.origin)) throw bad(`login_url is on ${u.origin}, which is not one of the credential's origins`);
  if (u.href.length > 2048) throw bad('login_url must be at most 2048 characters');
  return u.href;
}

/** True when the URL is https and its origin is exactly one of `origins`. */
export function originAllowed(url: string, origins: readonly string[]): boolean {
  try { const u = new URL(url); return u.protocol === 'https:' && origins.includes(u.origin); } catch { return false; }
}

// ── TOTP ────────────────────────────────────────────────────────────────────

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';
export type Totp = { secret: string; digits: number; period: number; algorithm: TotpAlgorithm };
export type TotpInput = string | { secret: string; digits?: number; period?: number; algorithm?: string };

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** RFC 4648 base32, case and spaces ignored, padding optional. Null when it is not base32. */
export function base32Decode(input: string): Buffer | null {
  const s = input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!s || /[^A-Z2-7]/.test(s)) return null;
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

const ALGORITHMS: Record<string, TotpAlgorithm> = { SHA1: 'SHA1', 'SHA-1': 'SHA1', SHA256: 'SHA256', 'SHA-256': 'SHA256', SHA512: 'SHA512', 'SHA-512': 'SHA512' };

/** A TOTP secret as base32, or an otpauth://totp/ URI, or an object; checked and normalized. The
 *  messages never carry the input. */
export function parseTotp(input: TotpInput): Totp {
  let secret: string, digits: unknown = 6, period: unknown = 30, algorithm: unknown = 'SHA1';
  if (typeof input === 'string' && /^otpauth:/i.test(input.trim())) {
    let u: URL;
    try { u = new URL(input.trim()); } catch { throw bad('totp_secret: not a readable otpauth:// URI'); }
    if (u.host.toLowerCase() !== 'totp') throw bad('totp_secret: only otpauth://totp/ URIs (time-based codes) are supported');
    secret = u.searchParams.get('secret') ?? '';
    if (u.searchParams.has('digits')) digits = Number(u.searchParams.get('digits'));
    if (u.searchParams.has('period')) period = Number(u.searchParams.get('period'));
    if (u.searchParams.has('algorithm')) algorithm = u.searchParams.get('algorithm');
  } else if (typeof input === 'string') {
    secret = input;
  } else if (input && typeof input === 'object' && typeof input.secret === 'string') {
    secret = input.secret;
    if (input.digits !== undefined) digits = input.digits;
    if (input.period !== undefined) period = input.period;
    if (input.algorithm !== undefined) algorithm = input.algorithm;
  } else throw bad('totp_secret: give the base32 secret, an otpauth://totp/ URI, or {secret, digits, period, algorithm}');
  const key = base32Decode(secret);
  if (!key) throw bad('totp_secret: the secret is not base32 (A-Z, 2-7)');
  if (key.length < 10 || key.length > 128) throw bad('totp_secret: the secret must decode to 10-128 bytes');
  if (!Number.isInteger(digits) || (digits as number) < 6 || (digits as number) > 8) throw bad('totp_secret: digits must be 6, 7 or 8');
  if (!Number.isInteger(period) || (period as number) < 15 || (period as number) > 120) throw bad('totp_secret: period must be 15-120 seconds');
  const alg = typeof algorithm === 'string' ? ALGORITHMS[algorithm.toUpperCase()] : undefined;
  if (!alg) throw bad('totp_secret: algorithm must be SHA1, SHA256 or SHA512');
  return { secret: B32Encode(key), digits: digits as number, period: period as number, algorithm: alg };
}
function B32Encode(b: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of b) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4226 HOTP for one counter (RFC 6238 TOTP when the counter is the time step). */
export function hotp(key: Buffer, counter: number, digits: number, algorithm: TotpAlgorithm): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algorithm.toLowerCase(), key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export type TotpWindow = { from: number; period: number; code: string };
/** The codes of the window before now, now's and the two after: a login of up to a minute and a
 *  guest clock a step off both find theirs. The secret itself stays here. */
export function totpWindows(totp: Totp, nowMs = Date.now()): TotpWindow[] {
  const key = base32Decode(totp.secret)!;
  const step = Math.floor(nowMs / 1000 / totp.period);
  try {
    return [-1, 0, 1, 2].map((d) => ({ from: (step + d) * totp.period, period: totp.period, code: hotp(key, step + d, totp.digits, totp.algorithm) }));
  } finally { key.fill(0); }
}

// ── seal ────────────────────────────────────────────────────────────────────

export const CREDENTIAL_AAD_DOMAIN = 'pt.browser_credential.v1';
type Secret = { username: string; password: string; totp: Totp | null };

const lp = (s: string) => { const b = Buffer.from(s, 'utf8'); const n = Buffer.alloc(4); n.writeUInt32BE(b.length, 0); return Buffer.concat([n, b]); };
/** `uint32be(len) || utf8(field)` per field, the origin set length-prefixed at both levels (as
 *  orgSecrets/crypto.ts canonList): the org, the credential, and where its password may go. */
export function credentialAad(orgId: string, id: string, origins: readonly string[], loginUrl: string | null): Buffer {
  const set = Array.from(new Set(origins)).sort();
  const n = Buffer.alloc(4); n.writeUInt32BE(set.length, 0);
  const canon = Buffer.concat([n, ...set.map(lp)]);
  const cn = Buffer.alloc(4); cn.writeUInt32BE(canon.length, 0);
  return Buffer.concat([lp(CREDENTIAL_AAD_DOMAIN), lp('AES-256-GCM'), lp(orgId), lp(id), cn, canon, lp(loginUrl ?? '')]);
}

function seal(orgId: string, id: string, origins: readonly string[], loginUrl: string | null, s: Secret) {
  return encryptWithAad(JSON.stringify(s), credentialAad(orgId, id, origins, loginUrl));
}
/** The secret of a row, opened under the AAD its own columns rebuild: a row whose origins or login
 *  URL were changed by anything but this module does not open. */
export function openSecret(r: Pick<Row, 'orgId' | 'id' | 'origins' | 'loginUrl' | 'secretEnc'>): Secret {
  let text: string;
  try { text = decryptWithAad(r.secretEnc, credentialAad(r.orgId, r.id, r.origins, r.loginUrl)); }
  catch { throw new BrowserError(500, 'credential_unreadable', 'this credential could not be opened (its sealed fields do not match its origins); set its password again'); }
  return JSON.parse(text) as Secret;
}

// ── store ───────────────────────────────────────────────────────────────────

/** What every read shows: never a username, a password or a TOTP secret. */
export function credentialView(r: Row) {
  return {
    id: r.id, name: r.name, origins: r.origins, login_url: r.loginUrl, has_totp: r.hasTotp,
    last_used_at: r.lastUsedAt?.toISOString() ?? null, last_outcome: r.lastOutcome ?? null,
    created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(),
  };
}
export type CredentialView = ReturnType<typeof credentialView>;

export const CREDENTIAL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ID = /^bcr_[0-9A-HJKMNP-TV-Z]{26}$/;

function field(name: string, v: unknown, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.length) || v.length > MAX_FIELD_CHARS) {
    throw bad(`${name}: a string of ${allowEmpty ? 0 : 1}-${MAX_FIELD_CHARS} characters`);
  }
  return v;
}

/** By id (bcr_…) or name, in the caller's own org only: no key, an operator's included, reads
 *  or uses another org's credential. */
async function loadRow(auth: AuthCtx, ref: string): Promise<Row> {
  const where = ID.test(ref) ? eq(t.id, ref) : eq(t.name, ref);
  const [r] = await dbGlobal.select().from(t).where(and(where, eq(t.orgId, auth.orgId))).limit(1);
  if (!r) throw notFound();
  return r;
}

export type CreateCredentialInput = {
  name: string; origins: string[]; login_url?: string; username: string; password: string; totp_secret?: TotpInput;
};

export async function createCredential(auth: AuthCtx, input: CreateCredentialInput): Promise<CredentialView> {
  if (!CREDENTIAL_NAME.test(input.name)) throw bad('name: 1-64 letters, digits, "_" or "-", starting with a letter or digit');
  const origins = canonicalOrigins(input.origins);
  const loginUrl = input.login_url === undefined ? null : checkLoginUrl(input.login_url, origins);
  const secret: Secret = {
    username: field('username', input.username, true), password: field('password', input.password),
    totp: input.totp_secret === undefined ? null : parseTotp(input.totp_secret),
  };
  const [{ n }] = await dbGlobal.select({ n: count() }).from(t).where(eq(t.orgId, auth.orgId));
  if (Number(n) >= MAX_CREDENTIALS) throw new BrowserError(409, 'credential_limit', `an organization holds at most ${MAX_CREDENTIALS} browser credentials`);
  const id = `bcr_${ulid()}`;
  try {
    const [r] = await dbGlobal.insert(t).values({
      id, orgId: auth.orgId, name: input.name, origins, loginUrl, hasTotp: !!secret.totp,
      secretEnc: seal(auth.orgId, id, origins, loginUrl, secret), createdBy: auth.userId ?? null,
    }).returning();
    return credentialView(r);
  } catch (e) {
    if (isUniqueViolation(e)) throw new BrowserError(409, 'credential_exists', `a browser credential named ${input.name} already exists`);
    throw e;
  }
}

export async function listCredentials(auth: AuthCtx, limit: number, offset: number) {
  const where = eq(t.orgId, auth.orgId);
  const [rows, [{ n }]] = await Promise.all([
    dbGlobal.select().from(t).where(where).orderBy(desc(t.createdAt), desc(t.id)).limit(limit).offset(offset),
    dbGlobal.select({ n: count() }).from(t).where(where),
  ]);
  return { rows: rows.map(credentialView), total: Number(n), has_more: offset + rows.length < Number(n) };
}

export async function getCredential(auth: AuthCtx, ref: string): Promise<CredentialView> {
  return credentialView(await loadRow(auth, ref));
}

export type UpdateCredentialInput = {
  name?: string; origins?: string[]; login_url?: string | null; username?: string; password?: string; totp_secret?: TotpInput | null;
};

/** Any field; the secret is opened and sealed again under the new origins. Resets the refusals. */
export async function updateCredential(auth: AuthCtx, ref: string, input: UpdateCredentialInput): Promise<CredentialView> {
  const r = await loadRow(auth, ref);
  if (input.name !== undefined && !CREDENTIAL_NAME.test(input.name)) throw bad('name: 1-64 letters, digits, "_" or "-", starting with a letter or digit');
  const origins = input.origins === undefined ? r.origins : canonicalOrigins(input.origins);
  const urlIn = input.login_url === undefined ? r.loginUrl : input.login_url;
  const loginUrl = urlIn === null ? null : checkLoginUrl(urlIn, origins);
  const old = openSecret(r);
  const secret: Secret = {
    username: input.username === undefined ? old.username : field('username', input.username, true),
    password: input.password === undefined ? old.password : field('password', input.password),
    totp: input.totp_secret === undefined ? old.totp : input.totp_secret === null ? null : parseTotp(input.totp_secret),
  };
  try {
    const [u] = await dbGlobal.update(t).set({
      name: input.name ?? r.name, origins, loginUrl, hasTotp: !!secret.totp, refusals: 0,
      secretEnc: seal(r.orgId, r.id, origins, loginUrl, secret), updatedAt: new Date(),
    }).where(and(eq(t.id, r.id), eq(t.orgId, r.orgId))).returning();
    return credentialView(u);
  } catch (e) {
    if (isUniqueViolation(e)) throw new BrowserError(409, 'credential_exists', `a browser credential named ${input.name} already exists`);
    throw e;
  }
}

/** Takes the credential off every browser of its org (browsers.credential_ids) through `h`. */
const detachEverywhere = (h: { execute: typeof db.execute }, orgId: string, id: string) => h.execute(sql`
  UPDATE browsers SET updated_at = now(),
         credential_ids = (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM jsonb_array_elements_text(browsers.credential_ids) AS x WHERE x <> ${id})
   WHERE org_id = ${orgId} AND credential_ids @> ${JSON.stringify([id])}::jsonb`);

/**
 * Gone, sealed fields and all, and detached from every browser in the same transaction. With
 * one database (single region, and the home region) the delete and the detach commit together.
 * Where the global database is another one, the browsers rows of other regions are not this
 * database's: the delete commits first and this region's browsers are detached after it; a
 * browser elsewhere keeps the id until its next attach (which drops ids that no longer exist),
 * and a login with it answers 404 credential_not_found, as the credential is gone.
 */
export async function deleteCredential(auth: AuthCtx, ref: string): Promise<{ id: string; deleted: true }> {
  const r = await loadRow(auth, ref);
  if (!GLOBAL_DB_IS_SEPARATE) {
    await dbGlobal.transaction(async (tx) => {
      await tx.delete(t).where(and(eq(t.id, r.id), eq(t.orgId, r.orgId)));
      await detachEverywhere(tx as unknown as { execute: typeof db.execute }, r.orgId, r.id);
    });
  } else {
    await dbGlobal.delete(t).where(and(eq(t.id, r.id), eq(t.orgId, r.orgId)));
    await detachEverywhere(db, r.orgId, r.id);
  }
  return { id: r.id, deleted: true };
}

// ── browsers ────────────────────────────────────────────────────────────────

/** The ids of the org's credentials named (by name or id), checked before a browser is made. */
export async function credentialIdsFor(auth: AuthCtx, refs: readonly string[]): Promise<string[]> {
  if (refs.length > MAX_PER_BROWSER) throw new BrowserError(400, 'bad_request', `credentials: at most ${MAX_PER_BROWSER}`);
  const ids: string[] = [];
  for (const ref of refs) {
    const r = await loadRow(auth, ref).catch(() => { throw notFound(`browser credential ${JSON.stringify(ref)}`); });
    if (!ids.includes(r.id)) ids.push(r.id);
  }
  return ids;
}

async function browserRow(auth: AuthCtx, browserId: string) {
  const [b] = await db.select({
    id: browsers.id, credentialIds: browsers.credentialIds, deletedAt: browsers.deletedAt, cdpAccess: browsers.cdpAccess, proxy: browsers.proxy,
    // Whether the browser records its display (#4031's browsers.record). Read off the row as JSON,
    // so this holds before and after that column exists.
    record: sql<string | null>`to_jsonb(browsers.*) ->> 'record'`,
  }).from(browsers).where(and(eq(browsers.id, browserId), eq(browsers.orgId, auth.orgId), isNull(browsers.poolKey))).limit(1);
  if (!b || b.deletedAt) throw new BrowserError(404, 'not_found', 'browser not found');
  return b;
}

/** Where a typed username or code could be seen outside the page: a headful browser's display (its
 *  live view, a screen recording), or a browser that records. Credentials are refused there. */
export const NOT_ON_HEADFUL = () => new BrowserError(409, 'credentials_not_on_headful',
  'credentials are not offered on headful browsers yet: the display (live view, recordings) could show the username and the code while they are typed. Use a headless browser');
export const NOT_WITH_RECORDING = () => new BrowserError(409, 'credentials_not_with_recording',
  'credentials are not offered on a browser that records: a recording could show the username and the code while they are typed');
async function refuseDisplayCapture(auth: AuthCtx, browserId: string, record: string | null) {
  if (record === 'true') throw NOT_WITH_RECORDING();
  if ((await getBrowser(auth, browserId)).headful) throw NOT_ON_HEADFUL();
}

/** Checked here, before anything is written into the guest (which checks again): a login only on a
 *  browser created with restricted CDP, and never through a proxy the caller runs. */
export const NEED_RESTRICTED = () => new BrowserError(409, 'credentials_need_restricted_cdp',
  'credentials sign in only on a browser created with cdp_access "restricted"; create a new browser with the credential');
export const NEED_MANAGED_PROXY = () => new BrowserError(409, 'credentials_need_managed_proxy',
  'credentials sign in only without a proxy or through the managed proxy: this browser runs behind a proxy you run, on the path the password travels');
function refuseUnsafeBrowser(b: { cdpAccess: string | null; proxy: { type?: string } | null }) {
  if (b.cdpAccess !== 'restricted') throw NEED_RESTRICTED();
  if (b.proxy && b.proxy.type !== 'managed') throw NEED_MANAGED_PROXY();
}

/** Attach credentials to a browser (by name or id); returns the browser's credential ids. */
export async function attachCredentials(auth: AuthCtx, browserId: string, refs: readonly string[]): Promise<{ id: string; credential_ids: string[] }> {
  const b = await browserRow(auth, browserId);
  refuseUnsafeBrowser(b);
  await refuseDisplayCapture(auth, browserId, b.record);
  const add = await credentialIdsFor(auth, refs);
  // Ids of credentials deleted since (in another region's database) are dropped here.
  const wanted = Array.from(new Set([...(b.credentialIds ?? []), ...add]));
  const live = new Set((await dbGlobal.select({ id: t.id }).from(t).where(and(eq(t.orgId, auth.orgId), inArray(t.id, wanted)))).map((x) => x.id));
  const ids = wanted.filter((x) => live.has(x));
  if (ids.length > MAX_PER_BROWSER) throw new BrowserError(409, 'credential_limit', `a browser has at most ${MAX_PER_BROWSER} credentials attached`);
  await db.update(browsers).set({ credentialIds: ids, updatedAt: new Date() }).where(eq(browsers.id, b.id));
  return { id: b.id, credential_ids: ids };
}

export async function detachCredential(auth: AuthCtx, browserId: string, ref: string): Promise<{ id: string; credential_ids: string[] }> {
  const b = await browserRow(auth, browserId);
  // A credential deleted since is detached by its id.
  const id = ID.test(ref) ? ref : (await loadRow(auth, ref)).id;
  const ids = (b.credentialIds ?? []).filter((x) => x !== id);
  if (ids.length === (b.credentialIds ?? []).length) throw new BrowserError(404, 'credential_not_attached', 'that credential is not attached to this browser');
  await db.update(browsers).set({ credentialIds: ids, updatedAt: new Date() }).where(eq(browsers.id, b.id));
  return { id: b.id, credential_ids: ids };
}

// ── login ───────────────────────────────────────────────────────────────────

export type LoginStatus = 'logged_in' | 'no_login_form' | 'login_failed' | 'needs_code' | 'other_origin' | 'insecure' | 'unexpected_form' | 'cross_origin_form';
const STATUSES: readonly string[] = ['logged_in', 'no_login_form', 'login_failed', 'needs_code', 'other_origin', 'insecure', 'unexpected_form', 'cross_origin_form'];
export type LoginResult = {
  status: LoginStatus; credential_id: string; credential: string; origin: string | null;
  typed: { username: boolean; password: boolean; totp: boolean }; steps: number; cookies: number; duration_ms: number;
};

/** Guest refusals, by the script's code: status and message for the caller. */
const GUEST_CODES: Record<string, [number, string]> = {
  credentials_need_restricted_cdp: [409, 'credentials sign in only on a browser created with cdp_access "restricted" (by a release that hides the login from CDP clients); create a new browser with the credential'],
  origin_not_allowed: [400, 'the login URL is not on one of the credential\'s origins'],
  login_not_hidden: [502, 'the browser could not prove the login hidden from CDP clients, so nothing was typed'],
  navigation_failed: [502, 'the login page did not load'],
  fill_failed: [502, 'the login form could not be filled'],
  totp_clock: [502, 'the browser\'s clock is outside the TOTP codes sent to it'],
  browser_not_ready: [503, 'Chromium is not answering in the browser; retry shortly'],
  login_timeout: [504, 'the login did not finish in time; it was stopped and its tab closed'],
};

/** The script's one-line answer, or why there is none. Never carries the output into an error,
 *  and never a value of the secret (`redact`), whatever the script wrote. */
function guestAnswer(r: { exit_code?: number; stdout?: string; error?: string }, redact: (s: string) => string): Record<string, any> {
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const a = JSON.parse(line);
    if (a && typeof a === 'object' && typeof a.ok === 'boolean') {
      if (typeof a.error === 'string') a.error = redact(a.error).slice(0, 300);
      return a;
    }
  } catch { /* not the script's answer */ }
  return { ok: false, code: 'browser_error', error: r.error ? 'the browser could not run the login step' : `the login step exited ${r.exit_code ?? 'without a status'}` };
}

/**
 * Claims the credential for one login, in one conditional UPDATE: no other login of it running
 * (login_started_at, stale after LOGIN_LOCK_S), fewer than LOGIN_REFUSALS_MAX refusals in a row,
 * and room in the pace window. A refusal says which of the three held it back.
 */
async function claimLogin(id: string, now = new Date()): Promise<void> {
  const w = LOGIN_PACE.windowS;
  const at = now.toISOString();
  const rows = await dbGlobal.execute(sql`
    UPDATE browser_credentials SET
      window_uses = CASE WHEN window_start IS NULL OR window_start <= ${at}::timestamptz - make_interval(secs => ${w}) THEN 1 ELSE window_uses + 1 END,
      window_start = CASE WHEN window_start IS NULL OR window_start <= ${at}::timestamptz - make_interval(secs => ${w}) THEN ${at}::timestamptz ELSE window_start END,
      login_started_at = ${at}::timestamptz
     WHERE id = ${id}
       AND refusals < ${LOGIN_REFUSALS_MAX}
       AND (login_started_at IS NULL OR login_started_at <= ${at}::timestamptz - make_interval(secs => ${LOGIN_LOCK_S}))
       AND (window_start IS NULL OR window_start <= ${at}::timestamptz - make_interval(secs => ${w}) OR window_uses < ${LOGIN_PACE.max})
    RETURNING id`) as unknown as { id: string }[];
  if (Array.from(rows).length) return;
  const [r] = await dbGlobal.select({ refusals: t.refusals, startedAt: t.loginStartedAt, windowStart: t.windowStart, name: t.name }).from(t).where(eq(t.id, id)).limit(1);
  if (!r) throw notFound();
  if (r.refusals >= LOGIN_REFUSALS_MAX) {
    throw new BrowserError(409, 'credential_refused', `the site refused the last ${r.refusals} logins with credential ${r.name}; `
      + 'it stops here so retries cannot lock the account. Update the credential (PATCH) to try again');
  }
  if (r.startedAt && r.startedAt.getTime() > now.getTime() - LOGIN_LOCK_S * 1000) {
    throw new BrowserError(409, 'login_in_progress', `a login with credential ${r.name} is running; one at a time`, 5);
  }
  const left = r.windowStart ? Math.ceil((r.windowStart.getTime() + w * 1000 - now.getTime()) / 1000) : w;
  throw new BrowserError(429, 'rate_limited', `at most ${LOGIN_PACE.max} logins per ${LOGIN_PACE.windowS / 60} minutes with one credential`, Math.max(1, left));
}

/**
 * Sign the browser in with one of its credentials: the guest opens the credential's login URL (or
 * its first origin; the caller names no URL) in a context no CDP client sees, types the username, the
 * password and a TOTP code where the page asks for them, and copies the session's cookies into
 * the browser's own context. Answers what happened; refusals of Platinum's own are errors.
 */
export async function loginBrowser(auth: AuthCtx, browserId: string, input: { credential: string }): Promise<LoginResult> {
  const b = await getBrowser(auth, browserId);
  if (b.status !== 'running' || !b.sandbox_id) throw new BrowserError(409, 'browser_not_running', `browser is ${b.status}; a login needs a running browser`);
  if (b.headful) throw NOT_ON_HEADFUL();
  const row = await loadRow(auth, input.credential);
  const br = await browserRow(auth, browserId);
  refuseUnsafeBrowser(br);
  if (br.record === 'true') throw NOT_WITH_RECORDING();
  const attached = br.credentialIds ?? [];
  if (!attached.includes(row.id)) {
    throw new BrowserError(409, 'credential_not_attached', `credential ${row.name} is not attached to this browser; attach it first (POST /v1/browsers/${browserId}/credentials)`);
  }
  const url = row.loginUrl ?? `${row.origins[0]}/`;
  if (!originAllowed(url, row.origins)) {
    throw new BrowserError(400, 'origin_not_allowed', `the login URL must be https and on one of the credential's origins (${row.origins.join(', ')})`);
  }
  // Opened before the claim: a row that does not open (credential_unreadable) leaves no claim behind.
  const secret = openSecret(row);
  await claimLogin(row.id);

  const values = [secret.password, secret.username, ...(secret.totp ? [secret.totp.secret] : [])].filter((v) => v.length >= 4);
  const redact = (s: string) => values.reduce((acc, v) => acc.split(v).join('[redacted]'), s);
  const payload = JSON.stringify({
    v: 1, origins: row.origins, url, username: secret.username, password: secret.password,
    totp: secret.totp ? totpWindows(secret.totp) : null,
  });
  // The exec takes argv only and every guest user can read an argv: the login goes in as a
  // root-owned 0600 file in the launch directory, read and deleted by the script first.
  const path = `${LAUNCH_DIR}/login-${ulid()}.json`;
  const t0 = Date.now();
  let a: Record<string, any>;
  try {
    await writeFile(b.sandbox_id, path, Buffer.from(payload), 0o600, 30_000);
    a = guestAnswer(await execInvm(b.sandbox_id, loginCmd(path), LOGIN_TIMEOUT_MS), redact);
  } catch (e) {
    a = { ok: false, code: 'browser_error', error: redact(`the login step could not run (${(e as Error).message})`).slice(0, 300) };
  } finally {
    await deletePath(b.sandbox_id, path).catch(() => {});
  }
  const status = a.ok && STATUSES.includes(a.status) ? a.status as LoginStatus : null;
  const outcome = status ?? `error:${typeof a.code === 'string' ? a.code : 'browser_error'}`;
  // A refusal counts; only a login the site took the password for (logged_in, the password typed)
  // clears the count. The claim is released in the same write.
  const passwordTaken = status === 'logged_in' && a.typed && a.typed.password === true;
  await dbGlobal.update(t).set({
    lastUsedAt: new Date(), lastOutcome: outcome.slice(0, 64), loginStartedAt: null,
    ...(status === 'login_failed' ? { refusals: sql`${t.refusals} + 1` } : passwordTaken ? { refusals: 0 } : {}),
  }).where(eq(t.id, row.id));
  if (!status) {
    const [http, msg] = GUEST_CODES[a.code] ?? [502, 'the login step failed in the browser'];
    const known = typeof a.code === 'string' && a.code in GUEST_CODES;
    throw new BrowserError(http, known ? a.code : 'browser_login_failed', typeof a.error === 'string' && !known ? `${msg}: ${a.error}` : msg);
  }
  const typed = a.typed && typeof a.typed === 'object' ? a.typed : {};
  return {
    status, credential_id: row.id, credential: row.name,
    origin: typeof a.origin === 'string' ? a.origin : null,
    typed: { username: typed.username === true, password: typed.password === true, totp: typed.totp === true },
    steps: Number.isInteger(a.steps) ? a.steps : 0, cookies: Number.isInteger(a.cookies) ? a.cookies : 0,
    duration_ms: Date.now() - t0,
  };
}
