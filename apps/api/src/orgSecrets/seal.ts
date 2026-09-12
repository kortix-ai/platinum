// Org Secrets — the SEALED BUNDLE (design v2 §2).
//
// This is the second, entirely separate envelope in the feature. Do not confuse
// it with crypto.ts:
//
//   crypto.ts  — value at REST in Postgres. Symmetric, keyring kid, AAD binds
//                the routing decision. Threat: an attacker with DB write.
//   seal.ts    — value IN FLIGHT to one host. Asymmetric to that host's X25519
//                key, single-use, TTL'd. Threat: anyone who can read a lease
//                response, including a future holder of the CP's DB.
//
// Construction: X25519 → HKDF-SHA256 → AES-256-GCM.
//
// ── Fresh ephemeral per BUNDLE. Never per response. ────────────────────────
// One lease response carries up to 64 bundles, one per sandbox. Every single
// one gets its own `esk`. Batching a single ephemeral across the response would
// give every bundle the SAME AES key, and the 96-bit nonces are random — so the
// birthday bound applies across a value that repeats on every lease of every
// sandbox, and a single collision is a full GCM break (authentication key
// recovery, not just confidentiality). It would also mean one host key
// compromise decrypts a whole response rather than one sandbox's bundle. There
// is a test pinning distinct `epk` across a multi-sandbox response; it is not
// cosmetic.
//
// ── Real key commitment ────────────────────────────────────────────────────
// AES-GCM is not key-committing. v1 claimed binding the key's IDENTITY in the
// AAD gave CMT-1; it does not — that is recipient binding. So: derive 64 bytes
// from HKDF, use out[0:32] as the AES key and SHIP out[32:64] as `commit`. The
// opener recomputes it and compares in constant time BEFORE it decrypts. A
// ciphertext that opens under two different keys is now structurally
// impossible, because a second key would have to reproduce the commitment too.
//
// ── AAD ────────────────────────────────────────────────────────────────────
// The bundle header (v, alg, epk, kid_h, epoch, notAfter, ttlSeconds) is JSON
// and NOT integrity-protected by anything except what the AAD binds. Bound:
//
//   alg          v1 bound epoch/notAfter but forgot the algorithm identifier
//   hostId       closes "replay this bundle at a different host"
//   sandboxId    closes "replay this bundle at a different sandbox on the same host"
//   epoch        closes rollback to a superseded binding set
//   notAfter     absolute expiry
//   ttlSeconds   relative expiry — see below
//
// NOT bound: `kid_h`. It is sha256(host_pub), and host_pub is already bound
// implicitly (the bundle only opens under that key at all), so binding it adds
// nothing but a field that can brick a legitimate rotation.
//
// ── Why BOTH notAfter and ttlSeconds ───────────────────────────────────────
// Absolute-only expiry breaks under clock skew, and the host's clock is not
// something the CP controls. A host 10 minutes FAST sees every bundle as
// already expired and hot-loops the lease endpoint; a host 10 minutes SLOW
// serves credentials ~15 minutes past a revocation. Carrying both lets the host
// arm `min(monotonic_now + ttlSeconds, wallclock notAfter)` and refuse any
// bundle whose two expiries imply more than 60s of skew. Both are in the AAD,
// so neither can be edited into the other's disagreement.

import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { isSmallOrderX25519, rawFromX25519PublicKey, x25519PrivateKeyFromRaw, x25519PublicKeyFromRaw, X25519_KEY_BYTES } from './sealing';
import type { LeaseWindow, PlannedItem } from './lease';

export const SEAL_AAD_DOMAIN = 'pt.secret.seal.v1';
export const SEAL_ALG = 'X25519-HKDF-SHA256-AES-256-GCM';
export const SEAL_VERSION = 1;
export const SEAL_NONCE_BYTES = 12;
export const SEAL_TAG_BYTES = 16;
export const SEAL_KEY_BYTES = 32;
export const SEAL_COMMIT_BYTES = 32;

export class SealError extends Error {
  constructor(message: string) { super(message); this.name = 'SealError'; }
}

/** Everything the bundle's AAD binds. Every field is also in the HKDF info. */
export type SealCtx = {
  hostId: string;
  sandboxId: string;
  /** sandboxes.secrets_epoch at issue time. */
  epoch: number;
  /** Absolute expiry, ISO-8601 UTC. Compared as the exact STRING it is sent as. */
  notAfter: string;
  /** Relative expiry in seconds, for the host's monotonic clock. */
  ttlSeconds: number;
};

