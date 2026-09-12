// Sealed-bundle tests (design v2 §2).
//
// Pure crypto — no DB, no HTTP, no mock.module. Run per-file:
//   bun test src/orgSecrets/seal.test.ts

import { describe, test, expect } from 'bun:test';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import {
  SEAL_ALG, SEAL_VERSION, SealError, UNCHANGED_AUTH_PLAINTEXT,
  openBundle, openUnchangedAuth, sealAad, sealBundle, sealLeaseItems, sealUnchangedAuth,
  type SealCtx, type SealedBundle,
} from './seal';
import { rawFromX25519PublicKey } from './sealing';
import type { PlannedItem } from './lease';

function hostKeypair(): { pub: Buffer; priv: Buffer } {
  const kp = generateKeyPairSync('x25519');
  const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  return {
    pub: rawFromX25519PublicKey(createPublicKey(kp.privateKey)),
    priv: Buffer.from(der.subarray(der.length - 32)),
  };
}

const CTX: SealCtx = {
  hostId: 'host_A',
  sandboxId: 'sbx_1',
  epoch: 7,
  notAfter: '2026-07-29T12:00:00.000Z',
  ttlSeconds: 300,
};

describe('sealed bundle round trip', () => {
  test('seals and opens under the host key', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('super-secret-value', CTX, pub);
    expect(b.v).toBe(SEAL_VERSION);
    expect(b.alg).toBe(SEAL_ALG);
    expect(Buffer.from(b.epk, 'base64').length).toBe(32);
    expect(Buffer.from(b.n, 'base64').length).toBe(12);
    expect(Buffer.from(b.commit, 'base64').length).toBe(32);
    expect(openBundle(b, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv)).toBe('super-secret-value');
  });

  test('the plaintext never appears in the serialized bundle', () => {
    const { pub } = hostKeypair();
    const b = sealBundle('canary-value-xyzzy', CTX, pub);
    expect(JSON.stringify(b)).not.toContain('canary-value-xyzzy');
  });

  test('a different host key cannot open it', () => {
    const { pub } = hostKeypair();
    const other = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    // Wrong recipient fails at the key COMMITMENT, before any ciphertext is
    // touched — that is the CMT-1 property, not just a tag failure.
    expect(() => openBundle(b, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, other.priv))
      .toThrow(/key commitment/);
  });

  test('a tampered commitment is refused', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    const bad = { ...b, commit: Buffer.alloc(32, 9).toString('base64') };
    expect(() => openBundle(bad, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv))
      .toThrow(/key commitment/);
  });

  test('a tampered ciphertext fails the GCM tag', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('value', CTX, pub);
    const raw = Buffer.from(b.c, 'base64');
    raw[0] ^= 0xff;
    const bad = { ...b, c: raw.toString('base64') };
    expect(() => openBundle(bad, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv))
      .toThrow(/failed authentication/);
  });
});

