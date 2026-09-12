// Org Secrets — the HOST's sealing identity (design v2 §2).
//
// A sealed credential bundle is encrypted to a public key the HOST holds. That
// key therefore decides who can read every credential the fleet ever delivers,
// so how the CP comes to believe a given 32 bytes belong to a given host is the
// whole security story of the delivery path. This file is that story.
//
// ── What authorizes an advertisement ───────────────────────────────────────
// The host signs a length-prefixed tuple with its EXISTING vsock TLS private
// key (/etc/platinum/tls/host-vsock.key, EC P-256 — see
// infra/scripts/setup-vsock-rpc.sh). The CP verifies that signature against the
// certificates already pinned in its own trust bundle (PT_VSOCK_PROXY_CA),
// narrowed to the anchors whose SAN IPs are all IPs THIS host is registered on
// — the same binding rule /vsock-cert applies when a cert is admitted to the
// bundle in the first place. So the sealing key inherits exactly the trust the
// vsock channel already has, and nothing more: no new credential, no new
// enrolment ceremony, no new thing to leak.
//
// ── Anti-replay is mandatory, and v1 did not have it ───────────────────────
// Without a nonce the {pub, sig} pair is a FOREVER-VALID authorization: anyone
// who ever observed one (it crosses the CP boundary in a request body, gets
// logged by proxies, sits in a host's journal) can re-post it at any later
// time. Two concrete consequences, both closed here:
//
//   * ROLLBACK. A host that rotated to key B has its key A advertisement
//     replayed and is silently rolled back to a key whose private half the
//     attacker may hold.
//   * QUARANTINE DoS. Every pubkey CHANGE resets the trust soak, and the lease
//     endpoint refuses (423) for the whole soak window. Alternating two valid
//     advertisements therefore holds a host at 423 forever — i.e. permanent
//     credential denial for every sandbox on it — with no key material at all.
//
// The fix is two fields inside the SIGNED tuple:
//   * `seq`       — strictly increasing per host, persisted as hosts.sealing_seq
//                   and advanced with a conditional UPDATE so two concurrent
//                   adverts cannot both win.
//   * `notBefore` — unix SECONDS, required to sit within ±5 min of CP time, so
//                   even a never-yet-used advertisement expires.
//
// Neither alone is enough: `seq` alone lets an attacker who captures a HIGH seq
// advert sit on it indefinitely; `notBefore` alone leaves a 10-minute replay
// window. Together the usable window is small and single-use.
//
// ── Wire tuple (the Go half must reproduce this byte-for-byte) ─────────────
//   lp("pt.sealing.advert.v1")   domain separator
//   lp(hostId)                   utf8 — closes "sign once, replay onto host B"
//   lpBytes(pub)                 the raw 32 X25519 bytes, NOT base64
//   lp(decimal seq)
//   lp(decimal notBefore)        unix seconds
// where lp(x) = uint32be(byteLen(x)) || x. Length-prefixed, never
// delimiter-joined: a delimiter is forgeable the moment any field can contain
// it, and host ids are not a charset worth reasoning about.

import { X509Certificate, createHash, createPublicKey, createPrivateKey, diffieHellman, generateKeyPairSync, verify as cryptoVerify, timingSafeEqual } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export const SEALING_ADVERT_DOMAIN = 'pt.sealing.advert.v1';

/** X25519 public keys are exactly this many bytes. Nothing else is accepted. */
export const X25519_KEY_BYTES = 32;

/**
 * How far `notBefore` may sit from CP wall-clock, in either direction.
 * Generous enough for an unsynchronised host, tight enough that a captured
 * advertisement is stale within minutes.
 */
export const ADVERT_SKEW_MS = 5 * 60_000;

/**
 * Trust soak for a ROTATED sealing pubkey. While a rotation's soak is running
 * the lease endpoint answers 423 for every sandbox on the host.
 *
 * This is the control that makes a key swap survivable. An attacker who briefly
 * holds the vsock TLS key can advertise his own X25519 key — nothing here stops
 * that — but he cannot turn it into a single delivered credential for 15
 * minutes, during which the rotation has raised an error-severity host event
 * and an audit row. Re-advertising the SAME key does not restart the soak: an
 * agent restart must not cost the fleet a 15-minute credential outage.
 *
 * A host's FIRST key gets NO soak at all (hosts.sealing_soak_until stays NULL).
 * The window exists to give a human time to react to a CHANGE; on a first key
 * there is no prior key to protect and no alert to beat, so the only thing it
 * buys is a newly installed host that cannot serve credentials for 15 minutes.
 */