export type SealedBundle = {
  v: typeof SEAL_VERSION;
  alg: typeof SEAL_ALG;
  /** Recipient hint: sha256(host_pub) hex. NOT in the AAD (see header comment). */
  kid_h: string;
  /** base64 of the 32-byte ephemeral public key. Fresh for THIS bundle. */
  epk: string;
  n: string;      // base64(12-byte nonce)
  c: string;      // base64(ciphertext || 16-byte GCM tag)
  commit: string; // base64(32) — HKDF out[32:64]
  epoch: number;
  notAfter: string;
  ttlSeconds: number;
};

function lp(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

function assertCtx(ctx: SealCtx): void {
  if (!ctx || typeof ctx !== 'object') throw new SealError('seal ctx is required');
  if (!ctx.hostId) throw new SealError('seal ctx.hostId is required');
  if (!ctx.sandboxId) throw new SealError('seal ctx.sandboxId is required');
  if (!Number.isSafeInteger(ctx.epoch) || ctx.epoch < 0) {
    throw new SealError(`seal ctx.epoch must be a non-negative safe integer; got ${ctx.epoch}`);
  }
  if (typeof ctx.notAfter !== 'string' || ctx.notAfter.length === 0) {
    throw new SealError('seal ctx.notAfter is required');
  }
  if (!Number.isSafeInteger(ctx.ttlSeconds) || ctx.ttlSeconds <= 0) {
    throw new SealError(`seal ctx.ttlSeconds must be a positive safe integer; got ${ctx.ttlSeconds}`);
  }
}

/**
 * The AAD (and, byte-identically, the HKDF `info`). Exported so a test can
 * prove two contexts authenticate differently — never so a caller can retry a
 * failed open under a second AAD.
 *
 * Using the same bytes for `info` and `aad` is defence in depth, NOT two
 * independent guarantees: an attacker who can change one can change the other.
 * It is here because binding in `info` makes a mismatch fail at key derivation
 * (before any ciphertext is touched) and binding in `aad` makes it fail at the
 * tag, and having both means neither a key-derivation nor a tag-check bug alone
 * is sufficient.
 */
export function sealAad(ctx: SealCtx): Buffer {
  assertCtx(ctx);
  return Buffer.concat([
    lp(SEAL_AAD_DOMAIN),
    lp(SEAL_ALG),
    lp(ctx.hostId),
    lp(ctx.sandboxId),
    lp(String(ctx.epoch)),
    lp(ctx.notAfter),
    lp(String(ctx.ttlSeconds)),
  ]);
}

/**
 * HKDF-SHA256 over the X25519 shared secret → 64 bytes.
 *
 * salt = epk || host_pub. This is the KEM context: it makes the derived key a
 * function of BOTH participants' public halves, so a shared secret that somehow
 * repeated (a broken RNG producing a duplicate ephemeral) still derives a
 * different key for a different recipient.
 */
function derive(shared: Buffer, epk: Buffer, hostPub: Buffer, ctx: SealCtx): { key: Buffer; commit: Buffer } {
  const out = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([epk, hostPub]), sealAad(ctx), SEAL_KEY_BYTES + SEAL_COMMIT_BYTES));
  return { key: out.subarray(0, SEAL_KEY_BYTES), commit: out.subarray(SEAL_KEY_BYTES) };
}

/**
 * Seal `plaintext` to `hostPub`.
 *
 * ── The recipient key is validated HERE, not assumed ───────────────────────
 * This used to say "hostPub MUST already have been validated by
 * decodeSealingPubkey; this function does not re-validate, because the only
 * supported source is hosts.sealing_pubkey, which is written exclusively by the
 * validating advertisement path." That is precisely the assumption crypto.ts
 * refuses to make about the row NEXT TO IT: its whole AAD design exists because
 * the threat model is "an attacker with WRITE access to Postgres and no key",
 * and a value written by a validating path is still a value an UPDATE can
 * replace afterwards. The delivery recipient is the one key in the feature that
 * decides who can read every credential the fleet ships, so trusting the write
 * path for it and distrusting it for everything else is not a position that
 * survives being stated.
 *
 * A small-order recipient is the case that matters: the X25519 shared secret
 * collapses to a predictable value, so the HKDF output — key AND commitment —
 * is derivable by anyone, and the resulting bundle looks perfectly well-formed
 * while decrypting for the whole world. It costs one buffer comparison to
 * refuse, and the refusal is unconditional rather than a caller obligation.
 *
 * This is a backstop, not the primary control. The primary control is that the
 * READER re-runs decodeSealingPubkey (live scalarmult probe and all) before it
 * gets here — see the lease route in api/hosts.ts.
 */
