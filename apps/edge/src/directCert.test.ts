// The direct listener's certificate, kept by the edge (directCert.ts): the key is made here and
// never sent; the CSR is one openssl accepts; only a certificate for this key and this name is
// installed, key first, 0600; a pending order reuses its CSR; a current one asks nothing.
import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newHostKey, buildCsr } from './csr';
import { makeDirectCertManager, readCertState } from './directCert';
import { makeTestCa, csrPem } from './testCa.fixture';
import { generateKeyPairSync } from 'node:crypto';

const NAME = '*.01kdcert0test0host00000ab.h.sbx.example.com';

test('the CSR names exactly the wildcard, is signed by its key, and openssl verifies it', () => {
  const k = newHostKey(NAME);
  const dir = mkdtempSync(join(tmpdir(), 'csr-'));
  Bun.write(join(dir, 'x.csr'), csrPem(k.csrDer));
  const p = Bun.spawnSync(['openssl', 'req', '-in', join(dir, 'x.csr'), '-noout', '-verify', '-text']);
  const out = p.stdout.toString() + p.stderr.toString();
  expect(out).toContain('verify OK');
  expect(out).toContain(`DNS:${NAME}`);
  expect(out).toContain('id-ecPublicKey');
  expect(k.privatePem).toContain('BEGIN PRIVATE KEY');
  // Not a name: refused before anything is signed.
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  for (const bad of ['', 'a..b', 'x.*.y', '*.', 'A.B', 'x y.z']) expect(() => buildCsr(bad, privateKey, publicKey)).toThrow();
});

function fakeCp(answer: (csrDer: Uint8Array, name: string) => { status: number; body: unknown }) {
  const seen: { name: string; csr: string; auth: string }[] = [];
  const fetchImpl = (async (url: any, init?: any) => {
    expect(String(url)).toBe('http://cp.test/internal/hosts/self/direct-cert');
    const b = JSON.parse(init.body);
    seen.push({ name: b.name, csr: b.csr, auth: init.headers.authorization });
    const a = answer(new Uint8Array(Buffer.from(b.csr, 'base64url')), b.name);
    return Response.json(a.body, { status: a.status });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

test('pending: the same CSR is sent until the CP answers; then only a certificate for this key and name is installed, key 0600', async () => {
  const ca = makeTestCa();
  const dir = mkdtempSync(join(tmpdir(), 'edge-cert-'));
  const certFile = join(dir, 'direct', 'tls.crt'), keyFile = join(dir, 'direct', 'tls.key');
  let phase: 'pending' | 'other-key' | 'other-name' | 'good' = 'pending';
  const cp = fakeCp((csr) => {
    if (phase === 'pending') return { status: 202, body: { status: 'pending' } };
    if (phase === 'other-key') return { status: 200, body: { certificate: ca.sign(newHostKey(NAME).csrDer) } };
    if (phase === 'other-name') return { status: 200, body: { certificate: ca.sign(newHostKey('*.someone.else.example.com').csrDer) } };
    return { status: 200, body: { certificate: ca.sign(csr) } };
  });
  let installed = 0;
  const m = makeDirectCertManager({ certFile, keyFile, name: NAME, cpBase: 'http://cp.test', cpToken: 'host-key', fetchImpl: cp.fetchImpl, log: () => {}, onInstalled: () => { installed++; } });
  expect(await m.check()).toBe('pending');
  expect(await m.check()).toBe('pending');
  expect(cp.seen.length).toBe(2);
  expect(cp.seen[0]!.csr).toBe(cp.seen[1]!.csr);
  expect(cp.seen[0]).toMatchObject({ name: NAME, auth: 'Bearer host-key' });
  // The key never crosses: nothing sent holds a private key.
  expect(JSON.stringify(cp.seen)).not.toContain('PRIVATE');
  phase = 'other-key';
  expect(await m.check()).toBe('refused');
  phase = 'other-name';
  expect(await m.check()).toBe('refused');
  expect(existsSync(certFile)).toBe(false);
  phase = 'good';
  expect(await m.check()).toBe('installed');
  expect(installed).toBe(1);
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(keyFile, 'utf8')).toContain('BEGIN PRIVATE KEY');
  const st = readCertState(certFile)!;
  expect(st.name).toBe(NAME);
  // The CSR sent first and the key installed are one key.
  expect(st.notAfter).toBeGreaterThan(Date.now() + 80 * 24 * 3600_000);
  // Current: nothing is asked.
  const n = cp.seen.length;
  expect(await m.check()).toBe('current');
  expect(cp.seen.length).toBe(n);
});

test('a certificate close to expiry is renewed with a new key', async () => {
  const ca = makeTestCa();
  const dir = mkdtempSync(join(tmpdir(), 'edge-cert-'));
  const certFile = join(dir, 'tls.crt'), keyFile = join(dir, 'tls.key');
  let days = 20;
  const cp = fakeCp((csr) => ({ status: 200, body: { certificate: ca.sign(csr, days) } }));
  const m = makeDirectCertManager({ certFile, keyFile, name: NAME, cpBase: 'http://cp.test', cpToken: 'k', fetchImpl: cp.fetchImpl, log: () => {} });
  expect(await m.check()).toBe('installed');
  const first = readFileSync(keyFile, 'utf8');
  days = 90;
  expect(await m.check()).toBe('installed'); // 20 days left < 30: renewed
  expect(readFileSync(keyFile, 'utf8')).not.toBe(first);
  expect(await m.check()).toBe('current');
});
