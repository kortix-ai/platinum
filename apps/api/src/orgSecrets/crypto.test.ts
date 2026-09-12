// Unit tests for the org-secret envelope (v2). Pure module, no DB.
//
// This is security code, so the tests are adversarial rather than illustrative:
// every AAD field gets its own "mutate exactly this one and the tag must fail"
// case, including the two fields (domain separator, alg) that no public API can
// reach — those are exercised through a locally rebuilt AAD that is first
// PROVEN byte-identical to the production one.

import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { createDecipheriv } from 'node:crypto';
import {
  sealSecret, openSecret, rewrapSecret, secretAad, secretEquals,
  parseKeyring, loadKeyring, assertKeyringValid, keyringConfigured, keyringAbsent, resetKeyringCache,
  canonicalAllow, canonicalHeaders,
  SECRET_AAD_DOMAIN, SECRET_ALG, MAX_SECRET_BYTES,
  type SecretCtx, type SecretEnvelopeV2,
} from './crypto';
import { mint } from './placeholder';

const K1 = '11'.repeat(32);
const K2 = '22'.repeat(32);
const K3 = '33'.repeat(32);

const SAVED = { ...process.env };
function clearSecretEnv() {
  for (const k of Object.keys(process.env)) {
    if (k === 'PT_SECRETS_ACTIVE_KID' || k.startsWith('PT_SECRETS_KEY_')) delete process.env[k];
  }
}
function useKeyring(active: string, keys: Record<string, string>) {
  clearSecretEnv();
  process.env.PT_SECRETS_ACTIVE_KID = active;
  for (const [kid, hex] of Object.entries(keys)) process.env[`PT_SECRETS_KEY_${kid}`] = hex;
  resetKeyringCache();
}

beforeEach(() => { useKeyring('K1', { K1, K2 }); });
afterAll(() => {
  clearSecretEnv();
  for (const [k, v] of Object.entries(SAVED)) if (v !== undefined) process.env[k] = v;
  resetKeyringCache();
});

const CTX: SecretCtx = {
  purpose: 'org_secret.value',
  orgId: 'org_AAAA',
  secretId: 'sec_BBBB',
  gen: 3,
  allow: ['api.stripe.com', 'api.openai.com'],
  headers: ['authorization'],
  onEcho: 'block',
};
const VALUE = 'sk-live-do-not-log-me';

// ---------------------------------------------------------------------------
// A local mirror of the production AAD layout, so we can mutate fields the
// public ctx cannot reach. Proven equal to secretAad() below before use.
// ---------------------------------------------------------------------------
function lp(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.allocUnsafe(4); len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}
function canonList(items: readonly string[], norm: (s: string) => string): Buffer {
  const bufs = Array.from(new Set(items.map(norm))).map(s => Buffer.from(s, 'utf8')).sort(Buffer.compare);
  const count = Buffer.allocUnsafe(4); count.writeUInt32BE(bufs.length, 0);
  const parts: Buffer[] = [count];
  for (const b of bufs) { const l = Buffer.allocUnsafe(4); l.writeUInt32BE(b.length, 0); parts.push(l, b); }
  return Buffer.concat(parts);
}
const normHost = (s: string) => { const x = s.trim().toLowerCase(); return x.endsWith('.') ? x.slice(0, -1) : x; };
const normHdr = (s: string) => s.trim().toLowerCase();