export function sealBundle(plaintext: string, ctx: SealCtx, hostPub: Buffer): SealedBundle {
  assertCtx(ctx);
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new SealError('bundle plaintext must be a non-empty string');
  }
  if (hostPub.length !== X25519_KEY_BYTES) {
    throw new SealError(`host sealing pubkey must be ${X25519_KEY_BYTES} bytes; got ${hostPub.length}`);
  }
  if (isSmallOrderX25519(hostPub)) {
    throw new SealError('host sealing pubkey is a known small-order X25519 point');
  }
  // FRESH PER BUNDLE. If you are about to hoist this out of a loop: don't, and
  // read the header comment first.
  const eph = generateKeyPairSync('x25519');
  const epk = rawFromX25519PublicKey(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: x25519PublicKeyFromRaw(hostPub) });
  const { key, commit } = derive(shared, epk, hostPub, ctx);

  const nonce = randomBytes(SEAL_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(sealAad(ctx));
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: SEAL_VERSION,
    alg: SEAL_ALG,
    kid_h: createHash('sha256').update(hostPub).digest('hex'),
    epk: epk.toString('base64'),
    n: nonce.toString('base64'),
    c: Buffer.concat([ct, tag]).toString('base64'),
    commit: commit.toString('base64'),
    epoch: ctx.epoch,
    notAfter: ctx.notAfter,
    ttlSeconds: ctx.ttlSeconds,
  };
}

/**
 * Open a bundle with the host's X25519 private key.
 *
 * The CP never calls this — it is the reference implementation of the host
 * half, and it is what the tests verify the seal against. Keeping it here (one
 * file, both directions) is what makes "every AAD field mutation fails"
 * testable at all.
 *
 * `expect` supplies only the two facts the OPENER knows independently: which
 * host it is and which sandbox it asked about. Everything else (epoch,
 * notAfter, ttlSeconds) is read from the header, which is safe precisely
 * because those three are in the AAD: edit one and the tag fails.
 */
export function openBundle(b: SealedBundle, expect: { hostId: string; sandboxId: string }, hostPriv: Buffer): string {
  if (!b || typeof b !== 'object') throw new SealError('bundle must be an object');
  // Version selects the scheme. There is no "try the other one" branch.
  if (b.v !== SEAL_VERSION) throw new SealError(`unsupported sealed-bundle version ${JSON.stringify(b.v)}`);
  if (b.alg !== SEAL_ALG) throw new SealError(`unsupported sealed-bundle alg ${JSON.stringify(b.alg)}`);

  const ctx: SealCtx = {
    hostId: expect.hostId,
    sandboxId: expect.sandboxId,
    epoch: b.epoch,
    notAfter: b.notAfter,
    ttlSeconds: b.ttlSeconds,
  };
  assertCtx(ctx);

  const epk = Buffer.from(b.epk, 'base64');
  if (epk.length !== X25519_KEY_BYTES) throw new SealError('bundle epk must be 32 bytes');
  const nonce = Buffer.from(b.n, 'base64');
  if (nonce.length !== SEAL_NONCE_BYTES) throw new SealError(`bundle nonce must be ${SEAL_NONCE_BYTES} bytes`);
  const buf = Buffer.from(b.c, 'base64');
  if (buf.length < SEAL_TAG_BYTES + 1) throw new SealError('bundle ciphertext is too short');
  const claimedCommit = Buffer.from(b.commit, 'base64');
  if (claimedCommit.length !== SEAL_COMMIT_BYTES) throw new SealError('bundle commitment must be 32 bytes');

  const priv = x25519PrivateKeyFromRaw(hostPriv);
  // Derive our own public half rather than trusting kid_h: the HKDF salt must
  // be the REAL recipient key, and kid_h is an unauthenticated header hint.
  const hostPub = rawFromX25519PublicKey(createPublicKey(priv));
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey: priv, publicKey: x25519PublicKeyFromRaw(epk) });
  } catch {
    throw new SealError('bundle epk is not a usable X25519 point');
  }
  const { key, commit } = derive(shared, epk, hostPub, ctx);

  // Key commitment FIRST, in constant time. A bundle that was not sealed to
  // this exact derived key is refused before any ciphertext is processed.
  if (!timingSafeEqual(commit, claimedCommit)) {
    throw new SealError('sealed bundle failed key commitment');
  }

  const tag = buf.subarray(buf.length - SEAL_TAG_BYTES);
  const ct = buf.subarray(0, buf.length - SEAL_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(sealAad(ctx));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    // Uniform message: never say WHICH bound field disagreed.
    throw new SealError('sealed bundle failed authentication');
  }
}