describe('AAD binds every routing/expiry fact', () => {
  // Each mutation is applied to the OPENER's view of one bound field. Failing
  // any one of these means that field could be edited in flight.
  const mutations: Array<{ name: string; mutate: (b: SealedBundle) => { bundle: SealedBundle; hostId: string; sandboxId: string } }> = [
    {
      name: 'hostId', mutate: (b) => ({ bundle: b, hostId: 'host_B', sandboxId: CTX.sandboxId }),
    },
    {
      name: 'sandboxId', mutate: (b) => ({ bundle: b, hostId: CTX.hostId, sandboxId: 'sbx_2' }),
    },
    {
      name: 'epoch', mutate: (b) => ({ bundle: { ...b, epoch: b.epoch + 1 }, hostId: CTX.hostId, sandboxId: CTX.sandboxId }),
    },
    {
      name: 'notAfter', mutate: (b) => ({ bundle: { ...b, notAfter: '2099-01-01T00:00:00.000Z' }, hostId: CTX.hostId, sandboxId: CTX.sandboxId }),
    },
    {
      name: 'ttlSeconds', mutate: (b) => ({ bundle: { ...b, ttlSeconds: b.ttlSeconds + 1 }, hostId: CTX.hostId, sandboxId: CTX.sandboxId }),
    },
  ];

  for (const m of mutations) {
    test(`mutating ${m.name} fails the open`, () => {
      const { pub, priv } = hostKeypair();
      const b = sealBundle('v', CTX, pub);
      const { bundle, hostId, sandboxId } = m.mutate(b);
      expect(() => openBundle(bundle, { hostId, sandboxId }, priv)).toThrow(SealError);
    });
  }

  test('alg is bound: a swapped alg is refused outright', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    const bad = { ...b, alg: 'AES-256-GCM' } as unknown as SealedBundle;
    expect(() => openBundle(bad, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv))
      .toThrow(/unsupported sealed-bundle alg/);
  });

  test('version selects the scheme; there is no fallback branch', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    const bad = { ...b, v: 2 } as unknown as SealedBundle;
    expect(() => openBundle(bad, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv))
      .toThrow(/unsupported sealed-bundle version/);
  });

  test('kid_h is NOT bound — editing it does not brick a legitimate open', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    const edited = { ...b, kid_h: 'f'.repeat(64) };
    expect(openBundle(edited, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv)).toBe('v');
  });

  test('two contexts that differ in one field produce different AAD', () => {
    expect(sealAad(CTX).equals(sealAad({ ...CTX, epoch: CTX.epoch + 1 }))).toBe(false);
    expect(sealAad(CTX).equals(sealAad({ ...CTX, ttlSeconds: 301 }))).toBe(false);
    expect(sealAad(CTX).equals(sealAad({ ...CTX, hostId: 'host_B' }))).toBe(false);
  });

  test('AAD is length-prefixed, so field boundaries cannot be shifted', () => {
    // 'ab' + 'c' vs 'a' + 'bc' must not collide. A delimiter-joined AAD would.
    const a = sealAad({ ...CTX, hostId: 'ab', sandboxId: 'c' });
    const b = sealAad({ ...CTX, hostId: 'a', sandboxId: 'bc' });
    expect(a.equals(b)).toBe(false);
  });
});

describe('fresh ephemeral per BUNDLE', () => {
  test('a multi-sandbox response uses a DISTINCT epk for every bundle', () => {
    const { pub } = hostKeypair();
    const items: PlannedItem[] = Array.from({ length: 8 }, (_, i) => ({
      sandboxId: `sbx_${i}`,
      status: 'ok' as const,
      epoch: i,
      payload: { sandboxId: `sbx_${i}`, epoch: i, bindings: [] },
    }));
    const out = sealLeaseItems(items, { hostId: 'host_A', notAfter: CTX.notAfter, ttlSeconds: 300 }, pub);
    const epks = out.map((o) => (o as { bundle: SealedBundle }).bundle.epk);
    expect(new Set(epks).size).toBe(items.length);
    // And the nonces, for the same reason.
    const nonces = out.map((o) => (o as { bundle: SealedBundle }).bundle.n);
    expect(new Set(nonces).size).toBe(items.length);
  });

  test('two seals of identical input under the same key differ', () => {
    const { pub } = hostKeypair();
    const a = sealBundle('same', CTX, pub);
    const b = sealBundle('same', CTX, pub);
    expect(a.epk).not.toBe(b.epk);
    expect(a.c).not.toBe(b.c);
    expect(a.commit).not.toBe(b.commit);
  });

  test('a denied item passes through untouched — no window on something being zeroized', () => {
    const { pub } = hostKeypair();
    const denied: PlannedItem = { sandboxId: 'sbx_denied', status: 'denied', reason: 'not-entitled' };
    const out = sealLeaseItems([denied], { hostId: 'host_A', notAfter: CTX.notAfter, ttlSeconds: 300 }, pub);
    expect(out).toEqual([denied] as never);
  });
});

