// An organization's own Web Bot Auth keys, without a database: generation and upload (Ed25519
// only, never echoed), the Signature-Agent a caller may name, the hosted directory id, and a
// request signed under an org key, checked by a verifier written here from the specs rather
// than from the signer: RFC 8941 structured fields, the RFC 9421 signature base, RFC 7638
// thumbprints, and the rules Cloudflare's verifier publishes
// (https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/).

import { expect, test } from 'bun:test';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, verify } from 'node:crypto';
import {
  SigningKeyError, checkSignatureAgent, directoryIdFor, keyFromSeed, seedFromUpload,
} from './signingKeys';
import { directoryResponse, signRequest } from './webBotAuth';
import { requiredScope } from '../scopes';

// ── a reference verifier ─────────────────────────────────────────────────────

type Item = string | number | boolean;
type Member = { items: { value: string; params: Record<string, Item> }[]; params: Record<string, Item>; serialized: string };

/** RFC 8941 section 4.2: a Dictionary whose members are Inner Lists of Strings, each with Parameters. */
function parseSignatureInput(field: string): Record<string, Member> {
  let i = 0;
  const out: Record<string, Member> = {};
  const fail = (why: string): never => { throw new Error(`Signature-Input: ${why} at ${i}`); };
  const key = () => { const m = /^[a-z*][a-z0-9_\-.*]*/.exec(field.slice(i)) ?? fail('key'); i += m[0].length; return m[0]; };
  const str = () => {
    if (field[i] !== '"') fail('string');
    let s = '';
    for (i++; field[i] !== '"'; i++) {
      if (i >= field.length) fail('unterminated string');
      if (field[i] === '\\') { i++; if (field[i] !== '"' && field[i] !== '\\') fail('escape'); }
      const c = field.charCodeAt(i);
      if (c < 0x20 || c > 0x7e) fail('non-ASCII');
      s += field[i];
    }
    i++;
    return s;
  };
  const bare = (): Item => {
    if (field[i] === '"') return str();
    const n = /^-?\d{1,15}/.exec(field.slice(i));
    if (n) { i += n[0].length; return Number(n[0]); }
    if (field.startsWith('?1', i)) { i += 2; return true; }
    if (field.startsWith('?0', i)) { i += 2; return false; }
    const tk = /^[A-Za-z*][!#$%&'*+\-.^_`|~:/A-Za-z0-9]*/.exec(field.slice(i)) ?? fail('item');
    i += tk[0].length;
    return tk[0];
  };
  const params = () => {
    const p: Record<string, Item> = {};
    while (field[i] === ';') { i++; const k = key(); p[k] = field[i] === '=' ? (i++, bare()) : true; }
    return p;
  };
  while (i < field.length) {
    const k = key();
    if (field[i++] !== '=' || field[i] !== '(') fail('inner list');
    const start = i;
    i++;
    const items: Member['items'] = [];
    while (field[i] !== ')') {
      if (field[i] === ' ') { i++; continue; }
      items.push({ value: str(), params: params() });
    }
    i++;
    const p = params();
    out[k] = { items, params: p, serialized: field.slice(start, i) };
    if (i < field.length) { if (field.slice(i, i + 2) !== ', ') fail('separator'); i += 2; }
  }
  return out;
}

/** RFC 8941 Dictionary of Byte Sequences (the Signature field). */
function parseSignature(field: string): Record<string, Buffer> {
  return Object.fromEntries(field.split(/,\s*/).map((m) => {
    const r = /^([a-z*][a-z0-9_\-.*]*)=:([A-Za-z0-9+/=]*):$/.exec(m);
    if (!r) throw new Error(`Signature: not a byte sequence: ${m}`);
    return [r[1], Buffer.from(r[2], 'base64')];
  }));
}

const thumbprint = (x: string) => createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');
const pubOf = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

/**
 * Verify a Web Bot Auth request as Cloudflare documents it: Signature-Agent a double-quoted
 * https sf-string (the dictionary form refused), covered as "signature-agent"; no sf, bs, key,
 * req or name parameter; tag="web-bot-auth"; created and expires around `nowS`; keyid the
 * thumbprint of an Ed25519 key in `jwks`; the RFC 9421 base rebuilt from the request alone.
 */
function cloudflareVerify(headers: Record<string, string>, authority: string, jwks: { x: string }[], nowS: number):
  { ok: true; keyid: string; agent: string } | { ok: false; why: string } {
  const agentField = headers['Signature-Agent'];
  if (!/^"[^"\\]*"$/.test(agentField ?? '')) return { ok: false, why: 'Signature-Agent is not a quoted sf-string (dictionary form?)' };
  const agent = agentField.slice(1, -1);
  if (!agent.startsWith('https://')) return { ok: false, why: 'Signature-Agent is not https' };
  const inputs = parseSignatureInput(headers['Signature-Input']);
  const sigs = parseSignature(headers.Signature);
  const [label, m] = Object.entries(inputs).find(([, v]) => v.params.tag === 'web-bot-auth') ?? [];
  if (!label || !m) return { ok: false, why: 'no signature tagged web-bot-auth' };
  const names = m.items.map((c) => c.value);
  if (!names.includes('signature-agent')) return { ok: false, why: 'signature-agent is not covered' };
  if (!names.includes('@authority')) return { ok: false, why: '@authority is not covered' };
  for (const c of m.items) for (const p of Object.keys(c.params)) {
    if (['sf', 'bs', 'key', 'req', 'name'].includes(p)) return { ok: false, why: `unsupported parameter ${p}` };
  }
  for (const p of ['created', 'expires', 'keyid']) if (m.params[p] === undefined) return { ok: false, why: `no ${p}` };
  if (m.params.alg !== undefined && m.params.alg !== 'ed25519') return { ok: false, why: 'alg is not ed25519' };
  if (Number(m.params.created) > nowS + 5 || Number(m.params.expires) < nowS) return { ok: false, why: 'outside created..expires' };
  const key = jwks.find((k) => thumbprint(k.x) === m.params.keyid);
  if (!key) return { ok: false, why: 'keyid names no key in the directory' };
  const lines = m.items.map((c) => {
    const v = c.value === '@authority' ? authority : headers[Object.keys(headers).find((h) => h.toLowerCase() === c.value)!]?.trim();
    if (v === undefined) throw new Error(`no value for ${c.value}`);
    return `"${c.value}": ${v}`;
  });
  const base = [...lines, `"@signature-params": ${m.serialized}`].join('\n');
  if (!/^[\x20-\x7e\n]*$/.test(base)) return { ok: false, why: 'non-ASCII component value' };
  if (!verify(null, Buffer.from(base), pubOf(key.x), sigs[label])) return { ok: false, why: 'signature does not verify' };
  return { ok: true, keyid: String(m.params.keyid), agent };
}

/** The directory's own proofs (draft-ietf-webbotauth-httpsig-protocol-01 appendix B.1): one per key, over its authority and digest. */
function directoryProofs(dir: { body: string; headers: Record<string, string> }, authority: string): boolean[] {
  const { keys } = JSON.parse(dir.body) as { keys: { x: string }[] };
  if (dir.headers['content-digest'] !== `sha-256=:${createHash('sha256').update(dir.body).digest('base64')}:`) return keys.map(() => false);
  const inputs = parseSignatureInput(dir.headers['signature-input']);
  const sigs = parseSignature(dir.headers.signature);
  return keys.map((k) => {
    const [label, m] = Object.entries(inputs).find(([, v]) => v.params.keyid === thumbprint(k.x)) ?? [];
    if (!label || !m || m.params.tag !== 'http-message-signatures-directory') return false;
    const base = `"@authority";req: ${authority}\n"content-digest": ${dir.headers['content-digest']}\n"@signature-params": ${m.serialized}`;
    return verify(null, Buffer.from(base), pubOf(k.x), sigs[label]);
  });
}

// ── keys ─────────────────────────────────────────────────────────────────────

test('a generated key is an Ed25519 pair whose id is its RFC 7638 thumbprint', () => {
  const k = keyFromSeed(randomBytes(32));
  expect(k.priv.asymmetricKeyType).toBe('ed25519');
  expect(k.kid).toBe(thumbprint(k.x));
  expect(k.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // The RFC 8037 appendix A.3 example.
  expect(thumbprint('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo')).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
});

test('an uploaded Ed25519 key is taken as PKCS#8 PEM or as a JWK, and both give the same key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const jwk = privateKey.export({ format: 'jwk' }) as { kty: string; crv: string; d: string; x: string };
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  expect(keyFromSeed(seedFromUpload(pem)).kid).toBe(thumbprint(x));
  expect(keyFromSeed(seedFromUpload(jwk)).kid).toBe(thumbprint(x));
  // x is optional in the upload; when given it must be d's.
  const { x: _x, ...noX } = jwk;
  expect(keyFromSeed(seedFromUpload(noX)).kid).toBe(thumbprint(x));
  const other = (generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string }).x;
  expect(() => seedFromUpload({ ...jwk, x: other })).toThrow(/x is not the public key of d/);
});