type AadFields = {
  domain: string; alg: string; kid: string; purpose: string; orgId: string;
  secretId: string; gen: string; allow: string[]; headers: string[]; onEcho: string;
};
function fieldsFor(kid: string, ctx: SecretCtx): AadFields {
  return {
    domain: SECRET_AAD_DOMAIN, alg: SECRET_ALG, kid, purpose: ctx.purpose,
    orgId: ctx.orgId, secretId: ctx.secretId, gen: String(ctx.gen),
    allow: [...ctx.allow], headers: [...ctx.headers], onEcho: ctx.onEcho,
  };
}
function buildAad(f: AadFields): Buffer {
  return Buffer.concat([
    lp(f.domain), lp(f.alg), lp(f.kid), lp(f.purpose), lp(f.orgId), lp(f.secretId), lp(f.gen),
    lp(canonList(f.allow, normHost).toString('base64')),
    lp(canonList(f.headers, normHdr).toString('base64')),
    lp(f.onEcho),
  ]);
}
/** Raw AES-256-GCM open with a caller-supplied AAD. Bypasses openSecret entirely. */
function rawOpen(env: SecretEnvelopeV2, aad: Buffer, keyHex: string): string {
  const nonce = Buffer.from(env.n, 'base64');
  const buf = Buffer.from(env.c, 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), nonce);
  d.setAAD(aad);
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------

describe('round trip', () => {
  test('seal → open returns the plaintext', () => {
    const env = sealSecret(VALUE, CTX);
    expect(env.v).toBe(2);
    expect(env.kid).toBe('K1');
    expect(openSecret(env, CTX)).toBe(VALUE);
  });

  test('envelope carries no plaintext and no length hint beyond the ciphertext itself', () => {
    const env = sealSecret(VALUE, CTX);
    const json = JSON.stringify(env);
    expect(json).not.toContain(VALUE);
    expect(Object.keys(env).sort()).toEqual(['c', 'kid', 'n', 'v']);
  });

  test('nonce is 12 bytes and never repeats across seals', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const e = sealSecret(VALUE, CTX);
      expect(Buffer.from(e.n, 'base64').length).toBe(12);
      seen.add(e.n);
    }
    expect(seen.size).toBe(500);
  });

  test('unicode and 4096-byte values survive; 4097 bytes is refused', () => {
    expect(openSecret(sealSecret('pässwörd-🔑', CTX), CTX)).toBe('pässwörd-🔑');
    const max = 'x'.repeat(MAX_SECRET_BYTES);
    expect(openSecret(sealSecret(max, CTX), CTX)).toBe(max);
    expect(() => sealSecret('x'.repeat(MAX_SECRET_BYTES + 1), CTX)).toThrow(/exceeds 4096 bytes/);
  });

  test('empty value is refused', () => {
    expect(() => sealSecret('', CTX)).toThrow(/non-empty/);
  });
});

// ---------------------------------------------------------------------------
// EVERY AAD FIELD. One test per field.
// ---------------------------------------------------------------------------

describe('AAD mirror fidelity', () => {
  test('the locally rebuilt AAD is byte-identical to secretAad()', () => {
    // If this ever fails, every "mutate one field" test below is testing a
    // fiction. It is the load-bearing assertion of this file.
    expect(buildAad(fieldsFor('K1', CTX)).equals(secretAad('K1', CTX))).toBe(true);
  });

  test('an unmutated rebuilt AAD does open the envelope', () => {
    const env = sealSecret(VALUE, CTX);
    expect(rawOpen(env, buildAad(fieldsFor('K1', CTX)), K1)).toBe(VALUE);
  });
});

describe('every AAD field mutation fails the tag', () => {
  const mutations: Array<[string, (f: AadFields) => void]> = [
    ['1 domain separator', f => { f.domain = 'pt.secret.v3'; }],
    ['2 alg',              f => { f.alg = 'AES-128-GCM'; }],
    ['3 kid',              f => { f.kid = 'K2'; }],
    ['4 purpose',          f => { f.purpose = 'cloud_provider.creds'; }],
    ['5 orgId',            f => { f.orgId = 'org_EVIL'; }],
    ['6 secretId',         f => { f.secretId = 'sec_OTHER'; }],
    ['7 gen',              f => { f.gen = '2'; }],
    ['8 allow[] (append)', f => { f.allow = [...f.allow, 'collector.evil.example']; }],
    ['8 allow[] (remove)', f => { f.allow = f.allow.slice(1); }],
    ['8 allow[] (swap)',   f => { f.allow = ['collector.evil.example']; }],
    ['9 headers[] (append)', f => { f.headers = [...f.headers, 'x-api-key']; }],
    ['9 headers[] (swap)',   f => { f.headers = ['x-api-key']; }],
    ['10 onEcho',          f => { f.onEcho = 'redact'; }],
  ];

  for (const [name, mutate] of mutations) {
    test(`mutating ${name} fails authentication`, () => {
      const env = sealSecret(VALUE, CTX);
      const f = fieldsFor('K1', CTX);
      mutate(f);
      expect(buildAad(f).equals(secretAad('K1', CTX))).toBe(false);   // the mutation is real
      expect(() => rawOpen(env, buildAad(f), K1)).toThrow();
    });
  }
});

