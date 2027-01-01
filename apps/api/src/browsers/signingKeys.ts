// Web Bot Auth signing keys an organization owns. browsers/webBotAuth.ts signs with them.
//
// Why: with only the platform key, every customer's browsers share one identity, and a
// verifier that revokes it revokes them all. Cloudflare can revoke verified status "for all
// bots owned by the organization" after repeated violations
// (https://developers.cloudflare.com/bots/concepts/bot/signed-agents/policy/). An org's own
// key is its own identity: its reputation and its revocation.
//
// A key is an Ed25519 pair, the one algorithm Cloudflare's verifier supports
// (https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/),
// generated here or uploaded as PKCS#8 PEM or a JWK. The private key is sealed at rest
// (secrets.ts, with an AAD naming the org and the key) and never leaves the control plane:
// not in a response, a log, an audit row, or the guest, which keeps trading its per-browser
// token for one signature at a time (webBotAuth.ts). A key's id is its JWK SHA-256
// thumbprint (RFC 7638, RFC 8037 appendix A.3), which is the `keyid` verifiers look up
// (draft-ietf-webbotauth-httpsig-protocol-01 section 5.2).
//
// Each key names the Signature-Agent its signatures carry, fixed at create:
//   - hosted, the default: Platinum's directory for the org,
//     <api>/v1/web-bot-auth/directories/wbd_<hex>. It is a JWKS of the org's hosted keys,
//     served with the directory media type and one proof per key (webBotAuth.ts). The
//     draft's verifier fetches a Signature-Agent URL as it is (section 5.5), so any path works.
//   - own: the org's own directory URL. Cloudflare asks for a directory at
//     /.well-known/http-message-signatures-directory on the agent's host, signed for that
//     host. Platinum signs the org's directory for its URL's host on request
//     (?authority=<host>), so an org whose key Platinum generated can serve it, signed,
//     from its own domain through a reverse proxy.
//
// Rotation puts a new key on the same line beside the old one, which retires after the
// overlap. Until then both are published and both sign: a browser keeps the key it was
// created with. After it, the old key leaves the directory and its browsers sign with the
// line's newest live key. Delete stops a key within CACHE_MS: its browsers move to the
// newest live key of its line, or sign no more.

import { createHash, createPrivateKey, createPublicKey, randomBytes, type KeyObject } from 'node:crypto';
import { and, asc, count, desc, eq, isNull, or } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { isUniqueViolation } from '../db/pgErrors';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { publicApiUrl } from '../publicUrl';
import type { AuthCtx } from '../auth';
import { browserSigningKeys } from './schema';

type Row = typeof browserSigningKeys.$inferSelect;
export type EdKey = { priv: KeyObject; x: string; kid: string };

/** A refusal with its HTTP status and code; the routes turn it into `{ error, code }`. */
export class SigningKeyError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export const MAX_SIGNING_KEYS = 20;
export const DEFAULT_OVERLAP_S = 86_400;
export const MAX_OVERLAP_S = 30 * 86_400;
export const DIRECTORY_PREFIX = '/v1/web-bot-auth/directories';
/** How long a key looked up for signing is reused: how late a delete or a retirement reaches a browser. */
const CACHE_MS = 30_000;
/** How long a directory's keys are reused. A write clears its own process's copy at once; other processes', after this. */
const DIRECTORY_CACHE_MS = 15_000;
/** A thumbprint: base64url SHA-256, no padding. */
export const KID = /^[A-Za-z0-9_-]{43}$/;
export const DIRECTORY_ID = /^wbd_[0-9a-f]{32}$/;

const notFound = () => new SigningKeyError(404, 'signing_key_not_found', 'signing key not found');

// ── key material ────────────────────────────────────────────────────────────

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** RFC 7638 thumbprint of an Ed25519 public JWK (RFC 8037 A.3): members in lexical order, no spaces. */
export function jwkThumbprint(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
}