test('every other kind of key is refused as unsupported_key_type, and no refusal carries the key', () => {
  const kinds: Array<[string, unknown]> = [
    ['rsa', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' })],
    ['ec P-256', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' })],
    ['x25519', generateKeyPairSync('x25519').privateKey.export({ format: 'pem', type: 'pkcs8' })],
    // Bun's crypto cannot make an Ed448 key, so the JWK form stands for it.
    ['ed448 jwk', { kty: 'OKP', crv: 'Ed448', d: randomBytes(57).toString('base64url'), x: randomBytes(57).toString('base64url') }],
    ['rsa jwk', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' })],
    ['ec jwk', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })],
    ['x25519 jwk', generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })],
    ['symmetric jwk', { kty: 'oct', k: randomBytes(32).toString('base64url') }],
  ];
  for (const [name, input] of kinds) {
    let err: unknown;
    try { seedFromUpload(input); } catch (e) { err = e; }
    expect(err, name).toBeInstanceOf(SigningKeyError);
    expect((err as SigningKeyError).code, name).toBe('unsupported_key_type');
    expect((err as SigningKeyError).status, name).toBe(400);
    const secret = typeof input === 'string' ? input.split('\n')[1] : String((input as any).d ?? (input as any).k);
    expect((err as Error).message, name).not.toContain(secret.slice(0, 16));
  }
  // Not a private key at all: a public key, junk, an encrypted PEM, a short d.
  const pub = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) as string;
  const enc = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'pw' }) as string;
  for (const input of [pub, 'not a key', enc, { kty: 'OKP', crv: 'Ed25519', d: 'c2hvcnQ' }, 42, null, ['x']]) {
    let err: unknown;
    try { seedFromUpload(input); } catch (e) { err = e; }
    expect((err as SigningKeyError).code).toBe('bad_request');
    if (typeof input === 'string') expect((err as Error).message).not.toContain(input.slice(0, 40));
  }
});