export const SEALING_SOAK_MS = 15 * 60_000;

/**
 * When leases for this host will start succeeding, given the two facts the
 * advertisement UPDATE returns.
 *
 * `soakUntil` is NULL for a first key (usable from the moment trust landed) and
 * a future instant for a rotation. A soak that has already elapsed — the normal
 * state of any host that rotated more than 15 minutes ago — must NOT be reported
 * as the usable-from time, hence the max(): the honest answer there is "since
 * the key was trusted".
 *
 * Pure so the two callers (the response body and the operator-facing host event)
 * cannot drift, and so it is testable without a Postgres.
 */
export function sealingUsableAt(trustedAt: Date, soakUntil: Date | null): Date {
  if (soakUntil && soakUntil.getTime() > trustedAt.getTime()) return soakUntil;
  return trustedAt;
}

// ---------------------------------------------------------------------------
// Length-prefixed encoding
// ---------------------------------------------------------------------------

function lpBytes(b: Buffer): Buffer {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
}

/** `uint32be(byteLen) || utf8(s)` — the same shape crypto.ts uses for the value AAD. */
export function lp(s: string): Buffer {
  return lpBytes(Buffer.from(s, 'utf8'));
}

/** `uint32be(byteLen) || raw` — for fields that are bytes, not text. */
export function lpRaw(b: Buffer): Buffer {
  return lpBytes(b);
}

/**
 * The exact bytes a host signs to advertise a sealing key. Exported so the
 * tests (and the Go host-agent's port of it) can assert on the encoding rather
 * than on an opaque signature.
 */
export function sealingAdvertTuple(a: {
  hostId: string;
  pub: Buffer;
  seq: number;
  notBefore: number;
}): Buffer {
  return Buffer.concat([
    lp(SEALING_ADVERT_DOMAIN),
    lp(a.hostId),
    lpRaw(a.pub),
    lp(String(a.seq)),
    lp(String(a.notBefore)),
  ]);
}

// ---------------------------------------------------------------------------
// Public-key validation
// ---------------------------------------------------------------------------

// Known small-order / non-canonical X25519 points. All twelve, in the standard
// little-endian encoding: the seven canonical ones plus the +p and +2p
// re-encodings of the same points (a value with the high bit set, or one at
// least p, is reduced by every implementation, so it is the SAME point wearing
// a different suit and a list that omits it is trivially bypassed).
//
// Why refuse them at all: a small-order pub forces the X25519 shared secret to
// one of a handful of predictable values, so the HKDF output — and hence the
// AES key and the commitment — become known to anyone. The sealed bundle would
// look perfectly well-formed and decrypt for the whole world.
const SMALL_ORDER_HEX = [
  '0000000000000000000000000000000000000000000000000000000000000000', // 0, order 4
  '0100000000000000000000000000000000000000000000000000000000000000', // 1, order 1
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', // order 8
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7', // order 8
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p-1, order 2
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p,   order 4
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p+1, order 1
  'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880', // +p re-encoding
  '4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157', // +p re-encoding
  'd9ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', // 2p-1
  'daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', // 2p
  'dbffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', // 2p+1
];
const SMALL_ORDER = SMALL_ORDER_HEX.map((h) => Buffer.from(h, 'hex'));

/** True for any known small-order or degenerate X25519 point. Constant-time per entry. */
export function isSmallOrderX25519(pub: Buffer): boolean {
  if (pub.length !== X25519_KEY_BYTES) return true;   // fail closed on the wrong shape
  let hit = false;
  // No early exit: comparing every entry keeps the cost independent of WHICH
  // point was supplied. (The list is public, so this is hygiene, not a
  // load-bearing side-channel defence.)
  for (const p of SMALL_ORDER) if (timingSafeEqual(pub, p)) hit = true;
  return hit;
}

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

/** Wrap raw 32 bytes as an X25519 public KeyObject. */
export function x25519PublicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== X25519_KEY_BYTES) throw new SealingError(`x25519 public key must be ${X25519_KEY_BYTES} bytes; got ${raw.length}`);
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** Wrap raw 32 bytes as an X25519 private KeyObject (host side + tests). */
export function x25519PrivateKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== X25519_KEY_BYTES) throw new SealingError(`x25519 private key must be ${X25519_KEY_BYTES} bytes; got ${raw.length}`);
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
}

