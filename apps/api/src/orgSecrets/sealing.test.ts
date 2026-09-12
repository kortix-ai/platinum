// Host sealing-identity tests (design v2 §2).
//
// Pure — no DB, no HTTP, no mock.module. Run per-file:
//   bun test src/orgSecrets/sealing.test.ts

import { describe, test, expect } from 'bun:test';
import { createPrivateKey, generateKeyPairSync, sign as cryptoSign, createPublicKey } from 'node:crypto';
import {
  ADVERT_MAX_SEQ_AHEAD_MS, ADVERT_SKEW_MS, SEALING_ADVERT_DOMAIN, SEALING_SOAK_MS, X25519_KEY_BYTES,
  advertSeqAcceptable, advertSeqPlausible, advertTimeAcceptable, anchorsForHost, decodeSealingPubkey,
  isSmallOrderX25519, pemBlocks, rawFromX25519PublicKey, sealingAdvertTuple,
  sealingKidFor, verifyAdvertSignature,
} from './sealing';
import { hostA_CERT, hostA_KEY, hostB_CERT, hostB_KEY, loopOnly_CERT, notCa_CERT } from './testCerts';

const HOST_A_IPS = ['10.0.0.1', '127.0.0.1'];
const HOST_A_IDENTIFYING = ['10.0.0.1'];
const BUNDLE = [hostA_CERT, hostB_CERT, loopOnly_CERT, notCa_CERT].join('\n');

function freshPub(): Buffer {
  const kp = generateKeyPairSync('x25519');
  return rawFromX25519PublicKey(createPublicKey(kp.privateKey));
}

function signAs(keyPem: string, tuple: Buffer): Buffer {
  return cryptoSign('sha256', tuple, createPrivateKey(keyPem));
}

describe('advertisement tuple', () => {
  const pub = freshPub();
  const base = { hostId: 'host_A', pub, seq: 3, notBefore: 1_785_000_000 };

  test('starts with the domain separator', () => {
    const t = sealingAdvertTuple(base);
    expect(t.subarray(4, 4 + SEALING_ADVERT_DOMAIN.length).toString()).toBe(SEALING_ADVERT_DOMAIN);
    expect(t.readUInt32BE(0)).toBe(SEALING_ADVERT_DOMAIN.length);
  });

  test('every field changes the bytes', () => {
    const t = sealingAdvertTuple(base);
    expect(sealingAdvertTuple({ ...base, hostId: 'host_B' }).equals(t)).toBe(false);
    expect(sealingAdvertTuple({ ...base, seq: 4 }).equals(t)).toBe(false);
    expect(sealingAdvertTuple({ ...base, notBefore: base.notBefore + 1 }).equals(t)).toBe(false);
    expect(sealingAdvertTuple({ ...base, pub: freshPub() }).equals(t)).toBe(false);
  });

  test('length prefixing means field boundaries cannot be shifted', () => {
    // A delimiter-joined tuple would make these two identical.
    const a = sealingAdvertTuple({ ...base, hostId: 'ab' });
    const b = sealingAdvertTuple({ ...base, hostId: 'a' });
    expect(a.equals(b)).toBe(false);
  });

  test('is deterministic', () => {
    expect(sealingAdvertTuple(base).equals(sealingAdvertTuple({ ...base }))).toBe(true);
  });
});