test('a Signature-Agent is an https URL with no credentials, query or fragment; a bare origin stays bare', () => {
  expect(checkSignatureAgent('https://Bots.Example.com/')).toBe('https://bots.example.com');
  expect(checkSignatureAgent('https://bots.example.com:8443/.well-known/http-message-signatures-directory'))
    .toBe('https://bots.example.com:8443/.well-known/http-message-signatures-directory');
  expect(checkSignatureAgent('https://bücher.example/a"b')).toBe('https://xn--bcher-kva.example/a%22b');
  for (const bad of ['http://bots.example.com', 'https://u:p@bots.example.com', 'https://bots.example.com/?x=1',
    'https://bots.example.com/#f', 'bots.example.com', 'ftp://bots.example.com', `https://e.com/${'a'.repeat(600)}`]) {
    expect(() => checkSignatureAgent(bad), bad).toThrow(SigningKeyError);
  }
});

test('an org\'s hosted directory id is stable, opaque and its own', () => {
  expect(directoryIdFor('org_a')).toBe(directoryIdFor('org_a'));
  expect(directoryIdFor('org_a')).toMatch(/^wbd_[0-9a-f]{32}$/);
  expect(directoryIdFor('org_a')).not.toBe(directoryIdFor('org_b'));
  expect(directoryIdFor('org_a')).not.toContain('org_a');
});

// ── signing ──────────────────────────────────────────────────────────────────

const AGENT = 'https://api.example.test/v1/web-bot-auth/directories/wbd_0123456789abcdef0123456789abcdef';

