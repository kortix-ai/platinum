// The ACME client (acme.ts) against a strict fake ACME server: every POST must be a flattened JWS,
// ES256 over `protected.payload`, carrying a nonce the server issued (once), the URL it was sent
// to, `jwk` only for newAccount and the account's `kid` after. The DNS-01 proof is accepted only
// when the TXT value the hook put up is the one RFC 8555 8.4 derives from the token and the
// account key. Finalize signs the client's own CSR (a test CA, openssl).
import { test, expect } from 'bun:test';
import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { makeAcme, dns01Value, jwkThumbprint, AcmeError } from './acme';
import { newHostKey } from '../../edge/src/csr';
import { makeTestCa } from '../../edge/src/testCa.fixture';

const BASE = 'https://acme.test';

function fakeAcme(opts: { badNonceOnce?: boolean } = {}) {
  const ca = makeTestCa();
  const nonces = new Set<string>();
  let n = 0;
  const newNonce = () => { const v = `nonce-${++n}`; nonces.add(v); return v; };
  const accounts = new Map<string, KeyObject>();
  const dns = new Map<string, Set<string>>();
  const log: string[] = [];
  let order: any = null, authz: any = null, cert = '';
  let badNonceLeft = opts.badNonceOnce ? 1 : 0;
  const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'replay-nonce': newNonce(), 'content-type': 'application/json', ...extra } });
  const problem = (type: string, status = 400) => json({ type: `urn:ietf:params:acme:error:${type}`, detail: type }, status);

  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    if (url === `${BASE}/dir`) return json({ newNonce: `${BASE}/nonce`, newAccount: `${BASE}/acct`, newOrder: `${BASE}/order` });
    if (url === `${BASE}/nonce` && method === 'HEAD') return new Response(null, { status: 200, headers: { 'replay-nonce': newNonce() } });
    if (method !== 'POST' || init.headers?.['content-type'] !== 'application/jose+json') return problem('malformed');
    const body = JSON.parse(init.body);
    const hdr = JSON.parse(Buffer.from(body.protected, 'base64url').toString());
    if (hdr.alg !== 'ES256' || hdr.url !== url) return problem('malformed');
    if (!nonces.delete(hdr.nonce)) return problem('badNonce');
    if (badNonceLeft && url === `${BASE}/order`) { badNonceLeft--; return problem('badNonce'); }
    const isNew = url === `${BASE}/acct`;
    if (isNew ? (!hdr.jwk || hdr.kid) : (!hdr.kid || hdr.jwk)) return problem('malformed');
    const key = isNew ? createPublicKey({ key: hdr.jwk, format: 'jwk' }) : accounts.get(hdr.kid);
    if (!key) return problem('accountDoesNotExist');
    if (!verify('sha256', Buffer.from(`${body.protected}.${body.payload}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(body.signature, 'base64url'))) return problem('unauthorized', 403);
    const payload = body.payload ? JSON.parse(Buffer.from(body.payload, 'base64url').toString()) : undefined;
    log.push(`${new URL(url).pathname}${payload === undefined ? ' (get)' : ''}`);
    if (isNew) {
      if (payload?.termsOfServiceAgreed !== true) return problem('malformed');
      accounts.set(`${BASE}/acct/1`, key);
      return json({ status: 'valid' }, 201, { location: `${BASE}/acct/1` });
    }
    const acctKey = accounts.get(hdr.kid)!;
    if (url === `${BASE}/order`) {
      const name = payload.identifiers[0].value as string;
      order = { status: 'pending', identifiers: payload.identifiers, authorizations: [`${BASE}/authz/1`], finalize: `${BASE}/finalize/1` };
      authz = { status: 'pending', identifier: { type: 'dns', value: name.replace(/^\*\./, '') }, wildcard: name.startsWith('*.'),
        challenges: [{ type: 'http-01', url: `${BASE}/chall/0`, token: 'http-tok' }, { type: 'dns-01', url: `${BASE}/chall/1`, token: 'dns-tok-123' }] };
      return json(order, 201, { location: `${BASE}/order/1` });
    }
    if (url === `${BASE}/authz/1`) return json(authz);
    if (url === `${BASE}/chall/1`) {
      const want = dns01Value('dns-tok-123', acctKey);
      authz.status = dns.get(`_acme-challenge.${authz.identifier.value}`)?.has(want) ? 'valid' : 'invalid';
      if (authz.status === 'valid') order.status = 'ready';
      return json({ type: 'dns-01', status: authz.status });
    }
    if (url === `${BASE}/finalize/1`) {
      if (order.status !== 'ready') return problem('orderNotReady', 403);
      cert = ca.sign(new Uint8Array(Buffer.from(payload.csr, 'base64url')));
      order.status = 'valid'; order.certificate = `${BASE}/cert/1`;
      return json(order);
    }
    if (url === `${BASE}/order/1`) return json(order);
    if (url === `${BASE}/cert/1`) return new Response(cert, { status: 200, headers: { 'replay-nonce': newNonce(), 'content-type': 'application/pem-certificate-chain' } });
    return problem('malformed', 404);
  }) as unknown as typeof fetch;
  return { fetchImpl, dns, log, ca };
}

const accountKey = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;

test('a wildcard order: account, order, DNS-01 with the RFC value, finalize with the host\'s CSR, the PEM chain back', async () => {
  const f = fakeAcme({ badNonceOnce: true });
  const key = accountKey();
  const name = '*.01kdacme0test0host0000000.h.sbx.example.com';
  const host = newHostKey(name);
  const seen: string[] = [];
  const acme = makeAcme({ directoryUrl: `${BASE}/dir`, accountKey: key, fetchImpl: f.fetchImpl, sleep: async () => {} });
  const pem = await acme.issue(name, host.csrDer, {
    present: async (c) => {
      seen.push(`present ${c.txtName}`);
      expect(c.txtName).toBe('_acme-challenge.01kdacme0test0host0000000.h.sbx.example.com');
      expect(c.value).toBe(dns01Value('dns-tok-123', key));
      f.dns.set(c.txtName, new Set([c.value]));
    },
    cleanup: async (c) => { seen.push(`cleanup ${c.txtName}`); f.dns.delete(c.txtName); },
  });
  expect(seen).toEqual(['present _acme-challenge.01kdacme0test0host0000000.h.sbx.example.com', 'cleanup _acme-challenge.01kdacme0test0host0000000.h.sbx.example.com']);
  expect(f.dns.size).toBe(0);
  expect(pem).toContain('BEGIN CERTIFICATE');
  const leaf = new (await import('node:crypto')).X509Certificate(pem);
  expect(leaf.subjectAltName).toBe(`DNS:${name}`);
  // The badNonce was retried with the nonce it brought, then the order went through.
  expect(f.log.filter((l) => l === '/order').length).toBe(1);
  expect(f.log).toEqual(['/acct', '/order', '/authz/1 (get)', '/chall/1', '/authz/1 (get)', '/finalize/1', '/order/1 (get)', '/cert/1 (get)']);
});

test('a wrong DNS-01 value fails the order, and the TXT record still comes down', async () => {
  const f = fakeAcme();
  const name = '*.01kdacme0test0host0000000.h.sbx.example.com';
  let cleaned = false;
  const acme = makeAcme({ directoryUrl: `${BASE}/dir`, accountKey: accountKey(), fetchImpl: f.fetchImpl, sleep: async () => {} });
  await expect(acme.issue(name, newHostKey(name).csrDer, {
    present: async (c) => { f.dns.set(c.txtName, new Set(['not-the-value'])); },
    cleanup: async () => { cleaned = true; },
  })).rejects.toThrow(AcmeError);
  expect(cleaned).toBe(true);
});

test('the thumbprint is RFC 7638\'s: members crv, kty, x, y in that order', () => {
  const key = accountKey();
  const j = createPublicKey(key).export({ format: 'jwk' }) as any;
  const want = new Bun.CryptoHasher('sha256').update(`{"crv":"P-256","kty":"EC","x":"${j.x}","y":"${j.y}"}`).digest('base64url');
  expect(jwkThumbprint(key)).toBe(want);
});

test('a present() that fails after putting its record up still has it taken down', async () => {
  const f = fakeAcme();
  const name = '*.01kdacme0test0host0000000.h.sbx.example.com';
  const up: string[] = [];
  const acme = makeAcme({ directoryUrl: `${BASE}/dir`, accountKey: accountKey(), fetchImpl: f.fetchImpl, sleep: async () => {} });
  await expect(acme.issue(name, newHostKey(name).csrDer, {
    present: async (c) => { up.push(c.txtName); throw new Error('not visible after 90 s'); },
    cleanup: async (c) => { up.splice(up.indexOf(c.txtName), 1); },
  })).rejects.toThrow('not visible');
  expect(up).toEqual([]);
});