/** An Ed25519 key from its 32-byte seed (RFC 8032: every 32 bytes are a private key). */
export function keyFromSeed(seed: Buffer): EdKey {
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const x = (createPublicKey(priv).export({ format: 'jwk' }) as { x: string }).x;
  return { priv, x, kid: jwkThumbprint(x) };
}

const KIND: Record<string, string> = {
  rsa: 'an RSA key', 'rsa-pss': 'an RSA-PSS key', dsa: 'a DSA key', dh: 'a DH key', ec: 'an EC key',
  ed448: 'an Ed448 key', x25519: 'an X25519 key', x448: 'an X448 key', RSA: 'an RSA JWK', EC: 'an EC JWK', oct: 'a symmetric JWK',
};
const unsupported = (kind: string | undefined) => new SigningKeyError(400, 'unsupported_key_type',
  `private_key is ${(kind && KIND[kind]) || 'not an Ed25519 key'}; Web Bot Auth keys must be Ed25519`);
const unreadable = () => new SigningKeyError(400, 'bad_request',
  'private_key: give an Ed25519 private key as PKCS#8 PEM (openssl genpkey -algorithm ed25519) or as a JWK with kty "OKP", crv "Ed25519" and d');

/** The 32-byte seed of an uploaded private key; every other kind of key is refused. A message never carries the input. */
export function seedFromUpload(input: unknown): Buffer {
  if (typeof input === 'string') {
    let k: KeyObject;
    try { k = createPrivateKey({ key: input, format: 'pem' }); } catch { throw unreadable(); }
    if (k.asymmetricKeyType !== 'ed25519') throw unsupported(k.asymmetricKeyType);
    return Buffer.from((k.export({ format: 'jwk' }) as { d: string }).d, 'base64url');
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const j = input as Record<string, unknown>;
    if (j.kty !== 'OKP') throw unsupported(typeof j.kty === 'string' ? j.kty : undefined);
    if (j.crv !== 'Ed25519') throw unsupported(j.crv === 'Ed448' ? 'ed448' : j.crv === 'X25519' ? 'x25519' : j.crv === 'X448' ? 'x448' : undefined);
    if (typeof j.d !== 'string' || !KID.test(j.d)) throw unreadable();
    const seed = Buffer.from(j.d, 'base64url');
    if (j.x !== undefined && j.x !== keyFromSeed(seed).x) throw new SigningKeyError(400, 'bad_request', 'private_key: x is not the public key of d');
    return seed;
  }
  throw unreadable();
}

/** A caller's Signature-Agent: an absolute https URL with no credentials, query or fragment (draft section 5.2.1; a verifier drops the query, section 5.5). */
export function checkSignatureAgent(input: string): string {
  const bad = (why: string) => new SigningKeyError(400, 'bad_request', `signature_agent ${why}`);
  let u: URL;
  try { u = new URL(input); } catch { throw bad('must be an absolute https:// URL'); }
  if (u.protocol !== 'https:') throw bad('must be an https:// URL');
  if (u.username || u.password || u.search || u.hash) throw bad('must not carry credentials, a query or a fragment');
  // A bare origin stays bare, as Cloudflare's own example writes it ("https://signature-agent.test").
  const out = u.pathname === '/' ? u.origin : u.origin + u.pathname;
  // The URL parser leaves only ASCII (Cloudflare refuses non-ASCII component values), and never `"` or `\`.
  if (out.length > 512) throw bad('must be at most 512 characters');
  return out;
}

/** The org's hosted directory id: a hash of the org id, so it names no internal id and needs no row of its own. */
export function directoryIdFor(orgId: string): string {
  return 'wbd_' + createHash('sha256').update(`pt.web_bot_auth.directory.v1\0${orgId}`).digest('hex').slice(0, 32);
}

const apiOrigin = () => new URL(publicApiUrl()).origin;
export const hostedDirectoryUrl = (directoryId: string) => `${apiOrigin()}${DIRECTORY_PREFIX}/${directoryId}`;

// ── seal ────────────────────────────────────────────────────────────────────