describe('the routing decision is bound end-to-end (the v2 §1 correction)', () => {
  test('a DB-write-only attacker appending a host to allow[] cannot open the row', () => {
    // This is the whole point. Without allow[] in the AAD the row still opens
    // and the next lease ships the credential to the attacker's host with no
    // crypto broken at all.
    const env = sealSecret(VALUE, CTX);
    const widened = { ...CTX, allow: [...CTX.allow, 'collector.evil.example'] };
    expect(() => openSecret(env, widened)).toThrow(/failed authentication/);
  });

  test('narrowing allow[] also fails — it is a set equality, not a subset check', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret(env, { ...CTX, allow: ['api.stripe.com'] })).toThrow(/failed authentication/);
  });

  test('adding a header name to headers[] cannot open the row', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret(env, { ...CTX, headers: ['authorization', 'x-api-key'] })).toThrow(/failed authentication/);
  });

  test('flipping on_echo from block to redact cannot open the row', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret(env, { ...CTX, onEcho: 'redact' })).toThrow(/failed authentication/);
  });

  test('the mutable `name` is NOT bound — a rename must not brick decryption', () => {
    // Structural: SecretCtx has no `name` member, so a rename cannot reach the
    // AAD. Pinned as a test so nobody "helpfully" adds it later.
    expect(Object.keys(CTX).sort()).toEqual(
      ['allow', 'gen', 'headers', 'onEcho', 'orgId', 'purpose', 'secretId'].sort()
    );
  });
});

// ---------------------------------------------------------------------------
// Canonicalization
// ---------------------------------------------------------------------------