// ---------------------------------------------------------------------------
// The `unchanged` authenticator
// ---------------------------------------------------------------------------
//
// ── Why `unchanged` needed one at all ──────────────────────────────────────
// Of the three verdicts, `ok` is authenticated (the bundle's AAD binds hostId,
// sandboxId, epoch, notAfter and ttlSeconds) and `denied` fails SAFE — forging
// one only makes a host zeroize. `unchanged` was neither: plain JSON, and the
// host re-arms a held lease straight off it.
//
// That asymmetry is a real hole for anyone who can rewrite the CP→host response
// — a TLS-terminating proxy in front of the CP is the concrete case. Rewrite an
// `ok` that would have replaced the host's armed set (stripping a credential
// revoked seconds ago) into `{status:'unchanged', epoch:<whatever the host
// itself asserted in `have`>, ttlSeconds:300}` and the host holds the revoked
// credential indefinitely, renewed 15 seconds at a time, with the CP believing
// it revoked it.
//
// ── Why it is a sealed authenticator and not an HMAC ───────────────────────
// The obvious shape is a detached MAC keyed from the org-secret keyring. It
// cannot work: the host does not hold PT_SECRETS_KEY_* and must not — that ring
// opens every credential of every tenant at rest. A MAC the recipient cannot
// verify is decoration.
//
// The only long-term secret the CP and ONE host actually share is that host's
// X25519 sealing key, and the CP holds only its public half. So the
// authenticator is a sealed bundle over a constant plaintext, addressed to the
// same key the credentials go to, with the SAME SealCtx. That gives, for free
// and with no new key material, no new ceremony and no new Go crypto:
//   * exactly the five fields bound (sealAad is unchanged);
//   * recipient binding — only the real host can verify it, so an interceptor
//     cannot mint one even for a host whose responses it fully controls;
//   * key commitment, same as every other bundle.
//
// ── What it does and does not buy ──────────────────────────────────────────
// It does NOT stop replay of a previously issued `unchanged` for the same
// (host, sandbox, epoch) — the bytes are identical. It does not need to:
// `notAfter` is absolute and inside the authenticated set, so a captured item
// is refused by armExpiry the moment its window passes. The hold an attacker
// can maintain is therefore bounded by one lease window (~5 min), which is the
// same bound an `ok` bundle already has, rather than being unbounded.
//
// Cost is one ephemeral keypair + one scalarmult per `unchanged` item, i.e. the
// same asymmetric work an `ok` item already pays. `unchanged` keeps the saving
// that actually matters — the credential is not re-serialized and not put back
// on the wire.

/**
 * The plaintext of an `unchanged` authenticator.
 *
 * A constant, and deliberately not the empty string (sealBundle refuses that)
 * nor anything derived from the item: everything worth binding is already in
 * the AAD, and a plaintext that carried a second copy of it would be a second
 * place for the two to disagree. It is domain-separated from any other
 * plaintext this feature seals — a lease payload is JSON, so no credential
 * bundle can ever produce these bytes.
 */
export const UNCHANGED_AUTH_PLAINTEXT = 'pt.secret.lease.unchanged.v1';

/** Mint the authenticator for one `unchanged` item. See the block comment above. */
export function sealUnchangedAuth(ctx: SealCtx, hostPub: Buffer): SealedBundle {
  return sealBundle(UNCHANGED_AUTH_PLAINTEXT, ctx, hostPub);
}

/**
 * Verify one. The CP never calls this — it is the reference implementation of
 * the host half, the thing hosts/host-agent must reproduce, and what makes the
 * property testable at all (same arrangement as openBundle).
 *
 * `expect` carries the item's OWN epoch/notAfter/ttlSeconds, not just the two
 * identities openBundle needs, and they are compared against the authenticator
 * header before anything else. Without that comparison the header could simply
 * be re-stated to match a forged item body and the authenticator would attest
 * to a window nobody is going to arm.
 */