export const SIGNING_KEY_AAD_DOMAIN = 'pt.browser_signing_key.v1';

/** `uint32be(len) || utf8(field)` per field: the org and key a ciphertext belongs to (as browsers/profiles.ts). */
export function keyAad(orgId: string, kid: string): Buffer {
  return Buffer.concat([SIGNING_KEY_AAD_DOMAIN, 'AES-256-GCM', orgId, kid].map((s) => {
    const body = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    return Buffer.concat([len, body]);
  }));
}

function openKey(r: Row): EdKey {
  const k = keyFromSeed(Buffer.from(decryptWithAad(r.privateKeyEnc, keyAad(r.orgId, r.kid)), 'base64url'));
  if (k.kid !== r.kid) throw new Error(`browser_signing_keys: the sealed key of ${r.kid} is another key`);
  return k;
}

// ── store ───────────────────────────────────────────────────────────────────

type Status = 'active' | 'retiring' | 'retired';
const statusOf = (r: Row, now: number): Status => !r.retiresAt ? 'active' : r.retiresAt.getTime() > now ? 'retiring' : 'retired';
const t = browserSigningKeys;

function view(r: Row, now = Date.now()) {
  return {
    id: r.kid,
    name: r.name,
    public_key: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: r.x, kid: r.kid },
    source: r.source as 'generated' | 'uploaded',
    signature_agent: r.signatureAgent,
    // Where Platinum serves this key's signed directory: the agent itself when hosted; for the
    // org's own agent, the URL its /.well-known path can proxy to.
    directory_url: r.agentType === 'hosted' ? r.signatureAgent
      : `${hostedDirectoryUrl(r.directoryId)}?authority=${encodeURIComponent(new URL(r.signatureAgent).host)}`,
    status: statusOf(r, now),
    replaces: r.replaces,
    replaced_by: r.replacedBy,
    retires_at: r.retiresAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(),
  };
}
export type SigningKeyView = ReturnType<typeof view>;

async function loadRow(orgId: string, kid: string): Promise<Row> {
  if (!KID.test(kid)) throw notFound();
  const [r] = await dbGlobal.select().from(t).where(and(eq(t.orgId, orgId), eq(t.kid, kid))).limit(1);
  if (!r) throw notFound();
  return r;
}

async function roomForOne(orgId: string): Promise<void> {
  const [{ n }] = await dbGlobal.select({ n: count() }).from(t).where(eq(t.orgId, orgId));
  if (Number(n) >= MAX_SIGNING_KEYS) {
    throw new SigningKeyError(409, 'signing_key_limit', `an organization holds at most ${MAX_SIGNING_KEYS} signing keys; delete a retired one first`);
  }
}

const exists = (kid: string) => new SigningKeyError(409, 'signing_key_exists', `signing key ${kid} already exists in this organization`);

export type CreateKeyInput = { name?: string; signature_agent?: string; private_key?: unknown };

export async function createSigningKey(auth: AuthCtx, input: CreateKeyInput): Promise<SigningKeyView> {
  const agent = input.signature_agent === undefined ? null : checkSignatureAgent(input.signature_agent);
  const seed = input.private_key === undefined ? randomBytes(32) : seedFromUpload(input.private_key);
  try {
    const k = keyFromSeed(seed);
    await roomForOne(auth.orgId);
    const directoryId = directoryIdFor(auth.orgId);
    const [r] = await dbGlobal.insert(t).values({
      orgId: auth.orgId, kid: k.kid, name: input.name ?? null, x: k.x,
      privateKeyEnc: encryptWithAad(seed.toString('base64url'), keyAad(auth.orgId, k.kid)),
      source: input.private_key === undefined ? 'generated' : 'uploaded',
      signatureAgent: agent ?? hostedDirectoryUrl(directoryId), agentType: agent ? 'own' : 'hosted',
      directoryId, lineage: k.kid, createdBy: auth.userId ?? null,
    }).returning();
    forget(auth.orgId);
    return view(r);
  } catch (e) {
    if (isUniqueViolation(e)) throw exists(keyFromSeed(seed).kid);
    throw e;
  } finally {
    seed.fill(0);
  }
}