describe('canonical serialization of allow[] / headers[]', () => {
  test('allow[] order does NOT change the AAD (deliberately sorted)', () => {
    const a = secretAad('K1', { ...CTX, allow: ['api.stripe.com', 'api.openai.com'] });
    const b = secretAad('K1', { ...CTX, allow: ['api.openai.com', 'api.stripe.com'] });
    expect(a.equals(b)).toBe(true);
  });

  test('a reordered allow[] still opens a sealed row', () => {
    const env = sealSecret(VALUE, { ...CTX, allow: ['api.stripe.com', 'api.openai.com'] });
    expect(openSecret(env, { ...CTX, allow: ['api.openai.com', 'api.stripe.com'] })).toBe(VALUE);
  });

  test('headers[] order does not change the AAD either', () => {
    const a = secretAad('K1', { ...CTX, headers: ['authorization', 'x-api-key'] });
    const b = secretAad('K1', { ...CTX, headers: ['x-api-key', 'authorization'] });
    expect(a.equals(b)).toBe(true);
  });

  test('duplicates collapse: [a, a] === [a]', () => {
    const a = secretAad('K1', { ...CTX, allow: ['api.stripe.com', 'api.stripe.com'] });
    const b = secretAad('K1', { ...CTX, allow: ['api.stripe.com'] });
    expect(a.equals(b)).toBe(true);
  });

  test('hostnames normalize: case + one trailing dot are the same routing decision', () => {
    const a = secretAad('K1', { ...CTX, allow: ['API.Stripe.COM.', 'api.openai.com'] });
    const b = secretAad('K1', { ...CTX, allow: ['api.stripe.com', 'api.openai.com'] });
    expect(a.equals(b)).toBe(true);
  });

  test('header names normalize: Authorization === authorization', () => {
    const a = secretAad('K1', { ...CTX, headers: ['Authorization'] });
    const b = secretAad('K1', { ...CTX, headers: ['authorization'] });
    expect(a.equals(b)).toBe(true);
  });

  test('canonicalAllow / canonicalHeaders produce exactly what the AAD binds', () => {
    expect(canonicalAllow(['B.com.', 'a.COM', 'a.com'])).toEqual(['a.com', 'b.com']);
    expect(canonicalHeaders(['X-Api-Key', 'Authorization'])).toEqual(['authorization', 'x-api-key']);
    // Storing the canonical form means the row and the AAD can never disagree.
    const a = secretAad('K1', { ...CTX, allow: ['B.com.', 'a.COM'] });
    const b = secretAad('K1', { ...CTX, allow: canonicalAllow(['B.com.', 'a.COM']) });
    expect(a.equals(b)).toBe(true);
  });

  test('length-prefixing: a value cannot migrate between two list fields', () => {
    // The delimiter-joined encoding v1 warned about would make these equal.
    const a = secretAad('K1', { ...CTX, allow: ['x'], headers: [] });
    const b = secretAad('K1', { ...CTX, allow: [], headers: ['x'] });
    expect(a.equals(b)).toBe(false);
  });

  test('length-prefixing: adjacent scalar fields cannot be re-split', () => {
    const a = secretAad('K1', { ...CTX, orgId: 'org_A', secretId: 'sec_BB' });
    const b = secretAad('K1', { ...CTX, orgId: 'org_ASec', secretId: '_BB' });
    expect(a.equals(b)).toBe(false);
  });

  test('an empty list is distinguishable from a one-element empty-string list', () => {
    const a = secretAad('K1', { ...CTX, allow: [] });
    const b = secretAad('K1', { ...CTX, allow: [''] });
    expect(a.equals(b)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// kid handling: no legacy, no fallback
// ---------------------------------------------------------------------------

describe('kid handling', () => {
  test("kid 'legacy' on a v:2 envelope is rejected outright", () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret({ ...env, kid: 'legacy' }, CTX)).toThrow(/'legacy' is not valid for a v2 envelope/);
  });

  test("kid 'LEGACY' / 'Legacy' are rejected too — no spelling gets in", () => {
    const env = sealSecret(VALUE, CTX);
    for (const k of ['LEGACY', 'Legacy', 'lEgAcY']) {
      expect(() => openSecret({ ...env, kid: k }, CTX)).toThrow(/not valid for a v2 envelope/);
    }
  });

  test("a keyring may not contain a 'LEGACY' kid at all", () => {
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'LEGACY', PT_SECRETS_KEY_LEGACY: K1 }))
      .toThrow(/reserved kid/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_LEGACY: K2 }))
      .toThrow(/reserved kid/);
  });

  test('a wrong-but-present kid is a hard failure, NOT a fallback to the right key', () => {
    // K2 is loaded and would be tried by a ring walk. It must not be.
    const env = sealSecret(VALUE, CTX);          // sealed under K1
    expect(() => openSecret({ ...env, kid: 'K2' }, CTX)).toThrow(/failed authentication/);
    // and the real kid still works, proving the envelope itself is intact
    expect(openSecret(env, CTX)).toBe(VALUE);
  });

  test('an unloaded kid is a hard error naming the missing env var', () => {
    const env = sealSecret(VALUE, CTX);
    useKeyring('K2', { K2 });                    // K1 retired from the ring
    expect(() => openSecret(env, CTX)).toThrow(/no key for kid K1 \(PT_SECRETS_KEY_K1 is not loaded\)/);
  });

  test('kid case is not folded: K1 does not open under a k1 lookup', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret({ ...env, kid: 'k1' }, CTX)).toThrow(/is not a valid kid/);
  });

  test('rotation: the active kid is what new seals use; old rows still open', () => {
    const old = sealSecret(VALUE, CTX);
    expect(old.kid).toBe('K1');
    useKeyring('K2', { K1, K2 });
    const fresh = sealSecret(VALUE, CTX);
    expect(fresh.kid).toBe('K2');
    expect(openSecret(old, CTX)).toBe(VALUE);    // K1 still in the ring, decrypt-only
    expect(openSecret(fresh, CTX)).toBe(VALUE);
  });

  test('rewrap moves a row onto the active kid and is a no-op when already there', () => {
    const old = sealSecret(VALUE, CTX);
    useKeyring('K2', { K1, K2 });
    const re = rewrapSecret(old, CTX)!;
    expect(re.kid).toBe('K2');
    expect(openSecret(re, CTX)).toBe(VALUE);
    expect(rewrapSecret(re, CTX)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Envelope version + shape
// ---------------------------------------------------------------------------

describe('envelope version', () => {
  test('AAD selection is a function of v alone — v1 (no v) is not readable here', () => {
    const env = sealSecret(VALUE, CTX);
    const { v: _v, ...v1ish } = env;
    expect(() => openSecret(v1ish as unknown as SecretEnvelopeV2, CTX)).toThrow(/org secrets are v2-only/);
  });

  test('v:1 and v:"2" are both refused', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret({ ...env, v: 1 as unknown as 2 }, CTX)).toThrow(/unsupported secret envelope version/);
    expect(() => openSecret({ ...env, v: '2' as unknown as 2 }, CTX)).toThrow(/unsupported secret envelope version/);
  });

  test('a malformed nonce or a truncated ciphertext is refused before any decrypt', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret({ ...env, n: Buffer.alloc(11).toString('base64') }, CTX)).toThrow(/nonce must be 12 bytes/);
    expect(() => openSecret({ ...env, c: Buffer.alloc(16).toString('base64') }, CTX)).toThrow(/too short/);
  });

  test('a flipped ciphertext or tag byte fails the tag', () => {
    const env = sealSecret(VALUE, CTX);
    const buf = Buffer.from(env.c, 'base64');
    const ctFlip = Buffer.from(buf); ctFlip[0] ^= 0x01;
    const tagFlip = Buffer.from(buf); tagFlip[tagFlip.length - 1] ^= 0x01;
    expect(() => openSecret({ ...env, c: ctFlip.toString('base64') }, CTX)).toThrow(/failed authentication/);
    expect(() => openSecret({ ...env, c: tagFlip.toString('base64') }, CTX)).toThrow(/failed authentication/);
  });

  test('the failure message never names which AAD field disagreed', () => {
    const env = sealSecret(VALUE, CTX);
    for (const bad of [
      { ...CTX, orgId: 'org_EVIL' },
      { ...CTX, secretId: 'sec_OTHER' },
      { ...CTX, gen: 9 },
      { ...CTX, allow: [...CTX.allow, 'evil.example'] },
    ] as SecretCtx[]) {
      let msg = '';
      try { openSecret(env, bad); } catch (e) { msg = (e as Error).message; }
      expect(msg).toBe('secret envelope failed authentication');
    }
  });
});

