// Org Secrets — the placeholder token (design v1 §4, kept unchanged by v2).
//
//   pt_secret_ + 26 Crockford-base32 chars  =  exactly 36 bytes, 130 bits
//
// The placeholder is the ONLY secret-adjacent token that ever leaves the
// control plane's trust boundary. It is opaque: it discloses nothing about the
// value, its length, or its destination, so it is safe in a request transform,
// in `sandboxes.metadata`, in GET /network output, and in logs.
//
// It is, however, a BEARER CAPABILITY for its sandbox — anything that can put
// bytes on that sandbox's egress can spend the credential it stands for. That
// is why the substitution table is keyed (sandboxID, placeholder) and never
// placeholder alone, and why v2 dropped `deliver: "env"` entirely: under
// transform-only the placeholder never enters guest env, so it never lands in
// /etc/pt-env, a snapshot, a CAS chunk, or a clone.
//
// Design notes:
//   * FIXED LENGTH makes it self-delimiting. The substitution pass needs no
//     word-boundary rule and no lookahead: a match is 36 bytes or it is not a
//     match. Matching is byte-exact and CASE-SENSITIVE with no normalization —
//     Crockford's decode aliases (I/L→1, O→0, lowercase) are deliberately NOT
//     honoured, because "two spellings of one placeholder" is exactly the kind
//     of ambiguity that turns into a substitution bug.
//   * 130 bits >> 128, from crypto.getRandomValues. Guessing one is not a
//     threat model; a globally UNIQUE index is (a collision would cross-wire
//     two orgs' credentials), and 130 bits makes the birthday bound irrelevant.
//   * Uniform over the alphabet. This mints 26 independent chars rather than
//     base32-encoding 16 random bytes: 128 bits over 26 chars leaves the last
//     char carrying only 3 bits, so it would take just 8 of the 32 possible
//     values — a pointless statistical fingerprint on every placeholder we ever
//     issue. `byte & 31` is exactly uniform because 32 divides 256.

// Crockford base32: no I, L, O, U.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const PLACEHOLDER_PREFIX = 'pt_secret_';
/** Number of random base32 chars after the prefix. */
export const PLACEHOLDER_BODY_CHARS = 26;
/** Total length in bytes (the token is pure ASCII, so chars === bytes). */
export const PLACEHOLDER_BYTES = PLACEHOLDER_PREFIX.length + PLACEHOLDER_BODY_CHARS; // 36
/** Bits of entropy in the body. */
export const PLACEHOLDER_ENTROPY_BITS = PLACEHOLDER_BODY_CHARS * 5;                  // 130

// [0-9 A-H J K M N P-T V-Z] — the Crockford alphabet with I, L, O, U removed.
const BODY_CLASS = '[0-9A-HJKMNP-TV-Z]';
/** Anchored: the whole string is a placeholder and nothing else. */
export const PLACEHOLDER_RE = new RegExp(`^${PLACEHOLDER_PREFIX}${BODY_CLASS}{${PLACEHOLDER_BODY_CHARS}}$`);
// Unanchored twin for containment scans. Kept non-global: a `g` regex carries
// mutable lastIndex, and a shared module-level `g` regex used with .test() is a
// classic every-other-call-returns-false bug.
const PLACEHOLDER_SCAN_RE = new RegExp(`${PLACEHOLDER_PREFIX}${BODY_CLASS}{${PLACEHOLDER_BODY_CHARS}}`);

/** Mint a fresh placeholder. CSPRNG only. */
export function mint(): string {
  const buf = new Uint8Array(PLACEHOLDER_BODY_CHARS);
  crypto.getRandomValues(buf);
  let out = PLACEHOLDER_PREFIX;
  // 32 divides 256, so `& 31` is a uniform draw with no rejection sampling.
  for (const b of buf) out += ALPHABET[b & 31];
  return out;
}

/** True iff `s` is EXACTLY one placeholder. Case-sensitive, no normalization. */
export function isPlaceholder(s: unknown): boolean {
  return typeof s === 'string' && s.length === PLACEHOLDER_BYTES && PLACEHOLDER_RE.test(s);
}

/**
 * True iff `s` contains a placeholder-shaped token anywhere. Used as a
 * store-time refusal (see sealSecret) so a secret value can never itself be a
 * placeholder, or embed one. Pure function of the input — it consults no table,
 * so it is not an existence oracle for a live placeholder.
 */
export function containsPlaceholder(s: unknown): boolean {
  return typeof s === 'string' && PLACEHOLDER_SCAN_RE.test(s);
}