export function openUnchangedAuth(
  b: SealedBundle,
  expect: { hostId: string; sandboxId: string; epoch: number; notAfter: string; ttlSeconds: number },
  hostPriv: Buffer,
): void {
  if (!b || typeof b !== 'object') throw new SealError('unchanged authenticator is missing');
  if (b.epoch !== expect.epoch || b.notAfter !== expect.notAfter || b.ttlSeconds !== expect.ttlSeconds) {
    throw new SealError('unchanged authenticator does not cover the item it is attached to');
  }
  const pt = openBundle(b, { hostId: expect.hostId, sandboxId: expect.sandboxId }, hostPriv);
  if (pt !== UNCHANGED_AUTH_PLAINTEXT) {
    throw new SealError('unchanged authenticator carries the wrong plaintext');
  }
}

// ---------------------------------------------------------------------------
// Response assembly
// ---------------------------------------------------------------------------

/**
 * One item as it appears on the wire.
 *
 * `unchanged` carries the re-arm WINDOW and `denied` does not, and that split is
 * the whole point of the shape. An `ok` item's window lives inside the bundle,
 * where the AAD authenticates it. An `unchanged` item has no bundle — the host
 * is re-arming plaintext it already holds — so without an explicit window it is
 * told "your set is still current" with nothing to arm against, and the lease it
 * holds simply runs out. A `denied` item is being zeroized; a window on it would
 * be a contradiction.
 *
 * Both fields are ALSO emitted at response level (see the route). The host reads
 * the item first and falls back to the response, so an item-level value is an
 * override and the response-level pair is the batch default. Emitting both means
 * a host that reads only one of the two levels still works.
 *
 * `unchanged` additionally carries `auth`, the detached authenticator over the
 * exact window and epoch on the item. `denied` does not and does not need one:
 * it fails safe. `ok`'s equivalent is the bundle itself.
 */
export type LeaseResponseItem =
  | Extract<PlannedItem, { status: 'denied' }>
  | (Extract<PlannedItem, { status: 'unchanged' }> & LeaseWindow & { auth: SealedBundle })
  | { sandboxId: string; status: 'ok'; epoch: number; bundle: SealedBundle };

/**
 * Seal every `ok` item in a lease plan, and stamp the re-arm window on the rest.
 *
 * THIS is the loop the "fresh ephemeral per bundle" rule is about, and it is a
 * function rather than four inline lines in the route precisely so a test can
 * assert the property on the real code path. sealBundle mints its own ephemeral
 * on every call; there is deliberately nothing hoistable here. If a future
 * optimisation moves a keypair above this loop, the distinct-epk test fails —
 * that is the test's entire job.
 *
 * `windowFor` is the per-item override hook: return a window for one item and it
 * wins over the batch default, for `ok` items INSIDE the AAD (so a shortened
 * window on a sealed bundle cannot be edited back out in flight) and for
 * `unchanged` items on the item itself. It exists so a single sandbox can be
 * given a shorter re-arm window without failing the batch — the same reason
 * every other decision in this feature is per item rather than per request.
 */
export function sealLeaseItems(
  items: readonly PlannedItem[],
  ctx: { hostId: string } & LeaseWindow & { windowFor?: (item: PlannedItem) => LeaseWindow | undefined },
  hostPub: Buffer,
): LeaseResponseItem[] {
  return items.map((it) => {
    if (it.status === 'denied') return it;
    const w = ctx.windowFor?.(it) ?? { notAfter: ctx.notAfter, ttlSeconds: ctx.ttlSeconds };
    if (it.status === 'unchanged') {
      // The window and the epoch are the whole payload of an `unchanged` item,
      // and both are instructions the host acts on. They travel with an
      // authenticator over the same five facts an `ok` bundle binds, so this
      // verdict stops being the one path in the response that fails OPEN under
      // a party that can rewrite it. See the block comment above.
      return {
        ...it,
        notAfter: w.notAfter,
        ttlSeconds: w.ttlSeconds,
        auth: sealUnchangedAuth({
          hostId: ctx.hostId, sandboxId: it.sandboxId, epoch: it.epoch,
          notAfter: w.notAfter, ttlSeconds: w.ttlSeconds,
        }, hostPub),
      };
    }
    const bundle = sealBundle(JSON.stringify(it.payload), {
      hostId: ctx.hostId, sandboxId: it.sandboxId, epoch: it.epoch,
      notAfter: w.notAfter, ttlSeconds: w.ttlSeconds,
    }, hostPub);
    return { sandboxId: it.sandboxId, status: 'ok' as const, epoch: it.epoch, bundle };
  });
}