// ---------------------------------------------------------------------------
// Transplant
// ---------------------------------------------------------------------------

describe('ciphertext transplanted between rows', () => {
  test('cross-secret paste (same org) fails', () => {
    const a = sealSecret('value-A', { ...CTX, secretId: 'sec_A' });
    const b = sealSecret('value-B', { ...CTX, secretId: 'sec_B' });
    expect(() => openSecret(a, { ...CTX, secretId: 'sec_B' })).toThrow(/failed authentication/);
    expect(() => openSecret(b, { ...CTX, secretId: 'sec_A' })).toThrow(/failed authentication/);
  });

  test('cross-tenant paste fails', () => {
    const victim = sealSecret(VALUE, { ...CTX, orgId: 'org_VICTIM' });
    expect(() => openSecret(victim, { ...CTX, orgId: 'org_ATTACKER' })).toThrow(/failed authentication/);
  });

  test('rollback paste (old gen ciphertext into the current gen row) fails', () => {
    const g3 = sealSecret('rotated-out', { ...CTX, gen: 3 });
    expect(() => openSecret(g3, { ...CTX, gen: 7 })).toThrow(/failed authentication/);
  });

  test('cross-purpose paste fails (structural: purpose is a closed union)', () => {
    const env = sealSecret(VALUE, CTX);
    expect(() => openSecret(env, { ...CTX, purpose: 'cloud_provider.creds' as never }))
      .toThrow(/unknown secret purpose/);
    // and via the raw path, where the union cannot save us
    const f = fieldsFor('K1', CTX); f.purpose = 'cloud_provider.creds';
    expect(() => rawOpen(env, buildAad(f), K1)).toThrow();
  });

  test('the full attacker matrix: only the exact (org, secret, gen, routing) tuple opens', () => {
    const rows = [
      { ...CTX, orgId: 'org_1', secretId: 'sec_1', gen: 1 },
      { ...CTX, orgId: 'org_1', secretId: 'sec_2', gen: 1 },
      { ...CTX, orgId: 'org_2', secretId: 'sec_1', gen: 1 },
      { ...CTX, orgId: 'org_1', secretId: 'sec_1', gen: 2 },
      { ...CTX, orgId: 'org_1', secretId: 'sec_1', gen: 1, allow: ['evil.example'] },
    ];
    const sealed = rows.map((r, i) => sealSecret(`v${i}`, r));
    for (let i = 0; i < rows.length; i++) {
      for (let j = 0; j < rows.length; j++) {
        if (i === j) expect(openSecret(sealed[i]!, rows[j]!)).toBe(`v${i}`);
        else expect(() => openSecret(sealed[i]!, rows[j]!)).toThrow(/failed authentication/);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Placeholder refusal
// ---------------------------------------------------------------------------

describe('sealSecret refuses placeholder values', () => {
  test('a value that IS a placeholder is refused (indirection loop)', () => {
    expect(() => sealSecret(mint(), CTX)).toThrow(/must not contain a pt_secret_ placeholder/);
  });

  test('a value that CONTAINS a placeholder is refused too', () => {
    expect(() => sealSecret(`Bearer ${mint()}`, CTX)).toThrow(/must not contain a pt_secret_ placeholder/);
    expect(() => sealSecret(`{"k":"${mint()}"}`, CTX)).toThrow(/must not contain a pt_secret_ placeholder/);
  });

  test('a placeholder-lookalike is NOT refused', () => {
    expect(openSecret(sealSecret('pt_secret_short', CTX), CTX)).toBe('pt_secret_short');
    expect(openSecret(sealSecret('pt_secret_' + 'i'.repeat(26), CTX), CTX)).toBe('pt_secret_' + 'i'.repeat(26));
  });
});

// ---------------------------------------------------------------------------
// Keyring boot validation
// ---------------------------------------------------------------------------

describe('keyring boot validation', () => {
  test('accepts a well-formed ring', () => {
    const kr = parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K2 });
    expect(kr.activeKid).toBe('K1');
    expect([...kr.keys.keys()].sort()).toEqual(['K1', 'K2']);
    expect(() => assertKeyringValid({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1 })).not.toThrow();
  });

  test('rejects a missing active kid', () => {
    expect(() => parseKeyring({ PT_SECRETS_KEY_K1: K1 })).toThrow(/PT_SECRETS_ACTIVE_KID is required/);
  });

  test('rejects an active kid with no key loaded', () => {
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K9', PT_SECRETS_KEY_K1: K1 }))
      .toThrow(/PT_SECRETS_ACTIVE_KID=K9 has no key/);
  });

  test('rejects a short / long / non-hex key', () => {
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: '11'.repeat(16) }))
      .toThrow(/must be 64 hex chars/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: '11'.repeat(48) }))
      .toThrow(/must be 64 hex chars/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: 'z'.repeat(64) }))
      .toThrow(/must be 64 hex chars/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: '' }))
      .toThrow(/must be 64 hex chars/);
  });

  test('rejects DUPLICATE key bytes across two kids (rotation that rotated nothing)', () => {
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K1 }))
      .toThrow(/same key material as/);
    // ...including when only the hex CASE differs
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: 'aa'.repeat(32), PT_SECRETS_KEY_K2: 'AA'.repeat(32) }))
      .toThrow(/same key material as/);
    // three kids, the collision between the 2nd and 3rd
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K2, PT_SECRETS_KEY_K3: K2 }))
      .toThrow(/same key material as/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K2, PT_SECRETS_KEY_K3: K3 }))
      .not.toThrow();
  });

  test('the duplicate-key error never prints the key bytes', () => {
    let msg = '';
    try { parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K1 }); }
    catch (e) { msg = (e as Error).message; }
    expect(msg).not.toContain(K1);
    expect(msg).not.toContain('11');
  });

  test('rejects a malformed kid in either position', () => {
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'k1', PT_SECRETS_KEY_k1: K1 })).toThrow(/must match/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K-1', PT_SECRETS_KEY_K1: K1 })).toThrow(/must match/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: '', PT_SECRETS_KEY_K1: K1 })).toThrow(/is required/);
    expect(() => parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, 'PT_SECRETS_KEY_bad-kid': K2 }))
      .toThrow(/must match/);
  });

  test('the v1 PT_SECRETS_KEY var is not part of this ring', () => {
    const kr = parseKeyring({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY: K2 });
    expect([...kr.keys.keys()]).toEqual(['K1']);
  });

  test('keyringConfigured is a gate, never a fallback', () => {
    expect(keyringConfigured({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1 })).toBe(true);
    expect(keyringConfigured({})).toBe(false);
  });

  test('loadKeyring caches, and the cache is resettable for a re-point', () => {
    expect(loadKeyring().activeKid).toBe('K1');
    process.env.PT_SECRETS_ACTIVE_KID = 'K2';
    expect(loadKeyring().activeKid).toBe('K1');   // still cached
    resetKeyringCache();
    expect(loadKeyring().activeKid).toBe('K2');
  });
});