test('a request signed under an org key verifies with that key\'s public key, in the form Cloudflare accepts', () => {
  const k = keyFromSeed(randomBytes(32));
  const now = 1_800_000_000;
  const { headers, expires } = signRequest('shop.example.com:8443', now, k, AGENT);
  expect(expires).toBe(now + 60);
  // Signature-Agent: a quoted sf-string (RFC 8941 3.3.3), never the dictionary form Cloudflare refuses.
  expect(headers['Signature-Agent']).toBe(`"${AGENT}"`);
  expect(headers['Signature-Agent']).not.toMatch(/^[a-z][a-z0-9_-]*=/);
  const input = parseSignatureInput(headers['Signature-Input']);
  expect(Object.keys(input)).toEqual(['sig1']);
  const m = input.sig1;
  expect(m.items).toEqual([{ value: '@authority', params: {} }, { value: 'signature-agent', params: {} }]);
  expect(m.params).toMatchObject({ created: now, expires: now + 60, keyid: k.kid, alg: 'ed25519', tag: 'web-bot-auth' });
  expect(Object.keys(m.params).sort()).toEqual(['alg', 'created', 'expires', 'keyid', 'nonce', 'tag']);
  expect(headers.Signature).toMatch(/^sig1=:[A-Za-z0-9+/]{86}==:$/);

  const ok = cloudflareVerify(headers, 'shop.example.com:8443', [{ x: k.x }], now + 1);
  expect(ok).toEqual({ ok: true, keyid: k.kid, agent: AGENT });
  // Bound to the authority, the key, and the minute.
  expect(cloudflareVerify(headers, 'other.example.com', [{ x: k.x }], now + 1)).toMatchObject({ ok: false, why: 'signature does not verify' });
  const other = keyFromSeed(randomBytes(32));
  expect(cloudflareVerify(headers, 'shop.example.com:8443', [{ x: other.x }], now + 1)).toMatchObject({ ok: false, why: 'keyid names no key in the directory' });
  expect(cloudflareVerify(headers, 'shop.example.com:8443', [{ x: k.x }], now + 61)).toMatchObject({ ok: false, why: 'outside created..expires' });
  // A tampered Signature-Agent fails: it is covered.
  expect(cloudflareVerify({ ...headers, 'Signature-Agent': '"https://evil.example"' }, 'shop.example.com:8443', [{ x: k.x }], now + 1))
    .toMatchObject({ ok: false, why: 'signature does not verify' });
});

test('the reference verifier refuses the dictionary form the draft asks for, as Cloudflare does', () => {
  // A correct signature in draft-ietf-webbotauth-httpsig-protocol-01's form (section 5.2.1):
  // Signature-Agent as a dictionary, its member covered with key=. Cloudflare refuses both.
  const k = keyFromSeed(randomBytes(32));
  const now = 1_800_000_000;
  const params = `("@authority" "signature-agent";key="sig1");created=${now};expires=${now + 60};keyid="${k.kid}";tag="web-bot-auth"`;
  const agent = `sig1="${AGENT}"`;
  const base = `"@authority": shop.example.com\n"signature-agent";key="sig1": "${AGENT}"\n"@signature-params": ${params}`;
  const sig = edSign(null, Buffer.from(base), k.priv).toString('base64');
  const headers = { 'Signature-Agent': agent, 'Signature-Input': `sig1=${params}`, Signature: `sig1=:${sig}:` };
  expect(cloudflareVerify(headers, 'shop.example.com', [{ x: k.x }], now)).toMatchObject({ ok: false });
  expect(cloudflareVerify({ ...headers, 'Signature-Agent': `"${AGENT}"` }, 'shop.example.com', [{ x: k.x }], now))
    .toMatchObject({ ok: false, why: 'unsupported parameter key' });
});

test('an org directory lists exactly the keys given and proves each for the authority asked', () => {
  const a = keyFromSeed(randomBytes(32)), b = keyFromSeed(randomBytes(32));
  const now = 1_800_000_000;
  const dir = directoryResponse('api.example.test', now, [a, b], 300);
  expect(dir.headers['content-type']).toBe('application/http-message-signatures-directory+json');
  expect(dir.headers['cache-control']).toBe('public, max-age=300');
  const { keys } = JSON.parse(dir.body);
  expect(keys).toEqual([
    { kty: 'OKP', crv: 'Ed25519', x: a.x, kid: a.kid },
    { kty: 'OKP', crv: 'Ed25519', x: b.x, kid: b.kid },
  ]);
  // Public material only: no `d`, nothing else.
  for (const key of keys) expect(Object.keys(key).sort()).toEqual(['crv', 'kid', 'kty', 'x']);
  expect(directoryProofs(dir, 'api.example.test')).toEqual([true, true]);
  // A proof is bound to the authority it was made for: mirrored elsewhere, it does not verify.
  expect(directoryProofs(dir, 'mirror.example')).toEqual([false, false]);
});

test('managing signing keys needs browsers:write; reading them, browsers:read', () => {
  expect(requiredScope('POST', '/v1/browsers/signing-keys')).toEqual({ resource: 'browsers', action: 'write' });
  expect(requiredScope('POST', '/v1/browsers/signing-keys/kid/rotate')).toEqual({ resource: 'browsers', action: 'write' });
  expect(requiredScope('DELETE', '/v1/browsers/signing-keys/kid')).toEqual({ resource: 'browsers', action: 'write' });
  expect(requiredScope('GET', '/v1/browsers/signing-keys')).toEqual({ resource: 'browsers', action: 'read' });
  expect(requiredScope('GET', '/v1/browsers/signing-keys/kid')).toEqual({ resource: 'browsers', action: 'read' });
});