describe('pubkey validation', () => {
  test('accepts a well-formed key and derives a stable kid', () => {
    const pub = freshPub();
    const b64 = pub.toString('base64');
    expect(decodeSealingPubkey(b64).equals(pub)).toBe(true);
    expect(sealingKidFor(pub)).toMatch(/^[0-9a-f]{64}$/);
    expect(sealingKidFor(pub)).toBe(sealingKidFor(Buffer.from(pub)));
  });

  test('refuses anything that is not exactly 32 bytes', () => {
    expect(() => decodeSealingPubkey(Buffer.alloc(31).toString('base64'))).toThrow(/exactly 32 bytes/);
    expect(() => decodeSealingPubkey(Buffer.alloc(33).toString('base64'))).toThrow(/exactly 32 bytes/);
    expect(() => decodeSealingPubkey('')).toThrow(/base64 string/);
    expect(() => decodeSealingPubkey(null)).toThrow(/base64 string/);
    expect(() => decodeSealingPubkey(42)).toThrow(/base64 string/);
  });

  test('refuses non-canonical base64', () => {
    const pub = freshPub();
    const canonical = pub.toString('base64');
    // base64url of the same bytes decodes to the same 32 bytes but is not the
    // spelling we store, so the "did the pubkey change?" comparison that drives
    // the quarantine would be ambiguous.
    const urlish = canonical.replace(/\+/g, '-').replace(/\//g, '_');
    if (urlish !== canonical) {
      expect(() => decodeSealingPubkey(urlish)).toThrow(/canonical/);
    }
    // Unpadded is also non-canonical.
    expect(() => decodeSealingPubkey(canonical.replace(/=+$/, ''))).toThrow(/canonical/);
  });

  // The whole point: a small-order pub forces a predictable shared secret, so
  // the derived AES key and the commitment become public knowledge and the
  // bundle decrypts for anyone.
  const SMALL_ORDER = [
    '0000000000000000000000000000000000000000000000000000000000000000',
    '0100000000000000000000000000000000000000000000000000000000000000',
    'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
    '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7',
    'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
    '4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
    'd9ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'dbffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  ];
  for (const hex of SMALL_ORDER) {
    test(`refuses the small-order point ${hex.slice(0, 8)}…`, () => {
      const raw = Buffer.from(hex, 'hex');
      expect(raw.length).toBe(X25519_KEY_BYTES);
      expect(isSmallOrderX25519(raw)).toBe(true);
      expect(() => decodeSealingPubkey(raw.toString('base64'))).toThrow(/small-order/);
    });
  }

  test('a real key is not flagged small-order', () => {
    for (let i = 0; i < 20; i++) expect(isSmallOrderX25519(freshPub())).toBe(false);
  });

  test('isSmallOrderX25519 fails closed on the wrong length', () => {
    expect(isSmallOrderX25519(Buffer.alloc(31))).toBe(true);
    expect(isSmallOrderX25519(Buffer.alloc(0))).toBe(true);
  });
});

describe('anti-replay windows', () => {
  const now = 1_785_000_000_000;

  test('notBefore inside ±5 min is accepted', () => {
    expect(advertTimeAcceptable(now / 1000, now)).toBe(true);
    expect(advertTimeAcceptable((now - ADVERT_SKEW_MS + 1000) / 1000, now)).toBe(true);
    expect(advertTimeAcceptable((now + ADVERT_SKEW_MS - 1000) / 1000, now)).toBe(true);
  });

  test('notBefore outside the window is refused in BOTH directions', () => {
    expect(advertTimeAcceptable((now - ADVERT_SKEW_MS - 1000) / 1000, now)).toBe(false);
    expect(advertTimeAcceptable((now + ADVERT_SKEW_MS + 1000) / 1000, now)).toBe(false);
    // A captured advertisement is stale within minutes — this is the property.
    expect(advertTimeAcceptable(now / 1000, now + 6 * 60_000)).toBe(false);
  });

  test('notBefore must be a safe integer', () => {
    expect(advertTimeAcceptable(NaN, now)).toBe(false);
    expect(advertTimeAcceptable(Infinity, now)).toBe(false);
    expect(advertTimeAcceptable(now / 1000 + 0.5, now)).toBe(false);
  });

  test('seq must STRICTLY increase — a replayed seq is refused', () => {
    expect(advertSeqAcceptable(6, 5)).toBe(true);
    expect(advertSeqAcceptable(5, 5)).toBe(false);   // the replay
    expect(advertSeqAcceptable(4, 5)).toBe(false);   // the rollback
    expect(advertSeqAcceptable(1, 0)).toBe(true);    // first advertisement
    expect(advertSeqAcceptable(0, 0)).toBe(false);
  });

  test('seq must be a non-negative safe integer', () => {
    expect(advertSeqAcceptable(1.5, 1)).toBe(false);
    expect(advertSeqAcceptable(NaN, 1)).toBe(false);
    expect(advertSeqAcceptable(Infinity, 1)).toBe(false);
    expect(advertSeqAcceptable(-1, -2)).toBe(false);
    expect(advertSeqAcceptable(Number.MAX_SAFE_INTEGER + 2, 1)).toBe(false);
  });

  test('the soak is 900 seconds', () => {
    expect(SEALING_SOAK_MS).toBe(900_000);
  });

  // ── The ratchet has an upper stop ────────────────────────────────────────
  //
  // The strict-increase rule is what closes replay, and its corollary is that
  // sealing_seq only ever goes up. One accepted advertisement at
  // Number.MAX_SAFE_INTEGER therefore locks the host out of advertising
  // FOREVER: the real agent derives seq from time.Now().UnixMilli() (~1.78e12),
  // so every later advert 409s, the host can never rotate its sealing key or
  // re-advertise after a restart, and the only exit is DB surgery.
  describe('advertSeqPlausible', () => {
    const NOW = 1_785_000_000_000;   // a realistic UnixMilli

    test('MAX_SAFE_INTEGER — the value that bricks the host — is refused', () => {
      expect(advertSeqPlausible(Number.MAX_SAFE_INTEGER, NOW)).toBe(false);
      // ...and it is exactly what the old zod bound allowed through.
      expect(advertSeqAcceptable(Number.MAX_SAFE_INTEGER, 1_784_999_999_999)).toBe(true);
    });

    test('a real host clock passes, in both directions', () => {
      expect(advertSeqPlausible(NOW, NOW)).toBe(true);
      expect(advertSeqPlausible(NOW - 10 * 365 * 86_400_000, NOW)).toBe(true);  // an old but honest counter
      expect(advertSeqPlausible(0, NOW)).toBe(true);
      expect(advertSeqPlausible(1, NOW)).toBe(true);
    });

    test('the boundary is inclusive at exactly one year ahead', () => {
      expect(ADVERT_MAX_SEQ_AHEAD_MS).toBe(365 * 24 * 60 * 60_000);
      expect(advertSeqPlausible(NOW + ADVERT_MAX_SEQ_AHEAD_MS, NOW)).toBe(true);
      expect(advertSeqPlausible(NOW + ADVERT_MAX_SEQ_AHEAD_MS + 1, NOW)).toBe(false);
    });

    test('non-integers and negatives are refused, same as the ordering check', () => {
      expect(advertSeqPlausible(1.5, NOW)).toBe(false);
      expect(advertSeqPlausible(NaN, NOW)).toBe(false);
      expect(advertSeqPlausible(Infinity, NOW)).toBe(false);
      expect(advertSeqPlausible(-1, NOW)).toBe(false);
    });

    test('the STRICT-increase replay property is untouched by the ceiling', () => {
      // The ceiling refuses absurd values; it must not soften the ordering rule
      // that is doing the actual anti-replay work.
      expect(advertSeqAcceptable(6, 5)).toBe(true);
      expect(advertSeqAcceptable(5, 5)).toBe(false);
      expect(advertSeqAcceptable(4, 5)).toBe(false);
      // A plausible seq that does not increase is still refused, and an
      // increasing seq that is implausible is still refused. Both gates apply.
      expect(advertSeqPlausible(5, NOW) && advertSeqAcceptable(5, 5)).toBe(false);
      expect(advertSeqPlausible(Number.MAX_SAFE_INTEGER, NOW) && advertSeqAcceptable(Number.MAX_SAFE_INTEGER, 5)).toBe(false);
    });
  });
});

describe('anchor selection', () => {
  test('splits a multi-cert bundle', () => {
    expect(pemBlocks(BUNDLE).length).toBe(4);
    expect(pemBlocks('nothing here').length).toBe(0);
  });

  test('selects only the anchor that identifies this host', () => {
    const anchors = anchorsForHost(BUNDLE, HOST_A_IPS, HOST_A_IDENTIFYING);
    expect(anchors.length).toBe(1);
    expect(anchors[0].subject).toContain('hostA');
  });

  test("refuses another host's anchor — one compromised box is not fleet-wide", () => {
    const anchors = anchorsForHost(hostB_CERT, HOST_A_IPS, HOST_A_IDENTIFYING);
    expect(anchors.length).toBe(0);
  });

  test('refuses a loopback-only anchor, which would otherwise match EVERY host', () => {
    // 127.0.0.1 is in every host's allowed set, so "all SANs allowed" alone is
    // satisfied by this cert for the whole fleet. The identifying-IP condition
    // is what closes it.
    const anchors = anchorsForHost(loopOnly_CERT, HOST_A_IPS, HOST_A_IDENTIFYING);
    expect(anchors.length).toBe(0);
  });

  test('refuses a CA:FALSE cert', () => {
    const anchors = anchorsForHost(notCa_CERT, HOST_A_IPS, HOST_A_IDENTIFYING);
    expect(anchors.length).toBe(0);
  });

  test('refuses a host with no registered non-loopback IP', () => {
    expect(anchorsForHost(BUNDLE, ['127.0.0.1'], []).length).toBe(0);
  });

  test('garbage in the bundle is skipped, not fatal', () => {
    const dirty = '-----BEGIN CERTIFICATE-----\nnot base64 at all\n-----END CERTIFICATE-----\n' + hostA_CERT;
    expect(anchorsForHost(dirty, HOST_A_IPS, HOST_A_IDENTIFYING).length).toBe(1);
  });
});

describe('signature verification', () => {
  const pub = freshPub();
  const advert = { hostId: 'host_A', pub, seq: 7, notBefore: Math.floor(Date.now() / 1000) };
  const tuple = sealingAdvertTuple(advert);
  const anchors = anchorsForHost(BUNDLE, HOST_A_IPS, HOST_A_IDENTIFYING);

  test('verifies a signature made with the host vsock TLS key', () => {
    expect(verifyAdvertSignature(tuple, signAs(hostA_KEY, tuple), anchors)).toBe(true);
  });

  test("refuses a signature made with ANOTHER host's key", () => {
    expect(verifyAdvertSignature(tuple, signAs(hostB_KEY, tuple), anchors)).toBe(false);
  });

  test('a signature over a different seq does not verify — replay needs the private key', () => {
    const sig = signAs(hostA_KEY, sealingAdvertTuple({ ...advert, seq: 8 }));
    expect(verifyAdvertSignature(tuple, sig, anchors)).toBe(false);
  });

  test('a signature over a different notBefore does not verify', () => {
    const sig = signAs(hostA_KEY, sealingAdvertTuple({ ...advert, notBefore: advert.notBefore + 1 }));
    expect(verifyAdvertSignature(tuple, sig, anchors)).toBe(false);
  });

  test('a signature over a different pub does not verify', () => {
    const sig = signAs(hostA_KEY, sealingAdvertTuple({ ...advert, pub: freshPub() }));
    expect(verifyAdvertSignature(tuple, sig, anchors)).toBe(false);
  });

  test('a signature over a different hostId does not verify — no cross-host replay', () => {
    const sig = signAs(hostA_KEY, sealingAdvertTuple({ ...advert, hostId: 'host_B' }));
    expect(verifyAdvertSignature(tuple, sig, anchors)).toBe(false);
  });

  test('garbage bytes are a non-match, not a crash', () => {
    expect(verifyAdvertSignature(tuple, Buffer.from('nope'), anchors)).toBe(false);
    expect(verifyAdvertSignature(tuple, Buffer.alloc(0), anchors)).toBe(false);
  });

  test('an empty anchor set verifies nothing (fail closed)', () => {
    expect(verifyAdvertSignature(tuple, signAs(hostA_KEY, tuple), [])).toBe(false);
  });

  test('an EXPIRED anchor verifies nothing — the CA bundle is append-only', () => {
    const tenYears = new Date(Date.now() + 10 * 365 * 24 * 3600_000);
    expect(verifyAdvertSignature(tuple, signAs(hostA_KEY, tuple), anchors, tenYears)).toBe(false);
  });

  test('a not-yet-valid anchor verifies nothing', () => {
    const longAgo = new Date(Date.now() - 10 * 365 * 24 * 3600_000);
    expect(verifyAdvertSignature(tuple, signAs(hostA_KEY, tuple), anchors, longAgo)).toBe(false);
  });
});