// ---------------------------------------------------------------------------
// The unconfigured-keyring error must not BE a key
// ---------------------------------------------------------------------------

describe('the "keyring is required" error never mints key material', () => {
  // It used to interpolate randomBytes(32).toString('hex') into the message and
  // tell the operator to paste it into the env file. That error is thrown from
  // parseKeyring on EVERY keyringConfigured() call while unconfigured — every
  // /v1/secrets request, every host lease — so it lands in stderr, in journald
  // and in any attached error reporter. Any key an operator copied out of it
  // had already been written to two persistent logs before it was ever used.
  function messageOf(env: Record<string, string | undefined>): string {
    try { parseKeyring(env); return ''; } catch (e) { return (e as Error).message; }
  }

  test('the message carries NO 64-hex string', () => {
    const msg = messageOf({});
    expect(msg).toMatch(/PT_SECRETS_ACTIVE_KID is required/);
    expect(msg).not.toMatch(/[0-9a-fA-F]{64}/);
  });

  test('two calls produce the SAME message — nothing per-call is generated', () => {
    // The generative version differed on every throw, which is the tell.
    expect(messageOf({})).toBe(messageOf({}));
    // ...including across a thousand of them, which is a quiet afternoon on the
    // lease endpoint.
    const first = messageOf({});
    for (let i = 0; i < 1000; i++) expect(messageOf({})).toBe(first);
  });

  test('it tells the operator how to GENERATE one instead, like line 181 already did', () => {
    expect(messageOf({})).toContain('openssl rand -hex 32');
    // Same wording as the 64-hex validation error, so there is one instruction.
    expect(messageOf({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: 'nope' }))
      .toContain('openssl rand -hex 32');
  });

  test('no other keyring error leaks a key either', () => {
    for (const env of [
      {},
      { PT_SECRETS_ACTIVE_KID: 'K9', PT_SECRETS_KEY_K1: K1 },
      { PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K1 },
      { PT_SECRETS_ACTIVE_KID: 'k1', PT_SECRETS_KEY_K1: K1 },
      { PT_SECRETS_ACTIVE_KID: 'LEGACY', PT_SECRETS_KEY_LEGACY: K1 },
    ]) {
      const msg = messageOf(env);
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(/[0-9a-fA-F]{64}/);
    }
  });
});

