// Browser credentials, the pure parts: exact https origins (and the lookalikes they refuse), TOTP
// against RFC 6238's own vectors, the seal's AAD (a database write to the origins, or a row moved
// to another org, makes the secret unreadable), the read view (never a secret field), and the
// guest step's argv (never a value). The store and the routes are in
// api/browserCredentials.int.test.ts; the guest step against a real Chromium is in
// guest/credentials.e2e.test.ts.

import { expect, test } from 'bun:test';

process.env.PT_SECRETS_KEY ??= '6c'.repeat(32);

const {
  base32Decode, canonicalOrigin, canonicalOrigins, checkLoginUrl, credentialAad, credentialView, hotp, openSecret, originAllowed,
  parseTotp, totpWindows, CredentialInputError, MAX_ORIGINS, LOGIN_TIMEOUT_MS,
} = await import('./credentials');
const { encryptWithAad } = await import('../secrets');
const { loginCmd, CREDENTIAL_GUEST_SCRIPT, RESTRICTED_MARK, LOGIN_DEADLINE_MS, CLOSE_WAIT_MS } = await import('./credentialGuest');
const { readFileSync } = await import('node:fs');
const { join } = await import('node:path');

const refused = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof CredentialInputError ? e.message : `other: ${(e as Error).message}`; } return null; };

test('an origin is https, exact and canonical; anything wider or weaker is refused', () => {
  expect(canonicalOrigin('https://Example.COM')).toBe('https://example.com');
  expect(canonicalOrigin('https://example.com:443/')).toBe('https://example.com');
  expect(canonicalOrigin('https://example.com:8443')).toBe('https://example.com:8443');
  expect(canonicalOrigin('https://bücher.example')).toBe('https://xn--bcher-kva.example');
  for (const bad of ['http://example.com', 'https://*.example.com', 'https://example.com/login', 'https://example.com/?a=1',
    'https://example.com/#x', 'https://user:pw@example.com', 'ftp://example.com', 'javascript:alert(1)', 'example.com', '', 'https://example.com.']) {
    expect(refused(() => canonicalOrigin(bad))).toBeString();
  }
  expect(canonicalOrigins(['https://b.example', 'https://A.example', 'https://a.example'])).toEqual(['https://a.example', 'https://b.example']);
  expect(refused(() => canonicalOrigins([]))).toBeString();
  expect(refused(() => canonicalOrigins(Array.from({ length: MAX_ORIGINS + 1 }, (_, i) => `https://h${i}.example`)))).toBeString();
});

test('a URL matches only its exact origin: lookalikes, subdomains, parents, other ports, http and userinfo tricks do not', () => {
  const origins = ['https://login.example.com'];
  expect(originAllowed('https://login.example.com/signin?next=/', origins)).toBe(true);
  expect(originAllowed('https://LOGIN.example.com:443/x', origins)).toBe(true);
  for (const phish of [
    'http://login.example.com/',                 // the same host without TLS
    'https://login.example.com.evil.test/',      // the name as a prefix of another
    'https://evil-login.example.com/',           // a lookalike sibling
    'https://sub.login.example.com/',            // a subdomain
    'https://example.com/',                      // the parent
    'https://login.example.com:8443/',           // another port
    'https://login.example.com@evil.test/',      // userinfo: the host is evil.test
    'https://xn--lgin-qqa.example.com/',          // an IDN homograph (lógin)
    'https://login.example.com\\@evil.test/',    // a backslash the URL parser reads as a path
    'data:text/html,<form>', 'javascript:1', 'not a url',
  ]) {
    expect(`${phish} ${originAllowed(phish, origins)}`).toBe(`${phish} ${phish.includes('\\@') ? 'true' : 'false'}`);
  }
});

test('a login URL is https, on one of the origins, without credentials', () => {
  const origins = ['https://app.example.com'];
  expect(checkLoginUrl('https://app.example.com/login?x=1', origins)).toBe('https://app.example.com/login?x=1');
  for (const bad of ['https://evil.example.com/login', 'http://app.example.com/login', 'https://u:p@app.example.com/login', 'nope']) {
    expect(refused(() => checkLoginUrl(bad, origins))).toBeString();
  }
});

test('TOTP: RFC 6238 appendix B vectors, SHA-1, SHA-256 and SHA-512', () => {
  const k1 = Buffer.from('12345678901234567890'), k256 = Buffer.from('12345678901234567890123456789012');
  const k512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
  const vectors: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'], [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'], [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'], [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [time, sha1, sha256, sha512] of vectors) {
    const step = Math.floor(time / 30);
    expect([hotp(k1, step, 8, 'SHA1'), hotp(k256, step, 8, 'SHA256'), hotp(k512, step, 8, 'SHA512')]).toEqual([sha1, sha256, sha512]);
  }
});

test('TOTP secrets: base32, an otpauth:// URI or an object; checked; codes for the windows around now', () => {
  // RFC 4648 section 10.
  expect(base32Decode('MZXW6YTBOI======')?.toString()).toBe('foobar');
  expect(base32Decode('mzxw 6ytb oi')?.toString()).toBe('foobar');
  expect(base32Decode('not base32!')).toBeNull();
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  expect(parseTotp(secret)).toEqual({ secret, digits: 6, period: 30, algorithm: 'SHA1' });
  expect(parseTotp(`otpauth://totp/Example:alice@example.com?secret=${secret.toLowerCase()}&issuer=Example&digits=8&period=60&algorithm=SHA256`))
    .toEqual({ secret, digits: 8, period: 60, algorithm: 'SHA256' });
  expect(parseTotp({ secret, algorithm: 'sha-512' }).algorithm).toBe('SHA512');
  for (const bad of ['', 'abc!', 'MZXW6YTB', `otpauth://hotp/x?secret=${secret}`, { secret, digits: 9 }, { secret, period: 5 }, { secret, algorithm: 'MD5' }]) {
    const msg = refused(() => parseTotp(bad as any));
    expect(msg).toStartWith('totp_secret');
    expect(msg).not.toContain(secret);
  }
  const now = 1_700_000_015_000;
  const w = totpWindows(parseTotp(secret), now);
  expect(w.map((x) => x.from)).toEqual([1699999980, 1700000010, 1700000040, 1700000070]);
  expect(w[1].from <= now / 1000 && now / 1000 < w[1].from + 30).toBe(true);
  expect(w[1].code).toBe(hotp(base32Decode(secret)!, Math.floor(now / 30000), 6, 'SHA1'));
  // The windows carry codes, never the secret.
  expect(JSON.stringify(w)).not.toContain(secret);
});

