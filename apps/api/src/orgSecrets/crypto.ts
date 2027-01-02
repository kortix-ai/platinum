// Org Secrets — envelope v2 (design v2 §1).
//
// SEPARATE from src/secrets.ts on purpose. v2 decided the four other encrypted
// columns (apps.runtime_env, app_deployments.env_snapshot, apps.source.token_enc,
// git_connections.token_enc; app_projects has joined them since) keep the existing CONTEXT-FREE encrypt()/decrypt()
// unchanged — their call sites (encEnv, sealSource) have no context to bind, so
// a mandatory-ctx signature is not a drop-in there. Org secrets therefore get
// their own functions with mandatory context and no migration of anything else.
// Nothing in this file touches PT_SECRETS_KEY or the v1 {n,c} shape.
//
//   type SecretEnvelopeV2 = { v: 2; kid: string; n: string; c: string }
//     n = base64(12-byte nonce)
//     c = base64(ciphertext || 16-byte GCM tag)   ← same byte layout as
//         src/secrets.ts, so the tag-split logic is the familiar one.
//
// THREAT MODEL this file exists for: an attacker with WRITE access to Postgres
// and no key. Everything below follows from that.
//
// ── AAD ────────────────────────────────────────────────────────────────────
// Length-prefixed, never delimiter-joined: each field is
// `uint32be(byteLen) || utf8(field)`. A delimiter-joined AAD is forgeable the
// moment any field can contain the delimiter, and org ids / hostnames are not
// a charset we want to have to reason about.
//
// Fields, in this exact order:
//   1  'pt.secret.v2'   domain separator — closes cross-scheme paste
//   2  alg              'AES-256-GCM'   — v1 bound epoch/notAfter because the
//                                         JSON header is not integrity-
//                                         protected, then forgot the algorithm
//                                         identifier. `v` and `kid` are in the
//                                         same unprotected header.
//   3  kid              closes "swap the header's kid and see what happens"
//   4  purpose          one constant per logical column — closes cross-column paste
//   5  orgId            closes cross-tenant paste
//   6  secretId         closes intra-tenant row swap
//   7  gen (decimal)    closes the ciphertext SPLICE (gen 3 ciphertext pasted
//                       into the gen 7 row). It does NOT close a POINTER
//                       rollback: `UPDATE org_secrets SET current_gen = 3` makes
//                       the CP read the gen-3 row and build ctx with gen:3, so
//                       the tag verifies and a rotated-out credential is re-
//                       leased. What closes that is the reader refusing a
//                       version row with `retired_at` set — see the lease join
//                       in api/hosts.ts. Two different attacks, two different
//                       controls; conflating them is how the second one got
//                       left out.
//   8  canon(allow[])   ┐
//   9  canon(headers[]) ├ THE ROUTING DECISION. See below.
//  10  onEcho           ┘
//  11  'mode=placeholder'  ONLY for a placeholder-mode secret. Absent for
//                       header mode, so every header-mode envelope sealed before
//                       the field existed opens unchanged. It is bound because
//                       mode is part of the routing decision too: it decides
//                       whether the proxy writes the value into a header it
//                       chose or swaps it into one the guest built. A DB write
//                       that flips the column in either direction fails the tag,
//                       because the CP then builds the other AAD.
//
// Binding the routing decision is the single most important correction v2 makes
// to v1. v1 excluded allow[] as "mutable by design" — but allow[] decides WHERE
// THE PLAINTEXT GOES. A DB-write-only attacker (exactly the threat this file
// exists for) appends a host he controls to allow[], and the next lease ships
// the credential there with no crypto broken at all. Binding it means an
// allowlist edit is a gen bump + rewrap, exactly like a rotation.
//
// Deliberately EXCLUDED: `name` (mutable by design and a rename must not brick
// decryption — v1 got this right), `created_at`, `description`, `last_used_at`.
// None of them influence where the plaintext goes.
//
// ── AAD selection is a function of `v` ALONE ───────────────────────────────
// There is no "try the other AAD" branch and no fallback loop over the keyring.
// `kid === 'legacy'` is REJECTED outright at v:2 — the legacy no-AAD key is not
// reachable from this module at all. A ring walk turns a rotation bug into a
// decryption oracle; a legacy-kid fallback is one line away from a total AAD
// bypass, and both inputs are attacker-controlled under the threat model.
//
// ── Key commitment ─────────────────────────────────────────────────────────
// Not implemented here, and that is deliberate: AES-GCM is not key-committing,
// but the CMT-1 attack needs the victim to try more than one key. Here the
// envelope names exactly one kid, that kid is bound in the AAD, and an unknown
// kid is a hard error — so there is no second key to collide with and no oracle
// to iterate. (The SEALED BUNDLE on the delivery path is a different story: it
// derives 64 bytes from HKDF and ships a commitment, per v2 §1. That lives in
// the host-delivery code, not here.)

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { containsPlaceholder } from './placeholder';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SecretEnvelopeV2 = { v: 2; kid: string; n: string; c: string };