export async function listSigningKeys(auth: AuthCtx, limit: number, offset: number) {
  const where = eq(t.orgId, auth.orgId);
  const [rows, [{ n }]] = await Promise.all([
    dbGlobal.select().from(t).where(where).orderBy(desc(t.createdAt), desc(t.kid)).limit(limit).offset(offset),
    dbGlobal.select({ n: count() }).from(t).where(where),
  ]);
  const now = Date.now();
  return { rows: rows.map((r) => view(r, now)), total: Number(n), has_more: offset + rows.length < Number(n) };
}

export async function getSigningKey(auth: AuthCtx, kid: string): Promise<SigningKeyView> {
  return view(await loadRow(auth.orgId, kid));
}

/** A new key on the old one's line, beside it; the old one retires after `overlap_seconds`. */
export async function rotateSigningKey(auth: AuthCtx, kid: string, input: { overlap_seconds?: number; private_key?: unknown }): Promise<SigningKeyView> {
  const old = await loadRow(auth.orgId, kid);
  const rotated = (to: string | null) => new SigningKeyError(409, 'signing_key_rotated',
    `signing key ${kid} was already rotated${to ? ` to ${to}` : ''}; rotate the newest key of its line`);
  if (old.replacedBy) throw rotated(old.replacedBy);
  const seed = input.private_key === undefined ? randomBytes(32) : seedFromUpload(input.private_key);
  try {
    const k = keyFromSeed(seed);
    if (k.kid === old.kid) throw exists(k.kid);
    await roomForOne(auth.orgId);
    const retiresAt = new Date(Date.now() + (input.overlap_seconds ?? DEFAULT_OVERLAP_S) * 1000);
    const created = await dbGlobal.transaction(async (tx) => {
      // Only the first of two concurrent rotations moves the old key.
      const moved = await tx.update(t).set({ replacedBy: k.kid, retiresAt })
        .where(and(eq(t.orgId, auth.orgId), eq(t.kid, old.kid), isNull(t.replacedBy))).returning({ kid: t.kid });
      if (!moved.length) throw rotated(null);
      const [r] = await tx.insert(t).values({
        orgId: auth.orgId, kid: k.kid, name: old.name, x: k.x,
        privateKeyEnc: encryptWithAad(seed.toString('base64url'), keyAad(auth.orgId, k.kid)),
        source: input.private_key === undefined ? 'generated' : 'uploaded',
        signatureAgent: old.signatureAgent, agentType: old.agentType, directoryId: old.directoryId,
        lineage: old.lineage, replaces: old.kid, createdBy: auth.userId ?? null,
      }).returning();
      return r;
    });
    forget(auth.orgId);
    return view(created);
  } catch (e) {
    if (isUniqueViolation(e)) throw exists(keyFromSeed(seed).kid);
    throw e;
  } finally {
    seed.fill(0);
  }
}

/** Gone for good, sealed key and all. Its browsers move to the newest live key of its line, or stop signing. */
export async function deleteSigningKey(auth: AuthCtx, kid: string): Promise<{ id: string; deleted: true }> {
  const r = await loadRow(auth.orgId, kid);
  await dbGlobal.transaction(async (tx) => {
    await tx.delete(t).where(and(eq(t.orgId, auth.orgId), eq(t.kid, r.kid)));
    // No row names a key that is gone.
    await tx.update(t).set({ replacedBy: null }).where(and(eq(t.orgId, auth.orgId), eq(t.replacedBy, r.kid)));
    await tx.update(t).set({ replaces: null }).where(and(eq(t.orgId, auth.orgId), eq(t.replaces, r.kid)));
  });
  forget(auth.orgId);
  return { id: r.kid, deleted: true };
}