const ORG = 'org_cred_test', ID = 'bcr_01JD0000000000000000000000';
const origins = ['https://a.example', 'https://login.example.com'];
const row = (over: Partial<Record<string, unknown>> = {}) => {
  const base = { orgId: ORG, id: ID, origins, loginUrl: 'https://login.example.com/signin' };
  const secret = { username: 'alice@example.com', password: 'correct horse battery staple', totp: parseTotp('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP') };
  return { ...base, secretEnc: encryptWithAad(JSON.stringify(secret), credentialAad(base.orgId, base.id, base.origins, base.loginUrl)), ...over } as any;
};

test('the seal binds the org, the credential, its origins and login URL: a database write to any of them leaves it unreadable', () => {
  expect(openSecret(row()).password).toBe('correct horse battery staple');
  // The origin set is a set: order does not matter.
  expect(openSecret(row({ origins: [...origins].reverse() })).username).toBe('alice@example.com');
  const unreadable = (over: Record<string, unknown>) => { try { openSecret(row(over)); return null; } catch (e: any) { return e.code; } };
  expect(unreadable({ origins: [...origins, 'https://evil.example'] })).toBe('credential_unreadable');
  expect(unreadable({ origins: ['https://evil.example'] })).toBe('credential_unreadable');
  expect(unreadable({ loginUrl: 'https://a.example/phish' })).toBe('credential_unreadable');
  expect(unreadable({ orgId: 'org_other' })).toBe('credential_unreadable');
  expect(unreadable({ id: 'bcr_01JD0000000000000000000001' })).toBe('credential_unreadable');
});

test('a read shows the name, origins, login URL and has_totp: never a username, a password or a secret', () => {
  const r = { ...row(), name: 'shop', hasTotp: true, lastUsedAt: null, lastOutcome: null, createdAt: new Date(0), updatedAt: new Date(0) };
  const v = credentialView(r);
  expect(Object.keys(v).sort()).toEqual(['created_at', 'has_totp', 'id', 'last_outcome', 'last_used_at', 'login_url', 'name', 'origins', 'updated_at']);
  const text = JSON.stringify(v);
  for (const secret of ['alice@example.com', 'correct horse battery staple', 'JBSWY3DPEHPK3PXP', r.secretEnc.c]) expect(text).not.toContain(secret);
});

test('the guest step stops itself, closing its tab, before the exec timeout would kill it', () => {
  // Killed, it would leave the tab to Chromium's dispose with the page's script on (credentialGuest.ts).
  expect(LOGIN_DEADLINE_MS + 3 * CLOSE_WAIT_MS + 5_000).toBeLessThanOrEqual(LOGIN_TIMEOUT_MS);
});

test('the guest step takes the login as a file: its argv carries a path, never a value', () => {
  const argv = loginCmd('/var/lib/pt-browser-launch/login-01J.json');
  expect(argv).toEqual(['node', '-e', CREDENTIAL_GUEST_SCRIPT, '/var/lib/pt-browser-launch/login-01J.json']);
  // The script reads it and deletes it before anything else, and refuses to run beside a filter
  // that does not hide its context (the filter carries the mark).
  expect(CREDENTIAL_GUEST_SCRIPT.indexOf('fs.unlinkSync(payloadPath)')).toBeLessThan(CREDENTIAL_GUEST_SCRIPT.indexOf('await connect()'));
  // And proves its tab hidden from a client of the proxy before it types anything.
  expect(CREDENTIAL_GUEST_SCRIPT).toContain('const work = (async () => { await proveHidden(tab.targetId, ctx); await untouched(cdp, ctx, tab.targetId); return login(tab, p); })();');
  expect(readFileSync(join(import.meta.dir, 'guest/cdp-filter.cjs'), 'utf8')).toContain(RESTRICTED_MARK);
});

test('the store is a secrets capability; attaching and signing in are browsers:write', async () => {
  const { requiredScope, scopeAllows } = await import('../scopes');
  const grade = (m: string, p: string) => { const r = requiredScope(m, p); return `${r.resource}:${r.action}`; };
  expect([grade('GET', '/v1/browsers/credentials'), grade('GET', '/v1/browsers/credentials/shop'), grade('POST', '/v1/browsers/credentials'),
    grade('PATCH', '/v1/browsers/credentials/shop'), grade('DELETE', '/v1/browsers/credentials/shop')])
    .toEqual(['secrets:read', 'secrets:read', 'secrets:write', 'secrets:write', 'secrets:write']);
  expect([grade('POST', '/v1/browsers/brw_1/credentials'), grade('DELETE', '/v1/browsers/brw_1/credentials/shop'), grade('POST', '/v1/browsers/brw_1/login')])
    .toEqual(['browsers:write', 'browsers:write', 'browsers:write']);
  expect(scopeAllows(['browsers:*'], 'secrets', 'read')).toBe(false);
});