// One constant per logical column. Adding a column means adding a member here,
// never reusing an existing one — that is what closes cross-column paste.
// 'volume_source.keys' is volume_sources.keys_enc (vol/source/keys.ts).
// 'chatgpt_login.refresh' and '.device' are chatgpt_logins.refresh_enc and
// device_enc (agentProfiles/chatgpt/).
type SecretPurpose = 'org_secret.value' | 'volume_source.keys' | 'chatgpt_login.refresh' | 'chatgpt_login.device';
const SECRET_PURPOSES: readonly string[] = ['org_secret.value', 'volume_source.keys', 'chatgpt_login.refresh', 'chatgpt_login.device'];

export type SecretOnEcho = 'block' | 'redact';

/**
 * How a secret reaches a request.
 *  - `header`: the egress proxy Sets the stored value into one of `headers`.
 *    The sandbox holds nothing.
 *  - `placeholder`: the sandbox's env holds a placeholder (`pt_secret_…`) and
 *    the proxy swaps it, in place, inside one of `headers` the client wrote it
 *    into. The stored value is the bare credential, without a scheme.
 */
export type SecretMode = 'header' | 'placeholder';
export const SECRET_MODES: readonly SecretMode[] = ['header', 'placeholder'];

/** Everything the AAD binds, i.e. every fact the ciphertext is only valid under. */
export type SecretCtx = {
  purpose: SecretPurpose;
  orgId: string;
  secretId: string;
  gen: number;
  /** Exact hostnames the value may be sent to. Order-insensitive (see canonList). */
  allow: string[];
  /** Request header names the value may be written into. Order-insensitive. */
  headers: string[];
  onEcho: SecretOnEcho;
  /** Absent means `header`. See field 11 of the AAD. */
  mode?: SecretMode;
};

export const SECRET_AAD_DOMAIN = 'pt.secret.v2';
export const SECRET_ALG = 'AES-256-GCM';
const SECRET_NONCE_BYTES = 12;
const SECRET_TAG_BYTES = 16;

/**
 * Hard cap on a stored value. Bounds the response scrubber's carry window and
 * the request buffer on the datapath, and is checked HERE so no path can write
 * a row the proxy would later have to refuse at request time (a per-request
 * refusal keyed on value content is a value oracle readable from inside the box).
 */
export const MAX_SECRET_BYTES = 4096;

// ---------------------------------------------------------------------------
// Keyring
// ---------------------------------------------------------------------------
//
// PT_SECRETS_ACTIVE_KID = <KID>      — the kid every new seal is written under
// PT_SECRETS_KEY_<KID>  = 64 hex     — one per kid; old kids stay for decrypt
//
// Kid charset is UPPERCASE-ONLY so `PT_SECRETS_KEY_${kid}` is an exact,
// untransformed env-var name. No toUpperCase() anywhere: a case-folding lookup
// is how a host api-key once resolved to super-admin in this codebase, and the
// same shape of bug here would let a `k1` envelope open under the `K1` key.