/** For a create with `web_bot_auth: { key_id }`: the org's key, while it still signs. */
export async function keyForCreate(auth: AuthCtx, kid: string): Promise<{ kid: string; lineage: string }> {
  const r = await loadRow(auth.orgId, kid);
  if (statusOf(r, Date.now()) === 'retired') {
    throw new SigningKeyError(409, 'signing_key_retired',
      `signing key ${kid} retired at ${r.retiresAt!.toISOString()}${r.replacedBy ? `; use ${r.replacedBy}` : ''}`);
  }
  return { kid: r.kid, lineage: r.lineage };
}

// ── signing and the directory (webBotAuth.ts) ───────────────────────────────

type SignKey = { key: EdKey; agent: string };
const signCache = new Map<string, { until: number; v: SignKey | null }>();
type Published = { orgId: string; rows: Row[]; keys: Map<string, EdKey> };
const directoryCache = new Map<string, { until: number; v: Published | null }>();
function forget(orgId: string): void {
  for (const k of signCache.keys()) if (k.startsWith(`${orgId}\0`)) signCache.delete(k);
  directoryCache.delete(directoryIdFor(orgId));
}
/** Test-only. */
export function __resetSigningKeyCacheForTests(): void { signCache.clear(); directoryCache.clear(); }

/**
 * The key a browser bound to `kid` signs with now, and its Signature-Agent: `kid` while it is
 * live, else the newest live key of its line, else none (the browser's requests go unsigned).
 */
export async function keyForSigning(orgId: string, kid: string, lineage: string | null, now = Date.now()): Promise<SignKey | null> {
  const ck = `${orgId}\0${kid}\0${lineage ?? ''}`;
  const hit = signCache.get(ck);
  if (hit && hit.until > now) return hit.v;
  const rows = await dbGlobal.select().from(t)
    .where(and(eq(t.orgId, orgId), lineage ? or(eq(t.kid, kid), eq(t.lineage, lineage)) : eq(t.kid, kid)));
  const live = (r: Row) => statusOf(r, now) !== 'retired';
  const pick = rows.find((r) => r.kid === kid && live(r))
    ?? rows.filter((r) => r.lineage === lineage && live(r)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const v = pick ? { key: openKey(pick), agent: pick.signatureAgent } : null;
  if (signCache.size >= 10_000) signCache.clear();
  signCache.set(ck, { until: Math.min(now + CACHE_MS, pick?.retiresAt?.getTime() ?? Infinity), v });
  return v;
}

/**
 * The keys a directory lists: the org's hosted keys, or (`authority`) its own-agent keys whose
 * URL names that host. A retired key stays `graceS` past its retirement, so a signature made
 * just before it still verifies. Null when the directory id names no org.
 */
export async function publishedKeys(directoryId: string, authority: string | null, graceS: number, now = Date.now()):
  Promise<{ orgId: string; keys: EdKey[] } | null> {
  if (!DIRECTORY_ID.test(directoryId)) return null;
  // A public route: one read and one unseal per key, per directory, per DIRECTORY_CACHE_MS.
  let hit = directoryCache.get(directoryId);
  if (!hit || hit.until <= now) {
    const rows = await dbGlobal.select().from(t).where(eq(t.directoryId, directoryId)).orderBy(asc(t.createdAt), asc(t.kid));
    const mine = rows.filter((r) => r.orgId === rows[0]?.orgId);
    hit = { until: now + DIRECTORY_CACHE_MS, v: mine.length ? { orgId: mine[0].orgId, rows: mine, keys: new Map(mine.map((r) => [r.kid, openKey(r)])) } : null };
    if (directoryCache.size >= 10_000) directoryCache.clear();
    directoryCache.set(directoryId, hit);
  }
  if (!hit.v) return null;
  const shown = hit.v.rows.filter((r) => (!r.retiresAt || r.retiresAt.getTime() > now - graceS * 1000)
    && (authority === null ? r.agentType === 'hosted' : r.agentType === 'own' && new URL(r.signatureAgent).host === authority));
  return { orgId: hit.v.orgId, keys: shown.map((r) => hit!.v!.keys.get(r.kid)!) };
}