/** Raw 32 bytes out of an X25519 public KeyObject. */
export function rawFromX25519PublicKey(key: KeyObject): Buffer {
  const der = key.export({ format: 'der', type: 'spki' }) as Buffer;
  return Buffer.from(der.subarray(der.length - X25519_KEY_BYTES));
}

export class SealingError extends Error {
  constructor(message: string) { super(message); this.name = 'SealingError'; }
}

/**
 * Decode + fully validate an advertised public key.
 *
 * Base64 is re-encoded and compared, so a non-canonical encoding (trailing bits
 * set, wrong padding) is refused rather than silently normalised — otherwise
 * two spellings of one key would both be storable and the "did the pubkey
 * change?" comparison, which drives the quarantine, becomes ambiguous.
 *
 * Three checks, all fail-closed: length, the known-bad list, and a LIVE
 * scalarmult against a throwaway ephemeral. The last one is the backstop that
 * does not depend on the list being complete: OpenSSL refuses an X25519 derive
 * whose output is all-zero, which is exactly the degenerate case.
 */
export function decodeSealingPubkey(b64: unknown): Buffer {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new SealingError('sealing pubkey must be a base64 string');
  }
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== X25519_KEY_BYTES) {
    throw new SealingError(`sealing pubkey must decode to exactly ${X25519_KEY_BYTES} bytes; got ${raw.length}`);
  }
  if (raw.toString('base64') !== b64) {
    throw new SealingError('sealing pubkey must be canonical standard base64');
  }
  if (isSmallOrderX25519(raw)) {
    throw new SealingError('sealing pubkey is a known small-order X25519 point');
  }
  // Live probe. Never reached for a well-formed key; catches anything the
  // static list misses.
  try {
    const probe = generateKeyPairSync('x25519');
    const ss = diffieHellman({ privateKey: probe.privateKey, publicKey: x25519PublicKeyFromRaw(raw) });
    if (ss.every((b) => b === 0)) throw new SealingError('degenerate');
  } catch {
    throw new SealingError('sealing pubkey is not a usable X25519 point');
  }
  return raw;
}

/** Stable identifier for a sealing key: sha256 of the raw bytes, hex. */
export function sealingKidFor(pub: Buffer): string {
  return createHash('sha256').update(pub).digest('hex');
}

// ---------------------------------------------------------------------------
// Anchor selection + signature verification
// ---------------------------------------------------------------------------

/** Split a PEM bundle into individual certificate blocks. */
export function pemBlocks(bundle: string): string[] {
  const out: string[] = [];
  const re = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  for (const m of bundle.matchAll(re)) out.push(m[0]);
  return out;
}

/**
 * The pinned anchors that belong to THIS host.
 *
 * Two conditions, and BOTH are load-bearing:
 *
 *   1. every SAN IP ∈ `allowedIps` — the host's registered addresses plus
 *      127.0.0.1. Identical to /vsock-cert's admission rule, and deliberately
 *      so: the CA bundle holds an anchor for every host in the fleet, and
 *      without this narrowing ANY host's TLS key could sign ANY other host's
 *      sealing advertisement. One compromised box would become fleet-wide
 *      credential interception.
 *
 *   2. at least one SAN IP ∈ `identifyingIps` — the host's registered
 *      NON-loopback addresses. Condition 1 alone is not enough, because
 *      127.0.0.1 is in every host's allowed set: a cert whose only SAN is
 *      127.0.0.1 passes /vsock-cert for the host that plants it and then
 *      satisfies condition 1 for EVERY host in the fleet. That is the same
 *      cross-host signing hole wearing a loopback disguise, so an anchor must
 *      positively name an address that identifies this host.
 *
 * CA:TRUE is required to match what the bundle is (a set of self-signed
 * per-host trust anchors); anything else in the file is not something the CP
 * ever chose to pin.
 */
export function anchorsForHost(
  bundlePem: string,
  allowedIps: Iterable<string>,
  identifyingIps: Iterable<string>,
): X509Certificate[] {
  const allowed = new Set([...allowedIps].filter(Boolean));
  const identifying = new Set([...identifyingIps].filter(Boolean));
  const out: X509Certificate[] = [];
  for (const block of pemBlocks(bundlePem)) {
    let cert: X509Certificate;
    try { cert = new X509Certificate(block); } catch { continue; }
    if (!cert.ca) continue;
    const sanIps = (cert.subjectAltName ?? '').split(',').map((s) => s.trim())
      .filter((s) => s.startsWith('IP Address:'))
      .map((s) => s.slice('IP Address:'.length).trim());
    if (sanIps.length === 0) continue;
    if (!sanIps.every((ip) => allowed.has(ip))) continue;
    if (!sanIps.some((ip) => identifying.has(ip))) continue;
    out.push(cert);
  }
  return out;
}