type Keyring = { activeKid: string; keys: Map<string, Buffer> };

const KID_RE = /^[A-Z0-9_]{1,32}$/;
const KEY_ENV_PREFIX = 'PT_SECRETS_KEY_';
// The v1 no-AAD key is addressed as kid 'legacy' elsewhere. It is not a member
// of this ring under any spelling.
const RESERVED_KIDS = new Set(['LEGACY']);

class SecretKeyringError extends Error {
  constructor(message: string) { super(message); this.name = 'SecretKeyringError'; }
}
export class SecretCryptoError extends Error {
  constructor(message: string) { super(message); this.name = 'SecretCryptoError'; }
}

/**
 * Parse + fully validate the keyring out of an env bag. Pure: takes the env,
 * throws on anything wrong, caches nothing. `loadKeyring()` is the cached
 * process-wide accessor; `assertKeyringValid()` is the boot hook.
 *
 * Rejects: missing/!malformed active kid, missing key for the active kid, any
 * key that isn't 64 hex, a reserved kid, and — the one that actually bites in
 * production — DUPLICATE KEY BYTES across two kids. Two kids sharing bytes
 * silently defeats rotation: you believe you have rotated, every old ciphertext
 * still opens under the "new" key, and the compromised material is still live.
 */
export function parseKeyring(env: Record<string, string | undefined> = process.env): Keyring {
  const activeKid = env.PT_SECRETS_ACTIVE_KID;
  if (!activeKid) {
    // NEVER mint a key here. This error is thrown from parseKeyring on EVERY
    // keyringConfigured() call while unconfigured — i.e. on every /v1/secrets
    // request and every host lease — so anything interpolated into it lands in
    // stderr, in journald, and in whatever error reporter is attached. An
    // example key printed here is a key that was written to two persistent logs
    // before the operator ever pasted it into the env file, which is worse than
    // no example at all. Print the COMMAND, exactly as the 64-hex check below
    // already does.
    throw new SecretKeyringError(
      'PT_SECRETS_ACTIVE_KID is required for org-secret encryption. Add to /etc/platinum.env:\n' +
      '  PT_SECRETS_ACTIVE_KID=K1\n' +
      '  PT_SECRETS_KEY_K1=<64 hex chars>   # Generate with: openssl rand -hex 32\n' +
      'and restart the control plane.'
    );
  }
  if (!KID_RE.test(activeKid)) {
    throw new SecretKeyringError(
      `PT_SECRETS_ACTIVE_KID must match ${KID_RE} (uppercase, so PT_SECRETS_KEY_<KID> is an exact env-var name); got ${JSON.stringify(activeKid)}`
    );
  }
  if (RESERVED_KIDS.has(activeKid)) {
    throw new SecretKeyringError(`PT_SECRETS_ACTIVE_KID must not be the reserved kid ${activeKid}`);
  }

  const keys = new Map<string, Buffer>();
  // hex(key) -> kid, for the duplicate-bytes check.
  const seen = new Map<string, string>();

  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith(KEY_ENV_PREFIX)) continue;
    const kid = name.slice(KEY_ENV_PREFIX.length);
    if (!KID_RE.test(kid)) {
      throw new SecretKeyringError(`${name}: kid ${JSON.stringify(kid)} must match ${KID_RE}`);
    }
    if (RESERVED_KIDS.has(kid)) {
      throw new SecretKeyringError(`${name}: ${kid} is a reserved kid and must not be in the keyring`);
    }
    if (typeof raw !== 'string' || !/^[0-9a-fA-F]{64}$/.test(raw)) {
      throw new SecretKeyringError(`${name} must be 64 hex chars (32 bytes). Generate with: openssl rand -hex 32`);
    }
    const norm = raw.toLowerCase();
    const dup = seen.get(norm);
    if (dup !== undefined) {
      // Never print the bytes.
      throw new SecretKeyringError(
        `${name} has the same key material as PT_SECRETS_KEY_${dup}. Two kids sharing bytes defeats rotation: ` +
        'every ciphertext written under the old kid still opens under the "new" one.'
      );
    }
    seen.set(norm, kid);
    keys.set(kid, Buffer.from(norm, 'hex'));
  }

  if (!keys.has(activeKid)) {
    throw new SecretKeyringError(
      `PT_SECRETS_ACTIVE_KID=${activeKid} has no key: set ${KEY_ENV_PREFIX}${activeKid} to 64 hex chars.`
    );
  }
  return { activeKid, keys };
}