// ── The re-arm window ──────────────────────────────────────────────────────
//
// An `unchanged` item is the host being told "the binding set you hold is still
// current". Without an expiry on the wire it has nothing to re-arm against and
// the lease it holds simply runs out, which is a credential silently going away
// on a sandbox nothing changed about. The window is therefore carried at BOTH
// levels — response-wide (the route) and per item (here) — so a host reading
// either level alone still arms something.
describe('the re-arm window', () => {
  const WINDOW = { notAfter: CTX.notAfter, ttlSeconds: 300 };

  test('an unchanged item carries the batch window', () => {
    const { pub } = hostKeypair();
    const out = sealLeaseItems(
      [{ sandboxId: 'sbx_same', status: 'unchanged', epoch: 3 }],
      { hostId: 'host_A', ...WINDOW }, pub,
    );
    const { auth, ...rest } = out[0] as { auth: SealedBundle } & Record<string, unknown>;
    expect(rest).toEqual({
      sandboxId: 'sbx_same', status: 'unchanged', epoch: 3,
      notAfter: WINDOW.notAfter, ttlSeconds: 300,
    } as never);
    // ...plus the authenticator, which the section below is about.
    expect(auth.v).toBe(SEAL_VERSION);
  });

  test('an item-level override WINS over the batch window, on unchanged', () => {
    const { pub } = hostKeypair();
    const short = { notAfter: '2026-07-29T11:00:30.000Z', ttlSeconds: 30 };
    const out = sealLeaseItems(
      [
        { sandboxId: 'sbx_short', status: 'unchanged', epoch: 1 },
        { sandboxId: 'sbx_default', status: 'unchanged', epoch: 2 },
      ],
      {
        hostId: 'host_A', ...WINDOW,
        windowFor: (it) => (it.sandboxId === 'sbx_short' ? short : undefined),
      },
      pub,
    );
    expect(out[0]).toMatchObject({ notAfter: short.notAfter, ttlSeconds: 30 });
    // The override is per ITEM: the sibling keeps the batch default. This is
    // the property that makes shortening one sandbox's window not an outage
    // for the other 63 in the batch.
    expect(out[1]).toMatchObject({ notAfter: WINDOW.notAfter, ttlSeconds: 300 });
  });

  test('an item-level override on an `ok` item lands INSIDE the AAD', () => {
    const { pub, priv } = hostKeypair();
    const short = { notAfter: '2026-07-29T11:00:30.000Z', ttlSeconds: 30 };
    const item: PlannedItem = {
      sandboxId: 'sbx_1', status: 'ok', epoch: 7,
      payload: { sandboxId: 'sbx_1', epoch: 7, bindings: [] },
    };
    const out = sealLeaseItems([item], { hostId: 'host_A', ...WINDOW, windowFor: () => short }, pub);
    const bundle = (out[0] as { bundle: SealedBundle }).bundle;
    expect(bundle.notAfter).toBe(short.notAfter);
    expect(bundle.ttlSeconds).toBe(30);
    // Authenticated, not decorative: the opener derives its key and AAD from
    // the header's own window, so editing either field in flight breaks the
    // commitment/tag rather than lengthening the window.
    expect(openBundle(bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, priv)).toContain('"epoch":7');
    expect(() => openBundle({ ...bundle, ttlSeconds: 3600 }, { hostId: 'host_A', sandboxId: 'sbx_1' }, priv))
      .toThrow(/key commitment|authentication/);
  });

  test('with no override every item shares the batch window', () => {
    const { pub } = hostKeypair();
    const out = sealLeaseItems(
      [
        { sandboxId: 'sbx_1', status: 'ok', epoch: 1, payload: { sandboxId: 'sbx_1', epoch: 1, bindings: [] } },
        { sandboxId: 'sbx_2', status: 'unchanged', epoch: 2 },
      ],
      { hostId: 'host_A', ...WINDOW }, pub,
    );
    expect((out[0] as { bundle: SealedBundle }).bundle.notAfter).toBe(WINDOW.notAfter);
    expect((out[0] as { bundle: SealedBundle }).bundle.ttlSeconds).toBe(300);
    expect(out[1]).toMatchObject({ notAfter: WINDOW.notAfter, ttlSeconds: 300 });
  });
});