/**
 * Does `sig` verify over `tuple` under any of these anchors?
 *
 * Digest choice follows the key type: ed25519/ed448 are pure (no pre-hash),
 * everything else (EC P-256 in the fleet today, RSA on a hand-rolled cert) uses
 * SHA-256. An expired anchor is refused: the CA bundle is append-only, so
 * without this an 825-day-old cert would authorize sealing keys forever.
 */
export function verifyAdvertSignature(tuple: Buffer, sig: Buffer, anchors: readonly X509Certificate[], now: Date = new Date()): boolean {
  let ok = false;
  for (const cert of anchors) {
    const notBefore = new Date(cert.validFrom);
    const notAfter = new Date(cert.validTo);
    if (Number.isFinite(notBefore.getTime()) && now < notBefore) continue;
    if (Number.isFinite(notAfter.getTime()) && now > notAfter) continue;
    const kind = cert.publicKey.asymmetricKeyType;
    const digest = kind === 'ed25519' || kind === 'ed448' ? null : 'sha256';
    try {
      if (cryptoVerify(digest, tuple, cert.publicKey, sig)) ok = true;
    } catch {
      // A malformed signature for this key type is just a non-match.
    }
  }
  return ok;
}

/**
 * Is `notBefore` (unix seconds) inside the accepted window around CP time?
 * Symmetric: a host whose clock is behind is as suspect as one ahead, and an
 * asymmetric window would let a captured advert be replayed for the whole
 * forward half.
 */
export function advertTimeAcceptable(notBeforeSec: number, now: number = Date.now()): boolean {
  if (!Number.isSafeInteger(notBeforeSec)) return false;
  return Math.abs(notBeforeSec * 1000 - now) <= ADVERT_SKEW_MS;
}

/**
 * STRICT increase. Equality is a replay, not an idempotent retry.
 *
 * The tuple a host signs is a pure function of (hostId, pub, seq, notBefore),
 * so re-posting the same seq means re-posting byte-identical, already-observed
 * bytes — which is exactly the thing seq exists to refuse. A host that needs to
 * re-advertise (agent restart, key rotation) increments and re-signs; that
 * costs it one signature and costs an attacker a private key he does not have.
 *
 * Also refuses a non-finite / unsafe seq: a float or a value past 2^53 would
 * compare unpredictably against the bigint column and could be made to "exceed"
 * a stored value it does not actually exceed.
 */
export function advertSeqAcceptable(seq: number, storedSeq: number): boolean {
  if (!Number.isSafeInteger(seq) || seq < 0) return false;
  if (!Number.isSafeInteger(storedSeq) || storedSeq < 0) return false;
  return seq > storedSeq;
}

/**
 * How far into the future a `seq` may sit before it is refused as absurd.
 *
 * The real host derives seq from `time.Now().UnixMilli()`, so a legitimate
 * value is within milliseconds of CP time; a year of slack costs nothing and
 * survives any clock a host might plausibly have.
 */
export const ADVERT_MAX_SEQ_AHEAD_MS = 365 * 24 * 60 * 60_000;

/**
 * Is `seq` a plausible counter value, as opposed to a ceiling grab?
 *
 * The strict-increase rule (advertSeqAcceptable) is what closes replay, and it
 * has an ugly corollary: the counter is a RATCHET with no upper stop. One
 * accepted advertisement at Number.MAX_SAFE_INTEGER — a rogue agent, a
 * misconfigured test harness, a fuzzer that found the endpoint — stores 2^53-1
 * in hosts.sealing_seq, and from that moment every legitimate advertisement the
 * host will ever produce (a millisecond timestamp, ~1.78e12) is refused 409
 * FOREVER. The host cannot rotate its sealing key, cannot re-advertise after an
 * agent restart, and the only exit is manual UPDATE on the hosts table.
 *
 * Note what this is NOT: it is not an authentication check and it does not
 * weaken one. The advertisement is still signed, and the strict `>` comparison
 * is untouched — this only refuses values that no honest host can produce, so
 * the space a captured advert can burn is bounded by real time instead of by
 * the integer range.
 */
export function advertSeqPlausible(seq: number, now: number = Date.now()): boolean {
  if (!Number.isSafeInteger(seq) || seq < 0) return false;
  return seq <= now + ADVERT_MAX_SEQ_AHEAD_MS;
}
