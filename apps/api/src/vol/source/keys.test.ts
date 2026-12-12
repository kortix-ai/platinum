// The key pair at rest opens only in its own row, for its own endpoint, and
// no public shape of a source carries it.
import { expect, test } from 'bun:test';

process.env.PT_SECRETS_ACTIVE_KID = 'KEYSTEST';
process.env.PT_SECRETS_KEY_KEYSTEST = 'cd'.repeat(32);
const { resetKeyringCache } = await import('../../orgSecrets/crypto');
resetKeyringCache();
const { openSourceKeys, sealSourceKeys } = await import('./keys');
const { serializeSource } = await import('./service');

const keys = { accessKeyId: 'test-access-id', secretAccessKey: 'test-secret-value' };
const row = { orgId: 'org_a', id: 'vsrc_1', endpoint: 'https://s3.eu-west-1.amazonaws.com' };

test('sealed under the keyring, bound to the org, the source and the endpoint host', () => {
  const env = sealSourceKeys(row.orgId, row.id, row.endpoint, keys);
  expect(env).toMatchObject({ v: 2, kid: 'KEYSTEST' });
  expect(JSON.stringify(env)).not.toContain(keys.secretAccessKey);
  expect(openSourceKeys({ ...row, keysEnc: env })).toEqual(keys);
  // Pasted into another org's row, another source, or a row pointed at another endpoint: refused.
  expect(() => openSourceKeys({ ...row, orgId: 'org_b', keysEnc: env })).toThrow();
  expect(() => openSourceKeys({ ...row, id: 'vsrc_2', keysEnc: env })).toThrow();
  expect(() => openSourceKeys({ ...row, endpoint: 'https://attacker.example', keysEnc: env })).toThrow();
  expect(() => openSourceKeys({ ...row, keysEnc: null })).toThrow();
});

test('a session token is sealed with the pair and opens with it', () => {
  const withToken = { ...keys, sessionToken: 'session-token-value' };
  const env = sealSourceKeys(row.orgId, row.id, row.endpoint, withToken);
  expect(JSON.stringify(env)).not.toContain('session-token-value');
  expect(openSourceKeys({ ...row, keysEnc: env })).toEqual(withToken);
  // a pair sealed before tokens were kept opens without one
  expect(openSourceKeys({ ...row, keysEnc: sealSourceKeys(row.orgId, row.id, row.endpoint, keys) })).toEqual(keys);
});

test('the public shape of a source never carries the keys', () => {
  const env = sealSourceKeys(row.orgId, row.id, row.endpoint, keys);
  const s: any = {
    id: row.id, orgId: row.orgId, volumeId: 'vol_x', provider: 'aws', endpoint: row.endpoint, region: 'eu-west-1', bucket: 'b', prefix: '',
    keysEnc: env, watermarkCommitId: null, pendingBatch: null, lastImportAt: null, lastExportAt: null, createdBy: null, createdAt: new Date(), disconnectedAt: null,
  };
  const out = JSON.stringify(serializeSource(s, null));
  for (const needle of [keys.accessKeyId, keys.secretAccessKey, env.c, 'keys', 'secret']) expect(out).not.toContain(needle);
});
