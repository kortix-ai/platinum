// The row binding of a webhook signing secret, field by field, without a
// database. The end-to-end proof (a relocated row refused on the real delivery
// path, old rows still delivering) is api/webhooks.secretaad.int.test.ts.
import { test, expect, describe } from 'bun:test';
import { createCipheriv } from 'node:crypto';

process.env.PT_SECRETS_KEY = '3c'.repeat(32);
const { encrypt, decrypt } = await import('./secrets');
const { openWebhookSecret, sealWebhookSecret, webhookSecretAad, webhookSecretVersion, WEBHOOK_SECRET_AAD_DOMAIN } =
  await import('./webhookSecret');

const CTX = { orgId: 'org_01A', webhookId: 'wh_01A' };
const SECRET = 'a-webhook-signing-secret-0001';

describe('format v2 is bound to its row', () => {
  const v2 = sealWebhookSecret(SECRET, CTX, { bound: true });

  test('opens for its own row', () => {
    expect(webhookSecretVersion(v2)).toBe(2);
    expect(openWebhookSecret(v2, CTX)).toBe(SECRET);
  });

  test('another webhook of the same org: refused', () => {
    expect(() => openWebhookSecret(v2, { ...CTX, webhookId: 'wh_01B' })).toThrow();
  });

  test('the same webhook id under another org: refused', () => {
    expect(() => openWebhookSecret(v2, { ...CTX, orgId: 'org_01B' })).toThrow();
  });

  test('fields cannot be re-split across the boundary (length-prefixed, not joined)', () => {
    expect(() => openWebhookSecret(v2, { orgId: 'org_01Awh_01', webhookId: 'A' })).toThrow();
  });

  test('stripping `v` to force the legacy branch: refused, the tag covers the AAD', () => {
    expect(() => openWebhookSecret({ n: v2.n, c: v2.c }, CTX)).toThrow();
    // ...which is also what a control plane built before v2 sees: it cannot open it.
    expect(() => decrypt({ n: v2.n, c: v2.c })).toThrow();
  });

  test('a row without an id or org cannot open or seal v2', () => {
    expect(() => openWebhookSecret(v2, { webhookId: CTX.webhookId })).toThrow(/org id/);
    expect(() => openWebhookSecret(v2, { orgId: CTX.orgId, webhookId: '' })).toThrow(/webhook id/);
    expect(() => sealWebhookSecret(SECRET, { orgId: '', webhookId: 'wh' }, { bound: true })).toThrow();
  });

  test('a v2 ciphertext sealed under another domain does not open', () => {
    // Same key, same row, same layout, different domain string: what any
    // other future AAD user of PT_SECRETS_KEY would produce.
    const aad = Buffer.from(webhookSecretAad(CTX).toString('latin1').replace(WEBHOOK_SECRET_AAD_DOMAIN, 'pt.webhook_secret.v3'), 'latin1');
    const nonce = Buffer.alloc(12, 7);
    const c = createCipheriv('aes-256-gcm', Buffer.from(process.env.PT_SECRETS_KEY!, 'hex'), nonce);
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(SECRET, 'utf8'), c.final(), c.getAuthTag()]);
    expect(() => openWebhookSecret({ v: 2, n: nonce.toString('base64'), c: ct.toString('base64') }, CTX)).toThrow();
  });
});

describe('legacy format, the rollback-safe default', () => {
  test('bound:false writes exactly the shape encrypt() writes, which decrypt() opens', () => {
    const legacy = sealWebhookSecret(SECRET, CTX, { bound: false });
    expect(Object.keys(legacy).sort()).toEqual(['c', 'n']);
    expect(decrypt(legacy as any)).toBe(SECRET);
  });

  test('a row written by the previous build opens, whatever row it is read from', () => {
    const old = encrypt(SECRET);
    expect(webhookSecretVersion(old)).toBe(1);
    expect(openWebhookSecret(old, CTX)).toBe(SECRET);
    expect(openWebhookSecret(old, {})).toBe(SECRET);
  });
});

test('anything else is refused, not guessed at', () => {
  for (const bad of [null, 'x', {}, { n: 'a' }, { v: 3, n: 'a', c: 'b' }, { v: '2', n: 'a', c: 'b' }]) {
    expect(webhookSecretVersion(bad)).toBeNull();
    expect(() => openWebhookSecret(bad, CTX)).toThrow(/unrecognised/);
  }
});