// ── The recipient key is validated, not assumed ────────────────────────────
//
// sealBundle used to document that it does NOT re-check hostPub, on the
// grounds that hosts.sealing_pubkey is only ever written by the validating
// advertisement path. The threat model this whole feature is built for is an
// attacker with WRITE access to Postgres, for whom "only written by" is not a
// property of the value he is about to overwrite.
describe('sealBundle validates its recipient key', () => {
  // All twelve entries of the known-bad list, including the +p / +2p
  // re-encodings — a list that omits those is bypassed by re-spelling the same
  // point. Each of these forces the X25519 shared secret to a value anyone can
  // predict, so the HKDF output (key AND commitment) is public and the bundle
  // decrypts for the whole world while looking perfectly well-formed.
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
    test(`refuses the small-order recipient ${hex.slice(0, 8)}…`, () => {
      expect(() => sealBundle('v', CTX, Buffer.from(hex, 'hex'))).toThrow(/small-order/);
    });
  }

  test('the refusal reaches the real response path, not just the primitive', () => {
    // sealLeaseItems is what the lease route calls. A recipient the CP should
    // never have accepted must fail the whole response rather than producing a
    // bundle every observer can open.
    const item: PlannedItem = {
      sandboxId: 'sbx_1', status: 'ok', epoch: 1,
      payload: { sandboxId: 'sbx_1', epoch: 1, bindings: [] },
    };
    expect(() => sealLeaseItems(item ? [item] : [], { hostId: 'host_A', notAfter: CTX.notAfter, ttlSeconds: 300 }, Buffer.alloc(32)))
      .toThrow(/small-order/);
  });

  test('a legitimate key is unaffected', () => {
    const { pub, priv } = hostKeypair();
    expect(openBundle(sealBundle('v', CTX, pub), { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv)).toBe('v');
  });
});

// ── The `unchanged` verdict is authenticated ───────────────────────────────
//
// `ok` is authenticated by its bundle and `denied` fails safe. `unchanged` was
// plain JSON that the host re-arms a held lease from, which made it the one
// verdict a party who can rewrite the CP→host response (a TLS-terminating proxy
// in front of the CP) could forge: turn an `ok` that would have stripped a
// revoked credential into `unchanged` and the host holds that credential
// indefinitely, 15 seconds at a time.
describe('the unchanged authenticator', () => {
  const W = { notAfter: CTX.notAfter, ttlSeconds: 300 };
  const expectFor = (b: SealedBundle, over: Partial<SealCtx> = {}) => ({
    hostId: 'host_A', sandboxId: 'sbx_same', epoch: 3,
    notAfter: b.notAfter, ttlSeconds: b.ttlSeconds, ...over,
  });

  function unchangedItem(pub: Buffer) {
    const out = sealLeaseItems(
      [{ sandboxId: 'sbx_same', status: 'unchanged', epoch: 3 }],
      { hostId: 'host_A', ...W }, pub,
    );
    return out[0] as { sandboxId: string; epoch: number; notAfter: string; ttlSeconds: number; auth: SealedBundle };
  }

  test('every unchanged item on the real response path carries one, and it verifies', () => {
    const { pub, priv } = hostKeypair();
    const it = unchangedItem(pub);
    expect(it.auth).toBeTruthy();
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth), priv)).not.toThrow();
  });

  test('a FORGED unchanged item cannot be authenticated — the whole point', () => {
    // The attack, verbatim: the response is rewritten into an `unchanged` that
    // re-arms whatever the host already holds, for a fresh window. With no
    // authenticator this is indistinguishable from a real verdict.
    const { priv } = hostKeypair();
    const forged = {
      sandboxId: 'sbx_same', status: 'unchanged', epoch: 3,
      notAfter: W.notAfter, ttlSeconds: 300,
    } as { auth?: SealedBundle } & Record<string, unknown>;
    expect(() => openUnchangedAuth(forged.auth as SealedBundle, expectFor({ notAfter: W.notAfter, ttlSeconds: 300 } as SealedBundle), priv))
      .toThrow(/missing/);
  });

  test('an authenticator minted for ANOTHER sandbox does not transfer', () => {
    const { pub, priv } = hostKeypair();
    const it = unchangedItem(pub);
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth, { sandboxId: 'sbx_other' } as never), priv))
      .toThrow(SealError);
  });

  test('an authenticator minted for ANOTHER host does not transfer', () => {
    const { pub, priv } = hostKeypair();
    const it = unchangedItem(pub);
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth, { hostId: 'host_B' } as never), priv))
      .toThrow(SealError);
  });

  test('only the real host can verify it — an interceptor cannot', () => {
    // Recipient binding is what makes this work at all: the CP holds only the
    // host's PUBLIC half, so a party that fully controls the response still
    // cannot mint an authenticator the host will accept, and cannot verify
    // (hence cannot usefully re-target) one it observes.
    const { pub } = hostKeypair();
    const attacker = hostKeypair();
    const it = unchangedItem(pub);
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth), attacker.priv)).toThrow(/key commitment/);
  });

  test('lengthening the window is refused at BOTH layers', () => {
    const { pub, priv } = hostKeypair();
    const it = unchangedItem(pub);
    // 1. Edit the item but not the authenticator: the header/item comparison
    //    catches it without any crypto.
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth, { ttlSeconds: 3600 } as never), priv))
      .toThrow(/does not cover the item/);
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth, { notAfter: '2099-01-01T00:00:00.000Z' } as never), priv))
      .toThrow(/does not cover the item/);
    // 2. Edit both, so the two agree: now the AAD fails, because the window is
    //    inside it.
    const both = { ...it.auth, ttlSeconds: 3600 };
    expect(() => openUnchangedAuth(both, expectFor(both), priv)).toThrow(/key commitment|authentication/);
  });

  test('rolling the epoch back is refused at both layers too', () => {
    const { pub, priv } = hostKeypair();
    const it = unchangedItem(pub);
    expect(() => openUnchangedAuth(it.auth, expectFor(it.auth, { epoch: 2 } as never), priv))
      .toThrow(/does not cover the item/);
    const rolled = { ...it.auth, epoch: 2 };
    expect(() => openUnchangedAuth(rolled, expectFor(rolled, { epoch: 2 } as never), priv))
      .toThrow(/key commitment|authentication/);
  });

  test('a credential bundle cannot be re-labelled as an unchanged authenticator', () => {
    // The plaintext check is the domain separator between the two uses of the
    // same envelope. An `ok` bundle for the same (host, sandbox, window) opens
    // fine — and is still refused, because its plaintext is a lease payload.
    const { pub, priv } = hostKeypair();
    const payloadBundle = sealBundle(JSON.stringify({ sandboxId: 'sbx_same', epoch: 3, bindings: [] }), {
      hostId: 'host_A', sandboxId: 'sbx_same', epoch: 3, ...W,
    }, pub);
    expect(() => openUnchangedAuth(payloadBundle, expectFor(payloadBundle), priv))
      .toThrow(/wrong plaintext/);
  });

  test('the authenticator carries no credential and a fresh ephemeral each time', () => {
    const { pub } = hostKeypair();
    const a = sealUnchangedAuth({ hostId: 'host_A', sandboxId: 'sbx_1', epoch: 1, ...W }, pub);
    const b = sealUnchangedAuth({ hostId: 'host_A', sandboxId: 'sbx_1', epoch: 1, ...W }, pub);
    expect(a.epk).not.toBe(b.epk);
    expect(a.n).not.toBe(b.n);
    // Constant plaintext, so there is nothing tenant-specific in it at all.
    expect(UNCHANGED_AUTH_PLAINTEXT).toBe('pt.secret.lease.unchanged.v1');
    expect(JSON.stringify(a)).not.toContain('pt.secret.lease.unchanged');
  });

  test('a denied item still carries no authenticator — it fails safe by construction', () => {
    const { pub } = hostKeypair();
    const denied: PlannedItem = { sandboxId: 'sbx_d', status: 'denied', reason: 'not-entitled' };
    const out = sealLeaseItems([denied], { hostId: 'host_A', ...W }, pub);
    expect(out[0]).toEqual(denied as never);
  });
});