let cached: Keyring | null = null;

/** Cached process-wide keyring. Throws (loudly, once) if the env is wrong. */
export function loadKeyring(): Keyring { return cached ??= parseKeyring(); }

/**
 * Boot hook: validate the keyring early so a bad env fails at start, not at
 * first write. CALL IT — see server.ts.
 *
 * Without a boot call the only consumer of parseKeyring's diagnostics is
 * keyringConfigured(), whose whole contract is to swallow them and answer
 * false. A single typo (63 hex chars, two kids sharing bytes, a path pasted
 * where a key goes) then presents as /v1/secrets/* and the host lease answering
 * 503 forever, with the sentence that names the actual mistake never reaching
 * an operator.
 */
export function assertKeyringValid(env: Record<string, string | undefined> = process.env): void {
  parseKeyring(env);
}

/**
 * Is the keyring ABSENT rather than BROKEN?
 *
 * These are two different operator situations and the boot gate must not
 * conflate them. Absent = org secrets are simply not enabled on this control
 * plane, which is a supported configuration and must not refuse to boot. Broken
 * = someone meant to enable them and got it wrong, which must. The test is
 * "does the env mention the feature at all", so a half-applied config (an
 * active kid with no key, or keys with no active kid) counts as BROKEN and
 * reaches assertKeyringValid.
 *
 * `PT_SECRETS_KEY` (the v1 context-free key) does not start with
 * `PT_SECRETS_KEY_`, so its presence alone does not claim the v2 feature.
 */
export function keyringAbsent(env: Record<string, string | undefined> = process.env): boolean {
  if (env.PT_SECRETS_ACTIVE_KID) return false;
  for (const name of Object.keys(env)) if (name.startsWith(KEY_ENV_PREFIX)) return false;
  return true;
}

/** Test-only: drop the cache so a test can re-point the env. */
export function resetKeyringCache(): void { cached = null; loggedKeyringError = null; }

// The last SecretKeyringError message keyringConfigured() has already reported.
// Keyed on the MESSAGE, not on a boolean, so a config that is fixed and then
// broken differently is reported again rather than being masked by the first
// failure's latch.
let loggedKeyringError: string | null = null;

/**
 * True when a keyring is configured at all — for a feature gate, never for a
 * fallback.
 *
 * The `catch` here used to be bare, and that is how a keyring typo became an
 * invisible outage: this is called on every /v1/secrets request and every host
 * lease, so the one sentence that says WHICH env var is wrong was constructed
 * thousands of times a day and discarded every time. It is now logged, and
 * logged ONCE per distinct message — per-request logging on a path a host polls
 * every 15s is its own outage, and a diagnostic nobody can find in the noise is
 * the same as no diagnostic.
 */
