// Worker storage credentials and the volume S3 API's scoped credentials share
// one mechanism (scopedCredential.ts). A Worker credential must stay byte for
// byte what it was: the vector below was minted by workerStorage.ts before
// the mechanism moved.
import { expect, test } from 'bun:test';

process.env.PT_BAUTH_SECRET = 'vector-secret';
const { mintWorkerStorageCredential, parseWorkerStorageAccessKey } = await import('./workerStorage');
const { mintVolumeS3Credential, parseVolumeS3AccessKey, scopedVolumeS3Secret } = await import('./vol/s3Credentials'); // gitleaks:allow (an import name, not a secret)

test('a Worker storage credential is unchanged by the shared module', () => {
  const g = { orgId: 'org_vec1', worker: 'my-worker', expiresAt: 1900000000, apiKeyId: 'key_abc', userId: 'usr_1', issuedAt: 1800000000123 };
  const c = mintWorkerStorageCredential(g);
  expect(c).toEqual({
    accessKeyId: 'PTW1FCH6Y8HT49QQ4STZESJP6C925GH7E8HT49PQJBBQDXS6PSBJ48P24Y1278RKJC1G60R30C1G60P24TS278H6PSBSBXGP4RS25GH7A8HT49TQ6WJZ64H2R8K948X32E1G60R30C1G60R32CHKFM',
    secretAccessKey: '5556a9aa77919239604754c72732bad31c83af6d009961c2dc7a97ea4dad02ba', // gitleaks:allow (derived from the dummy PT_BAUTH_SECRET 'vector-secret' above)
  });
  expect(parseWorkerStorageAccessKey(c.accessKeyId)).toEqual(g);
});

test('a volume S3 scoped credential carries its grant, has a secret of its own purpose, and is not a Worker credential', () => {
  const g = { orgId: 'org_1', volumeId: 'vol_1', bucket: 'b', prefix: 'u/1/', access: 'read-write' as const, expiresAt: 1900000000, apiKeyId: 'key_1', apiKeyPrefix: 'pt_live_abc', userId: null, issuedAt: 1, maxObjectBytes: 10, contentTypes: ['image/*'] };
  const c = mintVolumeS3Credential(g);
  expect(c.accessKeyId.startsWith('PTV1')).toBe(true);
  expect(parseVolumeS3AccessKey(c.accessKeyId)).toEqual(g);
  expect(scopedVolumeS3Secret(c.accessKeyId)).toBe(c.secretAccessKey);
  expect(parseWorkerStorageAccessKey(c.accessKeyId)).toBeNull();
  expect(parseVolumeS3AccessKey(mintWorkerStorageCredential({ orgId: 'o', worker: 'w', expiresAt: 1, apiKeyId: null, userId: null }).accessKeyId)).toBeNull();
});