describe('input validation', () => {
  test('refuses a non-32-byte host key', () => {
    expect(() => sealBundle('v', CTX, Buffer.alloc(16))).toThrow(/32 bytes/);
  });
  test('refuses an empty plaintext', () => {
    const { pub } = hostKeypair();
    expect(() => sealBundle('', CTX, pub)).toThrow(/non-empty/);
  });
  test('refuses a zero or negative ttl', () => {
    const { pub } = hostKeypair();
    expect(() => sealBundle('v', { ...CTX, ttlSeconds: 0 }, pub)).toThrow(/ttlSeconds/);
    expect(() => sealBundle('v', { ...CTX, ttlSeconds: -1 }, pub)).toThrow(/ttlSeconds/);
  });
  test('refuses a negative epoch', () => {
    const { pub } = hostKeypair();
    expect(() => sealBundle('v', { ...CTX, epoch: -1 }, pub)).toThrow(/epoch/);
  });
  test('refuses a malformed epk on open', () => {
    const { pub, priv } = hostKeypair();
    const b = sealBundle('v', CTX, pub);
    const bad = { ...b, epk: Buffer.alloc(31).toString('base64') };
    expect(() => openBundle(bad, { hostId: CTX.hostId, sandboxId: CTX.sandboxId }, priv)).toThrow(/epk must be 32 bytes/);
  });
});