export function keyringConfigured(env: Record<string, string | undefined> = process.env): boolean {
  try {
    parseKeyring(env);
    loggedKeyringError = null;   // re-arm, so a later regression is reported
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== loggedKeyringError) {
      loggedKeyringError = msg;
      console.warn(
        '[secrets] org-secret keyring is NOT usable — /v1/secrets/* and every sealed host ' +
        `lease will answer 503 until this is fixed:\n${msg}`,
      );
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// AAD construction
// ---------------------------------------------------------------------------

/** `uint32be(byteLen) || utf8(s)` */
function lpField(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

/**
 * Canonical form of a set-valued field (allow[], headers[]).
 *
 * Decision: NORMALIZE → DEDUPE → SORT (byte order). `allow` and `headers` are
 * SETS, not sequences — the matcher does not care about order — so the AAD must
 * be a function of the set's MEANING, not of however the row happened to be
 * serialized. Two consequences, both wanted:
 *   * a cosmetic reorder in the dashboard does not brick every version of the
 *     secret and force a rewrap for a no-op;
 *   * a reorder cannot be used to produce a second, differently-authenticated
 *     encoding of the same routing decision.
 * Normalization is idempotent and collapsing (hostnames lowercased + trailing
 * dot stripped, per MatchDomain; header names lowercased, per HTTP), so what is
 * bound is the EFFECTIVE routing decision. Binding the raw bytes instead would
 * mean `Authorization` and `authorization` authenticate differently while
 * routing identically — i.e. a pure-DoS lever for a write-only attacker, and a
 * rename-shaped hole if the matcher ever normalizes and the AAD does not.
 *
 * Encoding is length-prefixed at BOTH levels — `uint32be(count) ||
 * (uint32be(len) || utf8(elem))*` — so there is no separator to smuggle and no
 * charset assumption to violate. The whole buffer is then itself one
 * length-prefixed AAD field.
 */
function canonList(items: readonly string[], normalize: (s: string) => string): Buffer {
  const norm = Array.from(new Set(items.map(normalize)));
  const bufs = norm.map(s => Buffer.from(s, 'utf8')).sort(Buffer.compare);
  const count = Buffer.allocUnsafe(4);
  count.writeUInt32BE(bufs.length, 0);
  const parts: Buffer[] = [count];
  for (const b of bufs) {
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(b.length, 0);
    parts.push(len, b);
  }
  return Buffer.concat(parts);
}

/** Hostname normalization: lowercase + strip one trailing dot. Mirrors MatchDomain. */
function normalizeAllowHost(h: string): string {
  const s = h.trim().toLowerCase();
  return s.endsWith('.') ? s.slice(0, -1) : s;
}

/** Header-name normalization: HTTP field names are case-insensitive. */
function normalizeHeaderName(h: string): string {
  return h.trim().toLowerCase();
}

/**
 * Canonical `allow[]` / `headers[]` as they should be STORED — and, just as
 * importantly, as they must be SENT.
 *
 * Same normalize → dedupe → sort as canonList, so these produce exactly the set
 * canonList feeds the AAD. Anything that ships allow/headers to a host must
 * ship THIS, not the raw stored column: the AAD authenticates the canonical
 * form, so a stored row that differs from its own canonical form (a BOM, a
 * stray space, mixed case) opens cleanly and then enforces different bytes than
 * the ones that were authenticated. The normalizations are not identical on
 * both sides of the wire — JS `String.trim` strips U+FEFF and Go's
 * `unicode.IsSpace` does not — so "stored == enforced" only holds if the CP
 * canonicalizes before sending. See planLease in lease.ts.
 */
export function canonicalAllow(allow: readonly string[]): string[] {
  return Array.from(new Set(allow.map(normalizeAllowHost))).sort();
}
export function canonicalHeaders(headers: readonly string[]): string[] {
  return Array.from(new Set(headers.map(normalizeHeaderName))).sort();
}

function assertCtx(ctx: SecretCtx): void {
  if (!SECRET_PURPOSES.includes(ctx.purpose)) {
    throw new SecretCryptoError(`unknown secret purpose ${JSON.stringify(ctx.purpose)}`);
  }
  if (!ctx.orgId) throw new SecretCryptoError('ctx.orgId is required');
  if (!ctx.secretId) throw new SecretCryptoError('ctx.secretId is required');
  if (!Number.isSafeInteger(ctx.gen) || ctx.gen < 0) {
    throw new SecretCryptoError(`ctx.gen must be a non-negative safe integer; got ${ctx.gen}`);
  }
  if (ctx.onEcho !== 'block' && ctx.onEcho !== 'redact') {
    throw new SecretCryptoError(`ctx.onEcho must be 'block' or 'redact'; got ${JSON.stringify(ctx.onEcho)}`);
  }
  if (!Array.isArray(ctx.allow) || !Array.isArray(ctx.headers)) {
    throw new SecretCryptoError('ctx.allow and ctx.headers must be arrays');
  }
  if (ctx.mode !== undefined && !SECRET_MODES.includes(ctx.mode)) {
    throw new SecretCryptoError(`ctx.mode must be 'header' or 'placeholder'; got ${JSON.stringify(ctx.mode)}`);
  }
}

/**
 * Build the AAD for a (kid, ctx) pair. Exported for tests and for anything that
 * needs to prove two rows authenticate differently — never for a second decrypt
 * attempt with a different AAD.
 */
export function secretAad(kid: string, ctx: SecretCtx): Buffer {
  assertCtx(ctx);
  return Buffer.concat([
    lpField(SECRET_AAD_DOMAIN),
    lpField(SECRET_ALG),
    lpField(kid),
    lpField(ctx.purpose),
    lpField(ctx.orgId),
    lpField(ctx.secretId),
    lpField(String(ctx.gen)),
    lpField(canonList(ctx.allow, normalizeAllowHost).toString('base64')),
    lpField(canonList(ctx.headers, normalizeHeaderName).toString('base64')),
    lpField(ctx.onEcho),
    // Field 11 exists only in placeholder mode, so a header-mode AAD is
    // byte-identical to the one every existing envelope was sealed under.
    ...(ctx.mode === 'placeholder' ? [lpField('mode=placeholder')] : []),
  ]);
}

// ---------------------------------------------------------------------------
// Seal / open
// ---------------------------------------------------------------------------

/**
 * Encrypt a secret value under the ACTIVE kid, bound to `ctx`.
 *
 * Refuses a value that contains a `pt_secret_…` placeholder. Substitution is a
 * single left-to-right pass over the input that never rescans its own output,
 * so a nested placeholder would not actually expand — but storing one is
 * nonsense that only ever arrives by confusion or by an attacker probing for an
 * indirection loop, and refusing at the boundary costs nothing. The check is a
 * pure function of the input (no DB lookup), so it is not an existence oracle.
 */
export function sealSecret(plaintext: string, ctx: SecretCtx): SecretEnvelopeV2 {
  assertCtx(ctx);
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new SecretCryptoError('secret value must be a non-empty string');
  }
  const bytes = Buffer.from(plaintext, 'utf8');
  if (bytes.length > MAX_SECRET_BYTES) {
    throw new SecretCryptoError(`secret value exceeds ${MAX_SECRET_BYTES} bytes`);
  }
  // Containment subsumes "the value IS a placeholder", which is the case the
  // spec names; refusing the embedded case too costs nothing and is strictly safer.
  if (containsPlaceholder(plaintext)) {
    throw new SecretCryptoError('secret value must not contain a pt_secret_ placeholder');
  }

  const { activeKid, keys } = loadKeyring();
  const key = keys.get(activeKid)!;               // parseKeyring guarantees it
  const nonce = randomBytes(SECRET_NONCE_BYTES);  // 96-bit random; rekey well before 2^32 seals
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(secretAad(activeKid, ctx));
  const ct = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const tag = cipher.getAuthTag();                // always 16 bytes for GCM
  return {
    v: 2,
    kid: activeKid,
    n: nonce.toString('base64'),
    c: Buffer.concat([ct, tag]).toString('base64'),
  };
}

/**
 * Decrypt an envelope under EXACTLY the kid it names, with the AAD built from
 * `ctx`. Any mismatch — wrong org, wrong secret, wrong gen, an edited allowlist,
 * an edited header list, a flipped on_echo, a swapped kid — fails the GCM tag.
 *
 * There is no fallback: an unknown kid is a hard error, never a ring walk.
 */
export function openSecret(envelope: SecretEnvelopeV2, ctx: SecretCtx): string {
  assertCtx(ctx);
  if (!envelope || typeof envelope !== 'object') {
    throw new SecretCryptoError('envelope must be an object');
  }
  // AAD selection is a function of `v` ALONE. No other version is readable here.
  if ((envelope as { v?: unknown }).v !== 2) {
    throw new SecretCryptoError(`unsupported secret envelope version ${JSON.stringify((envelope as { v?: unknown }).v)}; org secrets are v2-only`);
  }
  const kid = envelope.kid;
  if (typeof kid !== 'string' || kid.length === 0) {
    throw new SecretCryptoError('envelope kid is required');
  }
  // The v1 no-AAD key is not reachable from a v:2 envelope, under any spelling.
  // Checked before the charset test so the error names the real problem.
  if (kid.toUpperCase() === 'LEGACY') {
    throw new SecretCryptoError("kid 'legacy' is not valid for a v2 envelope: the no-AAD key must never open an org secret");
  }
  if (!KID_RE.test(kid)) {
    throw new SecretCryptoError(`envelope kid ${JSON.stringify(kid)} is not a valid kid`);
  }

  const { keys } = loadKeyring();
  const key = keys.get(kid);
  if (!key) {
    throw new SecretCryptoError(`no key for kid ${kid} (PT_SECRETS_KEY_${kid} is not loaded)`);
  }

  if (typeof envelope.n !== 'string' || typeof envelope.c !== 'string') {
    throw new SecretCryptoError('envelope n and c must be base64 strings');
  }
  const nonce = Buffer.from(envelope.n, 'base64');
  if (nonce.length !== SECRET_NONCE_BYTES) {
    throw new SecretCryptoError(`envelope nonce must be ${SECRET_NONCE_BYTES} bytes; got ${nonce.length}`);
  }
  const buf = Buffer.from(envelope.c, 'base64');
  if (buf.length < SECRET_TAG_BYTES + 1) {
    throw new SecretCryptoError('envelope ciphertext is too short');
  }
  const tag = buf.subarray(buf.length - SECRET_TAG_BYTES);
  const ct = buf.subarray(0, buf.length - SECRET_TAG_BYTES);

  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(secretAad(kid, ctx));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    // Uniform message: never leak which field of the AAD disagreed. A
    // per-field reason is a probing oracle for a write-only attacker.
    throw new SecretCryptoError('secret envelope failed authentication');
  }
}

/**
 * Re-wrap an existing envelope under the CURRENT active kid, same ctx.
 * Returns null when the row is already on the active kid.
 *
 * ── The walker ────────────────────────────────────────────────────────────
 * ./rewrap.ts drives this over org_secret_versions behind the optimistic fence
 * documented on that table (`WHERE secret_id=$1 AND gen=$2 AND
 * value_enc->>'c' = $oldC`, so a concurrent write is never clobbered), resumably
 * and in batches. `bun scripts/rewrap-secrets.ts --status` reports how many
 * stored values are still on a non-active kid: while that is above zero,
 * removing that kid breaks exactly that many secrets.
 *
 * A rewrap is invisible to a host — same plaintext, same gen, same routing,
 * same placeholder — so it runs against a live fleet without re-leasing.
 */
export function rewrapSecret(envelope: SecretEnvelopeV2, ctx: SecretCtx): SecretEnvelopeV2 | null {
  const { activeKid } = loadKeyring();
  if (envelope.kid === activeKid) return null;
  // The plaintext is transiently live in CP memory here. Bun/V8 is GC'd and a
  // JS string is immutable, so there is nothing honest to zero — v1 §10.8 says
  // so plainly and this comment is the acknowledgement, not a mitigation.
  return sealSecret(openSecret(envelope, ctx), ctx);
}

/** Constant-time equality for callers comparing a secret value. Never use ===. */
export function secretEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