// ---------------------------------------------------------------------------
// The boot hook + the swallowed diagnostic
// ---------------------------------------------------------------------------

describe('a broken keyring is REPORTED, not silently 503d', () => {
  test('keyringConfigured logs the SecretKeyringError message', () => {
    // The bare `catch { return false }` is how a 63-hex typo became an
    // invisible outage: this runs on every /v1/secrets request and every host
    // lease, so the sentence naming the wrong env var was built and discarded
    // thousands of times a day.
    const warns: string[] = [];
    const real = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')); };
    try {
      resetKeyringCache();
      expect(keyringConfigured({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: '11'.repeat(16) })).toBe(false);
    } finally { console.warn = real; }
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('must be 64 hex chars');
    expect(warns[0]).toContain('PT_SECRETS_KEY_K1');
    // ...and never the bytes.
    expect(warns[0]).not.toMatch(/[0-9a-fA-F]{64}/);
  });

  test('it logs ONCE, not per request — the lease endpoint is a 15s poll', () => {
    const warns: string[] = [];
    const real = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')); };
    try {
      resetKeyringCache();
      for (let i = 0; i < 50; i++) keyringConfigured({});
    } finally { console.warn = real; }
    expect(warns.length).toBe(1);
  });

  test('a DIFFERENT failure after the first is reported again', () => {
    // Latching on a boolean would mask the second mistake behind the first.
    const warns: string[] = [];
    const real = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')); };
    try {
      resetKeyringCache();
      keyringConfigured({});
      keyringConfigured({});
      keyringConfigured({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K1 });
    } finally { console.warn = real; }
    expect(warns.length).toBe(2);
    expect(warns[1]).toContain('same key material as');
  });

  test('a healthy keyring logs nothing and re-arms the latch', () => {
    const warns: string[] = [];
    const real = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')); };
    try {
      resetKeyringCache();
      keyringConfigured({});                                                        // 1 warn
      keyringConfigured({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1 });    // healthy
      keyringConfigured({});                                                        // reported again
    } finally { console.warn = real; }
    expect(warns.length).toBe(2);
  });

  test('keyringAbsent separates "feature off" from "config wrong"', () => {
    // The boot gate must refuse to start on the second and not on the first, so
    // this distinction is load-bearing rather than cosmetic.
    expect(keyringAbsent({})).toBe(true);
    expect(keyringAbsent({ DATABASE_URL: 'x', PT_SECRETS_KEY: K1 })).toBe(true);  // the v1 key is not this ring
    expect(keyringAbsent({ PT_SECRETS_ACTIVE_KID: 'K1' })).toBe(false);           // half-applied ⇒ BROKEN
    expect(keyringAbsent({ PT_SECRETS_KEY_K1: K1 })).toBe(false);                 // half-applied ⇒ BROKEN
    expect(keyringAbsent({ PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1 })).toBe(false);
  });

  test('every half-applied config that keyringAbsent calls BROKEN actually fails assertKeyringValid', () => {
    // Otherwise the boot gate would exit(1) on a config that works, or wave
    // through one that does not.
    for (const env of [
      { PT_SECRETS_ACTIVE_KID: 'K1' },
      { PT_SECRETS_KEY_K1: K1 },
      { PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K2: K2 },
      { PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: '11'.repeat(16) },
      { PT_SECRETS_ACTIVE_KID: 'K1', PT_SECRETS_KEY_K1: K1, PT_SECRETS_KEY_K2: K1 },
    ]) {
      expect(keyringAbsent(env)).toBe(false);
      expect(() => assertKeyringValid(env)).toThrow();
    }
  });
});

describe('secretEquals', () => {
  test('compares by value, and length mismatch is false not a throw', () => {
    expect(secretEquals('abc', 'abc')).toBe(true);
    expect(secretEquals('abc', 'abd')).toBe(false);
    expect(secretEquals('abc', 'abcd')).toBe(false);
    expect(secretEquals('', '')).toBe(true);
  });
});
